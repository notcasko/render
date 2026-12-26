import UPNG from 'upng-js';
import type { PixelRoi } from './glRasterizer';
import { yieldToMain } from './rasterizer';
import { encodeSingleWebpFrame, ensureWebpEncoderReady } from './webpWorker';
export { ensureWebpEncoderReady };

// Round cumulative timestamps so fractional frame periods do not drift over a long sequence.
function frameDelay(index: number, period: number): number {
  return Math.round((index + 1) * period) - Math.round(index * period);
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const len = bytes.byteLength;
  const chunkSize = 0x8000;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    chunks.push(String.fromCharCode.apply(null, chunk as unknown as number[]));
  }
  return btoa(chunks.join(''));
}

/**
 * Converts encoded image bytes into an `<img src>` / `<a download>` URL.
 * Prefers `URL.createObjectURL` in browsers to avoid base64 inflation on large animations.
 */
export function bytesToMediaUrl(bytes: Uint8Array, mimeType: string): string {
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob !== 'undefined') {
    const exactBytes =
      bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes.slice();
    return URL.createObjectURL(new Blob([exactBytes as BlobPart], { type: mimeType }));
  }
  return `data:${mimeType};base64,${uint8ArrayToBase64(bytes)}`;
}

/**
 * Persistent fixed-size Web Worker pool with zero-copy Transferable dispatch
 * and event-driven backpressure when producers run faster than worker threads.
 */
class WorkerTaskPool<Req extends { id: number }, Res extends { id: number; error?: string }> {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly waiters: { resolve: (w: Worker) => void; reject: (err: unknown) => void }[] = [];
  private readonly roomWaiters: (() => void)[] = [];
  private readonly pending = new Map<number, { resolve: (r: Res) => void; reject: (err: unknown) => void }>();
  private readonly maxWorkers: number;
  private broken = false;
  private nextJobId = 1;

  constructor(createWorker: () => Worker, maxWorkers: number) {
    this.maxWorkers = maxWorkers;
    try {
      for (let i = 0; i < maxWorkers; i++) {
        const w = createWorker();
        w.onmessage = (e: MessageEvent<Res>) => {
          const entry = this.pending.get(e.data.id);
          this.pending.delete(e.data.id);
          this.releaseWorker(w);
          if (e.data.error) {
            entry?.reject(new Error(e.data.error));
          } else {
            entry?.resolve(e.data);
          }
        };
        w.onerror = (err) => {
          this.broken = true;
          for (const [, p] of this.pending) p.reject(err);
          this.pending.clear();
          this.terminateAll();
        };
        this.workers.push(w);
        this.idle.push(w);
      }
    } catch {
      this.broken = true;
      this.terminateAll();
    }
  }

  public isUsable(): boolean {
    return !this.broken && this.workers.length > 0;
  }

  public get capacity(): number {
    return this.maxWorkers;
  }

  private terminateAll(): void {
    for (const w of this.workers) {
      try { w.terminate(); } catch {}
    }
    this.workers.length = 0;
    this.idle.length = 0;
    const err = new Error('Worker pool terminated');
    while (this.waiters.length > 0) {
      this.waiters.shift()!.reject(err);
    }
    while (this.roomWaiters.length > 0) {
      this.roomWaiters.shift()!();
    }
  }

  private acquireWorker(): Promise<Worker> {
    if (!this.isUsable()) {
      return Promise.reject(new Error('Worker pool unavailable'));
    }
    const free = this.idle.pop();
    if (free) return Promise.resolve(free);
    return new Promise<Worker>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  private releaseWorker(w: Worker): void {
    if (this.broken) return;
    const next = this.waiters.shift();
    if (next) {
      next.resolve(w);
    } else {
      this.idle.push(w);
    }
    const room = this.roomWaiters.shift();
    if (room) room();
  }

  public async waitForQueueRoom(maxQueued: number): Promise<void> {
    while (this.isUsable() && this.waiters.length >= maxQueued) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
  }

  public enqueue(msg: Req, transfers: Transferable[]): Promise<Res> {
    if (!this.isUsable()) {
      return Promise.reject(new Error('Worker pool unavailable'));
    }
    // Always mint a pool-unique job ID so concurrent encoders sharing this pool never collide in `pending`
    const jobId = this.nextJobId++;
    const wireMsg = { ...msg, id: jobId };
    return new Promise<Res>((resolve, reject) => {
      this.acquireWorker().then((w) => {
        if (this.broken) {
          reject(new Error('Worker pool broken'));
          return;
        }
        this.pending.set(jobId, { resolve, reject });
        try {
          w.postMessage(wireMsg, transfers);
        } catch (err) {
          this.pending.delete(jobId);
          this.releaseWorker(w);
          reject(err);
        }
      }, reject);
    });
  }
}

function getPoolConcurrency(): number {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return Math.max(2, Math.min(10, hc));
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

// ============================================================================
// SHARED FRAME DIFFING & RECT UTILITIES (APNG + WEBP)
// ============================================================================

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x04030201]).buffer)[0] === 0x01;

interface AnimFrameRect {
  nx: number;
  ny: number;
  nw: number;
  nh: number;
  blend: number;
}

interface FramePatch extends AnimFrameRect {
  start: number;
  length: number;
  idatCrc?: number;
  alpha?: boolean;
}

export interface AnimationSource {
  blob: Blob;
  patches: FramePatch[];
  period: number;
}

interface EncodedAnimation {
  bytes: Uint8Array;
  dataUrl: string;
  playback?: AnimationSource;
}

// Keep offsets into the download Blob, never another copy of the animation.
function animatedResult(bytes: Uint8Array<ArrayBuffer>, type: string, patches: FramePatch[], period: number): EncodedAnimation {
  const blob = new Blob([bytes], { type });
  return { bytes, dataUrl: URL.createObjectURL(blob), playback: { blob, patches, period } };
}

// Wrap just one compressed dirty rectangle for the browser's still-image
// decoder. This also works where WebCodecs ImageDecoder isn't available.
export function patchBlob({ blob, patches }: AnimationSource, index: number): Blob {
  const { start, length, nw, nh, alpha, idatCrc } = patches[index];
  const payload = blob.slice(start, start + length);
  if (blob.type === 'image/webp') {
    const header = new Uint8Array(alpha ? 30 : 12);
    const dv = new DataView(header.buffer);
    writeFourCC(header, 0, 'RIFF');
    dv.setUint32(4, header.length + length - 8, true);
    writeFourCC(header, 8, 'WEBP');
    if (alpha) {
      writeFourCC(header, 12, 'VP8X');
      dv.setUint32(16, 10, true);
      header[20] = 0x10;
      writeUint24LE(header, 24, nw - 1);
      writeUint24LE(header, 27, nh - 1);
    }
    return new Blob([header, payload], { type: blob.type });
  }
  const header = new Uint8Array(41);
  const dv = new DataView(header.buffer);
  header.set([137, 80, 78, 71, 13, 10, 26, 10]);
  dv.setUint32(8, 13);
  writeFourCC(header, 12, 'IHDR');
  dv.setUint32(16, nw);
  dv.setUint32(20, nh);
  header.set([8, 6], 24);
  dv.setUint32(29, crc32Range(header, 12, 17));
  dv.setUint32(33, length);
  writeFourCC(header, 37, 'IDAT');
  const checksum = new DataView(new ArrayBuffer(4));
  checksum.setUint32(0, idatCrc!);
  return new Blob([header, payload, checksum, blob.slice(-12)], { type: blob.type });
}

function computeRoiScanWindow(
  idx: number,
  w: number,
  h: number,
  roiHint?: PixelRoi,
  prevRoi?: PixelRoi | null
): { scanX0: number; scanY0: number; scanX1: number; scanY1: number; useRoi: boolean } {
  let scanX0 = 0;
  let scanY0 = 0;
  let scanX1 = w;
  let scanY1 = h;
  const useRoi = Boolean(idx > 0 && roiHint && prevRoi);
  if (idx > 0 && roiHint && prevRoi) {
    const aOk = roiHint.w > 0 && roiHint.h > 0;
    const bOk = prevRoi.w > 0 && prevRoi.h > 0;
    if (aOk && bOk) {
      scanX0 = Math.max(0, Math.min(roiHint.x, prevRoi.x));
      scanY0 = Math.max(0, Math.min(roiHint.y, prevRoi.y));
      scanX1 = Math.min(w, Math.max(roiHint.x + roiHint.w, prevRoi.x + prevRoi.w));
      scanY1 = Math.min(h, Math.max(roiHint.y + roiHint.h, prevRoi.y + prevRoi.h));
    } else if (aOk) {
      scanX0 = Math.max(0, roiHint.x);
      scanY0 = Math.max(0, roiHint.y);
      scanX1 = Math.min(w, roiHint.x + roiHint.w);
      scanY1 = Math.min(h, roiHint.y + roiHint.h);
    } else if (bOk) {
      scanX0 = Math.max(0, prevRoi.x);
      scanY0 = Math.max(0, prevRoi.y);
      scanX1 = Math.min(w, prevRoi.x + prevRoi.w);
      scanY1 = Math.min(h, prevRoi.y + prevRoi.h);
    } else {
      scanX0 = scanY0 = scanX1 = scanY1 = 0;
    }
  }
  return { scanX0, scanY0, scanX1, scanY1, useRoi };
}

function updatePrevFrameBuffer(
  prev32: Uint32Array,
  cur32: Uint32Array,
  w: number,
  scanX0: number,
  scanY0: number,
  scanX1: number,
  scanY1: number,
  useRoi: boolean
): void {
  if (useRoi) {
    const span = scanX1 - scanX0;
    if (span > 0) {
      for (let y = scanY0; y < scanY1; y++) {
        const row = y * w + scanX0;
        prev32.set(cur32.subarray(row, row + span), row);
      }
    }
  } else {
    prev32.set(cur32);
  }
}

// ============================================================================
// WEBP STREAMING & WORKER-PARALLEL ANIMATED MUXER (VP8X + ANIM + ANMF)
// ============================================================================

export interface WebpEncodeOptions {
  lossless?: boolean;
  quality?: number;
}

interface WebpWorkerReq {
  id: number;
  width: number;
  height: number;
  lossless: boolean;
  quality: number;
  buf: ArrayBuffer;
}

interface WebpWorkerRes {
  id: number;
  buf: ArrayBuffer;
  error?: string;
}

let cachedWebpPool: WorkerTaskPool<WebpWorkerReq, WebpWorkerRes> | null | undefined = undefined;

function getWebpWorkerPool(): WorkerTaskPool<WebpWorkerReq, WebpWorkerRes> | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (cachedWebpPool === undefined) {
    const pool = new WorkerTaskPool<WebpWorkerReq, WebpWorkerRes>(
      () => new Worker(new URL('./webpWorker.ts', import.meta.url), { type: 'module' }),
      getPoolConcurrency()
    );
    cachedWebpPool = pool.isUsable() ? pool : null;
  } else if (cachedWebpPool && !cachedWebpPool.isUsable()) {
    cachedWebpPool = null;
  }
  return cachedWebpPool;
}

function writeUint24LE(buf: Uint8Array, offset: number, val: number): void {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
  buf[offset + 2] = (val >>> 16) & 0xff;
}

function writeFourCC(buf: Uint8Array, offset: number, fourcc: string): void {
  buf[offset] = fourcc.charCodeAt(0);
  buf[offset + 1] = fourcc.charCodeAt(1);
  buf[offset + 2] = fourcc.charCodeAt(2);
  buf[offset + 3] = fourcc.charCodeAt(3);
}

/**
 * Extracts raw WebP frame bitstream subchunks (`ALPH`, `VP8 `, `VP8L`) from a single-frame
 * WebP RIFF container so they can be embedded directly inside an `ANMF` animation frame chunk.
 */
function extractWebpBitstreamChunks(singleWebp: Uint8Array): Uint8Array {
  if (
    singleWebp.byteLength < 12 ||
    singleWebp[0] !== 0x52 || singleWebp[1] !== 0x49 || singleWebp[2] !== 0x46 || singleWebp[3] !== 0x46 ||
    singleWebp[8] !== 0x57 || singleWebp[9] !== 0x45 || singleWebp[10] !== 0x42 || singleWebp[11] !== 0x50
  ) {
    throw new Error('Invalid single-frame WebP RIFF container');
  }

  const dv = new DataView(singleWebp.buffer, singleWebp.byteOffset, singleWebp.byteLength);
  const slices: Uint8Array[] = [];
  let totalEvenLen = 0;
  let pos = 12;

  while (pos + 8 <= singleWebp.byteLength) {
    const tag = String.fromCharCode(singleWebp[pos], singleWebp[pos + 1], singleWebp[pos + 2], singleWebp[pos + 3]);
    const chunkLen = dv.getUint32(pos + 4, true);
    const paddedChunkSpan = 8 + chunkLen + (chunkLen & 1);
    if (pos + 8 + chunkLen > singleWebp.byteLength) break;

    if (tag === 'ALPH' || tag === 'VP8 ' || tag === 'VP8L') {
      const part = singleWebp.subarray(pos, pos + paddedChunkSpan);
      if (part.length === paddedChunkSpan) slices.push(part);
      else {
        const padded = new Uint8Array(paddedChunkSpan);
        padded.set(part);
        slices.push(padded);
      }
      totalEvenLen += paddedChunkSpan;
    }
    pos += paddedChunkSpan;
  }

  if (slices.length && slices[0].byteOffset + totalEvenLen ===
      slices[slices.length - 1].byteOffset + slices[slices.length - 1].byteLength &&
      slices.every(part => part.buffer === singleWebp.buffer)) {
    return new Uint8Array(singleWebp.buffer, slices[0].byteOffset, totalEvenLen);
  }
  const out = new Uint8Array(totalEvenLen);
  let off = 0;
  for (let i = 0; i < slices.length; i++) {
    out.set(slices[i], off);
    off += slices[i].byteLength;
  }
  return out;
}

/**
 * Streams rendered 32-bit RGBA frames into parallel `@jsquash/webp` Web Workers,
 * applying even-aligned dirty-rect diffs and lossless alpha-preserving OVER blending,
 * then muxes them into an animated RIFF `.webp` (`VP8X` + `ANIM` + `ANMF`).
 */
export class WebpStreamEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly delayMs: number;
  private readonly lossless: boolean;
  private readonly quality: number;
  private readonly workerPool: WorkerTaskPool<WebpWorkerReq, WebpWorkerRes> | null;
  private readonly fallbackMaxConcurrency = 4;
  private prev32: Uint32Array;
  private prevRoi: PixelRoi | null = null;
  private rects: AnimFrameRect[] = [];
  private rawSingleFrames: Uint8Array[] = [];
  private jobs: Promise<void>[] = [];
  private activeCount = 0;
  private waiters: (() => void)[] = [];
  private roomWaiters: (() => void)[] = [];
  private frameIndex = 0;

  constructor(width: number, height: number, delayMs: number, options?: WebpEncodeOptions) {
    this.width = width;
    this.height = height;
    this.delayMs = Math.min(0xffffff, Math.max(0, delayMs));
    this.lossless = options?.lossless ?? true;
    this.quality = options?.quality ?? 95;
    this.workerPool = getWebpWorkerPool();
    this.prev32 = new Uint32Array(width * height);
  }

  private acquireFallbackSlot(): Promise<void> {
    if (this.activeCount < this.fallbackMaxConcurrency) {
      this.activeCount++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.activeCount++;
        resolve();
      });
    });
  }

  private releaseFallbackSlot(): void {
    this.activeCount--;
    const next = this.waiters.shift();
    if (next) next();
    const room = this.roomWaiters.shift();
    if (room) room();
  }

  public async pushFrame(rgba: Uint8Array, roiHint?: PixelRoi): Promise<void> {
    const idx = this.frameIndex++;
    // A 4096-wide NP frame alone occupies 29–36 MiB. Bound active jobs
    // as well as queued jobs before allocating another full-size copy.
    if (this.width * this.height >= 6_000_000 && idx >= 2) await this.jobs[idx - 2];
    const w = this.width;
    const h = this.height;
    const cur32 = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
    const { scanX0, scanY0, scanX1, scanY1, useRoi } = computeRoiScanWindow(idx, w, h, roiHint, this.prevRoi);

    const rect: AnimFrameRect =
      idx === 0
        ? { nx: 0, ny: 0, nw: w, nh: h, blend: 0 }
        : findDirtyRectAndBlend(this.prev32, cur32, w, h, scanX0, scanY0, scanX1, scanY1, true, this.lossless);

    const isEmptyDelta = idx > 0 && rect.nw === 1 && rect.nh === 1 && cur32[0] === this.prev32[0];
    const zeroUnchanged = idx > 0 && rect.blend === 1 && this.lossless;
    const frameLossless = this.lossless || isEmptyDelta;
    const rawBuf = packTightRect(rgba, zeroUnchanged ? this.prev32 : null, w, rect.nx, rect.ny, rect.nw, rect.nh, zeroUnchanged || isEmptyDelta);

    updatePrevFrameBuffer(this.prev32, cur32, w, scanX0, scanY0, scanX1, scanY1, useRoi);
    if (roiHint) {
      this.prevRoi = { x: roiHint.x, y: roiHint.y, w: roiHint.w, h: roiHint.h };
    }
    this.rects.push(rect);

    const pool = this.workerPool;
    if (pool && pool.isUsable()) {
      const maxQueued = rect.nw * rect.nh >= 2_000_000 ? Math.min(pool.capacity, 3) : pool.capacity;
      await pool.waitForQueueRoom(maxQueued);
      const job = pool
        .enqueue({ id: idx, width: rect.nw, height: rect.nh, lossless: frameLossless, quality: this.quality, buf: rawBuf }, [rawBuf])
        .then((res) => {
          this.rawSingleFrames[idx] = new Uint8Array(res.buf);
        })
        .catch(async (err) => {
          if (rawBuf.byteLength !== rect.nw * rect.nh * 4) throw err;
          this.rawSingleFrames[idx] = await encodeSingleWebpFrame(
            new Uint8Array(rawBuf),
            rect.nw,
            rect.nh,
            frameLossless,
            this.quality
          );
        });
      this.jobs.push(job);
      return;
    }

    while (this.waiters.length >= this.fallbackMaxConcurrency) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }

    const job = this.acquireFallbackSlot().then(async () => {
      try {
        this.rawSingleFrames[idx] = await encodeSingleWebpFrame(
          new Uint8Array(rawBuf),
          rect.nw,
          rect.nh,
          frameLossless,
          this.quality
        );
      } finally {
        this.releaseFallbackSlot();
      }
    });
    this.jobs.push(job);
  }

  public async finish(
    onProgress?: (completed: number, total: number) => void
  ): Promise<EncodedAnimation> {
    const totalFrames = this.jobs.length;
    if (onProgress) {
      let doneCount = 0;
      await Promise.all(
        this.jobs.map((p) =>
          p.then(() => {
            doneCount++;
            onProgress(doneCount, totalFrames);
          })
        )
      );
    } else {
      await Promise.all(this.jobs);
    }

    if (totalFrames === 1) {
      const single = this.rawSingleFrames[0];
      return {
        bytes: single,
        dataUrl: bytesToMediaUrl(single, 'image/webp'),
      };
    }

    const framePayloads: Uint8Array[] = new Array(totalFrames);
    // Header layout: RIFF(12) + VP8X(18) + ANIM(14) = 44 bytes
    let totalSize = 12 + 18 + 14;
    for (let i = 0; i < totalFrames; i++) {
      const payload = extractWebpBitstreamChunks(this.rawSingleFrames[i]);
      framePayloads[i] = payload;
      totalSize += 8 + 16 + payload.byteLength;
    }

    if (totalSize > 0xffffffff) {
      throw new Error('WebP exceeds the 4 GiB format limit. Choose a shorter frame range or a smaller resolution.');
    }
    const out = new Uint8Array(totalSize);
    const dv = new DataView(out.buffer);
    let off = 0;

    // RIFF header
    writeFourCC(out, off, 'RIFF');
    dv.setUint32(off + 4, totalSize - 8, true);
    writeFourCC(out, off + 8, 'WEBP');
    off += 12;

    // VP8X (Flags: 0x10 Alpha | 0x02 Animation = 0x12)
    writeFourCC(out, off, 'VP8X');
    dv.setUint32(off + 4, 10, true);
    out[off + 8] = 0x12;
    writeUint24LE(out, off + 12, this.width - 1);
    writeUint24LE(out, off + 15, this.height - 1);
    off += 18;

    // ANIM (Transparent BGRA [0,0,0,0], infinite loop count 0)
    writeFourCC(out, off, 'ANIM');
    dv.setUint32(off + 4, 6, true);
    off += 14;

    const patches: FramePatch[] = [];
    // ANMF chunks
    for (let i = 0; i < totalFrames; i++) {
      const r = this.rects[i];
      const payload = framePayloads[i];
      const anmfLen = 16 + payload.byteLength;
      writeFourCC(out, off, 'ANMF');
      dv.setUint32(off + 4, anmfLen, true);
      const p = off + 8;
      writeUint24LE(out, p + 0, r.nx >> 1);
      writeUint24LE(out, p + 3, r.ny >> 1);
      writeUint24LE(out, p + 6, r.nw - 1);
      writeUint24LE(out, p + 9, r.nh - 1);
      writeUint24LE(out, p + 12, frameDelay(i, this.delayMs));
      // Bit 0 (disposal): 0 = Do not dispose; Bit 1 (blending): 0 = OVER alpha-blend, 1 (0x02) = Do NOT blend
      out[p + 15] = r.blend === 1 ? 0x00 : 0x02;
      patches.push({ ...r, start: p + 16, length: payload.length, alpha: payload[0] === 0x41 /* ALPH */ });
      out.set(payload, p + 16);
      off += 8 + anmfLen;
    }

    return animatedResult(out, 'image/webp', patches, this.delayMs);
  }
}

export async function encodeWebpFrames(
  frames: Uint8Array[],
  width: number,
  height: number,
  delayMs: number,
  options?: WebpEncodeOptions,
  onFrameEncoded?: (completed: number, total: number) => void
): Promise<EncodedAnimation> {
  const stream = new WebpStreamEncoder(width, height, delayMs, options);
  for (let i = 0; i < frames.length; i++) {
    await stream.pushFrame(frames[i]);
  }
  return stream.finish(onFrameEncoded);
}

// ============================================================================
// APNG STREAMING & WORKER-PARALLEL LOSSLESS ENCODING
// ============================================================================

const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[n] = c;
  }
  return t;
})();

function crc32Range(buf: Uint8Array, start: number, len: number, previous = 0): number {
  let c = previous ^ 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i++) {
    c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function supportsNativeDeflate(): boolean {
  return typeof CompressionStream !== 'undefined';
}

async function compressZlibNative(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  const writeDone = writer.write(raw as BufferSource).then(() => writer.close());

  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    await writeDone;
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].byteLength;
  }
  return out;
}

/**
 * Fast 2x2-tapped downsampler for lightweight smooth UI animated previews (e.g. 4096px -> 768px).
 */
export function downsampleRgbaForPreview(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  reuseOut?: Uint8Array
): Uint8Array {
  const out = reuseOut && reuseOut.byteLength === dstW * dstH * 4
    ? reuseOut
    : new Uint8Array(dstW * dstH * 4);
  const rx = srcW / dstW;
  const ry = srcH / dstH;
  const xStep = Math.max(1, Math.floor(rx * 0.5));
  const yStep = Math.max(1, Math.floor(ry * 0.5));
  const srcStride = srcW * 4;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.min(srcH - 1, Math.floor(dy * ry));
    const sy1 = Math.min(srcH - 1, sy0 + yStep);
    const r0 = sy0 * srcStride;
    const r1 = sy1 * srcStride;
    const dRow = dy * dstW * 4;
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = Math.min(srcW - 1, Math.floor(dx * rx));
      const sx1 = Math.min(srcW - 1, sx0 + xStep);
      const i00 = r0 + sx0 * 4;
      const i10 = r0 + sx1 * 4;
      const i01 = r1 + sx0 * 4;
      const i11 = r1 + sx1 * 4;
      const d = dRow + dx * 4;
      const a = (srcRgba[i00 + 3] + srcRgba[i10 + 3] + srcRgba[i01 + 3] + srcRgba[i11 + 3] + 2) >> 2;
      if (a === 0) {
        out[d] = 0;
        out[d + 1] = 0;
        out[d + 2] = 0;
        out[d + 3] = 0;
      } else {
        out[d + 0] = (srcRgba[i00 + 0] + srcRgba[i10 + 0] + srcRgba[i01 + 0] + srcRgba[i11 + 0] + 2) >> 2;
        out[d + 1] = (srcRgba[i00 + 1] + srcRgba[i10 + 1] + srcRgba[i01 + 1] + srcRgba[i11 + 1] + 2) >> 2;
        out[d + 2] = (srcRgba[i00 + 2] + srcRgba[i10 + 2] + srcRgba[i01 + 2] + srcRgba[i11 + 2] + 2) >> 2;
        out[d + 3] = a;
      }
    }
  }
  return out;
}

function buildPngAdaptiveFiltered(raw: Uint8Array, nw: number, nh: number): Uint8Array {
  const bpl = nw * 4;
  const out = new Uint8Array(nh * (1 + bpl));
  const row0 = new Uint8Array(bpl);
  const row1 = new Uint8Array(bpl);
  const row2 = new Uint8Array(bpl);
  const row4 = new Uint8Array(bpl);

  for (let y = 0; y < nh; y++) {
    const s = y * bpl;
    const prevOff = (y - 1) * bpl;
    let sad0 = 0;
    let sad1 = 0;
    let sad2 = 0;
    let sad4 = 0;

    for (let x = 0; x < bpl; x++) {
      const cur = raw[s + x];
      const a = x >= 4 ? raw[s + x - 4] : 0;
      const b = y > 0 ? raw[prevOff + x] : 0;
      const c = x >= 4 && y > 0 ? raw[prevOff + x - 4] : 0;

      row0[x] = cur;
      sad0 += cur < 128 ? cur : 256 - cur;

      const v1 = (cur - a) & 255;
      row1[x] = v1;
      sad1 += v1 < 128 ? v1 : 256 - v1;

      const v2 = (cur - b) & 255;
      row2[x] = v2;
      sad2 += v2 < 128 ? v2 : 256 - v2;

      const p = a + b - c;
      const pa = p >= a ? p - a : a - p;
      const pb = p >= b ? p - b : b - p;
      const pc = p >= c ? p - c : c - p;
      const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const v4 = (cur - pr) & 255;
      row4[x] = v4;
      sad4 += v4 < 128 ? v4 : 256 - v4;
    }

    let bestT = 0;
    let bestSad = sad0;
    let bestRow = row0;
    if (sad1 < bestSad) { bestSad = sad1; bestT = 1; bestRow = row1; }
    if (sad2 < bestSad) { bestSad = sad2; bestT = 2; bestRow = row2; }
    if (sad4 < bestSad) { bestSad = sad4; bestT = 4; bestRow = row4; }

    const d = y * (1 + bpl);
    out[d] = bestT;
    out.set(bestRow, d + 1);
  }
  return out;
}

function packTightRect(
  src: Uint8Array,
  prev32: Uint32Array | null,
  srcW: number,
  nx: number,
  ny: number,
  nw: number,
  nh: number,
  zeroUnchanged: boolean
): ArrayBuffer {
  const rowBytes = nw * 4;
  const raw = new Uint8Array(nh * rowBytes);
  if (zeroUnchanged && prev32) {
    const src32 = new Uint32Array(src.buffer, src.byteOffset, src.byteLength >> 2);
    const dst32 = new Uint32Array(raw.buffer);
    for (let y = 0; y < nh; y++) {
      const sRow = (ny + y) * srcW + nx;
      const dRow = y * nw;
      for (let x = 0; x < nw; x++) {
        const c = src32[sRow + x];
        dst32[dRow + x] = c === prev32[sRow + x] ? 0 : c;
      }
    }
    return raw.buffer;
  }

  if (nx === 0 && nw === srcW) {
    const startOff = ny * srcW * 4;
    raw.set(src.subarray(startOff, startOff + nh * rowBytes), 0);
    return raw.buffer;
  }
  const srcStride = srcW * 4;
  for (let y = 0; y < nh; y++) {
    const sOff = (ny + y) * srcStride + nx * 4;
    raw.set(src.subarray(sOff, sOff + rowBytes), y * rowBytes);
  }
  return raw.buffer;
}

function findDirtyRectAndBlend(
  prev32: Uint32Array,
  cur32: Uint32Array,
  w: number,
  h: number,
  scanX0: number = 0,
  scanY0: number = 0,
  scanX1: number = w,
  scanY1: number = h,
  alignEvenXY: boolean = false,
  allowOverBlend: boolean = true
): AnimFrameRect {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  let canOverBlend = allowOverBlend && IS_LITTLE_ENDIAN;

  for (let y = scanY0; y < scanY1; y++) {
    const row = y * w;
    let rowDirty = false;
    for (let x = scanX0; x < scanX1; x++) {
      const c = cur32[row + x];
      const p = prev32[row + x];
      if (c !== p) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        rowDirty = true;
        // OVER (blend=1) is bit-exact across integer/premul decoders only when changed pixels are opaque (ca=255)
        if (canOverBlend && (c >>> 24) !== 255) {
          canOverBlend = false;
        }
      }
    }
    if (rowDirty) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0) {
    const p0 = prev32[0];
    const zeroOk = allowOverBlend && IS_LITTLE_ENDIAN && (p0 === 0 || (p0 >>> 24) === 255);
    return { nx: 0, ny: 0, nw: 1, nh: 1, blend: zeroOk ? 1 : 0 };
  }

  const nx = alignEvenXY ? (minX & ~1) : minX;
  const ny = alignEvenXY ? (minY & ~1) : minY;

  // Zeroing unchanged pixels inside the dirty rect with OVER (blend=1) is bit-exact only when prev is 0 or opaque (alpha=255)
  if (canOverBlend) {
    outer: for (let y = ny; y <= maxY; y++) {
      const row = y * w;
      for (let x = nx; x <= maxX; x++) {
        const p = prev32[row + x];
        if (cur32[row + x] === p && p !== 0 && (p >>> 24) < 255) {
          canOverBlend = false;
          break outer;
        }
      }
    }
  }

  return { nx, ny, nw: maxX - nx + 1, nh: maxY - ny + 1, blend: canOverBlend ? 1 : 0 };
}

interface ApngWorkerReq {
  id: number;
  nw: number;
  nh: number;
  buf: ArrayBuffer;
}

interface ApngWorkerRes {
  id: number;
  buf: ArrayBuffer;
}

const APNG_WORKER_SOURCE = `
self.onmessage = async (e) => {
  const { id, nw, nh, buf } = e.data;
  try {
    const raw = new Uint8Array(buf);
    const bpl = nw * 4;
    const filtered = new Uint8Array(nh * (1 + bpl));
    const row0 = new Uint8Array(bpl);
    const row1 = new Uint8Array(bpl);
    const row2 = new Uint8Array(bpl);
    const row4 = new Uint8Array(bpl);

    for (let y = 0; y < nh; y++) {
      const s = y * bpl;
      const prevOff = (y - 1) * bpl;
      let sad0 = 0, sad1 = 0, sad2 = 0, sad4 = 0;

      for (let x = 0; x < bpl; x++) {
        const cur = raw[s + x];
        const a = x >= 4 ? raw[s + x - 4] : 0;
        const b = y > 0 ? raw[prevOff + x] : 0;
        const c = (x >= 4 && y > 0) ? raw[prevOff + x - 4] : 0;

        row0[x] = cur;
        sad0 += cur < 128 ? cur : 256 - cur;

        const v1 = (cur - a) & 255;
        row1[x] = v1;
        sad1 += v1 < 128 ? v1 : 256 - v1;

        const v2 = (cur - b) & 255;
        row2[x] = v2;
        sad2 += v2 < 128 ? v2 : 256 - v2;

        const p = a + b - c;
        const pa = p >= a ? p - a : a - p;
        const pb = p >= b ? p - b : b - p;
        const pc = p >= c ? p - c : c - p;
        const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
        const v4 = (cur - pr) & 255;
        row4[x] = v4;
        sad4 += v4 < 128 ? v4 : 256 - v4;
      }

      let bestT = 0, bestSad = sad0, bestRow = row0;
      if (sad1 < bestSad) { bestSad = sad1; bestT = 1; bestRow = row1; }
      if (sad2 < bestSad) { bestSad = sad2; bestT = 2; bestRow = row2; }
      if (sad4 < bestSad) { bestSad = sad4; bestT = 4; bestRow = row4; }

      const d = y * (1 + bpl);
      filtered[d] = bestT;
      filtered.set(bestRow, d + 1);
    }

    const cs = new CompressionStream('deflate');
    const writer = cs.writable.getWriter();
    const writeDone = writer.write(filtered).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      await writeDone;
    } finally {
      reader.releaseLock();
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    self.postMessage({ id, buf: out.buffer }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err && err.message ? err.message : String(err) });
  }
};
`;

let cachedApngPool: WorkerTaskPool<ApngWorkerReq, ApngWorkerRes> | null | undefined = undefined;
let cachedApngWorkerUrl: string | null = null;

function getApngWorkerPool(): WorkerTaskPool<ApngWorkerReq, ApngWorkerRes> | null {
  if (
    typeof window === 'undefined' ||
    typeof Worker === 'undefined' ||
    typeof Blob === 'undefined' ||
    typeof URL === 'undefined' ||
    !supportsNativeDeflate()
  ) {
    return null;
  }
  if (cachedApngPool === undefined) {
    try {
      if (!cachedApngWorkerUrl) {
        cachedApngWorkerUrl = URL.createObjectURL(
          new Blob([APNG_WORKER_SOURCE], { type: 'application/javascript' })
        );
      }
      const url = cachedApngWorkerUrl;
      const pool = new WorkerTaskPool<ApngWorkerReq, ApngWorkerRes>(
        () => new Worker(url),
        getPoolConcurrency()
      );
      cachedApngPool = pool.isUsable() ? pool : null;
    } catch {
      cachedApngPool = null;
    }
  } else if (cachedApngPool && !cachedApngPool.isUsable()) {
    cachedApngPool = null;
  }
  return cachedApngPool;
}

export class ApngStreamEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly delayMs: number;
  private readonly workerPool: WorkerTaskPool<ApngWorkerReq, ApngWorkerRes> | null;
  private readonly fallbackMaxConcurrency = 8;
  private prev32: Uint32Array;
  private prevRoi: PixelRoi | null = null;
  private rects: AnimFrameRect[] = [];
  private compressed: Uint8Array[] = [];
  private jobs: Promise<void>[] = [];
  private activeCount = 0;
  private waiters: (() => void)[] = [];
  private roomWaiters: (() => void)[] = [];
  private frameIndex = 0;

  constructor(width: number, height: number, delayMs: number) {
    this.width = width;
    this.height = height;
    this.delayMs = Math.min(65535, Math.max(0, delayMs));
    this.workerPool = getApngWorkerPool();
    this.prev32 = new Uint32Array(width * height);
  }

  private acquireFallbackSlot(): Promise<void> {
    if (this.activeCount < this.fallbackMaxConcurrency) {
      this.activeCount++;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.waiters.push(() => {
        this.activeCount++;
        resolve();
      });
    });
  }

  private releaseFallbackSlot(): void {
    this.activeCount--;
    const next = this.waiters.shift();
    if (next) next();
    const room = this.roomWaiters.shift();
    if (room) room();
  }

  /**
   * Queues one `width x height` RGBA frame for asynchronous lossless zlib compression.
   */
  public async pushFrame(rgba: Uint8Array, roiHint?: PixelRoi): Promise<void> {
    const idx = this.frameIndex++;
    // A 4096-wide NP frame alone occupies 29–36 MiB. Bound active jobs
    // as well as queued jobs before allocating another full-size copy.
    if (this.width * this.height >= 6_000_000 && idx >= 2) await this.jobs[idx - 2];
    const w = this.width;
    const h = this.height;
    const cur32 = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);
    const { scanX0, scanY0, scanX1, scanY1, useRoi } = computeRoiScanWindow(idx, w, h, roiHint, this.prevRoi);

    const rect: AnimFrameRect =
      idx === 0
        ? { nx: 0, ny: 0, nw: w, nh: h, blend: 0 }
        : findDirtyRectAndBlend(this.prev32, cur32, w, h, scanX0, scanY0, scanX1, scanY1);

    const zeroUnchanged = idx > 0 && rect.blend === 1;
    const rawBuf = packTightRect(rgba, zeroUnchanged ? this.prev32 : null, w, rect.nx, rect.ny, rect.nw, rect.nh, zeroUnchanged);

    updatePrevFrameBuffer(this.prev32, cur32, w, scanX0, scanY0, scanX1, scanY1, useRoi);
    if (roiHint) {
      this.prevRoi = { x: roiHint.x, y: roiHint.y, w: roiHint.w, h: roiHint.h };
    }
    this.rects.push(rect);

    const pool = this.workerPool;
    if (pool && pool.isUsable()) {
      const maxQueued = rect.nw * rect.nh >= 2_000_000 ? Math.min(pool.capacity, 3) : pool.capacity;
      await pool.waitForQueueRoom(maxQueued);
      const job = pool
        .enqueue({ id: idx, nw: rect.nw, nh: rect.nh, buf: rawBuf }, [rawBuf])
        .then((res) => {
          this.compressed[idx] = new Uint8Array(res.buf);
        })
        .catch(async (err) => {
          if (rawBuf.byteLength !== rect.nw * rect.nh * 4) throw err;
          const filtered = buildPngAdaptiveFiltered(new Uint8Array(rawBuf), rect.nw, rect.nh);
          this.compressed[idx] = await compressZlibNative(filtered);
        });
      this.jobs.push(job);
      return;
    }

    while (this.waiters.length >= this.fallbackMaxConcurrency) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }

    const filtered = buildPngAdaptiveFiltered(new Uint8Array(rawBuf), rect.nw, rect.nh);
    const job = this.acquireFallbackSlot().then(async () => {
      try {
        this.compressed[idx] = await compressZlibNative(filtered);
      } finally {
        this.releaseFallbackSlot();
      }
    });
    this.jobs.push(job);
  }

  public async finish(
    onProgress?: (completed: number, total: number) => void
  ): Promise<EncodedAnimation> {
    const totalFrames = this.jobs.length;
    if (onProgress) {
      let doneCount = 0;
      await Promise.all(
        this.jobs.map((p) =>
          p.then(() => {
            doneCount++;
            onProgress(doneCount, totalFrames);
          })
        )
      );
    } else {
      await Promise.all(this.jobs);
    }

    const w = this.width;
    const h = this.height;
    const isAnim = totalFrames > 1;
    let totalSize = 8 + (12 + 13) + (12 + 1) + (isAnim ? 12 + 8 : 0) + 12;
    for (let i = 0; i < totalFrames; i++) {
      totalSize += (isAnim ? 12 + 26 : 0) + (12 + this.compressed[i].byteLength + (i === 0 ? 0 : 4));
    }

    const out = new Uint8Array(totalSize);
    const dv = new DataView(out.buffer);
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);

    let off = 8;
    const writeChunk = (type: string, bodyLen: number, writeBody: (pos: number) => void) => {
      dv.setUint32(off, bodyLen);
      off += 4;
      const typeOff = off;
      out[off++] = type.charCodeAt(0);
      out[off++] = type.charCodeAt(1);
      out[off++] = type.charCodeAt(2);
      out[off++] = type.charCodeAt(3);
      writeBody(off);
      off += bodyLen;
      dv.setUint32(off, crc32Range(out, typeOff, 4 + bodyLen));
      off += 4;
    };

    writeChunk('IHDR', 13, (p) => {
      dv.setUint32(p, w);
      dv.setUint32(p + 4, h);
      out[p + 8] = 8;
      out[p + 9] = 6;
      out[p + 10] = 0;
      out[p + 11] = 0;
      out[p + 12] = 0;
    });
    writeChunk('sRGB', 1, (p) => {
      out[p] = 1;
    });
    if (isAnim) {
      writeChunk('acTL', 8, (p) => {
        dv.setUint32(p, totalFrames);
        dv.setUint32(p + 4, 0);
      });
    }

    const patches: FramePatch[] = [];
    const idat = crc32Range(Uint8Array.of(73, 68, 65, 84), 0, 4);
    let seq = 0;
    for (let i = 0; i < totalFrames; i++) {
      const r = this.rects[i];
      if (isAnim) {
        writeChunk('fcTL', 26, (p) => {
          dv.setUint32(p, seq++);
          dv.setUint32(p + 4, r.nw);
          dv.setUint32(p + 8, r.nh);
          dv.setUint32(p + 12, r.nx);
          dv.setUint32(p + 16, r.ny);
          dv.setUint16(p + 20, frameDelay(i, this.delayMs));
          dv.setUint16(p + 22, 1000);
          out[p + 24] = 0;
          out[p + 25] = r.blend;
        });
      }
      const cd = this.compressed[i];
      patches.push({ ...r, start: off + (i === 0 ? 8 : 12), length: cd.length,
        idatCrc: crc32Range(cd, 0, cd.length, idat) });
      writeChunk(i === 0 ? 'IDAT' : 'fdAT', cd.byteLength + (i === 0 ? 0 : 4), (p) => {
        if (i === 0) {
          out.set(cd, p);
        } else {
          dv.setUint32(p, seq++);
          out.set(cd, p + 4);
        }
      });
    }
    writeChunk('IEND', 0, () => {});

    return animatedResult(out, 'image/png', patches, this.delayMs);
  }
}

export async function encodeApngFrames(
  frames: Uint8Array[],
  width: number,
  height: number,
  delayMs: number,
  onFrameEncoded?: (completed: number, total: number) => void
): Promise<EncodedAnimation> {
  if (supportsNativeDeflate()) {
    const encoder = new ApngStreamEncoder(width, height, delayMs);
    for (let i = 0; i < frames.length; i++) {
      await encoder.pushFrame(frames[i]);
    }
    return encoder.finish(onFrameEncoded);
  }

  const bufs: ArrayBuffer[] = frames.map((f) => {
    if (f.byteOffset === 0 && f.byteLength === f.buffer.byteLength && f.buffer instanceof ArrayBuffer) {
      return f.buffer;
    }
    const copy = new Uint8Array(f.byteLength);
    copy.set(f);
    return copy.buffer;
  });
  const delays = frames.map((_, i) => frameDelay(i, delayMs));
  const apngBuffer = UPNG.encode(bufs, width, height, 0, delays);
  const bytes = new Uint8Array(apngBuffer);
  return {
    bytes,
    dataUrl: bytesToMediaUrl(bytes, 'image/png'),
  };
}
