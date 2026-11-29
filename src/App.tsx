import React, { useState, useRef, useCallback, useEffect } from 'react';
import { Header } from './components/Header';
import { ControlsPanel } from './components/ControlsPanel';
import { CanvasViewport } from './components/CanvasViewport';
import { LogConsole } from './components/LogConsole';
import { ServantSidebar } from './components/ServantSidebar';
import { UndressModal } from './components/UndressModal';
import { RenderPipeline } from './engine/pipeline';
import { ClipInfo, LogEntry, RenderHistoryItem, RenderSettings, SelectionOptions, BoneBranchInfo, RootInfo, ClipSummary, AnimFormat } from './engine/types';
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
  const [webpLossless, setWebpLossless] = useState<boolean>(true);
  const [renderedAnimFormat, setRenderedAnimFormat] = useState<AnimFormat | null>(null);
  const [renderedFileSizeBytes, setRenderedFileSizeBytes] = useState<number | null>(null);
  const [isSequenceResult, setIsSequenceResult] = useState<boolean>(false);
  const [sequenceFrameCount, setSequenceFrameCount] = useState<number>(0);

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

  const processLoadedBundle = useCallback(
    (bundle: any) => {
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
        setSelection((s) => ({ ...s, includeBones: [], excludeBones: [], excludedIslands: [] }));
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
      setTextureIslands([]);
      setIsUndressModalOpen(false);

      const branches: BoneBranchInfo[] = bundle.boneBranches || [];
      setBoneBranches(branches);
      lastClipRef.current = '';
    },
    []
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
    setIsSequenceResult(false);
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
        setFinalImageDataUrl(url);
        setViewportDisplayUrl(displayUrl);
        setStaticFallbackUrl(staticStillUrl || null);
        setIsViewportAnimated(Boolean(result.isAnimated));
        setRenderedDims({ width: result.width, height: result.height });
        setRenderedAnimFormat(result.isAnimated ? (result.animFormat || animFormat) : null);
        setRenderedFileSizeBytes(resolvedFileSizeBytes);

        // Update texture islands for Undress modal
        try {
          const islands = pipelineRef.current.extractTextureIslandsForCurrent(activeSelection);
          setTextureIslands(islands);
        } catch (e: any) {
          console.warn('Could not extract texture islands:', e);
        }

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

  const handleRenderSequence = async () => {
    if (!hasBundle || isRendering) return;
    setIsRendering(true);
    setIsSequenceResult(true);
    setProgressPercent(0);
    setStageName('Initializing Choreographed NP Sequence...');

    try {
      const result = await pipelineRef.current.renderSequence(
        {
          ...settings,
          animFormat,
          webpLossless,
        },
        (pct, stage) => {
          setProgressPercent(pct);
          setStageName(stage);
        },
        addLog,
        (previewCanvas) => {
          const previewUrl = previewCanvas.toDataURL('image/png');
          setFastPreviewDataUrl(previewUrl);
        },
        trimTransparent
      );

      setRenderTimeMs(result.renderTimeMs);
      setFinalImageDataUrl(result.dataUrl);
      setViewportDisplayUrl(result.dataUrl);
      setStaticFallbackUrl(null);
      setIsViewportAnimated(true);
      setRenderedDims({ width: result.width, height: result.height });
      setRenderedAnimFormat(result.animFormat);
      setRenderedFileSizeBytes(result.fileSizeBytes);
      setSequenceFrameCount(result.frameCount || 96);

      const histId = `hist-seq-${Date.now()}`;
      const item: RenderHistoryItem = {
        id: histId,
        timestamp: new Date().toLocaleTimeString(),
        npId,
        clip: 'NP Sequence (All Acts)',
        width: result.width,
        height: result.height,
        dataUrl: result.dataUrl,
        thumbnailUrl: fastPreviewDataUrl || result.dataUrl,
        isFastPreview: false,
        renderTimeMs: result.renderTimeMs,
        isAnimated: true,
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
        fastPreviewDataUrl || result.dataUrl
      );
    } catch (err: any) {
      addLog('Error', `Sequence render failed: ${err.message}`, undefined, 'error');
    } finally {
      setIsRendering(false);
      setProgressPercent(0);
      setStageName('');
    }
  };

  const handleSelectHistoryItem = (item: RenderHistoryItem) => {
    setFinalImageDataUrl(item.dataUrl);
    setViewportDisplayUrl(item.displayDataUrl || item.dataUrl);
    setStaticFallbackUrl(item.thumbnailUrl || null);
    setIsViewportAnimated(Boolean(item.isAnimated));
    setRenderedAnimFormat(item.isAnimated ? (item.animFormat || 'webp') : null);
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
    let islands = textureIslands;
    if (!islands || islands.length === 0) {
      islands = pipelineRef.current.extractTextureIslandsForCurrent(selection);
      setTextureIslands(islands);
    }
    setIsUndressModalOpen(true);
  };

  const handleApplyUndressAndRender = (newExcludedIds: string[]) => {
    setIsUndressModalOpen(false);
    const nextSelection = { ...selection, excludedIslands: newExcludedIds };
    setSelection(nextSelection);
    handleRender(false, nextSelection);
  };

  const handleSavePng = () => {
    if (!finalImageDataUrl) return;
    const a = document.createElement('a');
    a.href = finalImageDataUrl;
    if (selectedImageName) {
      a.download = `fgo_${npId || 'bundle'}_tex_${selectedImageName}.png`;
    } else if (renderedAnimFormat === 'webp') {
      a.download = isSequenceResult
        ? `fgo_${npId || 'bundle'}_np_sequence.webp`
        : `fgo_${npId}_${selectedClip}_f${gifStartFrame}-${gifEndFrame}.webp`;
    } else if (renderedAnimFormat === 'apng') {
      a.download = isSequenceResult
        ? `fgo_${npId || 'bundle'}_np_sequence.png`
        : `fgo_${npId}_${selectedClip}_apng_f${gifStartFrame}-${gifEndFrame}.png`;
    } else {
      a.download = `fgo_${npId}_${selectedClip}_${settings.width}x${settings.height}.png`;
    }
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    const savedType = selectedImageName
      ? 'Texture PNG'
      : renderedAnimFormat === 'webp'
      ? 'Animated WebP'
      : renderedAnimFormat === 'apng'
      ? 'APNG'
      : 'PNG';
    addLog('Done', `Saved ${savedType}: ${a.download}`, undefined, 'success');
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

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-[#0c0a0d] text-gray-200">
      {/* Top Header */}
      <Header
        npId={npId}
        setNpId={setNpId}
        isLoading={isLoading}
        isRendering={isRendering}
        progressPercent={progressPercent}
        stageName={stageName}
        hasBundle={hasBundle}
        hasRenderedImage={!!finalImageDataUrl}
        bundleImages={bundleImages}
        selectedImageName={selectedImageName}
        onSelectBundleImage={handleSelectBundleImage}
        renderedAnimFormat={renderedAnimFormat}
        isGifRange={Boolean((currentClipInfo?.hasAnimation && gifEndFrame > gifStartFrame) || isSequenceResult)}
        frameCount={isSequenceResult ? (sequenceFrameCount || 96) : (gifEndFrame - gifStartFrame + 1)}
        animFormat={animFormat}
        fileSizeBytes={renderedFileSizeBytes}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((v) => !v)}
        onDownloadAndLoad={handleDownloadAndLoad}
        onLoadLocalFile={handleLoadLocalFile}
        onRender={handleRender}
        onRenderSequence={handleRenderSequence}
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
            finalImageDataUrl={finalImageDataUrl}
            displayImageUrl={viewportDisplayUrl}
            staticFallbackUrl={staticFallbackUrl}
            isAnimated={isViewportAnimated}
            isRendering={isRendering}
            renderTimeMs={renderTimeMs}
            width={renderedDims.width}
            height={renderedDims.height}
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
          hasRenderedImage={Boolean(finalImageDataUrl)}
          onOpenUndressModal={handleOpenUndressModal}
          gifStartFrame={gifStartFrame}
          setGifStartFrame={setGifStartFrame}
          gifEndFrame={gifEndFrame}
          setGifEndFrame={setGifEndFrame}
          fastPreviewDataUrl={fastPreviewDataUrl}
          onRenderFastPreview={() => handleRender(true)}
          onOpenPreviewInMain={(url) => {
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
          setWebpLossless={setWebpLossless}
          isRendering={isRendering}
          disabled={isLoading || isRendering}
        />
      </div>

      {/* Undress / Cut Texture Parts Modal Window */}
      <UndressModal
        isOpen={isUndressModalOpen}
        onClose={() => setIsUndressModalOpen(false)}
        islands={textureIslands}
        excludedIslandIds={selection.excludedIslands || []}
        onApplyAndRender={handleApplyUndressAndRender}
        isRendering={isRendering}
      />
    </div>
  );
};
