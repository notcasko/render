import {
  AnimFormat,
  ClipInfo,
  LogCallback,
  PreviewCallback,
  ProgressCallback,
  RenderEntry,
  RenderSettings,
  SelectionOptions,
  TextureFilter,
  Vec3,
  ViewBox,
} from './types';
import { parseUnityBundle, PreparedBundleData, DecodedTexture, decodedTextureToDataUrl, crc32, fullPathOfTransform } from './unityBundle';
import { enrichPreparedBundleMetadata } from './bundleAnalysis';
import { getClipInfo, prepareClipSampler, samplePreparedPose } from './animation';
import { applyAnchor, prepareSceneGeometry, recenterGeometry, skinPreparedGeometry } from './skinning';
import { project, refineViewBoxFromPixelBbox, alphaBbox, largestComponentBbox, viewBoxForVerts } from './projection';
import {
  blitTightCrop,
  extractTightFrameCrop,
  flattenRenderBatches,
  TightFrameCrop,
  trimTransparent,
  yieldToMain,
} from './rasterizer';
import { getGlRasterizer, PixelRoi, rasterizeFrameFast } from './glRasterizer';
import {
  ApngStreamEncoder,
  downsampleRgbaForPreview,
  encodeApngFrames,
  encodeWebpFrames,
  formatFileSize,
  supportsNativeDeflate,
  WebpStreamEncoder,
} from './animEncoder';
import { extractTextureIslands, getExcludedTrianglesForEntry, TextureIsland } from './textureIslands';
import { renderChoreographedSequence, SequenceResult, type SequenceRenderExtras } from './sequence';

export class RenderPipeline {
  private preparedBundle: PreparedBundleData | null = null;
  private cachedIslands: TextureIsland[] = [];
  private cachedIslandsKey: string = '';

  public getOrExtractIslands(
    chosenEntries?: RenderEntry[],
    targetTex?: DecodedTexture,
    selection?: SelectionOptions
  ): TextureIsland[] {
    if (!this.preparedBundle) return [];
    const entries = chosenEntries || (selection ? this.chooseEntries(this.preparedBundle.entries, selection) : this.preparedBundle.entries);
    const fallbackTex = targetTex || this.preparedBundle.defaultTexture || Array.from(this.preparedBundle.decodedTextures.values())[0];
    if (!fallbackTex) return [];

    const skipTwin = Boolean(selection?.textureName);
    const key = `${entries.map((e) => e.index).join(',')}_${fallbackTex.name}_${skipTwin}`;
    if (this.cachedIslandsKey === key && this.cachedIslands.length > 0) {
      return this.cachedIslands;
    }

    this.cachedIslands = extractTextureIslands(
      entries,
      this.preparedBundle.decodedTextures,
      fallbackTex,
      this.preparedBundle.assetsByPid,
      skipTwin
    );
    this.cachedIslandsKey = key;
    return this.cachedIslands;
  }

  public extractTextureIslandsForCurrent(selection: SelectionOptions): TextureIsland[] {
    if (!this.preparedBundle) return [];
    const chosen = this.chooseEntries(this.preparedBundle.entries, selection);
    let targetTex = this.preparedBundle.defaultTexture;
    if (selection.textureName) {
      const want = selection.textureName.toLowerCase();
      targetTex = this.preparedBundle.decodedTextures.get(want) || targetTex;
    }
    if (!targetTex && this.preparedBundle.decodedTextures.size > 0) {
      targetTex = Array.from(this.preparedBundle.decodedTextures.values())[0];
    }
    if (!targetTex) return [];
    return this.getOrExtractIslands(chosen, targetTex, selection);
  }

  private getExcludedTrianglesMap(
    chosenEntries: RenderEntry[],
    selection: SelectionOptions,
    targetTex: DecodedTexture
  ): Map<number, Set<number>> | null {
    if (!selection.excludedIslands || selection.excludedIslands.length === 0) {
      return null;
    }
    const islands = this.getOrExtractIslands(chosenEntries, targetTex, selection);
    const map = new Map<number, Set<number>>();
    for (const entry of chosenEntries) {
      const set = getExcludedTrianglesForEntry(islands, selection.excludedIslands, entry.index);
      if (set && set.size > 0) {
        map.set(entry.index, set);
      }
    }
    return map.size > 0 ? map : null;
  }

  public async fetchBundle(
    npId: string | number,
    log?: LogCallback,
    onProgress?: (receivedBytes: number, totalBytes: number) => void
  ): Promise<Uint8Array> {
    const remoteUrl = `https://static.atlasacademy.io/file/aa-fgo-decrypt-jp/NoblePhantasm/${npId}`;
    let response: Response;
    try {
      log?.('Network', `Initiating download from AtlasAcademy CDN...`);
      response = await fetch(remoteUrl);
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    } catch (e: any) {
      log?.('Network', `AtlasAcademy fetch failed (${e.message}), trying local cached /${npId}...`, undefined, 'warn');
      response = await fetch(`/${npId}`);
      if (!response.ok) {
        throw new Error(`Failed to load NP file ${npId}: ${e.message}`);
      }
    }

    const totalBytes = Number(response.headers.get('content-length') || 0);
    const reader = response.body?.getReader();
    if (!reader) {
      const buf = await response.arrayBuffer();
      return new Uint8Array(buf);
    }

    const chunks: Uint8Array[] = [];
    let receivedBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        receivedBytes += value.length;
        onProgress?.(receivedBytes, totalBytes);
      }
    }

    const merged = new Uint8Array(receivedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    log?.(
      'Network',
      `Downloaded ${(receivedBytes / (1024 * 1024)).toFixed(2)} MB successfully`,
      undefined,
      'success'
    );
    return merged;
  }

  public async loadBundle(
    buffer: ArrayBuffer | Uint8Array,
    log?: LogCallback
  ): Promise<PreparedBundleData> {
    this.cachedIslands = [];
    this.cachedIslandsKey = '';
    const parsed = await parseUnityBundle(buffer, log);
    this.preparedBundle = enrichPreparedBundleMetadata(parsed);
    return this.preparedBundle;
  }

  public getLoadedBundle(): PreparedBundleData | null {
    return this.preparedBundle;
  }

  public getBundleTextures(): DecodedTexture[] {
    if (!this.preparedBundle) return [];
    return this.preparedBundle.decodedTexturesList || Array.from(this.preparedBundle.decodedTextures.values());
  }

  public getTextureByName(name: string): DecodedTexture | null {
    if (!this.preparedBundle) return null;
    return (
      this.preparedBundle.decodedTexturesList?.find((t) => t.name === name) ||
      this.preparedBundle.decodedTextures.get(name.toLowerCase()) ||
      null
    );
  }

  public chooseEntries(
    allEntries: RenderEntry[],
    selection: SelectionOptions,
    log?: LogCallback
  ): RenderEntry[] {
    const { roots, onlyMeshes, includeMeshes, excludeMeshes, onlyPaths, includePaths, excludePaths } = selection;

    log?.('Discovery', `Filtering ${allEntries.length} entries for roots: [${roots.join(', ')}]`);

    let filtered = allEntries;
    if (roots && roots.length > 0 && !roots.includes('all')) {
      filtered = filtered.filter(e => roots.includes(e.root));
    }

    if (onlyMeshes && onlyMeshes.length > 0) {
      filtered = filtered.filter(e => onlyMeshes.includes(e.meshName));
    }
    if (onlyPaths && onlyPaths.length > 0) {
      filtered = filtered.filter(e => onlyPaths.some(p => e.fullPath.includes(p)));
    }
    if (includeMeshes && includeMeshes.length > 0) {
      const extra = allEntries.filter(e => includeMeshes.includes(e.meshName));
      filtered = Array.from(new Set([...filtered, ...extra]));
    }
    if (includePaths && includePaths.length > 0) {
      const extra = allEntries.filter(e => includePaths.some(p => e.fullPath.includes(p)));
      filtered = Array.from(new Set([...filtered, ...extra]));
    }
    if (excludeMeshes && excludeMeshes.length > 0) {
      filtered = filtered.filter(e => !excludeMeshes.includes(e.meshName));
    }
    if (excludePaths && excludePaths.length > 0) {
      filtered = filtered.filter(e => !excludePaths.some(p => e.fullPath.includes(p)));
    }

    log?.('Discovery', `Selected ${filtered.length} entries: ${filtered.map(e => `${e.root}/${e.meshName}`).join(', ')}`);
    return filtered;
  }

  public findClip(clipName: string, chosenEntries?: RenderEntry[]): any | null {
    if (!this.preparedBundle) return null;
    const want = clipName.toLowerCase();
    let candidates = this.preparedBundle.clips.filter(c => c.name.toLowerCase() === want);
    if (candidates.length === 0) {
      candidates = this.preparedBundle.clips.filter(c => c.name.toLowerCase().includes(want));
    }
    if (candidates.length === 0) return null;
    if (candidates.length === 1 || !chosenEntries || chosenEntries.length === 0) {
      return candidates[0];
    }

    const assetsByPid = this.preparedBundle.assetsByPid;
    const activeBoneCRCs = new Set<number>();
    for (const entry of chosenEntries) {
      const bones = entry.smrAsset?.data?.bones || [];
      for (const b of bones) {
        const bTr = assetsByPid.get(b.m_PathID);
        if (bTr) {
          const bFull = fullPathOfTransform(bTr, assetsByPid);
          const bRel = bFull.includes('/') ? bFull.slice(bFull.indexOf('/') + 1) : bFull;
          activeBoneCRCs.add(crc32(bRel));
          activeBoneCRCs.add(crc32(bFull));
        }
      }
      const rbPid = entry.smrAsset?.data?.rootBone?.m_PathID;
      if (rbPid) {
        const rbTr = assetsByPid.get(rbPid);
        if (rbTr) {
          const rbFull = fullPathOfTransform(rbTr, assetsByPid);
          const rbRel = rbFull.includes('/') ? rbFull.slice(rbFull.indexOf('/') + 1) : rbFull;
          activeBoneCRCs.add(crc32(rbRel));
          activeBoneCRCs.add(crc32(rbFull));
        }
      }
    }

    let bestClip = candidates[0];
    let bestScore = -1;

    for (const clip of candidates) {
      const bindings = clip.data?.clipBindingConstant?.genericBindings || [];
      let score = 0;
      for (const b of bindings) {
        if (activeBoneCRCs.has(Number(b.path))) {
          score++;
        }
      }
      const isExact = clip.name.toLowerCase() === want;
      const finalScore = score * 10 + (isExact ? 1 : 0);
      if (finalScore > bestScore) {
        bestScore = finalScore;
        bestClip = clip;
      }
    }

    return bestClip;
  }

  public getClipInfo(clipName: string, chosenEntries?: RenderEntry[]): ClipInfo | null {
    if (!this.preparedBundle) return null;
    const clip = this.findClip(clipName, chosenEntries);
    if (!clip) return null;
    return getClipInfo(clip, chosenEntries, this.preparedBundle.assetsByPid);
  }

  public async render(
    settings: RenderSettings,
    selection: SelectionOptions,
    clipName: string,
    callbacks?: {
      onLog?: LogCallback;
      onProgress?: ProgressCallback;
      onPreview?: PreviewCallback;
    },
    trimTransparentOption: boolean = false
  ): Promise<{
    rgba: Uint8Array;
    width: number;
    height: number;
    renderTimeMs: number;
    isAnimated: boolean;
    animFormat?: AnimFormat;
    webpLossless?: boolean;
    dataUrl?: string;
    displayDataUrl?: string;
    playback?: import('./animEncoder').AnimationSource;
    staticPreviewRgba?: Uint8Array;
    staticPreviewWidth?: number;
    staticPreviewHeight?: number;
    frameCount?: number;
    fileSizeBytes?: number;
  }> {
    const startTime = performance.now();
    const log = callbacks?.onLog;
    const onProgress = callbacks?.onProgress;
    const onPreview = callbacks?.onPreview;

    const emitLog = async (
      category: any,
      message: string,
      detail?: string,
      level: 'info' | 'warn' | 'error' | 'success' = 'info'
    ) => {
      log?.(category, message, detail, level);
      await yieldToMain();
    };

    const emitProgress = async (pct: number, stage: string) => {
      onProgress?.(pct, stage);
      await yieldToMain();
    };

    if (!this.preparedBundle) {
      throw new Error('No bundle loaded. Please load or download a bundle first.');
    }

    // 1. Select render entries
    const chosenEntries = this.chooseEntries(this.preparedBundle.entries, selection, log);
    if (chosenEntries.length === 0) {
      throw new Error(`No render entries matched the selection. Roots available: ${Array.from(this.preparedBundle.rootCounts.keys()).join(', ')}`);
    }

    // 2. Select clip best matching chosen entries
    const clip = this.findClip(clipName, chosenEntries);
    if (!clip) {
      const available = this.preparedBundle.clips.map(c => c.name).join(', ');
      throw new Error(`Clip "${clipName}" not found in bundle. Available clips: ${available}`);
    }
    await emitLog('Animation', `Selected animation clip: "${clip.name}"`);

    const clipInfo = getClipInfo(clip, chosenEntries, this.preparedBundle.assetsByPid);
    const hasAnimation = clipInfo.hasAnimation && clipInfo.totalFrames > 0;
    const isAnimatedMode =
      hasAnimation &&
      settings.gifStartFrame !== undefined &&
      settings.gifEndFrame !== undefined &&
      settings.gifEndFrame > settings.gifStartFrame;
    const animFormat: AnimFormat = settings.animFormat || 'webp';
    const webpLossless = settings.webpLossless ?? true;
    const webpQuality = settings.webpQuality ?? 95;

    // 3. Select default texture
    const skipTwinTextureInheritance = Boolean(selection.textureName);
    let targetTex = this.preparedBundle.defaultTexture;
    if (selection.textureName) {
      const want = selection.textureName.toLowerCase();
      targetTex = this.preparedBundle.decodedTextures.get(want) || targetTex;
    }
    if (!targetTex) {
      throw new Error('No decoded texture available for rendering');
    }

    const excludedTrianglesByEntry = this.getExcludedTrianglesMap(chosenEntries, selection, targetTex);
    if (selection.excludedIslands && selection.excludedIslands.length > 0) {
      await emitLog('Discovery', `Undress filter active: excluding ${selection.excludedIslands.length} texture part(s)`);
    }

    const clipSampler = prepareClipSampler(clip, this.preparedBundle.pathMap, log);
    const sceneGeom = prepareSceneGeometry(
      chosenEntries,
      targetTex,
      this.preparedBundle.decodedTextures,
      this.preparedBundle.assetsByPid,
      selection.includeBones,
      selection.excludeBones,
      excludedTrianglesByEntry,
      log,
      skipTwinTextureInheritance
    );
    const allUvs = sceneGeom.allUvs;
    const flatBatches = flattenRenderBatches(sceneGeom.batches);
    const glRasterizer = getGlRasterizer();
    const hasGpu = Boolean(glRasterizer);
    const backendLabel = glRasterizer ? `WebGL2 GPU ${glRasterizer.getPrecisionLabel()}` : 'CPU';

    // Hardcoded padding fraction at 0.05 (Requirement #1)
    const padFrac = 0.05;

    // ----------------- MULTI-FRAME ANIMATION MODE (WEBP / APNG) -----------------
    if (isAnimatedMode) {
      const startFrame = settings.gifStartFrame!;
      const endFrame = settings.gifEndFrame!;
      const totalFrames = endFrame - startFrame + 1;
      const formatLabel = animFormat === 'webp'
        ? (webpLossless ? 'WebP (32-bit Lossless)' : `WebP (HQ q${webpQuality}, lossless alpha)`)
        : 'APNG (32-bit Lossless Truecolor)';
      await emitLog(
        'Animation',
        `Starting animation render (${formatLabel}, backend=${backendLabel}): ${totalFrames} frames (frame ${startFrame} to ${endFrame}) at ${settings.width}x${settings.height}...`
      );

      // A. Compute pose, skinned vertices, anchor, and union camera box in a single pass
      const tAnimStart = performance.now();
      await emitProgress(10, 'Sampling animation & locking camera framing');
      const pose0 = samplePreparedPose(clipSampler, startFrame, null);
      const rawV0 = skinPreparedGeometry(sceneGeom, pose0, 0.0, settings.mirror);
      const lockedAnchor: Vec3 = (settings.gifCenter && settings.gifCenter !== 'none')
        ? recenterGeometry(rawV0, sceneGeom.partMeta, settings.gifCenter).anchor
        : [0, 0, 0];

      const anchoredFramesV: Float64Array[] = new Array(totalFrames);
      let unionBox: ViewBox | null = null;
      let lastSkinYield = performance.now();

      for (let i = 0; i < totalFrames; i++) {
        const rawV = i === 0
          ? rawV0
          : skinPreparedGeometry(sceneGeom, samplePreparedPose(clipSampler, startFrame + i, null), 0.0, settings.mirror);
        const anchoredV = applyAnchor(rawV, lockedAnchor);
        anchoredFramesV[i] = anchoredV;

        const box = viewBoxForVerts(anchoredV, settings.viewAxes);
        if (box) {
          if (!unionBox) {
            unionBox = [...box];
          } else {
            if (box[0] < unionBox[0]) unionBox[0] = box[0];
            if (box[1] > unionBox[1]) unionBox[1] = box[1];
            if (box[2] < unionBox[2]) unionBox[2] = box[2];
            if (box[3] > unionBox[3]) unionBox[3] = box[3];
          }
        }
        const now = performance.now();
        if (now - lastSkinYield >= 120) {
          await yieldToMain();
          lastSkinYield = performance.now();
        }
      }
      const skinMs = performance.now() - tAnimStart;

      const tCamStart = performance.now();
      const lockedCameraBox: ViewBox = unionBox || [-1, 1, -1, 1];
      const roughSize = hasGpu ? 512 : 384;
      const roughPad = Math.round(roughSize * padFrac);

      // Pass 2: Refine view box by sampling key frames to capture full animation bounds
      const maxRoughSamples = hasGpu ? 24 : 8;
      const sampleStep = Math.max(1, Math.floor((totalFrames - 1) / Math.max(1, maxRoughSamples - 1)));
      const sampleIndices = new Set<number>();
      for (let i = 0; i < totalFrames; i += sampleStep) {
        sampleIndices.add(i);
      }
      sampleIndices.add(totalFrames - 1);

      let unionRoughBbox: [number, number, number, number] | null = null;
      for (const idx of sampleIndices) {
        const rv = anchoredFramesV[idx];
        const { verts2d: rV2d, depths: rDepths } = project(
          rv,
          roughSize,
          roughSize,
          roughPad,
          lockedCameraBox,
          settings.viewAxes,
          Boolean(settings.invertDepth)
        );
        const roughRgba = await rasterizeFrameFast(
          rV2d,
          allUvs,
          flatBatches,
          rDepths,
          roughSize,
          roughSize,
          roughSize,
          roughSize,
          settings.alphaCutoff,
          'nearest'
        );
        const frameBbox = settings.focusMode === 'largest_component'
          ? largestComponentBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff)
          : alphaBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff);

        if (frameBbox) {
          if (!unionRoughBbox) {
            unionRoughBbox = [...frameBbox];
          } else {
            if (frameBbox[0] < unionRoughBbox[0]) unionRoughBbox[0] = frameBbox[0];
            if (frameBbox[1] < unionRoughBbox[1]) unionRoughBbox[1] = frameBbox[1];
            if (frameBbox[2] > unionRoughBbox[2]) unionRoughBbox[2] = frameBbox[2];
            if (frameBbox[3] > unionRoughBbox[3]) unionRoughBbox[3] = frameBbox[3];
          }
        }
      }

      let refinedBox: ViewBox = lockedCameraBox;
      if (unionRoughBbox) {
        refinedBox = refineViewBoxFromPixelBbox(lockedCameraBox, unionRoughBbox, roughSize, roughSize, roughPad, log);
      }
      const camMs = performance.now() - tCamStart;

      // Fast preview on start frame with refined camera
      if (onPreview) {
        try {
          const previewSize = 256;
          const previewPad = Math.round(previewSize * padFrac);
          const { verts2d: pV2d, depths: pDepths } = project(
            anchoredFramesV[0],
            previewSize,
            previewSize,
            previewPad,
            refinedBox,
            settings.viewAxes,
            Boolean(settings.invertDepth)
          );
          const previewRgba = await rasterizeFrameFast(
            pV2d, allUvs, flatBatches, pDepths,
            previewSize, previewSize, previewSize, previewSize,
            settings.alphaCutoff, 'nearest'
          );
          const previewCanvas = document.createElement('canvas');
          previewCanvas.width = previewSize;
          previewCanvas.height = previewSize;
          const pCtx = previewCanvas.getContext('2d');
          if (pCtx) {
            const imgData = pCtx.createImageData(previewSize, previewSize);
            imgData.data.set(previewRgba);
            pCtx.putImageData(imgData, 0, 0);
            onPreview(previewCanvas);
            await yieldToMain();
          }
        } catch {}
      }

      // B. Render all frames (streaming WebP or APNG compression concurrently via Web Workers)
      const tRastStart = performance.now();
      const MAX_WORK_SIZE = 4096;
      const targetW = settings.width;
      const targetH = settings.height;
      let workW = targetW;
      let workH = targetH;
      if (targetW < MAX_WORK_SIZE && settings.supersample > 1) {
        workW = Math.min(MAX_WORK_SIZE, targetW * settings.supersample);
        workH = Math.min(MAX_WORK_SIZE, targetH * settings.supersample);
      }
      const padPx = Math.round(Math.min(workW, workH) * padFrac);

      const fps = clipInfo.sampleRate || 30.0;
      const delayMs = Math.max(10, Math.round(1000 / fps));
      const createAnimEncoder = (w: number, h: number): ApngStreamEncoder | WebpStreamEncoder | null => {
        if (animFormat === 'webp') {
          return new WebpStreamEncoder(w, h, delayMs, { lossless: webpLossless, quality: webpQuality });
        }
        return supportsNativeDeflate() ? new ApngStreamEncoder(w, h, delayMs) : null;
      };
      const createPreviewEncoder = (w: number, h: number): ApngStreamEncoder | WebpStreamEncoder =>
        supportsNativeDeflate()
          ? new ApngStreamEncoder(w, h, delayMs)
          : new WebpStreamEncoder(w, h, delayMs, { lossless: true });

      const animStream = !trimTransparentOption ? createAnimEncoder(targetW, targetH) : null;

      // When exporting heavy animations (>1024px), also produce a lightweight <=768px animated preview
      // so Chromium doesn't stutter or flicker uploading 67MB GPU textures 30x/sec, while Save exports full-res.
      const MAX_DISPLAY_DIM = 768;
      const needLightweightDisplay = !trimTransparentOption && (targetW > 1024 || targetH > 1024);
      const dispScale = needLightweightDisplay ? Math.min(MAX_DISPLAY_DIM / targetW, MAX_DISPLAY_DIM / targetH) : 1;
      const dispW = Math.max(1, Math.round(targetW * dispScale));
      const dispH = Math.max(1, Math.round(targetH * dispScale));
      const previewStream = needLightweightDisplay ? createPreviewEncoder(dispW, dispH) : null;
      const previewReusable = previewStream ? new Uint8Array(dispW * dispH * 4) : undefined;

      // Reuse a single target RGBA buffer when streaming or tight-crop trim consumes synchronously to eliminate GC churn
      const reusableRgba = (animStream || trimTransparentOption) ? new Uint8Array(targetW * targetH * 4) : undefined;
      const frameRoi: PixelRoi = { x: 0, y: 0, w: targetW, h: targetH };
      let firstFrameRgba: Uint8Array | null = null;
      let firstDisplayRgba: Uint8Array | null = null;
      let staticDisplayW = 0;
      let staticDisplayH = 0;
      const tightCrops: TightFrameCrop[] = trimTransparentOption ? new Array(totalFrames) : [];
      let trimMinX = targetW;
      let trimMinY = targetH;
      let trimMaxX = -1;
      let trimMaxY = -1;
      const allFramesRgba: Uint8Array[] = (animStream || trimTransparentOption) ? [] : new Array(totalFrames);

      let lastUiUpdate = performance.now();
      let gpuMs = 0;
      let pushMs = 0;
      let uiMs = 0;

      for (let i = 0; i < totalFrames; i++) {
        const f = startFrame + i;
        const pct = Math.round(20 + (i / totalFrames) * (trimTransparentOption ? 55 : 70));
        const now = performance.now();
        if (!hasGpu) {
          const tUi0 = performance.now();
          await emitProgress(pct, `Rendering animation frame ${f} (${i + 1}/${totalFrames})`);
          uiMs += performance.now() - tUi0;
        } else if (now - lastUiUpdate >= 200) {
          const tUi0 = performance.now();
          onProgress?.(pct, `Rendering frame ${f} (${i + 1}/${totalFrames})`);
          await yieldToMain();
          const tNow = performance.now();
          uiMs += tNow - tUi0;
          lastUiUpdate = tNow;
        }

        const { verts2d, depths } = project(
          anchoredFramesV[i],
          workW,
          workH,
          padPx,
          refinedBox,
          settings.viewAxes,
          Boolean(settings.invertDepth)
        );
        const tGpu0 = performance.now();
        const frameRgba = await rasterizeFrameFast(
          verts2d,
          allUvs,
          flatBatches,
          depths,
          workW,
          workH,
          targetW,
          targetH,
          settings.alphaCutoff,
          settings.textureFilter,
          undefined,
          reusableRgba,
          frameRoi
        );
        const tPush0 = performance.now();
        gpuMs += tPush0 - tGpu0;

        if (i === 0) {
          if (!trimTransparentOption) {
            firstFrameRgba = frameRgba.byteLength <= 1024 * 1024 * 4 ? frameRgba.slice() : null;
          }
          if (targetW > 1024 || targetH > 1024) {
            const pScale = Math.min(768 / targetW, 768 / targetH);
            staticDisplayW = Math.max(1, Math.round(targetW * pScale));
            staticDisplayH = Math.max(1, Math.round(targetH * pScale));
            firstDisplayRgba = downsampleRgbaForPreview(frameRgba, targetW, targetH, staticDisplayW, staticDisplayH);
          } else {
            staticDisplayW = targetW;
            staticDisplayH = targetH;
            firstDisplayRgba = frameRgba.slice();
          }
        }

        if (previewStream) {
          const pFrame = downsampleRgbaForPreview(frameRgba, targetW, targetH, dispW, dispH, previewReusable);
          await previewStream.pushFrame(pFrame);
        }

        if (trimTransparentOption) {
          const tight = extractTightFrameCrop(frameRgba, targetW, targetH, frameRoi, 1);
          tightCrops[i] = tight;
          if (tight.w > 0 && tight.h > 0) {
            if (tight.x < trimMinX) trimMinX = tight.x;
            if (tight.y < trimMinY) trimMinY = tight.y;
            if (tight.x + tight.w - 1 > trimMaxX) trimMaxX = tight.x + tight.w - 1;
            if (tight.y + tight.h - 1 > trimMaxY) trimMaxY = tight.y + tight.h - 1;
          }
        } else if (animStream) {
          await animStream.pushFrame(frameRgba, frameRoi);
        } else {
          allFramesRgba[i] = frameRgba;
        }
        pushMs += performance.now() - tPush0;
      }
      const rastMs = performance.now() - tRastStart;

      // Resolve union trim dimensions & stream tight crops into encoder
      let outWidth = targetW;
      let outHeight = targetH;
      let animDataUrl = '';
      let playback: import('./animEncoder').AnimationSource | undefined;
      let displayDataUrl: string | undefined;
      let fileByteLength = 0;

      const tEncStart = performance.now();
      let lastFinishUi = performance.now();
      const emitFinishProgress = (verb: string) => (done: number, total: number) => {
        const now = performance.now();
        if (done === total || now - lastFinishUi >= 100) {
          lastFinishUi = now;
          onProgress?.(92 + Math.round((done / total) * 7), `${verb} (${done}/${total})`);
        }
      };

      const fmtTag = animFormat.toUpperCase();
      if (trimTransparentOption) {
        const hasAnyOpaque = trimMaxX >= trimMinX && trimMaxY >= trimMinY;
        const originX = hasAnyOpaque ? trimMinX : 0;
        const originY = hasAnyOpaque ? trimMinY : 0;
        outWidth = hasAnyOpaque ? (trimMaxX - trimMinX + 1) : targetW;
        outHeight = hasAnyOpaque ? (trimMaxY - trimMinY + 1) : targetH;

        await emitLog(
          'Rasterizer',
          `Trimmed transparent borders across all ${totalFrames} frames: ${targetW}x${targetH} -> ${outWidth}x${outHeight} (ImageMagick union trim)`,
          undefined,
          'info'
        );

        const needTrimDisplay = outWidth > 1024 || outHeight > 1024;
        const trimDispScale = needTrimDisplay ? Math.min(768 / outWidth, 768 / outHeight) : 1;
        const trimDispW = Math.max(1, Math.round(outWidth * trimDispScale));
        const trimDispH = Math.max(1, Math.round(outHeight * trimDispScale));
        const trimPreviewStream = needTrimDisplay ? createPreviewEncoder(trimDispW, trimDispH) : null;
        const trimPreviewReusable = trimPreviewStream ? new Uint8Array(trimDispW * trimDispH * 4) : undefined;

        const trimStream = createAnimEncoder(outWidth, outHeight);
        const rollingBuf = trimStream ? new Uint8Array(outWidth * outHeight * 4) : null;
        const fallbackFrames: Uint8Array[] = trimStream ? [] : new Array(totalFrames);

        await emitProgress(78, `Encoding trimmed ${outWidth}x${outHeight} ${fmtTag}`);
        for (let i = 0; i < totalFrames; i++) {
          const tight = tightCrops[i];
          const frameBuf = rollingBuf || new Uint8Array(outWidth * outHeight * 4);
          blitTightCrop(tight, originX, originY, frameBuf, outWidth, outHeight);
          const cropRoi: PixelRoi = tight.w > 0 && tight.h > 0
            ? { x: tight.x - originX, y: tight.y - originY, w: tight.w, h: tight.h }
            : { x: 0, y: 0, w: 0, h: 0 };

          if (i === 0) {
            if (outWidth <= 1024 && outHeight <= 1024) {
              firstFrameRgba = frameBuf.slice();
              staticDisplayW = outWidth;
              staticDisplayH = outHeight;
              firstDisplayRgba = firstFrameRgba;
            } else {
              staticDisplayW = trimDispW;
              staticDisplayH = trimDispH;
              firstDisplayRgba = downsampleRgbaForPreview(frameBuf, outWidth, outHeight, trimDispW, trimDispH);
            }
          }

          if (trimPreviewStream) {
            const pFrame = downsampleRgbaForPreview(frameBuf, outWidth, outHeight, trimDispW, trimDispH, trimPreviewReusable);
            await trimPreviewStream.pushFrame(pFrame);
          }

          // Release retained tight crop buffer eagerly as we encode
          tight.crop = new Uint8Array(0);

          if (trimStream) {
            await trimStream.pushFrame(frameBuf, cropRoi);
          } else {
            fallbackFrames[i] = frameBuf;
          }

          const n = performance.now();
          if (n - lastUiUpdate >= 200) {
            onProgress?.(78 + Math.round((i / totalFrames) * 14), `Compressing trimmed frame ${i + 1}/${totalFrames}`);
            await yieldToMain();
            lastUiUpdate = performance.now();
          }
        }

        if (trimStream) {
          await emitProgress(92, `Finishing ${fmtTag} stream`);
          const encoded = await trimStream.finish(emitFinishProgress(`Finalizing ${fmtTag}`));
          fileByteLength = encoded.bytes.byteLength;
          animDataUrl = encoded.dataUrl;
          playback = encoded.playback;
        } else if (animFormat === 'webp') {
          await emitProgress(92, 'Encoding Animated WebP');
          const encoded = await encodeWebpFrames(fallbackFrames, outWidth, outHeight, delayMs, {
            lossless: webpLossless,
            quality: webpQuality,
          });
          fileByteLength = encoded.bytes.byteLength;
          animDataUrl = encoded.dataUrl;
          playback = encoded.playback;
        } else {
          await emitProgress(92, 'Encoding 32-bit Lossless Animated PNG (APNG)');
          const encoded = await encodeApngFrames(fallbackFrames, outWidth, outHeight, delayMs);
          fileByteLength = encoded.bytes.byteLength;
          animDataUrl = encoded.dataUrl;
          playback = encoded.playback;
        }

        if (trimPreviewStream) {
          await emitProgress(99, 'Finalizing lightweight viewport preview');
          const prevEncoded = await trimPreviewStream.finish();
          displayDataUrl = prevEncoded.dataUrl;
          playback = prevEncoded.playback;
        }
      } else if (animStream) {
        await emitProgress(92, `Finishing ${fmtTag} stream`);
        const encoded = await animStream.finish(emitFinishProgress(`Finalizing ${fmtTag}`));
        fileByteLength = encoded.bytes.byteLength;
        animDataUrl = encoded.dataUrl;
        playback = encoded.playback;
      } else if (animFormat === 'webp') {
        await emitProgress(92, 'Encoding Animated WebP');
        const encoded = await encodeWebpFrames(allFramesRgba, outWidth, outHeight, delayMs, {
          lossless: webpLossless,
          quality: webpQuality,
        });
        fileByteLength = encoded.bytes.byteLength;
        animDataUrl = encoded.dataUrl;
        playback = encoded.playback;
      } else {
        await emitProgress(92, 'Encoding 32-bit Lossless Animated PNG (APNG)');
        await yieldToMain();
        const encoded = await encodeApngFrames(allFramesRgba, outWidth, outHeight, delayMs);
        fileByteLength = encoded.bytes.byteLength;
        animDataUrl = encoded.dataUrl;
        playback = encoded.playback;
      }

      if (previewStream) {
        await emitProgress(99, 'Finalizing lightweight viewport preview');
        const prevEncoded = await previewStream.finish();
        displayDataUrl = prevEncoded.dataUrl;
        playback = prevEncoded.playback;
      }
      const encMs = performance.now() - tEncStart;

      const renderTimeMs = performance.now() - startTime;
      const qualityDesc = animFormat === 'webp'
        ? (webpLossless ? '32-bit lossless' : `HQ q${webpQuality}`)
        : 'lossless truecolor';
      await emitProgress(100, `${fmtTag} render complete`);
      await emitLog(
        'Done',
        `${fmtTag} export finished in ${(renderTimeMs / 1000).toFixed(2)}s (${totalFrames} frames, ${formatFileSize(fileByteLength)} ${qualityDesc} ready) [skin=${(skinMs / 1000).toFixed(2)}s, cam=${(camMs / 1000).toFixed(2)}s, rast=${(rastMs / 1000).toFixed(2)}s (gpu=${(gpuMs / 1000).toFixed(2)}s, q=${(pushMs / 1000).toFixed(2)}s, ui=${(uiMs / 1000).toFixed(2)}s), enc=${(encMs / 1000).toFixed(2)}s]`,
        undefined,
        'success'
      );

      return {
        rgba: firstFrameRgba || firstDisplayRgba || new Uint8Array(outWidth * outHeight * 4),
        width: outWidth,
        height: outHeight,
        renderTimeMs,
        isAnimated: true,
        animFormat,
        webpLossless,
        dataUrl: animDataUrl,
        playback,
        displayDataUrl,
        staticPreviewRgba: firstDisplayRgba || undefined,
        staticPreviewWidth: staticDisplayW || undefined,
        staticPreviewHeight: staticDisplayH || undefined,
        frameCount: totalFrames,
        fileSizeBytes: fileByteLength,
      };
    }

    // ----------------- SINGLE STILL FRAME MODE -----------------
    const targetFrameToRender = settings.gifStartFrame !== undefined
      ? settings.gifStartFrame
      : (settings.targetFrame ?? 0);

    await emitLog(
      'Discovery',
      `Starting still frame render (${backendLabel}): frame ${targetFrameToRender} at ${settings.width}x${settings.height} (${settings.supersample}x SS, filter=${settings.textureFilter}, alphaCutoff=${settings.alphaCutoff})`
    );

    // 4. Sample animation pose
    await emitProgress(10, 'Sampling animation pose');
    const animPose = samplePreparedPose(clipSampler, targetFrameToRender, settings.targetTime, log);
    await yieldToMain();

    // 5. Skin geometry (yaw fixed at 0.0)
    await emitProgress(20, 'Skinning 3D vertices');
    const allV = skinPreparedGeometry(sceneGeom, animPose, 0.0, settings.mirror);
    await yieldToMain();

    if (allV.length === 0) {
      await emitLog('Warning', 'No geometry surviving current bone/mesh filter selection.', undefined, 'warn');
      return {
        rgba: new Uint8Array(settings.width * settings.height * 4),
        width: settings.width,
        height: settings.height,
        renderTimeMs: performance.now() - startTime,
        isAnimated: false,
      };
    }

    const { renderV } = recenterGeometry(allV, sceneGeom.partMeta, settings.gifCenter);

    // 6. FAST 256px PREVIEW PASS (Requirement #4 & #5)
    if (onPreview) {
      try {
        await emitLog('Preview', 'Rendering fast 256px preview pass...');
        const previewSize = 256;
        const previewPad = Math.round(previewSize * padFrac);
        const { verts2d: pV2d, depths: pDepths } = project(
          renderV,
          previewSize,
          previewSize,
          previewPad,
          null,
          settings.viewAxes,
          Boolean(settings.invertDepth)
        );

        const previewRgba = await rasterizeFrameFast(
          pV2d,
          allUvs,
          flatBatches,
          pDepths,
          previewSize,
          previewSize,
          previewSize,
          previewSize,
          settings.alphaCutoff,
          'nearest'
        );

        const previewCanvas = document.createElement('canvas');
        previewCanvas.width = previewSize;
        previewCanvas.height = previewSize;
        const pCtx = previewCanvas.getContext('2d');
        if (pCtx) {
          const imgData = pCtx.createImageData(previewSize, previewSize);
          imgData.data.set(previewRgba);
          pCtx.putImageData(imgData, 0, 0);
          onPreview(previewCanvas);
          await emitLog('Preview', 'Fast 256px preview dispatched to preview window!', undefined, 'success');
        }
      } catch (pErr: any) {
        await emitLog('Preview', `Fast preview pass skipped: ${pErr.message}`, undefined, 'warn');
      }
    }

    // 7. PASS 1/2: Camera fitting / autofocus
    await emitProgress(40, 'Pass 1/2: Fitting camera viewport');
    await emitLog('Camera', 'Pass 1/2: Calculating rough frame for camera autoframing...');

    const roughSize = 512;
    const roughPad = Math.round(roughSize * padFrac);
    const { verts2d: roughV2d, depths: roughDepths, effectiveBox: roughBox } = project(
      renderV,
      roughSize,
      roughSize,
      roughPad,
      null,
      settings.viewAxes,
      Boolean(settings.invertDepth)
    );

    let refinedBox: ViewBox = roughBox;

    const roughRgba = await rasterizeFrameFast(
      roughV2d,
      allUvs,
      flatBatches,
      roughDepths,
      roughSize,
      roughSize,
      roughSize,
      roughSize,
      settings.alphaCutoff,
      'nearest'
    );

    const roughBbox = settings.focusMode === 'largest_component'
      ? largestComponentBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff)
      : alphaBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff);

    if (roughBbox) {
      refinedBox = refineViewBoxFromPixelBbox(roughBox, roughBbox, roughSize, roughSize, roughPad, log);
    }
    await yieldToMain();

    // 8. PASS 2/2: Final render & downsample
    await emitProgress(60, 'Pass 2/2: Rasterizing high-resolution image');

    const MAX_WORK_SIZE = 4096;
    const targetW = settings.width;
    const targetH = settings.height;
    let workW = targetW;
    let workH = targetH;
    if (targetW < MAX_WORK_SIZE && settings.supersample > 1) {
      workW = Math.min(MAX_WORK_SIZE, targetW * settings.supersample);
      workH = Math.min(MAX_WORK_SIZE, targetH * settings.supersample);
    }
    const padPx = Math.round(Math.min(workW, workH) * padFrac);

    await emitLog('Rasterizer', `Pass 2/2: Rasterizing at ${workW}x${workH} -> ${targetW}x${targetH} (${hasGpu ? 'WebGL2 GPU' : 'CPU'})...`);

    const { verts2d: finalV2d, depths: finalDepths } = project(
      renderV,
      workW,
      workH,
      padPx,
      refinedBox,
      settings.viewAxes,
      Boolean(settings.invertDepth)
    );

    const finalRgba = await rasterizeFrameFast(
      finalV2d,
      allUvs,
      flatBatches,
      finalDepths,
      workW,
      workH,
      settings.width,
      settings.height,
      settings.alphaCutoff,
      settings.textureFilter,
      onProgress
    );

    let outputRgba = finalRgba;
    let outputWidth = settings.width;
    let outputHeight = settings.height;

    if (trimTransparentOption) {
      const trimmed = trimTransparent(finalRgba, settings.width, settings.height);
      outputRgba = trimmed.trimmedRgba;
      outputWidth = trimmed.width;
      outputHeight = trimmed.height;
      await emitLog(
        'Rasterizer',
        `Trimmed transparent borders: ${settings.width}x${settings.height} -> ${outputWidth}x${outputHeight} (ImageMagick -trim)`,
        undefined,
        'info'
      );
    }

    const renderTimeMs = performance.now() - startTime;
    await emitProgress(100, 'Render complete');
    await emitLog(
      'Done',
      `Render finished in ${(renderTimeMs / 1000).toFixed(2)}s (${outputWidth}x${outputHeight} PNG ready)`,
      undefined,
      'success'
    );

    return {
      rgba: outputRgba,
      width: outputWidth,
      height: outputHeight,
      renderTimeMs,
      isAnimated: false,
    };
  }

  public async renderSequence(
    settings: RenderSettings,
    onProgress?: ProgressCallback,
    log?: LogCallback,
    onPreview?: PreviewCallback,
    trimTransparentOption: boolean = false,
    onFrame?: SequenceRenderExtras['onFrame'],
    cuts?: TextureIsland[]
  ): Promise<SequenceResult> {
    if (!this.preparedBundle) {
      throw new Error('No bundle loaded to render sequence');
    }
    return renderChoreographedSequence(
      this.preparedBundle,
      settings,
      onProgress,
      log,
      onPreview,
      trimTransparentOption,
      { onFrame, cuts }
    );
  }
}
