/**
 * LBA-REQ-110: the TDMS worker thread. It decodes each selected PNG frame and appends it to its stream's series
 * (LBA-REQ-111), so PNG inflation and the large XRGB writes never run on the extension host's main thread. While PNG
 * frames wait for the drive in the ring, it waits before each chunk it writes, so the PNG capture has the drive first
 * (LBA-SYS-REQ-005).
 */
import { mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { decodePngToXrgb, TdmsSeriesWriter, tdmsStreamDirName, type TdmsStreamInfo } from './tdms';

export interface TdmsWorkerData {
  dir: string;
  minFreeBytes?: number;
  capBytes?: number;
  /** LBA-SYS-REQ-005: a shared word the sink sets to 1 while PNG frames wait for the drive in the ring. */
  backlog?: Int32Array;
}

/** The longest the worker waits for the PNG backlog to clear before each chunk it writes. */
export const TDMS_BACKLOG_WAIT_MS = 1000;

/** Waits, up to `maxWaitMs`, while the sink says PNG frames are waiting for the drive; the sink wakes it when they are not. */
export function waitWhilePngBacklog(backlog: Int32Array | undefined, maxWaitMs = TDMS_BACKLOG_WAIT_MS): void {
  if (backlog && Atomics.load(backlog, 0) !== 0) Atomics.wait(backlog, 0, 1, maxWaitMs);
}

export type TdmsRequest =
  | { type: 'frame'; captureMs: number; png: Uint8Array; stream: TdmsStreamInfo }
  | { type: 'finish' };

/** One stream's series, as the worker reports it at finish. */
export interface TdmsStreamResult {
  stream: number;
  width: number;
  height: number;
  dir: string;
  frames: number;
  splits: number;
  bytes: number;
}

/** Every frame request gets exactly one `frame` reply; `error` is set only on the reply that stopped TDMS. */
export type TdmsResponse =
  | { type: 'frame'; captureMs: number; ok: true; bytes: number; decodeMs: number; writeMs: number }
  | { type: 'frame'; captureMs: number; ok: false; error?: string; code?: string }
  | { type: 'finished'; frames: number; splits: number; bytes: number; streams: TdmsStreamResult[]; error?: string };

const describe = (error: unknown): { error: string; code?: string } => {
  const { message, code } = error as { message: string; code?: unknown };
  return { error: message, ...(typeof code === 'string' ? { code } : {}) };
};

export function createTdmsWorkerHandler(data: TdmsWorkerData, post: (message: TdmsResponse) => void): (message: TdmsRequest) => void {
  const series = new Map<number, TdmsSeriesWriter>();
  let stopped: { error: string; code?: string } | undefined;
  let reported = false;
  try {
    mkdirSync(data.dir, { recursive: true });
  } catch (error) {
    stopped = describe(error);
  }
  const seriesOf = (info: TdmsStreamInfo): TdmsSeriesWriter => {
    let writer = series.get(info.stream);
    if (!writer) {
      writer = new TdmsSeriesWriter(path.join(data.dir, tdmsStreamDirName(info)), {
        minFreeBytes: data.minFreeBytes,
        capBytes: data.capBytes,
        stream: info,
        pace: () => waitWhilePngBacklog(data.backlog),
      });
      series.set(info.stream, writer);
    }
    return writer;
  };
  return (message) => {
    if (message.type === 'finish') {
      const streams: TdmsStreamResult[] = [];
      let error = stopped?.error;
      // Streams are reported by number: a stream whose first frames were deferred can open its series after a later one.
      for (const writer of [...series.values()].sort((a, b) => (a.stream as TdmsStreamInfo).stream - (b.stream as TdmsStreamInfo).stream)) {
        const { stream, width, height } = writer.stream as TdmsStreamInfo;
        try {
          // What index.json holds: a torn split's frames were written but are left out of it.
          const manifest = writer.finish();
          const bytes = manifest.Frames.reduce((sum, frame) => sum + frame.ByteLength, 0);
          streams.push({ stream, width, height, dir: writer.dir, frames: manifest.Frames.length, splits: manifest.Splits.length, bytes });
        } catch (finishError) {
          error ??= describe(finishError).error;
        }
      }
      const total = (key: 'frames' | 'splits' | 'bytes'): number => streams.reduce((sum, stream) => sum + stream[key], 0);
      post({ type: 'finished', frames: total('frames'), splits: total('splits'), bytes: total('bytes'), streams, ...(error === undefined ? {} : { error }) });
      return;
    }
    if (!stopped) {
      try {
        const decodeStart = performance.now();
        const image = decodePngToXrgb(message.png);
        const writeStart = performance.now();
        seriesOf(message.stream).appendImage(message.captureMs, image, message.png);
        const done = performance.now();
        post({ type: 'frame', captureMs: message.captureMs, ok: true, bytes: image.xrgb.length, decodeMs: writeStart - decodeStart, writeMs: done - writeStart });
        return;
      } catch (error) {
        stopped = describe(error);
      }
    }
    post({ type: 'frame', captureMs: message.captureMs, ok: false, ...(reported ? {} : stopped) });
    reported = true;
  };
}

if (parentPort) {
  const port = parentPort;
  port.on('message', createTdmsWorkerHandler(workerData as TdmsWorkerData, (message) => port.postMessage(message)));
}
