/**
 * LBA-REQ-110: the capture's TDMS sink on the extension host's main thread. The RAM ring hands it every frame it has
 * written; the sink keeps the first frame of each second of each stream (wei05 FrameSelector, per LBA-REQ-111 stream)
 * and passes a copy to the TDMS worker.
 * TDMS gives way to the PNG capture (LBA-SYS-REQ-005): a frame is skipped while the worker is busy
 * (TDMS_MAX_IN_FLIGHT), while PNG frames fill a quarter of the ring or more (TDMS_BACKLOG_LIMIT; the worker also waits
 * between write chunks then), or when it would take the frames in flight past the RAM kept for TDMS
 * (TDMS_RAM_RESERVE_BYTES, LBA-SYS-REQ-004). The first TDMS failure stops TDMS; the capture goes on.
 */
import { writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { CaptureShortPacket, CaptureStreamHeader } from './captureRing';
import { tdmsFrameRamBytes } from './tdms';
import type { TdmsRequest, TdmsResponse, TdmsStreamResult, TdmsWorkerData } from './tdmsWorker';

export const CAPTURE_TDMS_SETTING = 'labviewBenchmarkActor.captureTdms';
export const CAPTURE_TDMS_SCHEMA = 'labview-benchmark-actor/capture-tdms@1';
export const CAPTURE_TDMS_DIR = 'tdms';
export const CAPTURE_TDMS_FILE = 'tdms.json';
export const TDMS_MAX_IN_FLIGHT = 2;
/**
 * RAM kept free for TDMS: the frames in flight never need more (tdmsFrameRamBytes: the PNG copies, the decode and one
 * read-back chunk each). Two 3840x2160 frames fit; a single frame that does not fit stops TDMS.
 */
export const TDMS_RAM_RESERVE_BYTES = 256 * 1024 * 1024;
/** The share of the ring holding PNG frames that wait for the drive at which TDMS backs off. */
export const TDMS_BACKLOG_LIMIT = 0.25;
const FINISH_TIMEOUT_MS = 120000;

export interface TdmsBackend {
  post(message: TdmsRequest, transfer?: ArrayBuffer[]): void;
  close(): Promise<void>;
}

export type TdmsBackendFactory = (data: TdmsWorkerData, onMessage: (message: TdmsResponse) => void, onError: (error: Error) => void) => TdmsBackend;

export const workerTdmsBackend: TdmsBackendFactory = (data, onMessage, onError) => {
  const worker = new Worker(path.join(__dirname, 'tdmsWorker.js'), { workerData: data });
  let closing = false;
  worker.on('message', onMessage);
  worker.on('error', onError);
  worker.on('exit', (code) => {
    if (!closing) onError(new Error(`the TDMS worker exited (code ${code})`));
  });
  return {
    post: (message, transfer) => worker.postMessage(message, transfer),
    close: async () => {
      closing = true;
      await worker.terminate();
    },
  };
};

export interface CaptureTdmsSummary {
  schema: typeof CAPTURE_TDMS_SCHEMA;
  dir: string;
  framesOffered: number;
  framesSelected: number;
  framesWritten: number;
  framesSkippedBusy: number;
  /** Skipped because PNG frames filled TDMS_BACKLOG_LIMIT of the ring or more. */
  framesSkippedBacklog: number;
  /** Skipped because the frames in flight would have needed more than TDMS_RAM_RESERVE_BYTES. */
  framesSkippedRam: number;
  framesNotWritten: number;
  splits: number;
  bytesWritten: number;
  firstCaptureMs: number | null;
  lastCaptureMs: number | null;
  maxDecodeMs: number;
  maxWriteMs: number;
  /** LBA-REQ-111: one series per stream, in order of stream number. */
  streams: TdmsStreamResult[];
  /** Why TDMS stopped before the capture ended, or null. */
  stopped: string | null;
  stoppedCode: string | null;
}

export interface CaptureTdmsOptions {
  minFreeBytes?: number;
  capBytes?: number;
  backend?: TdmsBackendFactory;
  /** Called once, when TDMS stops before the capture ends. */
  onStop?: (error: Error) => void;
  finishTimeoutMs?: number;
  /** LBA-SYS-REQ-005: the share of the ring holding frames that wait for the drive (CaptureRing.backlogFraction). */
  backlog?: () => number;
}

const round3 = (ms: number): number => Math.round(ms * 1000) / 1000;

interface FinishReply {
  splits: number;
  streams?: TdmsStreamResult[];
  error?: string;
}

export class CaptureTdmsSink {
  readonly dir: string;
  private readonly backend: TdmsBackend;
  private readonly onStop?: (error: Error) => void;
  private readonly finishTimeoutMs: number;
  private readonly backlog: (() => number) | undefined;
  /** Shared with the worker: 1 while PNG frames fill TDMS_BACKLOG_LIMIT of the ring or more. */
  private readonly backlogFlag = new Int32Array(new SharedArrayBuffer(4));
  private readonly lastSecond = new Map<number, number>();
  private inFlight = 0;
  /** The RAM each frame in flight needs (tdmsFrameRamBytes), in the order the worker answers them. */
  private readonly inFlightRam: number[] = [];
  private inFlightRamBytes = 0;
  private workerGone = false;
  /** Set once the summary is final: a late reply from a worker past its deadline changes nothing. */
  private closed = false;
  private finishing: Promise<CaptureTdmsSummary> | undefined;
  private settleFinish: ((reply: FinishReply) => void) | undefined;
  private readonly summary: CaptureTdmsSummary;

  constructor(readonly runDir: string, options: CaptureTdmsOptions = {}) {
    this.dir = path.join(runDir, CAPTURE_TDMS_DIR);
    this.onStop = options.onStop;
    this.finishTimeoutMs = options.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
    this.backlog = options.backlog;
    this.summary = {
      schema: CAPTURE_TDMS_SCHEMA,
      dir: this.dir,
      framesOffered: 0,
      framesSelected: 0,
      framesWritten: 0,
      framesSkippedBusy: 0,
      framesSkippedBacklog: 0,
      framesSkippedRam: 0,
      framesNotWritten: 0,
      splits: 0,
      bytesWritten: 0,
      firstCaptureMs: null,
      lastCaptureMs: null,
      maxDecodeMs: 0,
      maxWriteMs: 0,
      streams: [],
      stopped: null,
      stoppedCode: null,
    };
    const data: TdmsWorkerData = {
      dir: this.dir,
      minFreeBytes: options.minFreeBytes ?? 0,
      ...(options.capBytes ? { capBytes: options.capBytes } : {}),
      backlog: this.backlogFlag,
    };
    this.backend = (options.backend ?? workerTdmsBackend)(data, (message) => this.receive(message), (error) => this.crash(error));
  }

  /** The ring calls this after it wrote a frame; `bytes` is only valid during the call. */
  offer(packet: CaptureShortPacket, bytes: Uint8Array, stream: CaptureStreamHeader): void {
    const backedUp = (this.backlog?.() ?? 0) >= TDMS_BACKLOG_LIMIT;
    this.signalBacklog(backedUp);
    if (this.finishing || this.summary.stopped !== null) return;
    this.summary.framesOffered += 1;
    const captureMs = Math.floor(packet.epochMs);
    const second = Math.floor(captureMs / 1000);
    if (second <= (this.lastSecond.get(stream.stream) ?? -Infinity)) return;
    if (backedUp) {
      this.summary.framesSkippedBacklog += 1;
      return;
    }
    if (this.inFlight >= TDMS_MAX_IN_FLIGHT) {
      this.summary.framesSkippedBusy += 1;
      return;
    }
    const { width, height, bitDepth, colourType } = stream;
    const ram = tdmsFrameRamBytes(width, height, colourType, bytes.byteLength);
    if (ram > TDMS_RAM_RESERVE_BYTES) {
      this.stop(
        `a ${width}x${height} frame needs ${(ram / 1024 ** 2).toFixed(1)} MiB of RAM to go to TDMS, more than the ${TDMS_RAM_RESERVE_BYTES / 1024 ** 2} MiB kept for it`,
        'TDMS_RAM',
      );
      return;
    }
    if (this.inFlightRamBytes + ram > TDMS_RAM_RESERVE_BYTES) {
      this.summary.framesSkippedRam += 1;
      return;
    }
    const png = new Uint8Array(bytes.byteLength);
    png.set(bytes);
    this.lastSecond.set(stream.stream, second);
    this.inFlight += 1;
    this.inFlightRam.push(ram);
    this.inFlightRamBytes += ram;
    this.summary.framesSelected += 1;
    this.backend.post({ type: 'frame', captureMs, png, stream: { stream: stream.stream, width, height, bitDepth, colourType } }, [png.buffer]);
  }

  /** Waits for the worker, writes tdms.json next to ring.json and returns the summary. Never throws. */
  finish(): Promise<CaptureTdmsSummary> {
    this.finishing ??= this.complete();
    return this.finishing;
  }

  private async complete(): Promise<CaptureTdmsSummary> {
    this.signalBacklog(false);
    let timedOut = false;
    const reply = await new Promise<FinishReply>((resolve) => {
      const timer = setTimeout(() => {
        timedOut = true;
        resolve({ splits: 0, error: `the TDMS worker did not finish within ${this.finishTimeoutMs / 1000} s` });
      }, this.finishTimeoutMs);
      this.settleFinish = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      if (this.workerGone) this.settleFinish({ splits: 0 });
      else this.backend.post({ type: 'finish' });
    });
    this.settleFinish = undefined;
    this.closed = true;
    this.summary.splits = reply.splits;
    this.summary.streams = reply.streams ?? [];
    this.summary.framesNotWritten += this.inFlight;
    this.dropInFlight();
    if (reply.streams) {
      // Count what the series hold: a torn split's frames were written, then left out of index.json.
      const held = reply.streams.reduce((sum, stream) => sum + stream.frames, 0);
      this.summary.framesNotWritten += this.summary.framesWritten - held;
      this.summary.framesWritten = held;
      this.summary.bytesWritten = reply.streams.reduce((sum, stream) => sum + stream.bytes, 0);
    }
    if (reply.error && this.summary.stopped === null) {
      this.summary.stopped = reply.error;
      this.summary.stoppedCode = 'TDMS_FINISH';
    }
    if (timedOut) {
      // A worker stuck on its drive may not end when told to: Stop does not wait for it.
      void Promise.resolve()
        .then(() => this.backend.close())
        .catch(() => undefined);
    } else {
      try {
        await this.backend.close();
      } catch {
        /* the worker is gone either way */
      }
    }
    this.summary.maxDecodeMs = round3(this.summary.maxDecodeMs);
    this.summary.maxWriteMs = round3(this.summary.maxWriteMs);
    try {
      writeFileSync(path.join(this.runDir, CAPTURE_TDMS_FILE), `${JSON.stringify(this.summary, null, 2)}\n`);
    } catch (error) {
      if (this.summary.stopped === null) {
        this.summary.stopped = `${CAPTURE_TDMS_FILE} could not be written: ${(error as Error).message}`;
        this.summary.stoppedCode = 'TDMS_SUMMARY';
      }
    }
    return this.summary;
  }

  private receive(message: TdmsResponse): void {
    if (this.closed) return;
    if (message.type === 'finished') {
      this.settleFinish?.({ splits: message.splits, streams: message.streams, error: message.error });
      return;
    }
    this.inFlight -= 1;
    this.inFlightRamBytes -= this.inFlightRam.shift() ?? 0;
    if (message.ok) {
      this.summary.framesWritten += 1;
      this.summary.bytesWritten += message.bytes;
      this.summary.firstCaptureMs ??= message.captureMs;
      this.summary.lastCaptureMs = message.captureMs;
      this.summary.maxDecodeMs = Math.max(this.summary.maxDecodeMs, message.decodeMs);
      this.summary.maxWriteMs = Math.max(this.summary.maxWriteMs, message.writeMs);
      return;
    }
    this.summary.framesNotWritten += 1;
    if (message.error !== undefined) this.stop(message.error, message.code ?? 'TDMS_WRITE');
  }

  private crash(error: Error): void {
    if (this.closed) return;
    this.workerGone = true;
    this.summary.framesNotWritten += this.inFlight;
    this.dropInFlight();
    this.stop(error.message, 'TDMS_WORKER');
    this.settleFinish?.({ splits: 0 });
  }

  private dropInFlight(): void {
    this.inFlight = 0;
    this.inFlightRam.length = 0;
    this.inFlightRamBytes = 0;
  }

  /** Tells the worker whether to wait between write chunks; it wakes as soon as the PNG frames have caught up. */
  private signalBacklog(backedUp: boolean): void {
    const was = Atomics.exchange(this.backlogFlag, 0, backedUp ? 1 : 0);
    if (was === 1 && !backedUp) Atomics.notify(this.backlogFlag, 0);
  }

  private stop(reason: string, code: string): void {
    if (this.summary.stopped !== null) return;
    this.summary.stopped = reason;
    this.summary.stoppedCode = code;
    this.onStop?.(new Error(reason));
  }
}
