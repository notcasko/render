import React, { useRef } from 'react';
import { Download, Upload, Play, Image as ImageIcon, Save, RefreshCw, PanelLeft } from 'lucide-react';
import { DecodedTexture } from '../engine/unityBundle';
import { AnimFormat } from '../engine/types';
import { formatFileSize } from '../engine/animEncoder';

interface HeaderProps {
  npId: string;
  setNpId: (id: string) => void;
  isLoading: boolean;
  isRendering: boolean;
  progressPercent: number;
  stageName: string;
  hasBundle: boolean;
  hasRenderedImage: boolean;
  bundleImages?: DecodedTexture[];
  selectedImageName?: string | null;
  onSelectBundleImage?: (name: string) => void;
  renderedAnimFormat?: AnimFormat | null;
  isGifRange?: boolean;
  frameCount?: number;
  animFormat?: AnimFormat;
  fileSizeBytes?: number | null;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  onDownloadAndLoad: () => void;
  onLoadLocalFile: (file: File) => void;
  onRender: (isFastPreviewOnly?: boolean) => void;
  onRenderSequence?: () => void;
  onSavePng: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  npId,
  setNpId,
  isLoading,
  isRendering,
  progressPercent,
  hasBundle,
  hasRenderedImage,
  bundleImages,
  selectedImageName,
  onSelectBundleImage,
  renderedAnimFormat,
  isGifRange,
  frameCount,
  animFormat = 'webp',
  fileSizeBytes,
  isSidebarOpen,
  onToggleSidebar,
  onDownloadAndLoad,
  onLoadLocalFile,
  onRender,
  onSavePng,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <header className="h-12 bg-[#120e14] border-b border-[#251829] px-4 flex items-center justify-between select-none relative z-50">
      {/* Left: Sidebar toggle & simple app name */}
      <div className="flex items-center gap-3">
        <button
          onClick={onToggleSidebar}
          className={`p-1.5 rounded transition-colors ${
            isSidebarOpen
              ? 'bg-[#221427] text-rose-300 border border-[#382040]'
              : 'hover:bg-[#1c1220] text-gray-400 hover:text-gray-200 border border-transparent'
          }`}
          title={isSidebarOpen ? 'Hide servants sidebar' : 'Show servants sidebar'}
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <div className="flex items-center gap-2">
          <img
            src={`${(typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || './'}salute-64.png`}
            alt="Salute Icon"
            className="w-5 h-5 rounded object-cover shadow-sm"
          />
          <span className="text-xs font-semibold tracking-wider uppercase text-gray-300 font-mono">
            FGO NP Renderer
          </span>
        </div>
      </div>

      {/* Center: ID entry and loader */}
      <div className="flex items-center gap-2">
        <div className="flex items-center bg-[#0a070c] border border-[#2d1b32] rounded px-2.5 py-1 gap-2 focus-within:border-rose-500 transition-colors">
          <span className="text-[11px] text-gray-500 font-mono">NP ID:</span>
          <input
            type="text"
            value={npId}
            onChange={(e) => setNpId(e.target.value.trim())}
            placeholder="e.g. 406100"
            className="w-24 bg-transparent text-xs text-gray-100 outline-none font-mono"
            disabled={isLoading || isRendering}
          />
          <button
            onClick={onDownloadAndLoad}
            disabled={isLoading || isRendering || !npId}
            className="flex items-center gap-1.5 px-2.5 py-0.5 rounded bg-rose-700 hover:bg-rose-600 disabled:opacity-40 text-white text-xs font-medium transition-colors"
            title="Download directly from AtlasAcademy CDN"
          >
            {isLoading ? (
              <RefreshCw className="w-3 h-3 animate-spin" />
            ) : (
              <Download className="w-3 h-3" />
            )}
            <span>{isLoading ? 'Fetching...' : 'Download'}</span>
          </button>
        </div>

        {/* Local File Fallback */}
        <input
          type="file"
          ref={fileInputRef}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onLoadLocalFile(f);
          }}
          className="hidden"
        />
        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={isLoading || isRendering}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#1a111e] hover:bg-[#231728] border border-[#2d1b33] text-gray-300 text-xs font-medium transition-colors"
          title="Load local decrypted bundle file"
        >
          <Upload className="w-3.5 h-3.5 text-gray-400" />
          <span className="hidden sm:inline">Local File</span>
        </button>

        {/* Bundle Images Dropdown (hidden until a file is downloaded/loaded) */}
        {hasBundle && bundleImages && bundleImages.length > 0 && (
          <div className="relative flex items-center">
            <ImageIcon className="w-3.5 h-3.5 text-rose-400 absolute left-2.5 pointer-events-none" />
            <select
              value={selectedImageName || ''}
              onChange={(e) => {
                const val = e.target.value;
                if (!val) return;
                onSelectBundleImage?.(val);
              }}
              disabled={isLoading || isRendering}
              className="pl-8 pr-3 py-1 rounded bg-[#1a111e] hover:bg-[#231728] border border-[#2d1b33] focus:border-rose-500 text-gray-300 text-xs font-mono transition-colors cursor-pointer max-w-[180px] sm:max-w-[220px] truncate"
              title="View bundle textures directly on canvas"
            >
              {!selectedImageName && (
                <option value="" disabled className="bg-[#18121b] text-gray-500">
                  Images ({bundleImages.length})
                </option>
              )}
              {bundleImages.map((img) => {
                const isSelected = img.name === selectedImageName;
                return (
                  <option
                    key={img.name}
                    value={img.name}
                    className={`bg-[#18121b] font-mono ${
                      isSelected ? 'text-rose-300 font-semibold' : 'text-gray-200'
                    }`}
                  >
                    {isSelected ? `✓ ${img.name} (${img.width}x${img.height})` : `  ${img.name} (${img.width}x${img.height})`}
                  </option>
                );
              })}
            </select>
          </div>
        )}
      </div>

      {/* Right: Actions */}
      <div className="flex items-center gap-2">
        {/* Render Whole NP Sequence button
        <button
          onClick={onRenderSequence}
          disabled={!hasBundle || isLoading || isRendering}
          className="flex items-center gap-1.5 px-3 py-1 rounded bg-gradient-to-r from-amber-600 via-rose-600 to-purple-600 hover:from-amber-500 hover:via-rose-500 hover:to-purple-500 text-white text-xs font-semibold transition-all disabled:opacity-40 shadow-sm"
          title="Render the entire choreographed NP sequence (intro flash, fox spirit mount, camera zoom into face, tentacles assault VFX)"
        >
          <Film className="w-3.5 h-3.5" />
          <span>Render Full NP</span>
        </button> */}

        <button
          onClick={() => onRender(true)}
          disabled={!hasBundle || isLoading || isRendering}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#1a111e] hover:bg-[#231728] border border-[#2d1b33] text-rose-300 text-xs font-medium transition-colors disabled:opacity-40"
          title="Instant 256px fast-preview"
        >
          <ImageIcon className="w-3.5 h-3.5 text-rose-400" />
          <span>Fast Preview</span>
        </button>

        <button
          onClick={() => onRender(false)}
          disabled={!hasBundle || isLoading || isRendering}
          className="flex items-center gap-1.5 px-3 py-1 rounded bg-rose-700 hover:bg-rose-600 text-white text-xs font-medium transition-colors disabled:opacity-40 shadow-sm"
          title={
            isGifRange
              ? animFormat === 'webp'
                ? `Render ${frameCount} frames as Animated WebP (32-bit RGBA)`
                : `Render ${frameCount} frames as Animated PNG (32-bit lossless)`
              : 'Render still image'
          }
        >
          {isRendering ? (
            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Play className="w-3 h-3 fill-current" />
          )}
          <span>
            {isRendering
              ? 'Rendering...'
              : isGifRange
              ? `Render ${animFormat === 'webp' ? 'WEBP' : 'APNG'} (${frameCount}f)`
              : 'Render'}
          </span>
        </button>

        {(() => {
          const saveLabel = selectedImageName || !renderedAnimFormat
            ? 'Save PNG'
            : renderedAnimFormat === 'webp'
            ? 'Save WEBP'
            : 'Save APNG';
          const sizeSuffix = hasRenderedImage && fileSizeBytes != null && fileSizeBytes > 0
            ? ` (${formatFileSize(fileSizeBytes)})`
            : '';
          return (
            <button
              onClick={onSavePng}
              disabled={!hasRenderedImage}
              className="flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#1a111e] hover:bg-[#231728] border border-[#2d1b33] text-emerald-400 text-xs font-medium transition-colors disabled:opacity-30"
              title={
                selectedImageName || !renderedAnimFormat
                  ? `Export PNG to disk${sizeSuffix}`
                  : renderedAnimFormat === 'webp'
                  ? `Export Animated WebP to disk${sizeSuffix}`
                  : `Export Animated PNG to disk${sizeSuffix}`
              }
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saveLabel}{sizeSuffix}</span>
            </button>
          );
        })()}
      </div>

      {/* Progress Line */}
      {(isLoading || isRendering) && (
        <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-[#120e14] z-50">
          <div
            className="h-full bg-rose-500 transition-all duration-300"
            style={{ width: `${Math.max(5, progressPercent)}%` }}
          />
        </div>
      )}
    </header>
  );
};
