import { ApngStreamEncoder, WebpStreamEncoder, downsampleRgbaForPreview } from './animEncoder';
import { planSequence, sequenceTiming, type SequenceTiming } from './sequenceTiming';
import { SceneRasterizer } from './sceneRasterizer';
import { detectNpIdFromBundle, loadNpSequenceResources, NpSequencerEngine } from './sequencer';
import type { TextureIsland } from './textureIslands';
import type { SequenceParts } from './sequenceParts';
import type { PreparedBundleData } from './unityBundle';
import type { AnimFormat, LogCallback, PreviewCallback, ProgressCallback, RenderSettings } from './types';

export function supportsSequence(bundle: PreparedBundleData | null): boolean {
  return !!bundle?.sequenceId;
}

export interface SequenceResult {
  parts: SequenceParts;
  timing: SequenceTiming;
  plan: ReturnType<typeof planSequence>;
  rgba: Uint8Array;
  width: number;
  height: number;
  renderTimeMs: number;
  isAnimated: boolean;
  animFormat: AnimFormat;
  dataUrl: string;
  playback?: import('./animEncoder').AnimationSource;
  frameCount: number;
  fileSizeBytes: number;
}

export interface SequenceRenderExtras {
  npId?: string;
  fps?: number;
  cuts?: TextureIsland[];
  onFrame?: (pixels: Uint8ClampedArray<ArrayBuffer>, sourceFrame: number) => void | Promise<void>;
  seqBytes?: Uint8Array;
  svtBytes?: Uint8Array;
}

export function resolveSequenceDimensions(settings: RenderSettings): { width: number; height: number } {
  const reqW = Math.max(320, Number(settings.width) || 1024);
  const reqH = Math.max(180, Number(settings.height) || 1024);
  // Square clip presets supply the NP width. Both sequence cameras use
  // vertical FOV, so a wider aspect reveals more of the scene horizontally.
  const landscape = reqW > reqH + 32;
  const width = Math.max(landscape ? 320 : 640, reqW) & ~1;
  const height = settings.npWidescreen ? width * 9 / 20 : landscape ? reqH : width * 9 / 16;
  return { width, height: Math.max(2, 2 * Math.round(height / 2)) };
}

// Share in-flight loading between bundle selection, playback and export.
// Consume the prewarmed engine once. Later renders need fresh timeline state.
const readyEngines = new WeakMap<PreparedBundleData, NpSequencerEngine>();
const pendingAssets = new WeakMap<PreparedBundleData, ReturnType<typeof loadNpSequenceResources>>();

export function prepareSequence(bundle: PreparedBundleData, log?: LogCallback) {
  const npId = detectNpIdFromBundle(bundle);
  let pending = pendingAssets.get(bundle);
  if (!pending) {
    pending = loadNpSequenceResources(bundle, npId, log).then(resources => {
      readyEngines.set(bundle, new NpSequencerEngine(bundle, resources));
      return resources;
    });
    pendingAssets.set(bundle, pending);
    pending.catch(() => pendingAssets.delete(bundle));
  }
  return pending;
}

export async function getSequenceTiming(bundle: PreparedBundleData, log?: LogCallback) {
  const resources = await prepareSequence(bundle, log);
  const engine = readyEngines.get(bundle) ?? new NpSequencerEngine(bundle, resources);
  return { ...sequenceTiming(resources.sequence, engine.supports60Fps), shots: engine.clipShots };
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function renderChoreographedSequence(
  bundle: PreparedBundleData,
  settings: RenderSettings,
  onProgress?: ProgressCallback,
  log?: LogCallback,
  onPreview?: PreviewCallback,
  _trimTransparentOption: boolean = false,
  extras?: SequenceRenderExtras,
): Promise<SequenceResult> {
  const tStart = performance.now();
  const { width, height } = resolveSequenceDimensions(settings);
  const animFormat: AnimFormat = settings.animFormat || 'webp';
  const webpLossless = Boolean(settings.webpLossless ?? false);
  const webpQuality = Number(settings.webpQuality ?? 80);

  await onProgress?.(3, 'Fetching NP sequence timeline & servant assets');
  const npId = detectNpIdFromBundle(bundle, extras?.npId);
  const resources = extras?.seqBytes || extras?.svtBytes
    ? await loadNpSequenceResources(bundle, npId, log, extras)
    : await prepareSequence(bundle, log);

  const prepared = readyEngines.get(bundle);
  const engine = prepared?.sequence === resources.sequence ? prepared : new NpSequencerEngine(bundle, resources);
  readyEngines.delete(bundle);
  if (extras?.cuts?.length) engine.applyCuts(extras.cuts);
  const timing = { ...sequenceTiming(resources.sequence, engine.supports60Fps), shots: engine.clipShots };
  const plan = planSequence(timing, settings.npPlayback, extras?.fps);
  const { count: totalFrames, fps, start, end, speed } = plan;
  const delayMs = 1000 * plan.duration / totalFrames;

  // Advance earlier events, animated emitters and live particles without
  // rasterizing or encoding the skipped frames.
  let lastYield = performance.now();
  for (let i = 0; i < start; i++) {
    engine.stepTo(i * plan.step);
    if (performance.now() - lastYield > 80) {
      await onProgress?.(4 + Math.floor(5 * i / start), `Preparing NP frame ${start} (${i}/${start})`);
      await yieldToMain();
      lastYield = performance.now();
    }
  }

  await log?.(
    'Animation',
    `Rendering NP ${resources.npId} frames ${start}–${end} at ${speed}× (${plan.duration.toFixed(2)}s, ${totalFrames} frames @ ${fps}fps, ${width}x${height}, ${animFormat.toUpperCase()})`,
    undefined,
    'info',
  );

  const rasterizer = new SceneRasterizer(width, height);
  await log?.(
    'Rasterizer',
    `SceneRasterizer initialized: backend=${rasterizer.isHardware ? 'WebGL2 Hardware 3D' : 'CPU Software 3D'}`,
    undefined,
    'info',
  );

  const encoder =
    animFormat === 'apng'
      ? new ApngStreamEncoder(width, height, delayMs)
      : new WebpStreamEncoder(width, height, delayMs, { lossless: webpLossless, quality: webpQuality });

  const firstFrameRgba = new Uint8Array(width * height * 4);

  let lastYieldAt = performance.now();
  let lastDisplayAt = -Infinity;
  let lastProgressAt = 0;

  try {
    const queueFrame = (index: number) => {
      engine.drawFrame(rasterizer, width, height, plan.timeAt(index), settings.npOpening);
      return rasterizer.queueReadback();
    };
    let pending = queueFrame(0);
    for (let fi = 0; fi < totalFrames; fi++) {
      const collect = pending;
      if (fi + 1 < totalFrames) pending = queueFrame(fi + 1);
      const rgba8 = collect();
      const frameBytes = new Uint8Array(rgba8.buffer, rgba8.byteOffset, rgba8.byteLength);
      if (fi === 0) {
        firstFrameRgba.set(frameBytes);
      }

      // Display the same full-resolution pixels that go to the encoder.
      // Skip redundant paints on fast devices without dropping encoded frames.
      if (extras?.onFrame && (performance.now() - lastDisplayAt >= delayMs || fi === totalFrames - 1)) {
        await extras.onFrame(rgba8, plan.frameAt(fi));
        lastDisplayAt = performance.now();
        await yieldToMain();
        lastYieldAt = performance.now();
      }
      await encoder.pushFrame(frameBytes);

      const now = performance.now();
      if (onPreview && typeof document !== 'undefined' && fi === 0) {
        try {
          const pw = 256;
          const ph = Math.max(2, Math.round((pw * height) / width));
          const thumb = downsampleRgbaForPreview(frameBytes, width, height, pw, ph);
          const c = document.createElement('canvas');
          c.width = pw;
          c.height = ph;
          const ctx = c.getContext('2d');
          if (ctx) {
            const img = ctx.createImageData(pw, ph);
            img.data.set(thumb);
            ctx.putImageData(img, 0, 0);
            onPreview(c);
          }
        } catch {
          // ignore preview errors
        }
      }

      if (now - lastProgressAt >= 120 || fi === totalFrames - 1) {
        lastProgressAt = now;
        const pct = 10 + Math.round(((fi + 1) / totalFrames) * 75);
        await onProgress?.(pct, `Rendering NP (${fi + 1}/${totalFrames} frames)`);
      }

      if (now - lastYieldAt >= 80) {
        await yieldToMain();
        lastYieldAt = performance.now();
      }
    }
  } finally {
    rasterizer.dispose();
  }

  await onProgress?.(88, `Finalizing ${animFormat.toUpperCase()} (${totalFrames} frames)`);
  const encoded = await encoder.finish((done, total) => {
    const pct = 88 + Math.round((done / Math.max(1, total)) * 11);
    onProgress?.(pct, `Encoding ${animFormat.toUpperCase()} (${done}/${total})`);
  });

  const renderTimeMs = performance.now() - tStart;
  await onProgress?.(100, `Completed ${resources.npId} (${totalFrames} frames)`);

  return {
    parts: engine.parts,
    timing,
    plan,
    rgba: firstFrameRgba,
    width,
    height,
    renderTimeMs,
    isAnimated: totalFrames > 1,
    animFormat,
    dataUrl: encoded.dataUrl,
    playback: encoded.playback,
    frameCount: totalFrames,
    fileSizeBytes: encoded.bytes.byteLength,
  };
}
