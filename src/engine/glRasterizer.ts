import { ProgressCallback, TextureFilter } from './types';
import {
  downsampleImage,
  drawBatchesSoftware,
  FlattenedBatches,
  sortFlattenedTriangles,
} from './rasterizer';

const RASTER_VS = `#version 300 es
precision highp float;
in vec2 aPos;
in vec2 aUv;
uniform vec2 uWorkSize;
out vec2 vUv;
void main() {
  vUv = aUv;
  vec2 clip = ((aPos + vec2(0.5)) / uWorkSize) * 2.0 - 1.0;
  gl_Position = vec4(clip, 0.0, 1.0);
}
`;

const RASTER_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform int uIsBilinear;
uniform float uAlphaCutoff;
out vec4 fragColor;

void main() {
  float u = clamp(vUv.x, 0.0, 1.0);
  float v = 1.0 - clamp(vUv.y, 0.0, 1.0);
  int tw = int(uTexSize.x);
  int th = int(uTexSize.y);

  vec4 rgba;
  if (uIsBilinear == 0) {
    int tx = min(int(floor(u * float(tw - 1))), tw - 1);
    int ty = min(int(floor(v * float(th - 1))), th - 1);
    rgba = texelFetch(uTex, ivec2(tx, ty), 0);
    float a255 = floor(rgba.a * 255.0 + 0.5);
    if (a255 < uAlphaCutoff) discard;
    float qa = a255 / 255.0;
    fragColor = vec4(rgba.rgb * qa, qa);
    return;
  }

  float xf = u * float(tw - 1);
  float yf = v * float(th - 1);
  int x0 = int(floor(xf));
  int y0 = int(floor(yf));
  int x1 = min(x0 + 1, tw - 1);
  int y1 = min(y0 + 1, th - 1);
  float dx = xf - float(x0);
  float dy = yf - float(y0);

  vec4 t00 = texelFetch(uTex, ivec2(x0, y0), 0);
  vec4 t10 = texelFetch(uTex, ivec2(x1, y0), 0);
  vec4 t01 = texelFetch(uTex, ivec2(x0, y1), 0);
  vec4 t11 = texelFetch(uTex, ivec2(x1, y1), 0);

  float f00 = (1.0 - dx) * (1.0 - dy);
  float f10 = dx * (1.0 - dy);
  float f01 = (1.0 - dx) * dy;
  float f11 = dx * dy;

  float a = t00.a * f00 + t10.a * f10 + t01.a * f01 + t11.a * f11;
  float a255 = floor(a * 255.0 + 0.5);
  if (a255 < uAlphaCutoff) discard;

  float w00 = f00 * t00.a;
  float w10 = f10 * t10.a;
  float w01 = f01 * t01.a;
  float w11 = f11 * t11.a;
  float wSum = w00 + w10 + w01 + w11;

  vec3 rgb;
  if (wSum > 1e-6) {
    rgb = (t00.rgb * w00 + t10.rgb * w10 + t01.rgb * w01 + t11.rgb * w11) / wSum;
  } else {
    rgb = t00.rgb * f00 + t10.rgb * f10 + t01.rgb * f01 + t11.rgb * f11;
  }

  float qa = a255 / 255.0;
  fragColor = vec4(rgb * qa, qa);
}
`;

const DOWNSAMPLE_VS = `#version 300 es
precision highp float;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const DOWNSAMPLE_FS = `#version 300 es
precision highp float;
uniform sampler2D uWorkTex;
uniform ivec2 uWorkSize;
uniform vec2 uRatio;
out vec4 fragColor;

void main() {
  ivec2 dstCoord = ivec2(gl_FragCoord.xy);
  int sxStart = int(floor(float(dstCoord.x) * uRatio.x));
  int sxEnd = min(uWorkSize.x, int(floor(float(dstCoord.x + 1) * uRatio.x)));
  int syStart = int(floor(float(dstCoord.y) * uRatio.y));
  int syEnd = min(uWorkSize.y, int(floor(float(dstCoord.y + 1) * uRatio.y)));

  vec4 sum = vec4(0.0);
  int count = 0;
  for (int sy = syStart; sy < syEnd; sy++) {
    for (int sx = sxStart; sx < sxEnd; sx++) {
      vec4 p = texelFetch(uWorkTex, ivec2(sx, sy), 0);
      if (p.a > 1e-4) {
        sum.rgb += min(vec3(1.0), p.rgb / p.a);
        sum.a += p.a;
      }
      count++;
    }
  }
  vec4 avg = count > 0 ? (sum / float(count)) : vec4(0.0);
  fragColor = avg.a >= (0.5 / 255.0) ? avg : vec4(0.0);
}
`;

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
  isFloat: boolean;
}

export interface PixelRoi {
  x: number;
  y: number;
  w: number;
  h: number;
}

class GlRasterContext {
  private gl: WebGL2RenderingContext;
  private rasterProg: WebGLProgram;
  private downsampleProg: WebGLProgram;
  private vbo: WebGLBuffer;
  private vao: WebGLVertexArrayObject;
  private quadVao: WebGLVertexArrayObject;
  private texCache = new WeakMap<Uint8Array, { tex: WebGLTexture; width: number; height: number }>();
  private workTarget: FboTarget | null = null;
  private dstTarget: FboTarget | null = null;
  private stagingVerts = new Float32Array(65536);
  private stagingOrder = new Int32Array(0);
  private stagingRead = new Uint8Array(0);
  private maxTexSize: number;
  private supportsHalfFloatBlend: boolean;
  private lost = false;

  // Cached uniform locations
  private rLocWorkSize: WebGLUniformLocation | null;
  private rLocTex: WebGLUniformLocation | null;
  private rLocTexSize: WebGLUniformLocation | null;
  private rLocIsBilinear: WebGLUniformLocation | null;
  private rLocAlphaCutoff: WebGLUniformLocation | null;

  private dLocWorkTex: WebGLUniformLocation | null;
  private dLocWorkSize: WebGLUniformLocation | null;
  private dLocRatio: WebGLUniformLocation | null;

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.maxTexSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    const hasHalfColor = Boolean(gl.getExtension('EXT_color_buffer_half_float') || gl.getExtension('EXT_color_buffer_float'));
    const hasFloatBlend = Boolean(gl.getExtension('EXT_float_blend'));
    this.supportsHalfFloatBlend = hasHalfColor && hasFloatBlend;

    this.rasterProg = this.linkProgram(RASTER_VS, RASTER_FS);
    this.downsampleProg = this.linkProgram(DOWNSAMPLE_VS, DOWNSAMPLE_FS);

    this.rLocWorkSize = gl.getUniformLocation(this.rasterProg, 'uWorkSize');
    this.rLocTex = gl.getUniformLocation(this.rasterProg, 'uTex');
    this.rLocTexSize = gl.getUniformLocation(this.rasterProg, 'uTexSize');
    this.rLocIsBilinear = gl.getUniformLocation(this.rasterProg, 'uIsBilinear');
    this.rLocAlphaCutoff = gl.getUniformLocation(this.rasterProg, 'uAlphaCutoff');

    this.dLocWorkTex = gl.getUniformLocation(this.downsampleProg, 'uWorkTex');
    this.dLocWorkSize = gl.getUniformLocation(this.downsampleProg, 'uWorkSize');
    this.dLocRatio = gl.getUniformLocation(this.downsampleProg, 'uRatio');

    const vbo = gl.createBuffer();
    const vao = gl.createVertexArray();
    const quadVao = gl.createVertexArray();
    if (!vbo || !vao || !quadVao) {
      throw new Error('Failed to create WebGL buffers');
    }
    this.vbo = vbo;
    this.vao = vao;
    this.quadVao = quadVao;

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    const posLoc = gl.getAttribLocation(this.rasterProg, 'aPos');
    const uvLoc = gl.getAttribLocation(this.rasterProg, 'aUv');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(uvLoc);
    gl.vertexAttribPointer(uvLoc, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
  }

  public static tryCreate(): GlRasterContext | null {
    try {
      let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
      if (typeof OffscreenCanvas !== 'undefined') {
        canvas = new OffscreenCanvas(16, 16);
      } else if (typeof document !== 'undefined') {
        canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 16;
      }
      if (!canvas) return null;

      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      }) as WebGL2RenderingContext | null;
      if (!gl) return null;

      const inst = new GlRasterContext(gl);
      if (typeof (canvas as any).addEventListener === 'function') {
        (canvas as any).addEventListener('webglcontextlost', () => {
          inst.lost = true;
        });
      }
      return inst;
    } catch {
      return null;
    }
  }

  public isUsable(): boolean {
    return !this.lost && !this.gl.isContextLost();
  }

  public getPrecisionLabel(): string {
    return this.supportsHalfFloatBlend ? 'RGBA16F' : 'RGBA8';
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error('Failed to create WebGL shader');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`Shader compile error: ${info}`);
    }
    return shader;
  }

  private linkProgram(vsSrc: string, fsSrc: string): WebGLProgram {
    const gl = this.gl;
    const vs = this.compileShader(gl.VERTEX_SHADER, vsSrc);
    const fs = this.compileShader(gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    if (!prog) throw new Error('Failed to create WebGL program');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error(`Program link error: ${info}`);
    }
    return prog;
  }

  private ensureTarget(existing: FboTarget | null, w: number, h: number, preferFloat: boolean): FboTarget | null {
    const gl = this.gl;
    const wantFloat = preferFloat && this.supportsHalfFloatBlend;
    if (existing && existing.width === w && existing.height === h && existing.isFloat === wantFloat) {
      return existing;
    }
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }

    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) return null;

    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    if (wantFloat) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      if (wantFloat) {
        return this.ensureTarget(null, w, h, false);
      }
      return null;
    }

    return { fbo, tex, width: w, height: h, isFloat: wantFloat };
  }

  private getOrUploadTexture(rgba: Uint8Array, width: number, height: number): WebGLTexture | null {
    const cached = this.texCache.get(rgba);
    if (cached && cached.width === width && cached.height === height) {
      return cached.tex;
    }
    if (width > this.maxTexSize || height > this.maxTexSize) return null;

    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
    this.texCache.set(rgba, { tex, width, height });
    return tex;
  }

  private computeWorkRoi(
    verts2d: Float32Array,
    activeVerts: Int32Array,
    workW: number,
    workH: number,
    dstW: number,
    dstH: number
  ): {
    dx0: number;
    dy0: number;
    dw: number;
    dh: number;
    wx0: number;
    wy0: number;
    ww: number;
    wh: number;
  } {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const len = activeVerts.length;

    if (len > 0) {
      for (let i = 0; i < len; i++) {
        const idx = activeVerts[i] * 2;
        const x = verts2d[idx];
        const y = verts2d[idx + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    } else {
      for (let i = 0; i < verts2d.length; i += 2) {
        const x = verts2d[i];
        const y = verts2d[i + 1];
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    if (!Number.isFinite(minX) || maxX < 0 || maxY < 0 || minX >= workW || minY >= workH) {
      return { dx0: 0, dy0: 0, dw: 0, dh: 0, wx0: 0, wy0: 0, ww: 0, wh: 0 };
    }

    const scaleX = workW / dstW;
    const scaleY = workH / dstH;
    const dx0 = Math.max(0, Math.floor((minX - 4) / scaleX));
    const dy0 = Math.max(0, Math.floor((minY - 4) / scaleY));
    const dx1 = Math.min(dstW, Math.ceil((maxX + 4) / scaleX));
    const dy1 = Math.min(dstH, Math.ceil((maxY + 4) / scaleY));
    const dw = dx1 - dx0;
    const dh = dy1 - dy0;
    if (dw <= 0 || dh <= 0) {
      return { dx0: 0, dy0: 0, dw: 0, dh: 0, wx0: 0, wy0: 0, ww: 0, wh: 0 };
    }

    const wx0 = Math.max(0, Math.floor(dx0 * scaleX));
    const wy0 = Math.max(0, Math.floor(dy0 * scaleY));
    const wx1 = Math.min(workW, Math.ceil(dx1 * scaleX));
    const wy1 = Math.min(workH, Math.ceil(dy1 * scaleY));
    return { dx0, dy0, dw, dh, wx0, wy0, ww: wx1 - wx0, wh: wy1 - wy0 };
  }

  public renderFrame(
    verts2d: Float32Array,
    uvs: Float32Array,
    flat: FlattenedBatches,
    depths: Float32Array,
    workW: number,
    workH: number,
    dstW: number,
    dstH: number,
    alphaCutoff: number,
    textureFilter: TextureFilter,
    reuseOutRgba?: Uint8Array,
    roiOut?: PixelRoi
  ): Uint8Array | null {
    if (!this.isUsable()) return null;
    if (workW > this.maxTexSize || workH > this.maxTexSize || dstW > this.maxTexSize || dstH > this.maxTexSize) {
      return null;
    }

    const dstBytes = dstW * dstH * 4;
    const outRgba = reuseOutRgba && reuseOutRgba.byteLength === dstBytes
      ? reuseOutRgba
      : new Uint8Array(dstBytes);
    new Uint32Array(outRgba.buffer, outRgba.byteOffset, dstW * dstH).fill(0);

    const total = flat.count;
    if (total === 0) {
      if (roiOut) { roiOut.x = 0; roiOut.y = 0; roiOut.w = 0; roiOut.h = 0; }
      return outRgba;
    }

    const roi = this.computeWorkRoi(verts2d, flat.activeVerts, workW, workH, dstW, dstH);
    if (roi.dw <= 0 || roi.dh <= 0) {
      if (roiOut) { roiOut.x = 0; roiOut.y = 0; roiOut.w = 0; roiOut.h = 0; }
      return outRgba;
    }
    if (roiOut) {
      roiOut.x = roi.dx0;
      roiOut.y = roi.dy0;
      roiOut.w = roi.dw;
      roiOut.h = roi.dh;
    }

    // Upload/check all batch textures up front
    const glTextures: WebGLTexture[] = new Array(flat.batches.length);
    for (let i = 0; i < flat.batches.length; i++) {
      const b = flat.batches[i];
      const tex = this.getOrUploadTexture(b.texRgba, b.texWidth, b.texHeight);
      if (!tex) return null;
      glTextures[i] = tex;
    }

    const workTarget = this.ensureTarget(this.workTarget, workW, workH, true);
    if (!workTarget) return null;
    this.workTarget = workTarget;

    const dstTarget = this.ensureTarget(this.dstTarget, dstW, dstH, false);
    if (!dstTarget) return null;
    this.dstTarget = dstTarget;

    // Sort triangles descending back-to-front using flat reusable Int32Array
    if (this.stagingOrder.length < total) {
      this.stagingOrder = new Int32Array(total);
    }
    const order = sortFlattenedTriangles(flat, depths, this.stagingOrder);

    // Pack sorted vertices into interleaved staging Float32Array: [x, y, u, v] x 3 vertices per tri
    const floatsNeeded = total * 12;
    if (this.stagingVerts.length < floatsNeeded) {
      this.stagingVerts = new Float32Array(floatsNeeded);
    }
    const vboBuf = this.stagingVerts;
    const { triV0, triV1, triV2, triBatch } = flat;

    const runStarts: number[] = [];
    const runCounts: number[] = [];
    const runBatches: number[] = [];

    let curBatch = triBatch[order[0]];
    let curRunStart = 0;

    for (let i = 0; i < total; i++) {
      const tIdx = order[i];
      const bIdx = triBatch[tIdx];
      if (bIdx !== curBatch) {
        runStarts.push(curRunStart * 3);
        runCounts.push((i - curRunStart) * 3);
        runBatches.push(curBatch);
        curBatch = bIdx;
        curRunStart = i;
      }

      const i0 = triV0[tIdx];
      const i1 = triV1[tIdx];
      const i2 = triV2[tIdx];
      const base = i * 12;

      vboBuf[base + 0] = verts2d[i0 * 2 + 0];
      vboBuf[base + 1] = verts2d[i0 * 2 + 1];
      vboBuf[base + 2] = uvs[i0 * 2 + 0];
      vboBuf[base + 3] = uvs[i0 * 2 + 1];

      vboBuf[base + 4] = verts2d[i1 * 2 + 0];
      vboBuf[base + 5] = verts2d[i1 * 2 + 1];
      vboBuf[base + 6] = uvs[i1 * 2 + 0];
      vboBuf[base + 7] = uvs[i1 * 2 + 1];

      vboBuf[base + 8] = verts2d[i2 * 2 + 0];
      vboBuf[base + 9] = verts2d[i2 * 2 + 1];
      vboBuf[base + 10] = uvs[i2 * 2 + 0];
      vboBuf[base + 11] = uvs[i2 * 2 + 1];
    }
    runStarts.push(curRunStart * 3);
    runCounts.push((total - curRunStart) * 3);
    runBatches.push(curBatch);

    const gl = this.gl;

    // Pass 1: Scissored render into premultiplied workTarget (workW x workH)
    gl.bindFramebuffer(gl.FRAMEBUFFER, workTarget.fbo);
    gl.viewport(0, 0, workW, workH);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(roi.wx0, roi.wy0, roi.ww, roi.wh);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.rasterProg);
    gl.uniform2f(this.rLocWorkSize, workW, workH);
    gl.uniform1i(this.rLocTex, 0);
    gl.uniform1i(this.rLocIsBilinear, textureFilter === 'bilinear' ? 1 : 0);
    gl.uniform1f(this.rLocAlphaCutoff, alphaCutoff);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    // Always orphan the STREAM_DRAW VBO with bufferData (triggers D3D11 MAP_WRITE_DISCARD vs bufferSubData stalls)
    gl.bufferData(gl.ARRAY_BUFFER, vboBuf.subarray(0, floatsNeeded), gl.STREAM_DRAW);

    gl.activeTexture(gl.TEXTURE0);
    for (let r = 0; r < runStarts.length; r++) {
      const bIdx = runBatches[r];
      const batch = flat.batches[bIdx];
      gl.bindTexture(gl.TEXTURE_2D, glTextures[bIdx]);
      gl.uniform2f(this.rLocTexSize, batch.texWidth, batch.texHeight);
      gl.drawArrays(gl.TRIANGLES, runStarts[r], runCounts[r]);
    }
    gl.bindVertexArray(null);

    // Pass 2: Scissored unpremultiply & box-downsample into dstTarget (dstW x dstH)
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstTarget.fbo);
    gl.viewport(0, 0, dstW, dstH);
    gl.scissor(roi.dx0, roi.dy0, roi.dw, roi.dh);
    gl.disable(gl.BLEND);
    gl.useProgram(this.downsampleProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, workTarget.tex);
    gl.uniform1i(this.dLocWorkTex, 0);
    gl.uniform2i(this.dLocWorkSize, workW, workH);
    gl.uniform2f(this.dLocRatio, workW / dstW, workH / dstH);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.disable(gl.SCISSOR_TEST);

    // Pass 3: Tight ROI readback
    if (roi.dx0 === 0 && roi.dy0 === 0 && roi.dw === dstW && roi.dh === dstH) {
      gl.readPixels(0, 0, dstW, dstH, gl.RGBA, gl.UNSIGNED_BYTE, outRgba);
    } else {
      const roiBytes = roi.dw * roi.dh * 4;
      if (this.stagingRead.byteLength < roiBytes) {
        this.stagingRead = new Uint8Array(dstW * dstH * 4);
      }
      const roiView = this.stagingRead.subarray(0, roiBytes);
      gl.readPixels(roi.dx0, roi.dy0, roi.dw, roi.dh, gl.RGBA, gl.UNSIGNED_BYTE, roiView);
      const roiRowBytes = roi.dw * 4;
      const dstStride = dstW * 4;
      for (let r = 0; r < roi.dh; r++) {
        const sOff = r * roiRowBytes;
        const dOff = (roi.dy0 + r) * dstStride + roi.dx0 * 4;
        outRgba.set(roiView.subarray(sOff, sOff + roiRowBytes), dOff);
      }
    }

    return outRgba;
  }
}

let cachedGl: GlRasterContext | null | undefined = undefined;

export function getGlRasterizer(): GlRasterContext | null {
  if (cachedGl === undefined) {
    cachedGl = GlRasterContext.tryCreate();
  } else if (cachedGl && !cachedGl.isUsable()) {
    cachedGl = GlRasterContext.tryCreate();
  }
  return cachedGl;
}

/**
 * Renders sorted batches at `workW x workH` and box-downsamples to `dstW x dstH`,
 * using WebGL2 GPU acceleration when available with transparent CPU fallback.
 */
export async function rasterizeFrameFast(
  verts2d: Float32Array,
  uvs: Float32Array,
  flat: FlattenedBatches,
  depths: Float32Array,
  workW: number,
  workH: number,
  dstW: number,
  dstH: number,
  alphaCutoff: number = 64,
  textureFilter: TextureFilter = 'bilinear',
  onProgress?: ProgressCallback,
  reuseOutRgba?: Uint8Array,
  roiOut?: PixelRoi
): Promise<Uint8Array> {
  const gl = getGlRasterizer();
  if (gl) {
    const gpuRgba = gl.renderFrame(
      verts2d, uvs, flat, depths,
      workW, workH, dstW, dstH,
      alphaCutoff, textureFilter,
      reuseOutRgba, roiOut
    );
    if (gpuRgba) {
      onProgress?.(100, 'GPU rasterization complete');
      return gpuRgba;
    }
  }
  const hiRes = await drawBatchesSoftware(
    verts2d, uvs, flat.batches, depths,
    workW, workH, alphaCutoff, textureFilter,
    onProgress, flat
  );
  const res = (workW !== dstW || workH !== dstH)
    ? await downsampleImage(hiRes, workW, workH, dstW, dstH, onProgress)
    : hiRes;
  if (roiOut) {
    roiOut.x = 0; roiOut.y = 0; roiOut.w = dstW; roiOut.h = dstH;
  }
  if (reuseOutRgba && reuseOutRgba.byteLength === res.byteLength) {
    reuseOutRgba.set(res);
    return reuseOutRgba;
  }
  return res;
}
