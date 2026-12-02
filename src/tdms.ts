/**
 * LBA-REQ-110 (#3 slice 3): capture frames as image-only TDMS splits in the wei05 layout
 * (svelderrainruiz/wei05 docs/formats/tdms-layout.md), for human review in Measurement Data Viewer. wei05 is private, so
 * test/fixtures/tdms/wei05-golden keeps what wei05 `build` wrote for synthetic frames, and its README.md describes the bytes.
 *
 * Every frame is its own segment: group `Images`, one channel `Frame_<captureMs>` of tdsTypeU32 values, one per
 * pixel, each 0x00RRGGBB stored little-endian ([B, G, R, 0] on disk, alpha dropped). A split rolls over before a
 * segment would cross the cap (4 GiB - 1 byte, the FAT32 limit), so an image never spans two files, and every split
 * has a `.tdms_index` companion holding the same lead-in tagged `TDSh` and the metadata. `index.json` is the wei05
 * SeriesManifest that `wei05 pull` reads. A frame enters it only after both files are fsynced and the segment's pixels
 * read back from the drive with the SHA-256 that was written (#3).
 *
 * LBA-REQ-111: a capture writes one series per stream (PNG format), in `tdms/stream-<n>-<width>x<height>`. Every split
 * of a stream's series starts with a metadata-only stream header segment that sets Stream, Width, Height,
 * PixelFormat and SourceFormat on group `Images`, so a viewer knows the resolution before the first image. The image
 * segments after it are byte for byte the ones wei05 `build` writes.
 */
import { createHash, type Hash } from 'node:crypto';
import { closeSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import * as path from 'node:path';
import { inflateSync } from 'node:zlib';
import { nodeCaptureStorageProbe } from './captureStorage';

export const TDMS_SPLIT_CAP_BYTES = 4294967295;
export const TDMS_GROUP = 'Images';
export const TDMS_MANIFEST_FILE = 'index.json';
export const TDMS_LEAD_IN_BYTES = 28;
export const TDMS_PIXEL_FORMAT = 'XRGB U32 LE (0x00RRGGBB)';
/** The writer writes and reads back at most this many bytes at a time, so it can give the drive to PNG frames in between. */
export const TDMS_IO_CHUNK_BYTES = 4 * 1024 * 1024;
const TDMS_TOC = (1 << 1) | (1 << 2) | (1 << 3);
const TDMS_TOC_METADATA_ONLY = (1 << 1) | (1 << 2);
const TDMS_VERSION = 4712;
const NO_RAW_DATA = 0xffffffff;
const RAW_INDEX_LENGTH = 20;
const TDS_TYPE_U32 = 0x07;
const TDS_TYPE_STRING = 0x20;
const PNG_CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 };

export interface XrgbImage {
  width: number;
  height: number;
  /** One little-endian 0x00RRGGBB word per pixel, row by row: [B, G, R, 0]. */
  xrgb: Buffer;
}

/**
 * Decodes an 8-bit, non-interlaced PNG without a palette (ffmpeg's png encoder writes RGBA for gdigrab and RGB for
 * x11grab) straight to XRGB words. Gray becomes R = G = B; alpha is dropped.
 */
export function decodePngToXrgb(png: Uint8Array): XrgbImage {
  const bytes = Buffer.from(png.buffer, png.byteOffset, png.byteLength);
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47 || bytes.readUInt32BE(4) !== 0x0d0a1a0a) throw new Error('frame is not a PNG (bad signature)');
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  let ended = false;
  for (let offset = 8; !ended && offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    if (start + length + 4 > bytes.length) throw new Error(`PNG chunk ${type} runs past the end of the frame`);
    if (offset === 8) {
      if (type !== 'IHDR' || length !== 13) throw new Error('PNG does not start with IHDR');
      width = bytes.readUInt32BE(start);
      height = bytes.readUInt32BE(start + 4);
      const depth = bytes[start + 8];
      const colour = bytes[start + 9];
      const methods = bytes[start + 10] | bytes[start + 11];
      const interlace = bytes[start + 12];
      if (depth !== 8 || !(colour in PNG_CHANNELS) || methods !== 0 || interlace !== 0 || width === 0 || height === 0) {
        throw new Error(`PNG is ${width}x${height}, ${depth}-bit colour type ${colour}, interlace ${interlace}; TDMS frames need 8-bit gray, RGB or RGBA with standard compression and filters, without interlace`);
      }
      channels = PNG_CHANNELS[colour];
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(start, start + length));
    } else if (type === 'IEND') {
      ended = true;
    }
    offset = start + length + 4;
  }
  if (!ended) throw new Error('PNG has no IEND chunk');
  const stride = width * channels;
  const expected = height * (stride + 1);
  let raw: Buffer;
  try {
    // One output chunk larger than the rows: zlib then returns that chunk instead of copying many into a new buffer,
    // so the rows are held once (tdmsFrameRamBytes).
    raw = inflateSync(Buffer.concat(idat), { maxOutputLength: expected, chunkSize: Math.max(64, expected + 1) });
  } catch (error) {
    throw new Error(`PNG image data does not inflate to ${expected} bytes for ${width}x${height}: ${(error as Error).message}`);
  }
  if (raw.length !== expected) throw new Error(`PNG image data is ${raw.length} bytes, expected ${expected} for ${width}x${height}`);
  unfilter(raw, stride, channels, height);
  return { width, height, xrgb: packXrgb(raw, width, height, channels) };
}

/**
 * The most RAM one frame takes from the moment its PNG is copied for TDMS until its segment is read back
 * (LBA-SYS-REQ-004): the PNG copy, its image data joined for zlib, the inflated rows, the XRGB words when they cannot
 * be packed into the rows (gray and RGB), and one read-back chunk.
 */
export function tdmsFrameRamBytes(width: number, height: number, colourType: number, pngBytes: number): number {
  const channels = PNG_CHANNELS[colourType] ?? 4;
  const pixels = width * height;
  const rows = height * (width * channels + 1) + 1;
  return 2 * pngBytes + rows + (channels === 4 ? 0 : pixels * 4) + Math.min(pixels * 4, TDMS_IO_CHUNK_BYTES);
}

/** Reverses the PNG row filters in place (filter byte at the start of each row). */
function unfilter(raw: Buffer, stride: number, bpp: number, height: number): void {
  const rowBytes = stride + 1;
  for (let y = 0; y < height; y += 1) {
    const cur = y * rowBytes + 1;
    const prev = cur - rowBytes;
    const filter = raw[cur - 1];
    if (filter === 0) continue;
    if (filter === 1 || (filter === 4 && y === 0)) {
      // Sub; Paeth on the first row reduces to Sub because the row above is zero.
      for (let i = bpp; i < stride; i += 1) raw[cur + i] += raw[cur + i - bpp];
    } else if (filter === 2) {
      if (y > 0) for (let i = 0; i < stride; i += 1) raw[cur + i] += raw[prev + i];
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const left = i >= bpp ? raw[cur + i - bpp] : 0;
        const up = y > 0 ? raw[prev + i] : 0;
        raw[cur + i] += (left + up) >> 1;
      }
    } else if (filter === 4) {
      for (let i = 0; i < bpp; i += 1) raw[cur + i] += raw[prev + i];
      for (let i = bpp; i < stride; i += 1) {
        const a = raw[cur + i - bpp];
        const b = raw[prev + i];
        const c = raw[prev + i - bpp];
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        raw[cur + i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    } else {
      throw new Error(`PNG row ${y} has unknown filter type ${filter}`);
    }
  }
}

/** Packs unfiltered rows to XRGB words. RGBA packs in place: each word lands before or on its source pixel. */
function packXrgb(raw: Buffer, width: number, height: number, channels: number): Buffer {
  const out = channels === 4 ? raw : Buffer.allocUnsafe(width * height * 4);
  const rowBytes = width * channels + 1;
  const gray = channels < 3;
  let d = 0;
  for (let y = 0; y < height; y += 1) {
    let s = y * rowBytes + 1;
    for (let x = 0; x < width; x += 1) {
      const r = raw[s];
      const g = gray ? r : raw[s + 1];
      const b = gray ? r : raw[s + 2];
      out[d] = b;
      out[d + 1] = g;
      out[d + 2] = r;
      out[d + 3] = 0;
      d += 4;
      s += channels;
    }
  }
  return out.subarray(0, d);
}

function u32(value: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function lengthPrefixed(text: string): Buffer {
  const body = Buffer.from(text, 'utf8');
  return Buffer.concat([u32(body.length), body]);
}

/** The metadata of one image segment: root `/`, group `/'Images'`, channel `/'Images'/'<channel>'` (U32 x valueCount). */
export function tdmsImageMetadata(channel: string, valueCount: number): Buffer {
  const count = Buffer.alloc(8);
  count.writeBigUInt64LE(BigInt(valueCount));
  return Buffer.concat([
    u32(3),
    lengthPrefixed('/'), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'`), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'/'${channel}'`), u32(RAW_INDEX_LENGTH), u32(TDS_TYPE_U32), u32(1), count,
    u32(1), lengthPrefixed('NI_ChannelName'), u32(TDS_TYPE_STRING), lengthPrefixed(channel),
  ]);
}

/** 28-byte lead-in: tag, ToC (metadata | raw data | new object list; no raw data for a header), version 4712, next-segment and raw-data offsets. */
export function tdmsLeadIn(tag: 'TDSm' | 'TDSh', metadataLength: number, rawLength: number): Buffer {
  const b = Buffer.alloc(TDMS_LEAD_IN_BYTES);
  b.write(tag, 0, 'latin1');
  b.writeUInt32LE(rawLength > 0 ? TDMS_TOC : TDMS_TOC_METADATA_ONLY, 4);
  b.writeUInt32LE(TDMS_VERSION, 8);
  b.writeBigUInt64LE(BigInt(metadataLength + rawLength), 12);
  b.writeBigUInt64LE(BigInt(metadataLength), 20);
  return b;
}

/** LBA-REQ-111: what a stream's header tells a viewer about every image in its series. */
export interface TdmsStreamInfo {
  stream: number;
  width: number;
  height: number;
  bitDepth: number;
  colourType: number;
}

const PNG_COLOUR_NAMES: Record<number, string> = { 0: 'gray', 2: 'RGB', 4: 'gray+alpha', 6: 'RGBA' };

/** The folder of a stream's series, under the capture's `tdms` folder. */
export function tdmsStreamDirName(info: TdmsStreamInfo): string {
  return `stream-${info.stream}-${info.width}x${info.height}`;
}

/** The metadata of a stream header segment: root `/`, then group `/'Images'` with the stream's properties. */
export function tdmsStreamHeaderMetadata(info: TdmsStreamInfo): Buffer {
  const u32Property = (name: string, value: number): Buffer => Buffer.concat([lengthPrefixed(name), u32(TDS_TYPE_U32), u32(value)]);
  const stringProperty = (name: string, value: string): Buffer => Buffer.concat([lengthPrefixed(name), u32(TDS_TYPE_STRING), lengthPrefixed(value)]);
  const source = `PNG ${info.bitDepth}-bit ${PNG_COLOUR_NAMES[info.colourType]}`;
  return Buffer.concat([
    u32(2),
    lengthPrefixed('/'), u32(NO_RAW_DATA), u32(0),
    lengthPrefixed(`/'${TDMS_GROUP}'`), u32(NO_RAW_DATA), u32(5),
    u32Property('Stream', info.stream),
    u32Property('Width', info.width),
    u32Property('Height', info.height),
    stringProperty('PixelFormat', TDMS_PIXEL_FORMAT),
    stringProperty('SourceFormat', source),
  ]);
}

/** wei05 ManifestFrameEntry (PascalCase, because wei05 reads index.json with case-sensitive System.Text.Json). */
export interface TdmsFrameEntry {
  CaptureMs: number;
  SplitPath: string;
  AbsoluteByteOffset: number;
  ByteLength: number;
  TdmsValueOffset: number;
  Width: number;
  Height: number;
  PngSha256Hex: string;
  PixelSha256Hex: string;
}

export interface TdmsSplitEntry {
  SplitPath: string;
  StartMs: number;
  EndMs: number;
  ByteSize: number;
  Sha256Hex: string;
}

export interface TdmsSeriesManifest {
  NorthStarPath: string;
  Frames: TdmsFrameEntry[];
  Splits: TdmsSplitEntry[];
  Hits: never[];
}

export class TdmsSpaceError extends Error {
  readonly code = 'TDMS_LOW_SPACE';
}

/** A segment whose pixels did not read back from the drive as they were written (#3: a frame counts once read back). */
export class TdmsVerifyError extends Error {
  readonly code = 'TDMS_VERIFY';
}

/** The file calls the writer makes; tests replace them to simulate short writes and failing drives. */
export interface TdmsFileIo {
  open(file: string): number;
  write(fd: number, data: Uint8Array, offset: number, length: number, position: number): number;
  read(fd: number, data: Uint8Array, offset: number, length: number, position: number): number;
  sync(fd: number): void;
  truncate(fd: number, length: number): void;
  close(fd: number): void;
}

export const nodeTdmsFileIo: TdmsFileIo = {
  open: (file) => openSync(file, 'w+'),
  write: (fd, data, offset, length, position) => writeSync(fd, data, offset, length, position),
  read: (fd, data, offset, length, position) => readSync(fd, data, offset, length, position),
  sync: (fd) => fsyncSync(fd),
  truncate: (fd, length) => ftruncateSync(fd, length),
  close: (fd) => closeSync(fd),
};

export interface TdmsSeriesOptions {
  capBytes?: number;
  /** Refuse a segment that would leave less than this many bytes free on the drive (0: no check). */
  minFreeBytes?: number;
  freeBytes?: (dir: string) => number;
  io?: TdmsFileIo;
  /** LBA-REQ-111: start every split with this stream's header segment, and take only images of its size. */
  stream?: TdmsStreamInfo;
  /** LBA-SYS-REQ-005: called before each write chunk and each fsync, so the worker can wait while PNG frames wait. */
  pace?: () => void;
  /** Bytes per write and read-back chunk (TDMS_IO_CHUNK_BYTES); tests make it small. */
  ioChunkBytes?: number;
}

interface OpenSplit {
  path: string;
  fd: number;
  indexFd: number;
  length: number;
  indexLength: number;
  frames: number;
  hash: Hash;
  startMs: number;
  endMs: number;
  /** A failed write could not be cut back off one of the files: the split and its frames stay out of index.json. */
  torn: boolean;
}

const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex').toUpperCase();

/** Writes `images-NNNNN.tdms` splits (and their `.tdms_index` companions) into one folder, then `index.json`. */
export class TdmsSeriesWriter {
  readonly capBytes: number;
  readonly minFreeBytes: number;
  readonly stream: TdmsStreamInfo | undefined;
  private readonly freeBytes: (dir: string) => number;
  private readonly io: TdmsFileIo;
  private readonly pace: (() => void) | undefined;
  private readonly ioChunkBytes: number;
  private readBack: Buffer | undefined;
  private readonly header: { segment: Buffer; index: Buffer } | undefined;
  private split: OpenSplit | undefined;
  private splitCount = 0;
  private finished = false;
  private readonly frames: TdmsFrameEntry[] = [];
  private readonly splits: TdmsSplitEntry[] = [];

  constructor(readonly dir: string, options: TdmsSeriesOptions = {}) {
    this.capBytes = options.capBytes ?? TDMS_SPLIT_CAP_BYTES;
    this.minFreeBytes = options.minFreeBytes ?? 0;
    this.freeBytes = options.freeBytes ?? ((target) => nodeCaptureStorageProbe.freeBytes(target));
    this.io = options.io ?? nodeTdmsFileIo;
    this.pace = options.pace;
    this.ioChunkBytes = options.ioChunkBytes ?? TDMS_IO_CHUNK_BYTES;
    this.stream = options.stream;
    if (this.stream) {
      const metadata = tdmsStreamHeaderMetadata(this.stream);
      this.header = {
        segment: Buffer.concat([tdmsLeadIn('TDSm', metadata.length, 0), metadata]),
        index: Buffer.concat([tdmsLeadIn('TDSh', metadata.length, 0), metadata]),
      };
    }
    mkdirSync(dir, { recursive: true });
  }

  /** Decodes, packs and appends one PNG frame as its own segment. */
  append(captureMs: number, png: Uint8Array): TdmsFrameEntry {
    return this.appendImage(captureMs, decodePngToXrgb(png), png);
  }

  appendImage(captureMs: number, image: XrgbImage, png: Uint8Array): TdmsFrameEntry {
    if (this.finished) throw new Error('the TDMS series is already finished');
    if (this.stream && (image.width !== this.stream.width || image.height !== this.stream.height)) {
      throw new Error(`frame is ${image.width}x${image.height}, but stream ${this.stream.stream} is ${this.stream.width}x${this.stream.height}`);
    }
    const channel = `Frame_${captureMs}`;
    const metadata = tdmsImageMetadata(channel, image.width * image.height);
    const rawLength = image.xrgb.length;
    const segmentLength = TDMS_LEAD_IN_BYTES + metadata.length + rawLength;
    const indexEntryLength = TDMS_LEAD_IN_BYTES + metadata.length;
    if (this.split?.torn) this.closeSplit();
    if (this.split && this.split.frames > 0 && this.split.length + segmentLength > this.capBytes) this.closeSplit();
    if (this.minFreeBytes > 0) {
      const free = this.freeBytes(this.dir);
      // Both files grow: the segment and its index entry, and on a new split the stream header in each.
      const opening = this.split || !this.header ? 0 : this.header.segment.length + this.header.index.length;
      const needed = segmentLength + indexEntryLength + opening;
      if (free - needed < this.minFreeBytes) {
        throw new TdmsSpaceError(
          `${this.dir} has ${(free / 1024 ** 3).toFixed(1)} GiB free; another ${(needed / 1024 ** 2).toFixed(1)} MiB frame would go below the ${(this.minFreeBytes / 1024 ** 3).toFixed(1)} GiB minimum`,
        );
      }
    }
    const split = this.split ?? this.openSplit();
    const header = Buffer.concat([tdmsLeadIn('TDSm', metadata.length, rawLength), metadata]);
    const indexEntry = Buffer.concat([tdmsLeadIn('TDSh', metadata.length, rawLength), metadata]);
    const segmentStart = split.length;
    const pixelSha = sha256Hex(image.xrgb);
    try {
      this.writeAll(split.fd, header, segmentStart);
      this.writeAll(split.fd, image.xrgb, segmentStart + header.length);
      this.writeAll(split.indexFd, indexEntry, split.indexLength);
      this.pace?.();
      this.io.sync(split.fd);
      this.io.sync(split.indexFd);
      this.verify(split.fd, segmentStart + header.length, rawLength, pixelSha);
    } catch (error) {
      this.rollBack(split, segmentStart, error);
      throw error;
    }
    split.hash.update(header);
    split.hash.update(image.xrgb);
    split.length += segmentLength;
    split.indexLength += indexEntry.length;
    split.frames += 1;
    if (split.startMs < 0) split.startMs = captureMs;
    split.endMs = captureMs;
    const entry: TdmsFrameEntry = {
      CaptureMs: captureMs,
      SplitPath: split.path,
      AbsoluteByteOffset: segmentStart + header.length,
      ByteLength: rawLength,
      TdmsValueOffset: 0,
      Width: image.width,
      Height: image.height,
      PngSha256Hex: sha256Hex(png),
      PixelSha256Hex: pixelSha,
    };
    this.frames.push(entry);
    return entry;
  }

  /** Closes the open split and writes index.json; returns the manifest. */
  finish(): TdmsSeriesManifest {
    if (!this.finished) {
      this.finished = true;
      if (this.split) this.closeSplit();
    }
    const manifest: TdmsSeriesManifest = { NorthStarPath: '', Frames: this.frames, Splits: this.splits, Hits: [] };
    writeFileSync(path.join(this.dir, TDMS_MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  }

  private writeAll(fd: number, data: Uint8Array, position: number): void {
    for (let done = 0; done < data.length;) {
      this.pace?.();
      const wrote = this.io.write(fd, data, done, Math.min(data.length - done, this.ioChunkBytes), position + done);
      if (!(wrote > 0)) throw new Error(`TDMS write made no progress at byte ${position + done}`);
      done += wrote;
    }
  }

  /** Reads the segment's pixels back from the drive, a chunk at a time, and checks them against the pixels written. */
  private verify(fd: number, position: number, length: number, pixelSha: string): void {
    const size = Math.min(length, this.ioChunkBytes);
    if (!this.readBack || this.readBack.length < size) this.readBack = Buffer.allocUnsafe(size);
    const chunk = this.readBack;
    const hash = createHash('sha256');
    for (let done = 0; done < length;) {
      const read = this.io.read(fd, chunk, 0, Math.min(chunk.length, length - done), position + done);
      if (!(read > 0)) throw new TdmsVerifyError(`TDMS read-back ended at byte ${position + done} of a ${length}-byte image`);
      hash.update(chunk.subarray(0, read));
      done += read;
    }
    const readSha = hash.digest('hex').toUpperCase();
    if (readSha !== pixelSha) throw new TdmsVerifyError(`the pixels read back at byte ${position} have SHA-256 ${readSha}, not the ${pixelSha} written`);
  }

  /**
   * Cuts both files back to their last whole segment, so a reader never meets a torn one. If either cut fails, the
   * split is torn: it takes no more frames, and it and its frames stay out of index.json.
   */
  private rollBack(split: OpenSplit, segmentStart: number, error: unknown): void {
    for (const [fd, length] of [[split.fd, segmentStart], [split.indexFd, split.indexLength]]) {
      try {
        this.io.truncate(fd, length);
      } catch {
        split.torn = true;
      }
    }
    if (split.torn && error instanceof Error) {
      error.message += `; ${path.basename(split.path)} could not be cut back to its last whole segment, so it and its frames are left out of ${TDMS_MANIFEST_FILE}`;
    }
  }

  private openSplit(): OpenSplit {
    const number = this.splitCount + 1;
    const file = path.join(this.dir, `images-${String(number).padStart(5, '0')}.tdms`);
    const fd = this.io.open(file);
    let indexFd: number | undefined;
    try {
      indexFd = this.io.open(`${file}_index`);
      if (this.header) {
        this.writeAll(fd, this.header.segment, 0);
        this.writeAll(indexFd, this.header.index, 0);
      }
    } catch (error) {
      this.io.close(fd);
      if (indexFd !== undefined) this.io.close(indexFd);
      rmSync(file, { force: true });
      rmSync(`${file}_index`, { force: true });
      throw error;
    }
    this.splitCount = number;
    const hash = createHash('sha256');
    if (this.header) hash.update(this.header.segment);
    this.split = {
      path: file,
      fd,
      indexFd,
      length: this.header?.segment.length ?? 0,
      indexLength: this.header?.index.length ?? 0,
      frames: 0,
      hash,
      startMs: -1,
      endMs: -1,
      torn: false,
    };
    return this.split;
  }

  private closeSplit(): void {
    const split = this.split as OpenSplit;
    this.split = undefined;
    this.io.close(split.fd);
    this.io.close(split.indexFd);
    if (split.frames === 0 || split.torn) {
      // A split without an image, or a torn one, is not left behind for a reader; the next split takes its number.
      for (let i = this.frames.length - 1; i >= 0 && this.frames[i].SplitPath === split.path; i -= 1) this.frames.pop();
      this.splitCount -= 1;
      try {
        rmSync(split.path, { force: true });
        rmSync(`${split.path}_index`, { force: true });
      } catch {
        /* it is out of index.json either way, and the next split with its number starts it afresh */
      }
      return;
    }
    this.splits.push({ SplitPath: split.path, StartMs: split.startMs, EndMs: split.endMs, ByteSize: split.length, Sha256Hex: split.hash.digest('hex').toUpperCase() });
  }
}
