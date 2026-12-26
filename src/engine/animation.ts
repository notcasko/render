import { AnimPose, ClipInfo, LogCallback, Quat, RenderEntry, Vec3 } from './types';
import { crc32, fullPathOfTransform, TransformPaths } from './unityBundle';
import {
  interpScalarChannel,
  trs,
  sampleDenseRow,
  normalizeQuat,
  unityEulerZxyToQuat,
  unityEulerXyzToQuat,
} from './math';

export function bindingSlotCount(binding: any): number {
  if (binding.attribute === 1 || binding.attribute === 3 || binding.attribute === 4) return 3;
  if (binding.attribute === 2) return 4;
  return 1;
}

export interface PreparedClipBinding {
  path: string;
  attribute: number;
  slotCount: number;
  cursor: number;
}

export interface PreparedClipSampler {
  clipAsset: any;
  name: string;
  sampleRate: number;
  totalSlots: number;
  streamedCount: number;
  streamSlots: number;
  streamInitial: (number | null)[];
  streamTimes: Float64Array[];
  streamValues: Float64Array[];
  streamCoefficients: Float64Array[];
  denseCount: number;
  denseFrameCount: number;
  denseSampleRate: number;
  denseBeginTime: number;
  denseSamples: Float64Array | null;
  constantData: Float64Array | number[];
  activeBindings: PreparedClipBinding[];
  eulerOrder?: 'xyz' | 'zxy';
}

export function prepareClipSampler(
  clipAsset: any,
  pathMap: Map<number, string>,
  log?: LogCallback
): PreparedClipSampler | null {
  if (!clipAsset) return null;
  const clip = clipAsset.data;
  const sampleRate = clip?.sampleRate || 30.0;
  const bindings = clip?.clipBindingConstant?.genericBindings || [];
  const totalSlots = bindings.reduce((acc: number, b: any) => acc + bindingSlotCount(b), 0);

  const clipData = clip?.muscleClip?.clip?.data;
  if (!clipData) {
    log?.('Animation', 'No muscleClip data found in AnimationClip', undefined, 'warn');
    return null;
  }

  const streamedCount = clipData.streamedClip?.curveCount || 0;
  const streamSlots = Math.min(streamedCount, totalSlots);
  const streamInitial: (number | null)[] = new Array(streamSlots).fill(null);
  const streamTimesRaw: number[][] = Array.from({ length: streamSlots }, () => []);
  const coefficients: number[][] = Array.from({ length: streamSlots }, () => []);
  const streamValuesRaw: number[][] = Array.from({ length: streamSlots }, () => []);

  if (clipData.streamedClip?.data) {
    const rawData = clipData.streamedClip.data;
    const u32 = new Uint32Array(rawData);
    const view = new DataView(u32.buffer, u32.byteOffset, u32.byteLength);
    let offset = 0;
    while (offset < view.byteLength) {
      const time = view.getFloat32(offset, true);
      const numKeys = view.getInt32(offset + 4, true);
      offset += 8;
      for (let k = 0; k < numKeys; k++) {
        const index = view.getInt32(offset, true);
        const coeff3 = view.getFloat32(offset + 16, true);
        offset += 20;
        if (index >= 0 && index < streamSlots) {
          if (time === Infinity) continue;
          if (time < 0.0) {
            streamInitial[index] = coeff3;
          } else {
            coefficients[index].push(
              view.getFloat32(offset - 16, true),
              view.getFloat32(offset - 12, true),
              view.getFloat32(offset - 8, true),
            );
            streamTimesRaw[index].push(time);
            streamValuesRaw[index].push(coeff3);
          }
        }
      }
    }
  }

  const streamTimes = streamTimesRaw.map((arr) => new Float64Array(arr));
  const streamValues = streamValuesRaw.map((arr) => new Float64Array(arr));

  const dense = clipData.denseClip;
  const denseCount = dense?.curveCount || 0;
  const denseFrameCount = dense?.frameCount || 0;
  const denseSampleRate = dense?.sampleRate || 30.0;
  const denseBeginTime = dense?.beginTime || 0.0;
  const denseSamples = dense && denseCount > 0 && dense.sampleArray
    ? new Float64Array(dense.sampleArray)
    : null;
  const constantData = clipData.constantClip?.data || [];

  const activeBindings: PreparedClipBinding[] = [];
  let cursor = 0;
  for (const binding of bindings) {
    const n = bindingSlotCount(binding);
    // Unity hashes the Animation component's own transform as zero.
    const path = binding.path === 0 && binding.typeID === 4 ? '' : pathMap.get(Number(binding.path));
    if (path !== undefined && (binding.attribute === 1 || binding.attribute === 2 || binding.attribute === 3 || binding.attribute === 4)) {
      activeBindings.push({
        path,
        attribute: binding.attribute,
        slotCount: n,
        cursor,
      });
    }
    cursor += n;
  }

  const sampler: PreparedClipSampler = {
    clipAsset,
    name: clipAsset.name,
    sampleRate,
    totalSlots,
    streamedCount,
    streamSlots,
    streamInitial,
    streamTimes,
    streamValues,
    streamCoefficients: coefficients.map(arr => new Float64Array(arr)),
    denseCount,
    denseFrameCount,
    denseSampleRate,
    denseBeginTime,
    denseSamples,
    constantData,
    activeBindings,
  };
  if (pathMap instanceof TransformPaths) {
    sampler.eulerOrder = inferEulerOrder(sampler, pathMap);
  }
  return sampler;
}

// A multi-axis key at the rest pose can distinguish imported XYZ from
// Unity's default ZXY. Ignore ambiguous or missing keys. Require
// corroboration from distinct transforms and no contrary evidence.
function inferEulerOrder(sampler: PreparedClipSampler, paths: TransformPaths): 'xyz' | 'zxy' {
  const keys = sampler.activeBindings.filter(b => b.attribute === 4);
  if (keys.length < 2) return 'zxy';
  const start = sampler.clipAsset.data.muscleClip.startTime ?? 0;
  const { values, validMask } = sampleClipChannels(sampler, start);
  const matches = new Set<string>();
  const nearXyz = new Set<string>();
  let nearZxy = false;
  for (const { path, cursor: c } of keys) {
    const rest = paths.rotations.get(path);
    if (!rest || !validMask[c] || !validMask[c + 1] || !validMask[c + 2]) continue;
    const alignment = (q: Quat) => Math.abs(
      q[0] * rest[0] + q[1] * rest[1] + q[2] * rest[2] + q[3] * rest[3],
    );
    const x = alignment(unityEulerXyzToQuat(values[c], values[c + 1], values[c + 2]));
    const z = alignment(unityEulerZxyToQuat(values[c], values[c + 1], values[c + 2]));
    // Clips may start mid-motion. Count only joints within ~36° of bind
    // under one order and more than ~49° away under the other.
    if (x > 0.95 && z < 0.91) nearXyz.add(path);
    if (z > 0.95 && x < 0.91) nearZxy = true;
    const xyz = x > 1 - 1e-6;
    const zxy = z > 1 - 1e-6;
    if (xyz === zxy) continue;
    if (zxy) return 'zxy';
    matches.add(path);
  }
  if (matches.size >= 2 || (!nearZxy && nearXyz.size >= 3)) return 'xyz';
  return matchesWeaponMarkers(sampler, paths, start) ? 'xyz' : 'zxy';
}

// A weapon pivot and its independently animated effect marker can encode
// the same shaft in two branches. Check the bind offset at two times when
// the clip starts away from the rest pose. Only use identity parent chains.
function matchesWeaponMarkers(sampler: PreparedClipSampler, paths: TransformPaths, start: number) {
  const markers = sampler.activeBindings.filter(b => b.attribute === 1 && /(^|\/)en_weapon/i.test(b.path));
  if (!markers.length) return false;
  const animated = new Set(sampler.activeBindings.map(b => b.path));
  for (const marker of markers) {
    const parent = marker.path.slice(0, marker.path.lastIndexOf('/') + 1);
    const rest = paths.positions.get(marker.path);
    if (!rest) continue;
    for (const bone of sampler.activeBindings) {
      if (bone.attribute !== 4 || !bone.path.startsWith(parent)) continue;
      // Older rigs put the pivot directly beside the marker.
      const relative = bone.path.slice(parent.length);
      if (relative.includes('/') && !relative.startsWith('joint_weapon')) continue;
      const pivot = paths.positions.get(bone.path);
      if (!pivot || Math.hypot(rest[0] - pivot[0], rest[2] - pivot[2]) > 1e-4) continue;
      const length = rest[1] - pivot[1];
      if (Math.abs(length) < 0.01) continue;
      let branch = bone.path.slice(0, bone.path.lastIndexOf('/') + 1);
      while (branch !== parent) {
        const path = branch.slice(0, -1);
        if (animated.has(path) || Math.hypot(...(paths.positions.get(path) ?? [1])) > 1e-5 ||
            Math.abs(paths.rotations.get(path)?.[3] ?? 0) < 0.999999) break;
        branch = path.slice(0, path.lastIndexOf('/') + 1);
      }
      if (branch !== parent) continue;
      const error = (order: 'xyz' | 'zxy', t: number) => {
        const pose = samplePreparedPose({ ...sampler, eulerOrder: order }, null, t);
        const point = pose.get(marker.path)?.pos;
        const joint = pose.get(bone.path);
        if (!point || !joint?.rot || !joint.pos || Math.abs(joint.scale?.[1] ?? 1) < 0.01) return Infinity;
        const m = trs(joint.pos, joint.rot, [1, 1, 1]);
        return Math.hypot(...point.map((v, k) => v - m[k * 4 + 3] - length * m[k * 4 + 1]));
      };
      if ([start, start + 1 / sampler.sampleRate].every(t =>
        error('xyz', t) < 0.001 && error('zxy', t) > 0.05)) return true;
    }
  }
  return false;
}

export function sampleClipChannels(sampler: PreparedClipSampler, targetTime: number) {
  const values = new Float64Array(sampler.totalSlots);
  const validMask = new Uint8Array(sampler.totalSlots);

  // 1. Streamed curves
  const scLimit = Math.min(sampler.streamedCount, sampler.streamTimes.length);
  for (let idx = 0; idx < scLimit; idx++) {
    const val = interpScalarChannel(
      sampler.streamTimes[idx],
      sampler.streamValues[idx],
      sampler.streamInitial[idx],
      targetTime,
      sampler.streamCoefficients[idx]
    );
    if (val !== null && idx < sampler.totalSlots) {
      values[idx] = val;
      validMask[idx] = 1;
    }
  }

  // 2. Dense curves (inline row sampling without intermediate allocations)
  if (sampler.denseSamples && sampler.denseCount > 0 && sampler.denseFrameCount > 0) {
    const dc = sampler.denseCount;
    const fc = sampler.denseFrameCount;
    const ds = sampler.denseSamples;
    if (fc === 1 || sampler.denseSampleRate <= 1e-12) {
      const lim = Math.min(dc, sampler.totalSlots - sampler.streamedCount);
      for (let i = 0; i < lim; i++) {
        values[sampler.streamedCount + i] = ds[i];
        validMask[sampler.streamedCount + i] = 1;
      }
    } else {
      const pos = Math.max(0.0, Math.min(fc - 1, (targetTime - sampler.denseBeginTime) * sampler.denseSampleRate));
      const i0 = Math.floor(pos);
      const i1 = Math.min(fc - 1, i0 + 1);
      const a = pos - i0;
      const o0 = i0 * dc;
      const o1 = i1 * dc;
      const lim = Math.min(dc, sampler.totalSlots - sampler.streamedCount);
      for (let i = 0; i < lim; i++) {
        values[sampler.streamedCount + i] = ds[o0 + i] * (1.0 - a) + ds[o1 + i] * a;
        validMask[sampler.streamedCount + i] = 1;
      }
    }
  }

  // 3. Constant curves
  const constantStart = sampler.streamedCount + sampler.denseCount;
  const cData = sampler.constantData;
  const cLim = Math.min(cData.length, sampler.totalSlots - constantStart);
  for (let i = 0; i < cLim; i++) {
    values[constantStart + i] = cData[i];
    validMask[constantStart + i] = 1;
  }

  return { values, validMask };
}

export function samplePreparedPose(
  sampler: PreparedClipSampler | null,
  targetFrame: number | null = null,
  targetTimeParam: number | null = null,
  log?: LogCallback
): AnimPose {
  if (!sampler) return new Map();

  let targetTime = 0.0;
  if (targetTimeParam !== null) {
    targetTime = targetTimeParam;
    log?.('Animation', `Sampling clip "${sampler.name}" at time: ${targetTime.toFixed(4)}s`);
  } else if (targetFrame !== null) {
    targetTime = targetFrame / sampler.sampleRate;
    log?.('Animation', `Sampling clip "${sampler.name}" at frame: ${targetFrame} (${targetTime.toFixed(4)}s)`);
  } else {
    log?.('Animation', `Sampling clip "${sampler.name}" at default frame 0 (0.000s)`);
  }

  const { values, validMask } = sampleClipChannels(sampler, targetTime);
  const eulerToQuat = sampler.eulerOrder === 'xyz' ? unityEulerXyzToQuat : unityEulerZxyToQuat;
  // 4. Populate pose map using pre-resolved bindings
  const pose: AnimPose = new Map();
  let resolvedCurves = 0;

  for (let b = 0; b < sampler.activeBindings.length; b++) {
    const binding = sampler.activeBindings[b];
    const c = binding.cursor;
    const n = binding.slotCount;
    if (n === 3) {
      if (!validMask[c] || !validMask[c + 1] || !validMask[c + 2]) continue;
    } else if (n === 4) {
      if (!validMask[c] || !validMask[c + 1] || !validMask[c + 2] || !validMask[c + 3]) continue;
    } else {
      continue;
    }

    let entry = pose.get(binding.path);
    if (!entry) {
      entry = {};
      pose.set(binding.path, entry);
    }
    resolvedCurves++;

    if (binding.attribute === 1 && n === 3) {
      entry.pos = [values[c], values[c + 1], values[c + 2]];
    } else if (binding.attribute === 2 && n === 4) {
      const q0 = values[c], q1 = values[c + 1], q2 = values[c + 2], q3 = values[c + 3];
      const norm = Math.hypot(q0, q1, q2, q3);
      entry.rot = norm <= 1e-12 ? [0, 0, 0, 1] : [q0 / norm, q1 / norm, q2 / norm, q3 / norm];
    } else if (binding.attribute === 3 && n === 3) {
      entry.scale = [values[c], values[c + 1], values[c + 2]];
    } else if (binding.attribute === 4 && n === 3) {
      entry.rot = eulerToQuat(values[c], values[c + 1], values[c + 2]);
    }
  }

  log?.('Animation', `Generated anim pose: ${pose.size} transform overrides (${resolvedCurves} curve channels resolved)`);
  return pose;
}

export function buildAnimPose(
  clipAsset: any,
  pathMap: Map<number, string>,
  targetFrame: number | null = null,
  targetTimeParam: number | null = null,
  log?: LogCallback
): AnimPose {
  const sampler = prepareClipSampler(clipAsset, pathMap, log);
  return samplePreparedPose(sampler, targetFrame, targetTimeParam, log);
}

export function getClipInfo(
  clipAsset: any,
  chosenEntries?: RenderEntry[],
  assetsByPid?: Map<bigint, any>
): ClipInfo {
  const name = clipAsset.name;
  const clip = clipAsset.data;
  if (!clip) {
    return { name, hasAnimation: false, totalFrames: 0, sampleRate: 30, duration: 0 };
  }

  const sampleRate = clip.sampleRate || 30.0;
  const bindings: any[] = clip.clipBindingConstant?.genericBindings || [];
  const clipData = clip.muscleClip?.clip?.data;
  const streamedCount = clipData?.streamedClip?.curveCount || 0;
  const denseFrameCount = clipData?.denseClip?.frameCount || 0;

  if (bindings.length === 0 || (streamedCount === 0 && denseFrameCount <= 1)) {
    return { name, hasAnimation: false, totalFrames: 0, sampleRate, duration: 0 };
  }

  // If chosenEntries are provided, check whether this clip actually animates any bone in the chosen meshes
  if (chosenEntries && chosenEntries.length > 0 && assetsByPid) {
    const activeBoneCRCs = new Set<number>();
    for (const entry of chosenEntries) {
      const bones = entry.smrAsset?.data?.bones || [];
      for (const b of bones) {
        const bTr = assetsByPid.get(b.m_PathID);
        if (bTr) {
          const bFull = fullPathOfTransform(bTr, assetsByPid);
          const bRel = bFull.includes('/') ? bFull.slice(bFull.indexOf('/') + 1) : bFull;
          activeBoneCRCs.add(crc32(bRel));
        }
      }
      const rbPid = entry.smrAsset?.data?.rootBone?.m_PathID;
      if (rbPid) {
        const rbTr = assetsByPid.get(rbPid);
        if (rbTr) {
          const rbFull = fullPathOfTransform(rbTr, assetsByPid);
          const rbRel = rbFull.includes('/') ? rbFull.slice(rbFull.indexOf('/') + 1) : rbFull;
          activeBoneCRCs.add(crc32(rbRel));
        }
      }
    }

    if (activeBoneCRCs.size > 0) {
      let animatesAny = false;
      for (const b of bindings) {
        if (activeBoneCRCs.has(Number(b.path))) {
          animatesAny = true;
          break;
        }
      }
      if (!animatesAny) {
        // Clip drives zero bones of the currently selected meshes
        return { name, hasAnimation: false, totalFrames: 0, sampleRate, duration: 0 };
      }
    }
  }

  let duration = 0.0;
  if (clip.muscleClip) {
    const startT = clip.muscleClip.startTime || 0.0;
    const stopT = clip.muscleClip.stopTime || 0.0;
    duration = Math.max(0.0, stopT - startT);
  }

  if (clipData?.streamedClip?.data) {
    const rawData = clipData.streamedClip.data;
    const u32 = new Uint32Array(rawData);
    const view = new DataView(u32.buffer, u32.byteOffset, u32.byteLength);
    let offset = 0;
    let maxTime = -Infinity;
    while (offset < view.byteLength) {
      const time = view.getFloat32(offset, true);
      const numKeys = view.getInt32(offset + 4, true);
      offset += 8 + numKeys * 20;
      if (Number.isFinite(time) && time > maxTime) maxTime = time;
    }
    if (maxTime > -Infinity) {
      const startT = clip.muscleClip?.startTime || 0.0;
      duration = Math.max(duration, maxTime - startT);
    }
  }

  if (clipData?.denseClip) {
    const dense = clipData.denseClip;
    const frameCount = dense.frameCount || 0;
    const dSampleRate = dense.sampleRate || 30.0;
    const beginTime = dense.beginTime || 0.0;
    const startT = clip.muscleClip?.startTime || 0.0;
    if (frameCount > 0 && dSampleRate > 0) {
      duration = Math.max(duration, beginTime + (frameCount - 1) / dSampleRate - startT);
    }
  }

  const totalFrames = Math.max(1, Math.round(duration * sampleRate));
  return {
    name,
    hasAnimation: totalFrames > 0,
    totalFrames,
    sampleRate,
    duration,
  };
}
