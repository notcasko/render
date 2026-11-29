import { AnimPose, ClipInfo, LogCallback, Quat, RenderEntry, Vec3 } from './types';
import { crc32, fullPathOfTransform } from './unityBundle';
import {
  interpScalarChannel,
  sampleDenseRow,
  normalizeQuat,
  unityEulerZxyToQuat,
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
  denseCount: number;
  denseFrameCount: number;
  denseSampleRate: number;
  denseBeginTime: number;
  denseSamples: Float64Array | null;
  constantData: Float64Array | number[];
  activeBindings: PreparedClipBinding[];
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
          if (!Number.isFinite(time) || time < 0.0) {
            streamInitial[index] = coeff3;
          } else {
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
    const path = pathMap.get(Number(binding.path));
    if (path && (binding.attribute === 1 || binding.attribute === 2 || binding.attribute === 3 || binding.attribute === 4)) {
      activeBindings.push({
        path,
        attribute: binding.attribute,
        slotCount: n,
        cursor,
      });
    }
    cursor += n;
  }

  return {
    clipAsset,
    name: clipAsset.name,
    sampleRate,
    totalSlots,
    streamedCount,
    streamSlots,
    streamInitial,
    streamTimes,
    streamValues,
    denseCount,
    denseFrameCount,
    denseSampleRate,
    denseBeginTime,
    denseSamples,
    constantData,
    activeBindings,
  };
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

  const values = new Float64Array(sampler.totalSlots);
  const validMask = new Uint8Array(sampler.totalSlots);

  // 1. Streamed curves
  const scLimit = Math.min(sampler.streamedCount, sampler.streamTimes.length);
  for (let idx = 0; idx < scLimit; idx++) {
    const val = interpScalarChannel(
      sampler.streamTimes[idx],
      sampler.streamValues[idx],
      sampler.streamInitial[idx],
      targetTime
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
      entry.rot = unityEulerZxyToQuat(values[c], values[c + 1], values[c + 2]);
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
