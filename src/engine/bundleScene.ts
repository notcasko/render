import { load } from 'unity-asset-reader';
import { crc32 } from './unityBundle';
import type { DecodedTexture, PreparedBundleData } from './unityBundle';
import type {
  BlendKind,
  BundleSceneData,
  GradientAlphaKey,
  GradientColorKey,
  MinMaxCurve,
  MinMaxGradient,
  ParsedAnimationComp,
  ParsedMaterial,
  ParsedMesh,
  ParsedMeshRenderer,
  ParsedParticleBurst,
  ParsedParticleRenderer,
  ParsedParticleSystem,
  ParsedPrefabNode,
  ParsedPrefabTree,
  ParsedPropertyInfo,
  ParsedSequenceData,
  ParsedShaderParamAnim,
  ParsedTimelineContainer,
  ParsedTimelineEvent,
  ParsedUVScroll,
  RGBA,
  UnityAnimCurve,
  UnityGradient,
  UnityKeyframe,
  Vec2,
  Vec3,
  Vec4,
} from './npTypes';

/** Extract BigInt pathId from either { m_PathID } or { pathId } PPtr shapes. */
export function pidOf(p: any): bigint {
  if (!p) return 0n;
  const raw = p.m_PathID ?? p.pathId;
  if (raw === undefined || raw === null) return 0n;
  try {
    return typeof raw === 'bigint' ? raw : BigInt(raw);
  } catch {
    return 0n;
  }
}

export function fileIdOf(p: any): number {
  if (!p) return 0;
  return Number(p.m_FileID ?? p.fileId ?? 0);
}

function asVec2(v: any, dx = 0, dy = 0): Vec2 {
  if (!v) return [dx, dy];
  return [Number(v.x ?? dx), Number(v.y ?? dy)];
}

function asVec3(v: any, dx = 0, dy = 0, dz = 0): Vec3 {
  if (!v) return [dx, dy, dz];
  return [Number(v.x ?? dx), Number(v.y ?? dy), Number(v.z ?? dz)];
}

function asVec4(v: any, dx = 0, dy = 0, dz = 0, dw = 1): Vec4 {
  if (!v) return [dx, dy, dz, dw];
  return [Number(v.x ?? dx), Number(v.y ?? dy), Number(v.z ?? dz), Number(v.w ?? dw)];
}

function asRgba(c: any, d = 1): RGBA {
  if (!c) return [d, d, d, d];
  return [
    Number.isFinite(c.r) ? Number(c.r) : d,
    Number.isFinite(c.g) ? Number(c.g) : d,
    Number.isFinite(c.b) ? Number(c.b) : d,
    Number.isFinite(c.a) ? Number(c.a) : d,
  ];
}

function slopeNum(v: any): number {
  if (v === null || v === undefined) return Infinity;
  const n = Number(v);
  return Number.isFinite(n) ? n : Infinity;
}

export function parseAnimCurve(raw: any): UnityAnimCurve | null {
  const arr = raw?.m_Curve;
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const keys: UnityKeyframe[] = arr.map((k: any) => ({
    time: Number(k.time ?? 0),
    value: Number(k.value ?? 0),
    inTangent: slopeNum(k.inSlope ?? k.inTangent ?? 0),
    outTangent: slopeNum(k.outSlope ?? k.outTangent ?? 0),
    weightedMode: Number(k.weightedMode ?? 0),
    inWeight: Number(k.inWeight ?? 0.33333334),
    outWeight: Number(k.outWeight ?? 0.33333334),
  }));
  return {
    keys,
    preInfinity: Number(raw.m_PreInfinity ?? 2),
    postInfinity: Number(raw.m_PostInfinity ?? 2),
  };
}

export function parseMinMaxCurve(raw: any, defaultScalar = 0): MinMaxCurve {
  if (!raw) {
    return { mode: 0, scalar: defaultScalar, minScalar: defaultScalar, maxCurve: null, minCurve: null };
  }
  return {
    mode: Number(raw.minMaxState ?? 0),
    scalar: Number(raw.scalar ?? defaultScalar),
    minScalar: Number(raw.minScalar ?? defaultScalar),
    maxCurve: parseAnimCurve(raw.maxCurve),
    minCurve: parseAnimCurve(raw.minCurve),
  };
}

function parseUnityGradient(raw: any): UnityGradient | null {
  if (!raw) return null;
  const numC = Math.max(0, Math.min(8, Number(raw.m_NumColorKeys ?? 2)));
  const numA = Math.max(0, Math.min(8, Number(raw.m_NumAlphaKeys ?? 2)));
  const colorKeys: GradientColorKey[] = [];
  for (let i = 0; i < numC; i++) {
    const k = raw[`key${i}`];
    const ct = Number(raw[`ctime${i}`] ?? 0) / 65535;
    colorKeys.push({
      t: ct,
      r: Number(k?.r ?? 1),
      g: Number(k?.g ?? 1),
      b: Number(k?.b ?? 1),
    });
  }
  const alphaKeys: GradientAlphaKey[] = [];
  for (let i = 0; i < numA; i++) {
    const k = raw[`key${i}`];
    const at = Number(raw[`atime${i}`] ?? 0) / 65535;
    alphaKeys.push({
      t: at,
      a: Number(k?.a ?? 1),
    });
  }
  colorKeys.sort((a, b) => a.t - b.t);
  alphaKeys.sort((a, b) => a.t - b.t);
  return {
    mode: Number(raw.m_Mode ?? 0),
    colorKeys,
    alphaKeys,
  };
}

export function parseMinMaxGradient(raw: any): MinMaxGradient {
  if (!raw) {
    return {
      mode: 0,
      minColor: [1, 1, 1, 1],
      maxColor: [1, 1, 1, 1],
      maxGradient: null,
      minGradient: null,
    };
  }
  return {
    mode: Number(raw.minMaxState ?? 0),
    minColor: asRgba(raw.minColor, 1),
    maxColor: asRgba(raw.maxColor, 1),
    maxGradient: parseUnityGradient(raw.maxGradient),
    minGradient: parseUnityGradient(raw.minGradient),
  };
}

function mergeTwinAlpha(rgbTex: DecodedTexture, alphaTex: DecodedTexture): DecodedTexture {
  const w = rgbTex.width;
  const h = rgbTex.height;
  const aw = alphaTex.width;
  const ah = alphaTex.height;
  const out = new Uint8Array(w * h * 4);
  const srcRgb = rgbTex.rgba;
  const srcA = alphaTex.rgba;

  // Detect whether alpha texture carries data in RGB luminance vs alpha channel.
  let minA = 255;
  const sampleStep = Math.max(1, Math.floor((aw * ah) / 256));
  for (let i = 0; i < aw * ah; i += sampleStep) {
    if (srcA[i * 4 + 3] < minA) minA = srcA[i * 4 + 3];
  }
  const useAlphaChannel = minA < 250;

  for (let y = 0; y < h; y++) {
    const ay = Math.min(ah - 1, Math.floor((y * ah) / h));
    for (let x = 0; x < w; x++) {
      const ax = Math.min(aw - 1, Math.floor((x * aw) / w));
      const dstIdx = (y * w + x) * 4;
      const aIdx = (ay * aw + ax) * 4;
      out[dstIdx] = srcRgb[dstIdx];
      out[dstIdx + 1] = srcRgb[dstIdx + 1];
      out[dstIdx + 2] = srcRgb[dstIdx + 2];
      out[dstIdx + 3] = useAlphaChannel
        ? srcA[aIdx + 3]
        : Math.round((srcA[aIdx] + srcA[aIdx + 1] + srcA[aIdx + 2]) / 3);
    }
  }
  return {
    name: `${rgbTex.name}+${alphaTex.name}`,
    width: w,
    height: h,
    rgba: out,
  };
}

function resolveBlendKind(
  shaderName: string,
  matName: string,
  blendSrc: number,
  blendDst: number,
  modeNum: number,
  alphaCutoff: number,
): BlendKind {
  // Exact Unity BlendMode values when authored on FGO shaders:
  // Src=5 (SrcAlpha), Dst=1 (One) => Additive
  // Src=1 (One), Dst=10 (OneMinusSrcAlpha) => MultiplyAdd / Premult
  // Src=0 (Zero), Dst=6 (OneMinusSrcColor) => Subtractive / Darken
  // Src=5 (SrcAlpha), Dst=10 (OneMinusSrcAlpha) => AlphaBlend
  // Src=1 (One), Dst=0 (Zero) => Opaque (or Cutout if _Cutoff)
  // The two-pass shader multiplies destination RGB, then adds a glow.
  // MultiplyAdd1Pass uses its own premultiplied blend.
  if (/^Hidden\/Noble\/MultiplyAdd(?:_r\d+)?$/.test(shaderName)) return 'mulThenAdd';
  if (blendSrc === 1 && blendDst === 6) return 'screen';
  if (blendSrc === 0 && blendDst === 3) return 'mul';
  if (blendSrc === 0 && (blendDst === 6 || blendDst === 4)) return 'sub';
  if ((blendSrc === 5 && blendDst === 1) || (blendSrc === 1 && blendDst === 1)) return 'add';
  if (blendSrc === 1 && blendDst === 10) {
    if (shaderName.includes('MultiplyAdd') || matName.includes('_mul')) return 'muladd';
    return 'alpha';
  }
  if (blendSrc === 5 && blendDst === 10) return 'alpha';
  if (blendSrc === 1 && blendDst === 0) {
    if (shaderName.includes('Cutout') || modeNum === 1) return 'cutout';
    if (shaderName === 'Standard' && modeNum === 0) return 'opaque';
    if (alphaCutoff > 0 && shaderName.includes('FGO_CH')) return 'alpha';
    return 'opaque';
  }
  if (shaderName.includes('Additive') || matName.includes('_add')) return 'add';
  if (shaderName.includes('MultiplyAdd') || matName.includes('_mul')) return 'muladd';
  if (matName.includes('_sub')) return 'sub';
  return 'alpha';
}

interface ShaderInfo {
  name: string;
  properties: Set<string>;
  fixedCull?: number;
  usesAlphaFactor?: boolean;
  particlePass?: { src: number; dst: number; write: boolean; cull: number };
}

// Embedded legacy particle passes can use literal render states while the
// material still contains unrelated Standard shader defaults.
function particlePass(asset: any): ShaderInfo['particlePass'] {
  if (!/^(?:(?:Legacy Shaders\/)?Particles|FGO_BG_Particles)\//.test(asset.name)) return;
  const passes = asset.data?.parsedForm?.subShaders?.[0]?.passes;
  if (passes?.length !== 1) return;
  const state = passes[0].state;
  const src = state?.rtBlend0?.srcBlend;
  const dst = state?.rtBlend0?.destBlend;
  if (![src, dst, state?.zWrite, state?.culling].every(v =>
    v?.name === '<noninit>' && Number.isFinite(v.val))) return;
  return { src: src.val, dst: dst.val, write: !!state.zWrite.val, cull: state.culling.val };
}

function parseMaterialAsset(
  asset: any,
  shadersByPid: Map<bigint, ShaderInfo>,
  texturesByPid: Map<bigint, DecodedTexture>,
  resolvedTextures: Map<string, DecodedTexture>,
): ParsedMaterial {
  const d = asset.data || {};
  const name = String(d.name ?? asset.name ?? '');
  const shaderPid = pidOf(d.shader);
  // Built-in particle shaders are external references. Their materials
  // can retain unrelated Standard shader defaults in savedProperties.
  const sp = d.savedProperties || {};
  const shader = d.shader?.m_FileID > 0 ? undefined : shadersByPid.get(shaderPid);
  const legacyParticle = d.shader?.m_FileID > 0 && (shaderPid === 200n || shaderPid === 203n)
    && sp.colors?.some(([key]: [string, unknown]) => key === '_TintColor');
  // Mobile/Particles/Additive has only a main texture and no tint property.
  const mobileAdd = d.shader?.m_FileID > 0 && shaderPid === 10720n;
  const shaderName = mobileAdd ? 'Mobile/Particles/Additive' : legacyParticle
    ? (shaderPid === 200n ? 'Particles/Additive' : 'Particles/Alpha Blended')
    : shader?.name ?? '';
  const flatSkin = shaderName === 'FGO_Noble/chFlat' || /^FGO_CH\/AlphaBlendSingleFlat(?:_r\d+)?$/.test(shaderName);
  const floats: Record<string, number> = {};
  for (const [k, v] of sp.floats || []) {
    if (typeof v === 'number' && Number.isFinite(v)) floats[k] = v;
  }
  for (const [k, v] of sp.ints || []) {
    if (typeof v === 'number' && Number.isFinite(v)) floats[k] = v;
  }

  const colors: Record<string, RGBA> = {};
  for (const [k, v] of sp.colors || []) {
    // Unity preserves values left by previously assigned shaders.
    if (shader?.properties.size && !shader.properties.has(k)) continue;
    if (legacyParticle && k !== '_TintColor') continue;
    colors[k] = asRgba(v, 1);
  }

  let alphaMask: ParsedMaterial['alphaMask'];
  let mainTexPid = 0n;
  let mainTexScale: Vec2 = [1, 1];
  let mainTexOffset: Vec2 = [0, 0];
  let subTexPid = 0n;
  let subTexScale: Vec2 = [1, 1];
  let subTexOffset: Vec2 = [0, 0];

  for (const [k, env] of sp.texEnvs || []) {
    if (k === '_MainTex') {
      mainTexPid = pidOf(env?.texture);
      mainTexScale = asVec2(env?.scale, 1, 1);
      mainTexOffset = asVec2(env?.offset, 0, 0);
    } else if (k === '_ThirdTex' && shaderName.includes('Noble/Distortion') &&
        (floats._Use_Alpha_Mask === 1 || d.validKeywords?.includes('_USE_ALPHA_MASK'))) {
      const texture = texturesByPid.get(pidOf(env?.texture));
      if (texture) alphaMask = {
        texture, scale: asVec2(env?.scale, 1, 1), offset: asVec2(env?.offset, 0, 0),
      };
    } else if (k === '_SubTex') {
      subTexPid = pidOf(env?.texture);
      subTexScale = asVec2(env?.scale, 1, 1);
      subTexOffset = asVec2(env?.offset, 0, 0);
    }
  }

  const rawMain = mainTexPid !== 0n ? texturesByPid.get(mainTexPid) ?? null : null;
  const rawSub = subTexPid !== 0n ? texturesByPid.get(subTexPid) ?? null : null;

  let mainTexKey: string | null = rawMain ? `__pid:${mainTexPid.toString()}` : null;
  if (rawMain && mainTexKey && !resolvedTextures.has(mainTexKey)) {
    resolvedTextures.set(mainTexKey, rawMain);
  }

  const isAlphaTwin = Boolean(
    rawMain &&
      rawSub &&
      (rawSub.name.toLowerCase().endsWith('_a') ||
        (rawMain.name.toLowerCase().endsWith('_rgb') && shaderName.startsWith('FGO_CH'))),
  );

  let subTexKey: string | null = null;
  if (isAlphaTwin && rawMain && rawSub) {
    const mergedKey = `__merged:${mainTexPid.toString()}+${subTexPid.toString()}`;
    if (!resolvedTextures.has(mergedKey)) {
      resolvedTextures.set(mergedKey, mergeTwinAlpha(rawMain, rawSub));
    }
    mainTexKey = mergedKey;
  } else if (rawSub) {
    subTexKey = `__pid:${subTexPid.toString()}`;
    if (!resolvedTextures.has(subTexKey)) {
      resolvedTextures.set(subTexKey, rawSub);
    }
  }

  // Fallback for FGO_CH when _SubTex wasn't bound on material but matching `_a` texture exists in decoded pool
  if (!isAlphaTwin && rawMain && rawMain.name.toLowerCase().endsWith('_rgb')) {
    const baseLower = rawMain.name.slice(0, -4).toLowerCase();
    for (const [texPid, dt] of texturesByPid) {
      if (dt.name.toLowerCase() === `${baseLower}_a`) {
        const mergedKey = `__merged:${mainTexPid.toString()}+${texPid.toString()}`;
        if (!resolvedTextures.has(mergedKey)) {
          resolvedTextures.set(mergedKey, mergeTwinAlpha(rawMain, dt));
        }
        mainTexKey = mergedKey;
        break;
      }
    }
  }

  const hasTintProp = colors._TintColor !== undefined;
  const colorPropName: '_TintColor' | '_Color' = hasTintProp ? '_TintColor' : '_Color';
  const tintMultiplier = hasTintProp ? 2.0 : 1.0;
  const cColor = colors._Color ?? [1, 1, 1, 1];
  const cTint = colors._TintColor ?? [1, 1, 1, 1];
  const tintColor: RGBA = [
    cColor[0] * (hasTintProp ? cTint[0] * 2.0 : 1.0),
    cColor[1] * (hasTintProp ? cTint[1] * 2.0 : 1.0),
    cColor[2] * (hasTintProp ? cTint[2] * 2.0 : 1.0),
    cColor[3] * (hasTintProp ? cTint[3] * 2.0 : 1.0),
  ];

  const pass = legacyParticle || mobileAdd
    ? { src: 5, dst: shaderPid === 203n ? 10 : 1, write: false, cull: 0 }
    : shader?.particlePass;
  const blendSrc = pass?.src ?? floats._BlendSrc ?? floats._SrcBlend ?? 5;
  const blendDst = pass?.dst ?? floats._BlendDst ?? floats._DstBlend ?? (shaderName.includes('Additive') ? 1 : 10);
  const modeNum = floats._Mode ?? 0;
  const alphaCutoff = floats._Cutoff ?? 0;
  const blendKind = resolveBlendKind(shaderName, name, blendSrc, blendDst, modeNum, alphaCutoff);
  const rawCustomRq = Number(d.customRenderQueue ?? -1);
  const defaultRq = blendKind === 'opaque' ? 2000 : blendKind === 'cutout' ? 2450 : 3000;
  const renderQueue = rawCustomRq >= 0 ? rawCustomRq : defaultRq;

  const zWrite = pass?.write ?? (floats._ZWrite !== undefined
      ? floats._ZWrite > 0.5
      : blendKind === 'opaque' || blendKind === 'cutout');
  const zTest: 'always' | 'lequal' = floats._ZTestMode === 8 ? 'always' : 'lequal';
  const cullRaw = shader?.fixedCull ?? pass?.cull ?? (shaderName.startsWith('Particles/') ? 0 : floats._CullMode ?? floats._Cull ?? 2);
  const cullMode: 0 | 1 | 2 = cullRaw === 0 ? 0 : cullRaw === 1 ? 1 : 2;
  const hasDistortSubTex = Boolean(
    rawSub &&
      !isAlphaTwin &&
      (shaderName.includes('Distort') || floats._DistortionEnabled === 1),
  );

  return {
    pathId: asset.pathId,
    name,
    shaderName,
    skinDepthScale: flatSkin ? floats._xscale ?? 1 : undefined,
    skinCutoff: shaderName === 'Custom/SoftEdgeUnlitCutZ' ? alphaCutoff
      : flatSkin ? (shaderName.endsWith('_r5') ? floats._Cutoff ?? 0.8 : 0.8) : undefined,
    stencil: floats._StencilFunc > 0 && floats._Use_Stencil !== 0
      ? { compare: floats._StencilFunc, pass: floats._StencilOp ?? 0, ref: (floats._stencilvalue ?? 0) & 255 }
      : undefined,
    mainTexKey,
    mainTexPid,
    mainTexScale,
    mainTexOffset,
    subTexKey,
    subTexPid,
    subTexScale,
    subTexOffset,
    alphaMask,
    hasSeparateAlpha: isAlphaTwin,
    hasDistortSubTex,
    colorPropName,
    tintColor,
    alphaFactor: shader?.usesAlphaFactor ? floats._oneValue ?? 1 : undefined,
    tintMultiplier,
    alphaCutoff: shaderName.startsWith('FGO_CH') ? Math.min(0.05, alphaCutoff) : alphaCutoff,
    blendModeNum: modeNum,
    blendSrc,
    blendDst,
    blendKind,
    zWrite,
    zTest,
    cullMode,
    renderQueue,
    floats,
    colors,
  };
}

function parseMeshAsset(asset: any): ParsedMesh | null {
  const d = asset.data;
  if (!d || !d.vertices || !d.vertexCount) return null;
  const positions = d.vertices instanceof Float32Array ? d.vertices : new Float32Array(d.vertices);
  const normals = d.normals ? (d.normals instanceof Float32Array ? d.normals : new Float32Array(d.normals)) : null;
  const colors = d.colors && d.colors.length ? (d.colors instanceof Float32Array ? d.colors : new Float32Array(d.colors)) : null;
  const rawUv0 = Array.isArray(d.uv) ? d.uv[0] : undefined;
  const rawUv1 = Array.isArray(d.uv) ? d.uv[1] : undefined;
  const uv0 = rawUv0 && rawUv0.length ? (rawUv0 instanceof Float32Array ? rawUv0 : new Float32Array(rawUv0)) : null;
  const uv1 = rawUv1 && rawUv1.length ? (rawUv1 instanceof Float32Array ? rawUv1 : new Float32Array(rawUv1)) : null;
  const subMeshes: Uint32Array[] = Array.isArray(d.indices)
    ? d.indices.map((arr: any) => (arr instanceof Uint32Array ? arr : new Uint32Array(arr)))
    : [];
  return {
    pathId: asset.pathId,
    name: String(d.name ?? asset.name ?? ''),
    vertexCount: Number(d.vertexCount),
    positions,
    normals,
    colors,
    uv0,
    uv1,
    subMeshes,
  };
}

export function parseParticleSystemAsset(asset: any): ParsedParticleSystem {
  const d = asset.data || {};
  const init = d.InitialModule || {};
  const em = d.EmissionModule || {};
  const sh = d.ShapeModule || {};
  const col = d.ColorModule || {};
  const sz = d.SizeModule || {};
  const rot = d.RotationModule || {};
  const vel = d.VelocityModule || {};
  const frc = d.ForceModule || {};
  const inh = d.InheritVelocityModule || {};
  const uv = d.UVModule || {};
  const cbs = d.ColorBySpeedModule || {};
  const sbs = d.SizeBySpeedModule || {};
  const clp = d.ClampVelocityModule || {};
  const sub = d.SubModule || {};
  const trail = d.TrailModule;

  const bursts: ParsedParticleBurst[] = Array.isArray(em.m_Bursts)
    ? em.m_Bursts.map((b: any) => ({
        time: Number(b.time ?? 0),
        count: parseMinMaxCurve(b.countCurve, Number(b.minCount ?? 0)),
        cycleCount: Number(b.cycleCount ?? 1),
        repeatInterval: Number(b.repeatInterval ?? 0.01),
        probability: Number(b.probability ?? 1),
      }))
    : [];

  const subEmitters: { emitterPsPid: bigint; type: number }[] = [];
  if (sub.enabled && Array.isArray(sub.subEmitters)) {
    for (const se of sub.subEmitters) {
      const ep = pidOf(se?.emitter);
      if (ep !== 0n) subEmitters.push({ emitterPsPid: ep, type: Number(se.type ?? 0) });
    }
  }

  return {
    pathId: asset.pathId,
    gameObjectPid: pidOf(d.m_GameObject ?? d.gameObject),
    ringBufferMode: Number(d.ringBufferMode ?? 0),
    lengthInSec: Math.max(0.01, Number(d.lengthInSec ?? 5)),
    simulationSpeed: Number(d.simulationSpeed ?? 1),
    looping: Boolean(d.looping ?? true),
    prewarm: Boolean(d.prewarm ?? false),
    playOnAwake: Boolean(d.playOnAwake ?? true),
    scalingMode: Number(d.scalingMode ?? 1),
    moveWithTransform: Number(d.moveWithTransform ?? 0),
    randomSeed: Number(d.randomSeed ?? 0) >>> 0,
    autoRandomSeed: Boolean(d.autoRandomSeed ?? true),
    startDelay: parseMinMaxCurve(d.startDelay, 0),
    // Per-particle trails with stretched UVs. Ribbons join different particles.
    trail: trail?.enabled && trail.mode === 0 && trail.textureMode === 0 ? {
      ratio: Number(trail.ratio ?? 1),
      lifetime: parseMinMaxCurve(trail.lifetime, 1),
      minVertexDistance: Number(trail.minVertexDistance ?? 0),
      worldSpace: Boolean(trail.worldSpace),
      sizeAffectsWidth: Boolean(trail.sizeAffectsWidth),
      sizeAffectsLifetime: Boolean(trail.sizeAffectsLifetime),
      inheritParticleColor: Boolean(trail.inheritParticleColor),
      width: parseMinMaxCurve(trail.widthOverTrail, 1),
      colorOverLifetime: parseMinMaxGradient(trail.colorOverLifetime),
      colorOverTrail: parseMinMaxGradient(trail.colorOverTrail),
    } : undefined,
    startLifetime: parseMinMaxCurve(init.startLifetime, 5),
    startSpeed: parseMinMaxCurve(init.startSpeed, 5),
    startSize3D: Boolean(init.size3D ?? false),
    startSizeX: parseMinMaxCurve(init.startSize, 1),
    startSizeY: parseMinMaxCurve(init.startSizeY, 1),
    startSizeZ: parseMinMaxCurve(init.startSizeZ, 1),
    startRotation3D: Boolean(init.rotation3D ?? false),
    startRotationX: parseMinMaxCurve(init.startRotationX, 0),
    startRotationY: parseMinMaxCurve(init.startRotationY, 0),
    startRotationZ: parseMinMaxCurve(init.startRotation, 0),
    randomizeRotationDirection: Number(init.randomizeRotationDirection ?? 0),
    startColor: parseMinMaxGradient(init.startColor),
    gravityModifier: parseMinMaxCurve(init.gravityModifier, 0),
    maxNumParticles: Math.max(1, Number(init.maxNumParticles ?? 1000)),

    emissionEnabled: Boolean(em.enabled ?? true),
    rateOverTime: parseMinMaxCurve(em.rateOverTime, 10),
    rateOverDistance: parseMinMaxCurve(em.rateOverDistance, 0),
    bursts,

    shapeEnabled: Boolean(sh.enabled ?? false),
    shapeType: Number(sh.type ?? 4),
    angle: Number(sh.angle ?? 25),
    length: Number(sh.length ?? 5),
    radius: Number(sh.radius?.value ?? sh.radius ?? 1),
    radiusThickness: Number(sh.radiusThickness ?? 1),
    donutRadius: Number(sh.donutRadius ?? 0.2),
    arc: Number(sh.arc?.value ?? 360),
    arcMode: Number(sh.arc?.mode ?? 0),
    arcSpread: Number(sh.arc?.spread ?? 0),
    boxThickness: asVec3(sh.boxThickness, 0, 0, 0),
    position: asVec3(sh.m_Position, 0, 0, 0),
    rotation: asVec3(sh.m_Rotation, 0, 0, 0),
    scale: asVec3(sh.m_Scale, 1, 1, 1),
    alignToDirection: Boolean(sh.alignToDirection ?? false),
    randomDirectionAmount: Number(sh.randomDirectionAmount ?? 0),
    sphericalDirectionAmount: Number(sh.sphericalDirectionAmount ?? 0),
    randomPositionAmount: Number(sh.randomPositionAmount ?? 0),
    shapeMeshPid: pidOf(sh.m_Mesh),

    colorOverLifetimeEnabled: Boolean(col.enabled ?? false),
    colorOverLifetime: parseMinMaxGradient(col.gradient),

    sizeOverLifetimeEnabled: Boolean(sz.enabled ?? false),
    sizeSeparateAxes: Boolean(sz.separateAxes ?? false),
    sizeX: parseMinMaxCurve(sz.curve, 1),
    sizeY: parseMinMaxCurve(sz.y, 1),
    sizeZ: parseMinMaxCurve(sz.z, 1),

    rotationOverLifetimeEnabled: Boolean(rot.enabled ?? false),
    rotSeparateAxes: Boolean(rot.separateAxes ?? false),
    rotX: parseMinMaxCurve(rot.x, 0),
    rotY: parseMinMaxCurve(rot.y, 0),
    rotZ: parseMinMaxCurve(rot.curve, 0),

    velocityOverLifetimeEnabled: Boolean(vel.enabled ?? false),
    velSpace: Number(vel.inWorldSpace ?? 0),
    velX: parseMinMaxCurve(vel.x, 0),
    velY: parseMinMaxCurve(vel.y, 0),
    velZ: parseMinMaxCurve(vel.z, 0),
    orbitalX: parseMinMaxCurve(vel.orbitalX, 0),
    orbitalY: parseMinMaxCurve(vel.orbitalY, 0),
    orbitalZ: parseMinMaxCurve(vel.orbitalZ, 0),
    radial: parseMinMaxCurve(vel.radial, 0),
    speedModifier: parseMinMaxCurve(vel.speedModifier, 1),

    forceOverLifetimeEnabled: Boolean(frc.enabled ?? false),
    forceSpace: Number(frc.inWorldSpace ?? 0),
    forceX: parseMinMaxCurve(frc.x, 0),
    forceY: parseMinMaxCurve(frc.y, 0),
    forceZ: parseMinMaxCurve(frc.z, 0),

    inheritVelocityEnabled: Boolean(inh.enabled ?? false),
    inheritMode: Number(inh.m_Mode ?? inh.mode ?? 0),
    inheritCurve: parseMinMaxCurve(inh.m_Curve ?? inh.curve, 1),

    uvEnabled: Boolean(uv.enabled ?? false),
    uvMode: Number(uv.mode ?? 0),
    uvTimeMode: Number(uv.timeMode ?? 0),
    uvFps: Number(uv.fps ?? 30),
    uvFrameOverTime: parseMinMaxCurve(uv.frameOverTime, 0),
    uvStartFrame: parseMinMaxCurve(uv.startFrame, 0),
    uvTilesX: Math.max(1, Number(uv.tilesX ?? 1)),
    uvTilesY: Math.max(1, Number(uv.tilesY ?? 1)),
    uvAnimationType: Number(uv.animationType ?? 0),
    uvRowIndex: Number(uv.rowIndex ?? 0),
    uvRowMode: Number(uv.rowMode ?? 0),
    uvCycles: Math.max(1, Number(uv.cycles ?? 1)),
    uvFlipU: Number(uv.flipU ?? 0),
    uvFlipV: Number(uv.flipV ?? 0),

    colorBySpeedEnabled: Boolean(cbs.enabled ?? false),
    colorBySpeed: parseMinMaxGradient(cbs.gradient),
    colorBySpeedRange: asVec2(cbs.range, 0, 1),

    sizeBySpeedEnabled: Boolean(sbs.enabled ?? false),
    sizeBySpeedSeparateAxes: Boolean(sbs.separateAxes ?? false),
    sizeBySpeedRange: asVec2(sbs.range, 0, 1),
    sizeBySpeedX: parseMinMaxCurve(sbs.curve, 1),
    sizeBySpeedY: parseMinMaxCurve(sbs.y, 1),
    sizeBySpeedZ: parseMinMaxCurve(sbs.z, 1),

    clampVelocityEnabled: Boolean(clp.enabled ?? false),
    clampLimit: parseMinMaxCurve(clp.magnitude ?? clp.x, 100),
    clampDampen: Number(clp.dampen ?? 1),

    subEmitters,
  };
}

export function parseParticleRendererAsset(asset: any): ParsedParticleRenderer {
  const d = asset.data || {};
  const materials = Array.isArray(d.m_Materials) ? d.m_Materials.map(pidOf) : [];
  const meshPids: bigint[] = [];
  const meshWeights: number[] = [];
  const m0 = pidOf(d.m_Mesh);
  if (m0 !== 0n) {
    meshPids.push(m0);
    meshWeights.push(Number(d.m_MeshWeighting ?? 1));
  }
  for (let i = 1; i <= 3; i++) {
    const mp = pidOf(d[`m_Mesh${i}`]);
    if (mp !== 0n) {
      meshPids.push(mp);
      meshWeights.push(Number(d[`m_MeshWeighting${i}`] ?? 1));
    }
  }
  return {
    pathId: asset.pathId,
    gameObjectPid: pidOf(d.m_GameObject ?? d.gameObject),
    enabled: Boolean(d.m_Enabled ?? true),
    renderMode: Number(d.m_RenderMode ?? 0),
    renderAlignment: Number(d.m_RenderAlignment ?? 0),
    sortMode: Number(d.m_SortMode ?? 0),
    sortingOrder: Number(d.m_SortingOrder ?? 0),
    sortingFudge: Number(d.m_SortingFudge ?? 0),
    minParticleSize: Number(d.m_MinParticleSize ?? 0),
    maxParticleSize: Number(d.m_MaxParticleSize ?? 1),
    cameraVelocityScale: Number(d.m_CameraVelocityScale ?? 0),
    velocityScale: Number(d.m_VelocityScale ?? 0),
    lengthScale: Number(d.m_LengthScale ?? 2),
    normalDirection: Number(d.m_NormalDirection ?? 1),
    pivot: asVec3(d.m_Pivot, 0, 0, 0),
    flip: asVec3(d.m_Flip, 0, 0, 0),
    freeformStretching: Boolean(d.m_FreeformStretching ?? false),
    rotateWithStretchDirection: Boolean(d.m_RotateWithStretchDirection ?? true),
    meshPids,
    meshWeights,
    materialPids: materials,
  };
}

export function parseBundleSceneData(
  assetsByPid: Map<bigint, any>,
  decodedTextures: Map<string, DecodedTexture>,
  decodedTexturesList: DecodedTexture[],
  clips: any[],
): BundleSceneData {
  const shadersByPid = new Map<bigint, ShaderInfo>();
  const texturesByPid = new Map<bigint, DecodedTexture>();
  const decodedByLowerName = new Map<string, DecodedTexture>();
  for (const dt of decodedTexturesList) {
    if (dt?.name) decodedByLowerName.set(dt.name.toLowerCase(), dt);
  }
  for (const [k, dt] of decodedTextures) {
    decodedByLowerName.set(k.toLowerCase(), dt);
  }

  const monoScriptsByPid = new Map<bigint, string>();
  const meshFiltersByGoPid = new Map<bigint, bigint>();
  const meshRenderersByGoPid = new Map<bigint, ParsedMeshRenderer>();
  const psByGoPid = new Map<bigint, ParsedParticleSystem>();
  const psrByGoPid = new Map<bigint, ParsedParticleRenderer>();
  const psPidToGoPid = new Map<bigint, bigint>();
  const uvScrollByGoPid = new Map<bigint, ParsedUVScroll>();
  const animCompByGoPid = new Map<bigint, ParsedAnimationComp>();
  const shaderParamByGoPid = new Map<bigint, ParsedShaderParamAnim>();

  const goAssetsByPid = new Map<bigint, any>();
  const transformAssetsByPid = new Map<bigint, any>();

  for (const asset of assetsByPid.values()) {
    if (asset.type === 'Shader') {
      // A fixed cull state shared by all passes overrides saved defaults,
      // including two-sided character shaders without a _Cull property.
      const passes = asset.data?.parsedForm?.subShaders?.[0]?.passes;
      const cull = passes?.[0]?.state?.culling;
      const fixedCull = cull?.name === '<noninit>' && passes.every((p: any) =>
        p.state?.culling?.name === cull.name && p.state.culling.val === cull.val) ? cull.val : undefined;
      shadersByPid.set(asset.pathId, {
        fixedCull,
        // Other Noble shaders label _oneValue as Add Factor instead.
        usesAlphaFactor: asset.data?.parsedForm?.propInfo?.props?.some((p: any) =>
          p.name === '_oneValue' && p.description === 'Alpha Factor'),
        name: String(asset.name || ''),
        particlePass: particlePass(asset),
        properties: new Set(asset.data?.parsedForm?.propInfo?.props?.map((p: any) => p.name)),
      });
    } else if (asset.type === 'Texture2D') {
      const n = String(asset.name || asset.data?.name || '').toLowerCase();
      const dt = decodedTextures.get(n) ?? decodedByLowerName.get(n);
      if (dt) texturesByPid.set(asset.pathId, dt);
    } else if (asset.type === 'MonoScript') {
      monoScriptsByPid.set(asset.pathId, String(asset.data?.className || ''));
    } else if (asset.type === 'GameObject') {
      goAssetsByPid.set(asset.pathId, asset);
    } else if (asset.type === 'Transform') {
      transformAssetsByPid.set(asset.pathId, asset);
    }
  }

  const materials = new Map<bigint, ParsedMaterial>();
  const meshes = new Map<bigint, ParsedMesh>();
  const resolvedTextures = new Map<string, DecodedTexture>();

  for (const asset of assetsByPid.values()) {
    if (asset.type === 'Material') {
      materials.set(
        asset.pathId,
        parseMaterialAsset(asset, shadersByPid, texturesByPid, resolvedTextures),
      );
    } else if (asset.type === 'Mesh') {
      const m = parseMeshAsset(asset);
      if (m) meshes.set(asset.pathId, m);
    } else if (asset.typeName === 'MeshFilter') {
      const goPid = pidOf(asset.data?.gameObject);
      const mPid = pidOf(asset.data?.mesh);
      if (goPid !== 0n && mPid !== 0n) meshFiltersByGoPid.set(goPid, mPid);
    } else if (asset.typeName === 'MeshRenderer') {
      const goPid = pidOf(asset.data?.gameObject);
      if (goPid !== 0n) {
        const mats = Array.isArray(asset.data?.materials) ? asset.data.materials.map(pidOf) : [];
        meshRenderersByGoPid.set(goPid, {
          pathId: asset.pathId,
          gameObjectPid: goPid,
          enabled: Boolean(asset.data?.enabled ?? true),
          meshPid: 0n,
          materialPids: mats,
          sortingOrder: Number(asset.data?.sortingOrder ?? 0),
        });
      }
    } else if (asset.typeName === 'ParticleSystem') {
      const ps = parseParticleSystemAsset(asset);
      if (ps.gameObjectPid !== 0n) {
        psByGoPid.set(ps.gameObjectPid, ps);
        psPidToGoPid.set(asset.pathId, ps.gameObjectPid);
      }
    } else if (asset.typeName === 'ParticleSystemRenderer') {
      const psr = parseParticleRendererAsset(asset);
      if (psr.gameObjectPid !== 0n) psrByGoPid.set(psr.gameObjectPid, psr);
    } else if (asset.type === 'Animation') {
      const d = asset.data || {};
      const goPid = pidOf(d.gameObject);
      if (goPid !== 0n) {
        const defPid = pidOf(d.clip);
        const states: { name: string; clipPid: bigint }[] = [];
        for (const cp of d.clips || []) {
          const cpid = pidOf(cp);
          const ca = cpid !== 0n ? assetsByPid.get(cpid) : null;
          if (cpid !== 0n) states.push({ name: String(ca?.name ?? ca?.data?.name ?? ''), clipPid: cpid });
        }
        animCompByGoPid.set(goPid, {
          gameObjectPid: goPid,
          enabled: Boolean(d.enabled ?? true),
          playAutomatically: Boolean(d.playAutomatically ?? true),
          wrapMode: Number(d.wrapMode ?? 0),
          defaultClipPid: defPid,
          states,
        });
      }
    } else if (asset.type === 'MonoBehaviour') {
      const d = asset.data || {};
      const cls = monoScriptsByPid.get(pidOf(d.script)) || '';
      const goPid = pidOf(d.gameObject);
      const f = d.fields || {};
      if (cls === 'UVScroll' && goPid !== 0n) {
        uvScrollByGoPid.set(goPid, {
          pathId: asset.pathId,
          gameObjectPid: goPid,
          enabled: Boolean(d.enabled ?? true),
          offsetX: Number(f.m_Offset?.x ?? 0),
          offsetY: Number(f.m_Offset?.y ?? 0),
        });
      } else if (cls === 'SimpleAnimation' && goPid !== 0n && !animCompByGoPid.has(goPid)) {
        const states = Array.isArray(f.m_States)
          ? f.m_States.map((s: any) => ({ name: String(s?.name ?? ''), clipPid: pidOf(s?.clip) }))
          : [];
        animCompByGoPid.set(goPid, {
          gameObjectPid: goPid,
          enabled: Boolean(d.enabled ?? true),
          playAutomatically: Boolean(f.m_PlayAutomatically ?? 1),
          wrapMode: Number(f.m_WrapMode ?? 0),
          defaultClipPid: pidOf(f.m_Clip),
          states,
        });
      } else if (cls === 'ShaderParamAnimation' && goPid !== 0n) {
        shaderParamByGoPid.set(goPid, {
          gameObjectPid: goPid,
          rootObjectGoPid: pidOf(f.rootObject) || goPid,
          enabled: Boolean(d.enabled ?? true),
          floatNameA: String(f.FloatNameA ?? ''),
          floatValueA: Number(f.FloatValueA ?? 0),
          floatNameB: String(f.FloatNameB ?? ''),
          floatValueB: Number(f.FloatValueB ?? 0),
          floatNameC: String(f.FloatNameC ?? ''),
          floatValueC: Number(f.FloatValueC ?? 0),
          floatNameD: String(f.FloatNameD ?? ''),
          floatValueD: Number(f.FloatValueD ?? 0),
          vec2NameA: String(f.Vector2NameA ?? ''),
          vec2ValueA: asVec2(f.Vector2ValueA, 0, 0),
          vec2NameB: String(f.Vector2NameB ?? ''),
          vec2ValueB: asVec2(f.Vector2ValueB, 0, 0),
        });
      }
    }
  }

  // Legacy effects sometimes leave a static cell on a disabled sheet.
  // Recover it only for full-UV meshes with an exact nonzero cell and
  // a matching active sheet on the same material elsewhere in the bundle.
  const sheetKey = (id: bigint, ps: ParsedParticleSystem) =>
    [psrByGoPid.get(id)?.materialPids[0], ps.uvTilesX, ps.uvTilesY].join(':');
  const sheets = new Set([...psByGoPid].filter(([, ps]) => ps.uvEnabled)
    .map(([id, ps]) => sheetKey(id, ps)));
  for (const [id, ps] of psByGoPid) {
    const r = psrByGoPid.get(id);
    const frame = ps.uvFrameOverTime.scalar;
    if (ps.uvEnabled || r?.renderMode !== 4 || ps.uvTilesX <= 1 || ps.uvTilesY <= 1 ||
        ps.uvFrameOverTime.mode !== 0 || frame <= 0 || frame >= 1 ||
        !Number.isInteger(frame * ps.uvTilesX * ps.uvTilesY) || !sheets.has(sheetKey(id, ps))) continue;
    const uv = meshes.get(r.meshPids[0])?.uv0;
    if (!uv) continue;
    let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
    for (let j = 0; j < uv.length; j += 2) {
      u0 = Math.min(u0, uv[j]); u1 = Math.max(u1, uv[j]);
      v0 = Math.min(v0, uv[j + 1]); v1 = Math.max(v1, uv[j + 1]);
    }
    if (u0 >= 0 && v0 >= 0 && u1 <= 1 && v1 <= 1 && u1 - u0 > 0.98 && v1 - v0 > 0.98) ps.uvEnabled = true;
  }

  for (const [goPid, mr] of meshRenderersByGoPid) {
    mr.meshPid = meshFiltersByGoPid.get(goPid) ?? 0n;
  }

  const clipsByName = new Map<string, any>();
  const clipsByPid = new Map<bigint, any>();
  for (const clip of clips) {
    clipsByPid.set(clip.pathId, clip);
    const cname = String(clip.name ?? clip.data?.name ?? '');
    if (cname) clipsByName.set(cname, clip);
  }

  const prefabs = new Map<string, ParsedPrefabTree>();
  const goPidToRootName = new Map<bigint, string>();
  const nodesByTransformPid = new Map<bigint, ParsedPrefabNode>();
  const nodesByGoPid = new Map<bigint, ParsedPrefabNode>();

  const buildNodeRecursive = (
    trPid: bigint,
    parentPid: bigint,
    relPath: string,
    tree: ParsedPrefabTree,
  ) => {
    const trAsset = transformAssetsByPid.get(trPid);
    if (!trAsset) return;
    const td = trAsset.data || {};
    const goPid = pidOf(td.gameObject);
    const goAsset = goAssetsByPid.get(goPid);
    const name = String(goAsset?.data?.name ?? goAsset?.name ?? '');
    const childTrPids: bigint[] = Array.isArray(td.children) ? td.children.map(pidOf).filter((x: bigint) => x !== 0n) : [];

    const animComp = animCompByGoPid.get(goPid) ?? null;
    if (animComp && !tree.primaryClipPid) {
      if (animComp.defaultClipPid !== 0n) tree.primaryClipPid = animComp.defaultClipPid;
      else if (animComp.states[0]?.clipPid) tree.primaryClipPid = animComp.states[0].clipPid;
    }

    const node: ParsedPrefabNode = {
      gameObjectPid: goPid,
      transformPid: trPid,
      parentTransformPid: parentPid,
      childTransformPids: childTrPids,
      name,
      relPath,
      relPathHash: crc32(relPath),
      layer: Number(goAsset?.data?.layer ?? 0),
      isActive: Boolean(goAsset?.data?.isActive ?? true),
      localPosition: asVec3(td.localPosition, 0, 0, 0),
      localRotation: asVec4(td.localRotation, 0, 0, 0, 1),
      localScale: asVec3(td.localScale, 1, 1, 1),
      meshRenderer: meshRenderersByGoPid.get(goPid) ?? null,
      particleSystem: psByGoPid.get(goPid) ?? null,
      particleRenderer: psrByGoPid.get(goPid) ?? null,
      uvScroll: uvScrollByGoPid.get(goPid) ?? null,
      animation: animComp,
      shaderParamAnim: shaderParamByGoPid.get(goPid) ?? null,
    };

    tree.nodesByTransformPid.set(trPid, node);
    tree.nodesByGoPid.set(goPid, node);
    if (!tree.nodesByRelPath.has(relPath)) tree.nodesByRelPath.set(relPath, node);
    const hlist = tree.nodesByPathHash.get(node.relPathHash) ?? [];
    hlist.push(node);
    tree.nodesByPathHash.set(node.relPathHash, hlist);
    tree.orderedNodes.push(node);

    goPidToRootName.set(goPid, tree.rootName);
    nodesByTransformPid.set(trPid, node);
    nodesByGoPid.set(goPid, node);

    for (const childPid of childTrPids) {
      const childTr = transformAssetsByPid.get(childPid);
      const childGo = childTr ? goAssetsByPid.get(pidOf(childTr.data?.gameObject)) : null;
      const childName = String(childGo?.data?.name ?? childGo?.name ?? '');
      const childRel = relPath ? `${relPath}/${childName}` : childName;
      buildNodeRecursive(childPid, trPid, childRel, tree);
    }
  };

  for (const [trPid, trAsset] of transformAssetsByPid) {
    const fatherPid = pidOf(trAsset.data?.father);
    if (fatherPid !== 0n) continue;
    const goPid = pidOf(trAsset.data?.gameObject);
    const goAsset = goAssetsByPid.get(goPid);
    const rootName = String(goAsset?.data?.name ?? goAsset?.name ?? '').trim();
    if (!rootName) continue;

    const tree: ParsedPrefabTree = {
      rootName,
      rootTransformPid: trPid,
      nodesByGoPid: new Map(),
      nodesByTransformPid: new Map(),
      nodesByRelPath: new Map(),
      nodesByPathHash: new Map(),
      orderedNodes: [],
      primaryClipPid: null,
    };
    buildNodeRecursive(trPid, 0n, '', tree);
    if (!prefabs.has(rootName) || tree.orderedNodes.length > prefabs.get(rootName)!.orderedNodes.length) {
      prefabs.set(rootName, tree);
    }
  }

  return {
    materials,
    meshes,
    prefabs,
    clipsByName,
    clipsByPid,
    goPidToRootName,
    psPidToGoPid,
    nodesByTransformPid,
    nodesByGoPid,
    resolvedTextures,
    texturesByPid,
  };
}

export function parseSequenceBundle(bytes: Uint8Array): ParsedSequenceData | null {
  const env = load(bytes);
  const assetsByPid = new Map<bigint, any>();
  const scriptsByPid = new Map<bigint, string>();

  for (const asset of env.assets()) {
    assetsByPid.set(asset.pathId, asset);
    if (asset.type === 'MonoScript') {
      scriptsByPid.set(asset.pathId, String(asset.data?.className || ''));
    }
  }

  let seqDuration = 0;
  let playbackRate = 1;
  const containersByGoPid = new Map<bigint, ParsedTimelineContainer>();
  const propTimelineByGoPid = new Map<bigint, any[]>();
  const propertyInfoByPid = new Map<bigint, ParsedPropertyInfo>();
  const internalCurveByPid = new Map<bigint, UnityAnimCurve | null>();
  const eventsByGoPid = new Map<bigint, ParsedTimelineEvent[]>();

  // First pass: collect curves, PropertyInfo, containers, sequencer metadata, and events
  for (const asset of assetsByPid.values()) {
    if (asset.type !== 'MonoBehaviour') continue;
    const d = asset.data || {};
    const cls = scriptsByPid.get(pidOf(d.script)) || '';
    const f = d.fields || {};
    const goPid = pidOf(d.gameObject);

    if (cls === 'USSequencer') {
      seqDuration = Math.max(seqDuration, Number(f.duration ?? 0));
      playbackRate = Number(f.playbackRate ?? 1) || 1;
    } else if (cls === 'USInternalCurve') {
      internalCurveByPid.set(asset.pathId, parseAnimCurve(f.animationCurve));
    } else if (cls === 'USPropertyInfo') {
      propertyInfoByPid.set(asset.pathId, {
        componentType: String(f.componentType ?? ''),
        propertyName: String(f.propertyName ?? ''),
        fieldName: String(f.fieldName ?? ''),
        propertyType: Number(f.propertyType ?? 0),
        curves: Array.isArray(f.curves) ? f.curves.map((cp: any) => pidOf(cp) as unknown as any) : [],
        baseBool: Boolean(f.baseBool ?? false),
        baseFloat: Number(f.baseFloat ?? 0),
        baseVector2: asVec2(f.baseVector2, 0, 0),
        baseVector3: asVec3(f.baseVector3, 0, 0, 0),
        baseVector4: asVec4(f.baseVector4, 0, 0, 0, 0),
        baseQuat: asVec4(f.baseQuat, 0, 0, 0, 1),
        baseColour: asRgba(f.baseColour, 1),
      });
    } else if (cls === 'USTimelineProperty' && goPid !== 0n) {
      const list = Array.isArray(f.propertyList) ? f.propertyList.map(pidOf) : [];
      const arr = propTimelineByGoPid.get(goPid) ?? [];
      arr.push(...list);
      propTimelineByGoPid.set(goPid, arr);
    } else if (cls === 'USTimelineContainer' && goPid !== 0n) {
      containersByGoPid.set(goPid, {
        affectedObjectPath: String(f.affectedObjectPath ?? ''),
        index: Number(f.index ?? 0),
        propertyCurves: [],
        events: [],
      });
    } else if (cls !== 'USInternalKeyframe' && (cls.endsWith('Event') || cls.startsWith('USFGO') || (cls.startsWith('US') && f.firetime !== undefined))) {
      if (goPid !== 0n && f.firetime !== undefined) {
        const list = eventsByGoPid.get(goPid) ?? [];
        list.push({
          type: cls,
          firetime: Number(f.firetime ?? 0),
          duration: Number(f.duration ?? -1),
          fields: f,
        });
        eventsByGoPid.set(goPid, list);
      }
    }
  }

  // Patch USPropertyInfo curve pathIds -> parsed UnityAnimCurve objects
  for (const pi of propertyInfoByPid.values()) {
    pi.curves = pi.curves.map((cpid: any) => {
      const id = typeof cpid === 'bigint' ? cpid : 0n;
      return id !== 0n ? internalCurveByPid.get(id) ?? null : null;
    });
  }

  // Index transforms under each GameObject to link USTimelineContainer -> child USTimelineProperty / event tracks
  const transformByGoPid = new Map<bigint, any>();
  for (const asset of assetsByPid.values()) {
    if (asset.type === 'Transform') {
      const goPid = pidOf(asset.data?.gameObject);
      if (goPid !== 0n) transformByGoPid.set(goPid, asset);
    }
  }

  // Alternative animation tracks can contain events at identical times.
  // An inactive parent disables its entire branch, including enabled events.
  const active = (pid: bigint) => assetsByPid.get(pid)?.data?.isActive !== false;
  const collectDescendantGoPids = (rootGoPid: bigint): bigint[] => {
    const out: bigint[] = [rootGoPid];
    const queue: bigint[] = [rootGoPid];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const tr = transformByGoPid.get(cur);
      const children = tr?.data?.children || [];
      for (const cp of children) {
        const childTr = assetsByPid.get(pidOf(cp));
        const childGo = pidOf(childTr?.data?.gameObject);
        if (childGo !== 0n && active(childGo)) {
          out.push(childGo);
          queue.push(childGo);
        }
      }
    }
    return out;
  };

  const containers: ParsedTimelineContainer[] = [];
  const allEvents: { containerPath: string; event: ParsedTimelineEvent }[] = [];

  for (const [containerGoPid, container] of containersByGoPid) {
    if (!active(containerGoPid)) continue;
    const descGoPids = collectDescendantGoPids(containerGoPid);
    for (const dGoPid of descGoPids) {
      const propPids = propTimelineByGoPid.get(dGoPid);
      if (propPids) {
        for (const ppid of propPids) {
          const pi = propertyInfoByPid.get(ppid);
          if (pi) container.propertyCurves.push(pi);
        }
      }
      const evs = eventsByGoPid.get(dGoPid);
      if (evs) {
        for (const ev of evs) {
          container.events.push(ev);
          allEvents.push({ containerPath: container.affectedObjectPath, event: ev });
        }
      }
    }
    container.events.sort((a, b) => a.firetime - b.firetime);
    containers.push(container);
  }

  containers.sort((a, b) => a.index - b.index);
  allEvents.sort((a, b) => a.event.firetime - b.event.firetime);

  if (containers.length === 0 && seqDuration <= 0) return null;
  if (seqDuration <= 0) {
    for (const { event } of allEvents) {
      seqDuration = Math.max(seqDuration, event.firetime + Math.max(0, event.duration));
    }
  }

  return {
    duration: seqDuration,
    playbackRate,
    containers,
    allEvents,
  };
}

const bundleSceneCache = new WeakMap<PreparedBundleData, BundleSceneData>();

/** Lazily parse and cache full 3D materials, meshes, particle systems, and prefab trees for a loaded bundle. */
export function getBundleSceneData(bundle: PreparedBundleData): BundleSceneData {
  const cached = bundleSceneCache.get(bundle);
  if (cached) return cached;
  const parsed = parseBundleSceneData(
    bundle.assetsByPid,
    bundle.decodedTextures,
    bundle.decodedTexturesList,
    bundle.clips,
  );
  bundleSceneCache.set(bundle, parsed);
  return parsed;
}
