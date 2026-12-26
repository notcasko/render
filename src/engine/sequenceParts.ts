import type { SceneDrawBatch } from './npTypes';
import type { RenderEntry } from './types';
import type { DecodedTexture, PreparedBundleData } from './unityBundle';
import { createIslandThumbnail, extractTextureIslands, type TextureIsland } from './textureIslands';

interface Effect {
  texture: DecodedTexture;
  part: TextureIsland;
}

// A moving emitter keeps one identity across particles, UV animation and frames.
// Use its first draw's UV bounds for the thumbnail, never for masking the atlas.
function effectBox(batch: SceneDrawBatch, texture: DecodedTexture): TextureIsland['box'] {
  const { uvs, uvScale, uvOffset } = batch;
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i] * uvScale[0] + uvOffset[0];
    const v = uvs[i + 1] * uvScale[1] + uvOffset[1];
    left = Math.min(left, u);
    right = Math.max(right, u);
    bottom = Math.min(bottom, v);
    top = Math.max(top, v);
  }
  function bounds(min: number, max: number) {
    const tile = Math.floor(min);
    return max > min && max - tile <= 1.001 ? [min - tile, Math.min(1, max - tile)] : [0, 1];
  }
  const [uMin, uMax] = bounds(left, right);
  const [vMin, vMax] = bounds(bottom, top);
  return {
    uMin, vMin, uMax, vMax,
    x0: Math.floor(uMin * texture.width), x1: Math.ceil(uMax * texture.width),
    y0: Math.floor((1 - vMax) * texture.height), y1: Math.ceil((1 - vMin) * texture.height),
  };
}

// Record only sources submitted by the timeline. Defer atlas crops and mesh
// connectivity work until the user actually opens the parts dialog.
export class SequenceParts {
  private skins = new Map<string, { bundle: PreparedBundleData; entries: RenderEntry[] }>();
  private effects = new Map<string, Effect>();
  private islands?: TextureIsland[];

  recordSkin(path: string, bundle: PreparedBundleData, entries: RenderEntry[]) {
    if (!this.skins.has(path)) this.skins.set(path, { bundle, entries });
  }

  recordEffect(kind: 'particle' | 'mesh', path: string, nodeId: bigint, name: string, batch: SceneDrawBatch) {
    const texture = batch.texture;
    if (!texture) return null;
    const id = `${kind}:${path}:${nodeId}:${texture.name}`;
    if (!this.effects.has(id)) {
      const part: TextureIsland = {
        id, kind, entryIndex: -1, islandIndex: this.effects.size,
        triIndices: [], triCount: batch.indices.length / 3,
        internalName: name || path.split('/').pop() || kind,
        rawBoneName: path, textureName: texture.name, thumbnailUrl: '',
        box: effectBox(batch, texture),
      };
      this.effects.set(id, { texture, part });
    }
    return id;
  }

  getIslands(): TextureIsland[] {
    if (this.islands) return this.islands;
    const parts: TextureIsland[] = [];
    for (const [path, { bundle, entries }] of this.skins) {
      if (!bundle.defaultTexture) continue;
      for (const part of extractTextureIslands(entries, bundle.decodedTextures, bundle.defaultTexture, bundle.assetsByPid)) {
        parts.push({ ...part, id: `${path}:${part.id}`, sourcePath: path });
      }
    }
    const thumbnails = new Map<string, string>();
    for (const { texture, part } of this.effects.values()) {
      const { x0, x1, y0, y1, uMin, vMin, uMax, vMax } = part.box;
      const key = [texture.name, x0, y0, x1, y1].join(':');
      if (!thumbnails.has(key)) {
        thumbnails.set(key, createIslandThumbnail(texture, uMin, vMin, uMax, vMax));
      }
      parts.push({ ...part, thumbnailUrl: thumbnails.get(key)! });
    }
    this.islands = parts;
    return parts;
  }
}
