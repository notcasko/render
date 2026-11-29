import {
  AnimFormat,
  LogCallback,
  PreviewCallback,
  ProgressCallback,
  RenderSettings,
  ViewBox,
} from './types';
import { PreparedBundleData, DecodedTexture } from './unityBundle';
import { prepareClipSampler, samplePreparedPose } from './animation';
import { applyAnchor, prepareSceneGeometry, recenterGeometry, skinPreparedGeometry } from './skinning';
import { project, viewBoxForVerts } from './projection';
import { flattenRenderBatches, trimFramesUnion, yieldToMain } from './rasterizer';
import { getGlRasterizer, PixelRoi, rasterizeFrameFast } from './glRasterizer';
import {
  ApngStreamEncoder,
  encodeApngFrames,
  encodeWebpFrames,
  supportsNativeDeflate,
  WebpStreamEncoder,
} from './animEncoder';

// Particle sprite coordinate definitions inside FGO particle texture atlases (e.g. 406000_tex01 / tex02)
const VFX_SPRITES = {
  // tex01
  lightning: { x0: 15, y0: 15, w: 220, h: 85 },
  rock1: { x0: 12, y0: 155, w: 100, h: 70 },
  rock2: { x0: 140, y0: 150, w: 95, h: 75 },
  sparkleBlue: { x0: 195, y0: 945, w: 45, h: 45 },
  beamMain: { x0: 0, y0: 535, w: 1024, h: 50 },
  // tex02
  energyWave: { x0: 0, y0: 10, w: 1024, h: 100 },
};

function blendAdditiveSprite(
  dstRgba: Uint8Array,
  dstW: number,
  dstH: number,
  srcTex: DecodedTexture,
  rect: { x0: number; y0: number; w: number; h: number },
  targetX: number,
  targetY: number,
  targetW: number,
  targetH: number,
  opacity: number = 1.0,
  tint: [number, number, number] = [1, 1, 1]
) {
  if (opacity <= 0.001 || targetW <= 0 || targetH <= 0) return;
  const halfW = targetW * 0.5;
  const halfH = targetH * 0.5;
  const minX = Math.max(0, Math.floor(targetX - halfW));
  const maxX = Math.min(dstW - 1, Math.ceil(targetX + halfW));
  const minY = Math.max(0, Math.floor(targetY - halfH));
  const maxY = Math.min(dstH - 1, Math.ceil(targetY + halfH));

  const srcStride = srcTex.width * 4;
  const srcRgba = srcTex.rgba;
  const sxMax = Math.min(srcTex.width - 1, rect.x0 + rect.w - 1);
  const syMax = Math.min(srcTex.height - 1, rect.y0 + rect.h - 1);
  const invTargetW = 1.0 / targetW;
  const invTargetH = 1.0 / targetH;
  const xOrigin = targetX - halfW;
  const yOrigin = targetY - halfH;

  for (let y = minY; y <= maxY; y++) {
    const v = (y - yOrigin) * invTargetH;
    const syf = rect.y0 + v * rect.h;
    const sy0 = Math.max(rect.y0, Math.min(syMax, Math.floor(syf)));
    const rowDst = y * dstW * 4;
    const rowSrc = sy0 * srcStride;

    for (let x = minX; x <= maxX; x++) {
      const u = (x - xOrigin) * invTargetW;
      const sx = Math.max(rect.x0, Math.min(sxMax, Math.floor(rect.x0 + u * rect.w)));
      const sIdx = rowSrc + sx * 4;
      const sa = (srcRgba[sIdx + 3] / 255.0) * opacity;
      if (sa <= 0.01) continue;

      const dIdx = rowDst + x * 4;
      const r = dstRgba[dIdx + 0] + srcRgba[sIdx + 0] * tint[0] * sa;
      const g = dstRgba[dIdx + 1] + srcRgba[sIdx + 1] * tint[1] * sa;
      const b = dstRgba[dIdx + 2] + srcRgba[sIdx + 2] * tint[2] * sa;
      const a = Math.round(sa * 255);

      dstRgba[dIdx + 0] = r >= 255 ? 255 : (r + 0.5) | 0;
      dstRgba[dIdx + 1] = g >= 255 ? 255 : (g + 0.5) | 0;
      dstRgba[dIdx + 2] = b >= 255 ? 255 : (b + 0.5) | 0;
      if (a > dstRgba[dIdx + 3]) dstRgba[dIdx + 3] = a;
    }
  }
}

export interface SequenceResult {
  rgba: Uint8Array;
  width: number;
  height: number;
  renderTimeMs: number;
  isAnimated: boolean;
  animFormat: AnimFormat;
  dataUrl: string;
  frameCount: number;
  fileSizeBytes: number;
}

export async function renderChoreographedSequence(
  bundle: PreparedBundleData,
  settings: RenderSettings,
  onProgress?: ProgressCallback,
  log?: LogCallback,
  onPreview?: PreviewCallback,
  trimTransparentOption: boolean = false
): Promise<SequenceResult> {
  const startTime = performance.now();
  const animFormat: AnimFormat = settings.animFormat || 'webp';
  const webpLossless = settings.webpLossless ?? true;
  const webpQuality = settings.webpQuality ?? 95;
  const targetW = settings.width;
  const targetH = settings.height;

  // Find particle textures if available
  let tex01: DecodedTexture | undefined;
  let tex02: DecodedTexture | undefined;
  for (const [name, tex] of bundle.decodedTextures.entries()) {
    if (name.includes('tex01')) tex01 = tex;
    if (name.includes('tex02')) tex02 = tex;
  }
  if (!tex01 && bundle.decodedTextures.size > 0) {
    tex01 = Array.from(bundle.decodedTextures.values())[0];
  }

  const is406000 = bundle.entries.some((e) => e.root === 'chr_406020' || e.root === 'model#2') &&
    bundle.entries.some((e) => e.root === 'chr_406000_cutin' || e.meshName === 'body_level_1');

  const hasGpu = Boolean(getGlRasterizer());
  await log?.(
    'Animation',
    `Initializing Full NP Sequence choreo (Servant=${is406000 ? 'Tamamo Aria [406000]' : 'Generic Servant'}, backend=${hasGpu ? 'WebGL2 GPU' : 'CPU'})...`
  );

  // Work size calculation with supersampling
  const MAX_WORK_SIZE = 4096;
  let workW = targetW;
  let workH = targetH;
  if (targetW < MAX_WORK_SIZE && settings.supersample > 1) {
    workW = Math.min(MAX_WORK_SIZE, targetW * settings.supersample);
    workH = Math.min(MAX_WORK_SIZE, targetH * settings.supersample);
  }
  const padPx = Math.round(Math.min(workW, workH) * 0.05);

  const fps = 26.0;
  const delayMs = Math.round(1000 / fps);
  const animStream: ApngStreamEncoder | WebpStreamEncoder | null = !trimTransparentOption
    ? (animFormat === 'webp'
        ? new WebpStreamEncoder(targetW, targetH, delayMs, { lossless: webpLossless, quality: webpQuality })
        : supportsNativeDeflate()
        ? new ApngStreamEncoder(targetW, targetH, delayMs)
        : null)
    : null;
  const reusableRgba = animStream ? new Uint8Array(targetW * targetH * 4) : undefined;
  const frameRoi: PixelRoi = { x: 0, y: 0, w: targetW, h: targetH };
  const fullRoi: PixelRoi = { x: 0, y: 0, w: targetW, h: targetH };
  let firstFrameRgba: Uint8Array | null = null;
  const allFramesRgba: Uint8Array[] = [];
  let producedFrames = 0;
  let lastSeqUi = performance.now();

  const reportSeqProgress = async (pct: number, label: string, force: boolean = false) => {
    const now = performance.now();
    if (!hasGpu || force || now - lastSeqUi >= 200) {
      onProgress?.(pct, label);
      await yieldToMain();
      lastSeqUi = performance.now();
    }
  };

  const pushOutputFrame = async (frameRgba: Uint8Array, roi?: PixelRoi) => {
    if (producedFrames === 0) firstFrameRgba = frameRgba.slice();
    producedFrames++;
    if (animStream) {
      await animStream.pushFrame(frameRgba, roi);
    } else {
      allFramesRgba.push(frameRgba);
    }
  };

  // =========================================================================
  // SCENE EXECUTION: TAMAMO ARIA (406000)
  // =========================================================================
  if (is406000) {
    const entriesFoxMount = bundle.entries.filter((e) => e.root === 'model#2' || e.root === 'chr_406020');
    const clipFoxMount = bundle.clips.find((c) => c.name === 'treasureArms2_a') ||
      bundle.clips.find((c) => c.name === 'treasureArms1_a') || bundle.clips[0];

    const entriesCutin = bundle.entries.filter((e) => e.root === 'chr_406000_cutin' || e.root === 'model');
    const clipCutinLoop = bundle.clips.find((c) =>
      c.name === 'treasureArms4_a' && (c.data?.clipBindingConstant?.genericBindings?.length || 0) > 200
    ) || bundle.clips.find((c) => (c.data?.clipBindingConstant?.genericBindings?.length || 0) > 200) || bundle.clips[0];

    const clipTentacles = bundle.clips.find((c) =>
      c.name === 'treasureArms6_a' && (c.data?.clipBindingConstant?.genericBindings?.length || 0) > 200
    ) || clipCutinLoop;

    const defaultTex = bundle.defaultTexture || Array.from(bundle.decodedTextures.values())[0];

    const foxSampler = prepareClipSampler(clipFoxMount, bundle.pathMap);
    const foxScene = prepareSceneGeometry(entriesFoxMount, defaultTex, bundle.decodedTextures, bundle.assetsByPid);
    const foxFlat = flattenRenderBatches(foxScene.batches);

    const cutinLoopSampler = prepareClipSampler(clipCutinLoop, bundle.pathMap);
    const tentaclesSampler = prepareClipSampler(clipTentacles, bundle.pathMap);
    const cutinScene = prepareSceneGeometry(entriesCutin, defaultTex, bundle.decodedTextures, bundle.assetsByPid);
    const cutinFlat = flattenRenderBatches(cutinScene.batches);

    // --- ACT 1: Blinding White Light & Golden Sparks (8 frames) ---
    await log?.('Animation', 'Rendering Act 1/4: Blinding White Light & FX Awakening...');
    for (let f = 0; f < 8; f++) {
      await reportSeqProgress(Math.round((f / 8) * 10), `Act 1: Blinding Light (${f + 1}/8)`, f === 0);

      const frameRgba = reusableRgba || new Uint8Array(targetW * targetH * 4);
      const flashAlpha = Math.round(255 * Math.exp(-(f / 7.0) * 2.8));
      const pxCount = targetW * targetH;
      for (let i = 0; i < pxCount; i++) {
        frameRgba[i * 4 + 0] = 255;
        frameRgba[i * 4 + 1] = 253;
        frameRgba[i * 4 + 2] = 245;
        frameRgba[i * 4 + 3] = flashAlpha;
      }

      if (tex01 && f >= 2) {
        const sparkAlpha = Math.sin((f / 7.0) * Math.PI) * 0.9;
        blendAdditiveSprite(
          frameRgba, targetW, targetH, tex01, VFX_SPRITES.lightning,
          targetW * 0.5 + Math.sin(f * 1.5) * (targetW * 0.05),
          targetH * 0.5 + Math.cos(f * 1.5) * (targetH * 0.04),
          targetW * 0.7, targetH * 0.3,
          sparkAlpha, [1.0, 0.95, 0.7]
        );
      }

      await pushOutputFrame(frameRgba, fullRoi);
    }

    // --- ACT 2: Aria on the Fox Spirit (32 frames) ---
    await log?.('Animation', 'Rendering Act 2/4: Aria seated on the Fox Spirit (treasureArms2_a)...');
    const foxRaw0 = skinPreparedGeometry(foxScene, samplePreparedPose(foxSampler, 0, null), 0.0, settings.mirror);
    const anchorMount = recenterGeometry(foxRaw0, foxScene.partMeta, 'body').anchor;

    let mountBox: ViewBox | null = null;
    for (let f = 0; f < 32; f += 6) {
      const v = f === 0
        ? foxRaw0
        : skinPreparedGeometry(foxScene, samplePreparedPose(foxSampler, f, null), 0.0, settings.mirror);
      const b = viewBoxForVerts(applyAnchor(v, anchorMount), settings.viewAxes);
      if (b) {
        if (!mountBox) mountBox = [...b];
        else {
          if (b[0] < mountBox[0]) mountBox[0] = b[0];
          if (b[1] > mountBox[1]) mountBox[1] = b[1];
          if (b[2] < mountBox[2]) mountBox[2] = b[2];
          if (b[3] > mountBox[3]) mountBox[3] = b[3];
        }
      }
    }
    const lockedMountBox: ViewBox = mountBox || [-1, 1, -1, 1];

    for (let f = 0; f < 32; f++) {
      await reportSeqProgress(Math.round(10 + (f / 32) * 25), `Act 2: Fox Spirit Mount (${f + 1}/32)`);

      const rawV = f === 0
        ? foxRaw0
        : skinPreparedGeometry(foxScene, samplePreparedPose(foxSampler, f, null), 0.0, settings.mirror);
      const renV = applyAnchor(rawV, anchorMount);
      const { verts2d, depths } = project(renV, workW, workH, padPx, lockedMountBox, settings.viewAxes, Boolean(settings.invertDepth));
      const frameRgba = await rasterizeFrameFast(
        verts2d, foxScene.allUvs, foxFlat, depths,
        workW, workH, targetW, targetH,
        settings.alphaCutoff, settings.textureFilter,
        undefined, reusableRgba, frameRoi
      );

      if (f < 4) {
        const fa = 0.75 * (1.0 - (f + 1) / 5.0);
        const invFa = 1 - fa;
        const addR = 255 * fa, addG = 252 * fa, addB = 245 * fa, addA = fa * 255;
        const pxCount = targetW * targetH;
        for (let i = 0; i < pxCount; i++) {
          const base = i * 4;
          frameRgba[base + 0] = Math.round(frameRgba[base + 0] * invFa + addR);
          frameRgba[base + 1] = Math.round(frameRgba[base + 1] * invFa + addG);
          frameRgba[base + 2] = Math.round(frameRgba[base + 2] * invFa + addB);
          frameRgba[base + 3] = Math.min(255, Math.round(frameRgba[base + 3] + addA));
        }
      }

      if (tex01) {
        for (let p = 0; p < 4; p++) {
          const seed = p * 137.5 + f * 4;
          const px = targetW * (0.25 + 0.5 * ((Math.sin(seed * 0.7) + 1) / 2));
          const py = targetH * (0.85 - ((f * 6 + p * 60) % (targetH * 0.7)) / (targetH * 0.7));
          const pScale = (targetW / 512) * (20 + 15 * Math.sin(seed * 0.3));
          const pAlpha = 0.45 + 0.35 * Math.sin(seed * 0.5);
          blendAdditiveSprite(frameRgba, targetW, targetH, tex01, VFX_SPRITES.sparkleBlue, px, py, pScale, pScale, pAlpha, [0.7, 0.9, 1.0]);
        }
      }

      if (f === 15 && onPreview) {
        try {
          const previewCanvas = document.createElement('canvas');
          previewCanvas.width = targetW;
          previewCanvas.height = targetH;
          const pCtx = previewCanvas.getContext('2d');
          if (pCtx) {
            const imgData = pCtx.createImageData(targetW, targetH);
            imgData.data.set(frameRgba);
            pCtx.putImageData(imgData, 0, 0);
            onPreview(previewCanvas);
          }
        } catch {}
      }

      await pushOutputFrame(frameRgba, (f < 4 || tex01) ? fullRoi : frameRoi);
    }

    // --- ACT 3: Fox Loops & Dramatic Cutin Face Zoom (28 frames) ---
    await log?.('Animation', 'Rendering Act 3/4: Cutin & Camera Zoom on Aria\'s face (treasureArms4_a)...');
    const vc0 = skinPreparedGeometry(cutinScene, samplePreparedPose(cutinLoopSampler, 0, null), 0.0, settings.mirror);
    const wideCutinBox = viewBoxForVerts(vc0, settings.viewAxes)!;

    const headCenterZ = 0.0;
    const headCenterY = 8.75;
    const zoomSpan = 1.95;
    const faceCloseupBox: ViewBox = [
      headCenterZ - zoomSpan * 0.5,
      headCenterZ + zoomSpan * 0.5,
      headCenterY - zoomSpan * 0.5,
      headCenterY + zoomSpan * 0.5,
    ];

    for (let f = 0; f < 28; f++) {
      await reportSeqProgress(Math.round(35 + (f / 28) * 30), `Act 3: Cutin Face Zoom (${f + 1}/28)`);

      const t = f < 5 ? 0.0 : Math.min(1.0, Math.pow((f - 5) / 22.0, 1.8));
      const curBox: ViewBox = [
        wideCutinBox[0] * (1 - t) + faceCloseupBox[0] * t,
        wideCutinBox[1] * (1 - t) + faceCloseupBox[1] * t,
        wideCutinBox[2] * (1 - t) + faceCloseupBox[2] * t,
        wideCutinBox[3] * (1 - t) + faceCloseupBox[3] * t,
      ];

      const allV = f === 0
        ? vc0
        : skinPreparedGeometry(cutinScene, samplePreparedPose(cutinLoopSampler, f, null), 0.0, settings.mirror);
      const { verts2d, depths } = project(allV, workW, workH, padPx, curBox, settings.viewAxes, Boolean(settings.invertDepth));
      const frameRgba = await rasterizeFrameFast(
        verts2d, cutinScene.allUvs, cutinFlat, depths,
        workW, workH, targetW, targetH,
        settings.alphaCutoff, settings.textureFilter,
        undefined, reusableRgba, frameRoi
      );

      if (tex01 && t > 0.35) {
        const glowAlpha = (t - 0.35) * 0.75;
        blendAdditiveSprite(
          frameRgba, targetW, targetH, tex01, VFX_SPRITES.sparkleBlue,
          targetW * 0.5, targetH * 0.48,
          targetW * 0.6 * t, targetW * 0.6 * t,
          glowAlpha * 0.65, [0.65, 0.88, 1.0]
        );
      }

      await pushOutputFrame(frameRgba, (tex01 && t > 0.35) ? fullRoi : frameRoi);
    }

    // --- ACT 4: Fox Tentacles Striking & Celestial Beam Climax (28 frames) ---
    await log?.('Animation', 'Rendering Act 4/4: Tentacles Strike & Celestial Beam Climax (treasureArms6_a)...');
    const vt0 = skinPreparedGeometry(cutinScene, samplePreparedPose(tentaclesSampler, 0, null), 0.0, settings.mirror);
    const anchorTent = recenterGeometry(vt0, cutinScene.partMeta, 'all').anchor;
    const tentBox = viewBoxForVerts(applyAnchor(vt0, anchorTent), settings.viewAxes)!;

    for (let f = 0; f < 28; f++) {
      await reportSeqProgress(Math.round(65 + (f / 28) * 25), `Act 4: Climax Beam Strike (${f + 1}/28)`);

      let shakeTargetX = 0, shakeTargetY = 0;
      if (f >= 4 && f <= 14) {
        const shakeMag = (1.0 - (f - 4) / 10.0) * (targetW * 0.016);
        shakeTargetX = Math.round(Math.sin(f * 3.7) * shakeMag);
        shakeTargetY = Math.round(Math.cos(f * 4.3) * shakeMag);
      }
      const shakeWorkX = shakeTargetX * (workW / targetW);
      const shakeWorkY = shakeTargetY * (workH / targetH);

      const allV = f === 0
        ? vt0
        : skinPreparedGeometry(cutinScene, samplePreparedPose(tentaclesSampler, f, null), 0.0, settings.mirror);
      const renV = applyAnchor(allV, anchorTent);
      const { verts2d, depths } = project(renV, workW, workH, padPx, tentBox, settings.viewAxes, Boolean(settings.invertDepth));

      if (shakeWorkX !== 0 || shakeWorkY !== 0) {
        for (let i = 0; i < verts2d.length; i += 2) {
          verts2d[i] += shakeWorkX;
          verts2d[i + 1] += shakeWorkY;
        }
      }

      const frameRgba = await rasterizeFrameFast(
        verts2d, cutinScene.allUvs, cutinFlat, depths,
        workW, workH, targetW, targetH,
        settings.alphaCutoff, settings.textureFilter,
        undefined, reusableRgba, frameRoi
      );

      if (tex01 && f >= 4 && f <= 24) {
        const beamProgress = (f - 4) / 20.0;
        const beamIntensity = Math.sin(beamProgress * Math.PI);
        const beamY = targetH * 0.62 + shakeTargetY;
        const beamH = targetH * (0.16 + 0.08 * beamIntensity);

        blendAdditiveSprite(
          frameRgba, targetW, targetH, tex01, VFX_SPRITES.beamMain,
          targetW * 0.5 + shakeTargetX, beamY,
          targetW * 1.15, beamH,
          beamIntensity * 0.95, [0.85, 0.95, 1.0]
        );

        if (tex02) {
          blendAdditiveSprite(
            frameRgba, targetW, targetH, tex02, VFX_SPRITES.energyWave,
            targetW * 0.5 + shakeTargetX, beamY,
            targetW * 1.1, beamH * 1.3,
            beamIntensity * 0.7, [0.5, 0.8, 1.0]
          );
        }

        if (f % 2 === 0) {
          blendAdditiveSprite(
            frameRgba, targetW, targetH, tex01, VFX_SPRITES.lightning,
            targetW * (0.3 + 0.4 * ((f % 4) / 4.0)), beamY + (f % 3 - 1) * (targetH * 0.04),
            targetW * 0.4, targetH * 0.2,
            beamIntensity * 0.85, [1.0, 0.95, 0.6]
          );
        }

        const rock1Y = targetH * 0.85 - ((f * 14) % (targetH * 0.5));
        const rock2Y = targetH * 0.75 - (((f + 5) * 11) % (targetH * 0.4));
        blendAdditiveSprite(frameRgba, targetW, targetH, tex01, VFX_SPRITES.rock1, targetW * 0.2 + shakeTargetX, rock1Y, targetW * 0.09, targetH * 0.07, 0.9, [0.9, 0.95, 1.0]);
        blendAdditiveSprite(frameRgba, targetW, targetH, tex01, VFX_SPRITES.rock2, targetW * 0.8 + shakeTargetX, rock2Y, targetW * 0.10, targetH * 0.08, 0.9, [0.9, 0.95, 1.0]);
      }

      await pushOutputFrame(frameRgba, (tex01 && f >= 4 && f <= 24) ? fullRoi : frameRoi);
    }
  } else {
    // =========================================================================
    // GENERIC SERVANT NP SEQUENCE CHOREOGRAPHY
    // =========================================================================
    const defaultTex = bundle.defaultTexture || Array.from(bundle.decodedTextures.values())[0];
    const primaryRootInfo = bundle.rootInfos?.[0];
    const rootName = primaryRootInfo?.name || Array.from(bundle.rootCounts.keys())[0] || 'model';
    const seqAxes = primaryRootInfo?.recommendedAxes || settings.viewAxes;
    const chosenEntries = bundle.entries.filter((e) => e.root === rootName);
    const clips = bundle.clips.filter((c) => (c.data?.clipBindingConstant?.genericBindings?.length || 0) > 0);
    const mainClip = clips[0] || bundle.clips[0];

    await log?.('Animation', `Rendering choreographed sequence for ${rootName} with clip ${mainClip?.name || 'default'}...`);
    const totalSeqFrames = 60;

    for (let f = 0; f < 6; f++) {
      await reportSeqProgress(Math.round((f / totalSeqFrames) * 10), `Intro Flash (${f + 1}/6)`, f === 0);
      const frameRgba = reusableRgba || new Uint8Array(targetW * targetH * 4);
      const alpha = Math.round(255 * Math.exp(-(f / 5.0) * 2.5));
      const pxCount = targetW * targetH;
      for (let i = 0; i < pxCount; i++) {
        frameRgba[i * 4 + 0] = 255;
        frameRgba[i * 4 + 1] = 253;
        frameRgba[i * 4 + 2] = 245;
        frameRgba[i * 4 + 3] = alpha;
      }
      await pushOutputFrame(frameRgba, fullRoi);
    }

    const mainSampler = prepareClipSampler(mainClip, bundle.pathMap);
    const mainScene = prepareSceneGeometry(chosenEntries, defaultTex, bundle.decodedTextures, bundle.assetsByPid);
    const mainFlat = flattenRenderBatches(mainScene.batches);

    const v0 = skinPreparedGeometry(mainScene, samplePreparedPose(mainSampler, 0, null), 0.0, settings.mirror);
    const anchor = recenterGeometry(v0, mainScene.partMeta, settings.gifCenter).anchor;
    const baseBox = viewBoxForVerts(applyAnchor(v0, anchor), seqAxes)!;

    for (let f = 0; f < totalSeqFrames - 6; f++) {
      await reportSeqProgress(Math.round(10 + (f / (totalSeqFrames - 6)) * 80), `Sequence Frame (${f + 1}/${totalSeqFrames - 6})`);

      const allV = f === 0
        ? v0
        : skinPreparedGeometry(mainScene, samplePreparedPose(mainSampler, f, null), 0.0, settings.mirror);
      const renV = applyAnchor(allV, anchor);
      const { verts2d, depths } = project(renV, workW, workH, padPx, baseBox, seqAxes, Boolean(settings.invertDepth));
      const frameRgba = await rasterizeFrameFast(
        verts2d, mainScene.allUvs, mainFlat, depths,
        workW, workH, targetW, targetH,
        settings.alphaCutoff, settings.textureFilter,
        undefined, reusableRgba, frameRoi
      );

      await pushOutputFrame(frameRgba, frameRoi);
    }
  }

  // Optional union trim
  let finalFrames = allFramesRgba;
  let outWidth = targetW;
  let outHeight = targetH;
  if (!animStream && trimTransparentOption) {
    const trimmed = trimFramesUnion(allFramesRgba, targetW, targetH);
    finalFrames = trimmed.trimmedFrames;
    outWidth = trimmed.width;
    outHeight = trimmed.height;
  }

  const totalFrames = producedFrames;
  let animDataUrl = '';
  let fileByteLength = 0;
  let lastFinishUi = performance.now();
  const emitFinish = (verb: string) => (done: number, tot: number) => {
    const now = performance.now();
    if (done === tot || now - lastFinishUi >= 100) {
      lastFinishUi = now;
      onProgress?.(92 + Math.round((done / tot) * 7), `${verb} (${done}/${tot})`);
    }
  };

  if (animStream) {
    const fmtName = animFormat.toUpperCase();
    onProgress?.(92, `Finishing ${fmtName} stream...`);
    const encoded = await animStream.finish(emitFinish(`Finalizing ${fmtName}`));
    animDataUrl = encoded.dataUrl;
    fileByteLength = encoded.bytes.byteLength;
  } else if (animFormat === 'webp') {
    onProgress?.(92, 'Encoding Animated WebP...');
    const encoded = await encodeWebpFrames(finalFrames, outWidth, outHeight, delayMs, {
      lossless: webpLossless,
      quality: webpQuality,
    });
    animDataUrl = encoded.dataUrl;
    fileByteLength = encoded.bytes.byteLength;
  } else {
    onProgress?.(92, 'Encoding Lossless 32-bit APNG...');
    await yieldToMain();
    const encoded = await encodeApngFrames(finalFrames, outWidth, outHeight, delayMs);
    animDataUrl = encoded.dataUrl;
    fileByteLength = encoded.bytes.byteLength;
  }

  const renderTimeMs = performance.now() - startTime;
  await log?.(
    'Done',
    `Full NP Sequence successfully rendered (${totalFrames} frames, ${outWidth}x${outHeight}) in ${(renderTimeMs / 1000).toFixed(2)}s!`,
    undefined,
    'success'
  );

  return {
    rgba: firstFrameRgba || finalFrames[0] || new Uint8Array(outWidth * outHeight * 4),
    width: outWidth,
    height: outHeight,
    renderTimeMs,
    isAnimated: true,
    animFormat,
    dataUrl: animDataUrl,
    frameCount: totalFrames,
    fileSizeBytes: fileByteLength,
  };
}
