import encodeWebp, { init as initWebpEnc } from '@jsquash/webp/encode';

let initPromise: Promise<unknown> | null = null;

/**
 * Ensures the `@jsquash/webp` WASM encoder is initialized once per thread,
 * optionally overriding the compiled WebAssembly module in non-fetch runtimes.
 */
export async function ensureWebpEncoderReady(wasmModule?: WebAssembly.Module): Promise<void> {
  if (!initPromise) {
    initPromise = wasmModule ? initWebpEnc(wasmModule) : initWebpEnc();
  }
  await initPromise;
}

/**
 * Encodes a single `width x height` RGBA frame into a single-frame WebP RIFF buffer
 * using `libwebp` WASM (lossless `VP8L` or high-quality lossy `VP8` with lossless alpha).
 */
export async function encodeSingleWebpFrame(
  frameRgba: Uint8Array,
  width: number,
  height: number,
  lossless: boolean,
  quality: number = 95
): Promise<Uint8Array> {
  await ensureWebpEncoderReady();
  const clamped = new Uint8ClampedArray(frameRgba.buffer, frameRgba.byteOffset, width * height * 4);
  const pixelCount = width * height;
  const opts = lossless
    ? {
        lossless: 1,
        quality: 50,
        method: 0,
        exact: 0,
        near_lossless: 100,
      }
    : {
        lossless: 0,
        quality,
        alpha_compression: 1,
        alpha_filtering: 1,
        alpha_quality: 100,
        method: pixelCount >= 2_000_000 ? 1 : 2,
        use_sharp_yuv: 0,
      };

  const buf = await encodeWebp({ data: clamped, width, height } as ImageData, opts);
  return new Uint8Array(buf);
}

const workerGlobal: any = typeof self !== 'undefined' ? self : null;
if (workerGlobal && typeof workerGlobal.document === 'undefined') {
  workerGlobal.onmessage = async (e: MessageEvent) => {
    const { id, width, height, lossless, quality, buf } = e.data;
    try {
      const rgba = new Uint8Array(buf);
      const encoded = await encodeSingleWebpFrame(rgba, width, height, lossless, quality);
      const outBuf =
        encoded.buffer instanceof ArrayBuffer && encoded.byteOffset === 0 && encoded.byteLength === encoded.buffer.byteLength
          ? encoded.buffer
          : encoded.slice().buffer;
      workerGlobal.postMessage({ id, buf: outBuf }, [outBuf]);
    } catch (err: any) {
      workerGlobal.postMessage({ id, error: err && err.message ? err.message : String(err) });
    }
  };
}
