import {
  AnimPose,
  ClipInfo,
  LogCallback,
  PreviewCallback,
  ProgressCallback,
  RenderBatch,
  RenderEntry,
  RenderSettings,
  SelectionOptions,
  Vec3,
  ViewBox,
} from './types';
import { parseUnityBundle, PreparedBundleData, DecodedTexture, decodedTextureToDataUrl, crc32, fullPathOfTransform } from './unityBundle';
import { enrichPreparedBundleMetadata } from './bundleAnalysis';
import { buildAnimPose, getClipInfo } from './animation';
import { buildFrameBatches, recenterGeometry, applyAnchor } from './skinning';
import { project, refineViewBoxFromPixelBbox, alphaBbox, largestComponentBbox, viewBoxForVerts } from './projection';
import { drawBatchesSoftware, downsampleImage, trimTransparent, trimFramesUnion, yieldToMain } from './rasterizer';
import { extractTextureIslands, getExcludedTrianglesForEntry, TextureIsland } from './textureIslands';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';
import UPNG from 'upng-js';

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const len = bytes.byteLength;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as any);
  }
  return btoa(binary);
}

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

    const key = `${entries.map((e) => e.index).join(',')}_${fallbackTex.name}`;
    if (this.cachedIslandsKey === key && this.cachedIslands.length > 0) {
      return this.cachedIslands;
    }

    this.cachedIslands = extractTextureIslands(
      entries,
      this.preparedBundle.decodedTextures,
      fallbackTex,
      this.preparedBundle.assetsByPid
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
    isGif: boolean;
    isAnimated: boolean;
    animFormat?: 'apng' | 'gif';
    dataUrl?: string;
    frameCount?: number;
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
    const animFormat = settings.animFormat || 'apng';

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

    const buildPoseBatches = (pose: AnimPose, emitLogs: boolean = true) =>
      buildFrameBatches(
        chosenEntries,
        pose,
        targetTex!,
        this.preparedBundle!.decodedTextures,
        this.preparedBundle!.assetsByPid,
        0.0,
        settings.mirror,
        selection.includeBones,
        selection.excludeBones,
        excludedTrianglesByEntry,
        emitLogs ? log : undefined,
        skipTwinTextureInheritance
      );

    // Hardcoded padding fraction at 0.05 (Requirement #1)
    const padFrac = 0.05;

    // ----------------- MULTI-FRAME ANIMATION MODE (APNG / GIF) -----------------
    if (isAnimatedMode) {
      const startFrame = settings.gifStartFrame!;
      const endFrame = settings.gifEndFrame!;
      const totalFrames = endFrame - startFrame + 1;
      const formatLabel = animFormat === 'gif' ? 'GIF (8-bit palette)' : 'APNG (32-bit Lossless Truecolor)';
      await emitLog('Animation', `Starting animation render (${formatLabel}): ${totalFrames} frames (frame ${startFrame} to ${endFrame}) at ${settings.width}x${settings.height}...`);

      // Sample start frame to lock anchor across all animation frames
      const poseStart = buildAnimPose(clip, this.preparedBundle.pathMap, startFrame, null);
      const { allV: v0, allUvs: u0, batches: b0, partMeta: m0 } = buildPoseBatches(poseStart, true);
      const lockedAnchor: Vec3 = (settings.gifCenter && settings.gifCenter !== 'none')
        ? recenterGeometry(v0, m0, settings.gifCenter).anchor
        : [0, 0, 0];

      // A. Lock camera framing across entire animation
      await emitProgress(10, 'Locking camera framing across animation');
      let unionBox: ViewBox | null = null;
      for (let f = startFrame; f <= endFrame; f++) {
        if (f % 5 === 0) {
          await yieldToMain();
        }
        let allV: Float64Array;
        if (f === startFrame) {
          allV = v0;
        } else {
          const pose = buildAnimPose(clip, this.preparedBundle.pathMap, f, null);
          const batches = buildPoseBatches(pose, true);
          allV = batches.allV;
        }
        const cameraV = applyAnchor(allV, lockedAnchor);
        const box = viewBoxForVerts(cameraV, settings.viewAxes);
        if (box) {
          if (!unionBox) {
            unionBox = [...box];
          } else {
            unionBox[0] = Math.min(unionBox[0], box[0]);
            unionBox[1] = Math.max(unionBox[1], box[1]);
            unionBox[2] = Math.min(unionBox[2], box[2]);
            unionBox[3] = Math.max(unionBox[3], box[3]);
          }
        }
      }

      const lockedCameraBox: ViewBox = unionBox || [-1, 1, -1, 1];
      const roughSize = 512;
      const roughPad = Math.round(roughSize * padFrac);

      // Pass 2: Refine view box by sampling key frames to capture full animation bounds
      const sampleStep = Math.max(1, Math.floor(totalFrames / 12));
      const sampleFrames = new Set<number>();
      for (let f = startFrame; f <= endFrame; f += sampleStep) {
        sampleFrames.add(f);
      }
      sampleFrames.add(endFrame);

      let unionRoughBbox: [number, number, number, number] | null = null;
      for (const f of sampleFrames) {
        let frameV: Float64Array;
        let frameUvs: Float32Array;
        let frameBatches: RenderBatch[];

        if (f === startFrame) {
          frameV = v0;
          frameUvs = u0;
          frameBatches = b0;
        } else {
          const pose = buildAnimPose(clip, this.preparedBundle.pathMap, f, null);
          const res = buildPoseBatches(pose, true);
          frameV = res.allV;
          frameUvs = res.allUvs;
          frameBatches = res.batches;
        }

        const rv = applyAnchor(frameV, lockedAnchor);
        const { verts2d: rV2d, depths: rDepths } = project(
          rv,
          roughSize,
          roughSize,
          roughPad,
          lockedCameraBox,
          settings.viewAxes,
          Boolean(settings.invertDepth)
        );
        const roughRgba = await drawBatchesSoftware(
          rV2d,
          frameUvs,
          frameBatches,
          rDepths,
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
            unionRoughBbox[0] = Math.min(unionRoughBbox[0], frameBbox[0]);
            unionRoughBbox[1] = Math.min(unionRoughBbox[1], frameBbox[1]);
            unionRoughBbox[2] = Math.max(unionRoughBbox[2], frameBbox[2]);
            unionRoughBbox[3] = Math.max(unionRoughBbox[3], frameBbox[3]);
          }
        }
      }

      let refinedBox: ViewBox = lockedCameraBox;
      if (unionRoughBbox) {
        refinedBox = refineViewBoxFromPixelBbox(lockedCameraBox, unionRoughBbox, roughSize, roughSize, roughPad, log);
      }

      // Fast preview on start frame with refined camera
      if (onPreview) {
        try {
          const previewSize = 256;
          const previewPad = Math.round(previewSize * padFrac);
          const rv0 = applyAnchor(v0, lockedAnchor);
          const { verts2d: pV2d, depths: pDepths } = project(rv0, previewSize, previewSize, previewPad, refinedBox, settings.viewAxes, Boolean(settings.invertDepth));
          const previewRgba = await drawBatchesSoftware(pV2d, u0, b0, pDepths, previewSize, previewSize, settings.alphaCutoff, 'nearest');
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

      // B. Render all frames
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

      const allFramesRgba: Uint8Array[] = [];

      for (let f = startFrame; f <= endFrame; f++) {
        const frameIdx = f - startFrame;
        const pct = Math.round(20 + (frameIdx / totalFrames) * 70);
        await emitProgress(pct, `Rendering animation frame ${f} (${frameIdx + 1}/${totalFrames})`);

        let allV: Float64Array;
        let allUvs: Float32Array;
        let batches: RenderBatch[];

        if (f === startFrame) {
          allV = v0;
          allUvs = u0;
          batches = b0;
        } else {
          const pose = buildAnimPose(clip, this.preparedBundle.pathMap, f, null);
          const res = buildPoseBatches(pose, true);
          allV = res.allV;
          allUvs = res.allUvs;
          batches = res.batches;
        }
        const renderV = applyAnchor(allV, lockedAnchor);
        const { verts2d, depths } = project(renderV, workW, workH, padPx, refinedBox, settings.viewAxes, Boolean(settings.invertDepth));
        const highRes = await drawBatchesSoftware(verts2d, allUvs, batches, depths, workW, workH, settings.alphaCutoff, settings.textureFilter);
        const frameRgba = (workW !== settings.width || workH !== settings.height)
          ? await downsampleImage(highRes, workW, workH, settings.width, settings.height)
          : highRes;
        allFramesRgba.push(frameRgba);
        await yieldToMain();
      }

      // Optional union trim across all frames
      let finalFrames = allFramesRgba;
      let outWidth = settings.width;
      let outHeight = settings.height;

      if (trimTransparentOption) {
        const trimmed = trimFramesUnion(allFramesRgba, settings.width, settings.height);
        finalFrames = trimmed.trimmedFrames;
        outWidth = trimmed.width;
        outHeight = trimmed.height;
        await emitLog(
          'Rasterizer',
          `Trimmed transparent borders across all ${totalFrames} frames: ${settings.width}x${settings.height} -> ${outWidth}x${outHeight} (ImageMagick union trim)`,
          undefined,
          'info'
        );
      }

      // C. Encode animation (APNG or GIF)
      const fps = clipInfo.sampleRate || 30.0;
      const delayMs = Math.max(10, Math.round(1000 / fps));
      let animDataUrl = '';
      let fileByteLength = 0;

      if (animFormat === 'gif') {
        await emitProgress(92, 'Quantizing palette & encoding GIF');
        const gif = GIFEncoder();
        for (let i = 0; i < finalFrames.length; i++) {
          const frameRgba = finalFrames[i];
          const palette = quantize(frameRgba, 256, { format: 'rgba4444', oneBitAlpha: true });
          const index = applyPalette(frameRgba, palette, 'rgba4444');
          gif.writeFrame(index, outWidth, outHeight, {
            palette,
            delay: delayMs,
            transparent: true,
            transparentIndex: palette.length - 1,
          });
          if (i % 5 === 0) await yieldToMain();
        }
        gif.finish();
        const gifBytes = gif.bytes();
        fileByteLength = gifBytes.length;
        animDataUrl = `data:image/gif;base64,${uint8ArrayToBase64(gifBytes)}`;
      } else {
        await emitProgress(92, 'Encoding 32-bit Lossless Animated PNG (APNG)');
        await yieldToMain();

        const bufs: ArrayBuffer[] = finalFrames.map((f) => {
          const copy = new Uint8Array(f.byteLength);
          copy.set(f);
          return copy.buffer;
        });

        const delays = new Array(finalFrames.length).fill(delayMs);
        const apngBuffer = UPNG.encode(bufs, outWidth, outHeight, 0, delays);
        const apngBytes = new Uint8Array(apngBuffer);
        fileByteLength = apngBytes.length;
        animDataUrl = `data:image/png;base64,${uint8ArrayToBase64(apngBytes)}`;
      }

      const renderTimeMs = performance.now() - startTime;
      await emitProgress(100, `${animFormat.toUpperCase()} render complete`);
      await emitLog(
        'Done',
        `${animFormat.toUpperCase()} export finished in ${(renderTimeMs / 1000).toFixed(2)}s (${totalFrames} frames, ${(fileByteLength / 1024).toFixed(1)} KB ${animFormat === 'apng' ? 'lossless truecolor' : 'palette'} ready)`,
        undefined,
        'success'
      );

      return {
        rgba: finalFrames[0] || new Uint8Array(outWidth * outHeight * 4),
        width: outWidth,
        height: outHeight,
        renderTimeMs,
        isGif: animFormat === 'gif',
        isAnimated: true,
        animFormat,
        dataUrl: animDataUrl,
        frameCount: totalFrames,
      };
    }

    // ----------------- SINGLE STILL FRAME MODE -----------------
    const targetFrameToRender = settings.gifStartFrame !== undefined
      ? settings.gifStartFrame
      : (settings.targetFrame ?? 0);

    await emitLog('Discovery', `Starting still frame render: frame ${targetFrameToRender} at ${settings.width}x${settings.height} (${settings.supersample}x SS, filter=${settings.textureFilter}, alphaCutoff=${settings.alphaCutoff})`);

    // 4. Sample animation pose
    await emitProgress(10, 'Sampling animation pose');
    const animPose = buildAnimPose(clip, this.preparedBundle.pathMap, targetFrameToRender, settings.targetTime, log);
    await yieldToMain();

    // 5. Build geometry batches & skinning (yaw fixed at 0.0)
    await emitProgress(20, 'Skinning 3D vertices');
    const { allV, allUvs, batches, partMeta } = buildPoseBatches(animPose, true);
    await yieldToMain();

    if (allV.length === 0) {
      await emitLog('Warning', 'No geometry surviving current bone/mesh filter selection.', undefined, 'warn');
      return {
        rgba: new Uint8Array(settings.width * settings.height * 4),
        width: settings.width,
        height: settings.height,
        renderTimeMs: performance.now() - startTime,
        isGif: false,
        isAnimated: false,
      };
    }

    const { renderV } = recenterGeometry(allV, partMeta, settings.gifCenter);

    // 6. FAST 256px PREVIEW PASS (Requirement #4 & #5)
    // Runs immediately in 256px so user doesn't stare at empty screen!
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

        const previewRgba = await drawBatchesSoftware(
          pV2d,
          allUvs,
          batches,
          pDepths,
          previewSize,
          previewSize,
          settings.alphaCutoff,
          'nearest'
        );

        // Send preview to UI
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

    const roughRgba = await drawBatchesSoftware(
      roughV2d,
      allUvs,
      batches,
      roughDepths,
      roughSize,
      roughSize,
      settings.alphaCutoff,
      'nearest'
    );

    // Compute bounding box
    const roughBbox = settings.focusMode === 'largest_component'
      ? largestComponentBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff)
      : alphaBbox(roughRgba, roughSize, roughSize, settings.alphaCutoff);

    if (roughBbox) {
      refinedBox = refineViewBoxFromPixelBbox(roughBox, roughBbox, roughSize, roughSize, roughPad, log);
    }
    await yieldToMain();

    // 8. PASS 2/2: Final render with refined camera box
    await emitProgress(60, 'Pass 2/2: Rasterizing high-resolution image');

    // Clamp work buffer to 4096px max to avoid 20,480x20,480 memory blowup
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

    await emitLog('Rasterizer', `Pass 2/2: Rasterizing at ${workW}x${workH} with refined camera box (Exact Numba CPU loop)...`);

    const { verts2d: finalV2d, depths: finalDepths } = project(
      renderV,
      workW,
      workH,
      padPx,
      refinedBox,
      settings.viewAxes,
      Boolean(settings.invertDepth)
    );

    const highResRgba = await drawBatchesSoftware(
      finalV2d,
      allUvs,
      batches,
      finalDepths,
      workW,
      workH,
      settings.alphaCutoff,
      settings.textureFilter,
      onProgress
    );

    // 9. Downsample from supersample work buffer to final output resolution (if supersampled)
    let finalRgba: Uint8Array;
    if (workW !== settings.width || workH !== settings.height) {
      await emitProgress(90, 'Downsampling to final resolution');
      await emitLog('Rasterizer', `Downsampling ${workW}x${workH} -> ${settings.width}x${settings.height}...`);
      finalRgba = await downsampleImage(highResRgba, workW, workH, settings.width, settings.height, onProgress);
    } else {
      finalRgba = highResRgba;
    }

    let outputRgba = finalRgba;
    let outputWidth = settings.width;
    let outputHeight = settings.height;

    // Apply trim based on transparent pixels (Requirement #2: magick -trim +repage)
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
      isGif: false,
      isAnimated: false,
    };
  }
}
