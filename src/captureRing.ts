/**
 * LBA-REQ-109 (#3 slice 2): a capture streams through RAM before it reaches the drive.
 *
 * ffmpeg writes PNG frames to its stdout. Each frame is copied once into one preallocated ring (the mprr long-packet
 * ring, see experiments/mprr-ring and ADR-0005) and gets a short packet with its index and arrival time. A drain
 * writes the oldest frame to its file while later frames keep arriving, so a slow or stalled drive uses ring space
 * instead of losing frames. A frame that does not fit in the ring is deferred: its short packet is kept and its PNG
 * is not written (mprr policy: short-packet continuity before long-packet completeness).
 */
import { promises as fsp, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';

export const CAPTURE_RING_SETTING = 'labviewBenchmarkActor.captureRingMiB';
export const DEFAULT_CAPTURE_RING_MIB = 256;
export const MIN_CAPTURE_RING_MIB = 16;
export const MAX_CAPTURE_RING_MIB = 8192;
export const CAPTURE_RING_SCHEMA = 'labview-benchmark-actor/capture-ring@1';
export const CAPTURE_FRAMES_FILE = 'frames.jsonl';
export const CAPTURE_RING_FILE = 'ring.json';

const MiB = 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_MAX_CHUNK_LENGTH = 0x7fffffff;

/** The ring size in bytes for a captureRingMiB setting value. */
export function captureRingBytes(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_CAPTURE_RING_MIB || value > MAX_CAPTURE_RING_MIB) {
    throw new Error(`${CAPTURE_RING_SETTING} must be a whole number of MiB from ${MIN_CAPTURE_RING_MIB} through ${MAX_CAPTURE_RING_MIB} (got ${JSON.stringify(value)})`);
  }
  return value * MiB;
}

/** Admission (fail closed before launch): free RAM must hold the ring plus the same again as headroom. */
export function admitCaptureRing(ringBytes: number, freeRamBytes: number): void {
  if (freeRamBytes < 2 * ringBytes) {
    throw new Error(
      `The capture ring needs ${(ringBytes / MiB).toFixed(0)} MiB of RAM plus the same again as headroom, but only ${(freeRamBytes / MiB).toFixed(0)} MiB is free. `
      + `Lower ${CAPTURE_RING_SETTING} or close other programs.`,
    );
  }
}

export interface PngPiece {
  bytes: Buffer;
  /** This piece holds the last byte of a frame (the end of its IEND chunk). */
  end: boolean;
}

/**
 * Splits a byte stream of concatenated PNG files into frames by walking the chunk lengths, so the letters "IEND"
 * inside compressed image data never end a frame. Pieces are views of the input chunk, not copies.
 */
export class PngStreamSplitter {
  private phase: 'signature' | 'header' | 'body' = 'signature';
  private filled = 0;
  private readonly header = Buffer.alloc(8);
  private remaining = 0;
  private lastChunk = false;
  private offset = 0;

  push(chunk: Buffer): PngPiece[] {
    const pieces: PngPiece[] = [];
    let start = 0;
    let i = 0;
    while (i < chunk.length) {
      if (this.phase === 'signature') {
        const take = Math.min(8 - this.filled, chunk.length - i);
        for (let k = 0; k < take; k += 1) {
          if (chunk[i + k] !== PNG_SIGNATURE[this.filled + k]) {
            throw new Error(`ffmpeg output is not a PNG stream (bad signature at byte ${this.offset + i + k})`);
          }
        }
        this.filled += take;
        i += take;
        if (this.filled === 8) {
          this.phase = 'header';
          this.filled = 0;
        }
      } else if (this.phase === 'header') {
        const take = Math.min(8 - this.filled, chunk.length - i);
        chunk.copy(this.header, this.filled, i, i + take);
        this.filled += take;
        i += take;
        if (this.filled === 8) {
          const length = this.header.readUInt32BE(0);
          if (length > PNG_MAX_CHUNK_LENGTH) {
            throw new Error(`ffmpeg output is not a PNG stream (chunk length ${length} at byte ${this.offset + i - 8})`);
          }
          this.remaining = length + 4;
          this.lastChunk = this.header.toString('latin1', 4, 8) === 'IEND';
          this.phase = 'body';
          this.filled = 0;
        }
      } else {
        const take = Math.min(this.remaining, chunk.length - i);
        this.remaining -= take;
        i += take;
        if (this.remaining === 0) {
          if (this.lastChunk) {
            pieces.push({ bytes: chunk.subarray(start, i), end: true });
            start = i;
            this.phase = 'signature';
          } else {
            this.phase = 'header';
          }
        }
      }
    }
    if (start < chunk.length) pieces.push({ bytes: chunk.subarray(start), end: false });
    this.offset += chunk.length;
    return pieces;
  }
}

export interface CaptureClock {
  now(): { ticks: bigint; epochMs: number };
}

/** 100 ns monotonic ticks since the capture started, plus the wall-clock time they correspond to. */
export function monotonicCaptureClock(): CaptureClock {
  const anchorNs = process.hrtime.bigint();
  const anchorMs = Date.now();
  return {
    now: () => {
      const ns = process.hrtime.bigint() - anchorNs;
      return { ticks: ns / 100n, epochMs: anchorMs + Number(ns) / 1e6 };
    },
  };
}

export interface FrameFileWriter {
  write(file: string, data: Uint8Array, epochMs: number): Promise<void>;
}

/** Write to `<file>.tmp`, stamp the frame's arrival time as its mtime, then rename: a frame file is whole or absent. */
export const nodeFrameFileWriter: FrameFileWriter = {
  async write(file, data, epochMs) {
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, data);
    const seconds = epochMs / 1000;
    await fsp.utimes(tmp, seconds, seconds);
    await fsp.rename(tmp, file);
  },
};

export interface CaptureShortPacket {
  frameIndex: number;
  file: string | null;
  timingTicks64: string;
  epochMs: number;
  bytes: number;
  written: boolean;
  deferred?: 'ring-full' | 'drain-failed';
}

export interface CaptureRingStats {
  ringBytes: number;
  usedBytes: number;
  peakUsedBytes: number;
  framesReceived: number;
  framesWritten: number;
  framesDeferred: number;
  framesPending: number;
  bytesWritten: number;
}

export interface CaptureRingSummary extends Omit<CaptureRingStats, 'usedBytes' | 'framesPending'> {
  schema: typeof CAPTURE_RING_SCHEMA;
  framesLost: number;
  truncatedTailBytes: number;
  drainBusyMs: number;
  drainMBps: number | null;
  maxFrameWriteMs: number;
  firstFrameEpochMs: number | null;
  lastFrameEpochMs: number | null;
}

export interface CaptureRingOptions {
  clock?: CaptureClock;
  writer?: FrameFileWriter;
  /** Called once, when the first frame cannot be written or the stream is not PNG. */
  onError?: (error: Error) => void;
}

interface PendingFrame {
  packet: CaptureShortPacket;
  start: number;
  end: number;
}

const frameFileName = (index: number): string => `frame-${String(index).padStart(5, '0')}.png`;

/**
 * Single-producer single-consumer frame ring over one preallocated buffer. Offsets are absolute byte counts:
 * `head` is where the next byte goes, `tail` is the first byte the drain has not released. A frame's bytes are
 * released only after its file is written, so the drain reads them in place (a view; one copy if they wrap).
 */
export class CaptureRing {
  readonly capacity: number;
  private readonly buf: Buffer;
  private readonly splitter = new PngStreamSplitter();
  private readonly clock: CaptureClock;
  private readonly writer: FrameFileWriter;
  private readonly onError?: (error: Error) => void;
  private head = 0;
  private tail = 0;
  private frameStart = 0;
  private frameBytes = 0;
  private dropping = false;
  private nextIndex = 1;
  private readonly pending: PendingFrame[] = [];
  private readonly packets: CaptureShortPacket[] = [];
  private running = false;
  private idle: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private closed = false;
  private peakUsedBytes = 0;
  private framesWritten = 0;
  private framesDeferred = 0;
  private bytesWritten = 0;
  private drainBusyMs = 0;
  private maxFrameWriteMs = 0;

  constructor(readonly dir: string, capacityBytes: number, options: CaptureRingOptions = {}) {
    if (!Number.isInteger(capacityBytes) || capacityBytes < 1) throw new Error('capture ring capacity must be a positive whole number of bytes');
    this.capacity = capacityBytes;
    // Buffer.alloc zero-fills, so every page of the ring is committed before the first frame arrives.
    this.buf = Buffer.alloc(capacityBytes);
    this.clock = options.clock ?? monotonicCaptureClock();
    this.writer = options.writer ?? nodeFrameFileWriter;
    this.onError = options.onError;
  }

  /** Feed bytes from ffmpeg's stdout. */
  write(chunk: Buffer): void {
    if (this.closed) return;
    let pieces: PngPiece[];
    try {
      pieces = this.splitter.push(chunk);
    } catch (error) {
      this.closed = true;
      this.fail(error);
      return;
    }
    for (const piece of pieces) {
      this.append(piece.bytes);
      if (piece.end) this.publish();
    }
  }

  stats(): CaptureRingStats {
    return {
      ringBytes: this.capacity,
      usedBytes: this.head - this.tail,
      peakUsedBytes: this.peakUsedBytes,
      framesReceived: this.nextIndex - 1,
      framesWritten: this.framesWritten,
      framesDeferred: this.framesDeferred,
      framesPending: this.pending.length,
      bytesWritten: this.bytesWritten,
    };
  }

  /**
   * Call after ffmpeg has exited: waits until every frame in the ring is on the drive, then writes frames.jsonl
   * (one short packet per frame) and ring.json (this summary). Throws if a frame could not be written or the
   * stream was not PNG.
   */
  async finish(): Promise<CaptureRingSummary> {
    this.closed = true;
    const truncatedTailBytes = this.frameBytes;
    this.head = this.frameStart;
    this.frameBytes = 0;
    while (this.running) await this.idle;
    let framesLost = 0;
    for (const frame of this.pending.splice(0)) {
      frame.packet.deferred = 'drain-failed';
      frame.packet.file = null;
      framesLost += 1;
    }
    const written = this.packets.filter((packet) => packet.written);
    const summary: CaptureRingSummary = {
      schema: CAPTURE_RING_SCHEMA,
      ringBytes: this.capacity,
      peakUsedBytes: this.peakUsedBytes,
      framesReceived: this.nextIndex - 1,
      framesWritten: this.framesWritten,
      framesDeferred: this.framesDeferred,
      framesLost,
      bytesWritten: this.bytesWritten,
      truncatedTailBytes,
      drainBusyMs: Math.round(this.drainBusyMs * 1000) / 1000,
      drainMBps: this.drainBusyMs > 0 ? Math.round((this.bytesWritten / 1e6 / (this.drainBusyMs / 1000)) * 100) / 100 : null,
      maxFrameWriteMs: Math.round(this.maxFrameWriteMs * 1000) / 1000,
      firstFrameEpochMs: written.length ? written[0].epochMs : null,
      lastFrameEpochMs: written.length ? written[written.length - 1].epochMs : null,
    };
    const lines = this.packets.map((packet) => JSON.stringify(packet)).join('\n');
    try {
      writeFileSync(path.join(this.dir, CAPTURE_FRAMES_FILE), lines ? `${lines}\n` : '');
      writeFileSync(path.join(this.dir, CAPTURE_RING_FILE), `${JSON.stringify(summary, null, 2)}\n`);
    } catch (error) {
      if (!this.failure) throw error;
    }
    if (this.failure) {
      throw new Error(
        `Writing frames to ${this.dir} failed after ${this.framesWritten} frame(s): ${this.failure.message}`
        + (framesLost ? `; ${framesLost} frame(s) held in RAM were not written` : ''),
      );
    }
    return summary;
  }

  private append(bytes: Buffer): void {
    this.frameBytes += bytes.length;
    if (this.dropping) return;
    if (this.head - this.tail + bytes.length > this.capacity) {
      // Defer this frame: forget the part already copied so the frames behind it stay contiguous.
      this.dropping = true;
      this.head = this.frameStart;
      return;
    }
    const physical = this.head % this.capacity;
    const first = Math.min(bytes.length, this.capacity - physical);
    bytes.copy(this.buf, physical, 0, first);
    if (first < bytes.length) bytes.copy(this.buf, 0, first);
    this.head += bytes.length;
    this.peakUsedBytes = Math.max(this.peakUsedBytes, this.head - this.tail);
  }

  private publish(): void {
    const { ticks, epochMs } = this.clock.now();
    const frameIndex = this.nextIndex;
    this.nextIndex += 1;
    const packet: CaptureShortPacket = {
      frameIndex,
      file: this.dropping ? null : frameFileName(frameIndex),
      timingTicks64: ticks.toString(),
      epochMs,
      bytes: this.frameBytes,
      written: false,
    };
    if (this.dropping) {
      packet.deferred = 'ring-full';
      this.framesDeferred += 1;
    } else {
      this.pending.push({ packet, start: this.frameStart, end: this.head });
    }
    this.packets.push(packet);
    this.frameStart = this.head;
    this.frameBytes = 0;
    this.dropping = false;
    this.kick();
  }

  private kick(): void {
    if (this.running || this.failure || this.pending.length === 0) return;
    this.running = true;
    this.idle = this.drain();
  }

  private async drain(): Promise<void> {
    try {
      while (this.pending.length > 0 && !this.failure) {
        const frame = this.pending[0];
        const started = performance.now();
        try {
          await this.writer.write(path.join(this.dir, String(frame.packet.file)), this.view(frame.start, frame.end), frame.packet.epochMs);
        } catch (error) {
          this.fail(error);
          break;
        }
        const elapsed = performance.now() - started;
        this.drainBusyMs += elapsed;
        this.maxFrameWriteMs = Math.max(this.maxFrameWriteMs, elapsed);
        frame.packet.written = true;
        this.framesWritten += 1;
        this.bytesWritten += frame.end - frame.start;
        this.tail = frame.end;
        this.pending.shift();
      }
    } finally {
      this.running = false;
    }
  }

  private view(start: number, end: number): Uint8Array {
    const physical = start % this.capacity;
    const length = end - start;
    if (physical + length <= this.capacity) return this.buf.subarray(physical, physical + length);
    const copy = Buffer.allocUnsafe(length);
    const first = this.capacity - physical;
    this.buf.copy(copy, 0, physical, this.capacity);
    this.buf.copy(copy, first, 0, length - first);
    return copy;
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    this.failure = error instanceof Error ? error : new Error(String(error));
    this.onError?.(this.failure);
  }
}
