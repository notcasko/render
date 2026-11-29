import { GIFEncoder, quantize } from 'gifenc';

const MAX_QUANT_SAMPLE_PIXELS = 90_000;

/**
 * Quantizes opaque pixels into an RGB444 palette with index `palette.length - 1`
 * reserved for [0, 0, 0] transparency, then encodes the GIF frame bytes.
 */
export function encodeSingleGifFrame(
  frameRgba: Uint8Array,
  width: number,
  height: number,
  delayMs: number,
  isFirst: boolean,
  rgb444Lut: Int16Array
): Uint8Array {
  const pixelCount = width * height;
  let opaqueCount = 0;
  for (let p = 0; p < pixelCount; p++) {
    if (frameRgba[p * 4 + 3] >= 128) opaqueCount++;
  }

  const indexed = new Uint8Array(pixelCount);
  let palette: number[][];
  let transparentIndex: number;

  if (opaqueCount === 0) {
    palette = [[0, 0, 0], [0, 0, 0]];
    transparentIndex = 0;
  } else {
    const step = opaqueCount > MAX_QUANT_SAMPLE_PIXELS ? Math.ceil(opaqueCount / MAX_QUANT_SAMPLE_PIXELS) : 1;
    const maxSampleCount = Math.ceil(opaqueCount / step);
    const sampleBuf = new Uint8Array(maxSampleCount * 4);
    let sampleBytesLen = 0;
    let seenOpaque = 0;

    for (let p = 0; p < pixelCount; p++) {
      const base = p * 4;
      if (frameRgba[base + 3] >= 128) {
        if (step === 1 || seenOpaque % step === 0) {
          sampleBuf[sampleBytesLen + 0] = frameRgba[base + 0];
          sampleBuf[sampleBytesLen + 1] = frameRgba[base + 1];
          sampleBuf[sampleBytesLen + 2] = frameRgba[base + 2];
          sampleBuf[sampleBytesLen + 3] = 255;
          sampleBytesLen += 4;
        }
        seenOpaque++;
      }
    }

    const exactSamples = sampleBytesLen === sampleBuf.length ? sampleBuf : sampleBuf.slice(0, sampleBytesLen);
    palette = quantize(exactSamples, 255, { format: 'rgb444' }) as number[][];
    transparentIndex = palette.length;
    palette.push([0, 0, 0]);

    rgb444Lut.fill(-1);
    const opaquePaletteLen = transparentIndex;

    for (let p = 0; p < pixelCount; p++) {
      const base = p * 4;
      if (frameRgba[base + 3] < 128) {
        indexed[p] = transparentIndex;
        continue;
      }

      const r = frameRgba[base + 0];
      const g = frameRgba[base + 1];
      const b = frameRgba[base + 2];
      const key = ((r & 0xf0) << 4) | (g & 0xf0) | (b >> 4);

      let bestIdx = rgb444Lut[key];
      if (bestIdx < 0) {
        let minDist = Infinity;
        bestIdx = 0;
        for (let c = 0; c < opaquePaletteLen; c++) {
          const pal = palette[c];
          const dr = pal[0] - r;
          const dg = pal[1] - g;
          const db = pal[2] - b;
          const dist = dr * dr + dg * dg + db * db;
          if (dist < minDist) {
            minDist = dist;
            bestIdx = c;
            if (dist === 0) break;
          }
        }
        rgb444Lut[key] = bestIdx;
      }
      indexed[p] = bestIdx;
    }
  }

  const encoder = GIFEncoder({
    auto: false,
    initialCapacity: Math.max(32 * 1024, Math.floor(pixelCount / 3)),
  });
  if (isFirst) {
    encoder.writeHeader();
  }
  encoder.writeFrame(indexed, width, height, {
    first: isFirst,
    palette,
    delay: delayMs,
    transparent: true,
    transparentIndex,
  });
  return encoder.bytes();
}

const workerGlobal: any = typeof self !== 'undefined' ? self : null;
if (workerGlobal && typeof workerGlobal.document === 'undefined') {
  const lut = new Int16Array(4096);
  workerGlobal.onmessage = (e: MessageEvent) => {
    const { id, isFirst, width, height, delayMs, buf } = e.data;
    const rgba = new Uint8Array(buf);
    const encoded = encodeSingleGifFrame(rgba, width, height, delayMs, isFirst, lut);
    const outBuf = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    workerGlobal.postMessage({ id, buf: outBuf }, [outBuf]);
  };
}
