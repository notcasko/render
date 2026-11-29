import { RenderBatch, TextureFilter, Tri, ProgressCallback } from './types';

export function sampleNearest(
  tex: Uint8Array,
  tw: number,
  th: number,
  u: number,
  v: number
): [number, number, number, number] {
  if (u < 0.0) u = 0.0; else if (u > 1.0) u = 1.0;
  if (v < 0.0) v = 0.0; else if (v > 1.0) v = 1.0;
  v = 1.0 - v; // Unity flip V

  const tx = Math.min(Math.floor(u * (tw - 1)), tw - 1);
  const ty = Math.min(Math.floor(v * (th - 1)), th - 1);
  const idx = (ty * tw + tx) * 4;
  return [tex[idx], tex[idx + 1], tex[idx + 2], tex[idx + 3]];
}

export function sampleBilinear(
  tex: Uint8Array,
  tw: number,
  th: number,
  u: number,
  v: number
): [number, number, number, number] {
  if (u < 0.0) u = 0.0; else if (u > 1.0) u = 1.0;
  if (v < 0.0) v = 0.0; else if (v > 1.0) v = 1.0;
  v = 1.0 - v; // Unity flip V

  const xf = u * (tw - 1);
  const yf = v * (th - 1);
  const x0 = Math.floor(xf);
  const y0 = Math.floor(yf);
  const x1 = Math.min(x0 + 1, tw - 1);
  const y1 = Math.min(y0 + 1, th - 1);
  const dx = xf - x0;
  const dy = yf - y0;

  const idx00 = (y0 * tw + x0) * 4;
  const idx10 = (y0 * tw + x1) * 4;
  const idx01 = (y1 * tw + x0) * 4;
  const idx11 = (y1 * tw + x1) * 4;

  const a =
    tex[idx00 + 3] * (1.0 - dx) * (1.0 - dy) +
    tex[idx10 + 3] * dx * (1.0 - dy) +
    tex[idx01 + 3] * (1.0 - dx) * dy +
    tex[idx11 + 3] * dx * dy;

  const w00 = (1.0 - dx) * (1.0 - dy) * (tex[idx00 + 3] / 255.0);
  const w10 = dx * (1.0 - dy) * (tex[idx10 + 3] / 255.0);
  const w01 = (1.0 - dx) * dy * (tex[idx01 + 3] / 255.0);
  const w11 = dx * dy * (tex[idx11 + 3] / 255.0);
  const wSum = w00 + w10 + w01 + w11;

  let r: number, g: number, b: number;
  if (wSum > 1e-6) {
    r = (tex[idx00 + 0] * w00 + tex[idx10 + 0] * w10 + tex[idx01 + 0] * w01 + tex[idx11 + 0] * w11) / wSum;
    g = (tex[idx00 + 1] * w00 + tex[idx10 + 1] * w10 + tex[idx01 + 1] * w01 + tex[idx11 + 1] * w11) / wSum;
    b = (tex[idx00 + 2] * w00 + tex[idx10 + 2] * w10 + tex[idx01 + 2] * w01 + tex[idx11 + 2] * w11) / wSum;
  } else {
    r =
      tex[idx00 + 0] * (1.0 - dx) * (1.0 - dy) +
      tex[idx10 + 0] * dx * (1.0 - dy) +
      tex[idx01 + 0] * (1.0 - dx) * dy +
      tex[idx11 + 0] * dx * dy;
    g =
      tex[idx00 + 1] * (1.0 - dx) * (1.0 - dy) +
      tex[idx10 + 1] * dx * (1.0 - dy) +
      tex[idx01 + 1] * (1.0 - dx) * dy +
      tex[idx11 + 1] * dx * dy;
    b =
      tex[idx00 + 2] * (1.0 - dx) * (1.0 - dy) +
      tex[idx10 + 2] * dx * (1.0 - dy) +
      tex[idx01 + 2] * (1.0 - dx) * dy +
      tex[idx11 + 2] * dx * dy;
  }

  return [Math.round(r), Math.round(g), Math.round(b), Math.round(a)];
}

export interface FlattenedBatches {
  count: number;
  triV0: Int32Array;
  triV1: Int32Array;
  triV2: Int32Array;
  triBatch: Uint16Array;
  activeVerts: Int32Array;
  batches: RenderBatch[];
}

export function flattenRenderBatches(batches: RenderBatch[]): FlattenedBatches {
  let count = 0;
  let maxVertIdx = -1;
  for (let b = 0; b < batches.length; b++) {
    const tris = batches[b].tris;
    count += tris.length;
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      if (tri[0] > maxVertIdx) maxVertIdx = tri[0];
      if (tri[1] > maxVertIdx) maxVertIdx = tri[1];
      if (tri[2] > maxVertIdx) maxVertIdx = tri[2];
    }
  }
  const triV0 = new Int32Array(count);
  const triV1 = new Int32Array(count);
  const triV2 = new Int32Array(count);
  const triBatch = new Uint16Array(count);
  const seen = maxVertIdx >= 0 ? new Uint8Array(maxVertIdx + 1) : new Uint8Array(0);
  let activeCount = 0;

  let idx = 0;
  for (let b = 0; b < batches.length; b++) {
    const tris = batches[b].tris;
    for (let t = 0; t < tris.length; t++) {
      const tri = tris[t];
      const v0 = tri[0];
      const v1 = tri[1];
      const v2 = tri[2];
      triV0[idx] = v0;
      triV1[idx] = v1;
      triV2[idx] = v2;
      triBatch[idx] = b;
      if (seen[v0] === 0) { seen[v0] = 1; activeCount++; }
      if (seen[v1] === 0) { seen[v1] = 1; activeCount++; }
      if (seen[v2] === 0) { seen[v2] = 1; activeCount++; }
      idx++;
    }
  }

  const activeVerts = new Int32Array(activeCount);
  let aPtr = 0;
  for (let v = 0; v < seen.length; v++) {
    if (seen[v]) activeVerts[aPtr++] = v;
  }

  return { count, triV0, triV1, triV2, triBatch, activeVerts, batches };
}

let sortTmpOrder = new Int32Array(0);
let sortTmpDepths = new Float32Array(0);

export function sortFlattenedTriangles(
  flat: FlattenedBatches,
  depths: Float32Array,
  reuseOrder?: Int32Array
): Int32Array {
  const count = flat.count;
  const { triV0, triV1, triV2 } = flat;
  const order = reuseOrder && reuseOrder.length >= count ? reuseOrder.subarray(0, count) : new Int32Array(count);

  if (sortTmpDepths.length < count) sortTmpDepths = new Float32Array(count);
  if (sortTmpOrder.length < count) sortTmpOrder = new Int32Array(count);
  const triDepths = sortTmpDepths;

  for (let i = 0; i < count; i++) {
    triDepths[i] = (depths[triV0[i]] + depths[triV1[i]] + depths[triV2[i]]) * (1.0 / 3.0);
    order[i] = i;
  }

  // Stable insertion sort on small runs (32 elements), then iterative bottom-up merge sort (zero callback overhead)
  const RUN = 32;
  for (let start = 0; start < count; start += RUN) {
    const end = Math.min(start + RUN, count);
    for (let i = start + 1; i < end; i++) {
      const idx = order[i];
      const d = triDepths[idx];
      let j = i - 1;
      while (j >= start && triDepths[order[j]] < d) {
        order[j + 1] = order[j];
        j--;
      }
      order[j + 1] = idx;
    }
  }

  let src: Int32Array = order;
  let dst: Int32Array = sortTmpOrder.subarray(0, count);
  let swapped = false;

  for (let width = RUN; width < count; width *= 2) {
    for (let left = 0; left < count; left += 2 * width) {
      const mid = Math.min(left + width, count);
      const right = Math.min(left + 2 * width, count);
      if (mid >= right) {
        for (let k = left; k < right; k++) dst[k] = src[k];
        continue;
      }
      // Already ordered fast path
      if (triDepths[src[mid - 1]] >= triDepths[src[mid]]) {
        for (let k = left; k < right; k++) dst[k] = src[k];
        continue;
      }
      let l = left;
      let r = mid;
      let k = left;
      while (l < mid && r < right) {
        if (triDepths[src[l]] >= triDepths[src[r]]) {
          dst[k++] = src[l++];
        } else {
          dst[k++] = src[r++];
        }
      }
      while (l < mid) dst[k++] = src[l++];
      while (r < right) dst[k++] = src[r++];
    }
    const tmp = src;
    src = dst;
    dst = tmp;
    swapped = !swapped;
  }

  if (swapped) {
    // src currently holds sorted result inside sortTmpOrder; copy back into order
    order.set(src);
  }
  return order;
}

function rasterizeSingleTriangle(
  outRgba: Uint8Array | Uint8ClampedArray,
  imgW: number,
  imgH: number,
  verts2d: Float32Array,
  uvs: Float32Array,
  i0: number,
  i1: number,
  i2: number,
  tex: Uint8Array,
  tw: number,
  th: number,
  isBilinear: boolean,
  alphaCutoff: number
): void {
  const x0 = verts2d[i0 * 2 + 0], y0 = verts2d[i0 * 2 + 1];
  const x1 = verts2d[i1 * 2 + 0], y1 = verts2d[i1 * 2 + 1];
  const x2 = verts2d[i2 * 2 + 0], y2 = verts2d[i2 * 2 + 1];

  let xmin = Math.floor(Math.min(x0, x1, x2));
  let xmax = Math.floor(Math.max(x0, x1, x2)) + 1;
  let ymin = Math.floor(Math.min(y0, y1, y2));
  let ymax = Math.floor(Math.max(y0, y1, y2)) + 1;

  if (xmin < 0) xmin = 0;
  if (xmax >= imgW) xmax = imgW - 1;
  if (ymin < 0) ymin = 0;
  if (ymax >= imgH) ymax = imgH - 1;
  if (xmin > xmax || ymin > ymax) return;

  const den = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
  if (Math.abs(den) < 1e-6) return;
  const invDen = 1.0 / den;

  const u0 = uvs[i0 * 2 + 0], v0 = uvs[i0 * 2 + 1];
  const u1 = uvs[i1 * 2 + 0], v1 = uvs[i1 * 2 + 1];
  const u2 = uvs[i2 * 2 + 0], v2 = uvs[i2 * 2 + 1];

  const A0 = (y1 - y2) * invDen;
  const B0 = (x2 - x1) * invDen;
  const C0 = -A0 * x2 - B0 * y2;

  const A1 = (y2 - y0) * invDen;
  const B1 = (x0 - x2) * invDen;
  const C1 = -A1 * x2 - B1 * y2;

  const A2 = -A0 - A1;
  const B2 = -B0 - B1;
  const C2 = 1.0 - C0 - C1;

  const dudx = A0 * u0 + A1 * u1 + A2 * u2;
  const dvdx = A0 * v0 + A1 * v1 + A2 * v2;

  const tw1 = tw - 1;
  const th1 = th - 1;
  const stride4 = imgW * 4;

  for (let y = ymin; y <= ymax; y++) {
    const k0 = B0 * y + C0;
    const k1 = B1 * y + C1;
    const k2 = B2 * y + C2;

    // Tighten scanline x span from linear inequalities A*x + k >= 0 with 1px float margin
    let lx = xmin;
    let rx = xmax;

    if (A0 > 1e-12) { const bx = Math.floor(-k0 / A0) - 1; if (bx > lx) lx = bx; }
    else if (A0 < -1e-12) { const bx = Math.ceil(-k0 / A0) + 1; if (bx < rx) rx = bx; }
    else if (k0 < -1e-6) continue;

    if (A1 > 1e-12) { const bx = Math.floor(-k1 / A1) - 1; if (bx > lx) lx = bx; }
    else if (A1 < -1e-12) { const bx = Math.ceil(-k1 / A1) + 1; if (bx < rx) rx = bx; }
    else if (k1 < -1e-6) continue;

    if (A2 > 1e-12) { const bx = Math.floor(-k2 / A2) - 1; if (bx > lx) lx = bx; }
    else if (A2 < -1e-12) { const bx = Math.ceil(-k2 / A2) + 1; if (bx < rx) rx = bx; }
    else if (k2 < -1e-6) continue;

    if (lx > rx) continue;

    let w0 = A0 * lx + k0;
    let w1 = A1 * lx + k1;
    let w2 = 1.0 - w0 - w1;
    let u = w0 * u0 + w1 * u1 + w2 * u2;
    let v = w0 * v0 + w1 * v1 + w2 * v2;

    const rowOffset = y * stride4;

    for (let x = lx; x <= rx; x++, w0 += A0, w1 += A1, w2 = 1.0 - w0 - w1, u += dudx, v += dvdx) {
      if (w0 < 0.0 || w1 < 0.0 || w2 < 0.0) continue;

      const cu = u < 0.0 ? 0.0 : u > 1.0 ? 1.0 : u;
      const cv = 1.0 - (v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v);

      let r: number, g: number, b: number, a: number;
      if (isBilinear) {
        const xf = cu * tw1;
        const yf = cv * th1;
        const x0t = xf | 0;
        const y0t = yf | 0;
        const x1t = x0t < tw1 ? x0t + 1 : tw1;
        const y1t = y0t < th1 ? y0t + 1 : th1;
        const dx = xf - x0t;
        const dy = yf - y0t;
        const idx = (xf: number) => xf; // local helper avoided for speed

        const idx00 = (y0t * tw + x0t) * 4;
        const idx10 = (y0t * tw + x1t) * 4;
        const idx01 = (y1t * tw + x0t) * 4;
        const idx11 = (y1t * tw + x1t) * 4;
        void idx;

        const a00 = tex[idx00 + 3];
        const a10 = tex[idx10 + 3];
        const a01 = tex[idx01 + 3];
        const a11 = tex[idx11 + 3];

        const f00 = (1.0 - dx) * (1.0 - dy);
        const f10 = dx * (1.0 - dy);
        const f01 = (1.0 - dx) * dy;
        const f11 = dx * dy;

        a = Math.round(a00 * f00 + a10 * f10 + a01 * f01 + a11 * f11);
        if (a < alphaCutoff) continue;

        if ((a00 & a10 & a01 & a11) === 255) {
          r = Math.round(tex[idx00 + 0] * f00 + tex[idx10 + 0] * f10 + tex[idx01 + 0] * f01 + tex[idx11 + 0] * f11);
          g = Math.round(tex[idx00 + 1] * f00 + tex[idx10 + 1] * f10 + tex[idx01 + 1] * f01 + tex[idx11 + 1] * f11);
          b = Math.round(tex[idx00 + 2] * f00 + tex[idx10 + 2] * f10 + tex[idx01 + 2] * f01 + tex[idx11 + 2] * f11);
        } else {
          const inv255 = 1.0 / 255.0;
          const w00 = f00 * a00 * inv255;
          const w10 = f10 * a10 * inv255;
          const w01 = f01 * a01 * inv255;
          const w11 = f11 * a11 * inv255;
          const wSum = w00 + w10 + w01 + w11;
          if (wSum > 1e-6) {
            const invWSum = 1.0 / wSum;
            r = Math.round((tex[idx00 + 0] * w00 + tex[idx10 + 0] * w10 + tex[idx01 + 0] * w01 + tex[idx11 + 0] * w11) * invWSum);
            g = Math.round((tex[idx00 + 1] * w00 + tex[idx10 + 1] * w10 + tex[idx01 + 1] * w01 + tex[idx11 + 1] * w11) * invWSum);
            b = Math.round((tex[idx00 + 2] * w00 + tex[idx10 + 2] * w10 + tex[idx01 + 2] * w01 + tex[idx11 + 2] * w11) * invWSum);
          } else {
            r = Math.round(tex[idx00 + 0] * f00 + tex[idx10 + 0] * f10 + tex[idx01 + 0] * f01 + tex[idx11 + 0] * f11);
            g = Math.round(tex[idx00 + 1] * f00 + tex[idx10 + 1] * f10 + tex[idx01 + 1] * f01 + tex[idx11 + 1] * f11);
            b = Math.round(tex[idx00 + 2] * f00 + tex[idx10 + 2] * f10 + tex[idx01 + 2] * f01 + tex[idx11 + 2] * f11);
          }
        }
      } else {
        const tx = Math.min((cu * tw1) | 0, tw1);
        const ty = Math.min((cv * th1) | 0, th1);
        const tIdx = (ty * tw + tx) * 4;
        a = tex[tIdx + 3];
        if (a < alphaCutoff) continue;
        r = tex[tIdx + 0];
        g = tex[tIdx + 1];
        b = tex[tIdx + 2];
      }

      const pxOffset = rowOffset + x * 4;
      const dstA255 = outRgba[pxOffset + 3];

      if (dstA255 === 0) {
        outRgba[pxOffset + 0] = r;
        outRgba[pxOffset + 1] = g;
        outRgba[pxOffset + 2] = b;
        outRgba[pxOffset + 3] = a;
      } else if (a >= 254) {
        outRgba[pxOffset + 0] = r;
        outRgba[pxOffset + 1] = g;
        outRgba[pxOffset + 2] = b;
        outRgba[pxOffset + 3] = 255;
      } else {
        const da = dstA255 / 255.0;
        const sa = a / 255.0;
        const invSa = 1.0 - sa;
        const outA = sa + da * invSa;
        const dInvOutA = (da * invSa) / outA;
        const sOverOutA = sa / outA;

        outRgba[pxOffset + 0] = Math.min(255, Math.max(0, Math.round(r * sOverOutA + outRgba[pxOffset + 0] * dInvOutA)));
        outRgba[pxOffset + 1] = Math.min(255, Math.max(0, Math.round(g * sOverOutA + outRgba[pxOffset + 1] * dInvOutA)));
        outRgba[pxOffset + 2] = Math.min(255, Math.max(0, Math.round(b * sOverOutA + outRgba[pxOffset + 2] * dInvOutA)));
        outRgba[pxOffset + 3] = Math.min(255, Math.max(0, Math.round(outA * 255.0)));
      }
    }
  }
}

export function rasterizeTriangles(
  outRgba: Uint8Array | Uint8ClampedArray,
  imgW: number,
  imgH: number,
  verts2d: Float32Array,
  uvs: Float32Array,
  tris: Tri[],
  texRgba: Uint8Array,
  texW: number,
  texH: number,
  isBilinear: boolean,
  alphaCutoff: number
): void {
  for (let t = 0; t < tris.length; t++) {
    const tri = tris[t];
    rasterizeSingleTriangle(
      outRgba, imgW, imgH, verts2d, uvs,
      tri[0], tri[1], tri[2],
      texRgba, texW, texH, isBilinear, alphaCutoff
    );
  }
}

const yieldQueue: (() => void)[] = [];
let yieldPort1: MessagePort | null = null;
let yieldPort2: MessagePort | null = null;
if (typeof window !== 'undefined' && typeof MessageChannel !== 'undefined') {
  const ch = new MessageChannel();
  yieldPort1 = ch.port1;
  yieldPort2 = ch.port2;
  yieldPort1.onmessage = () => {
    const batch = yieldQueue.splice(0, yieldQueue.length);
    for (let i = 0; i < batch.length; i++) batch[i]();
  };
}

export const yieldToMain = (): Promise<void> =>
  new Promise<void>((resolve) => {
    if (yieldPort2) {
      yieldQueue.push(resolve);
      if (yieldQueue.length === 1) yieldPort2.postMessage(0);
    } else {
      setTimeout(resolve, 0);
    }
  });

export async function drawBatchesSoftware(
  verts2d: Float32Array,
  uvs: Float32Array,
  batches: RenderBatch[],
  depths: Float32Array,
  width: number,
  height: number,
  alphaCutoff: number = 64,
  textureFilter: TextureFilter = 'bilinear',
  onProgress?: ProgressCallback,
  preFlattened?: FlattenedBatches
): Promise<Uint8Array> {
  const out = new Uint8Array(width * height * 4);
  const flat = preFlattened || flattenRenderBatches(batches);
  const total = flat.count;
  if (total === 0) return out;

  const isBilinear = textureFilter === 'bilinear';
  const order = sortFlattenedTriangles(flat, depths);
  const { triV0, triV1, triV2, triBatch } = flat;
  let lastYield = performance.now();

  for (let i = 0; i < total; i++) {
    const tIdx = order[i];
    const batch = flat.batches[triBatch[tIdx]];
    rasterizeSingleTriangle(
      out, width, height, verts2d, uvs,
      triV0[tIdx], triV1[tIdx], triV2[tIdx],
      batch.texRgba, batch.texWidth, batch.texHeight,
      isBilinear, alphaCutoff
    );

    if ((i & 255) === 255) {
      const now = performance.now();
      if (now - lastYield > 65) {
        onProgress?.(Math.round((i / total) * 100), `Rasterizing (${i}/${total} triangles)`);
        await yieldToMain();
        lastYield = performance.now();
      }
    }
  }

  onProgress?.(100, 'Rasterization complete');
  return out;
}

export async function downsampleImage(
  srcRgba: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  onProgress?: ProgressCallback
): Promise<Uint8Array> {
  if (srcW === dstW && srcH === dstH) return srcRgba;

  const dst = new Uint8Array(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  const fx = Math.round(xRatio);
  const fy = Math.round(yRatio);
  let lastYield = performance.now();

  if (fx >= 1 && fy >= 1 && fx * dstW === srcW && fy * dstH === srcH) {
    // Fast exact integer box filter path
    const count = fx * fy;
    const invCount = 1.0 / count;
    const srcStride = srcW * 4;

    for (let dy = 0; dy < dstH; dy++) {
      if ((dy & 127) === 127) {
        const now = performance.now();
        if (now - lastYield > 65) {
          onProgress?.(Math.round((dy / dstH) * 100), `Downsampling (${dy}/${dstH} rows)`);
          await yieldToMain();
          lastYield = performance.now();
        }
      }

      const syBase = dy * fy;
      const dstRow = dy * dstW * 4;
      for (let dx = 0; dx < dstW; dx++) {
        const sxBase = dx * fx * 4;
        let rSum = 0, gSum = 0, bSum = 0, aSum = 0;
        for (let ky = 0; ky < fy; ky++) {
          let sIdx = (syBase + ky) * srcStride + sxBase;
          for (let kx = 0; kx < fx; kx++, sIdx += 4) {
            rSum += srcRgba[sIdx];
            gSum += srcRgba[sIdx + 1];
            bSum += srcRgba[sIdx + 2];
            aSum += srcRgba[sIdx + 3];
          }
        }
        const dIdx = dstRow + dx * 4;
        dst[dIdx + 0] = (rSum * invCount + 0.5) | 0;
        dst[dIdx + 1] = (gSum * invCount + 0.5) | 0;
        dst[dIdx + 2] = (bSum * invCount + 0.5) | 0;
        dst[dIdx + 3] = (aSum * invCount + 0.5) | 0;
      }
    }
    return dst;
  }

  for (let dy = 0; dy < dstH; dy++) {
    if ((dy & 63) === 63) {
      const now = performance.now();
      if (now - lastYield > 65) {
        onProgress?.(Math.round((dy / dstH) * 100), `Downsampling (${dy}/${dstH} rows)`);
        await yieldToMain();
        lastYield = performance.now();
      }
    }

    const syStart = Math.floor(dy * yRatio);
    const syEnd = Math.min(Math.floor((dy + 1) * yRatio), srcH);
    const dstRow = dy * dstW * 4;

    for (let dx = 0; dx < dstW; dx++) {
      const sxStart = Math.floor(dx * xRatio);
      const sxEnd = Math.min(Math.floor((dx + 1) * xRatio), srcW);

      let rSum = 0, gSum = 0, bSum = 0, aSum = 0, count = 0;
      for (let sy = syStart; sy < syEnd; sy++) {
        const srcRow = sy * srcW * 4;
        for (let sx = sxStart; sx < sxEnd; sx++) {
          const sIdx = srcRow + sx * 4;
          rSum += srcRgba[sIdx + 0];
          gSum += srcRgba[sIdx + 1];
          bSum += srcRgba[sIdx + 2];
          aSum += srcRgba[sIdx + 3];
          count++;
        }
      }

      const dIdx = dstRow + dx * 4;
      if (count > 0) {
        const inv = 1.0 / count;
        dst[dIdx + 0] = (rSum * inv + 0.5) | 0;
        dst[dIdx + 1] = (gSum * inv + 0.5) | 0;
        dst[dIdx + 2] = (bSum * inv + 0.5) | 0;
        dst[dIdx + 3] = (aSum * inv + 0.5) | 0;
      }
    }
  }

  return dst;
}

function scanOpaqueBounds32(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaThreshold: number,
  scanX0: number = 0,
  scanY0: number = 0,
  scanX1: number = width,
  scanY1: number = height
): [number, number, number, number] | null {
  const x0 = Math.max(0, scanX0);
  const y0 = Math.max(0, scanY0);
  const x1 = Math.min(width, scanX1);
  const y1 = Math.min(height, scanY1);
  if (x1 <= x0 || y1 <= y0) return null;

  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;

  if ((rgba.byteOffset & 3) === 0) {
    const px32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    for (let y = y0; y < y1; y++) {
      const row = y * width;
      let rowHit = false;
      for (let x = x0; x < x1; x++) {
        if ((px32[row + x] >>> 24) >= alphaThreshold) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          rowHit = true;
        }
      }
      if (rowHit) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  } else {
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width * 4;
      let rowHit = false;
      for (let x = x0; x < x1; x++) {
        if (rgba[rowOffset + x * 4 + 3] >= alphaThreshold) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          rowHit = true;
        }
      }
      if (rowHit) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  return maxX < minX || maxY < minY ? null : [minX, minY, maxX, maxY];
}

export interface TightFrameCrop {
  x: number;
  y: number;
  w: number;
  h: number;
  crop: Uint8Array;
}

/**
 * Extracts a frame's tight opaque bounding sub-rectangle (scanning only inside `roiHint`),
 * avoiding retaining full multi-megabyte transparent borders during union-trimmed animations.
 */
export function extractTightFrameCrop(
  rgba: Uint8Array,
  width: number,
  height: number,
  roiHint?: { x: number; y: number; w: number; h: number },
  alphaThreshold: number = 1
): TightFrameCrop {
  const bounds = roiHint
    ? scanOpaqueBounds32(rgba, width, height, alphaThreshold, roiHint.x, roiHint.y, roiHint.x + roiHint.w, roiHint.y + roiHint.h)
    : scanOpaqueBounds32(rgba, width, height, alphaThreshold);

  if (!bounds) {
    return { x: 0, y: 0, w: 0, h: 0, crop: new Uint8Array(0) };
  }

  const [minX, minY, maxX, maxY] = bounds;
  const cw = maxX - minX + 1;
  const ch = maxY - minY + 1;
  const crop = new Uint8Array(cw * ch * 4);
  const srcStride = width * 4;
  const rowBytes = cw * 4;

  for (let y = 0; y < ch; y++) {
    const sOff = (minY + y) * srcStride + minX * 4;
    crop.set(rgba.subarray(sOff, sOff + rowBytes), y * rowBytes);
  }
  return { x: minX, y: minY, w: cw, h: ch, crop };
}

/**
 * Blits a tight frame crop into a cleared union-trimmed RGBA canvas buffer.
 */
export function blitTightCrop(
  src: TightFrameCrop,
  originX: number,
  originY: number,
  dstRgba: Uint8Array,
  dstW: number,
  dstH: number
): void {
  new Uint32Array(dstRgba.buffer, dstRgba.byteOffset, dstW * dstH).fill(0);
  if (src.w <= 0 || src.h <= 0) return;

  const dx = src.x - originX;
  const dy = src.y - originY;
  const rowBytes = src.w * 4;
  const dstStride = dstW * 4;
  for (let y = 0; y < src.h; y++) {
    const dOff = (dy + y) * dstStride + dx * 4;
    const sOff = y * rowBytes;
    dstRgba.set(src.crop.subarray(sOff, sOff + rowBytes), dOff);
  }
}

/**
 * Crops an RGBA buffer to the minimal bounding box containing non-transparent pixels,
 * mimicking ImageMagick's `magick in.png -trim +repage out.png`.
 */
export function trimTransparent(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaThreshold: number = 1
): { trimmedRgba: Uint8Array; width: number; height: number; bbox: [number, number, number, number] } {
  const bounds = scanOpaqueBounds32(rgba, width, height, alphaThreshold);
  if (!bounds) {
    return { trimmedRgba: rgba, width, height, bbox: [0, 0, width, height] };
  }

  const [minX, minY, maxX, maxY] = bounds;
  const trimmedW = maxX - minX + 1;
  const trimmedH = maxY - minY + 1;
  const trimmedRgba = new Uint8Array(trimmedW * trimmedH * 4);
  const srcStride = width * 4;
  const rowBytes = trimmedW * 4;

  for (let y = 0; y < trimmedH; y++) {
    const srcRow = (minY + y) * srcStride + minX * 4;
    trimmedRgba.set(rgba.subarray(srcRow, srcRow + rowBytes), y * rowBytes);
  }

  return {
    trimmedRgba,
    width: trimmedW,
    height: trimmedH,
    bbox: [minX, minY, maxX + 1, maxY + 1],
  };
}

/**
 * Crops an array of RGBA animation frames to their shared union bounding box containing non-transparent pixels,
 * preserving consistent frame dimensions across the animation sequence.
 */
export function trimFramesUnion(
  frames: Uint8Array[],
  width: number,
  height: number,
  alphaThreshold: number = 1
): { trimmedFrames: Uint8Array[]; width: number; height: number; bbox: [number, number, number, number] } {
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;

  for (const frame of frames) {
    const bounds = scanOpaqueBounds32(frame, width, height, alphaThreshold);
    if (bounds) {
      if (bounds[0] < minX) minX = bounds[0];
      if (bounds[1] < minY) minY = bounds[1];
      if (bounds[2] > maxX) maxX = bounds[2];
      if (bounds[3] > maxY) maxY = bounds[3];
    }
  }

  if (maxX < minX || maxY < minY) {
    return { trimmedFrames: frames, width, height, bbox: [0, 0, width, height] };
  }

  const trimmedW = maxX - minX + 1;
  const trimmedH = maxY - minY + 1;
  const srcStride = width * 4;
  const rowBytes = trimmedW * 4;
  const trimmedFrames = frames.map((frame) => {
    const trimmed = new Uint8Array(trimmedW * trimmedH * 4);
    for (let y = 0; y < trimmedH; y++) {
      const srcRow = (minY + y) * srcStride + minX * 4;
      trimmed.set(frame.subarray(srcRow, srcRow + rowBytes), y * rowBytes);
    }
    return trimmed;
  });

  return {
    trimmedFrames,
    width: trimmedW,
    height: trimmedH,
    bbox: [minX, minY, maxX + 1, maxY + 1],
  };
}
