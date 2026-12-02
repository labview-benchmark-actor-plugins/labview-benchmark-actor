/**
 * LBA-REQ-110: the TDMS worker thread. It decodes each selected PNG frame and appends it to the series, so PNG
 * inflation and the large XRGB writes never run on the extension host's main thread.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { decodePngToXrgb, TdmsSeriesWriter } from './tdms';

export interface TdmsWorkerData {
  dir: string;
  minFreeBytes?: number;
  capBytes?: number;
}

export type TdmsRequest =
  | { type: 'frame'; captureMs: number; png: Uint8Array }
  | { type: 'finish' };

/** Every frame request gets exactly one `frame` reply; `error` is set only on the reply that stopped the series. */
export type TdmsResponse =
  | { type: 'frame'; captureMs: number; ok: true; bytes: number; decodeMs: number; writeMs: number }
  | { type: 'frame'; captureMs: number; ok: false; error?: string; code?: string }
  | { type: 'finished'; frames: number; splits: number; bytes: number; error?: string };

const describe = (error: unknown): { error: string; code?: string } => {
  const { message, code } = error as { message: string; code?: unknown };
  return { error: message, ...(typeof code === 'string' ? { code } : {}) };
};

export function createTdmsWorkerHandler(data: TdmsWorkerData, post: (message: TdmsResponse) => void): (message: TdmsRequest) => void {
  let writer: TdmsSeriesWriter | undefined;
  let stopped: { error: string; code?: string } | undefined;
  let reported = false;
  let bytes = 0;
  try {
    writer = new TdmsSeriesWriter(data.dir, { minFreeBytes: data.minFreeBytes, capBytes: data.capBytes });
  } catch (error) {
    stopped = describe(error);
  }
  return (message) => {
    if (message.type === 'finish') {
      if (!writer) {
        post({ type: 'finished', frames: 0, splits: 0, bytes: 0, error: (stopped as { error: string }).error });
        return;
      }
      try {
        const manifest = writer.finish();
        post({ type: 'finished', frames: manifest.Frames.length, splits: manifest.Splits.length, bytes, ...(stopped ? { error: stopped.error } : {}) });
      } catch (error) {
        post({ type: 'finished', frames: 0, splits: 0, bytes, error: describe(error).error });
      }
      return;
    }
    if (!stopped && writer) {
      try {
        const decodeStart = performance.now();
        const image = decodePngToXrgb(message.png);
        const writeStart = performance.now();
        writer.appendImage(message.captureMs, image, message.png);
        const done = performance.now();
        bytes += image.xrgb.length;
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
