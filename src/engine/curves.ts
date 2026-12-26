import { prepareClipSampler, bindingSlotCount, type PreparedClipSampler } from './animation';
import { crc32 } from './unityBundle';
import { interpScalarChannel } from './math';
import type {
  MinMaxCurve,
  MinMaxGradient,
  ParsedPropertyInfo,
  RGBA,
  UnityAnimCurve,
  UnityGradient,
  Vec2,
  Vec3,
  Vec4,
} from './npTypes';

const ATTR_IS_ACTIVE = crc32('m_IsActive'); // 2086281974
const ATTR_ENABLED = crc32('m_Enabled'); // 3305885265
const ATTR_SORTING_ORDER = crc32('m_SortingOrder'); // 3762991556
const ATTR_UV_OFFSET_X = crc32('m_Offset.x'); // 413499720
const ATTR_UV_OFFSET_Y = crc32('m_Offset.y'); // 1872933342
const ATTR_FLOAT_A = crc32('FloatValueA');
const ATTR_FLOAT_B = crc32('FloatValueB');
const ATTR_FLOAT_C = crc32('FloatValueC');
const ATTR_FLOAT_D = crc32('FloatValueD');
const ATTR_SHAPE_RADIUS = crc32('ShapeModule.radius.value'); // 4194836641
const ATTR_SHAPE_SCALE_X = crc32('ShapeModule.m_Scale.x'); // 3908712564

const ATTR_TINT_R = crc32('material._TintColor.r');
const ATTR_TINT_G = crc32('material._TintColor.g');
const ATTR_TINT_B = crc32('material._TintColor.b');
const ATTR_TINT_A = crc32('material._TintColor.a');
const ATTR_COLOR_R = crc32('material._Color.r');
const ATTR_COLOR_G = crc32('material._Color.g');
const ATTR_COLOR_B = crc32('material._Color.b');
const ATTR_COLOR_A = crc32('material._Color.a');
const ATTR_MAIN_ST_X = crc32('material._MainTex_ST.x');
const ATTR_MAIN_ST_Y = crc32('material._MainTex_ST.y');
const ATTR_MAIN_ST_Z = crc32('material._MainTex_ST.z');
const ATTR_MAIN_ST_W = crc32('material._MainTex_ST.w');
const ATTR_SUB_ST_Z = crc32('material._SubTex_ST.z');
const ATTR_SUB_ST_W = crc32('material._SubTex_ST.w');
const ATTR_MAT_FADE = crc32('material._fade');
const ATTR_MAT_TWO0 = crc32('material._twoValue0');
const ATTR_MAT_TWO1 = crc32('material._twoValue1');
const ATTR_MAT_ONE = crc32('material._oneValue');
const ATTR_MAT_THREE0 = crc32('material._threeValue0');

// Unity custom binding 22 encodes material vectors as a 28-bit property
// hash and a component index in bits 28–29. Normalize to the same keys
// used by clips with explicit material property paths.
const packedMaterial = new Map<number, number[]>();
for (const [name, channels] of [
  ['_MainTex_ST', 'xyzw'], ['_SubTex_ST', 'xyzw'],
  ['_Color', 'rgba'], ['_TintColor', 'rgba'],
]) {
  packedMaterial.set(crc32(name) & 0x0fffffff,
    [...channels].map(channel => crc32('material.' + name + '.' + channel)));
}

for (const name of ['_oneValue', '_twoValue0', '_twoValue1', '_threeValue0', '_fade']) {
  packedMaterial.set(crc32(name) & 0x0fffffff, [crc32('material.' + name)]);
}

function wrapCurveTime(t: number, tStart: number, tEnd: number, preInf: number, postInf: number): number {
  const span = tEnd - tStart;
  if (span <= 1e-7) return tStart;
  if (t < tStart) {
    if (preInf === 1) {
      const u = (t - tStart) % span;
      return tStart + (u < 0 ? u + span : u);
    }
    if (preInf === 0) {
      const period = span * 2;
      let u = (t - tStart) % period;
      if (u < 0) u += period;
      return u <= span ? tStart + u : tEnd - (u - span);
    }
    return tStart;
  }
  if (t > tEnd) {
    if (postInf === 1) {
      const u = (t - tStart) % span;
      return tStart + (u < 0 ? u + span : u);
    }
    if (postInf === 0) {
      const period = span * 2;
      let u = (t - tStart) % period;
      if (u < 0) u += period;
      return u <= span ? tStart + u : tEnd - (u - span);
    }
    return tEnd;
  }
  return t;
}

export function evalUnityCurve(curve: UnityAnimCurve | null, rawT: number, fallback = 0): number {
  if (!curve || curve.keys.length === 0) return fallback;
  const keys = curve.keys;
  if (keys.length === 1) return keys[0].value;

  const tStart = keys[0].time;
  const tEnd = keys[keys.length - 1].time;
  const t = wrapCurveTime(rawT, tStart, tEnd, curve.preInfinity, curve.postInfinity);

  if (t <= tStart) return keys[0].value;
  if (t >= tEnd) return keys[keys.length - 1].value;

  let lo = 0;
  let hi = keys.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].time <= t) lo = mid;
    else hi = mid;
  }

  const k0 = keys[lo];
  const k1 = keys[hi];
  const dt = k1.time - k0.time;
  if (dt <= 1e-7) return k1.value;
  if (!Number.isFinite(k0.outTangent) || !Number.isFinite(k1.inTangent)) {
    return k0.value;
  }

  const s = (t - k0.time) / dt;
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  return h00 * k0.value + h10 * dt * k0.outTangent + h01 * k1.value + h11 * dt * k1.inTangent;
}

export function evalMinMaxCurve(mmc: MinMaxCurve, normT: number, rand01 = 0.5): number {
  switch (mmc.mode) {
    case 0:
      return mmc.scalar;
    case 1:
      return mmc.scalar * (mmc.maxCurve ? evalUnityCurve(mmc.maxCurve, normT, 1) : 1);
    case 2: {
      // Unity TwoCurves has one curveMultiplier. minScalar belongs to
      // TwoConstants and often contains a stale value on atlas animations.
      const a = mmc.scalar * (mmc.minCurve ? evalUnityCurve(mmc.minCurve, normT, 1) : 1);
      const b = mmc.scalar * (mmc.maxCurve ? evalUnityCurve(mmc.maxCurve, normT, 1) : 1);
      return a + (b - a) * rand01;
    }
    case 3:
      return mmc.minScalar + (mmc.scalar - mmc.minScalar) * rand01;
    default:
      return mmc.scalar;
  }
}

export function evalUnityGradient(grad: UnityGradient | null, t: number): RGBA {
  if (!grad) return [1, 1, 1, 1];
  const u = Math.max(0, Math.min(1, t));
  let r = 1;
  let g = 1;
  let b = 1;
  const ck = grad.colorKeys;
  if (ck.length === 1) {
    r = ck[0].r;
    g = ck[0].g;
    b = ck[0].b;
  } else if (ck.length > 1) {
    if (u <= ck[0].t) {
      r = ck[0].r;
      g = ck[0].g;
      b = ck[0].b;
    } else if (u >= ck[ck.length - 1].t) {
      const last = ck[ck.length - 1];
      r = last.r;
      g = last.g;
      b = last.b;
    } else {
      for (let i = 0; i < ck.length - 1; i++) {
        const k0 = ck[i];
        const k1 = ck[i + 1];
        if (u >= k0.t && u <= k1.t) {
          if (grad.mode === 1) {
            r = k1.r;
            g = k1.g;
            b = k1.b;
          } else {
            const span = k1.t - k0.t;
            const f = span > 1e-6 ? (u - k0.t) / span : 0;
            r = k0.r + (k1.r - k0.r) * f;
            g = k0.g + (k1.g - k0.g) * f;
            b = k0.b + (k1.b - k0.b) * f;
          }
          break;
        }
      }
    }
  }

  let a = 1;
  const ak = grad.alphaKeys;
  if (ak.length === 1) {
    a = ak[0].a;
  } else if (ak.length > 1) {
    if (u <= ak[0].t) {
      a = ak[0].a;
    } else if (u >= ak[ak.length - 1].t) {
      a = ak[ak.length - 1].a;
    } else {
      for (let i = 0; i < ak.length - 1; i++) {
        const k0 = ak[i];
        const k1 = ak[i + 1];
        if (u >= k0.t && u <= k1.t) {
          if (grad.mode === 1) {
            a = k1.a;
          } else {
            const span = k1.t - k0.t;
            const f = span > 1e-6 ? (u - k0.t) / span : 0;
            a = k0.a + (k1.a - k0.a) * f;
          }
          break;
        }
      }
    }
  }

  return [r, g, b, a];
}

export function evalMinMaxGradient(mmg: MinMaxGradient, normT: number, rand01 = 0.5): RGBA {
  switch (mmg.mode) {
    case 0:
      return [mmg.maxColor[0], mmg.maxColor[1], mmg.maxColor[2], mmg.maxColor[3]];
    case 1:
      return evalUnityGradient(mmg.maxGradient, normT);
    case 2:
      return [
        mmg.minColor[0] + (mmg.maxColor[0] - mmg.minColor[0]) * rand01,
        mmg.minColor[1] + (mmg.maxColor[1] - mmg.minColor[1]) * rand01,
        mmg.minColor[2] + (mmg.maxColor[2] - mmg.minColor[2]) * rand01,
        mmg.minColor[3] + (mmg.maxColor[3] - mmg.minColor[3]) * rand01,
      ];
    case 3: {
      const c0 = evalUnityGradient(mmg.minGradient, normT);
      const c1 = evalUnityGradient(mmg.maxGradient, normT);
      return [
        c0[0] + (c1[0] - c0[0]) * rand01,
        c0[1] + (c1[1] - c0[1]) * rand01,
        c0[2] + (c1[2] - c0[2]) * rand01,
        c0[3] + (c1[3] - c0[3]) * rand01,
      ];
    }
    case 4:
      return evalUnityGradient(mmg.maxGradient, rand01);
    default:
      return [1, 1, 1, 1];
  }
}

export function evalPropertyVec3(pi: ParsedPropertyInfo, t: number): Vec3 {
  return [
    evalUnityCurve(pi.curves[0] ?? null, t, pi.baseVector3[0]),
    evalUnityCurve(pi.curves[1] ?? null, t, pi.baseVector3[1]),
    evalUnityCurve(pi.curves[2] ?? null, t, pi.baseVector3[2]),
  ];
}

export function evalPropertyQuat(pi: ParsedPropertyInfo, t: number): Vec4 {
  return [
    evalUnityCurve(pi.curves[0] ?? null, t, pi.baseQuat[0]),
    evalUnityCurve(pi.curves[1] ?? null, t, pi.baseQuat[1]),
    evalUnityCurve(pi.curves[2] ?? null, t, pi.baseQuat[2]),
    evalUnityCurve(pi.curves[3] ?? null, t, pi.baseQuat[3]),
  ];
}

export function evalPropertyScalar(pi: ParsedPropertyInfo, t: number): number {
  return evalUnityCurve(pi.curves[0] ?? null, t, pi.baseFloat);
}

export function evalPropertyBool(pi: ParsedPropertyInfo, t: number): boolean {
  const c = pi.curves[0];
  if (!c || c.keys.length === 0) return pi.baseBool;
  return evalUnityCurve(c, t, pi.baseBool ? 1 : 0) >= 0.5;
}

export interface ClipScalarBinding {
  pathHash: number;
  attribute: number;
  typeID: number;
  slotIndex: number;
}

export interface ShaderParamFloats {
  a?: number;
  b?: number;
  c?: number;
  d?: number;
  two0?: number;
  two1?: number;
  three0?: number;
}

export interface ClipFloatSample {
  /** pathHash -> boolean active */
  isActive: Map<number, boolean>;
  /** pathHash -> renderer enabled */
  rendererEnabled: Map<number, boolean>;
  /** pathHash -> renderer sortingOrder */
  sortingOrder: Map<number, number>;
  /** pathHash -> [u, v] UVScroll m_Offset */
  uvScrollOffset: Map<number, [number?, number?]>;
  /** pathHash -> shader param floats */
  shaderParamFloats: Map<number, ShaderParamFloats>;
  /** pathHash -> ShapeModule radius override */
  shapeRadius: Map<number, number>;
  /** pathHash -> ShapeModule scaleX override */
  shapeScaleX: Map<number, number>;
  /** pathHash -> material tint RGBA channel overrides */
  matTintOverrides: Map<number, [number?, number?, number?, number?]>;
  /** pathHash -> material _Color RGBA channel overrides */
  matColorOverrides: Map<number, [number?, number?, number?, number?]>;
  /** pathHash -> material _MainTex_ST [sx, sy, ox, oy] overrides */
  matMainStOverrides: Map<number, [number?, number?, number?, number?]>;
  /** pathHash -> material _SubTex_ST [ox, oy] overrides */
  matSubStOffset: Map<number, [number?, number?]>;
  alphaFactor: Map<number, number>;
  /** pathHash -> material _fade override */
  matFade: Map<number, number>;
}

export interface PreparedClipFull {
  sampler: PreparedClipSampler;
  scalarBindings: ClipScalarBinding[];
  startTime: number;
  duration: number;
  loopTime: boolean;
}

const fullClipCache = new WeakMap<object, Map<object, PreparedClipFull>>();

export function prepareClipFull(clipAsset: any, pathMap?: Map<number, string>): PreparedClipFull | null {
  if (!clipAsset) return null;
  const resolvedMap = pathMap ?? new Map<number, string>();
  let perClip = fullClipCache.get(clipAsset);
  if (!perClip) {
    perClip = new Map();
    fullClipCache.set(clipAsset, perClip);
  }
  const cached = perClip.get(resolvedMap);
  if (cached) return cached;

  const sampler = prepareClipSampler(clipAsset, resolvedMap);
  if (!sampler) return null;

  const rawBindings = clipAsset.data?.clipBindingConstant?.genericBindings || [];
  const scalarBindings: ClipScalarBinding[] = [];
  let slot = 0;
  for (const b of rawBindings) {
    const sc = bindingSlotCount(b);
    const attr = Number(b.attribute ?? 0) >>> 0;
    const tid = Number(b.typeID ?? 0);
    if (sc === 1 && !(tid === 4 && (attr === 1 || attr === 2 || attr === 3 || attr === 4))) {
      scalarBindings.push({
        pathHash: Number(b.path ?? 0) >>> 0,
        attribute: b.customType === 22
          ? packedMaterial.get(attr & 0x0fffffff)?.[(attr >>> 28) & 3] ?? attr
          : attr,
        typeID: tid,
        slotIndex: slot,
      });
    }
    slot += sc;
  }

  const mc = clipAsset.data?.muscleClip;
  const startTime = Number(mc?.startTime ?? 0);
  const stopTime = Number(mc?.stopTime ?? 0);
  const loopTime = Boolean(mc?.loopTime);
  const duration = Math.max(0, stopTime - startTime);

  const out: PreparedClipFull = {
    sampler,
    scalarBindings,
    startTime,
    duration,
    loopTime,
  };
  perClip.set(resolvedMap, out);
  return out;
}

function sampleSamplerSlot(sampler: PreparedClipSampler, slot: number, evalTime: number): number | null {
  if (slot < sampler.streamSlots) {
    return interpScalarChannel(
      sampler.streamTimes[slot],
      sampler.streamValues[slot],
      sampler.streamInitial[slot],
      evalTime,
      sampler.streamCoefficients[slot],
    );
  }
  const denseIdx = slot - sampler.streamSlots;
  if (sampler.denseSamples && denseIdx < sampler.denseCount && sampler.denseFrameCount > 0 && sampler.denseSampleRate > 0) {
    const rawFrame = (evalTime - sampler.denseBeginTime) * sampler.denseSampleRate;
    const clamped = Math.max(0, Math.min(sampler.denseFrameCount - 1, rawFrame));
    const f0 = Math.floor(clamped);
    const f1 = Math.min(sampler.denseFrameCount - 1, f0 + 1);
    const a = clamped - f0;
    const v0 = sampler.denseSamples[f0 * sampler.denseCount + denseIdx] ?? 0;
    const v1 = sampler.denseSamples[f1 * sampler.denseCount + denseIdx] ?? v0;
    return v0 + (v1 - v0) * a;
  }
  const constIdx = slot - sampler.streamSlots - sampler.denseCount;
  if (constIdx >= 0 && constIdx < sampler.constantData.length) {
    return sampler.constantData[constIdx];
  }
  return null;
}

export function wrapAnimClipTime(t: number, duration: number, loop: boolean): number {
  if (duration <= 1e-6) return 0;
  if (loop) {
    const m = t % duration;
    return m < 0 ? m + duration : m;
  }
  return Math.max(0, Math.min(duration, t));
}

export function sampleClipFloats(full: PreparedClipFull, timeSec: number, loop?: boolean): ClipFloatSample {
  const isLoop = loop ?? full.loopTime;
  const evalTime = full.startTime + wrapAnimClipTime(timeSec, full.duration, isLoop);

  const out: ClipFloatSample = {
    isActive: new Map(),
    rendererEnabled: new Map(),
    sortingOrder: new Map(),
    uvScrollOffset: new Map(),
    shaderParamFloats: new Map(),
    shapeRadius: new Map(),
    shapeScaleX: new Map(),
    matTintOverrides: new Map(),
    matColorOverrides: new Map(),
    matMainStOverrides: new Map(),
    matSubStOffset: new Map(),
    alphaFactor: new Map(),
    matFade: new Map(),
  };

  for (const sb of full.scalarBindings) {
    const val = sampleSamplerSlot(full.sampler, sb.slotIndex, evalTime);
    if (val === null || !Number.isFinite(val)) continue;
    const ph = sb.pathHash;
    const a = sb.attribute;

    if (a === ATTR_IS_ACTIVE) {
      out.isActive.set(ph, val >= 0.5);
    } else if (a === ATTR_ENABLED) {
      out.rendererEnabled.set(ph, val >= 0.5);
    } else if (a === ATTR_SORTING_ORDER) {
      out.sortingOrder.set(ph, Math.round(val));
    } else if (a === ATTR_UV_OFFSET_X || a === ATTR_UV_OFFSET_Y) {
      const cur = out.uvScrollOffset.get(ph) ?? [undefined, undefined];
      if (a === ATTR_UV_OFFSET_X) cur[0] = val;
      else cur[1] = val;
      out.uvScrollOffset.set(ph, cur);
    } else if (a === ATTR_FLOAT_A || a === ATTR_FLOAT_B || a === ATTR_FLOAT_C || a === ATTR_FLOAT_D) {
      const cur = out.shaderParamFloats.get(ph) ?? {};
      if (a === ATTR_FLOAT_A) cur.a = val;
      else if (a === ATTR_FLOAT_B) cur.b = val;
      else if (a === ATTR_FLOAT_C) cur.c = val;
      else cur.d = val;
      out.shaderParamFloats.set(ph, cur);
    } else if (a === ATTR_SHAPE_RADIUS) {
      out.shapeRadius.set(ph, val);
    } else if (a === ATTR_SHAPE_SCALE_X) {
      out.shapeScaleX.set(ph, val);
    } else if (a === ATTR_TINT_R || a === ATTR_TINT_G || a === ATTR_TINT_B || a === ATTR_TINT_A) {
      const cur = out.matTintOverrides.get(ph) ?? [undefined, undefined, undefined, undefined];
      if (a === ATTR_TINT_R) cur[0] = val;
      else if (a === ATTR_TINT_G) cur[1] = val;
      else if (a === ATTR_TINT_B) cur[2] = val;
      else cur[3] = val;
      out.matTintOverrides.set(ph, cur);
    } else if (a === ATTR_COLOR_R || a === ATTR_COLOR_G || a === ATTR_COLOR_B || a === ATTR_COLOR_A) {
      const cur = out.matColorOverrides.get(ph) ?? [undefined, undefined, undefined, undefined];
      if (a === ATTR_COLOR_R) cur[0] = val;
      else if (a === ATTR_COLOR_G) cur[1] = val;
      else if (a === ATTR_COLOR_B) cur[2] = val;
      else cur[3] = val;
      out.matColorOverrides.set(ph, cur);
    } else if (a === ATTR_MAIN_ST_X || a === ATTR_MAIN_ST_Y || a === ATTR_MAIN_ST_Z || a === ATTR_MAIN_ST_W) {
      const cur = out.matMainStOverrides.get(ph) ?? [undefined, undefined, undefined, undefined];
      if (a === ATTR_MAIN_ST_X) cur[0] = val;
      else if (a === ATTR_MAIN_ST_Y) cur[1] = val;
      else if (a === ATTR_MAIN_ST_Z) cur[2] = val;
      else cur[3] = val;
      out.matMainStOverrides.set(ph, cur);
    } else if (a === ATTR_SUB_ST_Z || a === ATTR_SUB_ST_W) {
      const cur = out.matSubStOffset.get(ph) ?? [undefined, undefined];
      if (a === ATTR_SUB_ST_Z) cur[0] = val;
      else cur[1] = val;
      out.matSubStOffset.set(ph, cur);
    } else if (a === ATTR_MAT_ONE) {
      out.alphaFactor.set(ph, val);
    } else if (a === ATTR_MAT_FADE) {
      out.matFade.set(ph, val);
    } else if (a === ATTR_MAT_TWO0 || a === ATTR_MAT_TWO1 || a === ATTR_MAT_THREE0) {
      const cur = out.shaderParamFloats.get(ph) ?? {};
      if (a === ATTR_MAT_TWO0) cur.two0 = val;
      else if (a === ATTR_MAT_TWO1) cur.two1 = val;
      else cur.three0 = val;
      out.shaderParamFloats.set(ph, cur);
    }
  }

  return out;
}
