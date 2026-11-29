import UPNG from 'upng-js';
import { encodeSingleGifFrame } from './gifWorker';
import type { PixelRoi } from './glRasterizer';
import { yieldToMain } from './rasterizer';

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
class WorkerTaskPool<Req extends { id: number }, Res extends { id: number }> {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly waiters: (() => void)[] = [];
  private readonly roomWaiters: (() => void)[] = [];
  private readonly pending = new Map<number, { resolve: (r: Res) => void; reject: (err: unknown) => void }>();
  private readonly maxWorkers: number;
  private broken = false;

  constructor(createWorker: () => Worker, maxWorkers: number) {
    this.maxWorkers = maxWorkers;
    try {
      for (let i = 0; i < maxWorkers; i++) {
        const w = createWorker();
        w.onmessage = (e: MessageEvent<Res>) => {
          const entry = this.pending.get(e.data.id);
          this.pending.delete(e.data.id);
          this.releaseWorker(w);
          entry?.resolve(e.data);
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
  }

  private acquireWorker(): Promise<Worker> {
    const free = this.idle.pop();
    if (free) return Promise.resolve(free);
    return new Promise<Worker>((resolve) => {
      this.waiters.push(() => resolve(this.idle.pop()!));
    });
  }

  private releaseWorker(w: Worker): void {
    this.idle.push(w);
    const next = this.waiters.shift();
    if (next) next();
    const room = this.roomWaiters.shift();
    if (room) room();
  }

  public async waitForQueueRoom(maxQueued: number): Promise<void> {
    while (this.waiters.length >= maxQueued) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
  }

  public enqueue(msg: Req, transfers: Transferable[]): Promise<Res> {
    if (!this.isUsable()) {
      return Promise.reject(new Error('Worker pool unavailable'));
    }
    return new Promise<Res>((resolve, reject) => {
      this.acquireWorker().then((w) => {
        if (this.broken) {
          reject(new Error('Worker pool broken'));
          return;
        }
        this.pending.set(msg.id, { resolve, reject });
        w.postMessage(msg, transfers);
      }, reject);
    });
  }
}

function getPoolConcurrency(): number {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  return Math.max(2, Math.min(10, hc));
}

// ============================================================================
// GIF STREAMING & WORKER-PARALLEL ENCODING
// ============================================================================

interface GifWorkerReq {
  id: number;
  isFirst: boolean;
  width: number;
  height: number;
  delayMs: number;
  buf: ArrayBuffer;
}

interface GifWorkerRes {
  id: number;
  buf: ArrayBuffer;
}

let cachedGifPool: WorkerTaskPool<GifWorkerReq, GifWorkerRes> | null | undefined = undefined;

function getGifWorkerPool(): WorkerTaskPool<GifWorkerReq, GifWorkerRes> | null {
  if (typeof window === 'undefined' || typeof Worker === 'undefined') return null;
  if (cachedGifPool === undefined) {
    const pool = new WorkerTaskPool<GifWorkerReq, GifWorkerRes>(
      () => new Worker(new URL('./gifWorker.ts', import.meta.url), { type: 'module' }),
      getPoolConcurrency()
    );
    cachedGifPool = pool.isUsable() ? pool : null;
  } else if (cachedGifPool && !cachedGifPool.isUsable()) {
    cachedGifPool = null;
  }
  return cachedGifPool;
}

/**
 * Streams rendered RGBA frames into a parallel Web Worker pool (`gifenc` per-frame
 * quantization + LZW encoding) with transparent single-thread fallback outside browsers.
 */
export class GifStreamEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly delayMs: number;
  private readonly pool: WorkerTaskPool<GifWorkerReq, GifWorkerRes> | null;
  private readonly fallbackLut: Int16Array | null;
  private chunks: Uint8Array[] = [];
  private jobs: Promise<void>[] = [];
  private frameIndex = 0;

  constructor(width: number, height: number, delayMs: number) {
    this.width = width;
    this.height = height;
    this.delayMs = delayMs;
    this.pool = getGifWorkerPool();
    this.fallbackLut = this.pool ? null : new Int16Array(4096);
  }

  public async pushFrame(rgba: Uint8Array, canStealBuffer: boolean = false): Promise<void> {
    const idx = this.frameIndex++;
    const isFirst = idx === 0;
    const pool = this.pool;

    if (pool && pool.isUsable()) {
      await pool.waitForQueueRoom(pool.capacity);
      const sendBuf: ArrayBuffer =
        canStealBuffer && rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength && rgba.buffer instanceof ArrayBuffer
          ? rgba.buffer
          : rgba.slice().buffer;
      const job = pool
        .enqueue(
          { id: idx, isFirst, width: this.width, height: this.height, delayMs: this.delayMs, buf: sendBuf },
          [sendBuf]
        )
        .then((res) => {
          this.chunks[idx] = new Uint8Array(res.buf);
        })
        .catch(() => {
          // If worker errors unexpectedly (e.g. CSP), finish this frame synchronously
          const lut = this.fallbackLut || new Int16Array(4096);
          this.chunks[idx] = encodeSingleGifFrame(
            new Uint8Array(sendBuf.byteLength > 0 ? sendBuf : rgba),
            this.width,
            this.height,
            this.delayMs,
            isFirst,
            lut
          );
        });
      this.jobs.push(job);
      return;
    }

    const lut = this.fallbackLut!;
    this.chunks[idx] = encodeSingleGifFrame(rgba, this.width, this.height, this.delayMs, isFirst, lut);
    if (idx % 4 === 3) await yieldToMain();
  }

  public async finish(
    onProgress?: (completed: number, total: number) => void
  ): Promise<{ bytes: Uint8Array; dataUrl: string }> {
    const total = this.jobs.length > 0 ? this.jobs.length : this.chunks.length;
    if (this.jobs.length > 0) {
      if (onProgress) {
        let done = 0;
        await Promise.all(this.jobs.map((p) => p.then(() => { done++; onProgress(done, total); })));
      } else {
        await Promise.all(this.jobs);
      }
    } else if (onProgress && total > 0) {
      onProgress(total, total);
    }

    let totalBytes = 1; // GIF trailer 0x3b
    for (let i = 0; i < this.chunks.length; i++) {
      totalBytes += this.chunks[i].byteLength;
    }

    const bytes = new Uint8Array(totalBytes);
    let off = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      const ch = this.chunks[i];
      bytes.set(ch, off);
      off += ch.byteLength;
    }
    bytes[off] = 0x3b;

    return {
      bytes,
      dataUrl: bytesToMediaUrl(bytes, 'image/gif'),
    };
  }
}

export async function encodeGifFrames(
  frames: Uint8Array[],
  width: number,
  height: number,
  delayMs: number,
  onFrameEncoded?: (index: number, total: number) => void
): Promise<{ bytes: Uint8Array; dataUrl: string }> {
  const stream = new GifStreamEncoder(width, height, delayMs);
  for (let i = 0; i < frames.length; i++) {
    await stream.pushFrame(frames[i], false);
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

function crc32Range(buf: Uint8Array, start: number, len: number): number {
  let c = 0xffffffff;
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

function buildPngSubFiltered(
  src: Uint8Array,
  srcW: number,
  nx: number,
  ny: number,
  nw: number,
  nh: number
): Uint8Array {
  const bpl = nw * 4;
  const out = new Uint8Array(nh * (1 + bpl));
  for (let y = 0; y < nh; y++) {
    const srcOff = ((ny + y) * srcW + nx) * 4;
    const dstOff = y * (1 + bpl);
    out[dstOff] = 1; // PNG Sub filter
    const p = dstOff + 1;
    out[p + 0] = src[srcOff + 0];
    out[p + 1] = src[srcOff + 1];
    out[p + 2] = src[srcOff + 2];
    out[p + 3] = src[srcOff + 3];
    for (let x = 4; x < bpl; x++) {
      out[p + x] = (src[srcOff + x] - src[srcOff + x - 4]) & 0xff;
    }
  }
  return out;
}

function packTightRect(
  src: Uint8Array,
  srcW: number,
  nx: number,
  ny: number,
  nw: number,
  nh: number
): ArrayBuffer {
  const rowBytes = nw * 4;
  const raw = new Uint8Array(nh * rowBytes);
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

function findDirtyRect(
  prev32: Uint32Array,
  cur32: Uint32Array,
  w: number,
  h: number,
  scanX0: number = 0,
  scanY0: number = 0,
  scanX1: number = w,
  scanY1: number = h
): { nx: number; ny: number; nw: number; nh: number } {
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;

  for (let y = scanY0; y < scanY1; y++) {
    const row = y * w;
    let rowDirty = false;
    for (let x = scanX0; x < scanX1; x++) {
      if (cur32[row + x] !== prev32[row + x]) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        rowDirty = true;
      }
    }
    if (rowDirty) {
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0) {
    return { nx: 0, ny: 0, nw: 1, nh: 1 };
  }
  return { nx: minX, ny: minY, nw: maxX - minX + 1, nh: maxY - minY + 1 };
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
  const raw = new Uint8Array(buf);
  const bpl = nw * 4;
  const filtered = new Uint8Array(nh * (1 + bpl));
  for (let y = 0; y < nh; y++) {
    const sOff = y * bpl;
    const dOff = y * (1 + bpl);
    filtered[dOff] = 1;
    const p = dOff + 1;
    filtered[p] = raw[sOff];
    filtered[p + 1] = raw[sOff + 1];
    filtered[p + 2] = raw[sOff + 2];
    filtered[p + 3] = raw[sOff + 3];
    for (let x = 4; x < bpl; x++) {
      filtered[p + x] = (raw[sOff + x] - raw[sOff + x - 4]) & 255;
    }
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

interface ApngFrameRect {
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

/**
 * Lossless 32-bit RGBA APNG encoder that diffs consecutive frames against an optional
 * ROI hint, filters on Web Workers, and compresses chunks concurrently using
 * per-worker native `CompressionStream('deflate')` pipelines.
 */
export class ApngStreamEncoder {
  private readonly width: number;
  private readonly height: number;
  private readonly delayMs: number;
  private readonly workerPool: WorkerTaskPool<ApngWorkerReq, ApngWorkerRes> | null;
  private readonly fallbackMaxConcurrency = 8;
  private prev32: Uint32Array;
  private prevRoi: PixelRoi | null = null;
  private rects: ApngFrameRect[] = [];
  private compressed: Uint8Array[] = [];
  private jobs: Promise<void>[] = [];
  private activeCount = 0;
  private waiters: (() => void)[] = [];
  private roomWaiters: (() => void)[] = [];
  private frameIndex = 0;

  constructor(width: number, height: number, delayMs: number) {
    this.width = width;
    this.height = height;
    this.delayMs = Math.min(65535, Math.max(0, Math.round(delayMs)));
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
    const w = this.width;
    const h = this.height;
    const cur32 = new Uint32Array(rgba.buffer, rgba.byteOffset, w * h);

    let scanX0 = 0;
    let scanY0 = 0;
    let scanX1 = w;
    let scanY1 = h;
    const useRoi = Boolean(idx > 0 && roiHint && this.prevRoi);
    if (idx > 0 && roiHint && this.prevRoi) {
      const aOk = roiHint.w > 0 && roiHint.h > 0;
      const bOk = this.prevRoi.w > 0 && this.prevRoi.h > 0;
      if (aOk && bOk) {
        scanX0 = Math.max(0, Math.min(roiHint.x, this.prevRoi.x));
        scanY0 = Math.max(0, Math.min(roiHint.y, this.prevRoi.y));
        scanX1 = Math.min(w, Math.max(roiHint.x + roiHint.w, this.prevRoi.x + this.prevRoi.w));
        scanY1 = Math.min(h, Math.max(roiHint.y + roiHint.h, this.prevRoi.y + this.prevRoi.h));
      } else if (aOk) {
        scanX0 = Math.max(0, roiHint.x);
        scanY0 = Math.max(0, roiHint.y);
        scanX1 = Math.min(w, roiHint.x + roiHint.w);
        scanY1 = Math.min(h, roiHint.y + roiHint.h);
      } else if (bOk) {
        scanX0 = Math.max(0, this.prevRoi.x);
        scanY0 = Math.max(0, this.prevRoi.y);
        scanX1 = Math.min(w, this.prevRoi.x + this.prevRoi.w);
        scanY1 = Math.min(h, this.prevRoi.y + this.prevRoi.h);
      } else {
        scanX0 = scanY0 = scanX1 = scanY1 = 0;
      }
    }

    const rect: ApngFrameRect =
      idx === 0
        ? { nx: 0, ny: 0, nw: w, nh: h }
        : findDirtyRect(this.prev32, cur32, w, h, scanX0, scanY0, scanX1, scanY1);

    if (useRoi) {
      const span = scanX1 - scanX0;
      if (span > 0) {
        for (let y = scanY0; y < scanY1; y++) {
          const row = y * w + scanX0;
          this.prev32.set(cur32.subarray(row, row + span), row);
        }
      }
    } else {
      this.prev32.set(cur32);
    }

    if (roiHint) {
      this.prevRoi = { x: roiHint.x, y: roiHint.y, w: roiHint.w, h: roiHint.h };
    }
    this.rects.push(rect);

    const pool = this.workerPool;
    if (pool && pool.isUsable()) {
      await pool.waitForQueueRoom(pool.capacity);
      const buf = packTightRect(rgba, w, rect.nx, rect.ny, rect.nw, rect.nh);
      const job = pool
        .enqueue({ id: idx, nw: rect.nw, nh: rect.nh, buf }, [buf])
        .then((res) => {
          this.compressed[idx] = new Uint8Array(res.buf);
        })
        .catch(async () => {
          const filtered = buildPngSubFiltered(rgba, w, rect.nx, rect.ny, rect.nw, rect.nh);
          this.compressed[idx] = await compressZlibNative(filtered);
        });
      this.jobs.push(job);
      return;
    }

    while (this.waiters.length >= this.fallbackMaxConcurrency) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }

    const filtered = buildPngSubFiltered(rgba, w, rect.nx, rect.ny, rect.nw, rect.nh);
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
  ): Promise<{ bytes: Uint8Array; dataUrl: string }> {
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
          dv.setUint16(p + 20, this.delayMs);
          dv.setUint16(p + 22, 1000);
          out[p + 24] = 0;
          out[p + 25] = 0;
        });
      }
      const cd = this.compressed[i];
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

    return {
      bytes: out,
      dataUrl: bytesToMediaUrl(out, 'image/png'),
    };
  }
}

export async function encodeApngFrames(
  frames: Uint8Array[],
  width: number,
  height: number,
  delayMs: number,
  onFrameEncoded?: (completed: number, total: number) => void
): Promise<{ bytes: Uint8Array; dataUrl: string }> {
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
  const delays = new Array(frames.length).fill(delayMs);
  const apngBuffer = UPNG.encode(bufs, width, height, 0, delays);
  const bytes = new Uint8Array(apngBuffer);
  return {
    bytes,
    dataUrl: bytesToMediaUrl(bytes, 'image/png'),
  };
}
