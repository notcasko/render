import { AnimPose, GifCenter, LogCallback, MeshData, PartMeta, Quat, RenderBatch, RenderEntry, Tri, Vec3 } from './types';
import { mat4Mul, trs } from './math';
import { fullPathOfTransform, DecodedTexture, resolveEntrySubmeshTexture } from './unityBundle';

export function localTrs(
  tr: any,
  pose: AnimPose | null,
  byId: Map<bigint, any>,
  relPathCache?: Map<bigint, string>
): { pos: Vec3; rot: Quat; scale: Vec3 } {
  const lp = tr.data.localPosition || { x: 0, y: 0, z: 0 };
  const lr = tr.data.localRotation || { x: 0, y: 0, z: 0, w: 1 };
  const ls = tr.data.localScale || { x: 1, y: 1, z: 1 };

  let pos: Vec3 = [Number(lp.x), Number(lp.y), Number(lp.z)];
  let rot: Quat = [Number(lr.x), Number(lr.y), Number(lr.z), Number(lr.w)];
  let scale: Vec3 = [Number(ls.x), Number(ls.y), Number(ls.z)];

  if (!pose) return { pos, rot, scale };

  let rel: string;
  if (relPathCache) {
    let cached = relPathCache.get(tr.pathId);
    if (cached === undefined) {
      const p = fullPathOfTransform(tr, byId);
      cached = p.includes('/') ? p.slice(p.indexOf('/') + 1) : p;
      relPathCache.set(tr.pathId, cached);
    }
    rel = cached;
  } else {
    const p = fullPathOfTransform(tr, byId);
    rel = p.includes('/') ? p.slice(p.indexOf('/') + 1) : p;
  }

  const over = pose.get(rel);
  if (over) {
    if (over.pos) pos = over.pos;
    if (over.rot) rot = over.rot;
    if (over.scale) scale = over.scale;
  }
  return { pos, rot, scale };
}

export function computeWorldMatrix(
  tr: any,
  cache: Map<bigint, Float64Array>,
  pose: AnimPose | null,
  byId: Map<bigint, any>,
  relPathCache?: Map<bigint, string>
): Float64Array {
  const key = tr.pathId;
  const cached = cache.get(key);
  if (cached) return cached;

  const { pos, rot, scale } = localTrs(tr, pose, byId, relPathCache);
  const local = trs(pos, rot, scale);

  const fatherPid = tr.data?.father?.m_PathID;
  const parent = fatherPid ? byId.get(fatherPid) : null;

  let world: Float64Array;
  if (!parent) {
    world = local;
  } else {
    const parentWorld = computeWorldMatrix(parent, cache, pose, byId, relPathCache);
    world = mat4Mul(parentWorld, local);
  }
  cache.set(key, world);
  return world;
}

export function parseMeshData(meshAsset: any): MeshData {
  const d = meshAsset.data;
  const numVerts = d.vertexCount;
  const verts = new Float32Array(d.vertices || []);
  const uvs = d.uv?.[0] ? new Float32Array(d.uv[0]) : new Float32Array(numVerts * 2);

  const weights = new Float32Array(numVerts * 4);
  const indices = new Int32Array(numVerts * 4);
  const skins = d.skin || [];

  for (let i = 0; i < numVerts; i++) {
    if (i < skins.length) {
      const s = skins[i];
      const w0 = s.weight[0] ?? 0;
      const w1 = s.weight[1] ?? 0;
      const w2 = s.weight[2] ?? 0;
      const w3 = s.weight[3] ?? 0;
      if (w0 + w1 + w2 + w3 === 0) {
        // Rigid 1-bone binding where BlendWeights stream was omitted (implicit weight 1.0 on boneIndex[0])
        weights[i * 4] = 1.0;
        indices[i * 4] = s.boneIndex[0] ?? 0;
      } else {
        weights[i * 4 + 0] = w0;
        weights[i * 4 + 1] = w1;
        weights[i * 4 + 2] = w2;
        weights[i * 4 + 3] = w3;
        indices[i * 4 + 0] = s.boneIndex[0] ?? 0;
        indices[i * 4 + 1] = s.boneIndex[1] ?? 0;
        indices[i * 4 + 2] = s.boneIndex[2] ?? 0;
        indices[i * 4 + 3] = s.boneIndex[3] ?? 0;
      }
    } else {
      weights[i * 4] = 1.0;
    }
  }

  // Collect all submesh triangle lists and flattened tris
  const submeshTris: Tri[][] = [];
  const tris: Tri[] = [];
  if (d.indices && Array.isArray(d.indices)) {
    for (let subIdx = 0; subIdx < d.indices.length; subIdx++) {
      const idxBuf = d.indices[subIdx];
      const curSubTris: Tri[] = [];
      if (idxBuf) {
        for (let i = 0; i < idxBuf.length; i += 3) {
          const tri: Tri = [idxBuf[i], idxBuf[i + 1], idxBuf[i + 2]];
          curSubTris.push(tri);
          tris.push(tri);
        }
      }
      submeshTris.push(curSubTris);
    }
  }

  // Bind poses
  const rawBp = d.bindPose || [];
  const bindPoses = rawBp.map((bp: any) => {
    const m = new Float64Array(16);
    m[0] = bp.e00; m[1] = bp.e01; m[2] = bp.e02; m[3] = bp.e03;
    m[4] = bp.e10; m[5] = bp.e11; m[6] = bp.e12; m[7] = bp.e13;
    m[8] = bp.e20; m[9] = bp.e21; m[10] = bp.e22; m[11] = bp.e23;
    m[12] = bp.e30; m[13] = bp.e31; m[14] = bp.e32; m[15] = bp.e33;
    return m;
  });

  return { verts, uvs, weights, indices, tris, submeshTris, bindPoses };
}

export function skinMesh(
  meshData: MeshData,
  worldMats: Float64Array[],
  bindPoses: Float64Array[]
): Float64Array {
  const numVerts = meshData.verts.length / 3;
  const boneCount = Math.min(worldMats.length, bindPoses.length);
  if (boneCount <= 0) {
    const out = new Float64Array(numVerts * 3);
    for (let i = 0; i < numVerts * 3; i++) out[i] = meshData.verts[i];
    return out;
  }

  const skinMats: Float64Array[] = new Array(boneCount);
  for (let b = 0; b < boneCount; b++) {
    skinMats[b] = mat4Mul(worldMats[b], bindPoses[b]);
  }

  const outV = new Float64Array(numVerts * 3);
  const rawV = meshData.verts;
  const weights = meshData.weights;
  const indices = meshData.indices;

  for (let i = 0; i < numVerts; i++) {
    const vx = rawV[i * 3 + 0];
    const vy = rawV[i * 3 + 1];
    const vz = rawV[i * 3 + 2];

    let totalW = 0.0;
    let ox = 0.0;
    let oy = 0.0;
    let oz = 0.0;

    for (let k = 0; k < 4; k++) {
      const w = weights[i * 4 + k];
      const idx = indices[i * 4 + k];
      if (w > 1e-6 && idx >= 0 && idx < boneCount) {
        const sm = skinMats[idx];
        const tx = sm[0] * vx + sm[1] * vy + sm[2] * vz + sm[3];
        const ty = sm[4] * vx + sm[5] * vy + sm[6] * vz + sm[7];
        const tz = sm[8] * vx + sm[9] * vy + sm[10] * vz + sm[11];
        ox += w * tx;
        oy += w * ty;
        oz += w * tz;
        totalW += w;
      }
    }

    if (totalW > 1e-6) {
      outV[i * 3 + 0] = ox / totalW;
      outV[i * 3 + 1] = oy / totalW;
      outV[i * 3 + 2] = oz / totalW;
    } else {
      outV[i * 3 + 0] = vx;
      outV[i * 3 + 1] = vy;
      outV[i * 3 + 2] = vz;
    }
  }

  return outV;
}

export function yawRotateVerts(
  verts: Float64Array,
  degrees: number
): Float64Array {
  if (Math.abs(degrees) < 1e-9) return verts;
  const n = verts.length / 3;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = verts[i * 3 + 0], z = verts[i * 3 + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = 0.5 * (minX + maxX);
  const cz = 0.5 * (minZ + maxZ);

  const theta = (degrees * Math.PI) / 180.0;
  const c = Math.cos(theta);
  const s = Math.sin(theta);

  const out = new Float64Array(verts.length);
  for (let i = 0; i < n; i++) {
    const x = verts[i * 3 + 0] - cx;
    const y = verts[i * 3 + 1];
    const z = verts[i * 3 + 2] - cz;
    out[i * 3 + 0] = x * c + z * s + cx;
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = -x * s + z * c + cz;
  }
  return out;
}

export function applyViewTransform(
  verts: Float64Array,
  yawDeg: number = 0.0,
  mirror: boolean = false
): Float64Array {
  let out = yawRotateVerts(verts, yawDeg);
  if (mirror) {
    // Mirror across a fixed Z=0 plane instead of per-frame (minZ + maxZ),
    // which otherwise shifts every frame horizontally whenever mesh width changes.
    const mirrored = new Float64Array(out.length);
    for (let i = 0; i < out.length; i += 3) {
      mirrored[i + 0] = out[i + 0];
      mirrored[i + 1] = out[i + 1];
      mirrored[i + 2] = -out[i + 2];
    }
    out = mirrored;
  }
  return out;
}

export function applyAnchor(verts: Float64Array, anchor: Vec3): Float64Array {
  if (anchor[0] === 0 && anchor[1] === 0 && anchor[2] === 0) return verts;
  const out = new Float64Array(verts.length);
  const n = verts.length / 3;
  for (let i = 0; i < n; i++) {
    out[i * 3 + 0] = verts[i * 3 + 0] - anchor[0];
    out[i * 3 + 1] = verts[i * 3 + 1] - anchor[1];
    out[i * 3 + 2] = verts[i * 3 + 2] - anchor[2];
  }
  return out;
}

export function recenterGeometry(
  allV: Float64Array,
  partMeta: PartMeta[],
  mode: GifCenter = 'none'
): { renderV: Float64Array; cameraV: Float64Array; anchor: Vec3 } {
  if (mode === 'none') {
    return { renderV: allV, cameraV: allV, anchor: [0, 0, 0] };
  }
  // For body recentering, find body parts
  const n = allV.length / 3;
  let sumX = 0, sumY = 0, sumZ = 0, count = 0;
  for (const part of partMeta) {
    if (mode === 'body' && part.base !== 'body') continue;
    for (let i = part.start; i < part.end; i++) {
      sumX += allV[i * 3 + 0];
      sumY += allV[i * 3 + 1];
      sumZ += allV[i * 3 + 2];
      count++;
    }
  }

  if (count === 0) {
    count = n;
    for (let i = 0; i < n; i++) {
      sumX += allV[i * 3 + 0];
      sumY += allV[i * 3 + 1];
      sumZ += allV[i * 3 + 2];
    }
  }

  const anchor: Vec3 = [sumX / count, sumY / count, sumZ / count];
  const renderV = applyAnchor(allV, anchor);
  return { renderV, cameraV: renderV, anchor };
}

export function filterMeshDataByBones(
  meshData: MeshData,
  smr: any,
  byId: Map<bigint, any>,
  includeBones: string[] = [],
  excludeBones: string[] = [],
  excludedTriangles?: Set<number> | null
): MeshData {
  const incNeedles = (includeBones || []).map((s) => s.toLowerCase().trim()).filter(Boolean);
  const excNeedles = (excludeBones || []).map((s) => s.toLowerCase().trim()).filter(Boolean);

  if (incNeedles.length === 0 && excNeedles.length === 0 && (!excludedTriangles || excludedTriangles.size === 0)) {
    return meshData;
  }

  const bones: any[] = smr.data?.bones || [];
  const boneNames: string[] = [];
  const bonePaths: string[] = [];

  for (const bRef of bones) {
    const tr = byId.get(bRef.m_PathID);
    if (!tr) {
      boneNames.push('');
      bonePaths.push('');
      continue;
    }
    const goPid = tr.data?.gameObject?.m_PathID;
    const go = goPid ? byId.get(goPid) : null;
    boneNames.push(go ? (go.name || '').toLowerCase() : '');
    bonePaths.push(fullPathOfTransform(tr, byId).toLowerCase());
  }

  function boneMatches(bIdx: number, needles: string[]): boolean {
    if (bIdx < 0 || bIdx >= boneNames.length) return false;
    const bName = boneNames[bIdx];
    const bPath = bonePaths[bIdx];
    return needles.some((n) => {
      if (bName.includes(n) || bPath.includes(n)) return true;
      if ((n === 'robot' || n === 'joint_robot_root') && (bName.includes('boardside') || bPath.includes('boardside'))) {
        return true;
      }
      return false;
    });
  }

  const subLists = meshData.submeshTris && meshData.submeshTris.length > 0
    ? meshData.submeshTris
    : [meshData.tris];

  const newSubmeshTris: Tri[][] = [];
  const survivingTrisArray: Tri[] = [];
  let triGlobalIdx = 0;

  for (const sub of subLists) {
    const survivingSub: Tri[] = [];
    for (const tri of sub) {
      const curTriIdx = triGlobalIdx++;

      // Check if this triangle is excluded via island / texture part exclusion
      if (excludedTriangles && excludedTriangles.has(curTriIdx)) {
        continue;
      }

      if (excNeedles.length > 0 || incNeedles.length > 0) {
        let triTotalW = 0;
        let triExcW = 0;
        let triIncW = 0;

        for (const v of tri) {
          for (let k = 0; k < 4; k++) {
            const w = meshData.weights[v * 4 + k];
            if (w <= 0.0001) continue;
            const bIdx = meshData.indices[v * 4 + k];
            triTotalW += w;
            if (excNeedles.length > 0 && boneMatches(bIdx, excNeedles)) {
              triExcW += w;
            }
            if (incNeedles.length > 0 && boneMatches(bIdx, incNeedles)) {
              triIncW += w;
            }
          }
        }

        // Evaluate symmetric majority bone-weight ownership so tiny skin-paint bleeds (e.g. 0.002)
        // don't cause Solo and Hide-all-others to diverge on the same triangle.
        if (excNeedles.length > 0 && triTotalW > 0 && triExcW >= triTotalW * 0.5) {
          continue;
        }
        if (incNeedles.length > 0 && (triTotalW <= 0 || triIncW <= triTotalW * 0.5)) {
          continue;
        }
      }

      survivingSub.push(tri);
      survivingTrisArray.push(tri);
    }
    newSubmeshTris.push(survivingSub);
  }

  if (survivingTrisArray.length === 0) {
    return {
      verts: new Float32Array(0),
      uvs: new Float32Array(0),
      weights: new Float32Array(0),
      indices: new Int32Array(0),
      tris: [],
      submeshTris: newSubmeshTris,
      bindPoses: meshData.bindPoses,
    };
  }

  // Re-index vertices to only keep used ones (matching python fgo_render_refactored)
  const usedVertsSet = new Set<number>();
  for (const tri of survivingTrisArray) {
    usedVertsSet.add(tri[0]);
    usedVertsSet.add(tri[1]);
    usedVertsSet.add(tri[2]);
  }
  const usedVerts = Array.from(usedVertsSet).sort((a, b) => a - b);
  const oldToNew = new Map<number, number>();
  for (let newIdx = 0; newIdx < usedVerts.length; newIdx++) {
    oldToNew.set(usedVerts[newIdx], newIdx);
  }

  const numNewVerts = usedVerts.length;
  const newVerts = new Float32Array(numNewVerts * 3);
  const newUvs = new Float32Array(numNewVerts * 2);
  const newWeights = new Float32Array(numNewVerts * 4);
  const newIndices = new Int32Array(numNewVerts * 4);

  for (let newIdx = 0; newIdx < numNewVerts; newIdx++) {
    const oldIdx = usedVerts[newIdx];
    newVerts[newIdx * 3 + 0] = meshData.verts[oldIdx * 3 + 0];
    newVerts[newIdx * 3 + 1] = meshData.verts[oldIdx * 3 + 1];
    newVerts[newIdx * 3 + 2] = meshData.verts[oldIdx * 3 + 2];
    newUvs[newIdx * 2 + 0] = meshData.uvs[oldIdx * 2 + 0];
    newUvs[newIdx * 2 + 1] = meshData.uvs[oldIdx * 2 + 1];
    for (let k = 0; k < 4; k++) {
      newWeights[newIdx * 4 + k] = meshData.weights[oldIdx * 4 + k];
      newIndices[newIdx * 4 + k] = meshData.indices[oldIdx * 4 + k];
    }
  }

  const reindexedSubmeshTris: Tri[][] = newSubmeshTris.map((sub) =>
    sub.map(([a, b, c]) => [oldToNew.get(a)!, oldToNew.get(b)!, oldToNew.get(c)!])
  );
  const reindexedCombinedTris: Tri[] = survivingTrisArray.map(([a, b, c]) => [
    oldToNew.get(a)!,
    oldToNew.get(b)!,
    oldToNew.get(c)!,
  ]);

  return {
    verts: newVerts,
    uvs: newUvs,
    weights: newWeights,
    indices: newIndices,
    tris: reindexedCombinedTris,
    submeshTris: reindexedSubmeshTris,
    bindPoses: meshData.bindPoses,
  };
}

export interface PreparedEntryGeometry {
  entryIndex: number;
  meshData: MeshData;
  boneTransforms: any[];
  vertCount: number;
}

export interface PreparedSceneGeometry {
  entries: PreparedEntryGeometry[];
  allUvs: Float32Array;
  batches: RenderBatch[];
  partMeta: PartMeta[];
  totalVerts: number;
  byId: Map<bigint, any>;
  relPathCache: Map<bigint, string>;
}

export function prepareSceneGeometry(
  chosenEntries: RenderEntry[],
  fallbackTex: DecodedTexture,
  decodedTextures: Map<string, DecodedTexture>,
  byId: Map<bigint, any>,
  includeBones: string[] = [],
  excludeBones: string[] = [],
  excludedTrianglesByEntry?: Map<number, Set<number>> | null,
  log?: LogCallback,
  skipTwinTextureInheritance: boolean = false
): PreparedSceneGeometry {
  const preparedEntries: PreparedEntryGeometry[] = [];
  const allUvsList: Float32Array[] = [];
  const batches: RenderBatch[] = [];
  const partMeta: PartMeta[] = [];
  const relPathCache = new Map<bigint, string>();
  let offset = 0;

  for (const entry of chosenEntries) {
    const smr = entry.smrAsset;
    const mesh = entry.meshAsset;
    const rawMeshData = parseMeshData(mesh);
    if (rawMeshData.verts.length === 0) continue;

    const excludedTris = excludedTrianglesByEntry?.get(entry.index) || null;
    const meshData = filterMeshDataByBones(rawMeshData, smr, byId, includeBones, excludeBones, excludedTris);
    if (meshData.verts.length === 0 || meshData.tris.length === 0) continue;

    const bones: any[] = smr.data.bones || [];
    const boneTransforms = bones.map((b: any) => byId.get(b.m_PathID) || null);
    const vCount = meshData.verts.length / 3;

    preparedEntries.push({
      entryIndex: entry.index,
      meshData,
      boneTransforms,
      vertCount: vCount,
    });
    allUvsList.push(meshData.uvs);

    const subLists = meshData.submeshTris && meshData.submeshTris.length > 0
      ? meshData.submeshTris
      : [meshData.tris];

    let firstTriangle = 0;
    for (let subIdx = 0; subIdx < subLists.length; subIdx++) {
      const subTris = subLists[subIdx];
      if (subTris.length === 0) continue;
      const reindexedTris: Tri[] = subTris.map(([a, b, c]) => [a + offset, b + offset, c + offset]);

      const resolved = resolveEntrySubmeshTexture(
        entry,
        subIdx,
        fallbackTex,
        decodedTextures,
        byId,
        skipTwinTextureInheritance
      );

      batches.push({
        entryIndex: entry.index,
        firstTriangle,
        tris: reindexedTris,
        texRgba: resolved.texture.rgba,
        texWidth: resolved.texture.width,
        texHeight: resolved.texture.height,
        label: resolved.label,
        materialPid: (smr.data.materials?.[subIdx] ?? smr.data.materials?.[0])?.m_PathID,
        sortingOrder: smr.data.sortingOrder ?? 0,
      });
      firstTriangle += subTris.length;
    }

    partMeta.push({
      base: entry.base,
      meshName: entry.meshName,
      fullPath: entry.fullPath,
      start: offset,
      end: offset + vCount,
    });
    offset += vCount;
  }

  if (preparedEntries.length === 0) {
    throw new Error('No meshes rendered (all entries filtered out)');
  }

  let totalUvs = 0;
  for (const u of allUvsList) totalUvs += u.length;
  const allUvs = new Float32Array(totalUvs);
  let uPtr = 0;
  for (const u of allUvsList) {
    allUvs.set(u, uPtr);
    uPtr += u.length;
  }

  log?.(
    'Skinning',
    `Batches prepared: ${batches.length} submesh batches, ${offset} total vertices, ${batches.reduce((acc, b) => acc + b.tris.length, 0)} triangles`
  );

  return {
    entries: preparedEntries,
    allUvs,
    batches,
    partMeta,
    totalVerts: offset,
    byId,
    relPathCache,
  };
}

export function skinPreparedGeometry(
  scene: PreparedSceneGeometry,
  animPose: AnimPose,
  yawDeg: number = 0.0,
  mirror: boolean = false
): Float64Array {
  const worldCache = new Map<bigint, Float64Array>();
  const mergedV = new Float64Array(scene.totalVerts * 3);
  let vPtr = 0;

  for (let i = 0; i < scene.entries.length; i++) {
    const pe = scene.entries[i];
    const worldMats = pe.boneTransforms.map((boneTr) =>
      boneTr ? computeWorldMatrix(boneTr, worldCache, animPose, scene.byId, scene.relPathCache) : new Float64Array(16)
    );
    const skinned = skinMesh(pe.meshData, worldMats, pe.meshData.bindPoses);
    mergedV.set(skinned, vPtr);
    vPtr += skinned.length;
  }

  return applyViewTransform(mergedV, yawDeg, mirror);
}

export function buildFrameBatches(
  chosenEntries: RenderEntry[],
  animPose: AnimPose,
  fallbackTex: DecodedTexture,
  decodedTextures: Map<string, DecodedTexture>,
  byId: Map<bigint, any>,
  yawDeg: number = 0.0,
  mirror: boolean = false,
  includeBones: string[] = [],
  excludeBones: string[] = [],
  excludedTrianglesByEntry?: Map<number, Set<number>> | null,
  log?: LogCallback,
  skipTwinTextureInheritance: boolean = false
): { allV: Float64Array; allUvs: Float32Array; batches: RenderBatch[]; partMeta: PartMeta[] } {
  const scene = prepareSceneGeometry(
    chosenEntries,
    fallbackTex,
    decodedTextures,
    byId,
    includeBones,
    excludeBones,
    excludedTrianglesByEntry,
    log,
    skipTwinTextureInheritance
  );
  const allV = skinPreparedGeometry(scene, animPose, yawDeg, mirror);
  return { allV, allUvs: scene.allUvs, batches: scene.batches, partMeta: scene.partMeta };
}
