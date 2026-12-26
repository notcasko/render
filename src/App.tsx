import { supportsSequence, getSequenceTiming, resolveSequenceDimensions } from './engine/sequence';
import { RenderPause } from './engine/playback';
import type { SequenceTiming } from './engine/sequenceTiming';
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { Header } from './components/Header';
import { ControlsPanel } from './components/ControlsPanel';
import { CanvasViewport } from './components/CanvasViewport';
import { LogConsole } from './components/LogConsole';
import { ServantSidebar } from './components/ServantSidebar';
import { UndressModal } from './components/UndressModal';
import { RenderPipeline } from './engine/pipeline';
import { ClipInfo, LogEntry, RenderHistoryItem, RenderSettings, SelectionOptions, BoneBranchInfo, RootInfo, ClipSummary, AnimFormat } from './engine/types';
import type { SequenceParts } from './engine/sequenceParts';
import { TextureIsland } from './engine/textureIslands';
import { DecodedTexture, decodedTextureToDataUrl } from './engine/unityBundle';

function rgbaToPngDataUrl(rgba: Uint8Array, width: number, height: number): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const imgData = ctx.createImageData(width, height);
  imgData.data.set(rgba);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

function estimateDataUrlBytes(url: string | null | undefined): number | null {
  if (!url) return null;
  const marker = ';base64,';
  const idx = url.indexOf(marker);
  if (idx < 0) return null;
  const b64 = url.slice(idx + marker.length);
  if (!b64.length) return null;
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export const App: React.FC = () => {
  const [npId, setNpId] = useState<string>('');
  const [selectedClip, setSelectedClip] = useState<string>('');
  const [availableClips, setAvailableClips] = useState<string[]>([]);
  const [availableRoots, setAvailableRoots] = useState<string[]>(['model']);
  const [rootInfos, setRootInfos] = useState<RootInfo[]>([]);
  const [clipSummaries, setClipSummaries] = useState<ClipSummary[]>([]);
  const [bundleType, setBundleType] = useState<'combat_file' | 'np_with_combat' | 'np_only' | undefined>(undefined);
  const [bundleTypeLabel, setBundleTypeLabel] = useState<string>('');
  const [bundleImages, setBundleImages] = useState<DecodedTexture[]>([]);
  const [selectedImageName, setSelectedImageName] = useState<string | null>(null);
  const [boneBranches, setBoneBranches] = useState<BoneBranchInfo[]>([]);
  const [textureIslands, setTextureIslands] = useState<TextureIsland[]>([]);
  const [isUndressModalOpen, setIsUndressModalOpen] = useState<boolean>(false);

  const [currentClipInfo, setCurrentClipInfo] = useState<ClipInfo | null>(null);
  const [gifStartFrame, setGifStartFrame] = useState<number>(0);
  const [gifEndFrame, setGifEndFrame] = useState<number>(0);
  const [animFormat, setAnimFormat] = useState<AnimFormat>('webp');
  const [webpMode, setWebpMode] = useState<boolean | undefined>(undefined);
  const [renderedAnimFormat, setRenderedAnimFormat] = useState<AnimFormat | null>(null);
  const [renderedFileSizeBytes, setRenderedFileSizeBytes] = useState<number | null>(null);
  const [isRenderingSequence, setIsRenderingSequence] = useState(false);
  const frameLabel = useRef<HTMLSpanElement>(null);
  const pause = useRef(new RenderPause());
  const sequenceCanvas = useRef<HTMLCanvasElement>(null);
  const [sequenceParts, setSequenceParts] = useState<SequenceParts | null>(null);
  const [timing, setTiming] = useState<SequenceTiming | null>(null);
  const [timingFailed, setTimingFailed] = useState(false);
  const [sequenceCuts, setSequenceCuts] = useState<string[]>([]);
  const [hasClipRender, setHasClipRender] = useState(false);
  const [resultSequenceId, setResultSequenceId] = useState<string>();
  const isSequenceResult = !!resultSequenceId;

  // Settings with hardcoded padFrac: 0.05 (Requirement #1) and yawDeg: 0 (Requirement #7)
  const [settings, setSettings] = useState<RenderSettings>({
    width: 1024,
    height: 1024,
    supersample: 5,
    textureFilter: 'bilinear',
    focusMode: 'alpha_bbox',
    padFrac: 0.05,
    alphaCutoff: 64,
    yawDeg: 0,
    mirror: true,
    viewAxes: 'zy',
    invertDepth: false,
    gifCenter: 'body',
    targetFrame: 0,
    targetTime: null,
    animFormat: 'webp',
    webpLossless: true,
    webpQuality: 95,
  });

  const [selection, setSelection] = useState<SelectionOptions>({
    roots: ['model'],
  });

  const [trimTransparent, setTrimTransparent] = useState<boolean>(false);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isRendering, setIsRendering] = useState<boolean>(false);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [stageName, setStageName] = useState<string>('');
  const [renderTimeMs, setRenderTimeMs] = useState<number | null>(null);

  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [renderHistory, setRenderHistory] = useState<RenderHistoryItem[]>([]);
  const [renderedDims, setRenderedDims] = useState<{ width: number; height: number }>({ width: 1024, height: 1024 });
  const [finalImageDataUrl, setFinalImageDataUrl] = useState<string | null>(null);
  const [viewportDisplayUrl, setViewportDisplayUrl] = useState<string | null>(null);
  const [staticFallbackUrl, setStaticFallbackUrl] = useState<string | null>(null);
  const [isViewportAnimated, setIsViewportAnimated] = useState<boolean>(false);
  const [fastPreviewDataUrl, setFastPreviewDataUrl] = useState<string | null>(null);
  const [hasBundle, setHasBundle] = useState<boolean>(false);
  const [isSidebarOpen, setIsSidebarOpen] = useState<boolean>(true);

  const pipelineRef = useRef<RenderPipeline>(new RenderPipeline());
  const sequenceAvailable = supportsSequence(pipelineRef.current.getLoadedBundle());
  const webpLossless = webpMode ?? !sequenceAvailable;
  const hasInitializedRef = useRef<boolean>(false);
  const lastClipRef = useRef<string>('');

  const addLog = useCallback(
    (
      category: LogEntry['category'],
      message: string,
      detail?: string,
      level: LogEntry['level'] = 'info',
      historyId?: string,
      thumbnailUrl?: string
    ) => {
      const now = new Date();
      const timeStr = `${now.toTimeString().split(' ')[0]}.${String(now.getMilliseconds()).padStart(3, '0')}`;
      setLogs((prev) => [
        ...prev,
        {
          id: `${Date.now()}-${Math.random()}`,
          timestamp: timeStr,
          category,
          message,
          detail,
          level,
          historyId,
          thumbnailUrl,
        },
      ]);
    },
    []
  );

  const loadTiming = useCallback(async () => {
    const bundle = pipelineRef.current.getLoadedBundle();
    if (!bundle?.sequenceId) return;
    setTimingFailed(false);
    try {
      const loaded = await getSequenceTiming(bundle, addLog);
      if (pipelineRef.current.getLoadedBundle() === bundle) setTiming(loaded);
    } catch {
      if (pipelineRef.current.getLoadedBundle() !== bundle) return;
      setTimingFailed(true);
      addLog('Animation', 'Unable to load the NP timeline or battle assets.', undefined, 'warn');
    }
  }, [addLog]);

  const processLoadedBundle = useCallback(
    (bundle: any) => {
      setTiming(null);
      setTimingFailed(false);
      setSettings(prev => ({ ...prev, npPlayback: { speed: prev.npPlayback?.speed } }));
      if (supportsSequence(bundle)) void loadTiming();
      setHasBundle(true);
      const rInfos: RootInfo[] = bundle.rootInfos || [];
      const cSummaries: ClipSummary[] = bundle.clipSummaries || [];
      const clips: string[] =
        cSummaries.length > 0
          ? cSummaries.map((c) => c.name)
          : Array.from(new Set(bundle.clips.map((c: any) => c.name as string)));

      if (cSummaries.length === 0) {
        clips.sort((a, b) => {
          const aIsTreasure = a.toLowerCase().includes('treasurearms');
          const bIsTreasure = b.toLowerCase().includes('treasurearms');
          if (aIsTreasure && !bIsTreasure) return -1;
          if (!aIsTreasure && bIsTreasure) return 1;
          return a.localeCompare(b, undefined, { numeric: true });
        });
      }

      setAvailableClips(clips);

      const roots = Array.from(bundle.rootCounts.keys()) as string[];
      setAvailableRoots(roots);
      setRootInfos(rInfos);
      setClipSummaries(cSummaries);
      setBundleType(bundle.bundleType);
      setBundleTypeLabel(bundle.bundleTypeLabel || '');

      // Pick the best initial root: prefer `model` unless it is weapon-only while a character/cutin body exists
      const modelInfo = rInfos.find((ri) => ri.name === 'model');
      let initialRoot = roots.includes('model') ? 'model' : roots[0] || 'model';
      if (modelInfo && modelInfo.meshNames.every((m) => m.toLowerCase().includes('weapon'))) {
        const better =
          rInfos.find((ri) => ri.isCutin) ||
          rInfos.find((ri) => !ri.meshNames.every((m) => m.toLowerCase().includes('weapon')));
        if (better) initialRoot = better.name;
      }

      const initialRootInfo = rInfos.find((ri) => ri.name === initialRoot);
      const initialAxes = initialRootInfo?.recommendedAxes || 'zy';

      if (roots.length > 0) {
        setSelection((s) => ({ ...s, roots: [initialRoot], includeBones: [], excludeBones: [], excludedIslands: [] }));
      } else {
        setSelection((s) => ({ ...s, roots: [], includeBones: [], excludeBones: [], excludedIslands: [] }));
      }
      setSettings((s) => ({ ...s, viewAxes: initialAxes }));

      // Pick the best initial clip: prefer dynamic treasureArms clip matching initialRoot
      let initialClip = clips[0] || '';
      if (cSummaries.length > 0) {
        const matchingDynamicTa = cSummaries.find(
          (c) =>
            c.name.toLowerCase().includes('treasurearms') &&
            c.motionStatus === 'dynamic' &&
            c.targetRoots.includes(initialRoot)
        );
        const matchingAny = cSummaries.find(
          (c) => c.motionStatus === 'dynamic' && c.targetRoots.includes(initialRoot)
        );
        const anyDynamicTa = cSummaries.find(
          (c) => c.name.toLowerCase().includes('treasurearms') && c.motionStatus === 'dynamic'
        );
        initialClip = (matchingDynamicTa || matchingAny || anyDynamicTa || cSummaries[0]).name;
      }
      if (initialClip) {
        setSelectedClip(initialClip);
        if (initialClip.toLowerCase().endsWith('_xy')) {
          setSettings((s) => ({ ...s, viewAxes: 'xy' }));
        }
      }

      const textures: DecodedTexture[] = bundle.decodedTexturesList || (bundle.decodedTextures ? Array.from(bundle.decodedTextures.values()) : []);
      setBundleImages(textures);
      setSelectedImageName(null);
      setSequenceParts(null);
      setSequenceCuts([]);
      setHasClipRender(false);
      setTextureIslands([]);
      setIsUndressModalOpen(false);

      const branches: BoneBranchInfo[] = bundle.boneBranches || [];
      setBoneBranches(branches);
      lastClipRef.current = '';
    },
    [loadTiming]
  );

  const handleSelectBundleImage = (imageName: string) => {
    const tex = bundleImages.find((t) => t.name === imageName) || pipelineRef.current.getTextureByName(imageName);
    if (!tex) return;
    const url = decodedTextureToDataUrl(tex);
    if (!url) return;

    setFinalImageDataUrl(url);
    setViewportDisplayUrl(url);
    setStaticFallbackUrl(url);
    setIsViewportAnimated(false);
    setRenderedDims({ width: tex.width, height: tex.height });
    setRenderedAnimFormat(null);
    setRenderedFileSizeBytes(estimateDataUrlBytes(url));
    setResultSequenceId(undefined);
    setSelectedImageName(tex.name);

    addLog(
      'Texture',
      `Displayed texture "${tex.name}" (${tex.width}x${tex.height}) on canvas`,
      undefined,
      'info'
    );
  };

  // Whenever selectedClip changes, bundle loads, or selection/root changes, update clipInfo
  useEffect(() => {
    if (!hasBundle || !selectedClip) return;
    const bundle = pipelineRef.current.getLoadedBundle();
    const chosenEntries = bundle ? pipelineRef.current.chooseEntries(bundle.entries, selection) : undefined;
    const info = pipelineRef.current.getClipInfo(selectedClip, chosenEntries);
    setCurrentClipInfo(info);

    const clipChanged = lastClipRef.current !== selectedClip;
    if (clipChanged) {
      lastClipRef.current = selectedClip;
      // Default to "First" frame (frame 0 only) whenever a clip is selected or loaded
      setGifStartFrame(0);
      setGifEndFrame(0);
    } else if (info && info.totalFrames > 0) {
      // Keep user's chosen frame range when settings/selection change, only clamp if necessary
      setGifStartFrame((prev) => Math.min(prev, info.totalFrames));
      setGifEndFrame((prev) => Math.min(prev, info.totalFrames));
    } else {
      setGifStartFrame(0);
      setGifEndFrame(0);
    }
  }, [hasBundle, selectedClip, selection]);

  const loadNpAssetById = async (targetId: string) => {
    if (!targetId) return;
    setNpId(targetId);
    setIsLoading(true);
    setProgressPercent(10);
    setStageName('Downloading from CDN');
    addLog('Network', `Requesting NP asset: ${targetId}...`);

    try {
      const bytes = await pipelineRef.current.fetchBundle(
        targetId,
        addLog,
        (received, total) => {
          if (total > 0) {
            setProgressPercent(Math.min(90, Math.round((received / total) * 90)));
          }
        }
      );

      setProgressPercent(95);
      setStageName('Parsing UnityFS Bundle');
      const bundle = await pipelineRef.current.loadBundle(bytes, addLog);
      processLoadedBundle(bundle);
      addLog('Done', `Asset ${targetId} ready for rendering!`, undefined, 'success');
    } catch (err: any) {
      addLog('Error', `Download or parse failed: ${err.message}`, undefined, 'error');
    } finally {
      setIsLoading(false);
      setProgressPercent(0);
      setStageName('');
    }
  };

  const handleDownloadAndLoad = async () => {
    await loadNpAssetById(npId);
  };

  const handleLoadLocalFile = async (file: File) => {
    setIsLoading(true);
    addLog('Bundle', `Reading local file "${file.name}" (${(file.size / (1024 * 1024)).toFixed(2)} MB)...`);
    try {
      const buf = await file.arrayBuffer();
      const bundle = await pipelineRef.current.loadBundle(buf, addLog);
      processLoadedBundle(bundle);
      addLog('Done', `Local bundle "${file.name}" parsed successfully!`, undefined, 'success');
    } catch (err: any) {
      addLog('Error', `Failed to parse local file: ${err.message}`, undefined, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRender = async (isFastPreviewOnly: boolean = false, overrideSelection?: SelectionOptions) => {
    if (!hasBundle) {
      addLog('Error', 'Cannot render: no asset bundle loaded', undefined, 'error');
      return;
    }

    if (!isFastPreviewOnly) {
      setSelectedImageName(null);
    }

    const activeSelection = overrideSelection || selection;
    setIsRendering(true);
    setProgressPercent(5);
    setStageName(isFastPreviewOnly ? 'Rendering 256px Fast Preview' : 'Rendering Image');

    try {
      const effectiveSettings: RenderSettings = isFastPreviewOnly
        ? {
            ...settings,
            width: 256,
            height: 256,
            supersample: 1,
            textureFilter: 'nearest',
            padFrac: 0.05,
            yawDeg: 0,
            gifStartFrame: gifStartFrame,
            gifEndFrame: gifStartFrame, // Single frame for fast preview
            animFormat,
            webpLossless,
          }
        : {
            ...settings,
            padFrac: 0.05,
            yawDeg: 0,
            gifStartFrame: currentClipInfo?.hasAnimation ? gifStartFrame : undefined,
            gifEndFrame: currentClipInfo?.hasAnimation ? gifEndFrame : undefined,
            animFormat,
            webpLossless,
          };

      let localFastPreview = '';
      const result = await pipelineRef.current.render(
        effectiveSettings,
        activeSelection,
        selectedClip,
        {
          onLog: addLog,
          onProgress: (pct, stage) => {
            setProgressPercent(pct);
            setStageName(stage);
          },
          onPreview: (previewCanvas) => {
            const previewUrl = previewCanvas.toDataURL('image/png');
            localFastPreview = previewUrl;
            setFastPreviewDataUrl(previewUrl);
          },
        },
        trimTransparent
      );

      setRenderTimeMs(result.renderTimeMs);

      let url = '';
      if (result.isAnimated && result.dataUrl) {
        url = result.dataUrl;
      } else {
        url = rgbaToPngDataUrl(result.rgba, result.width, result.height);
      }

      const displayUrl = result.displayDataUrl || url;
      const staticStillUrl = result.staticPreviewRgba && result.staticPreviewWidth && result.staticPreviewHeight
        ? rgbaToPngDataUrl(result.staticPreviewRgba, result.staticPreviewWidth, result.staticPreviewHeight)
        : (localFastPreview || (!result.isAnimated ? url : ''));
      const thumbUrl = staticStillUrl || displayUrl || url;
      const resolvedFileSizeBytes = result.isAnimated
        ? (result.fileSizeBytes ?? null)
        : estimateDataUrlBytes(url);

      if (isFastPreviewOnly) {
        setFastPreviewDataUrl(url);
        addLog('Preview', `256px Fast Preview updated in preview card: ${npId} (${selectedClip})`);
      } else {
        setResultSequenceId(undefined);
        setFinalImageDataUrl(url);
        setViewportDisplayUrl(displayUrl);
        setStaticFallbackUrl(staticStillUrl || null);
        setIsViewportAnimated(Boolean(result.isAnimated));
        setRenderedDims({ width: result.width, height: result.height });
        setRenderedAnimFormat(result.isAnimated ? (result.animFormat || animFormat) : null);
        setRenderedFileSizeBytes(resolvedFileSizeBytes);

        setHasClipRender(true);
        const histId = `hist-${Date.now()}`;
        const item: RenderHistoryItem = {
          id: histId,
          timestamp: new Date().toLocaleTimeString(),
          npId,
          clip: selectedClip,
          width: result.width,
          height: result.height,
          dataUrl: url,
          displayDataUrl: displayUrl,
          playback: result.playback,
          thumbnailUrl: thumbUrl,
          isFastPreview: false,
          renderTimeMs: result.renderTimeMs,
          isAnimated: result.isAnimated,
          animFormat: result.animFormat,
          webpLossless: result.webpLossless,
          frameCount: result.frameCount,
          fileSizeBytes: resolvedFileSizeBytes ?? undefined,
        };
        setRenderHistory((prev) => [item, ...prev]);
        const typeLabel = result.isAnimated
          ? (result.animFormat === 'webp'
              ? `WebP (${result.frameCount}f, ${result.webpLossless ? '32-bit lossless' : 'HQ q95'})`
              : `APNG (${result.frameCount}f, 32-bit lossless)`)
          : 'Still PNG';
        addLog(
          'Preview',
          `Rendered ${typeLabel} ${result.width}x${result.height} for ${npId} (${selectedClip}) in ${(result.renderTimeMs / 1000).toFixed(2)}s`,
          undefined,
          'success',
          histId,
          thumbUrl
        );
      }
    } catch (err: any) {
      addLog('Error', `Render failed: ${err.message}`, undefined, 'error');
    } finally {
      setIsRendering(false);
      setProgressPercent(0);
      setStageName('');
    }
  };

  const handleRenderSequence = async (cutIds = sequenceCuts, shot?: { start: number; end: number }) => {
    if (!sequenceAvailable || isRendering || isLoading) return;
    const npId = pipelineRef.current.getLoadedBundle()?.sequenceId;
    if (!npId) return;
    const npPlayback = { ...settings.npPlayback, ...shot };
    const dims = resolveSequenceDimensions(settings);
    setIsRendering(true);
    pause.current.set(false);
    setIsRenderingSequence(true);
    setProgressPercent(0);
    setStageName('Loading NP sequence');
    let thumbnail: string | undefined;
    try {
      const hidden = new Set(cutIds);
      const cuts = hidden.size ? sequenceParts?.getIslands().filter(part => hidden.has(part.id)) : undefined;
      const result = await pipelineRef.current.renderSequence(
        { ...settings, npPlayback, animFormat, webpLossless, webpQuality: 80 },
        (pct, stage) => {
          setProgressPercent(pct);
          setStageName(stage);
        },
        addLog,
        (canvas) => { thumbnail = canvas.toDataURL('image/png'); },
        trimTransparent,
        async (pixels, frame) => {
          if (pause.current.waiting) await pause.current.waiting;
          const ctx = sequenceCanvas.current?.getContext('2d');
          if (ctx) {
            ctx.putImageData(new ImageData(pixels, dims.width, dims.height), 0, 0);
            if (frameLabel.current) frameLabel.current.textContent = String(frame);
          }
        },
        cuts
      );
      if (pause.current.waiting) await pause.current.waiting;

      setRenderTimeMs(result.renderTimeMs);
      setFinalImageDataUrl(result.dataUrl);
      setViewportDisplayUrl(result.dataUrl);
      setStaticFallbackUrl(thumbnail ?? null);
      setIsViewportAnimated(result.isAnimated);
      setRenderedDims({ width: result.width, height: result.height });
      setRenderedAnimFormat(result.animFormat);
      setRenderedFileSizeBytes(result.fileSizeBytes);
      setSelectedImageName(null);
      setResultSequenceId(npId);
      setTiming(result.timing);
      if (shot) setSettings(prev => ({ ...prev, npPlayback }));
      const { start, end, speed, fps } = result.plan;
      setSequenceParts(result.parts);
      setSequenceCuts(cutIds);

      const histId = `hist-seq-${Date.now()}`;
      const item: RenderHistoryItem = {
        id: histId,
        timestamp: new Date().toLocaleTimeString(),
        npId,
        clip: `${shot ? selectedClip + ' + FX · ' : ''}NP ${start}–${end} · ${speed}× · ${fps} fps`,
        npPlayback,
        npWidescreen: settings.npWidescreen,
        sequenceCuts: cutIds,
        playback: result.playback,
        npFrames: Array.from({ length: result.frameCount }, (_, i) => result.plan.frameAt(i)),
        width: result.width,
        height: result.height,
        dataUrl: result.dataUrl,
        thumbnailUrl: thumbnail || result.dataUrl,
        isFastPreview: false,
        renderTimeMs: result.renderTimeMs,
        isAnimated: result.isAnimated,
        animFormat: result.animFormat,
        webpLossless,
        frameCount: result.frameCount,
        fileSizeBytes: result.fileSizeBytes,
      };
      setRenderHistory((prev) => [item, ...prev]);

      addLog(
        'Preview',
        `Choreographed NP Sequence rendered: ${result.frameCount} frames (${result.animFormat.toUpperCase()}) in ${(result.renderTimeMs / 1000).toFixed(2)}s`,
        undefined,
        'success',
        histId,
        thumbnail || result.dataUrl
      );
    } catch (err: any) {
      addLog('Error', `Sequence render failed: ${err.message}`, undefined, 'error');
    } finally {
      setIsRenderingSequence(false);
      setIsRendering(false);
      setProgressPercent(0);
      setStageName('');
    }
  };

  const handleSelectHistoryItem = (item: RenderHistoryItem) => {
    setSelectedImageName(null);
    const isSequence = item.id.startsWith('hist-seq-');
    setResultSequenceId(isSequence ? item.npId : undefined);
    if (isSequence && item.npId === pipelineRef.current.getLoadedBundle()?.sequenceId) {
      setSequenceCuts(item.sequenceCuts ?? []);
      setSettings(prev => ({
        ...prev, width: item.width, height: item.width,
        npWidescreen: item.npWidescreen, npPlayback: item.npPlayback,
      }));
    }
    setFinalImageDataUrl(item.dataUrl);
    setViewportDisplayUrl(item.displayDataUrl || item.dataUrl);
    setStaticFallbackUrl(item.thumbnailUrl || null);
    setIsViewportAnimated(Boolean(item.isAnimated));
    setRenderedAnimFormat(isSequence || item.isAnimated ? (item.animFormat || 'webp') : null);
    setRenderedFileSizeBytes(item.fileSizeBytes ?? estimateDataUrlBytes(item.dataUrl));
    setRenderedDims({ width: item.width, height: item.height });
    setRenderTimeMs(item.renderTimeMs);
    addLog(
      'Preview',
      `Restored previously rendered ${item.width}x${item.height} image for ${item.npId} (${item.clip})`,
      undefined,
      'info'
    );
  };

  const handleOpenUndressModal = () => {
    try {
      const islands = isSequenceResult
        ? sequenceParts?.getIslands()
        : pipelineRef.current.extractTextureIslandsForCurrent(selection);
      if (!islands) return;
      setTextureIslands(islands);
      setIsUndressModalOpen(true);
    } catch (error) {
      addLog('Error', `Could not load texture layers: ${error}`, undefined, 'error');
    }
  };

  const handleApplyUndressAndRender = (newExcludedIds: string[]) => {
    setIsUndressModalOpen(false);
    if (isSequenceResult) {
      void handleRenderSequence(newExcludedIds);
      return;
    }
    const nextSelection = { ...selection, excludedIslands: newExcludedIds };
    setSelection(nextSelection);
    handleRender(false, nextSelection);
  };

  const downloadUrl = (url: string, filename: string) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleSavePng = () => {
    if (!finalImageDataUrl) return;
    let filename: string;
    if (selectedImageName) {
      filename = `fgo_${npId || 'bundle'}_tex_${selectedImageName}.png`;
    } else if (renderedAnimFormat === 'webp') {
      filename = isSequenceResult
        ? `fgo_${resultSequenceId}_np_sequence.webp`
        : `fgo_${npId}_${selectedClip}_f${gifStartFrame}-${gifEndFrame}.webp`;
    } else if (renderedAnimFormat === 'apng') {
      filename = isSequenceResult
        ? `fgo_${resultSequenceId}_np_sequence.png`
        : `fgo_${npId}_${selectedClip}_apng_f${gifStartFrame}-${gifEndFrame}.png`;
    } else {
      filename = `fgo_${npId}_${selectedClip}_${settings.width}x${settings.height}.png`;
    }
    downloadUrl(finalImageDataUrl, filename);
    const savedType = selectedImageName
      ? 'Texture PNG'
      : renderedAnimFormat === 'webp'
      ? 'Animated WebP'
      : renderedAnimFormat === 'apng'
      ? 'APNG'
      : 'PNG';
    addLog('Done', `Saved ${savedType}: ${filename}`, undefined, 'success');
  };

  // Initialization log (runs once on mount, guarded against React StrictMode double-fire)
  useEffect(() => {
    if (hasInitializedRef.current) return;
    hasInitializedRef.current = true;
    addLog(
      'Discovery',
      'FGO NP Renderer initialized. Select a servant from the sidebar or enter an NP ID to begin.'
    );
  }, [addLog]);

  const viewportDims = isRenderingSequence ? resolveSequenceDimensions(settings) : renderedDims;

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[#0c0a0d] text-gray-200">
      {/* Top Header */}
      <Header
        npId={npId}
        setNpId={setNpId}
        isLoading={isLoading}
        isRendering={isRendering}
        progressPercent={progressPercent}
        isRenderingSequence={isRenderingSequence}
        stageName={stageName}
        hasBundle={hasBundle}
        hasRenderedImage={!isRenderingSequence && !!finalImageDataUrl}
        bundleImages={bundleImages}
        selectedImageName={isRenderingSequence ? null : selectedImageName}
        onSelectBundleImage={handleSelectBundleImage}
        renderedAnimFormat={isRenderingSequence ? animFormat : renderedAnimFormat}
        isGifRange={Boolean(currentClipInfo?.hasAnimation && gifEndFrame > gifStartFrame)}
        frameCount={gifEndFrame - gifStartFrame + 1}
        animFormat={animFormat}
        fileSizeBytes={isRenderingSequence ? null : renderedFileSizeBytes}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((v) => !v)}
        onDownloadAndLoad={handleDownloadAndLoad}
        onRender={handleRender}
        onRenderSequence={sequenceAvailable ? () => handleRenderSequence() : undefined}
        onSavePng={handleSavePng}
      />

      {/* Main Workspace Body: Servants on Left, Viewport & Logs in Middle, Parameters on Right */}
      <div className="flex flex-1 overflow-hidden relative">
        {/* Left Servants & Entities Sidebar */}
        <ServantSidebar
          currentNpId={npId}
          onSelectNpId={(id) => setNpId(id)}
          isLoading={isLoading}
          isRendering={isRendering}
          isOpen={isSidebarOpen}
        />

        {/* Center Content: Canvas Viewport + Bottom Log Console */}
        <div className="flex flex-col flex-1 overflow-hidden">
          <CanvasViewport
            sequenceCanvas={isRenderingSequence ? sequenceCanvas : null}
            frameLabel={frameLabel}
            renderPause={pause.current}
            result={renderHistory.find(item => item.dataUrl === finalImageDataUrl)}
            finalImageDataUrl={finalImageDataUrl}
            displayImageUrl={viewportDisplayUrl}
            staticFallbackUrl={staticFallbackUrl}
            isAnimated={isViewportAnimated}
            isRendering={isRendering}
            renderTimeMs={renderTimeMs}
            width={viewportDims.width}
            height={viewportDims.height}
            npId={npId}
            onDownload={handleDownloadAndLoad}
          />

          <LogConsole
            logs={logs}
            renderHistory={renderHistory}
            onSelectHistoryItem={handleSelectHistoryItem}
            onClear={() => setLogs([])}
            isRendering={isRendering}
          />
        </div>

        {/* Right Parameter Controls Sidebar (Requirement #2) */}
        <ControlsPanel
          onLoadLocalFile={handleLoadLocalFile}
          sequenceAvailable={sequenceAvailable}
          onRenderShot={shot => handleRenderSequence(sequenceCuts, shot)}
          timing={timing}
          timingFailed={timingFailed}
          retryTiming={loadTiming}
          isRenderingSequence={isRenderingSequence}
          settings={settings}
          setSettings={setSettings}
          selection={selection}
          setSelection={setSelection}
          availableClips={availableClips}
          selectedClip={selectedClip}
          setSelectedClip={setSelectedClip}
          availableRoots={availableRoots}
          rootInfos={rootInfos}
          clipSummaries={clipSummaries}
          bundleType={bundleType}
          bundleTypeLabel={bundleTypeLabel}
          clipInfo={currentClipInfo}
          boneBranches={boneBranches}
          hasBundle={hasBundle}
          hasRenderedImage={isSequenceResult ? !!sequenceParts && resultSequenceId === pipelineRef.current.getLoadedBundle()?.sequenceId : hasClipRender && !selectedImageName}
          sequenceCutCount={isSequenceResult ? sequenceCuts.length : undefined}
          onOpenUndressModal={handleOpenUndressModal}
          gifStartFrame={gifStartFrame}
          setGifStartFrame={setGifStartFrame}
          gifEndFrame={gifEndFrame}
          setGifEndFrame={setGifEndFrame}
          fastPreviewDataUrl={fastPreviewDataUrl}
          onRenderFastPreview={() => handleRender(true)}
          onOpenPreviewInMain={(url) => {
            setResultSequenceId(undefined);
            setFinalImageDataUrl(url);
            setViewportDisplayUrl(url);
            setStaticFallbackUrl(url);
            setIsViewportAnimated(false);
            setRenderedAnimFormat(null);
            setRenderedFileSizeBytes(estimateDataUrlBytes(url));
          }}
          trimTransparent={trimTransparent}
          setTrimTransparent={setTrimTransparent}
          animFormat={animFormat}
          setAnimFormat={setAnimFormat}
          webpLossless={webpLossless}
          setWebpLossless={setWebpMode}
          isRendering={isRendering}
          disabled={isLoading || isRendering}
        />
      </div>

      {/* Undress / Cut Layers Modal Window */}
      <UndressModal
        isOpen={isUndressModalOpen}
        onClose={() => setIsUndressModalOpen(false)}
        islands={textureIslands}
        isSequence={isSequenceResult}
        excludedIslandIds={isSequenceResult ? sequenceCuts : selection.excludedIslands}
        onApplyAndRender={handleApplyUndressAndRender}
        isRendering={isRendering}
      />
    </div>
  );
};
