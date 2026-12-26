import { mat4Identity, mat4Mul, normalizeQuat, trs, unityEulerZxyToQuat } from './math.ts';
import type { Vec3, Vec4 } from './npTypes';

export interface Camera3DState {
  position: Vec3;
  rotationQuat: Vec4;
  fovDeg: number;
  near: number;
  far: number;
  shakeOffset: Vec3;
}

export function eulerDegToQuat(euler: Vec3): Vec4 {
  return unityEulerZxyToQuat(euler[0], euler[1], euler[2]);
}

export function quatConjugate(q: Vec4): Vec4 {
  return [-q[0], -q[1], -q[2], q[3]];
}

export function quatMul(a: Vec4, b: Vec4): Vec4 {
  const [ax, ay, az, aw] = a;
  const [bx, by, bz, bw] = b;
  return [
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
    aw * bw - ax * bx - ay * by - az * bz,
  ];
}

export function quatRotateVec3(q: Vec4, v: Vec3): Vec3 {
  const [qx, qy, qz, qw] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  return [
    vx + qw * tx + (qy * tz - qz * ty),
    vy + qw * ty + (qz * tx - qx * tz),
    vz + qw * tz + (qx * ty - qy * tx),
  ];
}

export function transformPointMat4(m: ArrayLike<number>, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[1] * y + m[2] * z + m[3],
    m[4] * x + m[5] * y + m[6] * z + m[7],
    m[8] * x + m[9] * y + m[10] * z + m[11],
  ];
}

export function transformDirMat4(m: ArrayLike<number>, x: number, y: number, z: number): Vec3 {
  return [
    m[0] * x + m[1] * y + m[2] * z,
    m[4] * x + m[5] * y + m[6] * z,
    m[8] * x + m[9] * y + m[10] * z,
  ];
}

/** Invert a general 4x4 row-major matrix. Falls back to identity if singular. */
export function mat4Invert(m: ArrayLike<number>): Float64Array {
  const out = new Float64Array(16);
  const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
  const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
  const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
  const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) return mat4Identity();
  det = 1.0 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/**
 * Unity Left-Handed camera (+X right, +Y up, +Z forward) to WebGL NDC [-1..1].
 * Points in front of the camera (z_cam > 0) map to clip.w = z_cam > 0 and ndc.z in [-1, +1].
 */
export function buildUnityPerspectiveMat4(
  fovDeg: number,
  aspect: number,
  near: number,
  far: number,
): Float64Array {
  const clampedFov = Math.max(5, Math.min(170, fovDeg || 40));
  const f = 1.0 / Math.tan((clampedFov * Math.PI) / 360.0);
  const n = Math.max(0.05, near || 0.3);
  const fr = Math.max(n + 1, far || 2000);
  const nf = 1.0 / (fr - n);

  const m = new Float64Array(16);
  m[0] = f / Math.max(0.1, aspect);
  m[5] = f;
  m[10] = (fr + n) * nf;
  m[11] = -2 * fr * n * nf;
  m[14] = 1;
  return m;
}

export function cameraTransform(cam: Camera3DState) {
  const q = normalizeQuat(cam.rotationQuat);
  const right = quatRotateVec3(q, [1, 0, 0]);
  const up = quatRotateVec3(q, [0, 1, 0]);
  const forward = quatRotateVec3(q, [0, 0, 1]);

  // Shake offset applies in camera-local right/up axes matching BattlePerformance.shakeCamera
  const pos: Vec3 = [
    cam.position[0] + right[0] * cam.shakeOffset[0] + up[0] * cam.shakeOffset[1],
    cam.position[1] + right[1] * cam.shakeOffset[0] + up[1] * cam.shakeOffset[1],
    cam.position[2] + right[2] * cam.shakeOffset[0] + up[2] * cam.shakeOffset[1],
  ];

  const worldMat = trs(pos, q, [1, 1, 1]);
  return { worldMat, right, up, forward, pos };
}

export function buildCameraMatrices(
  cam: Camera3DState,
  width: number,
  height: number,
): {
  worldMat: Float64Array;
  viewMat: Float64Array;
  projMat: Float64Array;
  viewProjMat: Float64Array;
  right: Vec3;
  up: Vec3;
  forward: Vec3;
  effectivePos: Vec3;
} {
  const { worldMat, right, up, forward, pos } = cameraTransform(cam);
  const viewMat = mat4Invert(worldMat);
  const projMat = buildUnityPerspectiveMat4(cam.fovDeg, width / Math.max(1, height), cam.near, cam.far);
  const viewProjMat = mat4Mul(projMat, viewMat);

  return {
    worldMat,
    viewMat,
    projMat,
    viewProjMat,
    right,
    up,
    forward,
    effectivePos: pos,
  };
}

/**
 * Compute Unity LookRotation quaternion (LHS: local +Z looks along `dir`, local +Y aligns near `up`).
 */
export function lookRotationQuat(dir: Vec3, up: Vec3 = [0, 1, 0]): Vec4 {
  let fx = dir[0], fy = dir[1], fz = dir[2];
  const fl = Math.hypot(fx, fy, fz);
  if (fl < 1e-6) return [0, 0, 0, 1];
  fx /= fl; fy /= fl; fz /= fl;

  // right = normalize(cross(up, forward)) in LHS
  let rx = up[1] * fz - up[2] * fy;
  let ry = up[2] * fx - up[0] * fz;
  let rz = up[0] * fy - up[1] * fx;
  let rl = Math.hypot(rx, ry, rz);
  if (rl < 1e-6) {
    // Degenerate up parallel to forward -> pick alternate up
    const altUp: Vec3 = Math.abs(fy) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    rx = altUp[1] * fz - altUp[2] * fy;
    ry = altUp[2] * fx - altUp[0] * fz;
    rz = altUp[0] * fy - altUp[1] * fx;
    rl = Math.hypot(rx, ry, rz) || 1;
  }
  rx /= rl; ry /= rl; rz /= rl;

  // trueUp = cross(forward, right) in LHS
  const ux = fy * rz - fz * ry;
  const uy = fz * rx - fx * rz;
  const uz = fx * ry - fy * rx;

  // Orthonormal rotation columns [right, trueUp, forward] -> quaternion
  const m00 = rx, m01 = ux, m02 = fx;
  const m10 = ry, m11 = uy, m12 = fy;
  const m20 = rz, m21 = uz, m22 = fz;
  const trace = m00 + m11 + m22;
  let qx: number, qy: number, qz: number, qw: number;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    qw = 0.25 * s;
    qx = (m21 - m12) / s;
    qy = (m02 - m20) / s;
    qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1.0 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1.0 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1.0 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }
  return normalizeQuat([qx, qy, qz, qw]);
}
