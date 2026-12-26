import { evalMinMaxCurve, evalMinMaxGradient } from './curves';
import {
  eulerDegToQuat,
  lookRotationQuat,
  mat4Invert,
  quatMul,
  quatRotateVec3,
  transformDirMat4,
  transformPointMat4,
} from './camera3d';
import { trs } from './math';
import type {
  BundleSceneData,
  ParsedMaterial,
  ParsedMesh,
  ParsedParticleRenderer,
  ParsedParticleSystem,
  RGBA,
  SceneDrawBatch,
  Vec2,
  Vec3,
  Vec4,
} from './npTypes';

import type { DecodedTexture } from './unityBundle';

// A compressed flipbook can retain low alpha around an otherwise empty
// perimeter. Dozens of overlapping billboards amplify it into hard seams.
// Give only soft-edged cells a transparent gutter; never change the atlas
// shared by meshes, other sheet layouts, or the texture catalogue.
const sheetCache = new WeakMap<DecodedTexture, Map<string, DecodedTexture>>();
function softParticleSheet(tex: DecodedTexture, columns: number, rows: number): DecodedTexture {
  const w = tex.width / columns, h = tex.height / rows;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) return tex;
  const key = columns + 'x' + rows;
  let cache = sheetCache.get(tex);
  if (!cache) sheetCache.set(tex, cache = new Map());
  const cached = cache.get(key);
  if (cached) return cached;
  const offsets: number[] = [];
  for (let x = 0; x < w; x++) offsets.push(x, (h - 1) * tex.width + x);
  for (let y = 1; y < h - 1; y++) offsets.push(y * tex.width, y * tex.width + w - 1);
  let result = tex;
  for (let y = 0; y < tex.height; y += h) {
    for (let x = 0; x < tex.width; x += w) {
      const start = (y * tex.width + x) * 4 + 3;
      let peak = 0, sum = 0;
      for (const offset of offsets) {
        const a = tex.rgba[start + offset * 4];
        peak = Math.max(peak, a);
        sum += a;
      }
      if (!peak || peak > 32 || sum > offsets.length * 2) continue;
      if (result === tex) result = { ...tex, rgba: tex.rgba.slice() };
      for (const offset of offsets) result.rgba[start + offset * 4] = 0;
    }
  }
  cache.set(key, result);
  return result;
}

// Full-texture ring masks can contain an opaque black matte around a
// transparent opening. Drop only the border-connected matte on export.
const matteCache = new WeakMap<DecodedTexture, DecodedTexture>();
function ringTexture(tex: DecodedTexture): DecodedTexture {
  const cached = matteCache.get(tex);
  if (cached) return cached;
  matteCache.set(tex, tex);
  const { width: w, height: h, rgba } = tex;
  const black = (i: number) => rgba[i + 3] === 255 && Math.max(rgba[i], rgba[i + 1], rgba[i + 2]) <= 8;
  if (rgba[4 * (Math.floor(h / 2) * w + Math.floor(w / 2)) + 3] !== 0) return tex;
  for (let x = 0; x < w; x++) if (!black(4 * x) || !black(4 * ((h - 1) * w + x))) return tex;
  for (let y = 0; y < h; y++) if (!black(4 * y * w) || !black(4 * (y * w + w - 1))) return tex;
  const result = { ...tex, rgba: rgba.slice() };
  const stack = [0];
  while (stack.length) {
    const i = stack.pop()!;
    if (!result.rgba[i + 3] || !black(i)) continue;
    result.rgba[i + 3] = 0;
    stack.push(i - 4, i + 4, i - w * 4, i + w * 4);
  }
  matteCache.set(tex, result);
  return result;
}

interface LiveParticle {
  trail?: { age: number; pos: Vec3 }[];
  id: number;
  age: number;
  lifetime: number;
  pos: Vec3;
  vel: Vec3;
  rotDeg: Vec3;
  startSize: Vec3;
  startColor: RGBA;
  startSpeed: number;
  randSize: number;
  randRot: number;
  randColor: number;
  randUv: number;
  randVel: number;
  randForce: number;
  randRow: number;
  meshIndex: number;
}

class XorShift32 {
  private s: number;
  constructor(seed: number) {
    this.s = (seed >>> 0) || 0x13579bdf;
  }
  next(): number {
    let x = this.s;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.s = x >>> 0;
    return this.s / 4294967296;
  }
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }
}

function worldScaleFromMat4(m: ArrayLike<number>): Vec3 {
  return [
    Math.hypot(m[0], m[4], m[8]),
    Math.hypot(m[1], m[5], m[9]),
    Math.hypot(m[2], m[6], m[10]),
  ];
}

function worldQuatFromMat4(m: ArrayLike<number>): Vec4 {
  const sx = Math.hypot(m[0], m[4], m[8]) || 1;
  const sy = Math.hypot(m[1], m[5], m[9]) || 1;
  const sz = Math.hypot(m[2], m[6], m[10]) || 1;
  const fwd: Vec3 = [m[2] / sz, m[6] / sz, m[10] / sz];
  const up: Vec3 = [m[1] / sy, m[5] / sy, m[9] / sy];
  void sx;
  return lookRotationQuat(fwd, up);
}

function evalAxisFlip(prob: number, particleId: number, salt: number): boolean {
  if (prob >= 1) return true;
  if (prob <= 0) return false;
  const h = (Math.imul((particleId + 1) | 0, 0x9e3779b1) ^ salt) >>> 0;
  return h / 4294967296 < prob;
}

export class ParticleSystemInstance {
  readonly ps: ParsedParticleSystem;
  readonly psr: ParsedParticleRenderer;
  private rng: XorShift32;
  private particles: LiveParticle[] = [];
  private nextId = 1;
  private totalTime = 0;
  private emTime = 0;
  private emitCarry = 0;
  private distCarry = 0;
  private prevEmitterPos: Vec3 | null = null;
  private burstState: number[] = [];
  private delayLeft = 0;
  private active = false;
  private stopped = false;
  private source?: ParticleSystemInstance;
  private children: ParticleSystemInstance[] = [];
  private emitterMatrix?: ArrayLike<number>;

  // A continuous Birth system emits along each living particle's path.
  // Keep the child pool (and its maxParticles) shared across all sources.
  linkBirthSource(parent: ParticleSystemInstance): void {
    const ps = this.ps;
    if (this.source || parent === this || ps.bursts.length || ps.rateOverTime.mode !== 0 ||
        ps.rateOverTime.scalar <= 0 || ps.startDelay.scalar || ps.rateOverDistance.scalar) return;
    for (let ancestor: ParticleSystemInstance | undefined = parent; ancestor; ancestor = ancestor.source) {
      if (ancestor === this) return;
    }
    this.source = parent;
    parent.children.push(this);
  }

  get followsSource(): boolean { return !!this.source; }

  setEmitterMatrix(matrix?: ArrayLike<number>): void { this.emitterMatrix = matrix; }

  private advanceChildren(dt: number, matrix: ArrayLike<number>): void {
    for (const child of this.children) {
      const target = child.emitterMatrix;
      if (!target || !child.active) continue;
      const ps = child.ps;
      const speed = ps.simulationSpeed / Math.max(1e-6, this.ps.simulationSpeed);
      if (speed <= 0) continue;
      child.stepInternal(dt * speed, target, null);
      if (!ps.emissionEnabled) continue;
      const inverse = ps.moveWithTransform === 0 ? mat4Invert(target) : null;
      const rate = ps.rateOverTime.scalar;
      for (const p of this.particles) {
        const age = p.age * speed;
        const end = ps.looping ? age : Math.min(age, ps.lengthInSec);
        const first = Math.floor(Math.max(0, age - dt * speed) * rate + 1e-6) + 1;
        const last = Math.floor(end * rate + 1e-6);
        if (first > last) continue;
        const world = this.ps.moveWithTransform === 0 ? transformPointMat4(matrix, ...p.pos) : p.pos;
        const offset = inverse ? transformPointMat4(inverse, ...world) : world;
        for (let tick = first; tick <= last; tick++) {
          const time = tick / rate;
          child.spawnParticle(Math.max(0, age - time), (time / ps.lengthInSec) % 1, target,
            [0, 0, 0], null, offset);
        }
      }
      child.advanceChildren(dt * speed, target);
    }
  }

  // Dynamic runtime overrides driven by effect .anim clips
  overrideRadius: number | null = null;
  overrideScaleX: number | null = null;

  constructor(ps: ParsedParticleSystem, psr: ParsedParticleRenderer, seedOffset = 0) {
    this.ps = ps;
    this.psr = psr;
    const baseSeed = ps.autoRandomSeed
      ? Number((ps.gameObjectPid ^ BigInt(seedOffset * 2654435761)) & 0xffffffffn) >>> 0
      : ps.randomSeed >>> 0;
    this.rng = new XorShift32(baseSeed || 1234567);
    this.reset(true);
  }

  reset(isStart: boolean): void {
    // Paired emitters share a seed so their shape samples line up.
    if (!this.ps.autoRandomSeed) {
      this.rng = new XorShift32(this.ps.randomSeed || 1234567);
      this.nextId = 1;
    }
    this.particles = [];
    this.totalTime = 0;
    this.emTime = 0;
    this.emitCarry = 0;
    this.distCarry = 0;
    this.prevEmitterPos = null;
    this.burstState = this.ps.bursts.map(() => 0);
    this.delayLeft = Math.max(0, evalMinMaxCurve(this.ps.startDelay, 0, this.rng.next()));
    this.stopped = false;
    this.active = isStart && this.ps.playOnAwake;
  }

  restart(worldMat: ArrayLike<number>): void {
    this.reset(false);
    this.active = true;
    this.stopped = false;
    if (this.source) return;
    if (this.ps.prewarm && this.ps.looping) {
      const steps = Math.max(10, Math.min(90, Math.ceil(this.ps.lengthInSec * 30)));
      const subDt = this.ps.lengthInSec / steps;
      this.delayLeft = 0;
      for (let i = 0; i < steps; i++) {
        this.stepInternal(subDt, worldMat, null);
        this.advanceChildren(subDt, worldMat);
      }
    }
  }

  /** Step simulation up to dt seconds; returns sub-emitter triggers { psPid, pos } for Birth/Death if needed */
  step(dt: number, worldMat: ArrayLike<number>, subBirthCallback?: (psPid: bigint, pos: Vec3) => void): void {
    if (!this.active || dt <= 0) return;
    const scaledDt = dt * Math.max(0, this.ps.simulationSpeed);
    if (scaledDt <= 1e-7) return;
    const maxStep = 1 / 60;
    let rem = scaledDt;
    let safety = 0;
    while (rem > 1e-6 && safety++ < 240) {
      const h = Math.min(maxStep, rem);
      this.stepInternal(h, worldMat, subBirthCallback ?? null);
      this.advanceChildren(h, worldMat);
      rem -= h;
    }
  }

  private sampleShapeSpawn(): { localPos: Vec3; localDir: Vec3 } {
    const ps = this.ps;
    if (!ps.shapeEnabled) {
      return { localPos: [0, 0, 0], localDir: [0, 0, 1] };
    }
    const radius = Math.max(1e-5, this.overrideRadius ?? ps.radius);
    const sScaleX = this.overrideScaleX ?? ps.scale[0];
    let pos: Vec3 = [0, 0, 0];
    let dir: Vec3 = [0, 0, 1];
    const t = ps.shapeType;

    if (t === 0 || t === 1 || t === 2 || t === 3) {
      // Sphere (0), SphereShell (1), Hemisphere (2), HemisphereShell (3)
      const isHemi = t === 2 || t === 3;
      const isShell = t === 1 || t === 3;
      const u = this.rng.range(-1, 1);
      const phi = this.rng.range(0, Math.PI * 2);
      const rxy = Math.sqrt(Math.max(0, 1 - u * u));
      let dx = rxy * Math.cos(phi);
      let dy = rxy * Math.sin(phi);
      let dz = u;
      if (isHemi && dz < 0) dz = -dz;
      const rMin = isShell ? 1 : Math.max(0, 1 - ps.radiusThickness);
      const r = radius * Math.cbrt(this.rng.range(rMin * rMin * rMin, 1));
      pos = [dx * r, dy * r, dz * r];
      dir = [dx, dy, dz];
    } else if (t === 4 || t === 7 || t === 8 || t === 9) {
      // Cone (4=Base, 7=Shell, 8=Volume, 9=VolumeShell)
      const isVol = t === 8 || t === 9;
      const isShell = t === 7 || t === 9;
      const theta = (this.rng.next() * Math.max(0.01, ps.arc) * Math.PI) / 180;
      const rInner = isShell ? 1 : Math.max(0, 1 - ps.radiusThickness);
      const radFrac = Math.sqrt(this.rng.range(rInner * rInner, 1));
      const baseR = radius * radFrac;
      const bx = Math.cos(theta) * baseR;
      const by = Math.sin(theta) * baseR;
      const tanA = Math.tan((Math.max(0, Math.min(89.9, ps.angle)) * Math.PI) / 180);
      const vx = Math.cos(theta) * radFrac * tanA;
      const vy = Math.sin(theta) * radFrac * tanA;
      const len = isVol ? this.rng.range(0, ps.length) : 0;
      pos = [bx + vx * len, by + vy * len, len];
      const dl = Math.hypot(vx, vy, 1) || 1;
      dir = [vx / dl, vy / dl, 1 / dl];
    } else if (t === 5 || t === 16 || t === 17) {
      // Box (5), BoxShell (16), BoxEdge (17) -> Unity Box has extents +/- 0.5 * scale
      pos = [
        this.rng.range(-0.5, 0.5),
        this.rng.range(-0.5, 0.5),
        this.rng.range(-0.5, 0.5),
      ];
      dir = [0, 0, 1];
    } else if (t === 10 || t === 11) {
      // Circle (10), CircleEdge (11)
      const theta = (this.rng.next() * Math.max(0.01, ps.arc) * Math.PI) / 180;
      const rMin = t === 11 ? 1 : Math.max(0, 1 - ps.radiusThickness);
      const r = radius * Math.sqrt(this.rng.range(rMin * rMin, 1));
      const cx = Math.cos(theta);
      const cy = Math.sin(theta);
      pos = [cx * r, cy * r, 0];
      dir = [cx, cy, 0];
    } else if (t === 12) {
      // SingleSidedEdge
      pos = [this.rng.range(-radius, radius), 0, 0];
      dir = [0, 1, 0];
    } else if (t === 18) {
      // Donut
      const phi = (this.rng.next() * Math.max(0.01, ps.arc) * Math.PI) / 180;
      const alpha = this.rng.range(0, Math.PI * 2);
      const dr = ps.donutRadius * Math.sqrt(this.rng.next());
      const R = radius + dr * Math.cos(alpha);
      pos = [R * Math.cos(phi), R * Math.sin(phi), dr * Math.sin(alpha)];
      dir = [0, 0, 1];
    } else {
      // Fallback small jitter
      pos = [0, 0, 0];
      dir = [0, 0, 1];
    }

    if (ps.randomPositionAmount > 0) {
      pos[0] += this.rng.range(-1, 1) * ps.randomPositionAmount;
      pos[1] += this.rng.range(-1, 1) * ps.randomPositionAmount;
      pos[2] += this.rng.range(-1, 1) * ps.randomPositionAmount;
    }

    if (ps.sphericalDirectionAmount > 0) {
      const pl = Math.hypot(pos[0], pos[1], pos[2]);
      if (pl > 1e-6) {
        const s = ps.sphericalDirectionAmount;
        dir = [
          dir[0] * (1 - s) + (pos[0] / pl) * s,
          dir[1] * (1 - s) + (pos[1] / pl) * s,
          dir[2] * (1 - s) + (pos[2] / pl) * s,
        ];
      }
    }

    if (ps.randomDirectionAmount > 0) {
      const u = this.rng.range(-1, 1);
      const ph = this.rng.range(0, Math.PI * 2);
      const rq = Math.sqrt(Math.max(0, 1 - u * u));
      const r = ps.randomDirectionAmount;
      dir = [
        dir[0] * (1 - r) + rq * Math.cos(ph) * r,
        dir[1] * (1 - r) + rq * Math.sin(ph) * r,
        dir[2] * (1 - r) + u * r,
      ];
    }

    const dl = Math.hypot(dir[0], dir[1], dir[2]);
    if (dl > 1e-6) dir = [dir[0] / dl, dir[1] / dl, dir[2] / dl];
    else dir = [0, 0, 1];

    // Apply shape module transform (position, rotation, scale)
    const shMat = trs(
      ps.position,
      eulerDegToQuat(ps.rotation),
      [sScaleX, ps.scale[1], ps.scale[2]],
    );
    const localPos = transformPointMat4(shMat, pos[0], pos[1], pos[2]);
    const dirUnnorm = transformDirMat4(shMat, dir[0], dir[1], dir[2]);
    const dl2 = Math.hypot(dirUnnorm[0], dirUnnorm[1], dirUnnorm[2]);
    const localDir: Vec3 = dl2 > 1e-6 ? [dirUnnorm[0] / dl2, dirUnnorm[1] / dl2, dirUnnorm[2] / dl2] : dir;

    return { localPos, localDir };
  }

  private spawnParticle(
    ageOffset: number,
    normCycle: number,
    worldMat: ArrayLike<number>,
    emitterVel: Vec3,
    subBirthCallback: ((psPid: bigint, pos: Vec3) => void) | null,
    origin?: Vec3,
  ): void {
    const ps = this.ps;
    // Unity PauseUntilReplaced retains the final state and recycles the
    // oldest slot at capacity, even if its particle is still moving.
    const hold = ps.ringBufferMode === 1;
    if (this.particles.length >= ps.maxNumParticles) {
      if (!hold) return;
      this.particles.shift();
    }

    const lifetime = Math.max(0.01, evalMinMaxCurve(ps.startLifetime, normCycle, this.rng.next()));
    if (ageOffset >= lifetime && !hold) return;
    ageOffset = Math.min(ageOffset, lifetime);

    const startSpeed = evalMinMaxCurve(ps.startSpeed, normCycle, this.rng.next());
    const { localPos, localDir } = this.sampleShapeSpawn();

    let pos: Vec3 = localPos;
    let vel: Vec3 = [localDir[0] * startSpeed, localDir[1] * startSpeed, localDir[2] * startSpeed];

    if (ps.moveWithTransform === 1 || ps.moveWithTransform === 2) {
      pos = transformPointMat4(worldMat, pos[0], pos[1], pos[2]);
      // ScalingMode 2 (Shape): direction rotation only, no transform scale on speed
      if (ps.scalingMode === 2) {
        const wq = worldQuatFromMat4(worldMat);
        vel = quatRotateVec3(wq, vel);
      } else {
        vel = transformDirMat4(worldMat, vel[0], vel[1], vel[2]);
      }
      if (ps.inheritVelocityEnabled) {
        const mult = evalMinMaxCurve(ps.inheritCurve, normCycle, this.rng.next());
        vel = [
          vel[0] + emitterVel[0] * mult,
          vel[1] + emitterVel[1] * mult,
          vel[2] + emitterVel[2] * mult,
        ];
      }
    }

    if (origin) {
      for (let axis = 0; axis < 3; axis++) {
        pos[axis] += origin[axis] - (ps.moveWithTransform === 0 ? 0 : worldMat[axis * 4 + 3]);
      }
    }

    let startSize: Vec3;
    if (ps.startSize3D) {
      startSize = [
        evalMinMaxCurve(ps.startSizeX, normCycle, this.rng.next()),
        evalMinMaxCurve(ps.startSizeY, normCycle, this.rng.next()),
        evalMinMaxCurve(ps.startSizeZ, normCycle, this.rng.next()),
      ];
    } else {
      const s = evalMinMaxCurve(ps.startSizeX, normCycle, this.rng.next());
      startSize = [s, s, s];
    }

    const radToDeg = 180 / Math.PI;
    let rotDeg: Vec3;
    if (ps.startRotation3D) {
      rotDeg = [
        evalMinMaxCurve(ps.startRotationX, normCycle, this.rng.next()) * radToDeg,
        evalMinMaxCurve(ps.startRotationY, normCycle, this.rng.next()) * radToDeg,
        evalMinMaxCurve(ps.startRotationZ, normCycle, this.rng.next()) * radToDeg,
      ];
    } else {
      rotDeg = [0, 0, evalMinMaxCurve(ps.startRotationZ, normCycle, this.rng.next()) * radToDeg];
    }
    if (ps.randomizeRotationDirection > 0 && this.rng.next() < ps.randomizeRotationDirection) {
      rotDeg = [-rotDeg[0], -rotDeg[1], -rotDeg[2]];
    }

    const startColor = evalMinMaxGradient(ps.startColor, normCycle, this.rng.next());

    let meshIndex = 0;
    const mc = this.psr.meshPids.length;
    if (mc > 1) {
      const totalW = this.psr.meshWeights.reduce((a, b) => a + b, 0) || mc;
      let r = this.rng.next() * totalW;
      for (let i = 0; i < mc; i++) {
        r -= this.psr.meshWeights[i] ?? 1;
        if (r <= 0) {
          meshIndex = i;
          break;
        }
      }
    }

    const p: LiveParticle = {
      id: this.nextId++,
      age: ageOffset,
      lifetime,
      pos: [pos[0] + vel[0] * ageOffset, pos[1] + vel[1] * ageOffset, pos[2] + vel[2] * ageOffset],
      vel,
      rotDeg,
      startSize,
      startColor,
      startSpeed,
      randSize: this.rng.next(),
      randRot: this.rng.next(),
      randColor: this.rng.next(),
      randUv: this.rng.next(),
      randVel: this.rng.next(),
      randForce: this.rng.next(),
      randRow: this.rng.next(),
      meshIndex,
    };

    if (ps.trail && this.psr.materialPids[1] && p.randRow < ps.trail.ratio) {
      p.trail = [{ age: 0, pos: ps.trail.worldSpace && ps.moveWithTransform === 0
        ? transformPointMat4(worldMat, ...pos) : pos }];
    }
    this.particles.push(p);
    if (subBirthCallback && ps.subEmitters.length > 0) {
      const wPos =
        ps.moveWithTransform === 0 ? transformPointMat4(worldMat, p.pos[0], p.pos[1], p.pos[2]) : p.pos;
      for (const se of ps.subEmitters) {
        if (se.type === 0) subBirthCallback(se.emitterPsPid, wPos);
      }
    }
  }

  private stepInternal(
    dt: number,
    worldMat: ArrayLike<number>,
    subBirthCallback: ((psPid: bigint, pos: Vec3) => void) | null,
  ): void {
    const ps = this.ps;
    const curEmitterPos: Vec3 = [worldMat[3], worldMat[7], worldMat[11]];
    let emitterVel: Vec3 = [0, 0, 0];
    let movedDist = 0;
    if (this.prevEmitterPos) {
      const dx = curEmitterPos[0] - this.prevEmitterPos[0];
      const dy = curEmitterPos[1] - this.prevEmitterPos[1];
      const dz = curEmitterPos[2] - this.prevEmitterPos[2];
      movedDist = Math.hypot(dx, dy, dz);
      emitterVel = [dx / dt, dy / dt, dz / dt];
    }
    this.prevEmitterPos = curEmitterPos;

    // 1. Advance existing particles
    const alive: LiveParticle[] = [];
    const radToDeg = 180 / Math.PI;
    for (const p of this.particles) {
      const hold = ps.ringBufferMode === 1;
      const step = hold ? Math.min(dt, p.lifetime - p.age) : dt;
      if (step <= 0) {
        alive.push(p);
        continue;
      }
      p.age += step;
      if (!hold && p.age >= p.lifetime) continue;
      const u = Math.max(0, Math.min(1, p.age / p.lifetime));

      // Gravity
      const grav = evalMinMaxCurve(ps.gravityModifier, u, 0.5) * 9.81;
      if (grav !== 0) {
        if (ps.moveWithTransform === 0) {
          // Roughly transform world -Y into local space via transposed upper 3x3
          const invY = transformDirMat4(worldMat, 0, -1, 0);
          const l = Math.hypot(invY[0], invY[1], invY[2]) || 1;
          // Approximation for non-sheared TRS
          p.vel[0] += (worldMat[4] / l) * (-grav) * step;
          p.vel[1] += (worldMat[5] / l) * (-grav) * step;
          p.vel[2] += (worldMat[6] / l) * (-grav) * step;
        } else {
          p.vel[1] -= grav * step;
        }
      }

      // Force over lifetime
      if (ps.forceOverLifetimeEnabled) {
        let fx = evalMinMaxCurve(ps.forceX, u, p.randForce);
        let fy = evalMinMaxCurve(ps.forceY, u, p.randForce);
        let fz = evalMinMaxCurve(ps.forceZ, u, p.randForce);
        if (ps.moveWithTransform === 1 && ps.forceSpace === 0) {
          [fx, fy, fz] = transformDirMat4(worldMat, fx, fy, fz);
        }
        p.vel[0] += fx * step;
        p.vel[1] += fy * step;
        p.vel[2] += fz * step;
      }

      // Clamp velocity
      if (ps.clampVelocityEnabled) {
        const limit = Math.max(0, evalMinMaxCurve(ps.clampLimit, u, 0.5));
        const spd = Math.hypot(p.vel[0], p.vel[1], p.vel[2]);
        if (spd > limit && spd > 1e-6) {
          const factor = (spd - (spd - limit) * Math.min(1, ps.clampDampen * step * 10)) / spd;
          p.vel[0] *= factor;
          p.vel[1] *= factor;
          p.vel[2] *= factor;
        }
      }

      // Velocity over lifetime (additive offset velocity + speedModifier)
      let stepVx = p.vel[0];
      let stepVy = p.vel[1];
      let stepVz = p.vel[2];
      if (ps.velocityOverLifetimeEnabled) {
        const sm = evalMinMaxCurve(ps.speedModifier, u, p.randVel);
        stepVx *= sm;
        stepVy *= sm;
        stepVz *= sm;
        let vx = evalMinMaxCurve(ps.velX, u, p.randVel);
        let vy = evalMinMaxCurve(ps.velY, u, p.randVel);
        let vz = evalMinMaxCurve(ps.velZ, u, p.randVel);
        if (ps.moveWithTransform === 1 && ps.velSpace === 0) {
          [vx, vy, vz] = transformDirMat4(worldMat, vx, vy, vz);
        }
        stepVx += vx;
        stepVy += vy;
        stepVz += vz;
      }

      p.pos[0] += stepVx * step;
      p.pos[1] += stepVy * step;
      p.pos[2] += stepVz * step;

      // Rotation over lifetime (rad/s -> deg/s * step)
      if (ps.rotationOverLifetimeEnabled) {
        const rz = evalMinMaxCurve(ps.rotZ, u, p.randRot) * radToDeg * step;
        if (ps.rotSeparateAxes) {
          const rx = evalMinMaxCurve(ps.rotX, u, p.randRot) * radToDeg * step;
          const ry = evalMinMaxCurve(ps.rotY, u, p.randRot) * radToDeg * step;
          p.rotDeg[0] += rx;
          p.rotDeg[1] += ry;
        }
        p.rotDeg[2] += rz;
      }

      const trail = ps.trail;
      if (trail && p.trail) {
        const points = p.trail;
        const duration = evalMinMaxCurve(trail.lifetime, u, p.randSize) * p.lifetime
          * (trail.sizeAffectsLifetime ? p.startSize[0] : 1);
        while (points.length && points[0].age < p.age - duration) points.shift();
        const pos: Vec3 = trail.worldSpace && ps.moveWithTransform === 0
          ? transformPointMat4(worldMat, ...p.pos) : [...p.pos];
        const last = points[points.length - 1]?.pos;
        if (!last || Math.hypot(pos[0] - last[0], pos[1] - last[1], pos[2] - last[2]) >
            trail.minVertexDistance) points.push({ age: p.age, pos });
      }
      alive.push(p);
    }
    this.particles = alive;

    if (this.source) return;

    // 2. Emit new particles after startDelay
    if (this.delayLeft > 0) {
      this.delayLeft -= dt;
      if (this.delayLeft > 0) return;
      dt = -this.delayLeft;
      this.delayLeft = 0;
    }

    const len = Math.max(0.01, ps.lengthInSec);
    const prevT = this.emTime;
    const nextT = prevT + dt;
    this.emTime = nextT;
    this.totalTime += dt;

    if (!ps.emissionEnabled || this.stopped) return;
    if (!ps.looping && prevT >= len) return;

    const spanEnd = ps.looping ? nextT : Math.min(nextT, len);
    const spanDt = Math.max(0, spanEnd - prevT);
    const cycT = ((prevT % len) + len) % len;
    const normCycle = cycT / len;

    // Bursts within [prevT, spanEnd]
    for (let bi = 0; bi < ps.bursts.length; bi++) {
      const b = ps.bursts[bi];
      const maxCyc = b.cycleCount > 0 ? b.cycleCount : 999999;
      const interval = Math.max(0.005, b.repeatInterval || 0.01);
      // Evaluate across loop iterations if looping
      const baseCycleStart = ps.looping ? Math.floor(prevT / len) * len : 0;
      for (let loopOff = baseCycleStart; loopOff <= spanEnd + 1e-6; loopOff += len) {
        for (let k = 0; k < maxCyc; k++) {
          const triggerT = loopOff + b.time + k * interval;
          if (triggerT >= loopOff + len) break;
          if (triggerT > spanEnd + 1e-6) break;
          if (triggerT >= prevT - 1e-6 && this.burstState[bi] < triggerT + 1e-5) {
            this.burstState[bi] = triggerT + interval * 0.5;
            if (b.probability >= 1 || this.rng.next() <= b.probability) {
              const count = Math.max(0, Math.round(evalMinMaxCurve(b.count, normCycle, this.rng.next())));
              const ageOff = Math.max(0, spanEnd - triggerT);
              for (let c = 0; c < count; c++) {
                this.spawnParticle(ageOff, normCycle, worldMat, emitterVel, subBirthCallback);
              }
            }
          }
        }
        if (!ps.looping) break;
      }
    }

    // Continuous rateOverTime
    // Constant rates must not advance the shape RNG on every simulation
    // substep. Otherwise changing output FPS moves a fixed-seed burst.
    const rateT = Math.max(0, evalMinMaxCurve(ps.rateOverTime, normCycle,
      ps.rateOverTime.mode >= 2 ? this.rng.next() : 0));
    this.emitCarry += rateT * spanDt;
    const countTime = Math.floor(this.emitCarry);
    this.emitCarry -= countTime;
    for (let i = 0; i < countTime; i++) {
      const frac = (i + 0.5) / Math.max(1, countTime);
      this.spawnParticle((1 - frac) * spanDt, normCycle, worldMat, emitterVel, subBirthCallback);
    }

    // rateOverDistance
    if (movedDist > 1e-6) {
      const rateD = Math.max(0, evalMinMaxCurve(ps.rateOverDistance, normCycle,
        ps.rateOverDistance.mode >= 2 ? this.rng.next() : 0));
      if (rateD > 0) {
        this.distCarry += rateD * movedDist;
        const cd = Math.floor(this.distCarry);
        this.distCarry -= cd;
        for (let i = 0; i < cd; i++) {
          const frac = (i + 0.5) / Math.max(1, cd);
          this.spawnParticle((1 - frac) * spanDt, normCycle, worldMat, emitterVel, subBirthCallback);
        }
      }
    }
  }

  private evalParticleColor(p: LiveParticle, mat: ParsedMaterial, overrideTint: RGBA | null): RGBA {
    const u = Math.max(0, Math.min(1, p.age / p.lifetime));
    let [r, g, b, a] = p.startColor;
    if (this.ps.colorOverLifetimeEnabled) {
      const cl = evalMinMaxGradient(this.ps.colorOverLifetime, u, p.randColor);
      r *= cl[0]; g *= cl[1]; b *= cl[2]; a *= cl[3];
    }
    if (this.ps.colorBySpeedEnabled) {
      const spd = Math.hypot(p.vel[0], p.vel[1], p.vel[2]);
      const [sMin, sMax] = this.ps.colorBySpeedRange;
      const su = sMax > sMin ? Math.max(0, Math.min(1, (spd - sMin) / (sMax - sMin))) : 0;
      const cs = evalMinMaxGradient(this.ps.colorBySpeed, su, p.randColor);
      r *= cs[0]; g *= cs[1]; b *= cs[2]; a *= cs[3];
    }
    const mt = overrideTint ?? mat.tintColor;
    return [r * mt[0], g * mt[1], b * mt[2], a * mt[3]];
  }

  private evalParticleSize(p: LiveParticle, scale: Vec3): Vec3 {
    const ps = this.ps;
    const u = Math.max(0, Math.min(1, p.age / p.lifetime));
    let sx = p.startSize[0];
    let sy = p.startSize[1];
    let sz = p.startSize[2];

    if (ps.sizeOverLifetimeEnabled) {
      const mx = evalMinMaxCurve(ps.sizeX, u, p.randSize);
      if (ps.sizeSeparateAxes) {
        sx *= mx;
        sy *= evalMinMaxCurve(ps.sizeY, u, p.randSize);
        sz *= evalMinMaxCurve(ps.sizeZ, u, p.randSize);
      } else {
        sx *= mx; sy *= mx; sz *= mx;
      }
    }
    if (ps.sizeBySpeedEnabled) {
      const spd = Math.hypot(p.vel[0], p.vel[1], p.vel[2]);
      const [sMin, sMax] = ps.sizeBySpeedRange;
      const su = sMax > sMin ? Math.max(0, Math.min(1, (spd - sMin) / (sMax - sMin))) : 0;
      const mx = evalMinMaxCurve(ps.sizeBySpeedX, su, p.randSize);
      if (ps.sizeBySpeedSeparateAxes) {
        sx *= mx;
        sy *= evalMinMaxCurve(ps.sizeBySpeedY, su, p.randSize);
        sz *= evalMinMaxCurve(ps.sizeBySpeedZ, su, p.randSize);
      } else {
        sx *= mx; sy *= mx; sz *= mx;
      }
    }

    return [sx * scale[0], sy * scale[1], sz * scale[2]];
  }

  private evalUvRect(p: LiveParticle, texW = 0, texH = 0): [number, number, number, number] {
    const ps = this.ps;
    if (!ps.uvEnabled) return [0, 0, 1, 1];
    const tx = Math.max(1, ps.uvTilesX);
    const ty = Math.max(1, ps.uvTilesY);
    const u = Math.max(0, Math.min(1, p.age / p.lifetime));

    let progress = 0;
    if (ps.uvTimeMode === 2) {
      // FPS mode
      const startF = evalMinMaxCurve(ps.uvStartFrame, u, p.randUv);
      const total = ps.uvAnimationType === 1 ? tx : tx * ty;
      progress = (startF * total + p.age * ps.uvFps) / Math.max(1, total);
    } else {
      const startF = evalMinMaxCurve(ps.uvStartFrame, u, p.randUv);
      const fot = evalMinMaxCurve(ps.uvFrameOverTime, u, p.randUv);
      progress = startF + fot * ps.uvCycles;
    }

    const cyclePos =
      progress <= 1.0 && progress >= 0
        ? Math.min(0.999999, progress)
        : ((progress % 1) + 1) % 1;

    let col = 0;
    let row = 0;
    if (ps.uvAnimationType === 1) {
      // SingleRow
      row = ps.uvRowMode === 1 ? Math.floor(p.randRow * ty) % ty : ((ps.uvRowIndex % ty) + ty) % ty;
      col = Math.min(tx - 1, Math.floor(cyclePos * tx));
    } else {
      const total = tx * ty;
      const idx = Math.min(total - 1, Math.floor(cyclePos * total));
      row = Math.floor(idx / tx);
      col = idx % tx;
    }

    const epsU = tx > 1 && texW > 0 ? Math.min(0.25 / tx, 0.5 / texW) : 0;
    const epsV = ty > 1 && texH > 0 ? Math.min(0.25 / ty, 0.5 / texH) : 0;
    let u0 = col / tx + epsU;
    let u1 = (col + 1) / tx - epsU;
    // Unity UV: v=1 is top of texture, v=0 is bottom
    let v0 = 1 - (row + 1) / ty + epsV;
    let v1 = 1 - row / ty - epsV;

    if (ps.uvFlipU > 0 && p.randUv < ps.uvFlipU) [u0, u1] = [u1, u0];
    if (ps.uvFlipV > 0 && p.randRow < ps.uvFlipV) [v0, v1] = [v1, v0];
    return [u0, v0, u1, v1];
  }

  private buildTrails(
    world: ArrayLike<number>, forward: Vec3, view: ArrayLike<number>, scale: Vec3,
    scene: BundleSceneData, sortingOrder: number,
  ): SceneDrawBatch[] {
    const trail = this.ps.trail;
    const mat = scene.materials.get(this.psr.materialPids[1]);
    if (!trail || !mat) return [];
    const positions: number[] = [], uvs: number[] = [], colors: number[] = [], indices: number[] = [];
    let depth = 0;
    for (const p of this.particles) {
      if (!p.trail || p.trail.length < 2) continue;
      // From head to tail, parameterized by distance so acceleration doesn't stretch individual segments.
      const points = p.trail.map(({ pos }) => !trail.worldSpace && this.ps.moveWithTransform === 0
        ? transformPointMat4(world, ...pos) : pos).reverse();
      const distances = [0];
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        distances.push(distances[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]));
      }
      const length = distances[points.length - 1];
      if (length < 1e-7) continue;
      const tint = trail.inheritParticleColor ? this.evalParticleColor(p, mat, null) : mat.tintColor;
      const life = evalMinMaxGradient(trail.colorOverLifetime, p.age / p.lifetime, p.randColor);
      const size = trail.sizeAffectsWidth ? this.evalParticleSize(p, scale)[0] : 1;
      for (let i = 0; i < points.length; i++) {
        const a = points[Math.max(0, i - 1)], b = points[Math.min(i + 1, points.length - 1)];
        const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
        // Camera-facing strip, perpendicular to the local tangent.
        const x = dy * forward[2] - dz * forward[1];
        const y = dz * forward[0] - dx * forward[2];
        const z = dx * forward[1] - dy * forward[0];
        const u = distances[i] / length;
        const half = size * evalMinMaxCurve(trail.width, u, p.randSize) * 0.5 / Math.max(1e-9, Math.hypot(x, y, z));
        const color = evalMinMaxGradient(trail.colorOverTrail, u, p.randColor);
        const v = positions.length / 3;
        const center = points[i];
        for (const sign of [-1, 1]) {
          positions.push(center[0] + sign * x * half, center[1] + sign * y * half, center[2] + sign * z * half);
          for (let k = 0; k < 4; k++) colors.push(color[k] * life[k] * tint[k]);
        }
        uvs.push(u, 0, u, 1);
        depth += transformPointMat4(view, ...center)[2];
        if (i) indices.push(v - 2, v - 1, v, v, v - 1, v + 1);
      }
    }
    if (!indices.length) return [];
    return [{
      positions: new Float32Array(positions), uvs: new Float32Array(uvs),
      vertexColors: new Float32Array(colors), indices: new Uint32Array(indices),
      modelMatrix: null, texture: mat.mainTexKey ? scene.resolvedTextures.get(mat.mainTexKey) ?? null : null,
      tint: [1, 1, 1, 1], uvScale: mat.mainTexScale, uvOffset: mat.mainTexOffset,
      blendKind: mat.blendKind, stencil: mat.stencil, zWrite: mat.zWrite, zTest: mat.zTest,
      cullMode: 0, alphaCutoff: mat.alphaCutoff, renderQueue: mat.renderQueue,
      sortingOrder, sortingFudge: this.psr.sortingFudge, hasDistort: false, distortAmount: 0,
      viewDepth: depth / (positions.length / 6),
    }];
  }

  /** Build sorted 3D DrawBatches for this ParticleSystem at current state */
  buildDrawBatches(
    emitterWorldMat: ArrayLike<number>,
    camPos: Vec3,
    camRight: Vec3,
    camUp: Vec3,
    camFwd: Vec3,
    viewMat: ArrayLike<number>,
    scene: BundleSceneData,
    overrideSortingOrder: number | null,
    overrideTint: RGBA | null,
    overrideMainSt: Vec4 | null,
    uvScrollOffset: Vec2,
    distortAmount: number,
    nearClip = 0.1,
    localScale: Vec3 = [1, 1, 1],
    projectionY?: number,
  ): SceneDrawBatch[] {
    if (!this.active || !this.psr.enabled || this.particles.length === 0) {
      return [];
    }

    const psr = this.psr;
    const ps = this.ps;
    // Hierarchy includes parent scale, Local uses only the emitter's
    // animated scale, and Shape leaves rendered particle size unchanged.
    const sizeScale: Vec3 = ps.scalingMode === 0
      ? worldScaleFromMat4(emitterWorldMat)
      : ps.scalingMode === 1
        ? [Math.abs(localScale[0]), Math.abs(localScale[1]), Math.abs(localScale[2])]
        : [1, 1, 1];
    const matPid = psr.materialPids[0] ?? 0n;
    const mat = scene.materials.get(matPid);
    const sortingOrder = overrideSortingOrder ?? psr.sortingOrder;
    const trails = ps.trail ? this.buildTrails(emitterWorldMat, camFwd, viewMat, sizeScale, scene, sortingOrder) : [];
    // Render mode None suppresses particle geometry, but leaves trails enabled.
    if (!mat || psr.renderMode === 5) return trails;

    const tex = mat.mainTexKey ? scene.resolvedTextures.get(mat.mainTexKey) ?? null : null;
    const subTex = mat.subTexKey ? scene.resolvedTextures.get(mat.subTexKey) ?? null : null;

    const uvScale: Vec2 = [overrideMainSt ? overrideMainSt[0] : mat.mainTexScale[0], overrideMainSt ? overrideMainSt[1] : mat.mainTexScale[1]];
    const uvOffset: Vec2 = [
      (overrideMainSt ? overrideMainSt[2] : mat.mainTexOffset[0]) + uvScrollOffset[0],
      (overrideMainSt ? overrideMainSt[3] : mat.mainTexOffset[1]) + uvScrollOffset[1],
    ];

    // Sort particles along camera depth for Distance / Oldest / Youngest sortMode
    const sorted = this.particles.slice();
    const emQuat = worldQuatFromMat4(emitterWorldMat);
    const getWorldPos = (p: LiveParticle): Vec3 =>
      ps.moveWithTransform === 0 ? transformPointMat4(emitterWorldMat, p.pos[0], p.pos[1], p.pos[2]) : p.pos;

    if (psr.sortMode === 1) {
      sorted.sort((a, b) => {
        const wa = getWorldPos(a);
        const wb = getWorldPos(b);
        const da = (wa[0] - camPos[0]) * camFwd[0] + (wa[1] - camPos[1]) * camFwd[1] + (wa[2] - camPos[2]) * camFwd[2];
        const db = (wb[0] - camPos[0]) * camFwd[0] + (wb[1] - camPos[1]) * camFwd[1] + (wb[2] - camPos[2]) * camFwd[2];
        return db - da; // back-to-front
      });
    } else if (psr.sortMode === 2) {
      sorted.sort((a, b) => a.age - b.age); // Oldest in front (drawn last)
    } else if (psr.sortMode === 3) {
      sorted.sort((a, b) => b.age - a.age);
    }

    // Mode 4: 3D Mesh Particles (Beams, Shockwaves, Rocks, Aura Cylinders)
    if (psr.renderMode === 4) {
      const batches: SceneDrawBatch[] = [];
      for (const p of sorted) {
        const meshPid = psr.meshPids[p.meshIndex] ?? psr.meshPids[0] ?? 0n;
        const mesh: ParsedMesh | undefined = scene.meshes.get(meshPid);
        if (!mesh || mesh.subMeshes.length === 0) continue;

        const wPos = getWorldPos(p);
        const sz = this.evalParticleSize(p, sizeScale);
        // Combine renderAlignment + particle rotation
        let rotQ = eulerDegToQuat(p.rotDeg);
        if (psr.renderAlignment === 0 || psr.renderAlignment === 3) {
          const alignQ =
            psr.renderAlignment === 0
              ? lookRotationQuat(camFwd, camUp)
              : lookRotationQuat(
                  [camPos[0] - wPos[0], camPos[1] - wPos[1], camPos[2] - wPos[2]],
                  camUp,
                );
          rotQ = quatMul(alignQ, rotQ);
        } else if (psr.renderAlignment === 2 || (psr.renderAlignment === 0 && ps.moveWithTransform === 0)) {
          // Local alignment
          rotQ = quatMul(emQuat, rotQ);
        } else if (psr.renderAlignment === 4) {
          const wVel = ps.moveWithTransform === 0 ? transformDirMat4(emitterWorldMat, p.vel[0], p.vel[1], p.vel[2]) : p.vel;
          if (Math.hypot(wVel[0], wVel[1], wVel[2]) > 1e-4) {
            rotQ = quatMul(lookRotationQuat(wVel, camUp), rotQ);
          }
        } else if (psr.renderAlignment === 1) {
          // World alignment: rotQ already in world space (or compose emitter on initial spawn if local)
          if (ps.moveWithTransform === 0) rotQ = quatMul(emQuat, rotQ);
        }

        const flipScale: Vec3 = [
          evalAxisFlip(psr.flip[0], p.id, 0x13579bdf) ? -sz[0] : sz[0],
          evalAxisFlip(psr.flip[1], p.id, 0x85ebca6b) ? -sz[1] : sz[1],
          evalAxisFlip(psr.flip[2], p.id, 0xc2b2ae35) ? -sz[2] : sz[2],
        ];
        const modelMatrix = trs(wPos, rotQ, flipScale);
        const pCol = this.evalParticleColor(p, mat, overrideTint);

        let uvs: Float32Array;
        if (mesh.uv0) {
          if (ps.uvEnabled) {
            const [u0, v0, u1, v1] = this.evalUvRect(p, tex?.width ?? 0, tex?.height ?? 0);
            uvs = new Float32Array(mesh.uv0.length);
            const su = u1 - u0;
            const sv = v1 - v0;
            for (let i = 0; i < mesh.uv0.length; i += 2) {
              const rawU = mesh.uv0[i];
              const rawV = mesh.uv0[i + 1];
              // Preserve continuous multi-unit UVs when a UV axis isn't split into sheet cells so scrolling/tiling stays seamless.
              const mu =
                ps.uvTilesX <= 1
                  ? rawU
                  : rawU >= -0.02 && rawU <= 1.02
                  ? Math.max(0, Math.min(1, rawU))
                  : rawU - Math.floor(rawU);
              const mv =
                ps.uvTilesY <= 1
                  ? rawV
                  : rawV >= -0.02 && rawV <= 1.02
                  ? Math.max(0, Math.min(1, rawV))
                  : rawV - Math.floor(rawV);
              uvs[i] = u0 + mu * su;
              uvs[i + 1] = v0 + mv * sv;
            }
          } else {
            uvs = mesh.uv0;
          }
        } else {
          uvs = new Float32Array(mesh.vertexCount * 2);
        }

        const viewPos = transformPointMat4(viewMat, wPos[0], wPos[1], wPos[2]);
        for (let si = 0; si < mesh.subMeshes.length; si++) {
          const subIdx = mesh.subMeshes[si];
          const subMatPid = psr.materialPids[si] ?? matPid;
          const subMat = scene.materials.get(subMatPid) ?? mat;
          const subTexResolved = subMat.mainTexKey ? scene.resolvedTextures.get(subMat.mainTexKey) ?? null : null;
          const subSubTex = subMat.subTexKey ? scene.resolvedTextures.get(subMat.subTexKey) ?? null : subTex;
          const subMainUvScale: Vec2 =
            overrideMainSt && si === 0 ? [overrideMainSt[0], overrideMainSt[1]] : subMat.mainTexScale;
          const subMainUvOffset: Vec2 = [
            (overrideMainSt && si === 0 ? overrideMainSt[2] : subMat.mainTexOffset[0]) + uvScrollOffset[0],
            (overrideMainSt && si === 0 ? overrideMainSt[3] : subMat.mainTexOffset[1]) + uvScrollOffset[1],
          ];
          batches.push({
            positions: mesh.positions,
            uvs,
            uv1: mesh.uv1,
            vertexColors: mesh.colors,
            indices: subIdx,
            modelMatrix,
            texture: subTexResolved ?? tex,
            subTexture: subSubTex,
            tint: pCol,
            uvScale: subMainUvScale,
            uvOffset: subMainUvOffset,
            subUvScale: subMat.subTexScale,
            subUvOffset: subMat.subTexOffset,
            blendKind: subMat.blendKind,
            stencil: subMat.stencil,
            zWrite: subMat.zWrite,
            zTest: subMat.zTest,
            cullMode: (flipScale[0] * flipScale[1] * flipScale[2] < 0)
              ? (subMat.cullMode === 2 ? 1 : subMat.cullMode === 1 ? 2 : 0)
              : subMat.cullMode,
            alphaCutoff: subMat.alphaCutoff,
            renderQueue: subMat.renderQueue,
            sortingOrder,
            sortingFudge: psr.sortingFudge,
            hasDistort: subMat.hasDistortSubTex,
            distortAmount,
            viewDepth: viewPos[2],
          });
        }
      }
      return batches.concat(trails);
    }

    // Modes 0 (Billboard), 1 (Stretched Billboard), 2 (Horizontal), 3 (Vertical): build merged quad batch
    // Cull billboard particles behind or on the camera eye plane (prevents huge inverted screen-spanning quads)
    const visible: { p: LiveParticle; wPos: Vec3; vp: Vec3 }[] = [];
    for (let i = 0; i < sorted.length; i++) {
      const p = sorted[i];
      const wPos = getWorldPos(p);
      const vp = transformPointMat4(viewMat, wPos[0], wPos[1], wPos[2]);
      if (vp[2] < nearClip) continue;
      visible.push({ p, wPos, vp });
    }
    const n = visible.length;
    if (n === 0) return trails;

    const positions = new Float32Array(n * 4 * 3);
    const uvs = new Float32Array(n * 4 * 2);
    const vertexColors = new Float32Array(n * 4 * 4);
    const indices = new Uint32Array(n * 6);

    let sumDepth = 0;
    for (let i = 0; i < n; i++) {
      const { p, wPos, vp } = visible[i];
      const sz = this.evalParticleSize(p, sizeScale);
      // Billboard limits are fractions of the viewport. Clamp the base
      // size before velocity stretching, preserving the particle aspect.
      if (projectionY && psr.maxParticleSize > 0) {
        const height = 2 * vp[2] / projectionY;
        const size = Math.max(Math.abs(sz[0]), Math.abs(sz[1]));
        if (size > 0) {
          const ratio = Math.min(psr.maxParticleSize * height, Math.max(psr.minParticleSize * height, size)) / size;
          sz[0] *= ratio;
          sz[1] *= ratio;
        }
      }
      const col = this.evalParticleColor(p, mat, overrideTint);
      const [u0, v0, u1, v1] = this.evalUvRect(p, tex?.width ?? 0, tex?.height ?? 0);

      let rightAxis: Vec3;
      let upAxis: Vec3;

      if (psr.renderMode === 1) {
        // Stretched Billboard along velocity
        const wVel = ps.moveWithTransform === 0 ? transformDirMat4(emitterWorldMat, p.vel[0], p.vel[1], p.vel[2]) : p.vel;
        const speed = Math.hypot(wVel[0], wVel[1], wVel[2]);
        const vDir: Vec3 =
          speed > 1e-5
            ? [wVel[0] / speed, wVel[1] / speed, wVel[2] / speed]
            : transformDirMat4(emitterWorldMat, 0, 0, 1);
        const toCam: Vec3 = [camPos[0] - wPos[0], camPos[1] - wPos[1], camPos[2] - wPos[2]];
        // Billboard width axis perpendicular to velocity and view vector (LHS cross(toCam, vDir))
        let sX: Vec3 = [
          toCam[1] * vDir[2] - toCam[2] * vDir[1],
          toCam[2] * vDir[0] - toCam[0] * vDir[2],
          toCam[0] * vDir[1] - toCam[1] * vDir[0],
        ];
        const sLen = Math.hypot(sX[0], sX[1], sX[2]);
        if (sLen > 1e-5) {
          sX = [sX[0] / sLen, sX[1] / sLen, sX[2] / sLen];
        } else {
          sX = [camRight[0], camRight[1], camRight[2]];
        }
        // Both factors are signed. A negative length reverses the stretched
        // axis and its texture, including the pivot displacement.
        const stretchLen = psr.lengthScale * sz[1] + psr.velocityScale * speed;
        // Notice Unity StretchedBillboard has height axis along vDir (with width = sz[0], height = stretchLen)
        rightAxis = [sX[0] * sz[0] * 0.5, sX[1] * sz[0] * 0.5, sX[2] * sz[0] * 0.5];
        upAxis = [vDir[0] * stretchLen * 0.5, vDir[1] * stretchLen * 0.5, vDir[2] * stretchLen * 0.5];
      } else {
        let baseRight: Vec3 = camRight;
        let baseUp: Vec3 = camUp;
        if (psr.renderMode === 2) {
          // Horizontal XZ
          baseRight = [1, 0, 0];
          baseUp = [0, 0, 1];
        } else if (psr.renderMode === 3) {
          // Vertical Billboard
          baseRight = [camRight[0], 0, camRight[2]];
          const rl = Math.hypot(baseRight[0], baseRight[2]) || 1;
          baseRight = [baseRight[0] / rl, 0, baseRight[2] / rl];
          baseUp = [0, 1, 0];
        } else if (psr.renderAlignment === 2) {
          // Local alignment
          baseRight = quatRotateVec3(emQuat, [1, 0, 0]);
          baseUp = quatRotateVec3(emQuat, [0, 1, 0]);
        } else if (psr.renderAlignment === 1) {
          // World alignment
          baseRight = [1, 0, 0];
          baseUp = [0, 1, 0];
        } else if (psr.renderAlignment === 3) {
          const dir: Vec3 = [camPos[0] - wPos[0], camPos[1] - wPos[1], camPos[2] - wPos[2]];
          const fq = lookRotationQuat(dir, camUp);
          baseRight = quatRotateVec3(fq, [1, 0, 0]);
          baseUp = quatRotateVec3(fq, [0, 1, 0]);
        }

        let rx: Vec3, uy: Vec3;
        if (p.rotDeg[0] || p.rotDeg[1]) {
          // Apply the particle's full rotation in the billboard alignment frame.
          const normal: Vec3 = [
            baseRight[1] * baseUp[2] - baseRight[2] * baseUp[1],
            baseRight[2] * baseUp[0] - baseRight[0] * baseUp[2],
            baseRight[0] * baseUp[1] - baseRight[1] * baseUp[0],
          ];
          const q = quatMul(lookRotationQuat(normal, baseUp), eulerDegToQuat(p.rotDeg));
          rx = quatRotateVec3(q, [1, 0, 0]);
          uy = quatRotateVec3(q, [0, 1, 0]);
        } else {
          const radZ = (p.rotDeg[2] * Math.PI) / 180;
          const c = Math.cos(radZ), s = Math.sin(radZ);
          rx = [baseRight[0]*c + baseUp[0]*s, baseRight[1]*c + baseUp[1]*s, baseRight[2]*c + baseUp[2]*s];
          uy = [baseUp[0]*c - baseRight[0]*s, baseUp[1]*c - baseRight[1]*s, baseUp[2]*c - baseRight[2]*s];
        }
        rightAxis = [rx[0] * sz[0] * 0.5, rx[1] * sz[0] * 0.5, rx[2] * sz[0] * 0.5];
        upAxis = [uy[0] * sz[1] * 0.5, uy[1] * sz[1] * 0.5, uy[2] * sz[1] * 0.5];
      }

      // Unity stores the renderer offset in particle-size units. A
      // positive Y lifts the quad along its rotated up axis. Classic
      // stretched particles additionally trail their head by half a length.
      const pivotY = psr.pivot[1] - (psr.renderMode === 1 && !psr.freeformStretching ? 0.5 : 0);
      const cx = wPos[0] + rightAxis[0] * psr.pivot[0] * 2 + upAxis[0] * pivotY * 2;
      const cy = wPos[1] + rightAxis[1] * psr.pivot[0] * 2 + upAxis[1] * pivotY * 2;
      const cz = wPos[2] + rightAxis[2] * psr.pivot[0] * 2 + upAxis[2] * pivotY * 2;

      const flipU = evalAxisFlip(psr.flip[0], p.id, 0x13579bdf) ? -1 : 1;
      const flipV = evalAxisFlip(psr.flip[1], p.id, 0x85ebca6b) ? -1 : 1;
      const rxF: Vec3 = [rightAxis[0] * flipU, rightAxis[1] * flipU, rightAxis[2] * flipU];
      const uyF: Vec3 = [upAxis[0] * flipV, upAxis[1] * flipV, upAxis[2] * flipV];

      // 4 corners in CW order when viewed along camera +Z: BL, TL, TR, BR
      const corners: Vec3[] = [
        [cx - rxF[0] - uyF[0], cy - rxF[1] - uyF[1], cz - rxF[2] - uyF[2]],
        [cx - rxF[0] + uyF[0], cy - rxF[1] + uyF[1], cz - rxF[2] + uyF[2]],
        [cx + rxF[0] + uyF[0], cy + rxF[1] + uyF[1], cz + rxF[2] + uyF[2]],
        [cx + rxF[0] - uyF[0], cy + rxF[1] - uyF[1], cz + rxF[2] - uyF[2]],
      ];
      const cornerUvs: Vec2[] = [
        [u0, v0],
        [u0, v1],
        [u1, v1],
        [u1, v0],
      ];

      const vBase = i * 4;
      for (let c = 0; c < 4; c++) {
        const pi = (vBase + c) * 3;
        positions[pi] = corners[c][0];
        positions[pi + 1] = corners[c][1];
        positions[pi + 2] = corners[c][2];

        const ui = (vBase + c) * 2;
        uvs[ui] = cornerUvs[c][0];
        uvs[ui + 1] = cornerUvs[c][1];

        const ci = (vBase + c) * 4;
        vertexColors[ci] = col[0];
        vertexColors[ci + 1] = col[1];
        vertexColors[ci + 2] = col[2];
        vertexColors[ci + 3] = col[3];
      }

      const iBase = i * 6;
      indices[iBase] = vBase;
      indices[iBase + 1] = vBase + 1;
      indices[iBase + 2] = vBase + 2;
      indices[iBase + 3] = vBase;
      indices[iBase + 4] = vBase + 2;
      indices[iBase + 5] = vBase + 3;

      sumDepth += vp[2];
    }

    return [
      {
        positions,
        uvs,
        vertexColors,
        indices,
        modelMatrix: null, // already in world space
        texture: tex && mat.blendKind === 'alpha' && ps.uvEnabled && ps.uvFrameOverTime.mode === 1 &&
          ps.uvTilesX > 1 && ps.uvTilesY > 1 && !mat.stencil
          ? softParticleSheet(tex, ps.uvTilesX, ps.uvTilesY)
          : tex && !ps.uvEnabled && mat.shaderName?.startsWith('FGO_CH/AlphaBlendSingleFlat')
            ? ringTexture(tex) : tex,
        subTexture: subTex,
        tint: [1, 1, 1, 1], // already baked into vertexColors
        uvScale,
        uvOffset,
        subUvScale: mat.subTexScale,
        subUvOffset: mat.subTexOffset,
        blendKind: mat.blendKind,
        stencil: mat.stencil,
        zWrite: mat.zWrite,
        zTest: mat.zTest,
        cullMode: 0, // double-sided billboards
        alphaCutoff: mat.alphaCutoff,
        renderQueue: mat.renderQueue,
        sortingOrder,
        sortingFudge: psr.sortingFudge,
        hasDistort: mat.hasDistortSubTex,
        distortAmount,
        viewDepth: sumDepth / n,
      },
      ...trails,
    ];
  }
}
