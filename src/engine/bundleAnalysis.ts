import {
  AnimPose,
  ClipMotionStatus,
  ClipSummary,
  RenderEntry,
  RootInfo,
  ViewAxes,
} from './types';
import { buildAnimPose } from './animation';
import { mat4Mul } from './math';
import { computeWorldMatrix, parseMeshData } from './skinning';
import {
  crc32,
  discoverBoneBranchesFromSmrs,
  extractClipTiming,
  fullPathOfTransform,
  PreparedBundleData,
} from './unityBundle';

function sampleRootSpan(
  entries: RenderEntry[],
  assetsByPid: Map<bigint, any>,
  pose: AnimPose = new Map()
): { dx: number; dy: number; dz: number } {
  const cache = new Map<bigint, Float64Array>();
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  let sampled = 0;

  for (const e of entries) {
    const md = parseMeshData(e.meshAsset);
    const numVerts = md.verts.length / 3;
    if (numVerts === 0) continue;

    const bones = e.smrAsset?.data?.bones || [];
    const worldMats = bones.map((b: any) => {
      const tr = assetsByPid.get(b.m_PathID);
      return tr ? computeWorldMatrix(tr, cache, pose, assetsByPid) : new Float64Array(16);
    });

    const step = Math.max(1, Math.floor(numVerts / 150));
    const canSkin = worldMats.length > 0 && md.bindPoses.length > 0;
    const boneCount = Math.min(worldMats.length, md.bindPoses.length);
    const skinMats: Float64Array[] = [];
    if (canSkin) {
      for (let b = 0; b < boneCount; b++) {
        skinMats.push(mat4Mul(worldMats[b], md.bindPoses[b]));
      }
    }

    for (let i = 0; i < numVerts; i += step) {
      const vx = md.verts[i * 3 + 0];
      const vy = md.verts[i * 3 + 1];
      const vz = md.verts[i * 3 + 2];

      let ox = vx, oy = vy, oz = vz;
      if (skinMats.length > 0) {
        let totalW = 0;
        let sx = 0, sy = 0, sz = 0;
        for (let k = 0; k < 4; k++) {
          const w = md.weights[i * 4 + k];
          if (w <= 0) continue;
          const bIdx = md.indices[i * 4 + k];
          if (bIdx < 0 || bIdx >= skinMats.length) continue;
          const m = skinMats[bIdx];
          // Row-major matrix transform: translation is in m[3], m[7], m[11]
          sx += (m[0] * vx + m[1] * vy + m[2] * vz + m[3]) * w;
          sy += (m[4] * vx + m[5] * vy + m[6] * vz + m[7]) * w;
          sz += (m[8] * vx + m[9] * vy + m[10] * vz + m[11]) * w;
          totalW += w;
        }
        if (totalW > 0) {
          const inv = 1 / totalW;
          ox = sx * inv; oy = sy * inv; oz = sz * inv;
        }
      }

      if (ox < minX) minX = ox; if (ox > maxX) maxX = ox;
      if (oy < minY) minY = oy; if (oy > maxY) maxY = oy;
      if (oz < minZ) minZ = oz; if (oz > maxZ) maxZ = oz;
      sampled++;
    }
  }

  if (sampled === 0) return { dx: 0, dy: 0, dz: 0 };
  return { dx: maxX - minX, dy: maxY - minY, dz: maxZ - minZ };
}

function spanToViewAxes(span: { dx: number; dy: number; dz: number }): ViewAxes {
  return span.dx > span.dz * 2.2 && span.dy > span.dz * 1.2 ? 'xy' : 'zy';
}

function isBattleClipName(name: string): boolean {
  return /^(?:wait|attack|step_|damage|spell|guard|skill)(?:$|_|\d)/i.test(name.trim());
}

function inspectRootAnatomy(
  rootEntries: RenderEntry[],
  assetsByPid: Map<bigint, any>,
  rootName: string
) {
  const skipExact = new Set(['model', 'joint_all_Base', 'joint_all', 'joint_all_scale', 'joint_all_rot']);
  const headLeaves = new Set<string>();
  let rqCount = 0;
  let hasFacialBones = false;
  let hasTopFlipRig = false;
  let hasBattleStanceBones = false;

  for (const e of rootEntries) {
    for (const b of e.smrAsset?.data?.bones || []) {
      const tr = assetsByPid.get(b.m_PathID);
      if (!tr) continue;
      const full = fullPathOfTransform(tr, assetsByPid);
      const parts = full.split('/').filter(
        (p) => !skipExact.has(p) && !p.startsWith('chr_') && !p.startsWith('body_') && p !== rootName
      );
      if (parts[0] && /(?:hanten|reverse)$/i.test(parts[0])) {
        hasTopFlipRig = true;
      }
      const leaf = full.split('/').pop() || '';
      const low = leaf.toLowerCase();
      if (/_rq$/i.test(leaf)) rqCount++;
      if (/eye|brow|mouth|face|lip/.test(low)) hasFacialBones = true;
      if (/^joint_?hip_(?:wait|yoko)/i.test(low)) hasBattleStanceBones = true;
      if (
        /^j(?:oi)?nt?_?head(?:_[a-z0-9]+)?$/i.test(leaf) &&
        !/(?:ribbon|acce|tentacle|dress|hair|gear|ear|headdress)/i.test(low)
      ) {
        headLeaves.add(low);
      }
    }
  }

  return {
    isMultiRig: headLeaves.size >= 2 || rqCount >= 10,
    hasFacialBones,
    hasTopFlipRig,
    hasBattleStanceBones,
  };
}

function hasBattleTextureAtlas(textures: string[]): boolean {
  return textures.some((t) => {
    const low = t.toLowerCase();
    return /^\d{5,}/.test(low) && !low.startsWith('np_') && !low.includes('cutin');
  });
}

function formatClipRangeHint(matching: ClipSummary[]): string {
  if (matching.length === 0) return '0 clips';
  const dynamic = matching.filter((c) => c.motionStatus !== 'static_pose' && c.motionStatus !== 'no_root_curves');
  const pool = dynamic.length > 0 ? dynamic : matching;

  const taNums: number[] = [];
  for (const c of pool) {
    const m = c.name.match(/treasureArms(\d+)/i);
    if (m) taNums.push(Number(m[1]));
  }
  const uniqNums = Array.from(new Set(taNums)).sort((a, b) => a - b);

  if (uniqNums.length === 1) {
    const base = `ta${uniqNums[0]} (${matching.length})`;
    return dynamic.length === 0 ? `Static • ${base}` : base;
  }
  if (uniqNums.length >= 2) {
    let contiguous = true;
    for (let i = 1; i < uniqNums.length; i++) {
      if (uniqNums[i] !== uniqNums[i - 1] + 1) {
        contiguous = false;
        break;
      }
    }
    const range = contiguous || uniqNums.length <= 2
      ? `ta${uniqNums[0]}–${uniqNums[uniqNums.length - 1]}`
      : `ta${uniqNums[0]}..${uniqNums[uniqNums.length - 1]}`;
    const base = `${range} (${matching.length})`;
    return dynamic.length === 0 ? `Static • ${base}` : base;
  }

  if (dynamic.length === 0) return `Static (${matching.length})`;
  if (matching.length === 1) return matching[0].name;
  return `${matching.length} clips`;
}

function buildRootRoleAndLabel(
  ri: RootInfo,
  allWeapon: boolean
): { roleSummary: string; label: string } {
  const axesTag = ri.recommendedAxes.toUpperCase();
  const isReversed = ri.name.toLowerCase().includes('reverse');

  let baseRole = '';
  if (ri.isCutin) baseRole = 'Cut-in';
  else if (allWeapon) baseRole = 'Weapon';
  else if (ri.isCombatRig) baseRole = 'Combat';
  else if (ri.isMultiRig) baseRole = 'Multi-Rig';
  else if (isReversed) baseRole = 'Reversed';

  const roleSummary = [axesTag, baseRole, ri.hasHighResTex ? '4K' : ''].filter(Boolean).join(' ');
  const twinShort = ri.name.startsWith('model') && ri.twinRoot ? ri.twinRoot.replace(/^chr_/, '') : '';
  const texShort = ri.textures.length > 0 ? `${ri.textures[0]}${ri.textures.length > 1 ? '+' : ''}` : '';
  const details = [twinShort, roleSummary, ri.clipRangeHint || '', texShort].filter(Boolean).join(' • ');
  return {
    roleSummary,
    label: details ? `${ri.name} (${details})` : ri.name,
  };
}

export function analyzeRootInfos(bundle: PreparedBundleData): RootInfo[] {
  const { entries, rootCounts, assetsByPid, decodedTextures } = bundle;
  const cutinMeshKeys = new Set(
    entries
      .filter((e) => e.root.toLowerCase().includes('cutin'))
      .map((e) => `${e.meshName}_${e.bonesCount}`)
  );

  return Array.from(rootCounts.entries()).map(([rootName, count]) => {
    const rootEntries = entries.filter((e) => e.root === rootName);
    const isExplicitCutin = rootName.toLowerCase().includes('cutin');
    const twinIsExplicitCutin = rootEntries.some((e) => e.twinRoot?.toLowerCase().includes('cutin'));
    const isSameMeshAsCutin =
      rootEntries.length === 1 &&
      cutinMeshKeys.has(`${rootEntries[0].meshName}_${rootEntries[0].bonesCount}`);
    const isCutin = isExplicitCutin || twinIsExplicitCutin || isSameMeshAsCutin;

    const span = sampleRootSpan(rootEntries, assetsByPid);
    const recommendedAxes: ViewAxes = spanToViewAxes(span);

    const texSet = new Set<string>();
    let hasOwnMaterials = false;
    let twinRoot: string | undefined;

    for (const e of rootEntries) {
      if (e.ownTextures && e.ownTextures.length > 0) {
        hasOwnMaterials = true;
        for (const t of e.ownTextures) {
          if (!t.toLowerCase().includes('particle')) texSet.add(t);
        }
      } else if (e.inheritedSubmeshTexNames && e.inheritedSubmeshTexNames.length > 0) {
        for (const t of e.inheritedSubmeshTexNames) {
          if (t && !t.toLowerCase().includes('particle')) texSet.add(t);
        }
      }
      if (!twinRoot && e.twinRoot) twinRoot = e.twinRoot;
    }

    const textures = Array.from(texSet);
    const hasHighResTex = textures.some((t) => {
      const dt = decodedTextures.get(t.toLowerCase());
      return dt ? Math.max(dt.width, dt.height) >= 4096 : false;
    });

    const meshNames = Array.from(new Set(rootEntries.map((e) => e.meshName)));
    const hasWeapon = meshNames.some((m) => m.toLowerCase().includes('weapon'));
    const hasBody = meshNames.some((m) => m.toLowerCase().includes('body'));
    const hasWeaponAndBody = hasWeapon && hasBody;
    const allWeapon = meshNames.length > 0 && meshNames.every((m) => m.toLowerCase().includes('weapon'));
    const anatomy = inspectRootAnatomy(rootEntries, assetsByPid, rootName);
    const boneBranches = discoverBoneBranchesFromSmrs(
      rootEntries.map((e) => e.smrAsset),
      assetsByPid,
      rootName
    );

    const hasBattleTex = hasBattleTextureAtlas(textures);
    let isCombatRig = false;
    let combatReason: string | undefined;
    if (!isCutin && recommendedAxes !== 'xy' && !allWeapon) {
      if (hasBattleTex) {
        isCombatRig = true;
        combatReason = 'Battle texture sheet';
      } else if (anatomy.hasBattleStanceBones || anatomy.hasTopFlipRig) {
        isCombatRig = true;
        combatReason = 'Battle stance/flip rig';
      } else if (hasWeaponAndBody) {
        isCombatRig = true;
        combatReason = 'Body + Weapon rig';
      }
    }

    const ri: RootInfo = {
      name: rootName,
      count,
      label: rootName,
      isCutin,
      recommendedAxes,
      textures,
      hasOwnMaterials,
      twinRoot,
      meshNames,
      hasWeaponAndBody,
      isMultiRig: anatomy.isMultiRig,
      hasFacialBones: anatomy.hasFacialBones,
      hasHighResTex,
      boneBranches,
      isCombatRig,
      combatReason,
    };

    const built = buildRootRoleAndLabel(ri, allWeapon);
    ri.roleSummary = built.roleSummary;
    ri.label = built.label;
    return ri;
  });
}

function measureCandidateMotion(
  clip: any,
  totalFrames: number,
  pathMap: Map<number, string>,
  weaponBonePaths: Set<string>,
  bodyBonePaths: Set<string>
): {
  movingBones: number;
  bodyMoving: number;
  weaponMoving: number;
  hasFacialMotion: boolean;
  posTravel: number;
  rotSumDeg: number;
} {
  if (totalFrames <= 1) {
    return { movingBones: 0, bodyMoving: 0, weaponMoving: 0, hasFacialMotion: false, posTravel: 0, rotSumDeg: 0 };
  }

  const sampleIndices = totalFrames > 4
    ? [0, Math.floor(totalFrames * 0.25), Math.floor(totalFrames * 0.5), Math.floor(totalFrames * 0.75), totalFrames - 1]
    : [0, totalFrames - 1];

  const poses = sampleIndices.map((f) => buildAnimPose(clip, pathMap, f, null));
  const movingSet = new Set<string>();
  const bodyMovingSet = new Set<string>();
  const weaponMovingSet = new Set<string>();
  let hasFacialMotion = false;
  let posTravel = 0;
  let rotSumDeg = 0;

  for (let s = 1; s < poses.length; s++) {
    const prev = poses[s - 1];
    const cur = poses[s];
    let maxStepPos = 0;
    let maxStepRot = 0;

    for (const [bPath, v] of cur) {
      const pv = prev.get(bPath);
      if (!pv) continue;

      let moved = false;
      if (v.pos && pv.pos) {
        const dp = Math.hypot(v.pos[0] - pv.pos[0], v.pos[1] - pv.pos[1], v.pos[2] - pv.pos[2]);
        if (dp > 1e-3) {
          moved = true;
          if (dp > maxStepPos) maxStepPos = dp;
        }
      }
      if (v.rot && pv.rot) {
        const dot = Math.min(
          1,
          Math.abs(v.rot[0] * pv.rot[0] + v.rot[1] * pv.rot[1] + v.rot[2] * pv.rot[2] + v.rot[3] * pv.rot[3])
        );
        const angDeg = 2 * Math.acos(dot) * (180 / Math.PI);
        if (angDeg > 0.2) {
          moved = true;
          if (angDeg > maxStepRot) maxStepRot = angDeg;
        }
      }
      if (!moved && v.scale && pv.scale) {
        const ds = Math.abs(v.scale[0] - pv.scale[0]) + Math.abs(v.scale[1] - pv.scale[1]) + Math.abs(v.scale[2] - pv.scale[2]);
        if (ds > 1e-3) moved = true;
      }

      if (moved) {
        movingSet.add(bPath);
        const low = bPath.toLowerCase();
        if (low.includes('eye') || low.includes('brow') || low.includes('mouth') || low.includes('face')) {
          hasFacialMotion = true;
        }
        if (weaponBonePaths.has(bPath) && !bodyBonePaths.has(bPath)) {
          weaponMovingSet.add(bPath);
        } else if (bodyBonePaths.has(bPath)) {
          bodyMovingSet.add(bPath);
        } else if (low.includes('weapon') || low.includes('sword') || low.includes('boardside')) {
          weaponMovingSet.add(bPath);
        } else {
          bodyMovingSet.add(bPath);
        }
      }
    }
    posTravel += maxStepPos;
    rotSumDeg += maxStepRot;
  }

  return {
    movingBones: movingSet.size,
    bodyMoving: bodyMovingSet.size,
    weaponMoving: weaponMovingSet.size,
    hasFacialMotion,
    posTravel,
    rotSumDeg,
  };
}

export function analyzeClipSummaries(bundle: PreparedBundleData, rootInfos: RootInfo[]): ClipSummary[] {
  const { entries, clips, rootCounts, pathMap, assetsByPid } = bundle;

  // Build CRC maps per root + weapon/body bone path sets
  const rootCRCs = new Map<string, Set<number>>();
  const weaponBonePaths = new Set<string>();
  const bodyBonePaths = new Set<string>();

  for (const [rootName] of rootCounts) {
    const set = new Set<number>();
    const rEntries = entries.filter((e) => e.root === rootName);
    for (const e of rEntries) {
      const isWeaponEntry = e.meshName.toLowerCase().includes('weapon');
      const isBodyEntry = e.meshName.toLowerCase().includes('body');
      const bones = [...(e.smrAsset?.data?.bones || [])];
      if (e.smrAsset?.data?.rootBone?.m_PathID) bones.push(e.smrAsset.data.rootBone);

      for (const b of bones) {
        const tr = assetsByPid.get(b.m_PathID);
        if (!tr) continue;
        const full = fullPathOfTransform(tr, assetsByPid);
        const rel = full.includes('/') ? full.slice(full.indexOf('/') + 1) : full;
        set.add(crc32(rel));
        set.add(crc32(full));
        if (isWeaponEntry) weaponBonePaths.add(rel);
        if (isBodyEntry) bodyBonePaths.add(rel);
      }
    }
    rootCRCs.set(rootName, set);
  }

  const rootInfoMap = new Map<string, RootInfo>(rootInfos.map((ri) => [ri.name, ri]));

  // Deduplicate unique clip names with natural sorting (treasureArms first, numeric)
  const uniqueClipNames = Array.from(new Set(clips.map((c: any) => c.name as string)));
  uniqueClipNames.sort((a, b) => {
    const aIsTreasure = a.toLowerCase().includes('treasurearms');
    const bIsTreasure = b.toLowerCase().includes('treasurearms');
    if (aIsTreasure && !bIsTreasure) return -1;
    if (!aIsTreasure && bIsTreasure) return 1;
    return a.localeCompare(b, undefined, { numeric: true });
  });

  return uniqueClipNames.map((name) => {
    const candidates = clips.filter((c: any) => c.name.toLowerCase() === name.toLowerCase());
    const matchedRootsSet = new Set<string>();
    const rootBestScore = new Map<string, number>();

    let bestTiming = extractClipTiming(candidates[0]);
    let isCutin = false;
    let maxMoving = 0;
    let maxBodyMoving = 0;
    let maxWeaponMoving = 0;
    let anyFacialMotion = false;
    let maxPosTravel = 0;
    let maxRotSum = 0;

    for (const c of candidates) {
      const timing = extractClipTiming(c);
      if (timing.totalFrames > bestTiming.totalFrames) bestTiming = timing;

      const bindings = c.data?.clipBindingConstant?.genericBindings || [];
      const candScores: { root: string; mc: number }[] = [];
      let candMax = 0;

      for (const [rName, crcSet] of rootCRCs) {
        if (crcSet.size === 0) continue;
        let mc = 0;
        for (const b of bindings) {
          if (crcSet.has(Number(b.path))) mc++;
        }
        const uniqueBones = Math.max(1, crcSet.size / 2);
        const minThreshold = uniqueBones <= 6 ? 1 : Math.min(4, Math.ceil(uniqueBones * 0.15));
        if (mc >= minThreshold) {
          candScores.push({ root: rName, mc });
          if (mc > candMax) candMax = mc;
        }
      }

      // Only attribute candidate to roots that actually match at least 40% of this candidate's best root score
      for (const { root, mc } of candScores) {
        if (mc >= Math.max(1, candMax * 0.4)) {
          matchedRootsSet.add(root);
          const prev = rootBestScore.get(root) || 0;
          if (mc > prev) rootBestScore.set(root, mc);
          if (rootInfoMap.get(root)?.isCutin) isCutin = true;
        }
      }

      const motion = measureCandidateMotion(c, timing.totalFrames, pathMap, weaponBonePaths, bodyBonePaths);
      if (motion.movingBones > maxMoving) {
        maxMoving = motion.movingBones;
        maxBodyMoving = motion.bodyMoving;
        maxWeaponMoving = motion.weaponMoving;
      } else {
        maxBodyMoving = Math.max(maxBodyMoving, motion.bodyMoving);
        maxWeaponMoving = Math.max(maxWeaponMoving, motion.weaponMoving);
      }
      if (motion.hasFacialMotion) anyFacialMotion = true;
      if (motion.posTravel > maxPosTravel) maxPosTravel = motion.posTravel;
      if (motion.rotSumDeg > maxRotSum) maxRotSum = motion.rotSumDeg;
    }

    const targetRoots = Array.from(matchedRootsSet);
    // Pick a representative non-proxy target root first if available
    const preferredOrder = [...targetRoots].sort((a, b) => {
      const aScore = (rootBestScore.get(a) || 0) + (a.startsWith('model') ? 0 : 0.5);
      const bScore = (rootBestScore.get(b) || 0) + (b.startsWith('model') ? 0 : 0.5);
      return bScore - aScore;
    });
    const primaryTargetRoot = preferredOrder[0];

    let motionStatus: ClipMotionStatus = 'dynamic';
    let activityLabel = '';

    const battleClip = isBattleClipName(name);
    if (targetRoots.length === 0) {
      motionStatus = 'no_root_curves';
      activityLabel = maxMoving > 0 ? 'FX/Camera Only • No Model' : 'Static • No Model Curves';
    } else if (maxMoving === 0) {
      motionStatus = 'static_pose';
      activityLabel = battleClip ? 'Battle Pose' : 'Static Pose';
    } else if (maxMoving <= 2 && maxPosTravel < 0.05 && maxRotSum < 10) {
      motionStatus = 'subtle';
      activityLabel = battleClip ? 'Battle Idle' : 'Minimal Motion';
    } else {
      motionStatus = 'dynamic';
      if (isCutin && anyFacialMotion) {
        activityLabel = 'Cut-in Facial';
      } else if (maxBodyMoving === 0 && maxWeaponMoving > 0) {
        activityLabel = 'Weapon Only';
      } else if (maxPosTravel >= 25) {
        activityLabel = `${battleClip ? 'Battle ' : ''}Dash Δ${Math.round(maxPosTravel)}m`;
      } else if (maxPosTravel >= 3) {
        activityLabel = `${battleClip ? 'Battle ' : ''}Move Δ${Math.round(maxPosTravel)}m`;
      } else if (maxRotSum >= 120) {
        activityLabel = `${battleClip ? 'Battle ' : ''}Action (${maxMoving}b)`;
      } else {
        activityLabel = battleClip
          ? (name.toLowerCase().startsWith('wait') ? `Battle Idle (${maxMoving}b)` : `Battle Motion (${maxMoving}b)`)
          : `In-Place (${maxMoving}b)`;
      }
    }

    // Build clean concise target tag for dropdown (deduplicating proxy `model*` against named twin)
    const namedTargets = new Set<string>();
    const hasCutinTarget = targetRoots.some((r) => rootInfoMap.get(r)?.isCutin);
    const hasNonCutinTarget = targetRoots.some((r) => {
      const ri = rootInfoMap.get(r);
      return ri && !ri.isCutin;
    });

    for (const r of targetRoots) {
      const ri = rootInfoMap.get(r);
      if (r.startsWith('model') && ri?.twinRoot && targetRoots.includes(ri.twinRoot)) {
        continue;
      }
      namedTargets.add(ri?.isCutin ? 'Cut-in' : r.replace(/^chr_/, ''));
    }

    let targetTag = '';
    if (hasCutinTarget && hasNonCutinTarget && namedTargets.size > 1) {
      targetTag = 'Cut-in / Combat';
    } else if (namedTargets.size > 0) {
      targetTag = Array.from(namedTargets).slice(0, 2).join('/');
    }

    const framesTag = bestTiming.totalFrames > 0 ? `${bestTiming.totalFrames}f` : '';
    let label = name;
    if (motionStatus === 'no_root_curves') {
      label = `${name} (${activityLabel}${framesTag ? ` • ${framesTag}` : ''})`;
    } else if (motionStatus === 'static_pose') {
      label = `${name} (${[targetTag, activityLabel, framesTag].filter(Boolean).join(' • ')})`;
    } else {
      const showTarget = targetTag && rootCounts.size > 1 ? targetTag : '';
      const details = [showTarget, activityLabel, framesTag].filter(Boolean).join(' • ');
      label = details ? `${name} (${details})` : name;
    }

    return {
      name,
      label,
      duration: bestTiming.duration,
      totalFrames: bestTiming.totalFrames,
      sampleRate: bestTiming.sampleRate,
      targetRoots,
      primaryTargetRoot,
      isCutin,
      motionStatus,
      movingBones: maxMoving,
      posTravel: maxPosTravel,
      rotSumDeg: maxRotSum,
      bodyMoving: maxBodyMoving,
      weaponMoving: maxWeaponMoving,
      activityLabel,
    };
  });
}

export function enrichPreparedBundleMetadata(bundle: PreparedBundleData): PreparedBundleData {
  const rootInfos = analyzeRootInfos(bundle);
  const clipSummaries = analyzeClipSummaries(bundle, rootInfos);

  for (const ri of rootInfos) {
    const matching = clipSummaries.filter((cs) => cs.targetRoots.includes(ri.name));
    const dynamic = matching.filter(
      (c) => c.motionStatus !== 'static_pose' && c.motionStatus !== 'no_root_curves'
    );
    ri.matchingClipCount = matching.length;
    ri.dynamicClipCount = dynamic.length;
    ri.primaryClips = (dynamic.length > 0 ? dynamic : matching).map((c) => c.name);
    ri.clipRangeHint = formatClipRangeHint(matching);

    const allWeapon = ri.meshNames.length > 0 && ri.meshNames.every((m) => m.toLowerCase().includes('weapon'));
    const rootEntries = bundle.entries.filter((e) => e.root === ri.name);
    const restSpan = sampleRootSpan(rootEntries, bundle.assetsByPid);
    if (Math.max(restSpan.dx, restSpan.dy, restSpan.dz) < 0.5 && ri.primaryClips.length > 0) {
      const clipObj = bundle.clips.find(
        (c: any) => c.name.toLowerCase() === ri.primaryClips![0].toLowerCase()
      );
      if (clipObj) {
        const pose0 = buildAnimPose(clipObj, bundle.pathMap, 0, null);
        const span0 = sampleRootSpan(rootEntries, bundle.assetsByPid, pose0);
        if (Math.max(span0.dx, span0.dy, span0.dz) >= 0.5) {
          ri.recommendedAxes = spanToViewAxes(span0);
        }
      }
    }

    const hasRootBattleClips = matching.some((c) => isBattleClipName(c.name));
    if (hasRootBattleClips && !ri.isCutin && !allWeapon) {
      ri.isCombatRig = true;
      ri.combatReason = 'Battle animation clips';
    } else if (ri.recommendedAxes === 'xy' && !hasBattleTextureAtlas(ri.textures)) {
      ri.isCombatRig = false;
      ri.combatReason = undefined;
    }

    const rebuilt = buildRootRoleAndLabel(ri, allWeapon);
    ri.roleSummary = rebuilt.roleSummary;
    ri.label = rebuilt.label;
  }

  const hasBattleClips = bundle.clips.some((c: any) => isBattleClipName(c.name || ''));
  bundle.hasBattleClips = hasBattleClips;
  if (hasBattleClips) {
    bundle.bundleType = 'combat_file';
    bundle.bundleTypeLabel = 'Combat / Battle File';
  } else if (rootInfos.some((ri) => ri.isCombatRig)) {
    bundle.bundleType = 'np_with_combat';
    bundle.bundleTypeLabel = 'NP Animation (includes Combat Rig)';
  } else {
    bundle.bundleType = 'np_only';
    bundle.bundleTypeLabel = 'NP Animation File';
  }

  bundle.rootInfos = rootInfos;
  bundle.clipSummaries = clipSummaries;
  return bundle;
}
