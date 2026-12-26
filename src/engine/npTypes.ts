import type { DecodedTexture } from './unityBundle';

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];
export type RGBA = [number, number, number, number];

export interface UnityKeyframe {
  time: number;
  value: number;
  inTangent: number;
  outTangent: number;
  weightedMode: number;
  inWeight: number;
  outWeight: number;
}

export interface UnityAnimCurve {
  keys: UnityKeyframe[];
  preInfinity: number;
  postInfinity: number;
}

/** minMaxState: 0=Constant, 1=Curve, 2=RandomBetweenTwoCurves, 3=RandomBetweenTwoConstants */
export interface MinMaxCurve {
  mode: number;
  scalar: number;
  minScalar: number;
  maxCurve: UnityAnimCurve | null;
  minCurve: UnityAnimCurve | null;
}

export interface GradientColorKey {
  t: number;
  r: number;
  g: number;
  b: number;
}

export interface GradientAlphaKey {
  t: number;
  a: number;
}

export interface UnityGradient {
  mode: number; // 0=Blend, 1=Fixed
  colorKeys: GradientColorKey[];
  alphaKeys: GradientAlphaKey[];
}

/** minMaxState: 0=Color, 1=Gradient, 2=RandomTwoColors, 3=RandomTwoGradients, 4=RandomColor */
export interface MinMaxGradient {
  mode: number;
  minColor: RGBA;
  maxColor: RGBA;
  maxGradient: UnityGradient | null;
  minGradient: UnityGradient | null;
}

export type BlendKind = 'opaque' | 'cutout' | 'alpha' | 'add' | 'screen' | 'mulThenAdd' | 'muladd' | 'mul' | 'sub';

export interface StencilState {
  compare: number;
  pass: number;
  ref: number;
}

export interface ParsedMaterial {
  skinDepthScale?: number;
  skinCutoff?: number;
  pathId: bigint;
  name: string;
  shaderName: string;
  mainTexKey: string | null;
  mainTexPid: bigint;
  mainTexScale: Vec2;
  mainTexOffset: Vec2;
  alphaMask?: { texture: DecodedTexture; scale: Vec2; offset: Vec2 };
  subTexKey: string | null;
  subTexPid: bigint;
  subTexScale: Vec2;
  subTexOffset: Vec2;
  hasSeparateAlpha: boolean;
  hasDistortSubTex: boolean;
  colorPropName: '_TintColor' | '_Color';
  tintColor: RGBA;
  tintMultiplier: number;
  alphaFactor?: number;
  alphaCutoff: number;
  blendModeNum: number;
  blendSrc: number;
  blendDst: number;
  blendKind: BlendKind;
  stencil?: StencilState;
  zWrite: boolean;
  zTest: 'always' | 'lequal';
  cullMode: 0 | 1 | 2;
  renderQueue: number;
  floats: Record<string, number>;
  colors: Record<string, RGBA>;
}

export interface ParsedMesh {
  pathId: bigint;
  name: string;
  vertexCount: number;
  positions: Float32Array;
  normals: Float32Array | null;
  colors: Float32Array | null;
  uv0: Float32Array | null;
  uv1: Float32Array | null;
  subMeshes: Uint32Array[];
}

export interface ParsedMeshRenderer {
  pathId: bigint;
  gameObjectPid: bigint;
  enabled: boolean;
  meshPid: bigint;
  materialPids: bigint[];
  sortingOrder: number;
}

export interface ParsedParticleRenderer {
  pathId: bigint;
  gameObjectPid: bigint;
  enabled: boolean;
  renderMode: number; // 0=Billboard, 1=Stretched, 2=Horiz, 3=Vert, 4=Mesh, 5=None
  renderAlignment: number; // 0=View, 1=World, 2=Local, 3=Facing, 4=Velocity
  sortMode: number; // 0=None, 1=Distance, 2=OldestInFront, 3=YoungestInFront
  sortingOrder: number;
  sortingFudge: number;
  minParticleSize: number;
  maxParticleSize: number;
  cameraVelocityScale: number;
  velocityScale: number;
  lengthScale: number;
  normalDirection: number;
  pivot: Vec3;
  flip: Vec3;
  freeformStretching: boolean;
  rotateWithStretchDirection: boolean;
  meshPids: bigint[];
  meshWeights: number[];
  materialPids: bigint[];
}

export interface ParsedParticleBurst {
  time: number;
  count: MinMaxCurve;
  cycleCount: number;
  repeatInterval: number;
  probability: number;
}

export interface ParsedParticleSystem {
  pathId: bigint;
  gameObjectPid: bigint;
  lengthInSec: number;
  ringBufferMode: number;
  simulationSpeed: number;
  looping: boolean;
  prewarm: boolean;
  playOnAwake: boolean;
  scalingMode: number; // 0=Hierarchy, 1=Local, 2=Shape
  moveWithTransform: number; // 0=Local, 1=World, 2=Custom
  randomSeed: number;
  autoRandomSeed: boolean;
  startDelay: MinMaxCurve;
  trail?: {
    ratio: number;
    lifetime: MinMaxCurve;
    minVertexDistance: number;
    worldSpace: boolean;
    sizeAffectsWidth: boolean;
    sizeAffectsLifetime: boolean;
    inheritParticleColor: boolean;
    width: MinMaxCurve;
    colorOverLifetime: MinMaxGradient;
    colorOverTrail: MinMaxGradient;
  };
  startLifetime: MinMaxCurve;
  startSpeed: MinMaxCurve;
  startSize3D: boolean;
  startSizeX: MinMaxCurve;
  startSizeY: MinMaxCurve;
  startSizeZ: MinMaxCurve;
  startRotation3D: boolean;
  startRotationX: MinMaxCurve;
  startRotationY: MinMaxCurve;
  startRotationZ: MinMaxCurve;
  randomizeRotationDirection: number;
  startColor: MinMaxGradient;
  gravityModifier: MinMaxCurve;
  maxNumParticles: number;

  emissionEnabled: boolean;
  rateOverTime: MinMaxCurve;
  rateOverDistance: MinMaxCurve;
  bursts: ParsedParticleBurst[];

  shapeEnabled: boolean;
  shapeType: number;
  angle: number;
  length: number;
  radius: number;
  radiusThickness: number;
  donutRadius: number;
  arc: number;
  arcMode: number;
  arcSpread: number;
  boxThickness: Vec3;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  alignToDirection: boolean;
  randomDirectionAmount: number;
  sphericalDirectionAmount: number;
  randomPositionAmount: number;
  shapeMeshPid: bigint;

  colorOverLifetimeEnabled: boolean;
  colorOverLifetime: MinMaxGradient;

  sizeOverLifetimeEnabled: boolean;
  sizeSeparateAxes: boolean;
  sizeX: MinMaxCurve;
  sizeY: MinMaxCurve;
  sizeZ: MinMaxCurve;

  rotationOverLifetimeEnabled: boolean;
  rotSeparateAxes: boolean;
  rotX: MinMaxCurve;
  rotY: MinMaxCurve;
  rotZ: MinMaxCurve;

  velocityOverLifetimeEnabled: boolean;
  velSpace: number; // 0=Local, 1=World
  velX: MinMaxCurve;
  velY: MinMaxCurve;
  velZ: MinMaxCurve;
  orbitalX: MinMaxCurve;
  orbitalY: MinMaxCurve;
  orbitalZ: MinMaxCurve;
  radial: MinMaxCurve;
  speedModifier: MinMaxCurve;

  forceOverLifetimeEnabled: boolean;
  forceSpace: number; // 0=Local, 1=World
  forceX: MinMaxCurve;
  forceY: MinMaxCurve;
  forceZ: MinMaxCurve;

  inheritVelocityEnabled: boolean;
  inheritMode: number;
  inheritCurve: MinMaxCurve;

  uvEnabled: boolean;
  uvMode: number; // 0=Grid, 1=Sprites
  uvTimeMode: number; // 0=Lifetime, 1=Speed, 2=FPS
  uvFps: number;
  uvFrameOverTime: MinMaxCurve;
  uvStartFrame: MinMaxCurve;
  uvTilesX: number;
  uvTilesY: number;
  uvAnimationType: number; // 0=WholeSheet, 1=SingleRow
  uvRowIndex: number;
  uvRowMode: number; // 0=Custom, 1=Random, 2=MeshIndex
  uvCycles: number;
  uvFlipU: number;
  uvFlipV: number;

  colorBySpeedEnabled: boolean;
  colorBySpeed: MinMaxGradient;
  colorBySpeedRange: Vec2;

  sizeBySpeedEnabled: boolean;
  sizeBySpeedSeparateAxes: boolean;
  sizeBySpeedRange: Vec2;
  sizeBySpeedX: MinMaxCurve;
  sizeBySpeedY: MinMaxCurve;
  sizeBySpeedZ: MinMaxCurve;

  clampVelocityEnabled: boolean;
  clampLimit: MinMaxCurve;
  clampDampen: number;

  subEmitters: {
    emitterPsPid: bigint;
    type: number; // 0=Birth, 1=Collision, 2=Death, 3=Trigger, 4=Manual
  }[];
}

export interface ParsedUVScroll {
  pathId: bigint;
  gameObjectPid: bigint;
  enabled: boolean;
  offsetX: number;
  offsetY: number;
}

export interface ParsedAnimationComp {
  gameObjectPid: bigint;
  enabled: boolean;
  playAutomatically: boolean;
  wrapMode: number;
  defaultClipPid: bigint;
  states: { name: string; clipPid: bigint }[];
}

export interface ParsedShaderParamAnim {
  gameObjectPid: bigint;
  rootObjectGoPid: bigint;
  enabled: boolean;
  floatNameA: string;
  floatValueA: number;
  floatNameB: string;
  floatValueB: number;
  floatNameC: string;
  floatValueC: number;
  floatNameD: string;
  floatValueD: number;
  vec2NameA: string;
  vec2ValueA: Vec2;
  vec2NameB: string;
  vec2ValueB: Vec2;
}

export interface ParsedPrefabNode {
  gameObjectPid: bigint;
  transformPid: bigint;
  parentTransformPid: bigint;
  childTransformPids: bigint[];
  name: string;
  relPath: string;
  relPathHash: number;
  layer: number;
  isActive: boolean;
  localPosition: Vec3;
  localRotation: Vec4;
  localScale: Vec3;
  meshRenderer: ParsedMeshRenderer | null;
  particleSystem: ParsedParticleSystem | null;
  particleRenderer: ParsedParticleRenderer | null;
  uvScroll: ParsedUVScroll | null;
  animation: ParsedAnimationComp | null;
  shaderParamAnim: ParsedShaderParamAnim | null;
}

export interface ParsedPrefabTree {
  rootName: string;
  rootTransformPid: bigint;
  nodesByGoPid: Map<bigint, ParsedPrefabNode>;
  nodesByTransformPid: Map<bigint, ParsedPrefabNode>;
  nodesByRelPath: Map<string, ParsedPrefabNode>;
  nodesByPathHash: Map<number, ParsedPrefabNode[]>;
  orderedNodes: ParsedPrefabNode[];
  /** Default animation clip referenced on root/children */
  primaryClipPid: bigint | null;
}

export interface BundleSceneData {
  materials: Map<bigint, ParsedMaterial>;
  meshes: Map<bigint, ParsedMesh>;
  prefabs: Map<string, ParsedPrefabTree>;
  clipsByName: Map<string, any>;
  clipsByPid: Map<bigint, any>;
  /** GameObject pathId -> owning root prefab name */
  goPidToRootName: Map<bigint, string>;
  /** ParticleSystem pathId -> GameObject pathId */
  psPidToGoPid: Map<bigint, bigint>;
  /** Transform pathId -> node across entire bundle */
  nodesByTransformPid: Map<bigint, ParsedPrefabNode>;
  /** GameObject pathId -> node across entire bundle */
  nodesByGoPid: Map<bigint, ParsedPrefabNode>;
  /** Combined/resolved textures keyed by decoded texture key OR mainTex+subTex merged alpha key */
  resolvedTextures: Map<string, DecodedTexture>;
  texturesByPid: Map<bigint, DecodedTexture>;
}

export interface ParsedPropertyInfo {
  componentType: string;
  propertyName: string;
  fieldName: string;
  propertyType: number;
  curves: (UnityAnimCurve | null)[];
  baseBool: boolean;
  baseFloat: number;
  baseVector2: Vec2;
  baseVector3: Vec3;
  baseVector4: Vec4;
  baseQuat: Vec4;
  baseColour: RGBA;
}

export interface ParsedTimelineEvent {
  type: string;
  firetime: number;
  duration: number;
  fields: Record<string, any>;
}

export interface ParsedTimelineContainer {
  affectedObjectPath: string;
  index: number;
  propertyCurves: ParsedPropertyInfo[];
  events: ParsedTimelineEvent[];
}

export interface ParsedSequenceData {
  duration: number;
  playbackRate: number;
  containers: ParsedTimelineContainer[];
  allEvents: { containerPath: string; event: ParsedTimelineEvent }[];
}

/** Unified 3D geometry + material batch rendered by sceneRasterizer */
export interface SceneDrawBatch {
  splitAlpha?: number;
  edgeCutoff?: number;
  alphaPass?: 'solid' | 'edge';
  /** World transform or already world-space vertices: if modelMatrix is null, positions are world-space */
  positions: Float32Array;
  uvs: Float32Array;
  uv1?: Float32Array | null;
  vertexColors?: Float32Array | null;
  indices: Uint32Array;
  modelMatrix: Float64Array | null;
  texture: DecodedTexture | null;
  alphaMask?: ParsedMaterial['alphaMask'];
  subTexture?: DecodedTexture | null;
  /** RGB+A linear or sRGB tint multiplier (already scaled by 2x for _TintColor shaders) */
  tint: RGBA;
  addColor?: Vec3;
  uvScale: Vec2;
  uvOffset: Vec2;
  subUvScale?: Vec2;
  subUvOffset?: Vec2;
  blendKind: BlendKind;
  stencil?: StencilState;
  zWrite: boolean;
  zTest: 'always' | 'lequal';
  cullMode: 0 | 1 | 2;
  alphaCutoff: number;
  renderQueue?: number;
  sortingOrder: number;
  sortingFudge: number;
  /** Distort / shader special flags */
  minWorldY?: number;
  offsetAlphaMask?: boolean;
  greenDistortion?: boolean;
  hasDistort: boolean;
  distortAmount: number;
  /** Estimated camera-space Z depth computed prior to sorting */
  viewDepth?: number;
}
