import { SequenceParts } from './sequenceParts';
import type { TextureIsland } from './textureIslands';
import type { ClipShot } from './sequenceTiming';
import { clipTime } from './clipClock';
import { prepareClipSampler, samplePreparedPose } from './animation';
import { getBundleSceneData, parseSequenceBundle } from './bundleScene';
import {
  buildCameraMatrices,
  cameraTransform,
  eulerDegToQuat,
  lookRotationQuat,
  mat4Invert,
  quatMul,
  type Camera3DState,
} from './camera3d';
import {
  evalPropertyQuat,
  evalPropertyScalar,
  evalPropertyVec3,
  evalUnityCurve,
  prepareClipFull,
  sampleClipFloats,
  wrapAnimClipTime,
  type ClipFloatSample,
  type ShaderParamFloats,
  type PreparedClipFull,
} from './curves';
import { mat4Identity, mat4Mul, normalizeQuat, trs } from './math';
import { ParticleSystemInstance } from './particles';
import { SceneRasterizer } from './sceneRasterizer';
import { computeWorldMatrix, prepareSceneGeometry, skinPreparedGeometry, type PreparedSceneGeometry } from './skinning';
import { parseUnityBundle, type DecodedTexture, type PreparedBundleData } from './unityBundle';
import type {
  BundleSceneData,
  ParsedMaterial,
  ParsedPrefabNode,
  ParsedPrefabTree,
  ParsedSequenceData,
  ParsedShaderParamAnim,
  ParsedTimelineContainer,
  ParsedTimelineEvent,
  ParsedUVScroll,
  UnityAnimCurve,
  RGBA,
  SceneDrawBatch,
  Vec2,
  Vec3,
  Vec4,
} from './npTypes';
import type { AnimPose, LogCallback, RenderEntry, RenderSettings } from './types';

export interface ResolvedSequenceAssets {
  npId: string;
  svtId: string;
  sequence: ParsedSequenceData;
  svtBundle: PreparedBundleData | null;
  svtScene: BundleSceneData | null;
  maskedBackgrounds?: Map<string, PreparedBundleData>;
}

// Per-bundle meshes are immutable across timeline restarts and export.
const sequenceGeometry = new WeakMap<PreparedBundleData, Map<string, PreparedSceneGeometry>>();
// Companion assets are cached by prepareSequence for the loaded bundle only.

// Some timelines put the battle camera at the scene root.
function isBattleCamera(path: string) {
  return /^\/(?:Cameras\/)?(?:Battle|Effect)Camera$/.test(path);
}

export function detectNpIdFromBundle(bundle: PreparedBundleData, explicitId?: string): string {
  const id = bundle.sequenceId;
  if (!id) throw new Error('Load a Noble Phantasm bundle to render a sequence');
  if (explicitId && explicitId !== id) throw new Error(`Loaded NP ${id} does not match ${explicitId}`);
  return id;
}

export function deriveServantId(npId: string): string {
  const n = Number(npId);
  if (!Number.isFinite(n) || n <= 0) return npId;
  const base = Math.floor(n / 100) * 100;
  return String(base > 0 ? base : n);
}

async function fetchBinarySafe(url: string): Promise<Uint8Array | null> {
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const bytes = new Uint8Array(await resp.arrayBuffer());
    return new TextDecoder().decode(bytes.subarray(0, 7)) === 'UnityFS' ? bytes : null;
  } catch {
    return null;
  }
}

function animationNames(bundle: PreparedBundleData): Set<string> {
  const scene = getBundleSceneData(bundle);
  const rig = scene.prefabs.get('chr') ?? scene.prefabs.get('model');
  const names = rig?.orderedNodes.flatMap(n => n.animation?.states.map(st => st.name) ?? []) ?? [];
  return new Set([...scene.clipsByName.keys(), ...names].map(n => n.toLowerCase()));
}

export async function loadNpSequenceResources(
  npBundle: PreparedBundleData,
  explicitNpId?: string,
  log?: LogCallback,
  preloaded?: {
    seqBytes?: Uint8Array;
    svtBytes?: Uint8Array;
    alternateActors?: Map<string, Uint8Array>;
    backgrounds?: Map<string, Uint8Array>;
  },
): Promise<ResolvedSequenceAssets> {
  const npId = detectNpIdFromBundle(npBundle, explicitNpId);
  let svtId = npId;

  const actorUrl = `https://static.atlasacademy.io/JP/Servants/${svtId}/${svtId}`;
  const actorRequest = !preloaded?.seqBytes && !preloaded?.svtBytes
    ? fetchBinarySafe(actorUrl)
    : null;
  let sequence: ParsedSequenceData | null = null;
  if (preloaded?.seqBytes) {
    sequence = parseSequenceBundle(preloaded.seqBytes);
  } else {
    let seqBytes = await fetchBinarySafe(
      `https://static.atlasacademy.io/file/aa-fgo-decrypt-jp/NoblePhantasm/Sequence/${npId}`,
    );
    if (!seqBytes && typeof window !== 'undefined') {
      seqBytes = await fetchBinarySafe(`/seq_${npId}_aa.bin`);
    }
    if (seqBytes) {
      sequence = parseSequenceBundle(seqBytes);
    }
  }

  if (!sequence) {
    throw new Error(`Could not load NoblePhantasm Sequence timeline for ID ${npId}`);
  }
  await log?.(
    'Animation',
    `Loaded Sequence timeline for ${npId}: ${sequence.duration.toFixed(2)}s, ${sequence.containers.length} tracks, ${sequence.allEvents.length} events`,
    undefined,
    'info',
  );

  // Some NP emitters only increment the stencil. Their matching artwork
  // lives in the world background. Fetch it alongside the battle rig.
  const backgroundRequests = new Map<string, Promise<Uint8Array | null>>();
  if ([...getBundleSceneData(npBundle).materials.values()].some(m => m.stencil?.pass === 6)) {
    for (const { event: { type, fields: f } } of sequence.allEvents) {
      if (type !== 'USFGOChangeBgEvent' || f.parentCamera || f.aheadLoad) continue;
      const id = String(f.bgName);
      if (!/^[1-9]\d+$/.test(id) || backgroundRequests.has(id)) continue;
      const local = preloaded?.backgrounds?.get(id);
      if (local) backgroundRequests.set(id, Promise.resolve(local));
      else if (!preloaded?.seqBytes) backgroundRequests.set(id,
        fetchBinarySafe(`https://static.atlasacademy.io/file/aa-fgo-decrypt-jp/Bg/${id}`));
    }
  }

  const needsActor = sequence.containers.some((c) => c.affectedObjectPath === '/Actor');
  let svtBundle: PreparedBundleData | null = null;
  let svtScene: BundleSceneData | null = null;

  if (needsActor) {
    if (preloaded?.svtBytes) {
      svtBundle = await parseUnityBundle(preloaded.svtBytes, log);
    } else {
      // Costumes and alternate ascensions can have their own combat rig.
      for (const id of new Set([npId, deriveServantId(npId)])) {
        const bytes = await (actorRequest && id === npId ? actorRequest :
          fetchBinarySafe(`https://static.atlasacademy.io/JP/Servants/${id}/${id}`));
        if (bytes) {
          svtId = id;
          svtBundle = await parseUnityBundle(bytes, log);
          break;
        }
      }
    }
    // Some transformations share the base NP but ship all its animations
    // on a later ascension. Only replace a rig when the alternate covers
    // every requested NP state and the original covers none.
    const actorEvents = sequence.containers.find(c => c.affectedObjectPath === '/Actor')?.events ?? [];
    const requested = actorEvents.map(ev => String(ev.fields.animationName ?? ev.fields.AnimationName ?? '').toLowerCase())
      .filter(name => name.startsWith('treasurearms'));
    const limits = actorEvents.filter(ev => ev.type === 'USFGOChangeLimitCountEvent')
      .map(ev => Number(ev.fields.limitCount)).filter(n => n >= 2 && n <= 4);
    if (svtBundle && limits.length && requested.length) {
      const original = animationNames(svtBundle);
      const embedded = animationNames(npBundle);
      if (!requested.some(name => original.has(name) || embedded.has(name))) {
        for (const limit of new Set(limits)) {
          const id = String(Number(deriveServantId(npId)) + (limit - 1) * 10);
          if (id === svtId) continue;
          const bytes = preloaded?.alternateActors?.get(id) ?? (!preloaded?.svtBytes && !preloaded?.seqBytes
            ? await fetchBinarySafe(`https://static.atlasacademy.io/JP/Servants/${id}/${id}`) : null);
          if (!bytes) continue;
          const candidate = await parseUnityBundle(bytes, log).catch(() => null);
          if (!candidate) continue;
          const { prefabs } = getBundleSceneData(candidate);
          if (!prefabs.has('chr') && !prefabs.has('model')) continue;
          const available = animationNames(candidate);
          if (!requested.every(name => available.has(name))) continue;
          svtBundle = candidate;
          svtId = id;
          break;
        }
      }
    }
    if (svtBundle) {
      svtScene = getBundleSceneData(svtBundle);
      if (!svtScene.prefabs.has('chr') && !svtScene.prefabs.has('model')) {
        throw new Error(`Servant ${svtId} has no supported battle rig for /Actor`);
      }
      await log?.('Animation', `Loaded Servant combat bundle ${svtId} for /Actor`, undefined, 'info');
    } else {
      throw new Error(`Sequence ${npId} requires the battle model for servant ${svtId}`);
    }
  }

  // Decode in timeline order for deterministic tie-breaking between masks.
  const maskedBackgrounds = new Map<string, PreparedBundleData>();
  for (const [id, request] of backgroundRequests) {
    try {
      const bytes = await request;
      if (!bytes) continue;
      const bg = await parseUnityBundle(bytes);
      const scene = getBundleSceneData(bg);
      if (scene.prefabs.get('bg')?.orderedNodes.some(n =>
        scene.materials.get(n.particleRenderer?.materialPids[0] ?? 0n)?.stencil?.compare === 2)) {
        maskedBackgrounds.set(id, bg);
      }
    } catch {
      await log?.('Animation', `Could not load background effects for ${id}`);
    }
  }
  return { npId, svtId, sequence, svtBundle, svtScene, maskedBackgrounds };
}

function selectCharacterEntriesForPrefab(
  allEntries: RenderEntry[],
  prefabRootName: string,
  limitCount = -1,
): RenderEntry[] {
  let matching = allEntries.filter((e) => e.root === prefabRootName);
  if (matching.length === 0 && prefabRootName === 'chr') {
    matching = allEntries.filter((e) => e.root === 'chr' || e.root === 'model');
  }
  if (matching.length <= 1) return matching;

  // A level list denotes membership, not a unique part. Shared weapons and
  // level-specific weapons can coexist. Unstaged effect meshes can repeat.
  const stages = (entry: RenderEntry) => (entry.level ?? '').split('_')
    .map(Number).filter(n => Number.isInteger(n) && n > 0);
  const levels = matching.filter(e => e.base === 'body').flatMap(stages);
  if (!levels.length) levels.push(...matching.flatMap(stages));
  if (!levels.length) return matching;
  const stage = levels.includes(limitCount) ? limitCount : Math.max(...levels);
  return matching.filter(entry => {
    const available = stages(entry);
    return !available.length || available.includes(stage);
  });
}

interface ClipPlaybackState {
  clipAsset: any;
  clipBundle?: PreparedBundleData;
  full: PreparedClipFull | null;
  sampler: any;
  startSeqTime: number;
  clipOffset: number;
  stopClipTime: number;
  playbackSpeed: number;
  loop: boolean;
  force30Fps: boolean;
  actorEventDuration?: number;
}

interface AttachBinding {
  parentPath: string;
  nodeName: string;
  tpos: Vec3;
  trot: Vec3;
  tscale: Vec3;
  autoDetach: boolean;
}

interface ActiveFadeTrack {
  firetime: number;
  duration: number;
  colour: RGBA;
  curve: any;
}

interface ActiveShakeTrack {
  firetime: number;
  duration: number;
  vx: number;
  hx: number;
  seed: number;
}

interface ActiveColorTrack {
  firetime: number;
  duration: number;
  colour: RGBA;
  curve: UnityAnimCurve | null;
  isAlphaOnly?: boolean;
}

interface ManagedInstance {
  containerPath: string;
  objName: string;
  isCutIn: boolean;
  isActor: boolean;
  bundle: PreparedBundleData;
  scene: BundleSceneData;
  prefab: ParsedPrefabTree | null;
  container: ParsedTimelineContainer;
  active: boolean;
  hasExplicitDisableAtStart: boolean;

  // Root Transform animation
  pos: Vec3;
  euler: Vec3;
  scale: Vec3;
  rotation?: Vec4;
  hasEulerTrack: boolean;
  billboardEnabled: boolean;
  billboardRotZ: boolean;

  // Static root inverse to cancel skinPreparedGeometry baked prefab root transform
  invStaticRootMat: Float64Array;
  skinGeom: PreparedSceneGeometry | null;
  skinEntries: RenderEntry[];
  stageEntries?: Map<number, Set<number>>;
  stage?: number;
  skinRenderers: Map<number, { node?: ParsedPrefabNode; enabled: boolean; depthColumn: 0 | 2 }>;
  batchTexCache: Map<object, DecodedTexture>;
  boneTrByName: Map<string, any>;

  // Particle systems keyed by node gameObjectPid
  psInstances: Map<bigint, ParticleSystemInstance>;
  effectStartTime: number;
  pendingRestart: boolean;

  // Character/root Animation playback
  clipState: ClipPlaybackState | null;
  lastPose: AnimPose | null;

  // Attachment & Color tinting
  attach: AttachBinding | null;
  colorTrack: ActiveColorTrack | null;
  alphaTrack: ActiveColorTrack | null;
  depthTrack?: { start: number; target: string; curve: UnityAnimCurve };
  shaderParamFloatA: number | null;
}

function findPrefabForContainer(
  objName: string,
  npScene: BundleSceneData,
  npBundle: PreparedBundleData,
  svtScene: BundleSceneData | null,
  svtBundle: PreparedBundleData | null,
): { bundle: PreparedBundleData; scene: BundleSceneData; prefab: ParsedPrefabTree } | null {
  const cleanName = objName.replace(/\(Clone\)$/i, '').trim();
  const findInScene = (sc: BundleSceneData): ParsedPrefabTree | null => {
    if (sc.prefabs.has(cleanName)) return sc.prefabs.get(cleanName)!;
    const low = cleanName.toLowerCase();
    for (const [k, v] of sc.prefabs) {
      if (k.toLowerCase() === low) return v;
    }
    return null;
  };
  const pNp = findInScene(npScene);
  if (pNp) return { bundle: npBundle, scene: npScene, prefab: pNp };
  if (svtScene && svtBundle) {
    const pSvt = findInScene(svtScene);
    if (pSvt) return { bundle: svtBundle, scene: svtScene, prefab: pSvt };
  }
  return null;
}

function resolveBatchTexture(
  batch: { materialPid?: bigint; texRgba: Uint8Array; texWidth: number; texHeight: number; label: string },
  scene: BundleSceneData,
  cache: Map<object, DecodedTexture>,
): DecodedTexture {
  const existing = cache.get(batch);
  if (existing) return existing;
  // Prefer BundleSceneData material-resolved texture (which merges _rgb + _a twin textures accurately)
  const mat = resolveBatchMaterial(batch, scene);
  const resolved = mat?.mainTexKey && scene.resolvedTextures.get(mat.mainTexKey);
  if (resolved) {
    cache.set(batch, resolved);
    return resolved;
  }
  const dt: DecodedTexture = {
    name: batch.label,
    width: batch.texWidth,
    height: batch.texHeight,
    rgba: batch.texRgba,
  };
  cache.set(batch, dt);
  return dt;
}

function resolveBatchMaterial(
  batch: { materialPid?: bigint; label: string },
  scene: BundleSceneData,
) {
  if (batch.materialPid && batch.materialPid !== 0n) {
    const byPid = scene.materials.get(batch.materialPid);
    if (byPid) return byPid;
  }
  const cleanLabel = batch.label.replace(/\s*\([^)]*\)$/, '').trim().toLowerCase();
  for (const mat of scene.materials.values()) {
    if (mat.name.toLowerCase() === cleanLabel) return mat;
  }
  return undefined;
}

function mat4Det3(m: ArrayLike<number>): number {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[1] * (m[4] * m[10] - m[6] * m[8]) +
    m[2] * (m[4] * m[9] - m[5] * m[8])
  );
}

export class NpSequencerEngine {
  readonly parts = new SequenceParts();
  private hiddenEffects = new Set<string>();

  // Applied once per render. Keep rig transforms and particle simulation intact,
  // and never edit the shared geometry used by subsequent renders.
  applyCuts(cuts: TextureIsland[]): void {
    const triangles = new Map<string, Set<number>>();
    for (const part of cuts) {
      if (part.kind) {
        this.hiddenEffects.add(part.id);
      } else if (part.sourcePath) {
        const key = `${part.sourcePath}:${part.entryIndex}`;
        const hidden = triangles.get(key) ?? new Set<number>();
        for (const i of part.triIndices) hidden.add(i);
        triangles.set(key, hidden);
      }
    }
    if (!triangles.size) return;
    for (const inst of this.instances.values()) {
      if (!inst.skinGeom) continue;
      const batches = inst.skinGeom.batches.map(batch => {
        const hidden = triangles.get(`${inst.containerPath}:${batch.entryIndex}`);
        if (!hidden) return batch;
        const start = batch.firstTriangle ?? 0;
        return { ...batch, tris: batch.tris.filter((_, i) => !hidden.has(start + i)) };
      });
      inst.skinGeom = { ...inst.skinGeom, batches };
    }
  }

  readonly npId: string;
  readonly svtId: string;
  readonly duration: number;
  readonly sequence: ParsedSequenceData;
  readonly npBundle: PreparedBundleData;
  readonly npScene: BundleSceneData;
  readonly svtBundle: PreparedBundleData | null;
  readonly svtScene: BundleSceneData | null;

  private instances = new Map<string, ManagedInstance>();
  private managerEvents: ParsedTimelineEvent[] = [];
  private cameraContainer: ParsedTimelineContainer | null = null;
  private battleCam: Camera3DState;
  private cutInCam: Camera3DState;
  private activeFades: ActiveFadeTrack[] = [];
  private activeShakes: ActiveShakeTrack[] = [];
  private processedEventIdx = 0;
  private lastSimTime = -1;

  // Camera state fallback after USFGOSetCameraEvent reset
  private cameraCutResetPos: Vec3 | null = null;
  private cameraCutResetRot: Vec4 | null = null;

  constructor(
    npBundle: PreparedBundleData,
    resources: ResolvedSequenceAssets,
  ) {
    this.npId = resources.npId;
    this.svtId = resources.svtId;
    this.sequence = resources.sequence;
    this.duration = Math.max(0.1, this.sequence.duration);
    this.npBundle = npBundle;
    this.npScene = getBundleSceneData(npBundle);
    this.svtBundle = resources.svtBundle;
    this.svtScene = resources.svtScene;

    this.battleCam = {
      position: [0, 1.5, -10],
      rotationQuat: [0, 0, 0, 1],
      fovDeg: 40,
      near: 0.3,
      far: 2000,
      shakeOffset: [0, 0, 0],
    };
    this.cutInCam = {
      position: [0, 0, 0],
      rotationQuat: [0, 0, 0, 1],
      fovDeg: 40,
      near: 0.1,
      far: 2000,
      shakeOffset: [0, 0, 0],
    };

    this.initializeInstances(resources.maskedBackgrounds);
    this.restoreActorAnchor();
    this.evalCameraProperties(0);
  }

  // Older timelines rely on the battle scene for /Actor's initial position.
  // A world-space effect saved at a named joint supplies that missing anchor.
  private restoreActorAnchor(): void {
    const actor = this.instances.get('/Actor');
    if (!actor || actor.pos.some(v => v !== 0) || actor.container.propertyCurves.some(
      p => p.propertyName === 'position' || p.propertyName === 'localPosition')) return;
    for (const { event, containerPath } of this.sequence.allEvents) {
      if (event.type !== 'USFGOAttachToParentEvent') continue;
      const f = event.fields;
      const effect = this.instances.get(containerPath);
      if (!effect || effect.isCutIn || f.target !== 0 || !f.nodeName ||
          this.resolveParentInstance(event) !== actor || !effect.pos.some(v => v !== 0)) continue;
      const joint = actor.boneTrByName.get(f.nodeName);
      if (!joint) continue;
      // Legacy unnamed-parent attachments can be saved on an animated
      // weapon. Its bind pose may be far outside the idle stance.
      let pose: AnimPose | null = null;
      if (!f.parentObjectName) {
        const play = actor.container.events.filter(ev =>
          ev.type === 'USFGOChrPlayAnimEvent' && ev.firetime <= event.firetime).at(-1);
        if (play) {
          const preview = { ...actor };
          this.startClipOnInstance(preview, play);
          const cs = preview.clipState;
          if (cs?.sampler) {
            const t = clipTime(cs, event.firetime, cs.full?.duration || cs.sampler.clipLength);
            pose = samplePreparedPose(cs.sampler, null, (cs.full?.startTime ?? 0) + t);
          }
        }
      }
      const bind = computeWorldMatrix(joint, new Map(), pose, actor.bundle.assetsByPid);
      const mount = trs([0, 0, 0], quatMul(eulerDegToQuat(actor.euler), eulerDegToQuat([0, 90, 0])),
        [actor.scale[2], actor.scale[1], actor.scale[0]]);
      const m = mat4Mul(mount, mat4Mul(actor.invStaticRootMat, bind));
      const { x = 0, y = 0, z = 0 } = f.tposition ?? {};
      const offset = (i: number) => m[i] * x + m[i + 1] * y + m[i + 2] * z + m[i + 3];
      actor.pos = [effect.pos[0] - offset(0), effect.pos[1] - offset(4), effect.pos[2] - offset(8)];
      return;
    }
  }

  // Actor events tick at 30 Hz. Only offer higher output rates when a
  // timeline instance actually plays an unquantized high-rate clip.
  get supports60Fps(): boolean {
    const highRate = (clip: any) => {
      const data = clip?.data;
      const curves = data?.muscleClip?.clip?.data;
      return data?.sampleRate >= 60 && (curves?.streamedClip?.curveCount > 0 ||
        (curves?.denseClip?.curveCount > 0 && curves.denseClip.sampleRate >= 60));
    };
    for (const inst of this.instances.values()) {
      if (inst.isActor) continue;
      const events = inst.container.events.filter(ev => ev.type.includes('PlayAnimation'));
      if (events.length) {
        for (const ev of events) {
          if (ev.fields.Force30Fps ?? (ev.type === 'USFGOPlayAnimationEventWithSpecifiedTime')) continue;
          const name = ev.fields.AnimationName ?? ev.fields.animationName;
          if (name && highRate(this.resolveClipForInstance(inst, name)?.clip)) return true;
        }
      } else {
        const anim = inst.prefab?.orderedNodes[0]?.animation;
        const id = anim?.defaultClipPid || anim?.states[0]?.clipPid;
        if (id && highRate(inst.scene.clipsByPid.get(id))) return true;
      }
    }
    return false;
  }

  private initializeInstances(backgrounds = new Map<string, PreparedBundleData>()): void {
    let seedCounter = 1;
    const containers = [...this.sequence.containers];
    for (const id of backgrounds.keys()) {
      containers.push({ affectedObjectPath: '/Bg/' + id, index: containers.length, propertyCurves: [], events: [] });
    }
    for (const c of containers) {
      const path = c.affectedObjectPath;
      if (!path) continue;
      if (isBattleCamera(path)) {
        this.cameraContainer = c;
        continue;
      }
      if (path === '/FGOSequenceManager') {
        this.managerEvents = c.events.slice();
        continue;
      }

      const isActor = path === '/Actor';
      const isCutIn = path.startsWith('/CutIns/');
      const segs = path.split('/').filter(Boolean);
      const objName = segs[segs.length - 1] || '';

      let targetBundle: PreparedBundleData | null = null;
      let targetScene: BundleSceneData | null = null;
      let prefab: ParsedPrefabTree | null = null;

      const bg = path.startsWith('/Bg/') ? backgrounds.get(objName) : undefined;
      if (bg) {
        targetBundle = bg;
        targetScene = getBundleSceneData(bg);
        prefab = targetScene.prefabs.get('bg') ?? null;
      } else if (isActor) {
        if (this.svtBundle && this.svtScene) {
          targetBundle = this.svtBundle;
          targetScene = this.svtScene;
          prefab = this.svtScene.prefabs.get('chr') ?? this.svtScene.prefabs.get('model') ?? null;
        }
      } else {
        const found = findPrefabForContainer(objName, this.npScene, this.npBundle, this.svtScene, this.svtBundle);
        if (found) {
          targetBundle = found.bundle;
          targetScene = found.scene;
          prefab = found.prefab;
        }
      }

      if (!targetBundle || !targetScene || !prefab) continue;

      const rootNode = prefab.orderedNodes[0];
      const staticRootMat = rootNode
        ? trs(rootNode.localPosition, rootNode.localRotation, rootNode.localScale)
        : mat4Identity();
      const invStaticRootMat = mat4Invert(staticRootMat);

      const select = (limit: number) => selectCharacterEntriesForPrefab(targetBundle.entries, prefab.rootName, limit);
      const changes = isActor ? c.events.filter(ev => ev.type === 'USFGOChangeLimitCountEvent') : [];
      const stages = new Map([-1, ...changes.map(ev => Number(ev.fields.limitCount))].map(limit => [limit, select(limit)]));
      const smrEntries = [...new Set([...stages.values()].flat())];
      const geometryKey = prefab.rootName + ':' + smrEntries.map(entry => entry.index).join(',');
      let skinGeom: PreparedSceneGeometry | null = null;
      const boneTrByName = new Map<string, any>();

      if (smrEntries.length > 0 && targetBundle.defaultTexture) {
        try {
          let meshes = sequenceGeometry.get(targetBundle);
          if (!meshes) {
            meshes = new Map();
            sequenceGeometry.set(targetBundle, meshes);
          }
          skinGeom = meshes.get(geometryKey) ?? prepareSceneGeometry(
            smrEntries,
            targetBundle.defaultTexture,
            targetBundle.decodedTextures,
            targetBundle.assetsByPid,
          );
          meshes.set(geometryKey, skinGeom);
          for (const pe of skinGeom.entries) {
            for (const bt of pe.boneTransforms) {
              if (!bt) continue;
              const go = targetBundle.assetsByPid.get(bt.data?.gameObject?.m_PathID ?? 0n);
              const bn = String(go?.data?.name ?? go?.name ?? '');
              if (bn && !boneTrByName.has(bn)) boneTrByName.set(bn, bt);
            }
          }
        } catch {
          skinGeom = null;
        }
      }
      // Index all prefab nodes (including non-skinned attach bones like en_noble01/02)
      for (const n of prefab.orderedNodes) {
        const tr = targetBundle.assetsByPid.get(n.transformPid);
        if (!tr) continue;
        if (n.name && !boneTrByName.has(n.name)) boneTrByName.set(n.name, tr);
        if (n.relPath && !boneTrByName.has(n.relPath)) boneTrByName.set(n.relPath, tr);
      }

      const psInstances = new Map<bigint, ParticleSystemInstance>();
      for (const node of prefab.orderedNodes) {
        if (node.particleSystem && node.particleRenderer) {
          // Keep only the mask writers and their readers, leaving the
          // rest of the background transparent.
          if (bg) {
            const stencil = targetScene.materials.get(node.particleRenderer.materialPids[0] ?? 0n)?.stencil;
            if (stencil?.compare !== 2 && stencil?.pass !== 6) continue;
          }
          psInstances.set(
            node.gameObjectPid,
            new ParticleSystemInstance(node.particleSystem, node.particleRenderer, seedCounter++),
          );
        }
      }

      const systemsByPid = new Map([...psInstances.values()].map(system => [system.ps.pathId, system]));
      for (const parent of psInstances.values()) {
        for (const link of parent.ps.subEmitters) {
          if (link.type === 0) systemsByPid.get(link.emitterPsPid)?.linkBirthSource(parent);
        }
      }

      const hasDisableAtStart = c.events.some(
        (ev) => ev.type === 'USEnableObjectEvent' && ev.firetime <= 0.15 && !ev.fields?.enable,
      );

      const skinRenderers: ManagedInstance['skinRenderers'] = new Map();
      for (const entry of smrEntries) {
        const smr = entry.smrAsset.data;
        // A quarter turn baked into the skeleton puts mesh width along X.
        // Find the mount above this renderer's root bone in the bind pose.
        let mount = prefab.nodesByTransformPid.get(smr.rootBone?.m_PathID);
        while (mount && mount.parentTransformPid !== prefab.rootTransformPid) {
          mount = prefab.nodesByTransformPid.get(mount.parentTransformPid);
        }
        const [x, y, z, w] = mount?.localRotation ?? [0, 0, 0, 1];
        skinRenderers.set(entry.index, {
          node: prefab.nodesByGoPid.get(smr.gameObject?.m_PathID),
          enabled: smr.enabled ?? true,
          depthColumn: Math.abs(2 * (x * z - w * y)) > 0.99999 ? 2 : 0,
        });
      }

      const inst: ManagedInstance = {
        containerPath: path,
        objName,
        isCutIn,
        isActor,
        bundle: targetBundle,
        scene: targetScene,
        prefab,
        container: c,
        active: isActor || (!bg && !hasDisableAtStart && !isCutIn),
        hasExplicitDisableAtStart: hasDisableAtStart,
        pos: rootNode ? [...rootNode.localPosition] : [0, 0, 0],
        euler: [0, isActor ? 180 : 0, 0],
        scale: rootNode ? [...rootNode.localScale] : [1, 1, 1],
        hasEulerTrack: c.propertyCurves.some(
          (p) => p.propertyName === 'eulerAngles' || p.propertyName === 'localEulerAngles',
        ),
        billboardEnabled: isActor,
        billboardRotZ: false,
        invStaticRootMat,
        skinGeom,
        skinEntries: smrEntries,
        stageEntries: changes.length ? new Map([...stages].map(([k, entries]) =>
          [k, new Set(entries.map(entry => entry.index))])) : undefined,
        skinRenderers,
        batchTexCache: new Map(),
        boneTrByName,
        psInstances,
        effectStartTime: 0,
        pendingRestart: false,
        clipState: null,
        lastPose: null,
        attach: null,
        colorTrack: null,
        alphaTrack: null,
        shaderParamFloatA: null,
      };
      // If start-bg or non-disabled effect without explicit PlayEffect yet, wait for PlayEffect unless it's Actor
      if (!isActor && c.events.some((ev) => ev.type === 'USFGOPlayEffectEvent' || ev.type.includes('PlayAnimation'))) {
        inst.active = false;
      }

      this.instances.set(path, inst);
    }
  }

  private evalCameraProperties(t: number): void {
    const c = this.cameraContainer;
    if (!c) return;
    let pos: Vec3 = [...this.battleCam.position];
    let euler: Vec3 | null = null;
    let rotation: Vec4 | undefined;
    let fov = this.battleCam.fovDeg;
    let near = this.battleCam.near;
    let far = this.battleCam.far;

    for (const pi of c.propertyCurves) {
      if (pi.componentType === 'Transform') {
        if (pi.propertyName === 'position' || pi.propertyName === 'localPosition') {
          pos = evalPropertyVec3(pi, t);
        } else if (pi.propertyName === 'eulerAngles' || pi.propertyName === 'localEulerAngles') {
          euler = evalPropertyVec3(pi, t);
        } else if (pi.propertyName === 'rotation' || pi.propertyName === 'localRotation') {
          rotation = normalizeQuat(evalPropertyQuat(pi, t));
        }
      } else if (pi.componentType === 'Camera') {
        if (pi.propertyName === 'fieldOfView') {
          const v = evalPropertyScalar(pi, t);
          if (v >= 5 && v <= 160) fov = v;
        } else if (pi.propertyName === 'nearClipPlane') {
          near = Math.max(0.05, evalPropertyScalar(pi, t));
        } else if (pi.propertyName === 'farClipPlane') {
          far = Math.max(near + 10, evalPropertyScalar(pi, t));
        }
      }
    }

    if (this.cameraCutResetPos) {
      pos = this.cameraCutResetPos;
    }
    this.battleCam.position = pos;
    if (this.cameraCutResetRot) {
      this.battleCam.rotationQuat = this.cameraCutResetRot;
    } else if (euler) {
      this.battleCam.rotationQuat = eulerDegToQuat(euler);
    } else if (rotation) {
      this.battleCam.rotationQuat = rotation;
    }
    this.battleCam.fovDeg = fov;
    this.battleCam.near = near;
    this.battleCam.far = far;
  }

  private evalInstanceProperties(inst: ManagedInstance, t: number): void {
    for (const pi of inst.container.propertyCurves) {
      if (pi.componentType === 'Transform') {
        if (pi.propertyName === 'position' || pi.propertyName === 'localPosition') {
          inst.pos = evalPropertyVec3(pi, t);
        } else if (pi.propertyName === 'eulerAngles' || pi.propertyName === 'localEulerAngles') {
          inst.euler = evalPropertyVec3(pi, t);
        } else if (!inst.hasEulerTrack && (pi.propertyName === 'rotation' || pi.propertyName === 'localRotation')) {
          // A neutral local track retains the battle actor's default facing.
          // Replacing its 180° yaw with identity flips both width and depth
          // when camera tracking switches off.
          const q = normalizeQuat(evalPropertyQuat(pi, t));
          const neutral = inst.isActor && pi.propertyName === 'localRotation' &&
            Math.abs(q[3]) === 1 && pi.curves.slice(0, 3).every(c => !c || c.keys.every(k => k.value === 0));
          inst.rotation = neutral ? undefined : q;
        } else if (pi.propertyName === 'localScale') {
          inst.scale = evalPropertyVec3(pi, t);
        }
      } else if (pi.componentType === 'ShaderParamAnimation') {
        inst.shaderParamFloatA = evalPropertyScalar(pi, t);
      }
    }
  }

  private resolveClipForInstance(
    inst: ManagedInstance,
    animName: string,
  ): { clip: any; bundle: PreparedBundleData } | null {
    const low = animName.toLowerCase();
    if (inst.prefab) {
      // 1. Prefer clips explicitly registered on this prefab's Animation/SimpleAnimation states
      for (const node of inst.prefab.orderedNodes) {
        if (!node.animation) continue;
        for (const st of node.animation.states) {
          if (st.name.toLowerCase() === low) {
            const clip = inst.scene.clipsByPid.get(st.clipPid);
            if (clip) return { clip, bundle: inst.bundle };
          }
        }
      }
      for (const node of inst.prefab.orderedNodes) {
        if (!node.animation) continue;
        for (const st of node.animation.states) {
          const clip = inst.scene.clipsByPid.get(st.clipPid);
          const clipName = String(clip?.name ?? clip?.data?.name ?? '').trim().toLowerCase();
          if (clip && clipName === low) return { clip, bundle: inst.bundle };
        }
      }
    }

    // Prefer a rig's own qualified state to a namesake on another rig.
    // Examples include wait_level_3 and treasureArms4_a_kourin.
    const suffix = inst.objName.split('_').pop()?.toLowerCase();
    const levelPrefix = low + '_level_';
    const variants = inst.prefab?.orderedNodes.flatMap(n => n.animation?.states ?? [])
      .filter(st => {
        const name = st.name.toLowerCase();
        return name === low + '_' + suffix ||
          (name.startsWith(levelPrefix) && /^\d+$/.test(name.slice(levelPrefix.length)));
      }) ?? [];
    if (variants.length === 1) {
      const clip = inst.scene.clipsByPid.get(variants[0].clipPid);
      if (clip) return { clip, bundle: inst.bundle };
    }

    const exact = inst.scene.clipsByName.get(animName);
    if (exact) return { clip: exact, bundle: inst.bundle };
    for (const [k, v] of inst.scene.clipsByName) {
      if (k.toLowerCase() === low) return { clip: v, bundle: inst.bundle };
    }

    if (inst.isActor && inst.scene !== this.npScene) {
      const npExact = this.npScene.clipsByName.get(animName);
      if (npExact) return { clip: npExact, bundle: this.npBundle };
      for (const [k, v] of this.npScene.clipsByName) {
        if (k.toLowerCase() === low) return { clip: v, bundle: this.npBundle };
      }
    }
    return null;
  }

  // Particle emitters usually live on sibling effect tracks. A clip can
  // recover their timing only in the shot that actually plays that rig.
  get clipShots(): ClipShot[] {
    const shots: ClipShot[] = [];
    for (const inst of this.instances.values()) {
      if (!inst.skinEntries.length || inst.bundle !== this.npBundle) continue;
      const events = inst.container.events.filter(ev => ev.type.includes('PlayAnimation') ||
        (ev.type === 'USEnableObjectEvent' && !ev.fields.enable)).sort((a, b) => a.firetime - b.firetime);
      for (const [i, ev] of events.entries()) {
        const name = ev.fields.AnimationName ?? ev.fields.animationName;
        if (!name) continue;
        const clip = this.resolveClipForInstance(inst, name)?.clip;
        if (!clip) continue;
        const from = ev.firetime;
        const offset = Number(ev.fields.startTime ?? 0);
        const rate = Number(ev.fields.playbackSpeed) || 1;
        const length = Number(ev.fields.stopTime) || clip.data.muscleClip?.stopTime;
        const duration = ev.duration > 0 ? ev.duration : (length - offset) / rate;
        const until = Math.min(from + duration, events[i + 1]?.firetime ?? this.duration, this.duration);
        if (!(until > from && rate > 0)) continue;
        shots.push({ root: inst.skinEntries[0].root, clip: clip.name, from, until, offset, rate });
      }
    }
    return shots.sort((a, b) => a.from - b.from);
  }

  private isInstanceEffectivelyActive(inst: ManagedInstance, depth = 0): boolean {
    if (!inst.active || !inst.prefab) return false;
    if (inst.attach && !inst.attach.autoDetach && depth < 8) {
      const parent = this.instances.get(inst.attach.parentPath);
      if (parent && !this.isInstanceEffectivelyActive(parent, depth + 1)) return false;
    }
    return true;
  }

  private resolveParentInstance(ev: ParsedTimelineEvent): ManagedInstance | null {
    const f = ev.fields || {};
    if (f.inActor) return this.instances.get('/Actor') ?? null;
    const pname = String(f.parentObjectName || '').replace(/\(Clone\)/gi, '').trim();
    const nodeName = String(f.nodeName || '').trim();
    if (f.target === 0 && nodeName && (!pname || pname === nodeName)) {
      const actor = this.instances.get('/Actor');
      if (actor?.boneTrByName.has(nodeName)) return actor;
    }
    if (!pname && (nodeName === 'AllEffects' || nodeName === 'CutIns')) return null;
    if (pname) {
      const lowP = pname.toLowerCase();
      const shortP = (pname.split('/').filter(Boolean).pop() ?? pname).toLowerCase();
      for (const inst of this.instances.values()) {
        const lowPath = inst.containerPath.toLowerCase();
        if (
          lowPath === lowP ||
          lowPath.endsWith(`/${lowP}`) ||
          inst.objName.toLowerCase() === lowP ||
          inst.objName.toLowerCase() === shortP
        ) {
          return inst;
        }
      }
    }
    if (!pname && nodeName) {
      for (const inst of this.instances.values()) {
        if (inst.boneTrByName.has(nodeName)) return inst;
      }
    }
    return null;
  }

  private findTargetInstancesFromManagerEvent(ev: ParsedTimelineEvent): ManagedInstance[] {
    const f = ev.fields || {};
    const target = Number(f.target ?? -1);
    const otherPath = String(f.otherHierarchyPath || '').replace(/\(Clone\)$/i, '').trim();
    const out: ManagedInstance[] = [];
    if (target === 0) {
      const act = this.instances.get('/Actor');
      if (act) out.push(act);
    }
    if (otherPath) {
      for (const inst of this.instances.values()) {
        if (
          inst.containerPath === otherPath ||
          inst.objName.toLowerCase() === otherPath.toLowerCase() ||
          otherPath.endsWith(`/${inst.objName}`)
        ) {
          if (!out.includes(inst)) out.push(inst);
        }
      }
    }
    return out;
  }

  private startClipOnInstance(inst: ManagedInstance, ev: ParsedTimelineEvent): void {
    const f = ev.fields || {};
    const animName = String(f.animationName ?? f.AnimationName ?? '').trim();
    if (!animName) return;
    const resolved = this.resolveClipForInstance(inst, animName);
    if (!resolved) return;

    const pathMap =
      resolved.bundle === inst.bundle
        ? inst.bundle.pathMap
        : new Map([...resolved.bundle.pathMap, ...inst.bundle.pathMap]);
    const full = prepareClipFull(resolved.clip, pathMap);
    const sampler = full?.sampler ?? prepareClipSampler(resolved.clip, pathMap);
    const wrapMode = Number(f.wrapMode ?? 0);
    const loopingFlag = Boolean(f.Looping ?? (wrapMode === 2));
    inst.clipState = {
      clipAsset: resolved.clip,
      clipBundle: resolved.bundle,
      full,
      sampler,
      startSeqTime: ev.firetime,
      actorEventDuration: ev.type === 'USFGOChrPlayAnimEvent' ? ev.duration : undefined,
      clipOffset: Number(f.startTime ?? 0),
      stopClipTime: Number(f.stopTime ?? 0),
      playbackSpeed: Number(f.playbackSpeed ?? 1) || 1,
      loop: loopingFlag,
      force30Fps: Boolean(f.Force30Fps ?? (ev.type === 'USFGOPlayAnimationEventWithSpecifiedTime')),
    };
  }

  private computeInstanceWorldMatrix(inst: ManagedInstance, t: number): Float64Array {
    this.evalInstanceProperties(inst, t);

    let rotQuat: Vec4;
    if (inst.isActor) {
      if (inst.billboardEnabled) {
        const dx = this.battleCam.position[0] - inst.pos[0];
        const dz = this.battleCam.position[2] - inst.pos[2];
        const toCam = lookRotationQuat([dx, 0, dz], [0, 1, 0]);
        rotQuat = quatMul(toCam, eulerDegToQuat([0, 90, 0]));
      } else {
        // BattleActor child billboard mount holds +90Y relative to /Actor forward even when tracking is disabled
        rotQuat = quatMul(inst.rotation ?? eulerDegToQuat(inst.euler), eulerDegToQuat([0, 90, 0]));
      }
    } else if (inst.rotation) {
      rotQuat = inst.rotation;
    } else if (inst.hasEulerTrack) {
      rotQuat = eulerDegToQuat(inst.euler);
    } else if (inst.prefab?.orderedNodes[0]) {
      rotQuat = inst.prefab.orderedNodes[0].localRotation;
    } else {
      rotQuat = [0, 0, 0, 1];
    }

    // A prefab animation writes absolute local channels. Timeline tracks
    // own any channels they explicitly drive. Battle rigs use the actor mount.
    const root = !inst.isActor ? inst.lastPose?.get('') : undefined;
    const tracks = inst.container.propertyCurves;
    const hasPosCurve = (root || inst.attach) && tracks.some(p => p.componentType === 'Transform' &&
      (p.propertyName === 'position' || p.propertyName === 'localPosition'));
    const hasScaleCurve = (root || inst.attach) && tracks.some(p =>
      p.componentType === 'Transform' && p.propertyName === 'localScale');
    const pos = root?.pos && !hasPosCurve ? root.pos : inst.pos;
    const scale = root?.scale && !hasScaleCurve ? root.scale : inst.scale;
    if (root?.rot && !inst.rotation && !inst.hasEulerTrack) rotQuat = root.rot;

    // /Actor scales its parent axes before the model's quarter-turn mount.
    // In mesh coordinates the mount exchanges width (Z) and depth (X).
    const localMat = trs(pos, rotQuat, inst.isActor
      ? [inst.scale[2], inst.scale[1], inst.scale[0]]
      : scale);

    if (inst.attach) {
      const parent = this.instances.get(inst.attach.parentPath);
      if (parent || isBattleCamera(inst.attach.parentPath)) {
        const parentRootMat = parent
          ? this.computeInstanceWorldMatrix(parent, t)
          : cameraTransform(this.battleCam).worldMat;
        let boneLocalMat: Float64Array = mat4Identity();
        let boneTr = parent && inst.attach.nodeName ? parent.boneTrByName.get(inst.attach.nodeName) : null;
        if (parent && !boneTr && inst.attach.nodeName && inst.attach.nodeName.includes('/')) {
          const shortBone = inst.attach.nodeName.split('/').pop()!;
          boneTr = parent.boneTrByName.get(shortBone) ?? null;
        }
        if (parent && boneTr) {
          const wCache = new Map<bigint, Float64Array>();
          const relCache = parent.skinGeom?.relPathCache ?? new Map<bigint, string>();
          const mat64 = computeWorldMatrix(boneTr, wCache, parent.lastPose, parent.bundle.assetsByPid, relCache);
          boneLocalMat = mat4Mul(parent.invStaticRootMat, mat64);
        }
        const offsetMat = trs(inst.attach.tpos, eulerDegToQuat(inst.attach.trot), inst.attach.tscale);
        const attachWorld = mat4Mul(mat4Mul(parentRootMat, boneLocalMat), offsetMat);
        // Apply container TimelineProperty overrides relative to attach frame (ignore offscreen prefab editor position)
        const hasRotCurve = inst.hasEulerTrack || !!inst.rotation;
        if (hasPosCurve || hasRotCurve || hasScaleCurve || root) {
          const lp = hasPosCurve || root?.pos ? pos : ([0, 0, 0] as Vec3);
          const lr = hasRotCurve || root?.rot ? rotQuat : ([0, 0, 0, 1] as Vec4);
          const ls = hasScaleCurve || root?.scale ? scale : ([1, 1, 1] as Vec3);
          return mat4Mul(attachWorld, trs(lp, lr, ls));
        }
        return attachWorld;
      }
    }

    return localMat;
  }

  private fireEvent(containerPath: string, ev: ParsedTimelineEvent): void {
    const f = ev.fields || {};
    // Timelines can put the same color event on the manager, an actor
    // or an effect track targeting a renderer below its own clone.
    if (ev.type === 'USFGOChrColorChangeEvent' || ev.type === 'USFGOChrColorChange2Event') {
      const tgts = this.findTargetInstancesFromManagerEvent(ev);
      const owner = this.instances.get(containerPath);
      if (!tgts.length && owner && f.target === 4 &&
          String(f.otherHierarchyPath).split('/').includes(owner.objName + '(Clone)')) tgts.push(owner);
      const track: ActiveColorTrack = {
        firetime: ev.firetime,
        duration: Math.max(0.01, ev.duration > 0 ? ev.duration : 1),
        colour: [
          Number(f.fadeColour?.r ?? 1),
          Number(f.fadeColour?.g ?? 1),
          Number(f.fadeColour?.b ?? 1),
          Number(f.fadeColour?.a ?? 1),
        ],
        curve: f.fadeCurve?.m_Curve ? { keys: parseInlineCurveKeys(f.fadeCurve.m_Curve), preInfinity: 2, postInfinity: 2 } : null,
      };
      for (const inst of tgts) inst.colorTrack = track;
      return;
    }
    if (containerPath === '/FGOSequenceManager') {
      if (ev.type === 'USFGOChangeBgEvent' && !f.aheadLoad) {
        for (const [path, bg] of this.instances) {
          if (!path.startsWith('/Bg/')) continue;
          bg.active = !f.parentCamera && bg.objName === String(f.bgName);
          if (!bg.active) continue;
          bg.pos = [f.localPos?.x ?? 0, f.localPos?.y ?? 0, f.localPos?.z ?? 0];
          bg.rotation = eulerDegToQuat([f.localEulerAng?.x ?? 0, f.localEulerAng?.y ?? 0, f.localEulerAng?.z ?? 0]);
          bg.effectStartTime = ev.firetime;
          bg.pendingRestart = true;
        }
      } else if (ev.type === 'USFGOFadeEvent') {
        this.activeFades.push({
          firetime: ev.firetime,
          duration: Math.max(0.01, ev.duration > 0 ? ev.duration : 1),
          colour: [
            Number(f.fadeColour?.r ?? 1),
            Number(f.fadeColour?.g ?? 1),
            Number(f.fadeColour?.b ?? 1),
            Number(f.fadeColour?.a ?? 1),
          ],
          curve: f.fadeCurve?.m_Curve ? { keys: parseInlineCurveKeys(f.fadeCurve.m_Curve), preInfinity: 2, postInfinity: 2 } : null,
        });
      } else if (ev.type === 'USFGOChrDispChangeEvent') {
        const tgts = this.findTargetInstancesFromManagerEvent(ev);
        for (const inst of tgts) inst.active = Boolean(f.IsDisp);
      } else if (ev.type === 'USFGOSetCameraEvent' && ev.firetime > this.duration - 0.5) {
        // Near-end reset to standard battle camera
      }
      return;
    }

    if (isBattleCamera(containerPath)) {
      if (ev.type === 'USFGOShakeCameraEvent') {
        this.activeShakes.push({
          firetime: ev.firetime,
          duration: Math.max(0.05, ev.duration > 0 ? ev.duration : 0.3),
          vx: Number(f.verticalShakeSize ?? 0),
          hx: Number(f.horizontalShakeSize ?? 0),
          seed: Math.round(ev.firetime * 1000) + 17,
        });
      } else if (ev.type === 'USFGOCameraSettingsEvent') {
        if (Number(f.nearClipPlane) > 0) this.battleCam.near = Number(f.nearClipPlane);
        if (Number(f.farClipPlane) > 1) this.battleCam.far = Number(f.farClipPlane);
      }
      return;
    }

    const inst = this.instances.get(containerPath);
    if (!inst) return;

    if (ev.type === 'USFGOChangeLimitCountEvent') {
      inst.stage = Number(f.limitCount);
    } else if (ev.type === 'USFGOChangeShaderProperty' && f.propertyName === '_xscale' && f.valueCurve?.m_Curve?.length) {
      inst.depthTrack = {
        start: ev.firetime, target: String(f.targetMeshWord ?? ''),
        curve: { keys: parseInlineCurveKeys(f.valueCurve.m_Curve), preInfinity: 2, postInfinity: 2 },
      };
    } else if (ev.type === 'USEnableObjectEvent') {
      inst.active = Boolean(f.enable);
      if (inst.active) {
        inst.effectStartTime = ev.firetime;
      }
    } else if (ev.type === 'USFGOChrDispChangeEvent') {
      inst.active = Boolean(f.IsDisp);
    } else if (ev.type === 'USFGOChrToggleBillboardEvent') {
      inst.billboardEnabled = Boolean(f.isEnabled);
      inst.billboardRotZ = Boolean(f.enableRotationZ);
    } else if (ev.type === 'USFGOAttachToParentEvent') {
      const target = String(f.parentObjectName || '').replace(/\(Clone\)$/i, '').trim();
      // Attachments may split the hierarchy into a parent and a camera node.
      const cameraPath = '/' + [target, String(f.nodeName || '').trim()].filter(Boolean).join('/').replace(/^\/+/, '');
      const parentPath = isBattleCamera(target) ? target : isBattleCamera(cameraPath)
        ? cameraPath : this.resolveParentInstance(ev)?.containerPath;
      if (parentPath) {
        inst.attach = {
          parentPath,
          nodeName: String(f.nodeName || '').trim(),
          tpos: [Number(f.tposition?.x ?? 0), Number(f.tposition?.y ?? 0), Number(f.tposition?.z ?? 0)],
          trot: [Number(f.trotation?.x ?? 0), Number(f.trotation?.y ?? 0), Number(f.trotation?.z ?? 0)],
          tscale: [Number(f.tscale?.x ?? 1), Number(f.tscale?.y ?? 1), Number(f.tscale?.z ?? 1)],
          autoDetach: Boolean(f.autoDetach),
        };
      } else {
        inst.attach = null;
      }
    } else if (ev.type === 'USFGOPlayEffectEvent') {
      inst.active = true;
      inst.effectStartTime = ev.firetime;
      // Restart after evaluating this frame's bones, attachment and shape curves.
      inst.pendingRestart = true;
    } else if (
      ev.type === 'USFGOChrPlayAnimEvent' ||
      ev.type === 'USFGOPlayAnimationEvent' ||
      ev.type === 'USFGOPlayAnimationEventEx' ||
      ev.type === 'USFGOPlayAnimationEventWithSpecifiedTime'
    ) {
      if (!inst.isActor) inst.active = true;
      this.startClipOnInstance(inst, ev);
    } else if (ev.type === 'USFGOChrAlphaChangeEvent') {
      inst.alphaTrack = {
        firetime: ev.firetime,
        duration: Math.max(0.01, ev.duration > 0 ? ev.duration : 1),
        colour: [1, 1, 1, 1],
        curve: f.alphaCurve?.m_Curve ? { keys: parseInlineCurveKeys(f.alphaCurve.m_Curve), preInfinity: 2, postInfinity: 2 } : null,
        isAlphaOnly: true,
      };
    }
  }

  /** Advance events, transforms, poses, and particle simulations to time `tSec` without rasterizing. */
  stepTo(tSec: number) {
    const frames = [];
    const t = Math.max(0, Math.min(this.duration, tSec));
    const dt = this.lastSimTime < 0 ? 1 / 30 : Math.max(0, t - this.lastSimTime);

    const allEvs = this.sequence.allEvents;
    while (this.processedEventIdx < allEvs.length && allEvs[this.processedEventIdx].event.firetime <= t + 1e-5) {
      const { containerPath, event } = allEvs[this.processedEventIdx];
      this.fireEvent(containerPath, event);
      this.processedEventIdx++;
    }

    this.evalCameraProperties(t);
    let shakeX = 0;
    let shakeY = 0;
    const remainingShakes: ActiveShakeTrack[] = [];
    for (const sk of this.activeShakes) {
      const el = t - sk.firetime;
      if (el >= 0 && el <= sk.duration) {
        const decay = 1 - el / sk.duration;
        shakeX += Math.sin(el * 57 + sk.seed) * sk.hx * decay;
        shakeY += Math.cos(el * 63 + sk.seed * 1.7) * sk.vx * decay;
        remainingShakes.push(sk);
      }
    }
    this.activeShakes = remainingShakes;
    this.battleCam.shakeOffset = [shakeX, shakeY, 0];

    const orderedInsts = Array.from(this.instances.values()).sort(
      (a, b) => (a.attach ? 1 : 0) - (b.attach ? 1 : 0),
    );
    for (const inst of orderedInsts) {
      if (!inst.prefab || !this.isInstanceEffectivelyActive(inst)) continue;

      let rootPose: AnimPose = new Map();
      let rootFloats: ClipFloatSample | null = null;
      if (inst.clipState) {
        const cs = inst.clipState;
        const clipLen = cs.full?.duration || cs.sampler?.clipLength || Math.max(0.033, cs.stopClipTime - cs.clipOffset) || 1;
        const localT = clipTime(cs, t, clipLen);
        if (cs.sampler) {
          rootPose = samplePreparedPose(cs.sampler, null, (cs.full?.startTime ?? 0) + localT);
        }
        if (cs.full) {
          rootFloats = sampleClipFloats(cs.full, localT, false);
        }
      }


      const effElapsed = Math.max(0, t - inst.effectStartTime);
      const nodeAnimPoses = new Map<bigint, { pose: AnimPose; floats: ClipFloatSample | null }>();
      for (const node of inst.prefab.orderedNodes) {
        if (!node.animation) continue;
        const clipPid = node.animation.defaultClipPid || node.animation.states[0]?.clipPid || 0n;
        const clipAsset = clipPid !== 0n ? inst.scene.clipsByPid.get(clipPid) : null;
        if (!clipAsset) continue;
        if (node === inst.prefab.orderedNodes[0] && inst.clipState) continue;
        const full = prepareClipFull(clipAsset, inst.bundle.pathMap);
        if (!full) continue;
        const loop = node.animation.wrapMode === 2 || full.loopTime;
        const samp = samplePreparedPose(full.sampler, null, full.startTime + wrapAnimClipTime(effElapsed, full.duration, loop));
        const fl = sampleClipFloats(full, effElapsed, loop);
        nodeAnimPoses.set(node.gameObjectPid, { pose: samp, floats: fl });
      }
      const rootEffectAnim = inst.prefab.orderedNodes[0]
        ? nodeAnimPoses.get(inst.prefab.orderedNodes[0].gameObjectPid)
        : undefined;
      const mergedRootFloats = rootFloats ?? rootEffectAnim?.floats ?? null;
      const mergedRootPose = rootPose.size > 0 ? rootPose : (rootEffectAnim?.pose ?? new Map());
      for (const [pid, child] of nodeAnimPoses) {
        const prefix = inst.prefab.nodesByGoPid.get(pid)?.relPath;
        if (!prefix) continue;
        for (const [path, value] of child.pose) {
          mergedRootPose.set(path ? prefix + '/' + path : prefix, value);
        }
      }
      inst.lastPose = mergedRootPose;
      const worldMat = this.computeInstanceWorldMatrix(inst, t);

      const nodeWorldMats = new Map<bigint, Float64Array>();
      const nodeActiveFlags = new Map<bigint, boolean>();
      for (let ni = 0; ni < inst.prefab.orderedNodes.length; ni++) {
        const node = inst.prefab.orderedNodes[ni];
        const parentWorld = node.parentTransformPid !== 0n ? (nodeWorldMats.get(node.parentTransformPid) ?? worldMat) : null;
        const parentActive = node.parentTransformPid !== 0n ? (nodeActiveFlags.get(node.parentTransformPid) ?? true) : true;
        const clipActiveOverride = mergedRootFloats?.isActive.get(node.relPathHash);
        const selfActive = ni === 0 ? true : (clipActiveOverride !== undefined ? clipActiveOverride : node.isActive);
        const effActive = parentActive && selfActive;
        nodeActiveFlags.set(node.transformPid, effActive);
        const nWorld =
          ni === 0
            ? worldMat
            : mat4Mul(
                parentWorld ?? worldMat,
                trs(
                  mergedRootPose.get(node.relPath)?.pos ?? node.localPosition,
                  mergedRootPose.get(node.relPath)?.rot ?? node.localRotation,
                  mergedRootPose.get(node.relPath)?.scale ?? node.localScale,
                ),
              );
        nodeWorldMats.set(node.transformPid, nWorld);

        const psInst = inst.psInstances.get(node.gameObjectPid);
        if (psInst) {
          psInst.overrideRadius = mergedRootFloats?.shapeRadius.get(node.relPathHash) ?? null;
          psInst.overrideScaleX = mergedRootFloats?.shapeScaleX.get(node.relPathHash) ?? null;
          if (psInst.followsSource) {
            psInst.setEmitterMatrix(effActive ? nWorld : undefined);
            if (inst.pendingRestart) psInst.restart(nWorld);
          }
        }
      }
      // Parent prewarm and substeps require the current child transforms.
      for (const system of inst.psInstances.values()) {
        if (system.followsSource) continue;
        const node = inst.prefab.nodesByGoPid.get(system.ps.gameObjectPid)!;
        const matrix = nodeWorldMats.get(node.transformPid)!;
        if (inst.pendingRestart) system.restart(matrix);
        if (nodeActiveFlags.get(node.transformPid)) system.step(inst.pendingRestart ? effElapsed : dt, matrix);
      }
      inst.pendingRestart = false;
      frames.push({ inst, worldMat, mergedRootPose, mergedRootFloats, effElapsed, nodeWorldMats, nodeActiveFlags });
    }

    this.lastSimTime = t;
    return frames;
  }

  /** Advance sequence timeline to exact time `tSec` (monotonically) and render one RGBA8 frame. */
  renderFrame(rasterizer: SceneRasterizer, width: number, height: number, tSec: number): Uint8ClampedArray {
    this.drawFrame(rasterizer, width, height, tSec);
    return rasterizer.readPixelsRgba8();
  }

  drawFrame(
    rasterizer: SceneRasterizer,
    width: number,
    height: number,
    tSec: number,
    opening: RenderSettings['npOpening'] = 'white',
  ): void {
    const frames = this.stepTo(tSec);
    const t = this.lastSimTime;

    const battleMats = buildCameraMatrices(this.battleCam, width, height);
    // Cut-ins use a separate fixed camera. A mesh pivot may be behind the
    // eye while its actual surface crosses the view in front of it.
    const cutInMats = buildCameraMatrices(this.cutInCam, width, height);

    const battleBatches: SceneDrawBatch[] = [];
    const cutInBatches: SceneDrawBatch[] = [];

    // Draw from the same pose and node transforms that advanced the emitters.
    for (const frame of frames) {
      const { inst, worldMat, mergedRootPose, mergedRootFloats, effElapsed, nodeWorldMats, nodeActiveFlags } = frame;
      if (!inst.prefab) continue;
      const camMats = inst.isCutIn ? cutInMats : battleMats;
      const outBatches = inst.isCutIn ? cutInBatches : battleBatches;

      // Emit skinned character mesh batches (SMR)
      if (inst.skinGeom) {
        this.parts.recordSkin(inst.containerPath, inst.bundle, inst.skinEntries);
        const strippedPose = new Map(mergedRootPose);
        strippedPose.delete(''); // root transform is already driven by `worldMat`
        const rawVerts64 = skinPreparedGeometry(inst.skinGeom, strippedPose, 0, false);
        const verts32 = new Float32Array(rawVerts64);
        // Compute instance tint/alpha from ChrColorChange / ChrAlphaChange / ShaderParamAnimation
        let tint: RGBA = [1, 1, 1, 1];
        let addColor: Vec3 | undefined;
        if (inst.colorTrack) {
          const ct = inst.colorTrack;
          const el = t - ct.firetime;
          if (el >= 0 && el <= ct.duration) {
            const w = ct.curve ? Math.max(0, Math.min(1, evalUnityCurve(ct.curve, el, 0))) : 0;
            // Fade the sampled texture toward the event color. Unity sets
            // _Color and _AddColor separately and leaves coverage unchanged.
            tint = [1 - w, 1 - w, 1 - w, 1];
            addColor = [ct.colour[0] * w, ct.colour[1] * w, ct.colour[2] * w];
          }
        }
        if (inst.alphaTrack) {
          const at = inst.alphaTrack;
          const el = t - at.firetime;
          if (el >= 0 && el <= at.duration) {
            const a = at.curve ? Math.max(0, Math.min(1, evalUnityCurve(at.curve, el, 1))) : 1;
            tint[3] *= a;
          }
        }
        if (inst.shaderParamFloatA !== null) {
          tint[3] *= Math.max(0, Math.min(1, inst.shaderParamFloatA));
        }

        // Flat shaders compress the skinned mesh along its local depth
        // axis. Keep the unmodified skeleton for effect attachments. Use
        // the same transform for projection, renderer and triangle sorting.
        const vertDepths = new Float32Array(inst.skinGeom.totalVerts);
        const ranges = new Map<number, [number, number]>();
        let start = 0;
        for (const entry of inst.skinGeom.entries) {
          ranges.set(entry.entryIndex, [start, start + entry.vertCount]);
          start += entry.vertCount;
        }
        const visible = inst.stageEntries?.get(inst.stage ?? -1);
        for (const batch of inst.skinGeom.batches) {
          if (visible && !visible.has(batch.entryIndex ?? -1)) continue;
          const renderer = inst.skinRenderers.get(batch.entryIndex ?? -1);
          const node = renderer?.node;
          if (node && (nodeActiveFlags.get(node.transformPid) === false ||
              !(mergedRootFloats?.rendererEnabled.get(node.relPathHash) ?? renderer.enabled))) continue;
          const triCount = batch.tris.length;
          if (triCount === 0) continue;
          const mat = resolveBatchMaterial(batch, inst.scene);
          const track = inst.depthTrack;
          const xScale = track && node?.name.includes(track.target)
            ? evalUnityCurve(track.curve, t - track.start, mat?.skinDepthScale ?? 1)
            : mat?.skinDepthScale ?? 1;
          const model = worldMat.slice();
          for (const row of [0, 4, 8]) model[row + (renderer?.depthColumn ?? 0)] *= xScale;
          const smrModelMat = mat4Mul(model, inst.invStaticRootMat);
          const mv = mat4Mul(camMats.viewMat, smrModelMat);
          const [first, end] = ranges.get(batch.entryIndex ?? -1) ?? [0, inst.skinGeom.totalVerts];
          let min = Infinity, max = -Infinity;
          for (let vi = first; vi < end; vi++) {
            const k = vi * 3;
            const z = mv[8] * verts32[k] + mv[9] * verts32[k + 1] + mv[10] * verts32[k + 2] + mv[11];
            vertDepths[vi] = z;
            if (Number.isFinite(z)) {
              min = Math.min(min, z);
              max = Math.max(max, z);
            }
          }
          const order = new Uint32Array(triCount);
          const triDepths = new Float32Array(triCount);
          for (let ti = 0; ti < triCount; ti++) {
            const [i0, i1, i2] = batch.tris[ti];
            order[ti] = ti;
            triDepths[ti] = vertDepths[i0] + vertDepths[i1] + vertDepths[i2];
          }
          order.sort((a, b) => triDepths[b] - triDepths[a]); // back-to-front per triangle
          const indices = new Uint32Array(triCount * 3);
          for (let k = 0; k < triCount; k++) {
            const tri = batch.tris[order[k]];
            indices[k * 3] = tri[0];
            indices[k * 3 + 1] = tri[1];
            indices[k * 3 + 2] = tri[2];
          }
          const rawCull = mat?.cullMode ?? 0;
          const negDet = mat4Det3(smrModelMat) < 0;
          const cullMode: 0 | 1 | 2 =
            rawCull === 0 ? 0 : negDet ? (rawCull === 2 ? 1 : 2) : rawCull;
          outBatches.push({
            positions: verts32,
            uvs: inst.skinGeom.allUvs,
            indices,
            modelMatrix: smrModelMat,
            texture: resolveBatchTexture(batch, inst.scene, inst.batchTexCache),
            tint,
            addColor,
            uvScale: mat?.mainTexScale ?? [1, 1],
            uvOffset: mat?.mainTexOffset ?? [0, 0],
            stencil: mat?.stencil,
            blendKind: mat?.blendKind ?? 'alpha',
            zWrite: mat?.zWrite ?? false,
            zTest: mat?.zTest ?? 'lequal',
            cullMode,
            alphaCutoff: mat?.alphaCutoff ?? 0.01,
            renderQueue: mat?.renderQueue ?? 3000,
            sortingOrder: batch.sortingOrder ?? 0,
            sortingFudge: 0,
            hasDistort: false,
            distortAmount: 0,
            viewDepth: min <= max ? (min + max) / 2 : 0,
            edgeCutoff: mat?.floats._2passCutoff,
            splitAlpha: mat?.skinCutoff === undefined ? undefined : mat.skinCutoff * tint[3] - 0.001,
          });
        }
      }

      for (const node of inst.prefab.orderedNodes) {
        const effActive = nodeActiveFlags.get(node.transformPid);
        const nWorld = nodeWorldMats.get(node.transformPid)!;
        const psInst = inst.psInstances.get(node.gameObjectPid);
        if (psInst) {
          if (effActive) {
            const ovrEn = mergedRootFloats?.rendererEnabled.get(node.relPathHash);
            if (ovrEn === false) continue;

            const ovrSort = mergedRootFloats?.sortingOrder.get(node.relPathHash) ?? null;
            const uvScr = mergedRootFloats?.uvScrollOffset.get(node.relPathHash);
            const psMat = inst.scene.materials.get(psInst.psr.materialPids[0] ?? 0n);
            const spFl = mergedRootFloats?.shaderParamFloats.get(node.relPathHash);
            const { scrollOff, distortAmt } = resolveNodeUvScrollAndDistort(
              psMat,
              spFl,
              node.shaderParamAnim,
              uvScr,
              node.uvScroll,
              effElapsed,
            );

            let tintOverride: RGBA | null = null;
            if (psMat) {
              const tOv = mergedRootFloats?.matTintOverrides.get(node.relPathHash);
              const cOv = mergedRootFloats?.matColorOverrides.get(node.relPathHash);
              const fadeOv = mergedRootFloats?.matFade.get(node.relPathHash);
              const factor = effectAlpha(psMat, mergedRootFloats, node.relPathHash);
              if (tOv || cOv || fadeOv !== undefined || factor !== 1) {
                const m = psMat.tintMultiplier;
                const col = psMat.colors._Color ?? [1, 1, 1, 1];
                const tnt = psMat.colors._TintColor ?? [1 / m, 1 / m, 1 / m, 1 / m];
                const cr = cOv?.[0] ?? col[0];
                const cg = cOv?.[1] ?? col[1];
                const cb = cOv?.[2] ?? col[2];
                const ca = cOv?.[3] ?? col[3];
                const tr = (tOv?.[0] ?? tnt[0]) * m;
                const tg = (tOv?.[1] ?? tnt[1]) * m;
                const tb = (tOv?.[2] ?? tnt[2]) * m;
                const ta = (tOv?.[3] ?? tnt[3]) * m;
                tintOverride = [cr * tr, cg * tg, cb * tb, ca * ta * (fadeOv ?? 1) * factor];
              }
            }

            const stOv = mergedRootFloats?.matMainStOverrides.get(node.relPathHash);
            let mainSt: Vec4 | null = null;
            if (stOv && psMat) {
              mainSt = [
                stOv[0] ?? psMat.mainTexScale[0],
                stOv[1] ?? psMat.mainTexScale[1],
                stOv[2] ?? psMat.mainTexOffset[0],
                stOv[3] ?? psMat.mainTexOffset[1],
              ];
            }

            const psBatches = psInst.buildDrawBatches(
              nWorld,
              camMats.effectivePos,
              camMats.right,
              camMats.up,
              camMats.forward,
              camMats.viewMat,
              inst.scene,
              ovrSort,
              tintOverride,
              mainSt,
              scrollOff,
              distortAmt,
              inst.isCutIn ? this.cutInCam.near : this.battleCam.near,
              node === inst.prefab.orderedNodes[0] ? inst.scale : mergedRootPose.get(node.relPath)?.scale ?? node.localScale,
              camMats.projMat[5],
            );
            const subOffset = mergedRootFloats?.matSubStOffset.get(node.relPathHash);
            for (const batch of psBatches) {
              const id = this.parts.recordEffect('particle', inst.containerPath, node.gameObjectPid, node.name, batch);
              if (id && this.hiddenEffects.has(id)) continue;
              if (subOffset) {
                batch.subUvOffset = [
                  subOffset[0] ?? batch.subUvOffset?.[0] ?? 0,
                  subOffset[1] ?? batch.subUvOffset?.[1] ?? 0,
                ];
              }
              applyDistortionScroll(batch, psMat, effElapsed, spFl, node.shaderParamAnim);
              outBatches.push(batch);
            }
          }
        }

        // Rigid non-skinned MeshRenderer
        if (effActive && !inst.containerPath.startsWith('/Bg/') && node.meshRenderer && node.meshRenderer.enabled && node.meshRenderer.meshPid !== 0n) {
          const mesh = inst.scene.meshes.get(node.meshRenderer.meshPid);
          const mat = inst.scene.materials.get(node.meshRenderer.materialPids[0] ?? 0n);
          if (mesh && mat && mesh.subMeshes.length > 0) {
            const ovrEn = mergedRootFloats?.rendererEnabled.get(node.relPathHash);
            if (ovrEn === false) continue;
            const uvScr = mergedRootFloats?.uvScrollOffset.get(node.relPathHash);
            const spFl = mergedRootFloats?.shaderParamFloats.get(node.relPathHash);
            const vp = [
              camMats.viewMat[8] * nWorld[3] + camMats.viewMat[9] * nWorld[7] + camMats.viewMat[10] * nWorld[11] + camMats.viewMat[11],
            ][0];
            for (let si = 0; si < mesh.subMeshes.length; si++) {
              const smMat = inst.scene.materials.get(node.meshRenderer.materialPids[si] ?? mat.pathId) ?? mat;
              const tex = smMat.mainTexKey ? inst.scene.resolvedTextures.get(smMat.mainTexKey) ?? null : null;
              const { scrollOff, distortAmt } = resolveNodeUvScrollAndDistort(
                smMat,
                spFl,
                node.shaderParamAnim,
                uvScr,
                node.uvScroll,
                effElapsed,
              );
              const batch: SceneDrawBatch = {
                positions: mesh.positions,
                uvs: mesh.uv0 ?? new Float32Array(mesh.vertexCount * 2),
                vertexColors: mesh.colors,
                indices: mesh.subMeshes[si],
                modelMatrix: nWorld,
                texture: tex,
                subTexture: smMat.subTexKey ? inst.scene.resolvedTextures.get(smMat.subTexKey) : undefined,
                subUvScale: smMat.subTexScale,
                subUvOffset: smMat.subTexOffset,
                tint: [smMat.tintColor[0], smMat.tintColor[1], smMat.tintColor[2],
                  smMat.tintColor[3] * effectAlpha(smMat, mergedRootFloats, node.relPathHash)],
                uvScale: smMat.mainTexScale,
                uvOffset: [smMat.mainTexOffset[0] + scrollOff[0], smMat.mainTexOffset[1] + scrollOff[1]],
                blendKind: smMat.blendKind,
                stencil: smMat.stencil,
                zWrite: smMat.zWrite,
                zTest: smMat.zTest,
                cullMode: smMat.cullMode,
                alphaCutoff: smMat.alphaCutoff,
                renderQueue: smMat.renderQueue,
                sortingOrder: mergedRootFloats?.sortingOrder.get(node.relPathHash) ?? node.meshRenderer.sortingOrder,
                sortingFudge: 0,
                hasDistort: smMat.hasDistortSubTex,
                distortAmount: distortAmt,
                viewDepth: vp,
              };
              applyDistortionScroll(batch, smMat, effElapsed, spFl, node.shaderParamAnim);
              const id = this.parts.recordEffect('mesh', inst.containerPath, node.gameObjectPid, node.name, batch);
              if (!id || !this.hiddenEffects.has(id)) outBatches.push(batch);
            }
          }
        }
      }
    }

    this.lastSimTime = t;

    // 4. Dual camera render + composite + FadeEvent
    rasterizer.renderPass(battleBatches, battleMats.viewProjMat, [0, 0, 0, 0]);
    if (cutInBatches.length > 0) {
      rasterizer.renderPass(cutInBatches, cutInMats.viewProjMat, null);
    }

    let maxFade: RGBA | null = null;
    for (const fd of this.activeFades) {
      // Remove only the time-zero white overlay. Keep the underlying scene and its alpha.
      if (opening === 'transparent' && fd.firetime === 0 &&
          fd.colour[0] === 1 && fd.colour[1] === 1 && fd.colour[2] === 1) continue;
      const el = t - fd.firetime;
      if (el >= 0 && el <= fd.duration) {
        const a = fd.curve ? Math.max(0, Math.min(1, evalUnityCurve(fd.curve, el, 0))) : 0;
        const effA = a * fd.colour[3];
        if (!maxFade || effA > maxFade[3]) {
          maxFade = [fd.colour[0], fd.colour[1], fd.colour[2], effA];
        }
      }
    }
    if (maxFade && maxFade[3] > 0.002) {
      rasterizer.applyFade(maxFade);
    }
  }
}

function effectAlpha(mat: ParsedMaterial, sample: ClipFloatSample | null, path: number): number {
  return mat.alphaFactor === undefined ? 1 : sample?.alphaFactor.get(path) ?? mat.alphaFactor;
}

function resolveShaderParamByName(
  anim: ParsedShaderParamAnim | null,
  spFl: ShaderParamFloats | undefined,
  propName: string,
): number | undefined {
  if (!anim) return undefined;
  if (anim.floatNameA === propName) return spFl?.a ?? anim.floatValueA;
  if (anim.floatNameB === propName) return spFl?.b ?? anim.floatValueB;
  if (anim.floatNameC === propName) return spFl?.c ?? anim.floatValueC;
  if (anim.floatNameD === propName) return spFl?.d ?? anim.floatValueD;
  return undefined;
}

// The Noble distortion shaders scroll the offset map separately from the main atlas.
// Both coordinates use the offset map's green channel, before texture ST.
function isNobleDistortion(mat: ParsedMaterial) {
  return mat.shaderName === 'Hidden/Noble/Distortion' || mat.shaderName === 'Hidden/Noble/Distortion_r1';
}

function applyDistortionScroll(
  batch: SceneDrawBatch, mat: ParsedMaterial | undefined, elapsed: number,
  floats: Parameters<typeof resolveShaderParamByName>[1],
  anim: ParsedShaderParamAnim | null,
) {
  if (!batch.subTexture || !mat || !isNobleDistortion(mat)) return;
  const param = (name: string) => resolveShaderParamByName(anim, floats, name) ?? mat.floats[name] ?? 0;
  const dt = elapsed / 20;
  batch.greenDistortion = true;
  batch.alphaMask = mat.alphaMask;
  batch.minWorldY = -param('_y0') - (resolveShaderParamByName(anim, floats, '_y_offset') ?? mat.floats._y_offset ?? 5000);
  batch.offsetAlphaMask = mat.floats._Use_OffsetMapAlpha_Mask === 1;
  batch.distortAmount = param('_InvFade');
  const scale = batch.subUvScale ?? [1, 1];
  batch.subUvOffset = [
    (batch.subUvOffset?.[0] ?? 0) - dt * (floats?.two0 ?? param('_twoValue0')) * scale[0],
    (batch.subUvOffset?.[1] ?? 0) - dt * (floats?.two1 ?? param('_twoValue1')) * scale[1],
  ];
  batch.uvOffset = [
    batch.uvOffset[0] - dt * (floats?.three0 ?? param('_threeValue0')) * batch.uvScale[0],
    batch.uvOffset[1] - dt * param('_threeValue1') * batch.uvScale[1],
  ];
}

/** Combine UVScroll offset with Hidden/Noble `_Useuv_Animation` (`_twoValue0`/`_twoValue1` * `_Time.x`), and resolve distortion only for distortion shaders. */
function resolveNodeUvScrollAndDistort(
  mat: ParsedMaterial | undefined,
  spFl: ShaderParamFloats | undefined,
  shaderParamAnim: ParsedShaderParamAnim | null,
  uvScr: [number?, number?] | undefined,
  nodeUvScroll: ParsedUVScroll | null,
  effElapsed: number,
): { scrollOff: Vec2; distortAmt: number } {
  let sx = uvScr?.[0] ?? nodeUvScroll?.offsetX ?? 0;
  let sy = uvScr?.[1] ?? nodeUvScroll?.offsetY ?? 0;

  if (mat && !isNobleDistortion(mat) && (mat.floats._Useuv_Animation ?? 0) > 0.5) {
    const uMove =
      spFl?.two0 ??
      resolveShaderParamByName(shaderParamAnim, spFl, '_twoValue0') ??
      mat.floats._twoValue0 ??
      0;
    const vMove =
      spFl?.two1 ??
      resolveShaderParamByName(shaderParamAnim, spFl, '_twoValue1') ??
      mat.floats._twoValue1 ??
      0;
    const unityTimeX = effElapsed / 20.0;
    sx -= uMove * unityTimeX;
    sy -= vMove * unityTimeX;
  }

  let distortAmt = 0;
  if (mat?.hasDistortSubTex) {
    distortAmt =
      resolveShaderParamByName(shaderParamAnim, spFl, '_DistortionStrength') ??
      resolveShaderParamByName(shaderParamAnim, spFl, '_Distortion') ??
      mat.floats._DistortionStrength ??
      spFl?.b ??
      shaderParamAnim?.floatValueB ??
      0;
  }

  return { scrollOff: [sx, sy], distortAmt };
}

function parseInlineCurveKeys(arr: any[]) {
  return arr.map((k: any) => ({
    time: Number(k.time ?? 0),
    value: Number(k.value ?? 0),
    inTangent: k.inSlope !== null && Number.isFinite(Number(k.inSlope)) ? Number(k.inSlope) : Infinity,
    outTangent: k.outSlope !== null && Number.isFinite(Number(k.outSlope)) ? Number(k.outSlope) : Infinity,
    weightedMode: Number(k.weightedMode ?? 0),
    inWeight: Number(k.inWeight ?? 0.33333334),
    outWeight: Number(k.outWeight ?? 0.33333334),
  }));
}
