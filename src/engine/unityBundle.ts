import { load } from 'unity-asset-reader';
import { decodeImage, initTexture } from 'unity-asset-reader-texture';
import { RenderEntry, LogCallback, BoneBranchInfo, RootInfo, ClipSummary } from './types';

let isTextureInit = false;
async function ensureTextureInit() {
  if (isTextureInit) return;
  const baseUrl = (typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL) || './';
  const cleanBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const localWasmPath = typeof document === 'undefined'
    ? `${cleanBase}wasm`
    : new URL(`${cleanBase}wasm`, document.baseURI).href;

  try {
    await initTexture({ wasmPath: localWasmPath });
    isTextureInit = true;
  } catch (e: any) {
    console.warn('initTexture local path failed, falling back to CDN:', e);
    try {
      await initTexture({ wasmPath: 'https://cdn.jsdelivr.net/npm/texture2ddecoder-wasm@1.2.3/wasm' });
      isTextureInit = true;
    } catch (cdnErr) {
      console.error('initTexture CDN fallback failed:', cdnErr);
    }
  }
}

// Precomputed CRC32 table
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(str: string): number {
  const enc = new TextEncoder();
  const bytes = enc.encode(str);
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xFF];
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

export function meshBaseAndLevel(meshName: string): [string, string | null] {
  const match = meshName.match(/^(.*?)(?:_level_(.+))?$/);
  return match ? [match[1], match[2] || null] : [meshName, null];
}

export interface DecodedTexture {
  name: string;
  width: number;
  height: number;
  rgba: Uint8Array;
  dataUrl?: string;
}

// Packed clips omit Euler order. Keep the corresponding prefab rotations
// alongside the paths so the sampler can check its interpretation.
export class TransformPaths extends Map<number, string> {
  readonly positions = new Map<string, [number, number, number]>();
  readonly rotations = new Map<string, [number, number, number, number]>();
}

export interface PreparedBundleData {
  sequenceId?: string;
  entries: RenderEntry[];
  clips: any[];
  textures: any[];
  decodedTextures: Map<string, DecodedTexture>;
  decodedTexturesList: DecodedTexture[];
  defaultTexture: DecodedTexture | null;
  pathMap: Map<number, string>;
  rootCounts: Map<string, number>;
  rootInfos?: RootInfo[];
  clipSummaries?: ClipSummary[];
  assetsByPid: Map<bigint, any>;
  boneBranches: BoneBranchInfo[];
  bundleType?: 'combat_file' | 'np_with_combat' | 'np_only';
  bundleTypeLabel?: string;
  hasBattleClips?: boolean;
}

export function decodedTextureToDataUrl(texture: DecodedTexture): string {
  if (texture.dataUrl) return texture.dataUrl;
  const canvas = document.createElement('canvas');
  canvas.width = texture.width;
  canvas.height = texture.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const imgData = ctx.createImageData(texture.width, texture.height);
  imgData.data.set(texture.rgba);
  ctx.putImageData(imgData, 0, 0);
  texture.dataUrl = canvas.toDataURL('image/png');
  return texture.dataUrl;
}

export function getFriendlyBoneBranchLabel(name: string): string {
  const lower = name.toLowerCase();
  let tag = lower.replace(/^joint_?/, '').replace(/_(all|root|base|hip|scale|rot|main|pos)$/, '');
  if (!tag) tag = lower;

  // 1. Specific known servant sub-entities
  if (tag === 'zbr' || tag === 'zzbr') return `${name} (Zanzaburo)`;
  if (tag === 'okn') return `${name} (Okuni)`;
  if (tag === 'mok') return `${name} (MOK / Komachi)`;
  if (tag === 'mot') return `${name} (MOT / Suitor)`;
  if (tag === 'robot') return `${name} (Flight Unit / Robot)`;
  if (tag.includes('boardside')) return `${name} (Flight Unit Board)`;
  if (tag.includes('rd_body') || tag.includes('ryoma')) return `${name} (Ryoma)`;
  if (tag.includes('bl_body') || tag.includes('oryo')) return `${name} (Oryo)`;
  if (tag === 'both') return `${name} (Ryoma & Oryo)`;
  if (lower.includes('another')) return `${name} (Sub-Rig Another)`;
  const subRigMatch = name.match(/^joint_?(?:hip|body|char)_([a-z0-9]+)$/i);
  if (subRigMatch && !/^(all|root|base|hip|scale|rot|main|pos|skin|wait|yoko[a-z0-9]*|hogu.*)$/i.test(subRigMatch[1])) {
    const suf = subRigMatch[1].length <= 3 ? subRigMatch[1].toUpperCase() : subRigMatch[1].replace(/^\w/, (c) => c.toUpperCase());
    return `${name} (Sub-Rig ${suf})`;
  }
  if (lower.includes('fox')) return `${name} (Giant Fox)`;
  if (tag === 'reverse') return `${name} (Character Front / Reverse)`;
  if (tag === 'hanten' || tag === 'char_pos') return `${name} (Character Base)`;

  // 2. Weapons & Combat Gear
  if (lower.includes('shield')) return `${name} (Shield)`;
  if (lower.includes('sword') || lower.includes('katana') || lower.includes('blade') || lower.includes('saber')) return `${name} (Sword)`;
  if (lower.includes('gun') || lower.includes('rifle') || lower.includes('cannon') || lower.includes('pistol')) return `${name} (Gun)`;
  if (lower.includes('bow') || lower.includes('arrow')) return `${name} (Bow / Arrow)`;
  if (lower.includes('spear') || lower.includes('lance') || lower.includes('halberd')) return `${name} (Spear)`;
  if (lower.includes('weapon')) return `${name} (Weapon)`;

  // 3. Anatomy & Features
  if (lower.includes('wing') || lower.includes('feather')) return `${name} (Wings)`;
  if (lower.includes('tail')) return `${name} (Tail)`;
  if (lower.includes('horn')) return `${name} (Horns)`;
  if (lower.includes('ear')) return `${name} (Ears)`;
  if (lower.includes('hair')) return `${name} (Hair)`;
  if (lower.includes('head')) return `${name} (Head)`;
  if (lower.includes('face') || lower.includes('eye') || lower.includes('mouth')) return `${name} (Facial)`;
  if (lower.includes('hand') || lower.includes('finger') || lower.includes('arm')) return `${name} (Arms / Hands)`;
  if (lower.includes('leg') || lower.includes('foot') || lower.includes('knee')) return `${name} (Legs / Feet)`;

  // 4. Props, Vehicles, Scenery
  if (lower.includes('tanklorry')) return `${name} (Tanker Truck)`;
  if (lower.includes('tekkotsu')) return `${name} (Steel Frame)`;
  if (lower.includes('kanban')) return `${name} (Signboard)`;
  if (lower.includes('wood')) return `${name} (Wood Props)`;
  if (lower.includes('kamikuzu')) return `${name} (Paper Debris)`;
  if (lower.includes('kasa') || lower.includes('umbrella')) return `${name} (Umbrella)`;
  if (lower.includes('huda') || lower.includes('ofuda') || lower.includes('charm')) return `${name} (Talismans / Charms)`;
  if (lower.includes('cloud')) return `${name} (Cloud)`;
  if (lower.includes('rock') || lower.includes('stone')) return `${name} (Rock / Terrain)`;
  if (lower.includes('chair') || lower.includes('throne')) return `${name} (Chair / Throne)`;

  // 5. Clothing & Costume
  if (lower.includes('cape') || lower.includes('cloak')) return `${name} (Cape)`;
  if (lower.includes('cloth') || lower.includes('dress') || lower.includes('skirt') || lower.includes('robe') || lower.includes('kimono')) return `${name} (Clothing)`;
  if (lower.includes('ribbon') || lower.includes('frill') || lower.includes('belt') || lower.includes('scarf')) return `${name} (Accessory)`;
  if (lower.includes('hat') || lower.includes('crown') || lower.includes('helmet') || lower.includes('mask')) return `${name} (Headgear)`;

  // 6. FX & Magic
  if (lower.includes('flamehalo') || lower.includes('flame') || lower.includes('fire')) return `${name} (Flames / Halo)`;
  if (lower.includes('beam') || lower.includes('laser')) return `${name} (Beam)`;
  if (lower.includes('ef') || lower.includes('effect') || lower.includes('aura') || lower.includes('magic')) return `${name} (VFX / Effect)`;

  // 7. General Fallback: Clean Title Case formatting
  const clean = tag.replace(/_/g, ' ').replace(/\b\w/g, (l) => l.toUpperCase());
  return `${name} (${clean})`;
}

export function extractClipTiming(clip: any): { duration: number; totalFrames: number; sampleRate: number } {
  const clipData = clip?.data || clip;
  const sampleRate = clipData?.sampleRate || 30.0;
  let duration = 0.0;

  if (clipData?.muscleClip) {
    const startT = clipData.muscleClip.startTime || 0.0;
    const stopT = clipData.muscleClip.stopTime || 0.0;
    duration = Math.max(0.0, stopT - startT);
  }

  const rawClipData = clipData?.muscleClip?.clip?.data;
  if (rawClipData?.streamedClip?.data) {
    const rawData = rawClipData.streamedClip.data;
    const u32 = new Uint32Array(rawData);
    const view = new DataView(u32.buffer, u32.byteOffset, u32.byteLength);
    let offset = 0;
    let maxTime = -Infinity;
    while (offset < view.byteLength) {
      const time = view.getFloat32(offset, true);
      const numKeys = view.getInt32(offset + 4, true);
      offset += 8 + numKeys * 20;
      if (Number.isFinite(time) && time > maxTime) maxTime = time;
    }
    if (maxTime > -Infinity) {
      const startT = clipData.muscleClip?.startTime || 0.0;
      duration = Math.max(duration, maxTime - startT);
    }
  }

  if (rawClipData?.denseClip) {
    const dense = rawClipData.denseClip;
    const frameCount = dense.frameCount || 0;
    const dSampleRate = dense.sampleRate || 30.0;
    const beginTime = dense.beginTime || 0.0;
    const startT = clipData.muscleClip?.startTime || 0.0;
    if (frameCount > 0 && dSampleRate > 0) {
      duration = Math.max(duration, beginTime + (frameCount - 1) / dSampleRate - startT);
    }
  }

  const totalFrames = duration > 0 ? Math.max(1, Math.round(duration * sampleRate)) : 0;
  return { duration, totalFrames, sampleRate };
}

export function extractEntrySubmeshTexNames(
  smr: any,
  decodedTextures: Map<string, DecodedTexture>,
  byId: Map<bigint, any>
): string[] {
  const mats: any[] = smr?.data?.materials || [];
  const out: string[] = [];
  for (const matRef of mats) {
    let foundName = '';
    if (matRef?.m_PathID) {
      const mat = byId.get(matRef.m_PathID);
      if (mat?.data?.savedProperties?.texEnvs) {
        for (const [propName, propVal] of mat.data.savedProperties.texEnvs) {
          if (propName === '_MainTex' || !foundName) {
            if (propVal.texture?.m_PathID) {
              const texAsset = byId.get(propVal.texture.m_PathID);
              if (texAsset && decodedTextures.has(texAsset.name.toLowerCase())) {
                foundName = texAsset.name;
                if (propName === '_MainTex') break;
              }
            }
          }
        }
      }
    }
    out.push(foundName);
  }
  return out;
}

export function resolveEntrySubmeshTexture(
  entry: RenderEntry,
  subIdx: number,
  fallbackTex: DecodedTexture,
  decodedTextures: Map<string, DecodedTexture>,
  byId: Map<bigint, any>,
  skipTwinInheritance: boolean = false
): { texture: DecodedTexture; label: string } {
  const smr = entry.smrAsset;
  const matRef = smr.data.materials?.[subIdx] || smr.data.materials?.[0];
  let ownMatName = '';
  let foundTex: DecodedTexture | null = null;
  let foundProp = '';

  if (matRef?.m_PathID) {
    const mat = byId.get(matRef.m_PathID);
    if (mat) {
      ownMatName = mat.name || '';
      if (mat.data?.savedProperties?.texEnvs) {
        for (const [propName, propVal] of mat.data.savedProperties.texEnvs) {
          if (propName === '_MainTex' || !foundTex) {
            if (propVal.texture?.m_PathID) {
              const texAsset = byId.get(propVal.texture.m_PathID);
              if (texAsset) {
                const candidate = decodedTextures.get(texAsset.name.toLowerCase());
                if (candidate) {
                  foundTex = candidate;
                  foundProp = propName;
                  if (propName === '_MainTex') break;
                }
              }
            }
          }
        }
      }
    }
  }

  if (foundTex) {
    return { texture: foundTex, label: `${ownMatName} (${foundProp})` };
  }

  if (!skipTwinInheritance && entry.inheritedSubmeshTexNames && entry.inheritedSubmeshTexNames.length > 0) {
    const inhName = entry.inheritedSubmeshTexNames[subIdx] || entry.inheritedSubmeshTexNames[0];
    if (inhName) {
      const inhTex = decodedTextures.get(inhName.toLowerCase());
      if (inhTex) {
        return { texture: inhTex, label: `twin (${inhName})` };
      }
    }
  }

  return { texture: fallbackTex, label: 'fallback' };
}

function assignTwinMaterialsToEntries(
  entries: RenderEntry[],
  decodedTextures: Map<string, DecodedTexture>,
  byId: Map<bigint, any>
) {
  const perEntryTex = new Map<number, string[]>();
  const byRoot = new Map<string, RenderEntry[]>();

  for (const e of entries) {
    const subTex = extractEntrySubmeshTexNames(e.smrAsset, decodedTextures, byId);
    perEntryTex.set(e.index, subTex);
    e.ownTextures = Array.from(new Set(subTex.filter(Boolean)));
    const arr = byRoot.get(e.root) || [];
    arr.push(e);
    byRoot.set(e.root, arr);
  }

  const rootHasTex = new Map<string, boolean>();
  const rootPidSig = new Map<string, string>();
  const rootNameBoneSig = new Map<string, string>();
  for (const [r, arr] of byRoot) {
    rootHasTex.set(r, arr.some((e) => (e.ownTextures?.length || 0) > 0));
    rootPidSig.set(r, arr.map((e) => String(e.meshAsset?.pathId ?? '')).filter(Boolean).sort().join('|'));
    rootNameBoneSig.set(r, arr.map((e) => `${e.meshName}:${e.bonesCount}`).sort().join('|'));
  }

  for (const [r, arr] of byRoot) {
    if (rootHasTex.get(r)) continue;
    const pidSig = rootPidSig.get(r);
    const sig = rootNameBoneSig.get(r);
    // Prefer exact meshAsset PathID match first (handles bundles like 1102300 / 1101900 / 2501700 where multiple roots share meshName+bonesCount or differ by 1 bone), then fall back to meshName:bonesCount.
    let candidateTwins = pidSig
      ? Array.from(byRoot.entries()).filter(
          ([otherR]) => otherR !== r && rootHasTex.get(otherR) && rootPidSig.get(otherR) === pidSig
        )
      : [];
    if (candidateTwins.length === 0) {
      candidateTwins = Array.from(byRoot.entries()).filter(
        ([otherR]) => otherR !== r && rootHasTex.get(otherR) && rootNameBoneSig.get(otherR) === sig
      );
    }
    const chosenTwinRoot = candidateTwins.find(([otherR]) => !otherR.startsWith('model'))?.[0] || candidateTwins[0]?.[0];

    for (const e of arr) {
      let twinEntry: RenderEntry | undefined;
      if (chosenTwinRoot) {
        const twinPool = byRoot.get(chosenTwinRoot)!;
        twinEntry = twinPool.find((te) => te.meshAsset?.pathId === e.meshAsset?.pathId && te.bonesCount === e.bonesCount)
          || twinPool.find((te) => te.meshAsset?.pathId !== undefined && te.meshAsset?.pathId === e.meshAsset?.pathId)
          || twinPool.find((te) => te.meshName === e.meshName && te.bonesCount === e.bonesCount);
      } else {
        // Fallback entry-level match across any textured entry
        twinEntry = entries.find(
          (te) => te.root !== r && (te.ownTextures?.length || 0) > 0 && te.meshAsset?.pathId === e.meshAsset?.pathId && te.bonesCount === e.bonesCount
        ) || entries.find(
          (te) => te.root !== r && (te.ownTextures?.length || 0) > 0 && te.meshAsset?.pathId !== undefined && te.meshAsset?.pathId === e.meshAsset?.pathId
        ) || entries.find(
          (te) => te.root !== r && (te.ownTextures?.length || 0) > 0 && te.meshName === e.meshName && te.bonesCount === e.bonesCount
        );
      }
      if (twinEntry) {
        e.twinRoot = twinEntry.root;
        e.inheritedSubmeshTexNames = perEntryTex.get(twinEntry.index) || [];
      }
    }
  }
}

export function fullPathOfTransform(tr: any, byId: Map<bigint, any>): string {
  const parts: string[] = [];
  let cur = tr;
  while (cur) {
    const goPid = cur.data?.gameObject?.m_PathID;
    const go = goPid ? byId.get(goPid) : null;
    if (go) parts.push(go.name);
    const fatherPid = cur.data?.father?.m_PathID;
    cur = fatherPid ? byId.get(fatherPid) : null;
  }
  return parts.reverse().join('/');
}

export function rootTransform(tr: any, byId: Map<bigint, any>): any {
  let cur = tr;
  while (cur?.data?.father?.m_PathID) {
    const parent = byId.get(cur.data.father.m_PathID);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

export function discoverBoneBranchesFromSmrs(
  smrs: any[],
  assetsByPid: Map<bigint, any>,
  rootName?: string
): BoneBranchInfo[] {
  const skipExact = new Set(['model', 'joint_all_Base', 'joint_all', 'joint_all_scale', 'joint_all_rot']);
  const wrapperRe = /^joint_(?:all|body_all|character_all|reverse|hanten|root|pos)$|_pos$/i;
  const entityRe = /(?:^joint_?hip|^joint_.*_hip|hip_[a-z0-9]+|all_another|another|robot|weapon|bow|arrow|sword|shield|tank|horse|dragon|mount|boardside|.*_all$)/i;
  const limbExcludeRe = /(?:shoulder|arm_|_arm|hand|leg|foot|finger|toe|tail|wing|ear|hair|head|eye|face|mouth|cloth|ribbon|skirt|sleeve|collar|hip_wait|hip_yoko|hip_hogu|waist|spine|chest|pelvis|neck)/i;

  const filteredPaths: string[][] = [];
  const l0Counts = new Map<string, number>();

  for (const smr of smrs) {
    const bones = smr?.data?.bones || [];
    for (const b of bones) {
      const tr = assetsByPid.get(b.m_PathID);
      if (!tr) continue;
      let cur = tr;
      const path: string[] = [];
      while (cur) {
        const go = cur.data?.gameObject?.m_PathID ? assetsByPid.get(cur.data.gameObject.m_PathID) : null;
        if (go) path.push(go.name);
        cur = cur.data?.father?.m_PathID ? assetsByPid.get(cur.data.father.m_PathID) : null;
      }
      const rev = path.reverse().filter(
        (p) => !skipExact.has(p) && !p.startsWith('chr_') && !p.startsWith('body_') && p !== rootName
      );
      if (rev.length > 0) {
        filteredPaths.push(rev);
        l0Counts.set(rev[0], (l0Counts.get(rev[0]) || 0) + 1);
      }
    }
  }

  let branchCounts = l0Counts;

  // If all bones sit under one generic wrapper node (e.g. chr_1102300's joint_character_all),
  // check 1 level deeper for independent character/weapon sub-rigs (joint_hip_RQ, joint_hip_BI, etc.).
  if (l0Counts.size === 1) {
    const [onlyWrapper, totalUnderWrapper] = Array.from(l0Counts.entries())[0];
    if (wrapperRe.test(onlyWrapper) || onlyWrapper === rootName) {
      const l1Counts = new Map<string, number>();
      let hasSiblingHead = false;
      for (const fp of filteredPaths) {
        if (fp.length >= 2) {
          l1Counts.set(fp[1], (l1Counts.get(fp[1]) || 0) + 1);
          if (/^joint_?head$/i.test(fp[1])) hasSiblingHead = true;
        }
      }
      const entityNodes = Array.from(l1Counts.entries()).filter(
        ([n, cnt]) => cnt >= 3 && entityRe.test(n) && !limbExcludeRe.test(n)
      );
      const entityCoverage = entityNodes.reduce((s, [, c]) => s + c, 0);
      if (!hasSiblingHead && entityNodes.length >= 2 && entityCoverage >= totalUnderWrapper * 0.55) {
        branchCounts = new Map(entityNodes);
      }
    }
  }

  const rawBranches = Array.from(branchCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([name, count]) => {
      let tag = name.toLowerCase().replace(/^joint_?/, '').replace(/_(all|root|base|hip|scale|rot|main|pos)$/, '');
      if (!tag) tag = name.toLowerCase();
      return { name, count, tag, label: getFriendlyBoneBranchLabel(name) };
    });

  // Prevent substring tag collisions (e.g. "man" matching "woman", or "hip" matching "joint_zzbr_hip")
  return rawBranches.map((b) => {
    const hasCollision = rawBranches.some(
      (other) =>
        other.name !== b.name &&
        (other.tag.includes(b.tag) || other.name.toLowerCase().includes(b.tag))
    );
    return hasCollision ? { ...b, tag: b.name.toLowerCase() } : b;
  });
}

export async function parseUnityBundle(
  buffer: ArrayBuffer | Uint8Array,
  log?: LogCallback
): Promise<PreparedBundleData> {
  const startTime = performance.now();
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  log?.('Bundle', `Opening UnityFS container (${(bytes.length / (1024 * 1024)).toFixed(2)} MB)...`);

  const env = load(bytes);
  const assetsByPid = new Map<bigint, any>();
  const smrs: any[] = [];
  const clips: any[] = [];
  const textures: any[] = [];
  const transforms: any[] = [];
  let sequenceId: string | undefined;

  for (const asset of env.assets()) {
    assetsByPid.set(asset.pathId, asset);
    if (asset.type === 'AssetBundle') {
      const name = String(asset.data?.assetBundleName || asset.name || '');
      sequenceId = /^noblephantasm@(\d{6,7})\.unity3d$/i.exec(name)?.[1];
    }
    if (asset.type === 'SkinnedMeshRenderer') smrs.push(asset);
    else if (asset.type === 'AnimationClip') clips.push(asset);
    else if (asset.type === 'Texture2D') textures.push(asset);
    else if (asset.type === 'Transform') transforms.push(asset);
  }

  log?.(
    'Discovery',
    `Assets parsed in ${(performance.now() - startTime).toFixed(1)}ms: ${smrs.length} SMRs, ${clips.length} Clips, ${textures.length} Textures, ${transforms.length} Transforms`
  );

  // Build CRC32 path map
  const pathMap = new TransformPaths();
  for (const tr of transforms) {
    const full = fullPathOfTransform(tr, assetsByPid);
    const rel = full.includes('/') ? full.slice(full.indexOf('/') + 1) : full;
    const c = crc32(rel);
    if (!pathMap.has(c) || full.startsWith('model/')) {
      pathMap.set(c, rel);
      const pos = tr.data?.localPosition;
      if (pos) pathMap.positions.set(rel, [pos.x, pos.y, pos.z]);
      const q = tr.data?.localRotation;
      if (q) pathMap.rotations.set(rel, [q.x, q.y, q.z, q.w]);
    }
  }
  log?.('Discovery', `CRC32 transform-path table built with ${pathMap.size} unique paths`);

  // Decode textures
  await ensureTextureInit();
  const decodedTextures = new Map<string, DecodedTexture>();
  const decodedTexturesList: DecodedTexture[] = [];
  let defaultTexture: DecodedTexture | null = null;
  let maxArea = -1;

  for (const texAsset of textures) {
    try {
      const decoded = await decodeImage(texAsset);
      const entry: DecodedTexture = {
        name: texAsset.name,
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba,
      };
      decodedTextures.set(texAsset.name.toLowerCase(), entry);
      decodedTexturesList.push(entry);
      const area = decoded.width * decoded.height;
      if (area > maxArea) {
        maxArea = area;
        defaultTexture = entry;
      }
      log?.(
        'Discovery',
        `Decoded texture "${texAsset.name}": ${decoded.width}x${decoded.height} (${(decoded.rgba.length / 1024).toFixed(0)} KB RGBA)`
      );
    } catch (err: any) {
      log?.('Discovery', `Skipped non-decodable texture "${texAsset.name}": ${err.message}`, undefined, 'warn');
    }
  }

  // Collect RenderEntries
  const entries: RenderEntry[] = [];
  const rootPids = new Map<bigint, string>();
  const rootNameCounts = new Map<string, number>();
  const rootCounts = new Map<string, number>();

  for (let idx = 0; idx < smrs.length; idx++) {
    const smr = smrs[idx];
    const goPid = smr.data?.gameObject?.m_PathID;
    const go = goPid ? assetsByPid.get(goPid) : null;
    const meshPid = smr.data?.mesh?.m_PathID;
    const mesh = meshPid ? assetsByPid.get(meshPid) : null;
    if (!go || !mesh) continue;

    // Get transform
    const comp0Pid = go.data?.component?.[0]?.component?.m_PathID;
    const tr = comp0Pid ? assetsByPid.get(comp0Pid) : null;
    if (!tr) continue;

    const meshName = mesh.name || 'unnamed_mesh';
    const [base, level] = meshBaseAndLevel(meshName);
    const rootTr = rootTransform(tr, assetsByPid);
    const rootGoPid = rootTr?.data?.gameObject?.m_PathID || 0n;

    if (!rootPids.has(rootGoPid)) {
      const rootGo = assetsByPid.get(rootGoPid);
      const rawRoot = rootGo ? rootGo.name : 'root';
      const c = rootNameCounts.get(rawRoot) || 0;
      rootNameCounts.set(rawRoot, c + 1);
      rootPids.set(rootGoPid, c === 0 ? rawRoot : `${rawRoot}#${c + 1}`);
    }

    const rootName = rootPids.get(rootGoPid)!;
    rootCounts.set(rootName, (rootCounts.get(rootName) || 0) + 1);

    const rootBonePid = smr.data?.rootBone?.m_PathID;
    const rootBoneTr = rootBonePid ? assetsByPid.get(rootBonePid) : null;
    const rootBoneGo = rootBoneTr?.data?.gameObject?.m_PathID ? assetsByPid.get(rootBoneTr.data.gameObject.m_PathID) : null;
    const rootBoneName = rootBoneGo ? rootBoneGo.name : '';

    entries.push({
      index: idx,
      meshName,
      base,
      level,
      goName: go.name,
      root: rootName,
      fullPath: fullPathOfTransform(tr, assetsByPid),
      bonesCount: smr.data?.bones?.length || 0,
      rootBoneName,
      rootGoPid,
      smrAsset: smr,
      meshAsset: mesh,
    });
  }

  assignTwinMaterialsToEntries(entries, decodedTextures, assetsByPid);

  log?.('Discovery', `Discovered ${entries.length} render entries under roots: ${Array.from(rootCounts.keys()).join(', ')}`);

  // Discover bone branches (sub-entities) across all SMRs (fallback when no specific root is active)
  const boneBranches = discoverBoneBranchesFromSmrs(smrs, assetsByPid);

  if (boneBranches.length > 0) {
    log?.('Discovery', `Discovered ${boneBranches.length} bone branches: ${boneBranches.map(b => `${b.tag} (${b.count})`).join(', ')}`);
  }

  return {
    sequenceId,
    entries,
    clips,
    textures,
    decodedTextures,
    decodedTexturesList,
    defaultTexture,
    pathMap,
    rootCounts,
    assetsByPid,
    boneBranches,
  };
}
