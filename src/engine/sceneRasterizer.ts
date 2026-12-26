import type { BlendKind, RGBA, SceneDrawBatch } from './npTypes';
import type { DecodedTexture } from './unityBundle';

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

// Unity CompareFunction and StencilOp use different enum values from GL.
function stencilTest(compare: number, ref: number, v: number): boolean {
  switch (compare) {
    case 1: return false;
    case 2: return ref < v;
    case 3: return ref === v;
    case 4: return ref <= v;
    case 5: return ref > v;
    case 6: return ref !== v;
    case 7: return ref >= v;
    default: return true;
  }
}

function stencilValue(pass: number, ref: number, v: number): number {
  switch (pass) {
    case 1: return 0;
    case 2: return ref;
    case 3: return Math.min(255, v + 1);
    case 4: return Math.max(0, v - 1);
    case 5: return v ^ 255;
    case 6: return (v + 1) & 255;
    case 7: return (v - 1) & 255;
    default: return v;
  }
}

function sortBatches(batches: SceneDrawBatch[]): {
  opaque: SceneDrawBatch[];
  transparent: SceneDrawBatch[];
} {
  const indexed = batches.map((b, idx) => ({ b, idx }));
  const opaque: { b: SceneDrawBatch; idx: number }[] = [];
  const transparent: { b: SceneDrawBatch; idx: number }[] = [];

  for (const item of indexed) {
    if (item.b.blendKind === 'opaque' || item.b.blendKind === 'cutout') {
      opaque.push(item);
    } else {
      transparent.push(item);
    }
  }

  opaque.sort((x, y) => {
    const dx = x.b.sortingOrder - y.b.sortingOrder;
    if (dx !== 0) return dx;
    const vx = (x.b.viewDepth ?? 0) - (y.b.viewDepth ?? 0);
    if (Math.abs(vx) > 1e-4) return vx; // front-to-back for opaque
    return x.idx - y.idx;
  });

  transparent.sort((x, y) => {
    const rq = (x.b.renderQueue ?? 3000) - (y.b.renderQueue ?? 3000);
    if (rq !== 0) return rq;
    const so = x.b.sortingOrder - y.b.sortingOrder;
    if (so !== 0) return so;
    const dx = (x.b.viewDepth ?? 0) + x.b.sortingFudge;
    const dy = (y.b.viewDepth ?? 0) + y.b.sortingFudge;
    if (Math.abs(dy - dx) > 1e-4) return dy - dx; // back-to-front
    return x.idx - y.idx;
  });

  return {
    opaque: opaque.map((i) => i.b),
    // Unity draws the depth-writing pass and the soft edge pass at
    // the same renderer's position in the transparent queue.
    transparent: transparent.flatMap(({ b }): SceneDrawBatch[] => {
      if (b.blendKind === 'mulThenAdd') {
        return [{ ...b, blendKind: 'mul' }, { ...b, blendKind: 'add' }];
      }
      if (b.splitAlpha === undefined) return [b];
      return [
        { ...b, alphaPass: 'solid', zWrite: true },
        { ...b, alphaPass: 'edge', zWrite: false },
      ];
    }),
  };
}

function composeTransform(vp: Float64Array, m: Float64Array | null): Float32Array {
  const out = new Float32Array(16);
  if (!m) {
    for (let i = 0; i < 16; i++) out[i] = vp[i];
    return out;
  }
  for (let r = 0; r < 4; r++) {
    const r0 = vp[r * 4];
    const r1 = vp[r * 4 + 1];
    const r2 = vp[r * 4 + 2];
    const r3 = vp[r * 4 + 3];
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] = r0 * m[c] + r1 * m[4 + c] + r2 * m[8 + c] + r3 * m[12 + c];
    }
  }
  return out;
}

const VS_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 a_pos;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec4 a_col;
uniform mat4 u_mvp;
uniform vec4 u_heightPlane;
out float v_height;
out vec2 v_uv;
out vec4 v_col;
void main() {
  v_height = dot(u_heightPlane, vec4(a_pos, 1.0));
  v_uv = a_uv;
  v_col = a_col;
  gl_Position = u_mvp * vec4(a_pos, 1.0);
}`;

const FS_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
in float v_height;
in vec4 v_col;
uniform sampler2D u_tex;
uniform sampler2D u_subTex;
uniform sampler2D u_maskTex;
uniform vec4 u_maskST;
uniform bool u_hasMask;
uniform int u_hasTex;
uniform int u_hasSubTex;
uniform int u_hasDistort;
uniform float u_distortAmount;
uniform vec4 u_tint;
uniform vec3 u_addColor;
uniform vec4 u_mainST;
uniform vec4 u_subST;
uniform int u_blendMode; // 0=opaque, 1=cutout, 2=alpha, 3=add, 4=muladd, 5=sub, 6=mul
uniform float u_cutoff;
uniform float u_edgeCutoff;
uniform int u_alphaPass;
uniform bool u_stencil;
out vec4 outColor;
void main() {
  if (v_height <= 0.0) discard;
  vec2 uv = v_uv * u_mainST.xy + u_mainST.zw;
  if (u_hasDistort != 0 && u_hasSubTex == 1) {
    vec2 sUv = v_uv * u_subST.xy + u_subST.zw;
    vec4 off = texture(u_subTex, vec2(sUv.x, 1.0 - sUv.y));
    uv += u_hasDistort >= 2 ? (off.yy - 0.5) * u_distortAmount * u_mainST.xy
                            : (off.xy - 0.5) * 0.08 * u_distortAmount;
  }
  vec4 tex = u_hasTex == 1 ? texture(u_tex, vec2(uv.x, 1.0 - uv.y)) : vec4(1.0);
  vec4 vc = v_col * u_tint;
  vec3 rgb = tex.rgb * vc.rgb + u_addColor;
  float a = clamp(tex.a * vc.a, 0.0, 1.0);

  if (u_hasMask) {
    vec2 maskUV = v_uv * u_maskST.xy + u_maskST.zw;
    a *= texture(u_maskTex, vec2(maskUV.x, 1.0 - maskUV.y)).r;
  }
  if (u_hasDistort == 3 && u_hasSubTex == 1) a *= texture(u_subTex, vec2(v_uv.x, 1.0 - v_uv.y)).a;
  if ((u_blendMode == 1 || u_alphaPass == 1) && a < u_cutoff) discard;
  if (u_alphaPass == 2 && (a >= u_cutoff || a < u_edgeCutoff)) discard;
  if (u_blendMode == 0 || u_blendMode == 1) {
    outColor = vec4(rgb, 1.0);
  } else if (u_blendMode == 2) {
    if (!u_stencil && a <= 0.002) discard;
    outColor = vec4(rgb * a, a);
  } else if (u_blendMode == 3) {
    vec3 prem = rgb * a;
    float glowA = clamp(max(prem.r, max(prem.g, prem.b)), 0.0, 1.0);
    if (!u_stencil && glowA <= 0.001) discard;
    outColor = vec4(prem, glowA);
  } else if (u_blendMode == 4) {
    vec3 premRgb = rgb * a;
    float vis = max(a, max(premRgb.r, max(premRgb.g, premRgb.b)));
    if (!u_stencil && vis <= 0.002) discard;
    float outA = clamp(vis, 0.0, 1.0);
    outColor = vec4(premRgb, outA);
  } else if (u_blendMode == 6) {
    vec3 factor = mix(vec3(1.0), clamp(rgb, 0.0, 1.0), a);
    outColor = vec4(factor, 1.0);
  } else {
    vec3 dark = clamp(rgb * a, 0.0, 1.0);
    outColor = vec4(dark, 0.0);
  }
}`;

const VS_QUAD = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

// The scene accumulates premultiplied HDR color. Resolve straight alpha on
// the GPU and invert rows only for top-down RGBA export.
const FS_RESOLVE = `#version 300 es
precision highp float;
uniform sampler2D u_scene;
out vec4 outColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  p.y = textureSize(u_scene, 0).y - 1 - p.y;
  vec4 c = texelFetch(u_scene, p, 0);
  float a = clamp(c.a, 0.0, 1.0);
  outColor = a > 0.0001 ? vec4(clamp(c.rgb / a, 0.0, 1.0), a) : vec4(0.0);
}`;

const FS_FADE = `#version 300 es
precision highp float;
uniform vec4 u_fade;
out vec4 outColor;
void main() {
  float a = clamp(u_fade.a, 0.0, 1.0);
  outColor = vec4(u_fade.rgb * a, a);
}`;

interface GlProgramInfo {
  prog: WebGLProgram;
  uMvp: WebGLUniformLocation | null;
  uTex: WebGLUniformLocation | null;
  uSubTex: WebGLUniformLocation | null;
  uMaskTex: WebGLUniformLocation | null;
  uMaskST: WebGLUniformLocation | null;
  uHasMask: WebGLUniformLocation | null;
  uHasTex: WebGLUniformLocation | null;
  uHasSubTex: WebGLUniformLocation | null;
  uHasDistort: WebGLUniformLocation | null;
  uDistortAmount: WebGLUniformLocation | null;
  uTint: WebGLUniformLocation | null;
  uAddColor: WebGLUniformLocation | null;
  uMainST: WebGLUniformLocation | null;
  uSubST: WebGLUniformLocation | null;
  uBlendMode: WebGLUniformLocation | null;
  uCutoff: WebGLUniformLocation | null;
  uHeightPlane: WebGLUniformLocation | null;
  uEdgeCutoff: WebGLUniformLocation | null;
  uAlphaPass: WebGLUniformLocation | null;
  uStencil: WebGLUniformLocation | null;
}

class GlSceneBackend {
  private gl: WebGL2RenderingContext;
  private width: number;
  private height: number;
  private progInfo: GlProgramInfo;
  private resolveProg: WebGLProgram;
  private fadeProg: WebGLProgram;
  private fadeLoc: WebGLUniformLocation | null;
  private quadVao: WebGLVertexArrayObject;
  private dynVao: WebGLVertexArrayObject;
  private posBuf: WebGLBuffer;
  private uvBuf: WebGLBuffer;
  private colBuf: WebGLBuffer;
  private idxBuf: WebGLBuffer;
  private whiteColBuf: Float32Array = new Float32Array(0);
  private texCache = new WeakMap<DecodedTexture, WebGLTexture>();
  private fbo: WebGLFramebuffer;
  private colorTex: WebGLTexture;
  private depthRb: WebGLRenderbuffer;
  private isFloatFbo: boolean;
  private readbackBuffers: WebGLBuffer[] = [];
  private availableBuffers: WebGLBuffer[] = [];

  constructor(gl: WebGL2RenderingContext, width: number, height: number) {
    this.gl = gl;
    this.width = width;
    this.height = height;

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(sh) || 'Shader compile error');
      }
      return sh;
    };
    const link = (vsSrc: string, fsSrc: string) => {
      const p = gl.createProgram()!;
      gl.attachShader(p, compile(gl.VERTEX_SHADER, vsSrc));
      gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsSrc));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(p) || 'Program link error');
      }
      return p;
    };

    const prog = link(VS_SRC, FS_SRC);
    this.progInfo = {
      prog,
      uMvp: gl.getUniformLocation(prog, 'u_mvp'),
      uTex: gl.getUniformLocation(prog, 'u_tex'),
      uSubTex: gl.getUniformLocation(prog, 'u_subTex'),
      uMaskTex: gl.getUniformLocation(prog, 'u_maskTex'),
      uMaskST: gl.getUniformLocation(prog, 'u_maskST'),
      uHasMask: gl.getUniformLocation(prog, 'u_hasMask'),
      uHasTex: gl.getUniformLocation(prog, 'u_hasTex'),
      uHasSubTex: gl.getUniformLocation(prog, 'u_hasSubTex'),
      uHasDistort: gl.getUniformLocation(prog, 'u_hasDistort'),
      uDistortAmount: gl.getUniformLocation(prog, 'u_distortAmount'),
      uTint: gl.getUniformLocation(prog, 'u_tint'),
      uAddColor: gl.getUniformLocation(prog, 'u_addColor'),
      uMainST: gl.getUniformLocation(prog, 'u_mainST'),
      uSubST: gl.getUniformLocation(prog, 'u_subST'),
      uBlendMode: gl.getUniformLocation(prog, 'u_blendMode'),
      uCutoff: gl.getUniformLocation(prog, 'u_cutoff'),
      uHeightPlane: gl.getUniformLocation(prog, 'u_heightPlane'),
      uEdgeCutoff: gl.getUniformLocation(prog, 'u_edgeCutoff'),
      uAlphaPass: gl.getUniformLocation(prog, 'u_alphaPass'),
      uStencil: gl.getUniformLocation(prog, 'u_stencil'),
    };

    this.resolveProg = link(VS_QUAD, FS_RESOLVE);
    this.fadeProg = link(VS_QUAD, FS_FADE);
    this.fadeLoc = gl.getUniformLocation(this.fadeProg, 'u_fade');

    this.quadVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.quadVao);
    const qb = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, qb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.dynVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.dynVao);
    this.posBuf = gl.createBuffer()!;
    this.uvBuf = gl.createBuffer()!;
    this.colBuf = gl.createBuffer()!;
    this.idxBuf = gl.createBuffer()!;

    gl.bindVertexArray(null);

    const floatExt = gl.getExtension('EXT_color_buffer_float');
    this.isFloatFbo = Boolean(floatExt);

    this.fbo = gl.createFramebuffer()!;
    this.colorTex = gl.createTexture()!;
    this.depthRb = gl.createRenderbuffer()!;
    this.resize(width, height);
  }

  resize(width: number, height: number): void {
    const gl = this.gl;
    this.width = width;
    this.height = height;
    if (gl.canvas.width !== width) gl.canvas.width = width;
    if (gl.canvas.height !== height) gl.canvas.height = height;

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    if (this.isFloatFbo) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.FLOAT, null);
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.colorTex, 0);

    gl.bindRenderbuffer(gl.RENDERBUFFER, this.depthRb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, this.depthRb);
    if (this.isFloatFbo && gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      this.isFloatFbo = false;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private getTexture(dt: DecodedTexture): WebGLTexture {
    const existing = this.texCache.get(dt);
    if (existing) return existing;
    const gl = this.gl;
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, dt.width, dt.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, dt.rgba);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.texCache.set(dt, t);
    return t;
  }

  private setupBlendState(blendKind: BlendKind): number {
    const gl = this.gl;
    if (blendKind === 'opaque' || blendKind === 'cutout') {
      gl.disable(gl.BLEND);
      return blendKind === 'cutout' ? 1 : 0;
    }
    gl.enable(gl.BLEND);
    if (blendKind === 'alpha') {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      return 2;
    }
    if (blendKind === 'add' || blendKind === 'screen') {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, blendKind === 'screen' ? gl.ONE_MINUS_SRC_COLOR : gl.ONE,
        gl.ONE_MINUS_DST_ALPHA, gl.ONE);
      return 3;
    }
    if (blendKind === 'muladd') {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      return 4;
    }
    if (blendKind === 'mul') {
      gl.blendEquation(gl.FUNC_ADD);
      gl.blendFuncSeparate(gl.DST_COLOR, gl.ZERO, gl.ZERO, gl.ONE);
      return 6;
    }
    // sub: dst * (1 - src.rgb)
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE);
    return 5;
  }

  beginPass(clearColor: RGBA | null): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.depthMask(true);
    if (clearColor) {
      gl.clearColor(
        clearColor[0] * clearColor[3],
        clearColor[1] * clearColor[3],
        clearColor[2] * clearColor[3],
        clearColor[3],
      );
      gl.clearDepth(1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    } else {
      gl.clearDepth(1.0);
      gl.clear(gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    }
  }

  drawBatches(batches: SceneDrawBatch[], viewProj: Float64Array): void {
    const gl = this.gl;
    const { opaque, transparent } = sortBatches(batches);
    const ordered = [...opaque, ...transparent];
    if (ordered.length === 0) return;

    gl.useProgram(this.progInfo.prog);
    gl.bindVertexArray(this.dynVao);
    const columnMajor = new Float32Array(16);
    gl.frontFace(gl.CW);
    gl.depthFunc(gl.LEQUAL);

    for (const b of ordered) {
      if (b.indices.length === 0 || b.positions.length === 0) continue;
      const vertCount = (b.positions.length / 3) | 0;

      if (b.zTest === 'always') {
        gl.disable(gl.DEPTH_TEST);
      } else {
        gl.enable(gl.DEPTH_TEST);
      }
      gl.depthMask(b.zWrite);
      if (b.stencil) {
        const { compare, ref, pass } = b.stencil;
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc([gl.ALWAYS, gl.NEVER, gl.LESS, gl.EQUAL, gl.LEQUAL,
          gl.GREATER, gl.NOTEQUAL, gl.GEQUAL, gl.ALWAYS][compare] ?? gl.ALWAYS, ref, 255);
        gl.stencilOp(gl.KEEP, gl.KEEP, [gl.KEEP, gl.ZERO, gl.REPLACE, gl.INCR,
          gl.DECR, gl.INVERT, gl.INCR_WRAP, gl.DECR_WRAP][pass] ?? gl.KEEP);
      } else {
        gl.disable(gl.STENCIL_TEST);
      }

      if (b.cullMode === 0) {
        gl.disable(gl.CULL_FACE);
      } else {
        gl.enable(gl.CULL_FACE);
        gl.cullFace(b.cullMode === 1 ? gl.FRONT : gl.BACK);
      }

      const bmCode = this.setupBlendState(b.blendKind);
      const mvp = composeTransform(viewProj, b.modelMatrix);
      // CPU transforms are row-major. Upload column-major data without relying on GL transpose.
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) columnMajor[c * 4 + r] = mvp[r * 4 + c];
      }
      gl.uniformMatrix4fv(this.progInfo.uMvp, false, columnMajor);
      gl.uniform3f(this.progInfo.uAddColor, b.addColor?.[0] ?? 0, b.addColor?.[1] ?? 0, b.addColor?.[2] ?? 0);
      gl.uniform4f(this.progInfo.uTint, b.tint[0], b.tint[1], b.tint[2], b.tint[3]);
      gl.uniform4f(this.progInfo.uMainST, b.uvScale[0], b.uvScale[1], b.uvOffset[0], b.uvOffset[1]);
      gl.uniform4f(
        this.progInfo.uSubST,
        b.subUvScale?.[0] ?? 1,
        b.subUvScale?.[1] ?? 1,
        b.subUvOffset?.[0] ?? 0,
        b.subUvOffset?.[1] ?? 0,
      );
      gl.uniform1i(this.progInfo.uBlendMode, bmCode);
      gl.uniform1f(this.progInfo.uCutoff, b.splitAlpha ?? b.alphaCutoff);
      const m = b.modelMatrix;
      if (b.minWorldY === undefined) gl.uniform4f(this.progInfo.uHeightPlane, 0, 0, 0, 1);
      else gl.uniform4f(this.progInfo.uHeightPlane, m?.[4] ?? 0, m?.[5] ?? 1, m?.[6] ?? 0, (m?.[7] ?? 0) - b.minWorldY);
      gl.uniform1f(this.progInfo.uEdgeCutoff, b.edgeCutoff ?? 0);
      gl.uniform1i(this.progInfo.uAlphaPass, b.alphaPass === 'solid' ? 1 : b.alphaPass === 'edge' ? 2 : 0);
      gl.uniform1i(this.progInfo.uStencil, b.stencil ? 1 : 0);
      gl.uniform1i(this.progInfo.uHasDistort, b.offsetAlphaMask ? 3 : b.greenDistortion ? 2 : b.hasDistort ? 1 : 0);
      gl.uniform1f(this.progInfo.uDistortAmount, b.distortAmount);

      if (b.texture) {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, this.getTexture(b.texture));
        gl.uniform1i(this.progInfo.uTex, 0);
        gl.uniform1i(this.progInfo.uHasTex, 1);
      } else {
        gl.uniform1i(this.progInfo.uHasTex, 0);
      }

      gl.uniform1i(this.progInfo.uHasMask, b.alphaMask ? 1 : 0);
      if (b.alphaMask) {
        const { texture, scale, offset } = b.alphaMask;
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, this.getTexture(texture));
        gl.uniform1i(this.progInfo.uMaskTex, 2);
        gl.uniform4f(this.progInfo.uMaskST, ...scale, ...offset);
      }
      if (b.subTexture) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.getTexture(b.subTexture));
        gl.uniform1i(this.progInfo.uSubTex, 1);
        gl.uniform1i(this.progInfo.uHasSubTex, 1);
      } else {
        gl.uniform1i(this.progInfo.uHasSubTex, 0);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, b.positions, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, b.uvs, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, this.colBuf);
      if (b.vertexColors && b.vertexColors.length >= vertCount * 4) {
        gl.bufferData(gl.ARRAY_BUFFER, b.vertexColors, gl.DYNAMIC_DRAW);
      } else {
        if (this.whiteColBuf.length < vertCount * 4) {
          this.whiteColBuf = new Float32Array(vertCount * 4);
          this.whiteColBuf.fill(1);
        }
        gl.bufferData(gl.ARRAY_BUFFER, this.whiteColBuf.subarray(0, vertCount * 4), gl.DYNAMIC_DRAW);
      }
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, b.indices, gl.DYNAMIC_DRAW);
      gl.drawElements(gl.TRIANGLES, b.indices.length, gl.UNSIGNED_INT, 0);
    }

    gl.bindVertexArray(null);
    gl.disable(gl.STENCIL_TEST);
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  applyFade(fade: RGBA): void {
    if (fade[3] <= 0.002) return;
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    gl.useProgram(this.fadeProg);
    gl.uniform4f(this.fadeLoc, fade[0], fade[1], fade[2], fade[3]);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.disable(gl.BLEND);
    gl.depthMask(true);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  private resolve(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.BLEND);
    gl.disable(gl.DITHER);
    gl.useProgram(this.resolveProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.bindVertexArray(this.quadVao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.enable(gl.DITHER);
  }

  // Export queues at most two frames. Issue the transfer now and collect
  // it after the next draw, keeping the GPU busy while JS builds that scene.
  queueReadback(): () => Uint8ClampedArray<ArrayBuffer> {
    const gl = this.gl;
    const size = this.width * this.height * 4;
    let buffer = this.availableBuffers.pop();
    if (!buffer) {
      const created = gl.createBuffer();
      if (!created) throw new Error('Unable to allocate sequence readback buffer');
      this.readbackBuffers.push(created);
      buffer = created;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, size, gl.STREAM_READ);
    }
    this.resolve();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.flush();
    return () => {
      if (gl.isContextLost()) throw new Error('WebGL context lost during sequence export');
      const out = new Uint8ClampedArray(size);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.availableBuffers.push(buffer);
      return out;
    };
  }

  readRgba8(): Uint8ClampedArray<ArrayBuffer> {
    this.resolve();
    const gl = this.gl;
    const out = new Uint8Array(this.width * this.height * 4);
    gl.readPixels(0, 0, this.width, this.height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return new Uint8ClampedArray(out.buffer);
  }

  dispose(): void {
    const gl = this.gl;
    for (const buffer of this.readbackBuffers) gl.deleteBuffer(buffer);
    gl.deleteFramebuffer(this.fbo);
    gl.deleteTexture(this.colorTex);
    gl.deleteRenderbuffer(this.depthRb);
    gl.deleteProgram(this.progInfo.prog);
    gl.deleteProgram(this.fadeProg);
    gl.deleteProgram(this.resolveProg);
    gl.deleteVertexArray(this.quadVao);
    gl.deleteVertexArray(this.dynVao);
    gl.deleteBuffer(this.posBuf);
    gl.deleteBuffer(this.uvBuf);
    gl.deleteBuffer(this.colBuf);
    gl.deleteBuffer(this.idxBuf);
    // Each player/export owns its canvas. Release texture storage immediately
    // when the user replaces it, including textures held in the weak cache.
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

function sampleTextureBilinear(tex: DecodedTexture, u: number, v: number): RGBA {
  const fu = u - Math.floor(u);
  const fv = 1 - (v - Math.floor(v)); // DecodedTexture row 0 is top (v=1)
  const fx = fu * tex.width - 0.5;
  const fy = fv * tex.height - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const w = tex.width;
  const h = tex.height;
  const ix0 = ((x0 % w) + w) % w;
  const iy0 = ((y0 % h) + h) % h;
  const ix1 = (ix0 + 1) % w;
  const iy1 = (iy0 + 1) % h;
  const d = tex.rgba;

  const p00 = (iy0 * w + ix0) * 4;
  const p10 = (iy0 * w + ix1) * 4;
  const p01 = (iy1 * w + ix0) * 4;
  const p11 = (iy1 * w + ix1) * 4;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  return [
    (d[p00] * w00 + d[p10] * w10 + d[p01] * w01 + d[p11] * w11) / 255,
    (d[p00 + 1] * w00 + d[p10 + 1] * w10 + d[p01 + 1] * w01 + d[p11 + 1] * w11) / 255,
    (d[p00 + 2] * w00 + d[p10 + 2] * w10 + d[p01 + 2] * w01 + d[p11 + 2] * w11) / 255,
    (d[p00 + 3] * w00 + d[p10 + 3] * w10 + d[p01 + 3] * w01 + d[p11 + 3] * w11) / 255,
  ];
}

interface ClipVert {
  height: number;
  x: number;
  y: number;
  z: number;
  w: number;
  u: number;
  v: number;
  r: number;
  g: number;
  b: number;
  a: number;
}

function clipPolyNearPlane(poly: ClipVert[]): ClipVert[] {
  const out: ClipVert[] = [];
  const len = poly.length;
  for (let i = 0; i < len; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % len];
    const da = a.z + a.w;
    const db = b.z + b.w;
    if (da >= 0) {
      out.push(a);
      if (db < 0) {
        const t = da / (da - db);
        out.push({
          x: a.x + (b.x - a.x) * t,
          y: a.y + (b.y - a.y) * t,
          z: a.z + (b.z - a.z) * t,
          w: a.w + (b.w - a.w) * t,
          u: a.u + (b.u - a.u) * t,
          v: a.v + (b.v - a.v) * t,
          r: a.r + (b.r - a.r) * t,
          g: a.g + (b.g - a.g) * t,
          b: a.b + (b.b - a.b) * t,
          a: a.a + (b.a - a.a) * t,
          height: a.height + (b.height - a.height) * t,
        });
      }
    } else if (db >= 0) {
      const t = da / (da - db);
      out.push({
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        z: a.z + (b.z - a.z) * t,
        w: a.w + (b.w - a.w) * t,
        u: a.u + (b.u - a.u) * t,
        v: a.v + (b.v - a.v) * t,
        r: a.r + (b.r - a.r) * t,
        g: a.g + (b.g - a.g) * t,
        b: a.b + (b.b - a.b) * t,
        a: a.a + (b.a - a.a) * t,
        height: a.height + (b.height - a.height) * t,
      });
    }
  }
  return out;
}

class SoftwareSceneBackend {
  private width: number;
  private height: number;
  private colorBuf: Float32Array; // premult RGBA
  private stencilBuf: Uint8Array;
  private depthBuf: Float32Array;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.colorBuf = new Float32Array(width * height * 4);
    this.stencilBuf = new Uint8Array(width * height);
    this.depthBuf = new Float32Array(width * height);
    this.depthBuf.fill(1.0);
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.colorBuf = new Float32Array(width * height * 4);
    this.stencilBuf = new Uint8Array(width * height);
    this.depthBuf = new Float32Array(width * height);
    this.depthBuf.fill(1.0);
  }

  beginPass(clearColor: RGBA | null): void {
    this.depthBuf.fill(1.0);
    this.stencilBuf.fill(0);
    if (clearColor) {
      const [r, g, b, a] = clearColor;
      const pr = r * a, pg = g * a, pb = b * a;
      for (let i = 0; i < this.colorBuf.length; i += 4) {
        this.colorBuf[i] = pr;
        this.colorBuf[i + 1] = pg;
        this.colorBuf[i + 2] = pb;
        this.colorBuf[i + 3] = a;
      }
    }
  }

  drawBatches(batches: SceneDrawBatch[], viewProj: Float64Array): void {
    const w = this.width;
    const h = this.height;
    const { opaque, transparent } = sortBatches(batches);
    const ordered = [...opaque, ...transparent];

    for (const batch of ordered) {
      if (batch.indices.length === 0 || batch.positions.length === 0) continue;
      const mvp = composeTransform(viewProj, batch.modelMatrix);
      const vc = (batch.positions.length / 3) | 0;
      const clipVerts: ClipVert[] = new Array(vc);

      const m0 = mvp[0], m1 = mvp[1], m2 = mvp[2], m3 = mvp[3];
      const m4 = mvp[4], m5 = mvp[5], m6 = mvp[6], m7 = mvp[7];
      const m8 = mvp[8], m9 = mvp[9], m10 = mvp[10], m11 = mvp[11];
      const m12 = mvp[12], m13 = mvp[13], m14 = mvp[14], m15 = mvp[15];

      const [tr, tg, tb, ta] = batch.tint;
      for (let i = 0; i < vc; i++) {
        const px = batch.positions[i * 3];
        const py = batch.positions[i * 3 + 1];
        const pz = batch.positions[i * 3 + 2];
        const u = batch.uvs[i * 2] ?? 0;
        const v = batch.uvs[i * 2 + 1] ?? 0;
        const cr = (batch.vertexColors ? batch.vertexColors[i * 4] : 1) * tr;
        const cg = (batch.vertexColors ? batch.vertexColors[i * 4 + 1] : 1) * tg;
        const cb = (batch.vertexColors ? batch.vertexColors[i * 4 + 2] : 1) * tb;
        const ca = (batch.vertexColors ? batch.vertexColors[i * 4 + 3] : 1) * ta;
        clipVerts[i] = {
          x: m0 * px + m1 * py + m2 * pz + m3,
          y: m4 * px + m5 * py + m6 * pz + m7,
          z: m8 * px + m9 * py + m10 * pz + m11,
          w: m12 * px + m13 * py + m14 * pz + m15,
          u,
          v,
          r: cr,
          g: cg,
          b: cb,
          a: ca,
          height: batch.modelMatrix ? batch.modelMatrix[4] * px + batch.modelMatrix[5] * py +
            batch.modelMatrix[6] * pz + batch.modelMatrix[7] : py,
        };
      }

      const idx = batch.indices;
      for (let t = 0; t + 2 < idx.length; t += 3) {
        const va = clipVerts[idx[t]];
        const vb = clipVerts[idx[t + 1]];
        const vc2 = clipVerts[idx[t + 2]];
        if (!va || !vb || !vc2) continue;
        // Match WebGL clip space, including timeline changes to the near plane.
        if (va.z < -va.w && vb.z < -vb.w && vc2.z < -vc2.w) continue;

        const clipped =
          va.z >= -va.w && vb.z >= -vb.w && vc2.z >= -vc2.w
            ? [va, vb, vc2]
            : clipPolyNearPlane([va, vb, vc2]);
        if (clipped.length < 3) continue;

        for (let k = 1; k + 1 < clipped.length; k++) {
          this.rasterizeClippedTri(batch, clipped[0], clipped[k], clipped[k + 1], w, h);
        }
      }
    }
  }

  private rasterizeClippedTri(
    b: SceneDrawBatch,
    c0: ClipVert,
    c1: ClipVert,
    c2: ClipVert,
    w: number,
    h: number,
  ): void {
    const iw0 = 1 / c0.w, iw1 = 1 / c1.w, iw2 = 1 / c2.w;
    const sx0 = (c0.x * iw0 * 0.5 + 0.5) * w;
    const sy0 = (0.5 - c0.y * iw0 * 0.5) * h;
    const ndcz0 = (c0.z * iw0) * 0.5 + 0.5;

    const sx1 = (c1.x * iw1 * 0.5 + 0.5) * w;
    const sy1 = (0.5 - c1.y * iw1 * 0.5) * h;
    const ndcz1 = (c1.z * iw1) * 0.5 + 0.5;

    const sx2 = (c2.x * iw2 * 0.5 + 0.5) * w;
    const sy2 = (0.5 - c2.y * iw2 * 0.5) * h;
    const ndcz2 = (c2.z * iw2) * 0.5 + 0.5;

    // Screen area: in Y-down screen coords, Unity CW in Y-up NDC maps to CCW (positive area)!
    const area = (sx1 - sx0) * (sy2 - sy0) - (sx2 - sx0) * (sy1 - sy0);
    if (Math.abs(area) < 1e-4) return;
    if (b.cullMode === 2 && area < 0) return;
    if (b.cullMode === 1 && area > 0) return;

    const minX = Math.max(0, Math.floor(Math.min(sx0, sx1, sx2)));
    const maxX = Math.min(w - 1, Math.ceil(Math.max(sx0, sx1, sx2)));
    const minY = Math.max(0, Math.floor(Math.min(sy0, sy1, sy2)));
    const maxY = Math.min(h - 1, Math.ceil(Math.max(sy0, sy1, sy2)));
    if (minX > maxX || minY > maxY) return;

    const invArea = 1 / area;
    const sign = area > 0 ? 1 : -1;

    const u0w = c0.u * iw0, v0w = c0.v * iw0;
    const u1w = c1.u * iw1, v1w = c1.v * iw1;
    const u2w = c2.u * iw2, v2w = c2.v * iw2;

    const r0w = c0.r * iw0, g0w = c0.g * iw0, b0w = c0.b * iw0, a0w = c0.a * iw0;
    const r1w = c1.r * iw1, g1w = c1.g * iw1, b1w = c1.b * iw1, a1w = c1.a * iw1;
    const r2w = c2.r * iw2, g2w = c2.g * iw2, b2w = c2.b * iw2, a2w = c2.a * iw2;

    const zTestAlways = b.zTest === 'always';
    const [usx, usy] = b.uvScale;
    const [uox, uoy] = b.uvOffset;
    const distortOn = b.hasDistort && b.subTexture != null;
    const ssx = b.subUvScale?.[0] ?? 1;
    const ssy = b.subUvScale?.[1] ?? 1;
    const sox = b.subUvOffset?.[0] ?? 0;
    const soy = b.subUvOffset?.[1] ?? 0;

    for (let py = minY; py <= maxY; py++) {
      const y = py + 0.5;
      for (let px = minX; px <= maxX; px++) {
        const x = px + 0.5;
        const e0 = ((sx1 - sx0) * (y - sy0) - (x - sx0) * (sy1 - sy0)) * sign;
        if (e0 < -1e-4) continue;
        const e1 = ((sx2 - sx1) * (y - sy1) - (x - sx1) * (sy2 - sy1)) * sign;
        if (e1 < -1e-4) continue;
        const e2 = ((sx0 - sx2) * (y - sy2) - (x - sx2) * (sy0 - sy2)) * sign;
        if (e2 < -1e-4) continue;

        const w2 = e0 * Math.abs(invArea);
        const w0 = e1 * Math.abs(invArea);
        const w1 = e2 * Math.abs(invArea);

        const ndcZ = w0 * ndcz0 + w1 * ndcz1 + w2 * ndcz2;
        if (ndcZ < 0 || ndcZ > 1) continue;

        const pIdx = py * w + px;
        if (!zTestAlways && ndcZ > this.depthBuf[pIdx]) continue;

        const invW = w0 * iw0 + w1 * iw1 + w2 * iw2;
        if (invW <= 1e-8) continue;
        const recW = 1 / invW;

        if (b.minWorldY !== undefined &&
            (w0 * c0.height * iw0 + w1 * c1.height * iw1 + w2 * c2.height * iw2) * recW <= b.minWorldY) continue;
        const rawU = (w0 * u0w + w1 * u1w + w2 * u2w) * recW;
        const rawV = (w0 * v0w + w1 * v1w + w2 * v2w) * recW;
        let u = rawU * usx + uox;
        let v = rawV * usy + uoy;

        if (distortOn && b.subTexture) {
          const dtex = sampleTextureBilinear(b.subTexture, rawU * ssx + sox, rawV * ssy + soy);
          if (b.greenDistortion) {
            const delta = (dtex[1] - 0.5) * b.distortAmount;
            u += delta * usx;
            v += delta * usy;
          } else {
            u += (dtex[0] - 0.5) * 0.08 * b.distortAmount;
            v += (dtex[1] - 0.5) * 0.08 * b.distortAmount;
          }
        }

        const tex = b.texture ? sampleTextureBilinear(b.texture, u, v) : [1, 1, 1, 1];
        const vr = (w0 * r0w + w1 * r1w + w2 * r2w) * recW;
        const vg = (w0 * g0w + w1 * g1w + w2 * g2w) * recW;
        const vb = (w0 * b0w + w1 * b1w + w2 * b2w) * recW;
        const va = (w0 * a0w + w1 * a1w + w2 * a2w) * recW;

        const rgb0 = tex[0] * vr + (b.addColor?.[0] ?? 0);
        const rgb1 = tex[1] * vg + (b.addColor?.[1] ?? 0);
        const rgb2 = tex[2] * vb + (b.addColor?.[2] ?? 0);
        let alpha = clamp01(tex[3] * va);
        if (b.alphaMask) {
          const { texture, scale, offset } = b.alphaMask;
          alpha *= sampleTextureBilinear(texture, rawU * scale[0] + offset[0], rawV * scale[1] + offset[1])[0];
        }
        if (b.offsetAlphaMask && b.subTexture) alpha *= sampleTextureBilinear(b.subTexture, rawU, rawV)[3];
        if (b.alphaPass === 'edge' && alpha < (b.edgeCutoff ?? 0)) continue;

        if (b.blendKind === 'cutout' && alpha < b.alphaCutoff) continue;

        const ci = pIdx * 4;
        if (b.alphaPass && (alpha >= b.splitAlpha!) !== (b.alphaPass === 'solid')) continue;
        if (b.stencil) {
          const { compare, pass, ref } = b.stencil;
          const v = this.stencilBuf[pIdx];
          if (!stencilTest(compare, ref, v)) continue;
          this.stencilBuf[pIdx] = stencilValue(pass, ref, v);
        }
        if (b.zWrite && (b.blendKind === 'opaque' || b.blendKind === 'cutout' || alpha > 0.002)) {
          this.depthBuf[pIdx] = ndcZ;
        }

        if (b.blendKind === 'opaque' || b.blendKind === 'cutout') {
          this.colorBuf[ci] = rgb0;
          this.colorBuf[ci + 1] = rgb1;
          this.colorBuf[ci + 2] = rgb2;
          this.colorBuf[ci + 3] = 1.0;
        } else if (b.blendKind === 'alpha') {
          if (alpha <= 0.002) continue;
          const invA = 1 - alpha;
          this.colorBuf[ci] = rgb0 * alpha + this.colorBuf[ci] * invA;
          this.colorBuf[ci + 1] = rgb1 * alpha + this.colorBuf[ci + 1] * invA;
          this.colorBuf[ci + 2] = rgb2 * alpha + this.colorBuf[ci + 2] * invA;
          this.colorBuf[ci + 3] = clamp01(alpha + this.colorBuf[ci + 3] * invA);
        } else if (b.blendKind === 'add' || b.blendKind === 'screen') {
          const pr = rgb0 * alpha;
          const pg = rgb1 * alpha;
          const pb = rgb2 * alpha;
          const glowA = clamp01(Math.max(pr, pg, pb));
          if (glowA <= 0.001) continue;
          const screen = b.blendKind === 'screen';
          this.colorBuf[ci] += pr * (screen ? 1 - this.colorBuf[ci] : 1);
          this.colorBuf[ci + 1] += pg * (screen ? 1 - this.colorBuf[ci + 1] : 1);
          this.colorBuf[ci + 2] += pb * (screen ? 1 - this.colorBuf[ci + 2] : 1);
          this.colorBuf[ci + 3] = clamp01(this.colorBuf[ci + 3] + glowA * (1 - this.colorBuf[ci + 3]));
        } else if (b.blendKind === 'muladd') {
          const premR = rgb0 * alpha;
          const premG = rgb1 * alpha;
          const premB = rgb2 * alpha;
          const glowA = clamp01(Math.max(alpha, premR, premG, premB));
          if (glowA <= 0.002) continue;
          const invA = 1 - alpha;
          this.colorBuf[ci] = premR + this.colorBuf[ci] * invA;
          this.colorBuf[ci + 1] = premG + this.colorBuf[ci + 1] * invA;
          this.colorBuf[ci + 2] = premB + this.colorBuf[ci + 2] * invA;
          this.colorBuf[ci + 3] = clamp01(this.colorBuf[ci + 3] * invA + glowA);
        } else if (b.blendKind === 'mul') {
          const invA = 1 - alpha;
          this.colorBuf[ci] *= invA + clamp01(rgb0) * alpha;
          this.colorBuf[ci + 1] *= invA + clamp01(rgb1) * alpha;
          this.colorBuf[ci + 2] *= invA + clamp01(rgb2) * alpha;
        } else {
          // sub
          this.colorBuf[ci] *= 1 - clamp01(rgb0 * alpha);
          this.colorBuf[ci + 1] *= 1 - clamp01(rgb1 * alpha);
          this.colorBuf[ci + 2] *= 1 - clamp01(rgb2 * alpha);
        }
      }
    }
  }

  applyFade(fade: RGBA): void {
    const a = clamp01(fade[3]);
    if (a <= 0.002) return;
    const fr = fade[0] * a, fg = fade[1] * a, fb = fade[2] * a;
    const invA = 1 - a;
    for (let i = 0; i < this.colorBuf.length; i += 4) {
      this.colorBuf[i] = fr + this.colorBuf[i] * invA;
      this.colorBuf[i + 1] = fg + this.colorBuf[i + 1] * invA;
      this.colorBuf[i + 2] = fb + this.colorBuf[i + 2] * invA;
      this.colorBuf[i + 3] = clamp01(a + this.colorBuf[i + 3] * invA);
    }
  }

  readRgba8(): Uint8ClampedArray<ArrayBuffer> {
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    for (let i = 0; i < out.length; i += 4) {
      const a = clamp01(this.colorBuf[i + 3]);
      if (a > 1e-4) {
        out[i] = Math.min(255, Math.round(clamp01(this.colorBuf[i] / a) * 255));
        out[i + 1] = Math.min(255, Math.round(clamp01(this.colorBuf[i + 1] / a) * 255));
        out[i + 2] = Math.min(255, Math.round(clamp01(this.colorBuf[i + 2] / a) * 255));
        out[i + 3] = Math.min(255, Math.round(a * 255));
      }
    }
    return out;
  }
}

export class SceneRasterizer {
  private glBackend: GlSceneBackend | null = null;
  private swBackend: SoftwareSceneBackend | null = null;
  readonly isHardware: boolean;

  constructor(width: number, height: number, forceSoftware = false) {
    if (!forceSoftware && typeof document !== 'undefined') {
      try {
        const canvas =
          typeof OffscreenCanvas !== 'undefined'
            ? new OffscreenCanvas(width, height)
            : document.createElement('canvas');
        if ('width' in canvas) {
          canvas.width = width;
          canvas.height = height;
        }
        const gl = canvas.getContext('webgl2', {
          alpha: true,
          premultipliedAlpha: false,
          preserveDrawingBuffer: false,
          antialias: false,
        }) as WebGL2RenderingContext | null;
        if (gl) {
          this.glBackend = new GlSceneBackend(gl, width, height);
          this.isHardware = true;
          return;
        }
      } catch {
        // Fall through cleanly to software rasterizer
      }
    }
    this.swBackend = new SoftwareSceneBackend(width, height);
    this.isHardware = false;
  }

  resize(width: number, height: number): void {
    this.glBackend?.resize(width, height);
    this.swBackend?.resize(width, height);
  }

  renderPass(batches: SceneDrawBatch[], viewProj: Float64Array, clearColor: RGBA | null): void {
    if (this.glBackend) {
      this.glBackend.beginPass(clearColor);
      this.glBackend.drawBatches(batches, viewProj);
    } else if (this.swBackend) {
      this.swBackend.beginPass(clearColor);
      this.swBackend.drawBatches(batches, viewProj);
    }
  }

  applyFade(fade: RGBA): void {
    this.glBackend?.applyFade(fade);
    this.swBackend?.applyFade(fade);
  }

  queueReadback(): () => Uint8ClampedArray<ArrayBuffer> {
    if (this.glBackend) return this.glBackend.queueReadback();
    const pixels = this.readPixelsRgba8();
    return () => pixels;
  }

  readPixelsRgba8(): Uint8ClampedArray<ArrayBuffer> {
    if (this.glBackend) return this.glBackend.readRgba8();
    if (this.swBackend) return this.swBackend.readRgba8();
    return new Uint8ClampedArray(0);
  }

  dispose(): void {
    this.glBackend?.dispose();
    this.glBackend = null;
    this.swBackend = null;
  }
}
