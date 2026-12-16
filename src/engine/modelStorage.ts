import { VRM, VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { ungzip } from 'pako';
import * as THREE from 'three';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { TGALoader } from 'three/addons/loaders/TGALoader.js';
import {
  ExtraSubModel,
  ImportedModelFormat,
  ImportedModelRecord,
  ImportedModelSummary,
  ModelToggleItem,
  ModelToggleKind,
  ToggleCategory,
  UnityJointConstraintSpec,
  UnityMaterialBinding,
  UnityPackageConstraints,
  UnityPhysBoneConstraintSpec,
  UnityTransformConstraintSource,
  UnityTransformConstraintSpec,
  VrcActionTarget,
  VrcExtractedControl,
} from '../types/sanctuary';

const DB_NAME = 'sanctuary_vrm_library_v2';
const STORE_NAME = 'models';
const SUMMARY_CACHE_KEY = 'sanctuary_library_summaries_v1';

const BLANK_1X1_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const yieldToMain = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof MessageChannel !== 'undefined') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => resolve();
      ch.port2.postMessage(null);
    } else {
      setTimeout(resolve, 0);
    }
  });

function createTimeSlicer(budgetMs = 14) {
  let lastYield = performance.now();
  return async () => {
    const now = performance.now();
    if (now - lastYield >= budgetMs) {
      await yieldToMain();
      lastYield = performance.now();
    }
  };
}

let cachedDbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error);
    };
  });
  return cachedDbPromise;
}

function readSummaryCache(): ImportedModelSummary[] | null {
  try {
    const raw = localStorage.getItem(SUMMARY_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed as ImportedModelSummary[];
  } catch {
    return null;
  }
}

function writeSummaryCache(summaries: ImportedModelSummary[]): void {
  try {
    localStorage.setItem(SUMMARY_CACHE_KEY, JSON.stringify(summaries));
  } catch {
    // Ignore storage quota errors for cache
  }
}

function toSummary(r: ImportedModelRecord): ImportedModelSummary {
  return {
    id: r.id,
    name: r.name,
    format: r.format,
    sourcePackage: r.sourcePackage,
    mergedCount: 1 + (r.extraModels?.length ?? 0),
    addedAt: r.addedAt,
  };
}

export async function listStoredModels(): Promise<ImportedModelSummary[]> {
  const cached = readSummaryCache();
  if (cached) {
    return cached.slice().sort((a, b) => b.addedAt - a.addedAt);
  }
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const summaries: ImportedModelSummary[] = [];
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          const r = cursor.value as ImportedModelRecord;
          summaries.push(toSummary(r));
          cursor.continue();
        } else {
          summaries.sort((a, b) => b.addedAt - a.addedAt);
          writeSummaryCache(summaries);
          resolve(summaries);
        }
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function getStoredModel(
  id: string
): Promise<ImportedModelRecord | null> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(id);
    req.onsuccess = () => resolve((req.result as ImportedModelRecord) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function saveStoredModel(
  record: ImportedModelRecord
): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const cached = readSummaryCache();
  if (cached) {
    const next = cached.filter((s) => s.id !== record.id);
    next.unshift(toSummary(record));
    next.sort((a, b) => b.addedAt - a.addedAt);
    writeSummaryCache(next);
  }
}

export async function deleteStoredModel(id: string): Promise<void> {
  evictPreloadedModel(id);
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const cached = readSummaryCache();
  if (cached) {
    writeSummaryCache(cached.filter((s) => s.id !== id));
  }
}

export async function mergeStoredModels(
  modelIds: string[],
  mergedName?: string
): Promise<ImportedModelRecord | null> {
  if (modelIds.length < 2) return null;
  const records: ImportedModelRecord[] = [];
  for (const id of modelIds) {
    const r = await getStoredModel(id);
    if (r) records.push(r);
  }
  if (records.length < 2) return null;

  const isAddonName = (n: string) =>
    /(?:outfit|cloth|dress|shirt|skirt|hoodie|sweater|jacket|pant|short|shoe|boot|sock|hair|wig|acc|hat|ear|tail|wing|bra|lingerie|bikini|underwear)/i.test(
      n
    ) ||
    (/(?:^|[._/\s-])(?:head|face|eyes?)(?:[._/\s-]|$)/i.test(n) &&
      !/(?:body|base|avatar|character|full)/i.test(n));
  const isBaseName = (n: string) =>
    /(?:body|base|avatar|character|main|full)/i.test(n) && !isAddonName(n);

  records.sort((a, b) => {
    if (a.format === 'vrm' && b.format !== 'vrm') return -1;
    if (b.format === 'vrm' && a.format !== 'vrm') return 1;
    const aScore =
      (isBaseName(a.name) ? 3 : 0) -
      (isAddonName(a.name) ? 2 : 0) +
      ((a.vrcControls?.length ?? 0) > 0 ? 1 : 0);
    const bScore =
      (isBaseName(b.name) ? 3 : 0) -
      (isAddonName(b.name) ? 2 : 0) +
      ((b.vrcControls?.length ?? 0) > 0 ? 1 : 0);
    if (aScore !== bScore) return bScore - aScore;
    return b.data.byteLength - a.data.byteLength;
  });

  const primary = records[0];
  const extras: ExtraSubModel[] = [...(primary.extraModels ?? [])];
  const mergedAux: Record<string, ArrayBuffer> = { ...primary.auxFiles };
  const mergedMats: Record<string, UnityMaterialBinding> = {
    ...(primary.materialBindings ?? {}),
  };
  const vrcById = new Map<string, VrcExtractedControl>();
  (primary.vrcControls ?? []).forEach((c) => vrcById.set(c.id, c));
  const hiddenSet = new Set<string>(primary.prefabHiddenMeshes ?? []);
  const activeSet = new Set<string>(primary.prefabActiveMeshes ?? []);
  const physBoneSet = new Set<string>(primary.physBoneNames ?? []);
  const jointSpecs: UnityJointConstraintSpec[] = [
    ...(primary.unityConstraints?.joints ?? []),
  ];
  const physBoneSpecsByKey = new Map<string, UnityPhysBoneConstraintSpec>();
  (primary.unityConstraints?.physBones ?? []).forEach((pb) => {
    physBoneSpecsByKey.set(pb.rootBone.toLowerCase(), pb);
  });
  const transformSpecs: UnityTransformConstraintSpec[] = [
    ...(primary.unityConstraints?.transforms ?? []),
  ];

  for (let i = 1; i < records.length; i++) {
    const sec = records[i];
    extras.push({ name: sec.name, format: sec.format, data: sec.data });
    if (sec.extraModels) extras.push(...sec.extraModels);
    Object.assign(mergedAux, sec.auxFiles);
    if (sec.materialBindings) Object.assign(mergedMats, sec.materialBindings);
    (sec.vrcControls ?? []).forEach((c) => {
      if (!vrcById.has(c.id)) vrcById.set(c.id, c);
    });
    (sec.prefabHiddenMeshes ?? []).forEach((n) => hiddenSet.add(n));
    (sec.prefabActiveMeshes ?? []).forEach((n) => activeSet.add(n));
    (sec.physBoneNames ?? []).forEach((n) => physBoneSet.add(n));
    (sec.unityConstraints?.joints ?? []).forEach((j) => jointSpecs.push(j));
    (sec.unityConstraints?.physBones ?? []).forEach((pb) => {
      const k = pb.rootBone.toLowerCase();
      if (!physBoneSpecsByKey.has(k)) physBoneSpecsByKey.set(k, pb);
    });
    (sec.unityConstraints?.transforms ?? []).forEach((tc) => transformSpecs.push(tc));
  }

  const mergedUnityConstraints: UnityPackageConstraints | undefined =
    jointSpecs.length > 0 || physBoneSpecsByKey.size > 0 || transformSpecs.length > 0
      ? {
          joints: jointSpecs.length > 0 ? jointSpecs : undefined,
          physBones:
            physBoneSpecsByKey.size > 0
              ? Array.from(physBoneSpecsByKey.values())
              : undefined,
          transforms: transformSpecs.length > 0 ? transformSpecs : undefined,
        }
      : undefined;

  const combined: ImportedModelRecord = {
    id: `merged_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: mergedName || primary.name,
    format: primary.format,
    sourcePackage: primary.sourcePackage,
    data: primary.data,
    extraModels: extras,
    auxFiles: mergedAux,
    materialBindings: mergedMats,
    vrcControls: Array.from(vrcById.values()),
    prefabHiddenMeshes: Array.from(hiddenSet),
    prefabActiveMeshes: Array.from(activeSet),
    physBoneNames: Array.from(physBoneSet),
    unityConstraints: mergedUnityConstraints,
    addedAt: Date.now(),
  };

  await saveStoredModel(combined);
  for (const r of records) {
    await deleteStoredModel(r.id);
  }
  return combined;
}

interface TarEntry {
  name: string;
  data: Uint8Array;
}

async function parseTarAsync(
  bytes: Uint8Array,
  onProgress?: (msg: string, pct?: number) => void
): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  const decoder = new TextDecoder('utf-8');
  const maybeYield = createTimeSlicer(14);
  let offset = 0;
  let count = 0;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    let empty = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        empty = false;
        break;
      }
    }
    if (empty) break;

    const rawName = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '');
    const prefix = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, '');
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeStr = decoder
      .decode(header.subarray(124, 136))
      .replace(/\0.*$/, '')
      .trim();
    const size = parseInt(sizeStr, 8) || 0;
    const typeFlag = String.fromCharCode(header[156]);

    offset += 512;
    if (
      size > 0 &&
      (typeFlag === '0' || typeFlag === '\0' || typeFlag === '') &&
      (fullName.endsWith('/pathname') ||
        fullName.endsWith('/asset') ||
        (fullName.endsWith('/asset.meta') && size < 512_000))
    ) {
      const fileData = bytes.subarray(offset, offset + size);
      entries.push({ name: fullName, data: fileData });
    }
    offset += Math.ceil(size / 512) * 512;

    if (++count % 250 === 0) {
      const pct = Math.min(
        45,
        8 + Math.round((offset / Math.max(1, bytes.length)) * 37)
      );
      onProgress?.(`Reading package entries (${entries.length})...`, pct);
      await maybeYield();
    }
  }

  return entries;
}

function getFileExt(path: string): string {
  const idx = path.lastIndexOf('.');
  return idx >= 0 ? path.slice(idx + 1).toLowerCase() : '';
}

function getBaseName(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

function stripExt(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(0, idx) : filename;
}

function normalizeMatKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\s*\(instance\)\s*/gi, '')
    .replace(/(_mat|_material|\.\d+)$/i, '')
    .replace(/[^a-z0-9]/g, '');
}

export async function importModelFiles(
  files: FileList | File[],
  onProgress?: (msg: string, pct?: number) => void
): Promise<ImportedModelRecord[]> {
  const imported: ImportedModelRecord[] = [];
  const fileArr = Array.from(files);

  const sharedAux: Record<string, ArrayBuffer> = {};
  for (let idx = 0; idx < fileArr.length; idx++) {
    const file = fileArr[idx];
    const ext = getFileExt(file.name);
    if (
      ext === 'png' ||
      ext === 'jpg' ||
      ext === 'jpeg' ||
      ext === 'webp' ||
      ext === 'tga' ||
      ext === 'bmp' ||
      ext === 'psd'
    ) {
      onProgress?.(
        `Reading texture ${file.name}...`,
        Math.round(((idx + 1) / fileArr.length) * 20)
      );
      const buf = await file.arrayBuffer();
      sharedAux[file.name.toLowerCase()] = buf;
      await yieldToMain();
    }
  }

  for (let idx = 0; idx < fileArr.length; idx++) {
    const file = fileArr[idx];
    const ext = getFileExt(file.name);
    if (ext === 'unitypackage') {
      onProgress?.(`Decompressing ${file.name}...`, 5);
      await yieldToMain();
      const buffer = await file.arrayBuffer();
      const rec = await extractMergedUnityPackage(
        file.name,
        buffer,
        onProgress
      );
      if (rec) {
        onProgress?.(`Saving ${rec.name} to library...`, 92);
        await yieldToMain();
        await saveStoredModel(rec);
        imported.push(rec);
      }
    } else if (ext === 'vrm' || ext === 'glb' || ext === 'gltf' || ext === 'fbx') {
      onProgress?.(`Importing ${file.name}...`, 40);
      await yieldToMain();
      const buffer = await file.arrayBuffer();
      const format: ImportedModelFormat =
        ext === 'vrm' ? 'vrm' : ext === 'fbx' ? 'fbx' : 'glb';
      const rec: ImportedModelRecord = {
        id: `mdl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        name: stripExt(file.name),
        format,
        data: buffer,
        auxFiles: { ...sharedAux },
        addedAt: Date.now(),
      };
      onProgress?.(`Saving ${rec.name} to library...`, 85);
      await saveStoredModel(rec);
      imported.push(rec);
    }
  }

  return imported;
}

function parseUnityMaterialYaml(
  yamlText: string,
  guidToTexKey: Map<string, string>
): UnityMaterialBinding | null {
  const nameMatch = yamlText.match(/m_Name:\s*(.+)/);
  if (!nameMatch) return null;
  const matName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');

  const findTexGuid = (slotName: string): string | undefined => {
    // Unity .mat YAML always uses `- _MainTex:` (with space after hyphen)
    const regex = new RegExp(
      `-\\s*${slotName}:[\\s\\S]{0,420}?guid:\\s*([0-9a-fA-F]{32})`
    );
    const m = yamlText.match(regex);
    if (m && guidToTexKey.has(m[1].toLowerCase())) {
      return guidToTexKey.get(m[1].toLowerCase());
    }
    return undefined;
  };

  const mainTexKey =
    findTexGuid('_MainTex') ??
    findTexGuid('_BaseMap') ??
    findTexGuid('_BaseColorMap') ??
    findTexGuid('_BaseColorTexture') ??
    findTexGuid('_AlbedoMap') ??
    findTexGuid('_DiffuseMap') ??
    findTexGuid('_Main2ndTex');

  const emissionTexKey = findTexGuid('_EmissionMap');

  let color: [number, number, number, number] | undefined;
  const colMatch = yamlText.match(
    /-\s*(?:_Color|_BaseColor|_MainColor|_TintColor):\s*\{r:\s*([\d.eE+-]+),\s*g:\s*([\d.eE+-]+),\s*b:\s*([\d.eE+-]+),\s*a:\s*([\d.eE+-]+)\}/
  );
  if (colMatch) {
    const r = Math.max(0, Math.min(1, parseFloat(colMatch[1]) || 0));
    const g = Math.max(0, Math.min(1, parseFloat(colMatch[2]) || 0));
    const b = Math.max(0, Math.min(1, parseFloat(colMatch[3]) || 0));
    const parsedA = parseFloat(colMatch[4]);
    const a = Math.max(0, Math.min(1, Number.isFinite(parsedA) ? parsedA : 1));
    // Guard against Unity missing-shader magenta placeholder (1, 0, 1)
    const isErrorMagenta = r > 0.9 && g < 0.1 && b > 0.9;
    if (!isErrorMagenta) {
      color = [r, g, b, a];
    }
  }

  // Handle Unity Standard (_Mode), Poiyomi (_Mode/_BlendMode/_AlphaToMask), lilToon (_TransparentMode), and UTS2 (_Clipping)
  const modeMatch = yamlText.match(/(?:_Mode|_RenderingMode|_TransparentMode|_BlendMode):\s*(\d+)/);
  const modeVal = modeMatch ? parseInt(modeMatch[1], 10) : 0;
  const cullMatch = yamlText.match(/_Cull(?:Mode)?:\s*(\d+)/);
  const cullVal = cullMatch ? parseInt(cullMatch[1], 10) : -1;
  const zWriteMatch = yamlText.match(/_ZWrite:\s*(\d+)/);
  const zWriteVal = zWriteMatch ? parseInt(zWriteMatch[1], 10) : -1;
  const alphaToMaskMatch = yamlText.match(/(?:_AlphaToMask|_Clipping|_Is_PassCut|_AlphaTest):\s*(\d+)/);
  const alphaToMaskVal = alphaToMaskMatch ? parseInt(alphaToMaskMatch[1], 10) : 0;
  const renderTypeMatch = yamlText.match(/RenderType:\s*([A-Za-z0-9_]+)/);
  const renderTypeTag = (renderTypeMatch?.[1] || '').toLowerCase();

  // Strip Unity m_InvalidKeywords list so inactive keywords don't trigger Cutout/Transparent on opaque skin!
  const cleanedYaml = yamlText.replace(
    /m_InvalidKeywords:[\s\S]*?(?=\r?\n\s*[a-zA-Z0-9_]+:|$)/g,
    ''
  );
  const isOpaqueAnatomicalSkin =
    (modeVal === 0 || zWriteVal === 1 || renderTypeTag === 'opaque') &&
    /(?:face|skin|head|body|torso|thigh|leg|arm|hand|foot|feet|ear(?!ring)|nipple|mouth|teeth|tongue|lip|nail|eye(?:ball|s|white)?|sclera|肌|顔|体|素体)/i.test(
      matName
    ) &&
    !/(?:lash|brow|hair|tear|cornea|glass|lens|shadow|wing|tail|lace|frill)/i.test(matName);

  // NOTE: Unity serializes default `_Cutoff: 0.5` on opaque materials too—only treat as Cutout when mode/tag/valid-keyword indicates Cutout!
  const isCutout =
    !isOpaqueAnatomicalSkin &&
    (modeVal === 1 ||
      alphaToMaskVal === 1 ||
      renderTypeTag === 'transparentcutout' ||
      /_ALPHATEST_ON|_CUTOUT/i.test(cleanedYaml));
  const isTransparent =
    !isOpaqueAnatomicalSkin &&
    !isCutout &&
    (modeVal === 2 ||
      modeVal === 3 ||
      renderTypeTag === 'transparent' ||
      /_ALPHABLEND_ON|_ALPHAPREMULTIPLY_ON/i.test(cleanedYaml));
  const doubleSide = cullVal === 0 || isCutout;

  return {
    name: matName,
    mainTexKey,
    emissionTexKey,
    color,
    isCutout,
    isTransparent,
    doubleSide,
  };
}

interface PrefabSummary {
  referencedModelGuids: Set<string>;
  hasAvatarDescriptor: boolean;
  rootMenuGuid?: string;
  hiddenNames: Set<string>;
  activeNames: Set<string>;
  physBoneNames: Set<string>;
  modularControls: VrcExtractedControl[];
  unityConstraints?: UnityPackageConstraints;
}

function parseMetaRecycleNames(metaText: string): Map<string, string> {
  const map = new Map<string, string>();
  const idx = metaText.indexOf('fileIDToRecycleName:');
  if (idx < 0) return map;
  const lines = metaText.slice(idx + 'fileIDToRecycleName:'.length).split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s+(\d+):\s*(.+?)\s*$/);
    if (!m) {
      if (line.trim() && !line.startsWith(' ')) break;
      continue;
    }
    const name = m[2].replace(/^['"]|['"]$/g, '').trim();
    if (name && !/^\/\//.test(name)) {
      map.set(m[1], name);
    }
  }
  return map;
}

interface UnityYamlAsset {
  guid: string;
  pathname: string;
  text: string;
}

function isAddonAssetPath(p: string): boolean {
  return (
    /(?:outfit|cloth|dress|shirt|skirt|hoodie|sweater|jacket|pant|short|shoe|boot|sock|hair|wig|acc|hat|ear|tail|wing|bra|lingerie|bikini|underwear|glove|choker|stocking)/i.test(
      p
    ) ||
    (/(?:^|[._/\s-])(?:head|face|eyes?)(?:[._/\s-]|$)/i.test(p) &&
      !/(?:body|base|avatar|character|full)/i.test(p))
  );
}

function isBaseBodyAssetPath(p: string): boolean {
  return /(?:body|base|avatar|character|main|full)/i.test(p) && !isAddonAssetPath(p);
}

function parseUnityPrefabs(
  prefabAssets: UnityYamlAsset[],
  sceneAssets: UnityYamlAsset[],
  fbxFileIdToNameByGuid: Map<string, Map<string, string>>,
  packageFilename = ''
): PrefabSummary {
  const referencedModelGuids = new Set<string>();
  const hiddenNames = new Set<string>();
  const activeNames = new Set<string>();
  const physBoneNames = new Set<string>();
  const modularControls: VrcExtractedControl[] = [];
  const jointSpecs: UnityJointConstraintSpec[] = [];
  const physBoneSpecByRoot = new Map<string, UnityPhysBoneConstraintSpec>();
  const transformSpecs: UnityTransformConstraintSpec[] = [];
  let rootMenuGuid: string | undefined;

  const prefabByGuid = new Map<string, UnityYamlAsset>();
  for (const p of prefabAssets) {
    prefabByGuid.set(p.guid, p);
  }

  const pkgStem = normalizeMatKey(stripExt(packageFilename));

  const isQuestVariantPath = (p: string) =>
    /(?:^|[/_.-])(?:quest|android|mobile|fallback|poor|very[._-]?poor|low[._-]?(?:poly|perf)|opt(?:imized)?|decimate|backup|old|legacy|archive)(?:[/_.-]|$)/i.test(
      p
    );

  const scoreYamlCandidate = (item: UnityYamlAsset): number => {
    const pLower = item.pathname.toLowerCase();
    const baseLower = getBaseName(item.pathname).toLowerCase();
    const baseNorm = normalizeMatKey(stripExt(getBaseName(item.pathname)));
    let s = 0;
    if (/VRCAvatarDescriptor/i.test(item.text)) s += 50;
    if (/expressionsMenu:/i.test(item.text)) s += 40;
    if (/PipelineManager/i.test(item.text)) s += 15;
    if (pkgStem && baseNorm === pkgStem) s += 35;
    else if (pkgStem && (baseNorm.includes(pkgStem) || pkgStem.includes(baseNorm))) s += 18;
    if (isQuestVariantPath(pLower)) s -= 80;
    if (/(?:variant|alt|copy|test|demo|sps|dps|tpa|naked|nude|nsfw[._-]?only)/i.test(baseLower)) {
      s -= 18;
    }
    if (/prefab/i.test(pLower) && !/backup|old/i.test(pLower)) s += 6;
    // Slight preference for cleaner, shorter filenames (e.g., "Kikyo.prefab" over "Kikyo_Medium_v2.prefab")
    s -= Math.min(12, baseLower.length * 0.15);
    return s;
  };

  const descriptorPrefabsAll = prefabAssets.filter((p) =>
    /expressionsMenu:|VRCAvatarDescriptor|PipelineManager/i.test(p.text)
  );
  const desktopDescriptorPrefabs = descriptorPrefabsAll.filter(
    (p) => !isQuestVariantPath(p.pathname)
  );
  const descriptorPrefabs =
    desktopDescriptorPrefabs.length > 0
      ? desktopDescriptorPrefabs
      : descriptorPrefabsAll;

  const descriptorScenesAll = sceneAssets.filter((s) =>
    /expressionsMenu:|VRCAvatarDescriptor|PipelineManager/i.test(s.text)
  );
  const desktopDescriptorScenes = descriptorScenesAll.filter(
    (s) => !isQuestVariantPath(s.pathname)
  );
  const descriptorScenes =
    desktopDescriptorScenes.length > 0
      ? desktopDescriptorScenes
      : descriptorScenesAll;

  const hasAvatarDescriptor =
    descriptorPrefabs.length > 0 || descriptorScenes.length > 0;

  // Pick a SINGLE primary root descriptor prefab/scene so multiple avatar variants in the same .unitypackage never stack on top of each other!
  let seedAssets: UnityYamlAsset[] = [];
  if (descriptorPrefabs.length > 0) {
    const sorted = [...descriptorPrefabs].sort(
      (a, b) => scoreYamlCandidate(b) - scoreYamlCandidate(a)
    );
    seedAssets = [sorted[0]];
  } else if (descriptorScenes.length > 0) {
    const sorted = [...descriptorScenes].sort(
      (a, b) => scoreYamlCandidate(b) - scoreYamlCandidate(a)
    );
    seedAssets = [sorted[0]];
  } else {
    const refPrefabsAll = prefabAssets.filter((p) =>
      /(?:m_SourcePrefab:|m_Mesh:|m_Avatar:)/i.test(p.text)
    );
    const desktopRefPrefabs = refPrefabsAll.filter(
      (p) => !isQuestVariantPath(p.pathname)
    );
    const candidates =
      desktopRefPrefabs.length > 0
        ? desktopRefPrefabs
        : refPrefabsAll.length > 0
          ? refPrefabsAll
          : sceneAssets.length > 0
            ? sceneAssets
            : prefabAssets;
    if (candidates.length > 0) {
      const sorted = [...candidates].sort(
        (a, b) => scoreYamlCandidate(b) - scoreYamlCandidate(a)
      );
      seedAssets = [sorted[0]];
    }
  }

  // Expand nested prefabs transitively from ONLY the chosen primary root (e.g. Avatar.prefab -> Body.prefab + Hair.prefab -> Body.fbx + Hair.fbx)
  const visitedAssetGuids = new Set<string>();
  const collectAssetQueue: UnityYamlAsset[] = [...seedAssets];
  const activeYamlOrder: UnityYamlAsset[] = [];
  const activeYamlSet = new Set<UnityYamlAsset>();
  while (collectAssetQueue.length > 0) {
    const cur = collectAssetQueue.shift()!;
    if (visitedAssetGuids.has(cur.guid)) continue;
    visitedAssetGuids.add(cur.guid);
    activeYamlSet.add(cur);
    activeYamlOrder.push(cur);

    const refMatches = cur.text.matchAll(
      /(?:m_SourcePrefab|m_Mesh|m_Avatar|m_Model):\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/g
    );
    for (const rm of refMatches) {
      const targetGuid = rm[1].toLowerCase();
      referencedModelGuids.add(targetGuid);
      const nestedPrefab = prefabByGuid.get(targetGuid);
      if (nestedPrefab && !visitedAssetGuids.has(targetGuid)) {
        collectAssetQueue.push(nestedPrefab);
      }
    }
  }

  // Process nested prefabs first, root seed LAST so root PrefabInstance m_IsActive overrides win cleanly
  const orderedActiveYaml = [...activeYamlOrder].reverse();
  const inactiveActiveSet = new Set(
    [...prefabAssets, ...sceneAssets].filter((item) => !activeYamlSet.has(item))
  );
  const allYamlAssets = [...orderedActiveYaml, ...inactiveActiveSet];
  for (const item of allYamlAssets) {
    const text = item.text;
    const collectVis = activeYamlSet.has(item);

    // Find VRCAvatarDescriptor root expressionsMenu GUID
    if (!rootMenuGuid && (collectVis || !hasAvatarDescriptor)) {
      const menuMatch = text.match(
        /expressionsMenu:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/
      );
      if (menuMatch) {
        rootMenuGuid = menuMatch[1].toLowerCase();
      }
    }

    // Map GameObject & Transform fileIDs -> names so PhysBones / DynamicBones resolve to exact bone names
    const goIdToName = new Map<string, string>();
    const trIdToName = new Map<string, string>();

    const goBlocks = text.split(/^--- !u!1 &/m);
    for (let i = 1; i < goBlocks.length; i++) {
      const blk = goBlocks[i];
      const idM = blk.match(/^(\d+)/);
      const nameM = blk.match(/m_Name:\s*([^\r\n]+)/);
      const actM = blk.match(/m_IsActive:\s*(\d+)/);
      if (nameM) {
        const goName = nameM[1].trim();
        if (goName) {
          if (idM) goIdToName.set(idM[1], goName);
          if (collectVis && actM) {
            if (actM[1] === '0') {
              hiddenNames.add(goName);
              activeNames.delete(goName);
            } else {
              activeNames.add(goName);
              hiddenNames.delete(goName);
            }
          }
        }
      }
    }

    // Also parse Unity PrefabInstance m_Modification m_IsActive overrides (how FBX sub-meshes/outfits are turned off in prefabs!)
    if (collectVis && fbxFileIdToNameByGuid.size > 0) {
      const modMatches = text.matchAll(
        /target:\s*\{fileID:\s*(\d+),\s*guid:\s*([0-9a-fA-F]{32})[^}]*\}[\r\n]+\s*propertyPath:\s*m_IsActive[\r\n]+\s*value:\s*(\d+)/g
      );
      for (const mm of modMatches) {
        const fileId = mm[1];
        const guid = mm[2].toLowerCase();
        const val = mm[3];
        const targetName = fbxFileIdToNameByGuid.get(guid)?.get(fileId);
        if (targetName) {
          if (val === '0') {
            hiddenNames.add(targetName);
            activeNames.delete(targetName);
          } else {
            activeNames.add(targetName);
            hiddenNames.delete(targetName);
          }
        }
      }
    }

    const trBlocks = text.split(/^--- !u!4 &/m);
    for (let i = 1; i < trBlocks.length; i++) {
      const blk = trBlocks[i];
      const idM = blk.match(/^(\d+)/);
      const goRefM = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)\}/);
      if (idM && goRefM) {
        const goName = goIdToName.get(goRefM[1]);
        if (goName) trIdToName.set(idM[1], goName);
      }
    }

    const rbIdToName = new Map<string, string>();
    const rbBlocks = text.split(/^--- !u!54 &/m);
    for (let i = 1; i < rbBlocks.length; i++) {
      const blk = rbBlocks[i];
      const idM = blk.match(/^(\d+)/);
      const goRefM = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)\}/);
      if (idM && goRefM) {
        const goName = goIdToName.get(goRefM[1]);
        if (goName) rbIdToName.set(idM[1], goName);
      }
    }

    const resolveObjRef = (fileId: string, guid?: string): string | undefined => {
      if (!fileId || fileId === '0') return undefined;
      if (guid) {
        const gName = fbxFileIdToNameByGuid.get(guid.toLowerCase())?.get(fileId);
        if (gName) return gName;
      }
      return rbIdToName.get(fileId) ?? trIdToName.get(fileId) ?? goIdToName.get(fileId);
    };

    const readNumField = (blk: string, key: string): number | undefined => {
      const m = blk.match(new RegExp(`${key}:\\s*([-+\\d.eE]+)`));
      if (!m) return undefined;
      const v = Number(m[1]);
      return Number.isFinite(v) ? v : undefined;
    };

    const readSubLimit = (blk: string, parentKey: string, subKey = 'limit'): number | undefined => {
      const m = blk.match(new RegExp(`${parentKey}:[\\s\\S]{0,140}?${subKey}:\\s*([-+\\d.eE]+)`));
      if (!m) return undefined;
      const v = Number(m[1]);
      return Number.isFinite(v) ? v : undefined;
    };

    const readVec3Field = (blk: string, key: string): [number, number, number] | undefined => {
      const m = blk.match(
        new RegExp(
          `${key}:\\s*\\{[^}]*x:\\s*([-+\\d.eE]+)[^}]*y:\\s*([-+\\d.eE]+)[^}]*z:\\s*([-+\\d.eE]+)`
        )
      );
      if (!m) return undefined;
      const x = Number(m[1]);
      const y = Number(m[2]);
      const z = Number(m[3]);
      return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)
        ? [x, y, z]
        : undefined;
    };

    // Extract VRCPhysBone / DynamicBone parameters, Unity Physics Joints, and Unity Transform Constraints
    if (collectVis || activeYamlSet.size === 0) {
      const mbBlocks = text.split(/^--- !u!114 &/m);
      for (let i = 1; i < mbBlocks.length; i++) {
        const blk = mbBlocks[i];
        if (!/(?:rootTransform|m_Root):/i.test(blk)) continue;
        if (!/(?:spring|pull|stiffness|elasticity|immobile|damping|gravity)/i.test(blk)) continue;
        if (/m_Enabled:\s*0\b/.test(blk)) continue;
        const rootRefM = blk.match(
          /(?:rootTransform|m_Root):\s*\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?[^}]*\}/
        );
        let tName: string | undefined;
        if (rootRefM && rootRefM[1] !== '0') {
          tName = resolveObjRef(rootRefM[1], rootRefM[2]);
        } else {
          const goRefM = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)\}/);
          tName = goRefM ? goIdToName.get(goRefM[1]) : undefined;
        }
        if (!tName) continue;
        physBoneNames.add(tName);

        const limitType = readNumField(blk, 'limitType');
        const maxAngleXDeg = readNumField(blk, 'maxAngleX');
        const maxAngleZDeg = readNumField(blk, 'maxAngleZ');
        const limitRotationDeg = readVec3Field(blk, 'limitRotation');
        const pull = readNumField(blk, 'pull') ?? readNumField(blk, 'm_Elasticity');
        const spring = readNumField(blk, 'spring') ?? readNumField(blk, 'm_Damping');
        const stiffness = readNumField(blk, 'stiffness') ?? readNumField(blk, 'm_Stiffness');
        const gravity = readNumField(blk, 'gravity');
        const immobile = readNumField(blk, 'immobile') ?? readNumField(blk, 'm_Inert');
        const radius = readNumField(blk, 'radius') ?? readNumField(blk, 'm_Radius');

        const ignoreBones: string[] = [];
        const ignoreSec = blk.match(/(?:ignoreTransforms|m_Exclusions):[\s\S]*?(?=\r?\n\s{2}[a-zA-Z_]|$)/);
        if (ignoreSec) {
          const igRefs = ignoreSec[0].matchAll(
            /\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?[^}]*\}/g
          );
          for (const ir of igRefs) {
            const igName = resolveObjRef(ir[1], ir[2]);
            if (igName) ignoreBones.push(igName);
          }
        }

        const pbKey = tName.toLowerCase();
        if (!physBoneSpecByRoot.has(pbKey)) {
          physBoneSpecByRoot.set(pbKey, {
            rootBone: tName,
            limitType,
            maxAngleXDeg,
            maxAngleZDeg,
            limitRotationDeg,
            pull,
            spring,
            stiffness,
            gravity,
            immobile,
            radius,
            ignoreBones: ignoreBones.length > 0 ? ignoreBones : undefined,
          });
        }
      }

      // CharacterJoint (!u!144), ConfigurableJoint (!u!153), HingeJoint (!u!59)
      const parseJointBlocks = (
        classId: string,
        kind: UnityJointConstraintSpec['kind']
      ) => {
        const blocks = text.split(new RegExp(`^--- !u!${classId} &`, 'm'));
        for (let i = 1; i < blocks.length; i++) {
          const blk = blocks[i].split(/^--- !u!/m)[0];
          if (/m_Enabled:\s*0\b/.test(blk)) continue;
          const goRef = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?/);
          const targetBone = goRef ? resolveObjRef(goRef[1], goRef[2]) : undefined;
          if (!targetBone) continue;
          const cbRef = blk.match(/m_ConnectedBody:\s*\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?/);
          const connectedBone = cbRef ? resolveObjRef(cbRef[1], cbRef[2]) : undefined;

          if (kind === 'character') {
            jointSpecs.push({
              targetBone,
              connectedBone,
              kind,
              twistMinDeg: readSubLimit(blk, 'm_LowTwistLimit'),
              twistMaxDeg: readSubLimit(blk, 'm_HighTwistLimit'),
              swing1Deg: readSubLimit(blk, 'm_Swing1Limit'),
              swing2Deg: readSubLimit(blk, 'm_Swing2Limit'),
            });
          } else if (kind === 'configurable') {
            const axM = readNumField(blk, 'm_AngularXMotion') ?? 2;
            const ayM = readNumField(blk, 'm_AngularYMotion') ?? 2;
            const azM = readNumField(blk, 'm_AngularZMotion') ?? 2;
            jointSpecs.push({
              targetBone,
              connectedBone,
              kind,
              angularXFree: axM === 2,
              angularYFree: ayM === 2,
              angularZFree: azM === 2,
              twistMinDeg: axM === 0 ? 0 : axM === 1 ? readSubLimit(blk, 'm_LowAngularXLimit') : undefined,
              twistMaxDeg: axM === 0 ? 0 : axM === 1 ? readSubLimit(blk, 'm_HighAngularXLimit') : undefined,
              swing1Deg: ayM === 0 ? 0 : ayM === 1 ? readSubLimit(blk, 'm_AngularYLimit') : undefined,
              swing2Deg: azM === 0 ? 0 : azM === 1 ? readSubLimit(blk, 'm_AngularZLimit') : undefined,
            });
          } else {
            const useLimits = (readNumField(blk, 'm_UseLimits') ?? 0) !== 0;
            jointSpecs.push({
              targetBone,
              connectedBone,
              kind,
              angularXFree: !useLimits,
              hingeMinDeg: useLimits ? readSubLimit(blk, 'm_Limits', 'min') : undefined,
              hingeMaxDeg: useLimits ? readSubLimit(blk, 'm_Limits', 'max') : undefined,
            });
          }
        }
      };

      parseJointBlocks('144', 'character');
      parseJointBlocks('153', 'configurable');
      parseJointBlocks('59', 'hinge');

      // Unity Animation Rigging / Transform Constraints
      const parseTransformConstraintBlocks = (
        classId: string,
        kind: UnityTransformConstraintSpec['kind']
      ) => {
        const blocks = text.split(new RegExp(`^--- !u!${classId} &`, 'm'));
        for (let i = 1; i < blocks.length; i++) {
          const blk = blocks[i].split(/^--- !u!/m)[0];
          if (/m_Enabled:\s*0\b/.test(blk)) continue;
          if (/m_IsCon?s?traintActive:\s*0\b/.test(blk)) continue;
          const weight = readNumField(blk, 'm_Weight') ?? 1;
          if (weight <= 0.001) continue;

          const goRef = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?/);
          const targetBone = goRef ? resolveObjRef(goRef[1], goRef[2]) : undefined;
          if (!targetBone) continue;

          const sources: UnityTransformConstraintSource[] = [];
          const srcSecM = blk.match(/m_Sources:([\s\S]*?)(?=\r?\n\s{2}[a-zA-Z_]|$)/);
          if (srcSecM) {
            const srcEntries = srcSecM[1].split(/-\s*sourceTransform:/);
            for (let s = 1; s < srcEntries.length; s++) {
              const ent = srcEntries[s];
              const refM = ent.match(/\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?/);
              if (!refM || refM[1] === '0') continue;
              const srcBone = resolveObjRef(refM[1], refM[2]);
              if (!srcBone) continue;
              const sw = readNumField(ent, 'weight') ?? 1;
              if (sw > 0.0001) {
                sources.push({ sourceBone: srcBone, weight: sw });
              }
            }
          }
          if (sources.length === 0) continue;

          const affectRotation: [boolean, boolean, boolean] | undefined =
            kind === 'rotation' || kind === 'parent' || kind === 'aim' || kind === 'lookAt'
              ? [
                  (readNumField(blk, 'm_AffectRotationX') ?? 1) !== 0,
                  (readNumField(blk, 'm_AffectRotationY') ?? 1) !== 0,
                  (readNumField(blk, 'm_AffectRotationZ') ?? 1) !== 0,
                ]
              : undefined;
          const affectTranslation: [boolean, boolean, boolean] | undefined =
            kind === 'position' || kind === 'parent'
              ? [
                  (readNumField(blk, 'm_AffectTranslationX') ?? 1) !== 0,
                  (readNumField(blk, 'm_AffectTranslationY') ?? 1) !== 0,
                  (readNumField(blk, 'm_AffectTranslationZ') ?? 1) !== 0,
                ]
              : undefined;

          transformSpecs.push({
            targetBone,
            kind,
            weight: Math.max(0, Math.min(1, weight)),
            sources,
            affectRotation,
            affectTranslation,
            aimVector: readVec3Field(blk, 'm_AimVector'),
            upVector: readVec3Field(blk, 'm_UpVector'),
          });
        }
      };

      parseTransformConstraintBlocks('1818360608', 'rotation');
      parseTransformConstraintBlocks('1818360609', 'position');
      parseTransformConstraintBlocks('1773428102', 'parent');
      parseTransformConstraintBlocks('1183024399', 'aim');
      parseTransformConstraintBlocks('1818360611', 'lookAt');
      parseTransformConstraintBlocks('1818360610', 'scale');

      // Extract Modular Avatar ObjectToggle / MenuItem definitions if present on prefabs
      const maObjToggles = text.split(/^--- !u!114 &/m);
      for (let i = 1; i < maObjToggles.length; i++) {
        const blk = maObjToggles[i];
        if (!/m_Objects:|PortableControl:|isDefault:|automaticValue:/i.test(blk)) continue;
        if (/m_Enabled:\s*0\b/.test(blk)) continue;
        const goRefM = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)\}/);
        const goName = goRefM ? goIdToName.get(goRefM[1]) : undefined;
        const ctrlNameM = blk.match(/PortableControl:[\s\S]{0,240}?\bName:\s*([^\r\n]+)/);
        const maLabel = (ctrlNameM?.[1] || goName || '').trim().replace(/^['"]|['"]$/g, '');
        if (!maLabel) continue;
        const objSecM = blk.match(/m_Objects:([\s\S]*?)(?=\r?\n\s{2}[a-zA-Z_]|$)/);
        if (!objSecM) continue;
        const targets: VrcActionTarget[] = [];
        const objEntries = objSecM[1].split(/-\s*Object:/);
        for (let k = 1; k < objEntries.length; k++) {
          const ent = objEntries[k];
          const refM = ent.match(/\{fileID:\s*(\d+)(?:,\s*guid:\s*([0-9a-fA-F]{32}))?/);
          if (!refM || refM[1] === '0') continue;
          const tName = resolveObjRef(refM[1], refM[2]);
          if (!tName) continue;
          const actM = ent.match(/\bActive:\s*(\d+)/);
          const isOn = actM ? actM[1] !== '0' : true;
          targets.push({
            type: 'mesh',
            targetName: tName,
            onValue: isOn ? 1 : 0,
            offValue: isOn ? 0 : 1,
          });
        }
        if (targets.length > 0) {
          modularControls.push({
            id: `ma:${modularControls.length}_${maLabel}`.replace(/\s+/g, '_'),
            label: cleanLabel(maLabel) || maLabel,
            folderHint: 'Modular Avatar',
            category: classifyToggleCategory('mesh', maLabel, ''),
            supportsSlider: false,
            defaultValue: hiddenNames.has(targets[0].targetName) ? 0 : 1,
            targets,
          });
        }
      }
    }
  }

  const unityConstraints: UnityPackageConstraints | undefined =
    jointSpecs.length > 0 || physBoneSpecByRoot.size > 0 || transformSpecs.length > 0
      ? {
          joints: jointSpecs.length > 0 ? jointSpecs : undefined,
          physBones:
            physBoneSpecByRoot.size > 0
              ? Array.from(physBoneSpecByRoot.values())
              : undefined,
          transforms: transformSpecs.length > 0 ? transformSpecs : undefined,
        }
      : undefined;

  return {
    referencedModelGuids,
    hasAvatarDescriptor,
    rootMenuGuid,
    hiddenNames,
    activeNames,
    physBoneNames,
    modularControls,
    unityConstraints,
  };
}

function parseUnityAnimTargets(animText: string): VrcActionTarget[] {
  const targets: VrcActionTarget[] = [];
  const curveBlocks = animText.split(/-\s*curve:\s*\r?\n/);

  for (let i = 1; i < curveBlocks.length; i++) {
    const blk = curveBlocks[i];
    const attrM = blk.match(/attribute:\s*([^\r\n]+)/);
    const pathM = blk.match(/path:\s*([^\r\n]*)/);
    if (!attrM) continue;

    const attr = attrM[1].trim().replace(/^['"]|['"]$/g, '');
    const rawPath = (pathM ? pathM[1] : '').trim().replace(/^['"]|['"]$/g, '');
    const leafName = getBaseName(rawPath);

    // Grab first keyframe value: `value: <num>` inside m_Curve
    const valM = blk.match(/m_Curve:[\s\S]{0,400}?\bvalue:\s*([\d.eE+-]+)/);
    if (!valM) continue;
    const val = parseFloat(valM[1]);
    if (!Number.isFinite(val)) continue;

    if ((attr === 'm_IsActive' || attr === 'm_Enabled') && leafName) {
      const isOn = val > 0.5 ? 1 : 0;
      targets.push({
        type: 'mesh',
        targetName: leafName,
        onValue: isOn,
        offValue: isOn === 1 ? 0 : 1,
      });
    } else if (attr.startsWith('blendShape.')) {
      const shapeName = attr.slice('blendShape.'.length).trim();
      if (shapeName) {
        // Unity stores blendShape weights in 0..100 scale
        const normVal = val > 1.5 ? Math.min(1, val / 100) : Math.max(0, val);
        targets.push({
          type: 'blendshape',
          targetName: shapeName,
          onValue: normVal,
          offValue: normVal > 0.5 ? 0 : 1,
        });
      }
    }
  }
  return targets;
}

function parseUnityControllerBindings(
  controllerTexts: string[],
  animByGuid: Map<string, string>
): Map<string, VrcActionTarget[]> {
  const paramMap = new Map<string, VrcActionTarget[]>();
  const animTargetsCache = new Map<string, VrcActionTarget[]>();

  const getAnimTargets = (guid: string): VrcActionTarget[] => {
    if (animTargetsCache.has(guid)) return animTargetsCache.get(guid)!;
    const txt = animByGuid.get(guid);
    const res = txt ? parseUnityAnimTargets(txt) : [];
    animTargetsCache.set(guid, res);
    return res;
  };

  for (const text of controllerTexts) {
    // 1) Map state fileID -> { motionGuid }
    const stateMotion = new Map<string, string>();
    const stateBlocks = text.split(/^--- !u!1102 &/m);
    for (let i = 1; i < stateBlocks.length; i++) {
      const blk = stateBlocks[i];
      const idM = blk.match(/^(\d+)/);
      const motM = blk.match(/m_Motion:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/);
      if (idM && motM) {
        stateMotion.set(idM[1], motM[1].toLowerCase());
      }
    }

    // 2) Scan AnimatorStateTransition blocks for condition parameter -> destination state anim!
    const transBlocks = text.split(/^--- !u!1101 &/m);
    for (let i = 1; i < transBlocks.length; i++) {
      const blk = transBlocks[i];
      const dstM = blk.match(/m_DstState:\s*\{fileID:\s*(\d+)\}/);
      if (!dstM) continue;
      const animGuid = stateMotion.get(dstM[1]);
      if (!animGuid) continue;

      const condMatches = blk.matchAll(
        /m_ConditionMode:\s*(\d+)\s*[\r\n]+\s*m_ConditionEvent:\s*([^\r\n]+)[\r\n]+\s*m_EventTreshold:\s*([\d.eE+-]+)/g
      );
      for (const cm of condMatches) {
        const mode = parseInt(cm[1], 10);
        const paramName = cm[2].trim().replace(/^['"]|['"]$/g, '');
        const threshold = parseFloat(cm[3]);
        if (!paramName) continue;

        const targets = getAnimTargets(animGuid);
        if (targets.length === 0) continue;

        if (mode === 6) {
          // Int/Float Equals: key by exact value (`Param==2`) so multi-outfit/hair preset menus keep distinct targets!
          const valKey = `${paramName}==${Math.round(threshold)}`;
          if (!paramMap.has(valKey)) {
            paramMap.set(valKey, targets);
          }
          if (threshold >= 0.5 && !paramMap.has(paramName)) {
            paramMap.set(paramName, targets);
          }
        } else if (mode === 1 || mode === 3) {
          // If/True or Greater
          if (!paramMap.has(paramName)) {
            paramMap.set(paramName, targets);
          }
        } else if (mode === 2 && !paramMap.has(paramName)) {
          // IfNot (False) fallback: invert targets for items that start ON and turn OFF when triggered
          paramMap.set(
            paramName,
            targets.map((t) => ({
              ...t,
              onValue: t.offValue,
              offValue: t.onValue,
            }))
          );
        }
      }
    }

    // 3) Also check BlendTree motion anims directly referenced with blend params
    const btBlocks = text.split(/^--- !u!206 &/m);
    for (let i = 1; i < btBlocks.length; i++) {
      const blk = btBlocks[i];
      const bpM = blk.match(/m_BlendParameter:\s*([^\r\n]+)/);
      if (!bpM) continue;
      const paramName = bpM[1].trim().replace(/^['"]|['"]$/g, '');
      if (!paramName || paramMap.has(paramName)) continue;
      const childGuids = Array.from(
        blk.matchAll(/m_Motion:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/g)
      ).map((m) => m[1].toLowerCase());
      if (childGuids.length > 0) {
        const lastTargets = getAnimTargets(childGuids[childGuids.length - 1]);
        if (lastTargets.length > 0) {
          paramMap.set(paramName, lastTargets);
        }
      }
    }
  }

  return paramMap;
}

function parseVrcExpressionDefaults(
  assetTextsByGuid: Map<string, { pathname: string; text: string }>
): Map<string, number> {
  const defaults = new Map<string, number>();
  for (const entry of assetTextsByGuid.values()) {
    if (!/\bparameters:\s*\r?\n/m.test(entry.text)) continue;
    const paramBlocks = entry.text.split(/\r?\n\s*-\s*name:\s*/);
    for (let i = 1; i < paramBlocks.length; i++) {
      const blk = paramBlocks[i];
      const pName = blk.split(/\r?\n/)[0].trim().replace(/^['"]|['"]$/g, '');
      const defM = blk.match(/\bdefaultValue:\s*([\d.eE+-]+)/);
      if (pName && defM) {
        const v = parseFloat(defM[1]);
        if (Number.isFinite(v)) {
          defaults.set(pName, v);
        }
      }
    }
  }
  return defaults;
}

function parseVrcExpressionsMenus(
  assetTextsByGuid: Map<string, { pathname: string; text: string }>,
  rootMenuGuid: string | undefined,
  paramToActions: Map<string, VrcActionTarget[]>
): VrcExtractedControl[] {
  const paramDefaults = parseVrcExpressionDefaults(assetTextsByGuid);
  const menuAssets = new Map<string, string>();
  for (const [guid, entry] of assetTextsByGuid.entries()) {
    if (
      /\bcontrols:\s*\r?\n/m.test(entry.text) &&
      (/(?:\btype:\s*\d+|subMenu:|parameter:)/i.test(entry.text))
    ) {
      menuAssets.set(guid, entry.text);
    }
  }
  if (menuAssets.size === 0) return [];

  const results: VrcExtractedControl[] = [];
  const visitedMenus = new Set<string>();
  const seenKeys = new Set<string>();

  const walkMenu = (guid: string, folderHint: string, depth: number) => {
    if (depth > 6 || visitedMenus.has(guid)) return;
    visitedMenus.add(guid);
    const yaml = menuAssets.get(guid);
    if (!yaml) return;

    const controlsIdx = yaml.indexOf('controls:');
    if (controlsIdx < 0) return;
    const ctrlSection = yaml.slice(controlsIdx + 'controls:'.length);
    const items = ctrlSection.split(/\r?\n\s*-\s*name:\s*/);

    for (let i = 1; i < items.length; i++) {
      const blk = items[i];
      const label = blk.split(/\r?\n/)[0].trim().replace(/^['"]|['"]$/g, '');
      if (!label) continue;

      const typeM = blk.match(/\btype:\s*(\d+)/);
      const ctrlType = typeM ? parseInt(typeM[1], 10) : 102;
      const valM = blk.match(/\bvalue:\s*([\d.eE+-]+)/);
      const ctrlVal = valM ? parseFloat(valM[1]) : 1;
      const subMenuM = blk.match(/subMenu:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/);
      const paramM = blk.match(/parameter:\s*[\r\n]+\s*name:\s*([^\r\n]+)/);
      const subParamM = blk.match(/subParameters:\s*[\r\n]+[\s\S]{0,120}?\bname:\s*([^\r\n]+)/);
      const paramName = (subParamM?.[1] || paramM?.[1] || '').trim().replace(/^['"]|['"]$/g, '');

      const isSubMenu = ctrlType === 3 || ctrlType === 103 || (Boolean(subMenuM) && !paramName);
      if (isSubMenu && subMenuM) {
        const nextFolder = folderHint ? `${folderHint} / ${label}` : label;
        walkMenu(subMenuM[1].toLowerCase(), nextFolder, depth + 1);
        continue;
      }

      // Support Toggle(2/102), Button(1/101), RadialPuppet(5/201), TwoAxis/FourAxisPuppet(4/104/105)
      if (!paramName && ctrlType !== 2 && ctrlType !== 102) continue;
      const valKey = paramName ? `${paramName}==${Math.round(ctrlVal)}` : '';
      const targets =
        (valKey ? paramToActions.get(valKey) : undefined) ??
        (paramName ? paramToActions.get(paramName) : undefined) ??
        [];
      const supportsSlider =
        ctrlType === 4 ||
        ctrlType === 5 ||
        ctrlType === 104 ||
        ctrlType === 105 ||
        ctrlType === 201;
      const key = `${folderHint}::${label}::${paramName}::${Math.round(ctrlVal)}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const category = classifyToggleCategory(
        supportsSlider ? 'blendshape' : 'mesh',
        `${label} ${paramName}`,
        folderHint
      );
      if (category === 'visemes') continue;

      const paramDefault = paramName ? paramDefaults.get(paramName) ?? 0 : 0;
      const initMatchVal = Number.isFinite(ctrlVal) && ctrlVal > 1.5
        ? (Math.round(paramDefault) === Math.round(ctrlVal) ? 1 : 0)
        : paramDefault;

      results.push({
        id: `vrc:${results.length}_${paramName || label}`.replace(/\s+/g, '_'),
        label: cleanLabel(label) || label,
        folderHint,
        category,
        supportsSlider,
        defaultValue: initMatchVal,
        targets: targets.length > 0
          ? targets
          : [
              {
                type: supportsSlider ? 'blendshape' : 'mesh',
                targetName: paramName || label,
                onValue: 1,
                offValue: 0,
              },
            ],
      });
    }
  };

  if (rootMenuGuid && menuAssets.has(rootMenuGuid)) {
    walkMenu(rootMenuGuid, '', 0);
  }
  // If rootMenu wasn't linked or missed submenus, pick top-level menus too
  if (results.length === 0) {
    for (const guid of menuAssets.keys()) {
      walkMenu(guid, '', 0);
    }
  }

  return results;
}

async function extractMergedUnityPackage(
  packageFilename: string,
  gzBuffer: ArrayBuffer,
  onProgress?: (msg: string, pct?: number) => void
): Promise<ImportedModelRecord | null> {
  const maybeYield = createTimeSlicer(14);
  const tarBytes = ungzip(new Uint8Array(gzBuffer));
  await yieldToMain();
  const entries = await parseTarAsync(tarBytes, onProgress);
  const decoder = new TextDecoder('utf-8');

  const assetsByGuid = new Map<
    string,
    { pathname?: string; asset?: Uint8Array; meta?: Uint8Array }
  >();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const clean = entry.name.replace(/^\.\//, '');
    const slashIdx = clean.indexOf('/');
    if (slashIdx <= 0) continue;
    const guid = clean.slice(0, slashIdx).toLowerCase();
    const leaf = clean.slice(slashIdx + 1);
    if (!assetsByGuid.has(guid)) {
      assetsByGuid.set(guid, {});
    }
    const bucket = assetsByGuid.get(guid)!;
    if (leaf === 'pathname') {
      bucket.pathname = decoder.decode(entry.data).split(/\r?\n/)[0].trim();
    } else if (leaf === 'asset') {
      bucket.asset = entry.data;
    } else if (leaf === 'asset.meta') {
      bucket.meta = entry.data;
    }
    if (i % 300 === 0) await maybeYield();
  }

  const matEntries: string[] = [];
  const prefabAssets: UnityYamlAsset[] = [];
  const sceneAssets: UnityYamlAsset[] = [];
  const controllerTexts: string[] = [];
  const animByGuid = new Map<string, string>();
  const assetTextsByGuid = new Map<string, { pathname: string; text: string }>();
  const fbxFileIdToNameByGuid = new Map<string, Map<string, string>>();
  const rawTexBuckets: {
    guid: string;
    pathname: string;
    ext: string;
    bytes: Uint8Array;
  }[] = [];
  const rasterStems = new Set<string>();

  const modelAssets: {
    guid: string;
    pathname: string;
    name: string;
    format: ImportedModelFormat;
    bytes: Uint8Array;
  }[] = [];

  let processed = 0;
  const total = assetsByGuid.size;
  for (const [guid, item] of assetsByGuid.entries()) {
    processed++;
    if (processed % 200 === 0) {
      const pct = 46 + Math.round((processed / Math.max(1, total)) * 32);
      onProgress?.(`Indexing package assets (${processed}/${total})...`, pct);
      await maybeYield();
    }
    if (!item.pathname || !item.asset) continue;
    const ext = getFileExt(item.pathname);
    const base = getBaseName(item.pathname);

    if (ext === 'vrm') {
      modelAssets.push({
        guid,
        pathname: item.pathname,
        name: stripExt(base),
        format: 'vrm',
        bytes: item.asset,
      });
    } else if (ext === 'glb' || ext === 'gltf') {
      modelAssets.push({
        guid,
        pathname: item.pathname,
        name: stripExt(base),
        format: 'glb',
        bytes: item.asset,
      });
    } else if (ext === 'fbx') {
      if (item.meta) {
        const recMap = parseMetaRecycleNames(decoder.decode(item.meta));
        if (recMap.size > 0) {
          fbxFileIdToNameByGuid.set(guid, recMap);
        }
      }
      modelAssets.push({
        guid,
        pathname: item.pathname,
        name: stripExt(base),
        format: 'fbx',
        bytes: item.asset,
      });
    } else if (
      ext === 'png' ||
      ext === 'jpg' ||
      ext === 'jpeg' ||
      ext === 'webp' ||
      ext === 'tga' ||
      ext === 'bmp' ||
      ext === 'psd' ||
      ext === 'bin'
    ) {
      rawTexBuckets.push({ guid, pathname: item.pathname, ext, bytes: item.asset });
      if (ext !== 'psd' && ext !== 'bin') {
        rasterStems.add(normalizeMatKey(stripExt(base)));
      }
    } else if (ext === 'mat') {
      matEntries.push(decoder.decode(item.asset));
    } else if (ext === 'prefab') {
      prefabAssets.push({
        guid,
        pathname: item.pathname,
        text: decoder.decode(item.asset),
      });
    } else if (ext === 'unity') {
      sceneAssets.push({
        guid,
        pathname: item.pathname,
        text: decoder.decode(item.asset),
      });
    } else if (ext === 'controller') {
      controllerTexts.push(decoder.decode(item.asset));
    } else if (ext === 'anim') {
      animByGuid.set(guid, decoder.decode(item.asset));
    } else if (ext === 'asset') {
      assetTextsByGuid.set(guid, {
        pathname: item.pathname,
        text: decoder.decode(item.asset),
      });
    }
  }

  if (modelAssets.length === 0) return null;

  // 1) Parse Materials FIRST so we know which textures are actually used!
  const guidToTexKey = new Map<string, string>();
  for (const t of rawTexBuckets) {
    guidToTexKey.set(t.guid, `${t.guid}__${t.pathname.toLowerCase()}`);
  }

  const materialBindings: Record<string, UnityMaterialBinding> = {};
  const referencedTexKeys = new Set<string>();
  for (const yaml of matEntries) {
    const parsed = parseUnityMaterialYaml(yaml, guidToTexKey);
    if (parsed) {
      materialBindings[parsed.name] = parsed;
      materialBindings[parsed.name.toLowerCase()] = parsed;
      materialBindings[normalizeMatKey(parsed.name)] = parsed;
      if (parsed.mainTexKey) referencedTexKeys.add(parsed.mainTexKey);
      if (parsed.emissionTexKey) referencedTexKeys.add(parsed.emissionTexKey);
    }
  }

  // 2) Filter auxFiles: drop redundant multi-MB PSDs & unreferenced PBR normal/roughness/mask maps
  const auxFiles: Record<string, ArrayBuffer> = {};
  for (let i = 0; i < rawTexBuckets.length; i++) {
    const t = rawTexBuckets[i];
    const texKey = `${t.guid}__${t.pathname.toLowerCase()}`;
    const isReferenced = referencedTexKeys.has(texKey);
    const stem = normalizeMatKey(stripExt(getBaseName(t.pathname)));

    if (t.ext === 'psd' && !isReferenced && (rasterStems.has(stem) || t.bytes.byteLength > 2_000_000)) {
      continue;
    }
    if (
      !isReferenced &&
      t.ext !== 'bin' &&
      /(?:normal|_nrm|_bump|_metallic|_roughness|_mask|_occlusion|_ao|_height|_specular|matcap|thumbnail|icon|preview)/i.test(
        t.pathname
      )
    ) {
      continue;
    }
    auxFiles[texKey] = t.bytes.slice().buffer;
  }

  onProgress?.('Reading VRChat menu & prefab setup...', 82);
  await yieldToMain();

  // 3) Extract Unity Prefab/Scene defaults + VRChat Expressions Menu controls
  const prefabInfo = parseUnityPrefabs(
    prefabAssets,
    sceneAssets,
    fbxFileIdToNameByGuid,
    packageFilename
  );
  const paramToActions = parseUnityControllerBindings(controllerTexts, animByGuid);
  const vrcControls = [
    ...parseVrcExpressionsMenus(
      assetTextsByGuid,
      prefabInfo.rootMenuGuid,
      paramToActions
    ),
    ...prefabInfo.modularControls,
  ];

  // 4) Filter & prioritize modelAssets (avoid Quest/backup/collider/animation-only/variant utility FBXs without dropping real outfit/hair/head parts!)
  const isNonBodyUtilityFbx = (m: { pathname: string; name: string; bytes: Uint8Array }) =>
    /(?:^|\/)(?:collider|hitbox|gogoloco|sps_|dps_|quest|android|mobile|animations?|anims?|poses?|gestures?|backup|old|legacy|opt(?:imized)?|archive)(?:\/|$|[._-])/i.test(
      m.pathname
    ) ||
    /(?:probe|dummy|gizmo|\bpose\b|\banim(?:ation)?s?\b|_quest\b|\bandroid\b|\blod\d+\b|\bbackup\b|_old\b|_opt(?:i|imized)?\b|_decimate\b|_poor\b)/i.test(
      m.name
    ) ||
    (m.bytes.byteLength < 2_000 && modelAssets.length > 1);

  let filteredModels = modelAssets.filter((m) => !isNonBodyUtilityFbx(m));
  if (filteredModels.length === 0) filteredModels = modelAssets;

  if (prefabInfo.referencedModelGuids.size > 0) {
    const prefabSet = prefabInfo.referencedModelGuids;
    const referencedModels = filteredModels.filter((m) => prefabSet.has(m.guid));
    if (referencedModels.length > 0) {
      const refHasBody = referencedModels.some((m) => isBaseBodyAssetPath(m.name) || isBaseBodyAssetPath(m.pathname));
      // When the primary VRChat AvatarDescriptor prefab already references valid model(s) including the avatar body,
      // trust ONLY the prefab's own referenced FBXs so separate unreferenced variant/source/duplicate FBXs never overlap!
      if (prefabInfo.hasAvatarDescriptor && (refHasBody || referencedModels.length >= 1)) {
        filteredModels = referencedModels;
      } else {
        const refHasHead = referencedModels.some((m) =>
          /(?:^|[._\s-])(?:head|face)(?:[._\s-]|$)/i.test(m.name)
        );
        const prioritized = filteredModels.filter((m) => {
          if (prefabSet.has(m.guid)) return true;
          if (refHasBody && isBaseBodyAssetPath(m.name)) return false;
          if (refHasHead && /(?:^|[._\s-])(?:head|face)(?:[._\s-]|$)/i.test(m.name)) {
            return false;
          }
          return (
            isAddonAssetPath(m.pathname) &&
            !/(?:_opt|_v\d+|_low|_decimate|_copy|_dup)/i.test(m.name)
          );
        });
        if (prioritized.length > 0) {
          filteredModels = prioritized;
        }
      }
    }
  }

  filteredModels.sort((a, b) => {
    if (a.format === 'vrm' && b.format !== 'vrm') return -1;
    if (b.format === 'vrm' && a.format !== 'vrm') return 1;
    const aPrefab = prefabInfo.referencedModelGuids.has(a.guid) ? 1 : 0;
    const bPrefab = prefabInfo.referencedModelGuids.has(b.guid) ? 1 : 0;
    const aScore =
      aPrefab * 3 +
      (isBaseBodyAssetPath(a.name) ? 4 : isBaseBodyAssetPath(a.pathname) ? 2 : 0) -
      (isAddonAssetPath(a.name) ? 3 : isAddonAssetPath(a.pathname) ? 1 : 0);
    const bScore =
      bPrefab * 3 +
      (isBaseBodyAssetPath(b.name) ? 4 : isBaseBodyAssetPath(b.pathname) ? 2 : 0) -
      (isAddonAssetPath(b.name) ? 3 : isAddonAssetPath(b.pathname) ? 1 : 0);
    if (aScore !== bScore) return bScore - aScore;
    return b.bytes.byteLength - a.bytes.byteLength;
  });

  const primary = filteredModels[0];
  const extraModels: ExtraSubModel[] = filteredModels.slice(1).map((m) => ({
    name: m.name,
    format: m.format,
    data: m.bytes.slice().buffer,
  }));

  return {
    id: `upkg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    name: stripExt(packageFilename),
    format: primary.format,
    sourcePackage: packageFilename,
    data: primary.bytes.slice().buffer,
    extraModels,
    auxFiles,
    materialBindings,
    vrcControls: vrcControls.length > 0 ? vrcControls : undefined,
    prefabHiddenMeshes:
      prefabInfo.hiddenNames.size > 0
        ? Array.from(prefabInfo.hiddenNames)
        : undefined,
    prefabActiveMeshes:
      prefabInfo.activeNames.size > 0
        ? Array.from(prefabInfo.activeNames)
        : undefined,
    physBoneNames:
      prefabInfo.physBoneNames.size > 0
        ? Array.from(prefabInfo.physBoneNames)
        : undefined,
    unityConstraints: prefabInfo.unityConstraints,
    addedAt: Date.now(),
  };
}

export interface BlendshapeBinding {
  key: string;
  mesh: THREE.Mesh;
  index: number;
}

export interface LoadedAvatarAsset {
  sceneRoot: THREE.Group;
  vrm: VRM | null;
  toggles: ModelToggleItem[];
  defaultToggleValues: number[];
  meshesById: Map<string, THREE.Object3D[]>;
  blendshapesById: Map<string, BlendshapeBinding[]>;
  physBoneNames?: string[];
  unityConstraints?: UnityPackageConstraints;
  textures: THREE.Texture[];
  cleanupUrls: string[];
}

function cleanLabel(rawName: string): string {
  const cleaned = rawName
    .replace(/\.baked\d*/gi, '')
    .replace(/\.(mesh|skinnedmesh)$/gi, '')
    .replace(/^(fcl_(all|eye|mth|brw|ha)_|vrc\.(v_|blink_)?|mth_|acc_|mesh_)/i, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return rawName;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function classifyToggleCategory(
  kind: ModelToggleKind,
  rawName: string,
  folderHint = ''
): ToggleCategory {
  if (
    kind === 'blendshape' &&
    /^(vrc\.v_|vrc\.sil|viseme|mth_a|mth_i|mth_u|mth_e|mth_o)/i.test(rawName)
  ) {
    return 'visemes';
  }

  const combined = `${folderHint} ${rawName}`;
  const NSFW_RE =
    /(?:\bnsfw\b|\br-?18\b|lingerie|underwear|\bbra\b|_bra\b|pantie|panties|thong|gstring|g_string|bikini|pastie|nipple|areola|boob|breast|oppai|cleavage|crotch|groin|pussy|vagina|penis|cock|nude|naked|\bbare\b|topless|bottomless|undress|strip|uncensor|censor|lewd|erotic|adult|mature|intimate|bondage|harness|latex|fishnet|garter|sheer|ahegao|heart_?eye|drool|saliva|\bdps\b|\bsps\b|\btpa\b|penetrator|orifice|toy|vib|plug|dildo|下着|ブラ|パンティ|ランジェリー|水着|全?裸|半脱ぎ|乳首|おっぱい|エロ)/i;
  if (NSFW_RE.test(combined)) {
    return 'nsfw';
  }

  // Respect explicit VRChat Menu folder structure first!
  if (folderHint) {
    if (/(?:expression|emote|face|facial|mood|eye|mouth|表情|顔|目|口)/i.test(folderHint)) {
      return 'expressions';
    }
    if (/(?:outfit|clothes?|costume|wear|wardrobe|dress|closets?|attire|uniform|shoes?|footwear|衣装|服|着替え|靴)/i.test(folderHint)) {
      return 'outfits';
    }
    if (/(?:hair|hairstyle|bangs|wig|headwear|kami|髪|ヘア)/i.test(folderHint)) {
      return 'hair';
    }
    if (/(?:acc(?:essories|essory)?|props?|item|jewelry|wings?|tails?|小物|アクセ)/i.test(folderHint)) {
      return 'accessories';
    }
    if (/(?:body|shape|chest|bust|height|proportion|color|hue|体|体型|胸)/i.test(folderHint)) {
      return 'body';
    }
  }

  if (
    kind === 'expression' ||
    /(?:blink|wink|smile|happy|sad|angry|sorrow|fun|surprised|shock|blush|shy|cry|tear|pout|smug|tongue|blep|fang|pupil|eye|brow|mouth|cheek|fcl_|mth_|eyelid|iris|vrc\.blink|jito|emote|expression|表情|笑顔|怒り|悲しみ|驚き|照れ|赤面|ウィンク|ジト目|泣き|舌|瞳|ハイライト|眉|まばたき)/i.test(
      rawName
    )
  ) {
    return 'expressions';
  }
  if (
    /(?:shirt|\btop\b|\btops\b|blouse|sweater|hoodie|jacket|coat|skirt|pants|shorts|jeans|dress|kimono|yukata|hakama|uniform|swim|socks|kneesocks|thighhigh|stocking|tights|shoe|boot|heel|sandal|slipper|glove|sleeve|belt|apron|corset|vest|outfit|costume|cloth|garment|cardigan|necktie|\btie\b|scarf|cape|cloak|cuff|lace|bodysuit|blazer|leotard|collar|camisole|parka|overcoat|legwarmer|衣装|服|制服|ワンピ|スカート|ズボン|靴|ブーツ|ソックス|ニーソ|タイツ|手袋|コート|ジャケット|パーカー|シャツ|エプロン|着物|浴衣)/i.test(
      rawName
    )
  ) {
    return 'outfits';
  }
  if (
    /(?:hair|bang|ponytail|twin|ahoge|braid|\bbun\b|hat|\bcap\b|beret|beanie|helmet|headband|hairpin|headset|headphone|crown|tiara|halo|wig|maegami|ushiro|yoko|kami|kemono_?ear|cat_?ear|fox_?ear|bunny_?ear|rabbit_?ear|wolf_?ear|horn|髪|ヘア|ツインテ|ポニテ|前髪|後髪|アホ毛|ウィッグ|帽子|カチューシャ|ケモ耳|耳|角)/i.test(
      rawName
    )
  ) {
    return 'hair';
  }
  if (
    /(?:wing|tail|choker|necklace|\bring\b|bracelet|anklet|earring|piercing|glasses|goggles|sunglasses|mask|monocle|bag|backpack|purse|plush|prop|sword|katana|wand|staff|gun|phone|umbrella|fan|bell|feather|ribbon|\bbow\b|accessory|acc_|尻尾|しっぽ|羽|翼|眼鏡|メガネ|サングラス|マスク|ネックレス|チョーカー|指輪|バッグ|鞄|剣|武器|小物|アクセ|リボン)/i.test(
      rawName
    )
  ) {
    return 'accessories';
  }
  return 'body';
}

// Lightweight 8-bit RGB/RGBA PSD decoder (Raw & PackBits RLE) for Booth/VRChat UnityPackages
function decodePsdToCanvas(
  buf: ArrayBuffer,
  maxDim: number
): HTMLCanvasElement | null {
  try {
    const view = new DataView(buf);
    const bytes = new Uint8Array(buf);
    if (buf.byteLength < 32) return null;
    // '8BPS'
    if (
      bytes[0] !== 0x38 ||
      bytes[1] !== 0x42 ||
      bytes[2] !== 0x50 ||
      bytes[3] !== 0x53
    ) {
      return null;
    }
    const version = view.getUint16(4, false);
    if (version !== 1) return null;
    const channels = view.getUint16(12, false);
    const height = view.getUint32(14, false);
    const width = view.getUint32(18, false);
    const depth = view.getUint16(22, false);
    const colorMode = view.getUint16(24, false);
    if (depth !== 8 || colorMode !== 3 || channels < 3) return null;
    if (width === 0 || height === 0 || width > 8192 || height > 8192) return null;

    let offset = 26;
    const colorModeLen = view.getUint32(offset, false);
    offset += 4 + colorModeLen;
    const imageResLen = view.getUint32(offset, false);
    offset += 4 + imageResLen;
    const layerMaskLen = view.getUint32(offset, false);
    offset += 4 + layerMaskLen;

    if (offset + 2 > buf.byteLength) return null;
    const compression = view.getUint16(offset, false);
    offset += 2;

    const pixelCount = width * height;
    const usedChannels = Math.min(channels, 4);
    const planeData = new Uint8Array(usedChannels * pixelCount);

    if (compression === 0) {
      for (let c = 0; c < usedChannels; c++) {
        const srcStart = offset + c * pixelCount;
        if (srcStart + pixelCount > bytes.length) return null;
        planeData.set(
          bytes.subarray(srcStart, srcStart + pixelCount),
          c * pixelCount
        );
      }
    } else if (compression === 1) {
      // PackBits RLE: byte counts table = channels * height * 2 bytes
      const byteCountsOffset = offset;
      offset += channels * height * 2;
      for (let c = 0; c < channels; c++) {
        let dst = c * pixelCount;
        for (let y = 0; y < height; y++) {
          const lineBytes = view.getUint16(
            byteCountsOffset + (c * height + y) * 2,
            false
          );
          if (c < usedChannels) {
            let src = offset;
            const srcEnd = offset + lineBytes;
            while (src < srcEnd && dst < (c + 1) * pixelCount) {
              const header = (bytes[src++] << 24) >> 24;
              if (header >= 0) {
                const count = header + 1;
                for (let k = 0; k < count && src < srcEnd; k++) {
                  planeData[dst++] = bytes[src++];
                }
              } else if (header !== -128) {
                const count = 1 - header;
                const val = bytes[src++];
                for (let k = 0; k < count; k++) {
                  planeData[dst++] = val;
                }
              }
            }
          }
          offset += lineBytes;
        }
      }
    } else {
      return null;
    }

    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = width;
    fullCanvas.height = height;
    const fullCtx = fullCanvas.getContext('2d');
    if (!fullCtx) return null;
    const imgData = fullCtx.createImageData(width, height);
    const out = imgData.data;

    for (let i = 0; i < pixelCount; i++) {
      out[i * 4] = planeData[i];
      out[i * 4 + 1] = planeData[pixelCount + i];
      out[i * 4 + 2] = planeData[pixelCount * 2 + i];
      out[i * 4 + 3] = usedChannels >= 4 ? planeData[pixelCount * 3 + i] : 255;
    }
    fullCtx.putImageData(imgData, 0, 0);

    if (width <= maxDim && height <= maxDim) {
      return fullCanvas;
    }

    const scale = maxDim / Math.max(width, height);
    const nw = Math.max(16, Math.round(width * scale));
    const nh = Math.max(16, Math.round(height * scale));
    const scaled = document.createElement('canvas');
    scaled.width = nw;
    scaled.height = nh;
    const sCtx = scaled.getContext('2d');
    if (!sCtx) return fullCanvas;
    sCtx.drawImage(fullCanvas, 0, 0, nw, nh);
    return scaled;
  } catch {
    return null;
  }
}

function pixelsToCanvasTexture(
  data: Uint8Array | Uint8ClampedArray,
  w: number,
  h: number,
  maxDim: number,
  flipY: boolean
): THREE.CanvasTexture {
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = w;
  srcCanvas.height = h;
  const srcCtx = srcCanvas.getContext('2d')!;
  const imgData = srcCtx.createImageData(w, h);
  imgData.data.set(data);
  srcCtx.putImageData(imgData, 0, 0);

  let finalCanvas = srcCanvas;
  if (w > maxDim || h > maxDim) {
    const scale = maxDim / Math.max(w, h);
    const nw = Math.max(16, Math.round(w * scale));
    const nh = Math.max(16, Math.round(h * scale));
    finalCanvas = document.createElement('canvas');
    finalCanvas.width = nw;
    finalCanvas.height = nh;
    const dstCtx = finalCanvas.getContext('2d')!;
    dstCtx.drawImage(srcCanvas, 0, 0, nw, nh);
  }

  const tex = new THREE.CanvasTexture(finalCanvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = flipY;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// Safely downscales standard Image/Canvas/ImageBitmap textures (never mutates a DataTexture into Canvas!)
function downscaleStandardTextureInPlace(
  tex: THREE.Texture,
  maxDim = 1024
): void {
  if ((tex as THREE.DataTexture).isDataTexture) return;
  const img = tex.image as
    | HTMLImageElement
    | HTMLCanvasElement
    | ImageBitmap
    | { width?: number; height?: number }
    | undefined;
  if (!img) return;
  const w = img.width ?? 0;
  const h = img.height ?? 0;
  if (w <= maxDim && h <= maxDim) return;
  if (w === 0 || h === 0) return;

  const scale = maxDim / Math.max(w, h);
  const nw = Math.max(16, Math.round(w * scale));
  const nh = Math.max(16, Math.round(h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = nw;
  canvas.height = nh;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.drawImage(img as CanvasImageSource, 0, 0, nw, nh);
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) {
    img.close();
  }

  tex.image = canvas;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
}

async function decodeTextureFromAux(
  key: string,
  buf: ArrayBuffer,
  tgaLoader: TGALoader,
  maxDim: number,
  flipY = true
): Promise<THREE.Texture | null> {
  const lower = key.toLowerCase();
  if (lower.endsWith('.tga')) {
    const tgaData = tgaLoader.parse(buf);
    if (!tgaData.data || !tgaData.width || !tgaData.height) return null;
    return pixelsToCanvasTexture(
      tgaData.data as Uint8Array,
      tgaData.width,
      tgaData.height,
      maxDim,
      flipY
    );
  }
  if (lower.endsWith('.psd')) {
    const psdCanvas = decodePsdToCanvas(buf, maxDim);
    if (!psdCanvas) return null;
    const tex = new THREE.CanvasTexture(psdCanvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = flipY;
    tex.generateMipmaps = true;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    return tex;
  }

  // Fast off-main-thread hardware image decode via createImageBitmap
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(new Blob([buf]), {
        imageOrientation: flipY ? 'flipY' : 'from-image',
      });
      const w = bitmap.width;
      const h = bitmap.height;
      if (w > 0 && h > 0) {
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const nw = Math.max(16, Math.round(w * scale));
        const nh = Math.max(16, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = nw;
        canvas.height = nh;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, nw, nh);
          bitmap.close();
          const tex = new THREE.CanvasTexture(canvas);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = false; // already oriented in createImageBitmap
          tex.generateMipmaps = true;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.needsUpdate = true;
          return tex;
        }
        bitmap.close();
      }
    } catch {
      // Fall back to standard TextureLoader below
    }
  }

  const blobUrl = URL.createObjectURL(new Blob([buf]));
  return new Promise((resolve) => {
    new THREE.TextureLoader().load(
      blobUrl,
      (tex) => {
        URL.revokeObjectURL(blobUrl);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.flipY = flipY;
        downscaleStandardTextureInPlace(tex, maxDim);
        tex.needsUpdate = true;
        resolve(tex);
      },
      undefined,
      () => {
        URL.revokeObjectURL(blobUrl);
        resolve(null);
      }
    );
  });
}

function isUtilityMeshName(name: string): boolean {
  return /^(collider|bounds|raycast|gizmo|armature|__proxy|shadowplane)/i.test(
    name.trim()
  );
}

function isHierarchyVisible(obj: THREE.Object3D, stopAt?: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (!cur.visible) return false;
    if (cur === stopAt) break;
    cur = cur.parent;
  }
  return true;
}

function computeCharacterMeshBox(
  root: THREE.Object3D,
  visibleOnly: boolean
): THREE.Box3 {
  root.updateMatrixWorld(true);
  const out = new THREE.Box3();
  const tmpBox = new THREE.Box3();
  const addMeshes = (requireVisible: boolean) => {
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh)) return;
      if (isUtilityMeshName(obj.name || '')) return;
      if (requireVisible && !isHierarchyVisible(obj, root)) return;
      const geom = obj.geometry;
      if (!geom?.attributes?.position || geom.attributes.position.count === 0) return;
      if (obj instanceof THREE.SkinnedMesh) {
        obj.skeleton?.update();
        obj.computeBoundingBox();
        if (obj.boundingBox) {
          tmpBox.copy(obj.boundingBox).applyMatrix4(obj.matrixWorld);
          out.union(tmpBox);
          return;
        }
      }
      if (!geom.boundingBox) geom.computeBoundingBox();
      if (geom.boundingBox) {
        tmpBox.copy(geom.boundingBox).applyMatrix4(obj.matrixWorld);
        out.union(tmpBox);
      }
    });
  };
  addMeshes(visibleOnly);
  if (out.isEmpty() && visibleOnly) {
    addMeshes(false);
  }
  if (out.isEmpty()) {
    out.setFromObject(root);
  }
  return out;
}

function normalizePrimaryFbxScale(fbxGroup: THREE.Group): void {
  fbxGroup.updateMatrixWorld(true);
  const box = computeCharacterMeshBox(fbxGroup, false);
  const size = box.getSize(new THREE.Vector3());
  if (!isFinite(size.y) || size.y <= 0.001) return;
  if (size.y > 40 && size.y < 300) {
    // Standard cm-exported FBX: keep exact 1:1 cm->m ratio so separate Body & Head FBXs match!
    fbxGroup.scale.setScalar(0.01);
  } else if (size.y > 2.4 || size.y < 0.4) {
    fbxGroup.scale.setScalar(1.58 / size.y);
  }
  fbxGroup.updateMatrixWorld(true);
}

function scoreHumanoidSkeleton(
  root: THREE.Group,
  vrm: VRM | null,
  partName = '',
  isPreferredBase = false
): number {
  let meshCount = 0;
  let vertCount = 0;
  let hasBodyMeshName = false;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const vc = obj.geometry?.attributes?.position?.count ?? 0;
      if (vc > 0) {
        meshCount++;
        vertCount += vc;
        if (
          /^(?:body|base(?:_?body)?|female_?body|male_?body|avatar_?body|torso|skin)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(
            obj.name || ''
          )
        ) {
          hasBodyMeshName = true;
        }
      }
    }
  });

  // Never allow meshless animation/armature helper FBXs to become the primary avatar
  if (meshCount === 0 || vertCount === 0) return -1;
  if (vrm) return 100_000;

  let totalBones = 0;
  const seen = new Set<string>();
  root.traverse((obj) => {
    if ((obj as THREE.Bone).isBone || obj.type === 'Bone') {
      const k = normalizeBoneKey(obj.name);
      if (
        /^(?:hips|spine|chest|upperchest|neck|head|leftupperarm|rightupperarm|leftarm|rightarm|leftlowerarm|rightlowerarm|leftupperleg|rightupperleg|leftlowerleg|rightlowerleg|leftleg|rightleg)$/.test(
          k
        )
      ) {
        seen.add(k);
      }
      totalBones++;
    }
  });

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const isFullBodyHeight =
    isFinite(size.y) &&
    ((size.y >= 0.9 && size.y <= 2.4) || (size.y >= 90 && size.y <= 240));

  let score = seen.size * 100;
  if (hasBodyMeshName || isBaseBodyAssetPath(partName)) score += 120;
  if (isAddonAssetPath(partName) && !isBaseBodyAssetPath(partName)) score -= 80;
  if (isFullBodyHeight) score += 40;
  if (isPreferredBase) score += 20;
  // Tiny tie-breaker only so extra dress/hair bones never outrank the core Body skeleton
  score += Math.min(2, totalBones * 0.001);
  return score;
}

async function parseSingleSubModel(
  format: ImportedModelFormat,
  data: ArrayBuffer,
  manager: THREE.LoadingManager,
  isPrimary = true
): Promise<{ root: THREE.Group; vrm: VRM | null; format: ImportedModelFormat }> {
  await yieldToMain();
  if (format === 'fbx') {
    const loader = new FBXLoader(manager);
    const fbxGroup = loader.parse(data, '');
    fbxGroup.updateMatrixWorld(true);
    if (isPrimary) {
      normalizePrimaryFbxScale(fbxGroup);
    }
    return { root: fbxGroup, vrm: null, format };
  }

  const loader = new GLTFLoader(manager);
  loader.register((parser) => new VRMLoaderPlugin(parser));
  const gltf = await new Promise<{
    scene: THREE.Group;
    userData: { vrm?: VRM };
  }>((resolve, reject) => {
    loader.parse(
      data,
      '',
      (res) =>
        resolve(
          res as unknown as { scene: THREE.Group; userData: { vrm?: VRM } }
        ),
      reject
    );
  });

  const vrm = gltf.userData.vrm ?? null;
  if (vrm) {
    VRMUtils.rotateVRM0(vrm);
    return { root: vrm.scene, vrm, format };
  }
  return { root: gltf.scene, vrm: null, format };
}

function normalizeBoneKey(name: string): string {
  let clean = name
    .replace(/^.*[|:]/, '')
    .replace(/^(?:mixamorig|bip0*\d+\s*|def-|j_bip_c_|j_sec_c_)/i, '')
    .replace(/^j_bip_l_/i, 'left')
    .replace(/^j_bip_r_/i, 'right')
    .replace(/\.\d{3}$/, '')
    .trim();

  // Canonicalize Blender/Maya/Unity L/R suffixes & prefixes so Hand.L == Hand_L == LeftHand
  if (/[._-]l$/i.test(clean)) {
    clean = 'left' + clean.replace(/[._-]l$/i, '');
  } else if (/[._-]r$/i.test(clean)) {
    clean = 'right' + clean.replace(/[._-]r$/i, '');
  } else if (/^l[._-]/i.test(clean)) {
    clean = 'left' + clean.slice(2);
  } else if (/^r[._-]/i.test(clean)) {
    clean = 'right' + clean.slice(2);
  }

  let key = clean.toLowerCase().replace(/[\s_.-]+/g, '');
  // Standard VRChat/Humanoid/MMD/Blender aliases
  key = key
    .replace(/pelvis/, 'hips')
    .replace(/upleg|thigh/, 'upperleg')
    .replace(/lowerleg|shin|calf/, 'lowerleg')
    .replace(/forearm/, 'lowerarm')
    .replace(/clavicle/, 'shoulder')
    .replace(/spine1/, 'chest')
    .replace(/spine2/, 'upperchest')
    .replace(/wrist/, 'hand')
    .replace(/ankle/, 'foot');
  return key;
}

const CANONICAL_HUMANOID_KEY_RE =
  /^(?:hips|spine|chest|upperchest|neck|head|leftshoulder|rightshoulder|leftupperarm|rightupperarm|leftarm|rightarm|leftlowerarm|rightlowerarm|lefthand|righthand|leftupperleg|rightupperleg|leftlowerleg|rightlowerleg|leftleg|rightleg|leftfoot|rightfoot|lefttoes|righttoes|lefteye|righteye|jaw|(?:left|right)(?:thumb|index|middle|ring|pinky|little).*)$/;

function isCanonicalHumanoidBoneKey(normKey: string): boolean {
  return CANONICAL_HUMANOID_KEY_RE.test(normKey);
}

function buildBoneLookup(root: THREE.Group): Map<string, THREE.Bone> {
  const map = new Map<string, THREE.Bone>();
  root.traverse((obj) => {
    if ((obj as THREE.Bone).isBone) {
      const exact = obj.name;
      const lower = obj.name.toLowerCase();
      const norm = normalizeBoneKey(obj.name);
      if (!map.has(exact)) map.set(exact, obj as THREE.Bone);
      if (!map.has(lower)) map.set(lower, obj as THREE.Bone);
      if (norm && !map.has(norm)) map.set(norm, obj as THREE.Bone);
    }
  });
  return map;
}

const BONE_ALIAS_FALLBACKS: Record<string, string> = {
  leftarm: 'leftupperarm',
  rightarm: 'rightupperarm',
  leftupperarm: 'leftarm',
  rightupperarm: 'rightarm',
  leftleg: 'leftlowerleg',
  rightleg: 'rightlowerleg',
  leftlowerleg: 'leftleg',
  rightlowerleg: 'rightleg',
};

function findPrimaryBone(
  primaryBones: Map<string, THREE.Bone>,
  name: string
): THREE.Bone | undefined {
  const norm = normalizeBoneKey(name);
  const direct =
    primaryBones.get(name) ??
    primaryBones.get(name.toLowerCase()) ??
    (norm ? primaryBones.get(norm) : undefined);
  if (direct) return direct;
  const alias = norm ? BONE_ALIAS_FALLBACKS[norm] : undefined;
  return alias ? primaryBones.get(alias) : undefined;
}

function findLandmarkBone(
  root: THREE.Group,
  pattern: RegExp,
  exclude?: RegExp
): THREE.Bone | null {
  let found: THREE.Bone | null = null;
  root.traverse((obj) => {
    if (
      !found &&
      (obj as THREE.Bone).isBone &&
      pattern.test(obj.name) &&
      (!exclude || !exclude.test(obj.name))
    ) {
      found = obj as THREE.Bone;
    }
  });
  return found;
}

function computeSkeletonBasis(
  pairs: { prim: THREE.Bone; extra: THREE.Bone }[],
  side: 'prim' | 'extra'
): THREE.Matrix4 | null {
  const findPairPos = (re: RegExp): THREE.Vector3 | null => {
    const hit = pairs.find((p) => re.test(normalizeBoneKey(p.prim.name)))?.[side];
    return hit ? hit.getWorldPosition(new THREE.Vector3()) : null;
  };
  const avgPositions = (a: THREE.Vector3 | null, b: THREE.Vector3 | null) =>
    a && b ? a.clone().add(b).multiplyScalar(0.5) : null;

  const pHips = findPairPos(/^hips$/);
  const pNeck = findPairPos(/^neck$/);
  const pHead = findPairPos(/^head$/);
  const pChest = findPairPos(/^(?:upperchest|chest|spine)$/);
  const pLeftArm = findPairPos(/^left(?:upperarm|arm|shoulder)$/);
  const pRightArm = findPairPos(/^right(?:upperarm|arm|shoulder)$/);
  const pLeftLeg = findPairPos(/^leftupperleg$/);
  const pRightLeg = findPairPos(/^rightupperleg$/);
  const pLeftFoot = findPairPos(/^left(?:foot|lowerleg|leg)$/);
  const pRightFoot = findPairPos(/^right(?:foot|lowerleg|leg)$/);
  const pLeftEye = findPairPos(/^lefteye$/);
  const pRightEye = findPairPos(/^righteye$/);

  let pBottom =
    pHips ??
    avgPositions(pLeftLeg, pRightLeg) ??
    avgPositions(pLeftFoot, pRightFoot) ??
    pNeck;
  let pTop =
    pHead ??
    pNeck ??
    pChest ??
    avgPositions(pLeftEye, pRightEye) ??
    pHips ??
    avgPositions(pLeftLeg, pRightLeg);

  let pLeft = pLeftArm ?? pLeftLeg ?? pLeftFoot ?? pLeftEye;
  let pRight = pRightArm ?? pRightLeg ?? pRightFoot ?? pRightEye;

  // Handle Head-only (Neck + Head + Eyes) or Leg/Shoes-only rigs cleanly
  if (pBottom && pTop && pBottom.distanceToSquared(pTop) < 1e-4) {
    const eyeMid = avgPositions(pLeftEye, pRightEye);
    if (eyeMid && pNeck) {
      pBottom = pNeck;
      pTop = eyeMid;
    } else if (pNeck && pHead) {
      pBottom = pNeck;
      pTop = pHead;
    }
  }

  if (!pBottom || !pTop || !pLeft || !pRight) return null;

  const xAxis = pRight.clone().sub(pLeft);
  const yAxis = pTop.clone().sub(pBottom);
  if (xAxis.lengthSq() < 1e-4 || yAxis.lengthSq() < 1e-4) return null;
  xAxis.normalize();
  yAxis.normalize();

  const zAxis = new THREE.Vector3().crossVectors(xAxis, yAxis);
  if (zAxis.lengthSq() < 1e-4) return null;
  zAxis.normalize();
  yAxis.crossVectors(zAxis, xAxis).normalize();

  return new THREE.Matrix4().makeBasis(xAxis, yAxis, zAxis);
}

function isDescendantOf(node: THREE.Object3D, ancestor: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parent;
  }
  return false;
}

function safeAttach(parent: THREE.Object3D, child: THREE.Object3D): void {
  if (!parent || !child || parent === child || isDescendantOf(parent, child)) {
    return;
  }
  parent.attach(child);
}

function safeInvertMatrix(src: THREE.Matrix4, out = new THREE.Matrix4()): THREE.Matrix4 | null {
  if (Math.abs(src.determinant()) <= 1e-12) return null;
  out.copy(src).invert();
  const te = out.elements;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(te[i])) return null;
  }
  return out;
}

function attachExtraModelToPrimary(
  primaryRoot: THREE.Group,
  extraRoot: THREE.Group,
  extraName: string,
  basePrimaryBones?: Map<string, THREE.Bone>
): void {
  primaryRoot.updateMatrixWorld(true);
  extraRoot.updateMatrixWorld(true);
  const oldExtraWorldMat = extraRoot.matrixWorld.clone();

  const primaryMeshes: {
    normName: string;
    vertCount: number;
    box: THREE.Box3;
    center: THREE.Vector3;
    size: THREE.Vector3;
  }[] = [];
  const primaryMeshNames = new Set<string>();
  const primaryMeshVertCounts = new Map<string, number>();
  const primTmpBox = new THREE.Box3();
  let primaryHasBodyRegionMesh = false;
  let primaryHasHeadRegionMesh = false;
  primaryRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const vc = obj.geometry?.attributes?.position?.count ?? 0;
      const nk = obj.name ? normalizeMatKey(obj.name) : '';
      if (nk) {
        primaryMeshNames.add(nk);
        if (vc > 0) primaryMeshVertCounts.set(nk, vc);
      }
      if (vc > 0) {
        obj.geometry.computeBoundingBox();
        if (obj.geometry.boundingBox) {
          primTmpBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
          const center = primTmpBox.getCenter(new THREE.Vector3());
          const size = primTmpBox.getSize(new THREE.Vector3());
          primaryMeshes.push({
            normName: nk,
            vertCount: vc,
            box: primTmpBox.clone(),
            center,
            size,
          });
          if (/^(?:body|base(?:_?body)?|female_?body|male_?body|avatar_?body|torso|skin)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(obj.name || '') || size.y > 0.75) {
            primaryHasBodyRegionMesh = true;
          }
          if (/^(?:head|face)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(obj.name || '')) {
            primaryHasHeadRegionMesh = true;
          }
        }
      }
    }
  });

  // Check if extraRoot is a duplicate full avatar body rather than an outfit/head add-on
  let extraSignificantMeshes = 0;
  let duplicateMeshCount = 0;
  let extraUniqueClothingMeshes = 0;
  const tmpExtraBox = new THREE.Box3();
  const tmpExtraCenter = new THREE.Vector3();
  const tmpExtraSize = new THREE.Vector3();
  extraRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const vc = obj.geometry?.attributes?.position?.count ?? 0;
      if (vc < 12) return;
      extraSignificantMeshes++;
      const nk = obj.name ? normalizeMatKey(obj.name) : '';
      const primVc = nk ? primaryMeshVertCounts.get(nk) : undefined;
      let matched = primVc !== undefined && Math.abs(primVc - vc) <= 4;
      if (!matched && obj.geometry.boundingBox) {
        tmpExtraBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
        tmpExtraBox.getCenter(tmpExtraCenter);
        tmpExtraBox.getSize(tmpExtraSize);
        matched = primaryMeshes.some(
          (pm) =>
            Math.abs(pm.vertCount - vc) <= 4 &&
            pm.center.distanceTo(tmpExtraCenter) < 0.25 &&
            Math.abs(pm.size.y - tmpExtraSize.y) <= Math.max(0.08, pm.size.y * 0.25)
        );
      }
      if (matched) {
        duplicateMeshCount++;
      } else if (isAddonAssetPath(obj.name || '')) {
        extraUniqueClothingMeshes++;
      }
    }
  });
  const isDuplicateAvatarVariant =
    extraSignificantMeshes >= 1 &&
    (duplicateMeshCount === extraSignificantMeshes ||
      (duplicateMeshCount / extraSignificantMeshes >= 0.6 && extraUniqueClothingMeshes === 0));

  // If the entire extra model is just another copy/variant of the primary avatar, skip merging completely so it never overlaps!
  if (isDuplicateAvatarVariant) {
    return;
  }

  const primaryBones = basePrimaryBones ?? buildBoneLookup(primaryRoot);
  const primaryHips =
    findLandmarkBone(primaryRoot, /hips|pelvis/i) ?? primaryRoot;
  const primaryHead =
    findLandmarkBone(primaryRoot, /^(mixamorig:)?head$/i) ?? primaryHips;

  const rawMatchedPairs: { prim: THREE.Bone; extra: THREE.Bone }[] = [];
  extraRoot.traverse((obj) => {
    if ((obj as THREE.Bone).isBone) {
      const prim = findPrimaryBone(primaryBones, obj.name);
      if (prim) {
        rawMatchedPairs.push({ prim, extra: obj as THREE.Bone });
      }
    }
  });

  // Keep canonical humanoid bones guaranteed, plus secondary physbones initially
  let matchedPairs = rawMatchedPairs.filter((p) =>
    isCanonicalHumanoidBoneKey(normalizeBoneKey(p.prim.name))
  );
  if (matchedPairs.length === 0) {
    matchedPairs = rawMatchedPairs;
  }

  // Detect whether extraRoot is a head/hair/face add-on so we anchor onto Head when appropriate
  let hasHeadLikeMesh = false;
  let hasLowerBodyMesh = false;
  extraRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const mn = obj.name || '';
      if (/head|face|hair|bang|wig|eye|brow|lash|hat|ear|horn|glass/i.test(mn)) {
        hasHeadLikeMesh = true;
      }
      if (/body|torso|leg|thigh|foot|shoe|boot|pant|short|skirt|dress|underwear|bikini/i.test(mn)) {
        hasLowerBodyMesh = true;
      }
    }
  });
  const isHeadAddon = hasHeadLikeMesh && !hasLowerBodyMesh;

  // 1) Align extraRoot scale, character-basis orientation & anchor position 1:1
  if (matchedPairs.length >= 2) {
    // Prioritize canonical landmarks so finger/hair bone floods don't push torso/head landmarks past sample limit
    const spanSample = [
      ...matchedPairs.filter((p) =>
        isCanonicalHumanoidBoneKey(normalizeBoneKey(p.prim.name))
      ),
      ...matchedPairs.filter(
        (p) => !isCanonicalHumanoidBoneKey(normalizeBoneKey(p.prim.name))
      ),
    ].slice(0, 48);

    let bestSpanPrim = 0;
    let bestSpanExtra = 0;
    const pA = new THREE.Vector3();
    const pB = new THREE.Vector3();
    const eA = new THREE.Vector3();
    const eB = new THREE.Vector3();

    for (let i = 0; i < spanSample.length; i++) {
      for (let j = i + 1; j < spanSample.length; j++) {
        spanSample[i].prim.getWorldPosition(pA);
        spanSample[j].prim.getWorldPosition(pB);
        spanSample[i].extra.getWorldPosition(eA);
        spanSample[j].extra.getWorldPosition(eB);
        const dp = pA.distanceTo(pB);
        const de = eA.distanceTo(eB);
        if (de > 0.005 && dp > bestSpanPrim) {
          bestSpanPrim = dp;
          bestSpanExtra = de;
        }
      }
    }

    if (bestSpanExtra > 0.005 && bestSpanPrim > 0.01) {
      const ratio = bestSpanPrim / bestSpanExtra;
      // Only rescale for clear unit mismatch (cm vs m) or a substantial torso/head/limb span
      if (Math.abs(ratio - 1) > 0.015 && (ratio > 5 || ratio < 0.2 || bestSpanPrim > 0.06)) {
        extraRoot.scale.multiplyScalar(ratio);
        extraRoot.updateMatrixWorld(true);
      }
    }

    const primBasis = computeSkeletonBasis(matchedPairs, 'prim');
    const extraBasis = computeSkeletonBasis(matchedPairs, 'extra');
    if (primBasis && extraBasis) {
      const rotMat = primBasis.clone().multiply(extraBasis.clone().transpose());
      const rotDelta = new THREE.Quaternion().setFromRotationMatrix(rotMat);
      if (2 * Math.acos(Math.min(1, Math.abs(rotDelta.w))) > 0.04) {
        extraRoot.quaternion.premultiply(rotDelta);
        extraRoot.updateMatrixWorld(true);
      }
    } else {
      const rotAnchor =
        (isHeadAddon
          ? matchedPairs.find((p) => /^head$/i.test(normalizeBoneKey(p.prim.name)))
          : undefined) ??
        matchedPairs.find((p) => /hips|pelvis/i.test(p.prim.name)) ??
        matchedPairs.find((p) => /spine|chest/i.test(p.prim.name)) ??
        matchedPairs[0];
      const primQ = new THREE.Quaternion();
      const extraQ = new THREE.Quaternion();
      rotAnchor.prim.getWorldQuaternion(primQ);
      rotAnchor.extra.getWorldQuaternion(extraQ);
      const rotDelta = primQ.clone().multiply(extraQ.clone().invert());
      const angle = 2 * Math.acos(Math.min(1, Math.abs(rotDelta.w)));
      // For two-bone small chains (e.g. Neck + Head), align rotation cleanly
      if (angle > 0.08 && (matchedPairs.length <= 2 || angle < 1.8)) {
        extraRoot.quaternion.premultiply(rotDelta);
        extraRoot.updateMatrixWorld(true);
      }
    }

    const anchor =
      (isHeadAddon
        ? matchedPairs.find((p) => /^head$/i.test(normalizeBoneKey(p.prim.name)))
        : undefined) ??
      matchedPairs.find((p) => /hips|pelvis/i.test(p.prim.name)) ??
      matchedPairs.find((p) => /spine|chest/i.test(p.prim.name)) ??
      matchedPairs[0];
    const primP = new THREE.Vector3();
    const extraP = new THREE.Vector3();
    anchor.prim.getWorldPosition(primP);
    anchor.extra.getWorldPosition(extraP);
    extraRoot.position.add(primP.sub(extraP));
    extraRoot.updateMatrixWorld(true);
  } else if (matchedPairs.length === 1) {
    // Single-bone add-on (e.g. Hair.fbx / Head.fbx / Glasses sharing only Head bone): normalize cm->m reliably
    const anchor = matchedPairs[0];
    const extraBox = new THREE.Box3().setFromObject(extraRoot);
    const extraSize = extraBox.getSize(new THREE.Vector3());
    const extraCenter = extraBox.getCenter(new THREE.Vector3());
    const extraBoneWorld = anchor.extra.getWorldPosition(new THREE.Vector3());
    if (
      (isFinite(extraSize.y) && extraSize.y > 2.5) ||
      extraCenter.length() > 3 ||
      extraBoneWorld.length() > 3
    ) {
      extraRoot.scale.multiplyScalar(0.01);
      extraRoot.updateMatrixWorld(true);
    } else if (
      isFinite(extraSize.y) &&
      extraSize.y > 0 &&
      extraSize.y < 0.015 &&
      extraCenter.length() < 0.05
    ) {
      extraRoot.scale.multiplyScalar(100);
      extraRoot.updateMatrixWorld(true);
    }

    // Compare directional axis if possible, otherwise orient via bone forward/world rotation
    const primQ = new THREE.Quaternion();
    const extraQ = new THREE.Quaternion();
    anchor.prim.getWorldQuaternion(primQ);
    anchor.extra.getWorldQuaternion(extraQ);
    const rotDelta = primQ.clone().multiply(extraQ.clone().invert());
    if (2 * Math.acos(Math.min(1, Math.abs(rotDelta.w))) > 0.04) {
      extraRoot.quaternion.premultiply(rotDelta);
      extraRoot.updateMatrixWorld(true);
    }
    const primP = new THREE.Vector3();
    const extraP = new THREE.Vector3();
    anchor.prim.getWorldPosition(primP);
    anchor.extra.getWorldPosition(extraP);
    extraRoot.position.add(primP.sub(extraP));
    extraRoot.updateMatrixWorld(true);
  } else {
    // Rigid prop/hair/hat with zero matched bones
    const extraBox = new THREE.Box3().setFromObject(extraRoot);
    const extraSize = extraBox.getSize(new THREE.Vector3());
    const extraCenter = extraBox.getCenter(new THREE.Vector3());
    if (
      (isFinite(extraSize.y) && extraSize.y > 2.5) ||
      extraCenter.length() > 3
    ) {
      extraRoot.scale.multiplyScalar(0.01);
      extraRoot.updateMatrixWorld(true);
    }
    const scaledBox = new THREE.Box3().setFromObject(extraRoot);
    const scaledCenter = scaledBox.getCenter(new THREE.Vector3());
    const headPos = primaryHead.getWorldPosition(new THREE.Vector3());
    // If rigid prop was exported centered around origin (0,0,0) instead of at avatar head height, anchor onto Head/Hips
    if (scaledCenter.length() < 0.35 && scaledBox.max.y < 0.55 && headPos.y > 0.8) {
      const targetAnchor = isHeadAddon
        ? primaryHead
        : primaryHips;
      const anchorPos = targetAnchor.getWorldPosition(new THREE.Vector3());
      extraRoot.position.add(anchorPos.sub(scaledCenter));
      extraRoot.updateMatrixWorld(true);
    }
  }

  // Filter matched secondary non-humanoid bones: only keep shared secondary bones that actually align near primary's position
  const activeMatchedExtraToPrim = new Map<THREE.Bone, THREE.Bone>();
  const pCheck = new THREE.Vector3();
  const eCheck = new THREE.Vector3();
  for (const p of rawMatchedPairs) {
    const isCanon = isCanonicalHumanoidBoneKey(normalizeBoneKey(p.prim.name));
    if (isCanon) {
      if (!activeMatchedExtraToPrim.has(p.extra)) {
        activeMatchedExtraToPrim.set(p.extra, p.prim);
      }
    } else {
      p.prim.getWorldPosition(pCheck);
      p.extra.getWorldPosition(eCheck);
      if (pCheck.distanceTo(eCheck) < 0.25 && !activeMatchedExtraToPrim.has(p.extra)) {
        activeMatchedExtraToPrim.set(p.extra, p.prim);
      }
    }
  }

  // Keep every extra SkinnedMesh bindMatrix & boneInverses exact after extraRoot alignment
  const invOldExtra = safeInvertMatrix(oldExtraWorldMat);
  const deltaAlignMat = invOldExtra
    ? extraRoot.matrixWorld.clone().multiply(invOldExtra)
    : new THREE.Matrix4();
  const invDeltaAlignMat = safeInvertMatrix(deltaAlignMat) ?? new THREE.Matrix4();
  const adjustedSkels = new Set<THREE.Skeleton>();
  extraRoot.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) {
      obj.bindMatrix.premultiply(deltaAlignMat);
      const invBind = safeInvertMatrix(obj.bindMatrix);
      if (invBind) {
        obj.bindMatrixInverse.copy(invBind);
      }
      if (obj.skeleton && !adjustedSkels.has(obj.skeleton)) {
        adjustedSkels.add(obj.skeleton);
        obj.skeleton.boneInverses.forEach((inv) => {
          if (inv) inv.multiply(invDeltaAlignMat);
        });
      }
    }
  });

  // 2) Match limb/torso rest-pose angles (e.g. T-pose outfit -> A-pose avatar) and bake if needed!
  let poseBaked = false;
  const poseSegments: [RegExp, RegExp][] = [
    [/^hips$/, /^spine$/],
    [/^spine$/, /^chest$/],
    [/^chest$/, /^upperchest$/],
    [/^leftshoulder$/, /^(?:leftupperarm|leftarm)$/],
    [/^rightshoulder$/, /^(?:rightupperarm|rightarm)$/],
    [/^(?:leftupperarm|leftarm)$/, /^leftlowerarm$/],
    [/^(?:rightupperarm|rightarm)$/, /^rightlowerarm$/],
    [/^leftlowerarm$/, /^lefthand$/],
    [/^rightlowerarm$/, /^righthand$/],
    [/^leftupperleg$/, /^(?:leftlowerleg|leftleg)$/],
    [/^rightupperleg$/, /^(?:rightlowerleg|rightleg)$/],
    [/^(?:leftlowerleg|leftleg)$/, /^leftfoot$/],
    [/^(?:rightlowerleg|rightleg)$/, /^rightfoot$/],
  ];
  const p1 = new THREE.Vector3();
  const p2 = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const dPrim = new THREE.Vector3();
  const dExtra = new THREE.Vector3();
  const parentWQ = new THREE.Quaternion();
  const invParentWQ = new THREE.Quaternion();
  const segDelta = new THREE.Quaternion();
  const newWorldQ = new THREE.Quaternion();

  for (const [startRe, endRe] of poseSegments) {
    const segStart = matchedPairs.find((p) =>
      startRe.test(normalizeBoneKey(p.prim.name))
    );
    const segEnd = matchedPairs.find((p) =>
      endRe.test(normalizeBoneKey(p.prim.name))
    );
    if (!segStart || !segEnd) continue;

    segStart.prim.getWorldPosition(p1);
    segEnd.prim.getWorldPosition(p2);
    segStart.extra.getWorldPosition(e1);
    segEnd.extra.getWorldPosition(e2);
    dPrim.copy(p2).sub(p1);
    dExtra.copy(e2).sub(e1);
    if (dPrim.lengthSq() < 1e-4 || dExtra.lengthSq() < 1e-4) continue;
    dPrim.normalize();
    dExtra.normalize();

    const segAngle = dPrim.angleTo(dExtra);
    if (segAngle > 0.08 && segAngle < 1.45) {
      segDelta.setFromUnitVectors(dExtra, dPrim);
      segStart.extra.getWorldQuaternion(newWorldQ);
      newWorldQ.premultiply(segDelta);
      if (segStart.extra.parent) {
        segStart.extra.parent.getWorldQuaternion(parentWQ);
        invParentWQ.copy(parentWQ).invert();
        segStart.extra.quaternion.copy(invParentWQ).multiply(newWorldQ);
      } else {
        segStart.extra.quaternion.copy(newWorldQ);
      }
      extraRoot.updateMatrixWorld(true);
      poseBaked = true;
    }
  }

  const skinnedMeshes: THREE.SkinnedMesh[] = [];
  const rigidMeshes: { mesh: THREE.Mesh; targetParent: THREE.Object3D }[] = [];

  extraRoot.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh || obj instanceof THREE.Mesh) {
      const nk = obj.name ? normalizeMatKey(obj.name) : '';
      const vc = obj.geometry?.attributes?.position?.count ?? 0;
      const primVc = nk ? primaryMeshVertCounts.get(nk) : undefined;
      const isAnatomicalBase =
        /^(?:body|base(?:_?body)?|female_?body|male_?body|avatar_?body|mannequin|dummy_?body|face|head|hands?|arms?|legs?|feet|foot|toes?|fingers?|nails?|fingernails?|toenails?|ears?|lips?|nose|skin|torso|eyes?|eyeball(?:s)?|teeth|tongue|gums|eyelash(?:es)?|eyebrow(?:s)?|nipple(?:s)?|areola|cornea|tear(?:line)?)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(
          obj.name || ''
        );
      const isExactDuplicateMesh =
        primVc !== undefined &&
        vc > 0 &&
        Math.abs(primVc - vc) <= 4;

      // Also catch renamed/re-suffixed meshes whose vertex count AND post-alignment spatial bounds overlap primary!
      let isSpatialVertDuplicate = false;
      if (!isExactDuplicateMesh && vc >= 40) {
        if (!obj.geometry.boundingBox) obj.geometry.computeBoundingBox();
        if (obj.geometry.boundingBox) {
          tmpExtraBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
          tmpExtraBox.getCenter(tmpExtraCenter);
          tmpExtraBox.getSize(tmpExtraSize);
          isSpatialVertDuplicate = primaryMeshes.some(
            (pm) =>
              Math.abs(pm.vertCount - vc) <= 4 &&
              pm.center.distanceTo(tmpExtraCenter) < 0.18 &&
              Math.abs(pm.size.y - tmpExtraSize.y) <= Math.max(0.06, pm.size.y * 0.2)
          );
        }
      }

      const similarVertCount =
        primVc !== undefined &&
        vc > 0 &&
        Math.abs(primVc - vc) / Math.max(primVc, vc, 1) < 0.28;
      const isDuplicateBodyName =
        isAnatomicalBase &&
        ((primaryMeshNames.has(nk) &&
          (similarVertCount ||
            /^(?:body|base(?:_?body)?|torso|skin|mannequin|face|head|eyeball(?:s)?|eyes?)$/i.test(nk))) ||
          (primaryHasBodyRegionMesh &&
            /^(?:body|base(?:_?body)?|torso|skin|mannequin|dummy_?body)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(
              obj.name || ''
            )) ||
          (primaryHasHeadRegionMesh &&
            /^(?:head|face)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(obj.name || '')));
      if (isExactDuplicateMesh || isSpatialVertDuplicate || isDuplicateBodyName) {
        return;
      }

      if (obj instanceof THREE.SkinnedMesh) {
        skinnedMeshes.push(obj);
      } else {
        let targetParent: THREE.Object3D =
          /eye|iris|lash|brow|hair|hat|ear|horn|glass|head|face|teeth|tongue/i.test(
            obj.name
          )
            ? primaryHead
            : primaryHips;
        let cur: THREE.Object3D | null = obj.parent;
        while (cur && cur !== extraRoot) {
          if ((cur as THREE.Bone).isBone) {
            const matched = activeMatchedExtraToPrim.get(cur as THREE.Bone);
            targetParent = matched ?? cur;
            break;
          }
          cur = cur.parent;
        }
        rigidMeshes.push({ mesh: obj, targetParent });
      }
    }
  });

  // If outfit rest pose was adjusted to fit primary avatar, bake vertices directly into sm local space (AttachedBindMode) without losing custom normals!
  if (poseBaked) {
    const tmpSkinMat = new THREE.Matrix4();
    for (const sm of skinnedMeshes) {
      const geom = sm.geometry;
      const posAttr = geom?.attributes?.position;
      const skinIdxAttr = geom?.attributes?.skinIndex;
      const skinWtAttr = geom?.attributes?.skinWeight;
      const skel = sm.skeleton;
      if (!posAttr || !skel?.bones?.length || !skel.boneInverses?.length || !skinIdxAttr || !skinWtAttr) {
        continue;
      }

      sm.bindMode = THREE.AttachedBindMode;
      sm.updateMatrixWorld(true);
      skel.update();

      const numBones = skel.bones.length;
      const boneMats = new Array<Float32Array | null>(numBones);
      for (let b = 0; b < numBones; b++) {
        const boneObj = skel.bones[b];
        const boneInv = skel.boneInverses[b];
        if (!boneObj || !boneInv) {
          boneMats[b] = null;
          continue;
        }
        tmpSkinMat
          .copy(sm.bindMatrixInverse)
          .multiply(boneObj.matrixWorld)
          .multiply(boneInv)
          .multiply(sm.bindMatrix);
        boneMats[b] = new Float32Array(tmpSkinMat.elements);
      }

      const normAttr = geom.attributes?.normal;
      const morphPosAttrs = geom.morphAttributes?.position;
      const morphRel = Boolean(geom.morphTargetsRelative);
      const mBuf = new Float32Array(16);

      for (let v = 0; v < posAttr.count; v++) {
        const i0 = Math.round(skinIdxAttr.getX(v));
        const i1 = Math.round(skinIdxAttr.getY(v));
        const i2 = Math.round(skinIdxAttr.getZ(v));
        const i3 = Math.round(skinIdxAttr.getW(v));
        const w0 = skinWtAttr.getX(v);
        const w1 = skinWtAttr.getY(v);
        const w2 = skinWtAttr.getZ(v);
        const w3 = skinWtAttr.getW(v);

        mBuf.fill(0);
        let usedWeight = 0;
        const accum = (bi: number, wt: number) => {
          if (wt === 0 || bi < 0 || bi >= numBones) return;
          const bm = boneMats[bi];
          if (!bm) return;
          usedWeight += wt;
          for (let k = 0; k < 16; k++) mBuf[k] += bm[k] * wt;
        };
        accum(i0, w0);
        accum(i1, w1);
        accum(i2, w2);
        accum(i3, w3);
        if (Math.abs(usedWeight) < 1e-6) continue;

        const m0 = mBuf[0], m1 = mBuf[1], m2 = mBuf[2];
        const m4 = mBuf[4], m5 = mBuf[5], m6 = mBuf[6];
        const m8 = mBuf[8], m9 = mBuf[9], m10 = mBuf[10];
        const m12 = mBuf[12], m13 = mBuf[13], m14 = mBuf[14];

        if (morphPosAttrs && morphPosAttrs.length > 0) {
          for (let m = 0; m < morphPosAttrs.length; m++) {
            const mAttr = morphPosAttrs[m];
            if (!mAttr || v >= mAttr.count) continue;
            const mx = mAttr.getX(v);
            const my = mAttr.getY(v);
            const mz = mAttr.getZ(v);
            if (morphRel) {
              mAttr.setXYZ(
                v,
                m0 * mx + m4 * my + m8 * mz,
                m1 * mx + m5 * my + m9 * mz,
                m2 * mx + m6 * my + m10 * mz
              );
            } else {
              mAttr.setXYZ(
                v,
                m0 * mx + m4 * my + m8 * mz + m12,
                m1 * mx + m5 * my + m9 * mz + m13,
                m2 * mx + m6 * my + m10 * mz + m14
              );
            }
          }
        }

        const px = posAttr.getX(v);
        const py = posAttr.getY(v);
        const pz = posAttr.getZ(v);
        posAttr.setXYZ(
          v,
          m0 * px + m4 * py + m8 * pz + m12,
          m1 * px + m5 * py + m9 * pz + m13,
          m2 * px + m6 * py + m10 * pz + m14
        );

        if (normAttr && v < normAttr.count) {
          const nx = normAttr.getX(v);
          const ny = normAttr.getY(v);
          const nz = normAttr.getZ(v);
          const tx = m0 * nx + m4 * ny + m8 * nz;
          const ty = m1 * nx + m5 * ny + m9 * nz;
          const tz = m2 * nx + m6 * ny + m10 * nz;
          const nLen = Math.hypot(tx, ty, tz);
          if (nLen > 1e-6) {
            normAttr.setXYZ(v, tx / nLen, ty / nLen, tz / nLen);
          }
        }
      }

      posAttr.needsUpdate = true;
      if (normAttr) normAttr.needsUpdate = true;
      if (morphPosAttrs) {
        for (const mAttr of morphPosAttrs) {
          if (mAttr) mAttr.needsUpdate = true;
        }
      }
      geom.computeBoundingSphere();
    }
  }

  // Snapshot aligned world matrices of extra skeleton bones BEFORE re-parenting
  extraRoot.updateMatrixWorld(true);
  const oldBoneRestWorld = new Map<THREE.Object3D, THREE.Matrix4>();
  for (const sm of skinnedMeshes) {
    if (!sm.skeleton?.bones) continue;
    for (const b of sm.skeleton.bones) {
      if (b && !oldBoneRestWorld.has(b)) {
        oldBoneRestWorld.set(b, b.matrixWorld.clone());
      }
    }
  }

  // 3) Re-parent EVERY unmatched bone AND any non-Bone skeleton joint node onto primaryRoot
  const skeletonNodes = new Set<THREE.Object3D>();
  for (const sm of skinnedMeshes) {
    if (!sm.skeleton?.bones) continue;
    for (const b of sm.skeleton.bones) {
      if (b) skeletonNodes.add(b);
    }
  }

  const topUnmatchedRoots: { node: THREE.Object3D; target: THREE.Object3D }[] = [];
  extraRoot.traverse((obj) => {
    const isJoint = (obj as THREE.Bone).isBone || skeletonNodes.has(obj);
    if (!isJoint) return;
    if ((obj as THREE.Bone).isBone && activeMatchedExtraToPrim.has(obj as THREE.Bone)) {
      return;
    }

    const parentIsUnmatchedJoint =
      obj.parent &&
      ((obj.parent as THREE.Bone).isBone || skeletonNodes.has(obj.parent)) &&
      !activeMatchedExtraToPrim.has(obj.parent as THREE.Bone);
    if (parentIsUnmatchedJoint) return;

    let target: THREE.Object3D = primaryHips;
    let cur: THREE.Object3D | null = obj.parent;
    while (cur && cur !== extraRoot) {
      if ((cur as THREE.Bone).isBone || skeletonNodes.has(cur)) {
        const matchedAnc = activeMatchedExtraToPrim.get(cur as THREE.Bone);
        if (matchedAnc) {
          target = matchedAnc;
          break;
        }
      }
      cur = cur.parent;
    }
    if (
      target === primaryHips &&
      /head|hair|bang|twin|ahoge|ear|horn|hat|eye|brow|lash|glass/i.test(obj.name)
    ) {
      target = primaryHead;
    }
    topUnmatchedRoots.push({ node: obj, target });
  });
  for (const item of topUnmatchedRoots) {
    safeAttach(item.target, item.node);
  }

  primaryRoot.updateMatrixWorld(true);
  extraRoot.updateMatrixWorld(true);

  const wrapper = new THREE.Group();
  wrapper.name = extraName;
  primaryRoot.add(wrapper);
  wrapper.updateMatrixWorld(true);

  // 4) Rebind SkinnedMeshes cleanly onto aligned bones inside primaryRoot,
  // preserving original bindMatrix & TransformLink-based boneInverses whenever pose wasn't re-baked!
  const invTargetMat = new THREE.Matrix4();
  for (const sm of skinnedMeshes) {
    if (!sm.skeleton?.bones?.length) {
      safeAttach(wrapper, sm);
      continue;
    }
    const preservedBindMat = sm.bindMatrix.clone();
    safeAttach(wrapper, sm);
    sm.bindMode = THREE.AttachedBindMode;
    sm.updateMatrixWorld(true);

    const newBones: THREE.Bone[] = [];
    const newBoneInverses: THREE.Matrix4[] = [];
    for (let i = 0; i < sm.skeleton.bones.length; i++) {
      const oldBone = sm.skeleton.bones[i];
      if (!oldBone) continue;
      const oldInv = sm.skeleton.boneInverses?.[i];
      const match = activeMatchedExtraToPrim.get(oldBone);
      const targetBone = match ?? oldBone;

      // Strict guarantee: ZERO bones may remain outside primaryRoot!
      if (!isDescendantOf(targetBone, primaryRoot)) {
        safeAttach(primaryHips, targetBone);
      }
      targetBone.updateMatrixWorld(true);
      newBones.push(targetBone);

      if (!poseBaked && oldInv) {
        const oldW = oldBoneRestWorld.get(oldBone) ?? oldBone.matrixWorld;
        if (safeInvertMatrix(targetBone.matrixWorld, invTargetMat)) {
          newBoneInverses.push(
            invTargetMat.clone().multiply(oldW).multiply(oldInv)
          );
        }
      }
    }

    if (newBones.length === 0) continue;
    if (poseBaked || newBoneInverses.length !== newBones.length) {
      const newSkel = new THREE.Skeleton(newBones);
      newSkel.calculateInverses();
      sm.bind(newSkel, sm.matrixWorld.clone());
    } else {
      const newSkel = new THREE.Skeleton(newBones, newBoneInverses);
      sm.bind(newSkel, preservedBindMat);
      if (safeInvertMatrix(sm.matrixWorld, invTargetMat)) {
        sm.bindMatrixInverse.copy(invTargetMat);
      }
    }
  }

  for (const rm of rigidMeshes) {
    if (!isDescendantOf(rm.targetParent, primaryRoot)) {
      safeAttach(primaryHips, rm.mesh);
    } else {
      safeAttach(rm.targetParent, rm.mesh);
    }
  }
}

function findMatchingAuxKey(
  auxKeys: string[],
  rawUrlOrName: string
): string | undefined {
  const cleanUrl = rawUrlOrName.split('?')[0].replace(/\\/g, '/').toLowerCase();
  const base = getBaseName(cleanUrl);
  const baseNoExt = stripExt(base);

  // 1. Exact suffix path match (ignoring GUID prefix)
  const pathMatch = auxKeys.find((k) => {
    const cleanKey = k.replace(/^[0-9a-f]{32}__/, '');
    return cleanKey === cleanUrl || cleanKey.endsWith(`/${base}`) || cleanKey === base;
  });
  if (pathMatch) return pathMatch;

  // 2. Same filename stem (e.g. .fbx asked for Body.png, package has Body.psd or Body.tga)
  return auxKeys.find((k) => stripExt(getBaseName(k)).toLowerCase() === baseNoExt);
}

export async function loadAvatarFromRecord(
  record: ImportedModelRecord,
  onProgress?: (msg: string, pct?: number) => void
): Promise<LoadedAvatarAsset> {
  const cleanupUrls: string[] = [];
  const auxBlobUrls = new Map<string, string>();
  const tgaLoader = new TGALoader();
  const decodedTextures = new Map<string, THREE.Texture>();
  const maybeYield = createTimeSlicer(14);

  const auxKeys = Object.keys(record.auxFiles || {});
  const maxTexDim = auxKeys.length > 16 ? 512 : 1024;

  // Lazily create blob URLs ONLY when a model loader actually requests a native raster texture!
  const getOrCreateAuxBlobUrl = (key: string): string | null => {
    const lower = key.toLowerCase();
    if (lower.endsWith('.tga') || lower.endsWith('.psd') || lower.endsWith('.bin')) {
      return null;
    }
    const existing = auxBlobUrls.get(key);
    if (existing) return existing;
    const buf = record.auxFiles[key];
    if (!buf) return null;
    const blobUrl = URL.createObjectURL(new Blob([buf]));
    cleanupUrls.push(blobUrl);
    auxBlobUrls.set(key, blobUrl);
    return blobUrl;
  };

  let pendingLoads = 0;
  let resolveAllPending: (() => void) | null = null;
  const manager = new THREE.LoadingManager();
  manager.onStart = () => {
    pendingLoads++;
  };
  manager.onLoad = () => {
    pendingLoads = 0;
    resolveAllPending?.();
    resolveAllPending = null;
  };
  manager.onError = () => {
    pendingLoads = Math.max(0, pendingLoads - 1);
    if (pendingLoads === 0) {
      resolveAllPending?.();
      resolveAllPending = null;
    }
  };
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    const matchKey = findMatchingAuxKey(auxKeys, url);
    if (matchKey) {
      const blobUrl = getOrCreateAuxBlobUrl(matchKey);
      if (blobUrl) return blobUrl;
    }
    // Never let FBXLoader fetch nonexistent paths from the Vite server
    return BLANK_1X1_PNG;
  });

  onProgress?.(`Parsing ${record.name}...`, 15);
  let innerRoot: THREE.Group;
  let vrm: VRM | null = null;
  let primaryFormat: ImportedModelFormat = record.format;

  if (record.extraModels && record.extraModels.length > 0) {
    const parsedParts: {
      name: string;
      root: THREE.Group;
      vrm: VRM | null;
      format: ImportedModelFormat;
      score: number;
    }[] = [];

    const first = await parseSingleSubModel(record.format, record.data, manager, false);
    const firstScore = scoreHumanoidSkeleton(first.root, first.vrm, record.name, true);
    parsedParts.push({
      name: record.name,
      ...first,
      score: firstScore,
    });

    for (let i = 0; i < record.extraModels.length; i++) {
      const sub = record.extraModels[i];
      const pct = 20 + Math.round(((i + 1) / record.extraModels.length) * 20);
      onProgress?.(
        `Parsing part ${i + 1}/${record.extraModels.length}...`,
        pct
      );
      await maybeYield();
      try {
        const subParsed = await parseSingleSubModel(sub.format, sub.data, manager, false);
        const subScore = scoreHumanoidSkeleton(
          subParsed.root,
          subParsed.vrm,
          sub.name,
          false
        );
        if (subScore >= 0) {
          parsedParts.push({
            name: sub.name,
            ...subParsed,
            score: subScore,
          });
        }
      } catch {
        // Skip non-mesh helper FBXs
      }
    }

    const validParts = parsedParts.filter((p) => p.score >= 0);
    const orderedParts = validParts.length > 0 ? validParts : parsedParts;

    // Always make the fullest humanoid body skeleton the primary root so Head/Hair/Outfit attach onto Body!
    orderedParts.sort((a, b) => b.score - a.score);
    const primPart = orderedParts[0];
    innerRoot = primPart.root;
    vrm = primPart.vrm;
    primaryFormat = primPart.format;
    if (primaryFormat === 'fbx') {
      normalizePrimaryFbxScale(innerRoot);
    }

    // Snapshot primary bones BEFORE attaching extra parts so multiple outfits/hairs never cross-bind onto each other's physbones
    const basePrimaryBones = buildBoneLookup(innerRoot);

    // Attach head/face parts before hair/outfit accessories so Hair can bind to an added Head bone
    const addonPriority = (n: string) =>
      /(?:^|[._\s-])(?:head|face)(?:[._\s-]|$)/i.test(n) ? 0 : 1;
    const extraPartsToAttach = orderedParts
      .slice(1)
      .sort((a, b) => addonPriority(a.name) - addonPriority(b.name));

    for (let i = 0; i < extraPartsToAttach.length; i++) {
      const part = extraPartsToAttach[i];
      onProgress?.(`Joining ${part.name}...`, 38);
      await maybeYield();
      attachExtraModelToPrimary(innerRoot, part.root, part.name, basePrimaryBones);

      // Register any newly added canonical humanoid bones (e.g. Head from Head.fbx) so Hair/Glasses attach cleanly to them
      part.root.updateMatrixWorld(true);
      innerRoot.traverse((obj) => {
        if ((obj as THREE.Bone).isBone) {
          const norm = normalizeBoneKey(obj.name);
          if (norm && isCanonicalHumanoidBoneKey(norm)) {
            if (!basePrimaryBones.has(obj.name)) basePrimaryBones.set(obj.name, obj as THREE.Bone);
            if (!basePrimaryBones.has(obj.name.toLowerCase())) basePrimaryBones.set(obj.name.toLowerCase(), obj as THREE.Bone);
            if (!basePrimaryBones.has(norm)) basePrimaryBones.set(norm, obj as THREE.Bone);
          }
        }
      });
    }

    // Ensure final combined avatar height is sensible (~1.58m) after joining parts
    innerRoot.updateMatrixWorld(true);
    const combinedBox = computeCharacterMeshBox(innerRoot, false);
    const combinedSize = combinedBox.getSize(new THREE.Vector3());
    if (
      primaryFormat === 'fbx' &&
      isFinite(combinedSize.y) &&
      (combinedSize.y > 2.4 || (combinedSize.y > 0.05 && combinedSize.y < 0.55))
    ) {
      innerRoot.scale.multiplyScalar(1.58 / combinedSize.y);
      innerRoot.updateMatrixWorld(true);
    }
  } else {
    const primary = await parseSingleSubModel(record.format, record.data, manager, true);
    innerRoot = primary.root;
    vrm = primary.vrm;
  }

  // Wait for async TextureLoader requests started by FBXLoader before inspecting/downscaling
  if (pendingLoads > 0) {
    await Promise.race([
      new Promise<void>((res) => {
        resolveAllPending = res;
      }),
      new Promise<void>((res) => setTimeout(res, 750)),
    ]);
  }

  const flipYForModel = primaryFormat === 'fbx';
  const inflightTexDecodes = new Map<string, Promise<THREE.Texture | null>>();
  const getTex = (texKey: string): Promise<THREE.Texture | null> => {
    const cacheKey = `${texKey}::${flipYForModel ? 'f1' : 'f0'}`;
    if (decodedTextures.has(cacheKey)) {
      return Promise.resolve(decodedTextures.get(cacheKey)!);
    }
    const existing = inflightTexDecodes.get(cacheKey);
    if (existing) return existing;
    const buf = record.auxFiles[texKey];
    if (!buf) return Promise.resolve(null);

    const p = (async () => {
      try {
        await maybeYield();
        const t = await decodeTextureFromAux(
          texKey,
          buf,
          tgaLoader,
          maxTexDim,
          flipYForModel
        );
        if (t) decodedTextures.set(cacheKey, t);
        return t;
      } catch {
        return null;
      } finally {
        inflightTexDecodes.delete(cacheKey);
      }
    })();
    inflightTexDecodes.set(cacheKey, p);
    return p;
  };

  const matBindings = record.materialBindings ?? {};
  const materialFixes: Promise<void>[] = [];
  const allTextures = new Set<THREE.Texture>();

  onProgress?.('Preparing textures...', 45);

  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      let hasTransparentMat = false;

      // Optimize Quest 3 MorphTarget DataArrayTexture VRAM (cuts morph memory in half!)
      const geom = obj.geometry;
      if (geom?.morphAttributes) {
        const posMorphs = geom.morphAttributes.position;
        if (posMorphs && posMorphs.length > 8) {
          if (geom.morphAttributes.normal) {
            delete geom.morphAttributes.normal;
          }
          if (geom.morphAttributes.tangent) {
            delete geom.morphAttributes.tangent;
          }
        }
      }
      if (geom) {
        if (!geom.boundingSphere) geom.computeBoundingSphere();
        if (geom.boundingSphere) {
          geom.boundingSphere.radius = Math.max(
            geom.boundingSphere.radius * 1.8,
            1.6
          );
        }
      }
      // Disable frustum culling on avatar meshes so ragdoll poses & cm-scaled FBX bounding spheres never hide head/hair!
      obj.frustumCulled = false;

      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((mat) => {
        if (!mat) return;
        const isMToon = Boolean(
          (mat as unknown as { isMToonMaterial?: boolean }).isMToonMaterial
        );
        const stdMat = mat as THREE.MeshStandardMaterial &
          THREE.MeshPhongMaterial & {
            shadeMultiplyTexture?: THREE.Texture | null;
            rimMultiplyTexture?: THREE.Texture | null;
            matcapTexture?: THREE.Texture | null;
            outlineWidthMultiplyTexture?: THREE.Texture | null;
            uvAnimationMaskTexture?: THREE.Texture | null;
          };

        // Only remove stdMat.map if its image actually finished decoding as a <=2px placeholder (BLANK_1X1_PNG)
        const imgW = (stdMat.map?.image as { width?: number } | undefined)?.width ?? 0;
        const isLoadedPlaceholder = Boolean(stdMat.map && stdMat.map.image && imgW > 0 && imgW <= 2);
        const hasRealMap = Boolean(stdMat.map && (!stdMat.map.image || imgW > 2));
        if (stdMat.map && isLoadedPlaceholder) {
          stdMat.map.dispose();
          stdMat.map = null;
        }

        if (stdMat.map && hasRealMap) {
          stdMat.map.colorSpace = THREE.SRGBColorSpace;
          downscaleStandardTextureInPlace(stdMat.map, maxTexDim);
          allTextures.add(stdMat.map);
        }
        if (stdMat.normalMap) {
          downscaleStandardTextureInPlace(stdMat.normalMap, 512);
          allTextures.add(stdMat.normalMap);
        }
        if (stdMat.roughnessMap) {
          downscaleStandardTextureInPlace(stdMat.roughnessMap, 512);
          allTextures.add(stdMat.roughnessMap);
        }
        if (stdMat.emissiveMap) {
          downscaleStandardTextureInPlace(stdMat.emissiveMap, 512);
          allTextures.add(stdMat.emissiveMap);
        }
        // Downscale MToon secondary textures too so 4K shade/matcap maps don't OOM Quest 3
        for (const mTex of [
          stdMat.shadeMultiplyTexture,
          stdMat.rimMultiplyTexture,
          stdMat.matcapTexture,
          stdMat.outlineWidthMultiplyTexture,
          stdMat.uvAnimationMaskTexture,
        ]) {
          if (mTex) {
            downscaleStandardTextureInPlace(mTex, 512);
            allTextures.add(mTex);
          }
        }

        const matName = mat.name || '';
        const combinedMatObjName = `${matName} ${obj.name || ''}`;
        const isIntentionalGlass = /cornea|tear|glass|shadowplane|highlight|lens|crystal|gem/i.test(
          combinedMatObjName
        );
        const isCutoutFeature = /lash|brow|hair|bang|fringe|lace|frill|feather|leaf|petal|net|veil/i.test(
          combinedMatObjName
        );
        const isSkinOrOpaqueBody =
          /(?:skin|hada|face|head|body|torso|thigh|leg|arm|hand|foot|feet|finger|ear(?!ring)|chest|breast|boob|oppai|butt|hip|mouth|teeth|tongue|lip|nail|肌|顔|体|素体)/i.test(
            combinedMatObjName
          ) && !isIntentionalGlass && !isCutoutFeature;

        // Guard VRM MToon materials too so skin never accidentally renders as alpha-blended see-through
        if (isMToon && isSkinOrOpaqueBody) {
          mat.transparent = false;
          mat.depthWrite = true;
          mat.opacity = 1;
          mat.alphaTest = 0;
          mat.needsUpdate = true;
        }

        if (!isMToon) {
          const cleanInstanceName = matName.replace(/\s*\(instance\)$/i, '').replace(/\.\d{3}$/, '');
          const binding =
            matBindings[matName] ??
            matBindings[matName.toLowerCase()] ??
            matBindings[cleanInstanceName] ??
            matBindings[cleanInstanceName.toLowerCase()] ??
            matBindings[normalizeMatKey(cleanInstanceName)];

          // Prevent Blender/Unity mask/AO vertex colors from turning textured FBX hair/clothes black
          if (stdMat.vertexColors && geom?.attributes?.color) {
            stdMat.vertexColors = false;
          }

          if (binding) {
            if (binding.color) {
              stdMat.color?.setRGB(
                binding.color[0],
                binding.color[1],
                binding.color[2]
              );
            }
            if (isSkinOrOpaqueBody) {
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.alphaTest = 0;
              stdMat.opacity = 1;
              if (stdMat.alphaMap) stdMat.alphaMap = null;
            } else if (binding.isCutout) {
              stdMat.alphaTest = 0.42;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.opacity = 1;
              stdMat.side = THREE.DoubleSide;
            } else if (binding.isTransparent) {
              stdMat.transparent = true;
              stdMat.depthWrite = false;
              stdMat.side = THREE.DoubleSide;
              if (stdMat.opacity <= 0.05 && !isIntentionalGlass) {
                stdMat.opacity = Math.max(0.25, binding.color?.[3] ?? 1);
              }
            } else if (!isIntentionalGlass) {
              // Override FBXLoader TransparencyFactor=1 / Opacity=0 defaults on opaque Unity materials
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.alphaTest = 0;
              stdMat.opacity = 1;
              if (stdMat.alphaMap) stdMat.alphaMap = null;
            }
            if (binding.doubleSide) {
              stdMat.side = THREE.DoubleSide;
            }
            if (binding.mainTexKey && !stdMat.map) {
              materialFixes.push(
                getTex(binding.mainTexKey).then((tex) => {
                  if (tex) {
                    stdMat.map = tex;
                    if (
                      stdMat.color &&
                      stdMat.color.r + stdMat.color.g + stdMat.color.b < 0.25
                    ) {
                      stdMat.color.setRGB(1, 1, 1);
                    }
                    allTextures.add(tex);
                    stdMat.needsUpdate = true;
                  }
                })
              );
            }
          } else {
            // Fix FBXLoader / GLTF quirk where TransparencyFactor or RGBA PNG alpha marks opaque body/skin/outfits transparent!
            if (isSkinOrOpaqueBody || (!isIntentionalGlass && !isCutoutFeature)) {
              stdMat.opacity = 1;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.alphaTest = 0;
              if (stdMat.alphaMap) stdMat.alphaMap = null;
            } else if (stdMat.opacity <= 0.05 && !isIntentionalGlass) {
              stdMat.opacity = 1;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
            }
            if (!stdMat.map && matName && auxKeys.length > 0) {
              const cleanMat = normalizeMatKey(cleanInstanceName);
              const matchKey = auxKeys.find((k) => {
                const b = normalizeMatKey(stripExt(getBaseName(k)));
                if (/normal|bump|nrm|rough|metal|mask|ao|alpha/i.test(b)) return false;
                return (
                  b === cleanMat ||
                  (cleanMat.length > 3 && (b.includes(cleanMat) || cleanMat.includes(b)))
                );
              });
              if (matchKey) {
                materialFixes.push(
                  getTex(matchKey).then((tex) => {
                    if (tex) {
                      stdMat.map = tex;
                      if (
                        stdMat.color &&
                        stdMat.color.r + stdMat.color.g + stdMat.color.b < 0.25
                      ) {
                        stdMat.color.setRGB(1, 1, 1);
                      }
                      allTextures.add(tex);
                      stdMat.needsUpdate = true;
                    }
                  })
                );
              }
            }
          }

          if (
            stdMat.map &&
            stdMat.color &&
            stdMat.color.r + stdMat.color.g + stdMat.color.b < 0.2
          ) {
            stdMat.color.setRGB(1, 1, 1);
          }

          if (stdMat.shininess !== undefined) stdMat.shininess = 18;
          if (stdMat.specular !== undefined) stdMat.specular.setRGB(0.08, 0.08, 0.08);
          if (stdMat.roughness !== undefined && stdMat.roughness < 0.35) {
            stdMat.roughness = 0.62;
          }
          if (stdMat.envMapIntensity !== undefined) {
            stdMat.envMapIntensity = 0.48;
          }
          if (/hair|lash|brow|skirt|cloth|cape|ribbon|lace|frill/i.test(combinedMatObjName)) {
            stdMat.side = THREE.DoubleSide;
            if (stdMat.transparent && stdMat.alphaTest === 0 && (stdMat.alphaMap || !binding?.isTransparent)) {
              stdMat.alphaTest = 0.32;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.opacity = 1;
            }
          }
          stdMat.needsUpdate = true;
        }

        if (mat.transparent && mat.opacity < 0.92) {
          hasTransparentMat = true;
        }
      });

      const isFaceOverlay = /cornea|tear|eyelash|highlight|shadowplane/i.test(
        obj.name || ''
      );
      obj.castShadow = !hasTransparentMat && !isFaceOverlay;
      obj.receiveShadow = !isFaceOverlay;
    }
  });

  if (materialFixes.length > 0) {
    for (let i = 0; i < materialFixes.length; i += 10) {
      const done = Math.min(i + 10, materialFixes.length);
      const pct = 45 + Math.round((done / materialFixes.length) * 40);
      onProgress?.(
        `Decoding textures (${done}/${materialFixes.length})...`,
        pct
      );
      await Promise.all(materialFixes.slice(i, i + 10));
    }
  }

  cleanupUrls.forEach((u) => URL.revokeObjectURL(u));
  cleanupUrls.length = 0;

  // Attach any primary-model rigid meshes sibling to Armature onto head/hips so they never detach during ragdoll
  const primHeadNode =
    findLandmarkBone(innerRoot, /^(mixamorig:)?head$/i, /twist|roll|helper|target|offset/i) ??
    findLandmarkBone(innerRoot, /((?:mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:hips|pelvis|腰|センター))\b/i, /twist|roll|helper|target|offset|skirt|cloth/i);
  const primHipsNode =
    findLandmarkBone(
      innerRoot,
      /((?:mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:hips|pelvis|腰|センター))\b/i,
      /twist|roll|helper|target|offset|skirt|cloth/i
    ) ??
    findLandmarkBone(innerRoot, /hips|pelvis/i, /twist|roll|helper|target|offset/i);
  const orphanPrimRigids: { mesh: THREE.Mesh; target: THREE.Object3D }[] = [];
  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh && !(obj instanceof THREE.SkinnedMesh)) {
      let hasBoneAncestor = false;
      let cur: THREE.Object3D | null = obj.parent;
      while (cur && cur !== innerRoot) {
        if ((cur as THREE.Bone).isBone) {
          hasBoneAncestor = true;
          break;
        }
        cur = cur.parent;
      }
      if (!hasBoneAncestor) {
        const t = /eye|iris|lash|brow|hair|hat|ear|horn|glass|head|face|teeth|tongue/i.test(obj.name)
          ? primHeadNode
          : primHipsNode;
        if (t) orphanPrimRigids.push({ mesh: obj, target: t });
      }
    }
  });
  orphanPrimRigids.forEach((o) => safeAttach(o.target, o.mesh));

  // Also ensure every SkinnedMesh on primary/extra uses AttachedBindMode and has all skeleton bones inside innerRoot
  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) {
      obj.bindMode = THREE.AttachedBindMode;
      if (obj.skeleton?.bones) {
        for (const b of obj.skeleton.bones) {
          if (b && !isDescendantOf(b, innerRoot)) {
            safeAttach(primHipsNode ?? innerRoot, b);
          }
        }
      }
    }
  });

  const sceneRoot = new THREE.Group();
  sceneRoot.name = `${record.name}_Root`;
  sceneRoot.add(innerRoot);

  // Apply Unity Prefab default m_IsActive states so hidden outfits/NSFW parts start hidden instead of overlapping!
  const hiddenSet = new Set(
    (record.prefabHiddenMeshes ?? []).map((n) => normalizeMatKey(n))
  );
  const activeSet = new Set(
    (record.prefabActiveMeshes ?? []).map((n) => normalizeMatKey(n))
  );

  const meshesById = new Map<string, THREE.Object3D[]>();
  const blendshapesById = new Map<string, BlendshapeBinding[]>();
  const meshNameIndex = new Map<string, THREE.Object3D[]>();
  const shapeNameIndex = new Map<string, BlendshapeBinding[]>();
  const vrmExprIndex = new Map<string, string>();
  const validShapeSet = new Set<string>();
  const toggles: ModelToggleItem[] = [];
  const seenMeshes = new Set<string>();
  const seenBlendshapes = new Set<string>();
  let unnamedIdx = 1;

  const hasEffectiveMorphDelta = (
    geom: THREE.BufferGeometry,
    morphIdx: number
  ): boolean => {
    const attr = geom.morphAttributes?.position?.[morphIdx];
    if (!attr || !attr.array) return false;
    if (!geom.boundingBox) geom.computeBoundingBox();
    const diag = geom.boundingBox
      ? geom.boundingBox.min.distanceTo(geom.boundingBox.max)
      : 1;
    const minDelta = Math.max(0.00005, diag * 0.00025);
    const arr = attr.array as ArrayLike<number>;
    for (let k = 0; k < arr.length; k++) {
      if (Math.abs(arr[k]) > minDelta) return true;
    }
    return false;
  };

  // Noise filters so ONLY relevant VRChat controls/expressions/sliders appear!
  const isLipSyncOrMicroTrackingShape = (name: string): boolean =>
    /^(?:basis|key\s*\d+|vrc\.v_|vrc\.sil|vrc\.blink|vrc\.lowerlid|viseme|mth_[aiueo]|a$|i$|u$|e$|o$|[あいうえおん]$|eye_?look|lower_?lid|cheek_?squint|nose_?sneer|mouth_?(?:dimple|stretch|press|shrug|roll|upper|lower|left|right|close|funnel|pucker|frown)|jaw_?(?:open|forward|left|right)|brow_?(?:down|inner|outer)|pupil_?scale)/i.test(
      name.trim()
    );

  const isInternalShrinkOrFitShape = (name: string): boolean =>
    /^(?:shrink|hide|fix|fit|clip|mask|censor|vrchat_)/i.test(name.trim()) ||
    /(?:_shrink|_hide|_fix|_fit)$/i.test(name.trim());

  const isUsefulFallbackSlider = (name: string): boolean =>
    !isLipSyncOrMicroTrackingShape(name) && !isInternalShrinkOrFitShape(name);

  const isCoreAnatomicalMesh = (name: string): boolean => {
    const trimmed = name.trim();
    if (/headband|headset|headphone/i.test(trimmed)) return false;
    return (
      /^(?:body|base(?:_?body)?|face|head|eyelash(?:es)?|eyebrow(?:s)?|eyes?|eye_?(?:l|r|left|right)|eyeball(?:s)?|teeth|tongue|gums|cornea|tear(?:line)?|highlight)(?:[._\s-]*(?:\d+|mesh))?$/i.test(
        trimmed
      ) || /(?:^|[._\s-])(?:body|face|head)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(trimmed)
    );
  };

  // Build full internal mesh & blendshape registries first (so VRC controls can drive ANY target!)
  const allMeshesForCount: string[] = [];
  const hairMeshObjs: THREE.Object3D[] = [];
  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const rawName = obj.name || `Part_${unnamedIdx++}`;
      const isUtilityMesh =
        /^(collider|bounds|raycast|gizmo|armature|__proxy|shadowplane)/i.test(
          rawName
        );
      if (!isUtilityMesh) {
        const nk = normalizeMatKey(rawName);
        let isHiddenByNodeOrAncestor = false;
        let hasActiveOverride = false;
        let walkNode: THREE.Object3D | null = obj;
        while (walkNode && walkNode !== innerRoot) {
          if (walkNode.name) {
            const wKey = normalizeMatKey(walkNode.name);
            if (activeSet.has(wKey)) hasActiveOverride = true;
            if (hiddenSet.has(wKey)) isHiddenByNodeOrAncestor = true;
          }
          walkNode = walkNode.parent;
        }
        if (
          isHiddenByNodeOrAncestor &&
          !hasActiveOverride &&
          !isCoreAnatomicalMesh(rawName)
        ) {
          obj.visible = false;
        }
        if (/hair|bang|wig|ponytail|twin/i.test(rawName)) {
          hairMeshObjs.push(obj);
        }
        const meshId = `mesh:${rawName}`;
        if (!meshesById.has(meshId)) meshesById.set(meshId, []);
        meshesById.get(meshId)!.push(obj);

        if (!meshNameIndex.has(nk)) meshNameIndex.set(nk, []);
        meshNameIndex.get(nk)!.push(obj);
        if (!seenMeshes.has(meshId)) {
          seenMeshes.add(meshId);
          allMeshesForCount.push(rawName);
        }
      }

      if (obj.morphTargetDictionary && obj.morphTargetInfluences) {
        Object.entries(obj.morphTargetDictionary).forEach(([shapeName, idx]) => {
          if (!hasEffectiveMorphDelta(obj.geometry, idx)) return;
          validShapeSet.add(shapeName);
          const bsId = `bs:${shapeName}`;
          if (!blendshapesById.has(bsId)) blendshapesById.set(bsId, []);
          blendshapesById.get(bsId)!.push({ key: shapeName, mesh: obj, index: idx });

          const sk = normalizeMatKey(shapeName);
          if (!shapeNameIndex.has(sk)) shapeNameIndex.set(sk, []);
          shapeNameIndex.get(sk)!.push({ key: shapeName, mesh: obj, index: idx });
        });
      }
    }
  });

  // Never leave an avatar completely bald if prefab defaults hid all hair variants
  if (hairMeshObjs.length > 0 && hairMeshObjs.every((h) => !h.visible)) {
    hairMeshObjs[0].visible = true;
  }

  // Center & ground innerRoot ONLY across active visible character meshes (after hidden prefab backdrops are turned off)
  sceneRoot.updateMatrixWorld(true);
  const visibleCharBox = computeCharacterMeshBox(innerRoot, true);
  const vrmHips =
    vrm?.humanoid?.getRawBoneNode('hips') ??
    vrm?.humanoid?.getNormalizedBoneNode('hips') ??
    null;
  const centerBone = primHipsNode ?? vrmHips;
  if (centerBone) {
    const hipCenter = new THREE.Vector3();
    centerBone.getWorldPosition(hipCenter);
    if (Number.isFinite(hipCenter.x) && Number.isFinite(hipCenter.z)) {
      innerRoot.position.x -= hipCenter.x;
      innerRoot.position.z -= hipCenter.z;
    }
  } else if (isFinite(visibleCharBox.min.x) && isFinite(visibleCharBox.max.x)) {
    innerRoot.position.x -= (visibleCharBox.min.x + visibleCharBox.max.x) * 0.5;
    innerRoot.position.z -= (visibleCharBox.min.z + visibleCharBox.max.z) * 0.5;
  }
  if (isFinite(visibleCharBox.min.y)) {
    innerRoot.position.y -= visibleCharBox.min.y;
  }

  // Verify the actual visible character meshes ended up near origin; correct any unskinned/offset prefab displacement
  sceneRoot.updateMatrixWorld(true);
  const postCenterBox = computeCharacterMeshBox(innerRoot, true);
  if (isFinite(postCenterBox.min.x) && isFinite(postCenterBox.max.x)) {
    const cx = (postCenterBox.min.x + postCenterBox.max.x) * 0.5;
    const cz = (postCenterBox.min.z + postCenterBox.max.z) * 0.5;
    if (Math.hypot(cx, cz) > 0.65) {
      innerRoot.position.x -= cx;
      innerRoot.position.z -= cz;
    }
    if (Math.abs(postCenterBox.min.y) > 0.25) {
      innerRoot.position.y -= postCenterBox.min.y;
    }
    sceneRoot.updateMatrixWorld(true);
  }

  if (vrm?.expressionManager) {
    vrm.expressionManager.expressions.forEach((expr) => {
      vrmExprIndex.set(normalizeMatKey(expr.expressionName), expr.expressionName);
    });
  }

  // Register VRC-extracted controls if available (real VRChat Expressions Menu!)
  const coveredMeshIds = new Set<string>();
  const coveredShapeIds = new Set<string>();

  if (record.vrcControls && record.vrcControls.length > 0) {
    for (const ctrl of record.vrcControls) {
      const resolvedTargets: VrcActionTarget[] = [];
      for (const t of ctrl.targets) {
        const nk = normalizeMatKey(t.targetName);
        if (t.type === 'mesh') {
          const hitMeshes = meshNameIndex.get(nk);
          if (hitMeshes && hitMeshes.length > 0) {
            const actualName = hitMeshes[0].name;
            resolvedTargets.push({ ...t, targetName: actualName });
            coveredMeshIds.add(`mesh:${actualName}`);
          }
        } else {
          const hitShapes = shapeNameIndex.get(nk);
          if (hitShapes && hitShapes.length > 0) {
            const actualShape = hitShapes[0].key;
            resolvedTargets.push({ ...t, targetName: actualShape });
            coveredShapeIds.add(`bs:${actualShape}`);
          } else {
            const exprName = vrmExprIndex.get(nk);
            if (exprName) {
              resolvedTargets.push({ ...t, targetName: exprName });
            }
          }
        }
      }

      if (resolvedTargets.length === 0) continue;

      // Determine current initial state of this VRChat toggle from scene visibility/weights + VRCExpressionParameters defaults
      let initVal = ctrl.defaultValue;
      const firstT = resolvedTargets[0];
      if (firstT.type === 'mesh') {
        const mList = meshesById.get(`mesh:${firstT.targetName}`);
        if (mList && mList.length > 0) {
          const allCore = resolvedTargets.every((t) => isCoreAnatomicalMesh(t.targetName));
          if (
            !ctrl.supportsSlider &&
            ctrl.defaultValue < 0.5 &&
            firstT.onValue > 0.5 &&
            !allCore &&
            !activeSet.has(normalizeMatKey(firstT.targetName)) &&
            (ctrl.category === 'outfits' ||
              ctrl.category === 'accessories' ||
              ctrl.category === 'nsfw')
          ) {
            for (const rt of resolvedTargets) {
              const ms = meshesById.get(`mesh:${rt.targetName}`);
              ms?.forEach((m) => {
                m.visible = false;
              });
            }
          }
          initVal = mList[0].visible === (firstT.onValue > 0.5) ? 1 : 0;
        }
      } else {
        const bList = blendshapesById.get(`bs:${firstT.targetName}`);
        if (bList && bList.length > 0 && bList[0].mesh.morphTargetInfluences) {
          initVal = Math.max(
            0,
            Math.min(1, bList[0].mesh.morphTargetInfluences[bList[0].index] ?? 0)
          );
        }
      }

      toggles.push({
        id: ctrl.id,
        kind: 'vrc',
        category: ctrl.category,
        label: ctrl.label,
        targetName: firstT.targetName,
        active: initVal > 0.02,
        value: initVal,
        supportsSlider: ctrl.supportsSlider,
        vrcTargets: resolvedTargets,
      });
    }
  }

  // Add remaining toggleable VRChat wearable/accessory/NSFW meshes not already covered by VRC controls
  const skipCoreBody = allMeshesForCount.length > 4;
  meshesById.forEach((objs, meshId) => {
    if (coveredMeshIds.has(meshId)) return;
    const rawName = objs[0].name || meshId.slice(5);
    if (skipCoreBody && isCoreAnatomicalMesh(rawName)) return;

    const visible = objs[0].visible;
    toggles.push({
      id: meshId,
      kind: 'mesh',
      category: classifyToggleCategory('mesh', rawName),
      label: cleanLabel(rawName) || rawName,
      targetName: rawName,
      active: visible,
      value: visible ? 1 : 0,
      supportsSlider: false,
    });
  });

  // Add VRM Expressions (excluding LipSync visemes & raw blink halves)
  if (vrm?.expressionManager) {
    vrm.expressionManager.expressions.forEach((expr) => {
      if (isLipSyncOrMicroTrackingShape(expr.expressionName)) return;
      const exprId = `expr:${expr.expressionName}`;
      const v = Math.max(0, Math.min(1, expr.weight ?? 0));
      toggles.push({
        id: exprId,
        kind: 'expression',
        category: classifyToggleCategory('expression', expr.expressionName),
        label: cleanLabel(expr.expressionName),
        targetName: expr.expressionName,
        active: v > 0.02,
        value: v,
        supportsSlider: true,
      });
    });
  }

  // Add ONLY useful, effective (non-zero delta) VRChat blendshape sliders (never flood raw ARKit/viseme keys!)
  const hasRichVrcControls =
    toggles.filter((t) => t.kind === 'vrc').length >= 3;
  blendshapesById.forEach((bindings, bsId) => {
    if (coveredShapeIds.has(bsId)) return;
    const shapeName = bindings[0].key;
    if (!validShapeSet.has(shapeName)) return;
    if (!isUsefulFallbackSlider(shapeName)) return;
    if (
      hasRichVrcControls &&
      !/smile|happy|joy|sad|angry|blush|shy|wink|ahegao|tongue|chest|bust|breast|hip|boob|ear|tail/i.test(
        shapeName
      )
    ) {
      return;
    }

    if (!seenBlendshapes.has(bsId)) {
      seenBlendshapes.add(bsId);
      const b0 = bindings[0];
      const v = Math.max(
        0,
        Math.min(1, b0.mesh.morphTargetInfluences?.[b0.index] ?? 0)
      );
      toggles.push({
        id: bsId,
        kind: 'blendshape',
        category: classifyToggleCategory('blendshape', shapeName),
        label: cleanLabel(shapeName),
        targetName: shapeName,
        active: v > 0.02,
        value: v,
        supportsSlider: true,
      });
    }
  });

  // Organize toggles cleanly: VRC controls & meshes first, then expressions/blendshapes, alphabetically
  const kindOrder: Record<ModelToggleKind, number> = {
    vrc: 0,
    mesh: 1,
    expression: 2,
    blendshape: 3,
  };
  toggles.sort((a, b) => {
    const kDiff = kindOrder[a.kind] - kindOrder[b.kind];
    if (kDiff !== 0) return kDiff;
    return a.label.localeCompare(b.label);
  });

  const defaultToggleValues = toggles.map((t) => t.value);
  applySavedTogglePreset(record.id, toggles, meshesById, blendshapesById, vrm);

  return {
    sceneRoot,
    vrm,
    toggles,
    defaultToggleValues,
    meshesById,
    blendshapesById,
    physBoneNames: record.physBoneNames,
    unityConstraints: record.unityConstraints,
    textures: Array.from(allTextures),
    cleanupUrls,
  };
}

// ---------- Cel-Shaded Material Switcher (Preserves Existing Textures + Real Shadows) ----------

let sharedCelGradientMap: THREE.DataTexture | null = null;

function getCelGradientMap(): THREE.DataTexture {
  if (sharedCelGradientMap) return sharedCelGradientMap;
  // 4-band crisp anime shading ramp: warm shadow floor -> mid shadow -> lit tone -> highlight
  const bands = new Uint8Array([112, 168, 224, 255]);
  const tex = new THREE.DataTexture(bands, 4, 1, THREE.RedFormat);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  sharedCelGradientMap = tex;
  return tex;
}

function buildCelShadedMaterial(orig: THREE.Material): THREE.Material {
  const src = orig as THREE.MeshStandardMaterial &
    THREE.MeshPhongMaterial & {
      color?: THREE.Color;
      map?: THREE.Texture | null;
      normalMap?: THREE.Texture | null;
      normalScale?: THREE.Vector2;
      emissive?: THREE.Color;
      emissiveMap?: THREE.Texture | null;
      emissiveIntensity?: number;
      alphaMap?: THREE.Texture | null;
    };

  const toon = new THREE.MeshToonMaterial({
    name: src.name ? `${src.name}_cel` : 'cel_mat',
    color: src.color ? src.color.clone() : new THREE.Color(0xffffff),
    map: src.map ?? null,
    gradientMap: getCelGradientMap(),
    normalMap: src.normalMap ?? null,
    normalScale: src.normalScale ? src.normalScale.clone() : new THREE.Vector2(1, 1),
    emissive: src.emissive ? src.emissive.clone() : new THREE.Color(0x000000),
    emissiveMap: src.emissiveMap ?? null,
    emissiveIntensity: src.emissiveIntensity ?? 0.65,
    alphaMap: src.alphaMap ?? null,
    alphaTest: src.alphaTest ?? 0,
    transparent: Boolean(src.transparent),
    opacity: src.opacity ?? 1,
    side: src.side ?? THREE.FrontSide,
    depthWrite: src.depthWrite ?? true,
    depthTest: src.depthTest ?? true,
    vertexColors: false,
  });

  // Subtle anime Fresnel rim accent while keeping real directional shadow placement intact
  toon.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <aomap_fragment>',
      `#include <aomap_fragment>
      float _celRim = pow(1.0 - clamp(dot(normalize(normal), normalize(geometryViewDir)), 0.0, 1.0), 3.1) * 0.16;
      reflectedLight.indirectDiffuse += diffuseColor.rgb * _celRim;`
    );
  };
  toon.customProgramCacheKey = () => 'sanctuary_cel_v1';
  toon.needsUpdate = true;
  return toon;
}

export function setAvatarCelShaded(
  visualRoot: THREE.Object3D,
  enabled: boolean
): void {
  const matPairCache = new Map<THREE.Material, THREE.Material>();

  visualRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh)) return;
    if (!obj.material) return;

    if (!obj.userData.__origMaterial) {
      obj.userData.__origMaterial = obj.material;
    }
    const orig = obj.userData.__origMaterial as THREE.Material | THREE.Material[];

    if (!enabled) {
      if (obj.material !== orig) {
        obj.material = orig;
      }
      return;
    }

    if (!obj.userData.__celMaterial) {
      const hook = visualRoot.userData.__attachSoftPhysics as
        | ((m: THREE.Material) => void)
        | undefined;
      const convert = (m: THREE.Material) => {
        const cached = matPairCache.get(m);
        if (cached) return cached;
        const built = buildCelShadedMaterial(m);
        if (typeof hook === 'function') {
          hook(built);
        }
        matPairCache.set(m, built);
        return built;
      };
      obj.userData.__celMaterial = Array.isArray(orig)
        ? orig.map(convert)
        : convert(orig);
    }

    if (obj.material !== obj.userData.__celMaterial) {
      obj.material = obj.userData.__celMaterial as THREE.Material | THREE.Material[];
    }
  });
}

// ---------- Toggle Preset Persistence Across Respawns ----------

const TOGGLE_PRESET_KEY = 'sanctuary_toggle_presets_v1';

function readAllTogglePresets(): Record<string, Record<string, number | boolean>> {
  try {
    const raw = localStorage.getItem(TOGGLE_PRESET_KEY);
    return raw
      ? (JSON.parse(raw) as Record<string, Record<string, number | boolean>>)
      : {};
  } catch {
    return {};
  }
}

export function saveModelTogglePreset(
  modelId: string,
  toggles: ModelToggleItem[]
): void {
  try {
    const all = readAllTogglePresets();
    const map: Record<string, number> = {};
    for (let i = 0; i < toggles.length; i++) {
      map[toggles[i].id] = Number(toggles[i].value.toFixed(3));
    }
    all[modelId] = map;
    localStorage.setItem(TOGGLE_PRESET_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors
  }
}

export function clearModelTogglePreset(modelId: string): void {
  try {
    const all = readAllTogglePresets();
    if (modelId in all) {
      delete all[modelId];
      localStorage.setItem(TOGGLE_PRESET_KEY, JSON.stringify(all));
    }
  } catch {
    // Ignore
  }
}

export function applyToggleItemValueToScene(
  item: ModelToggleItem,
  rawVal: number,
  meshesById: Map<string, THREE.Object3D[]>,
  blendshapesById: Map<string, BlendshapeBinding[]>,
  vrm: VRM | null
): void {
  const clamped = Math.max(0, Math.min(1, rawVal));
  const active = clamped > 0.02;
  item.value = item.supportsSlider ? clamped : active ? 1 : 0;
  item.active = active;

  if (item.vrcTargets && item.vrcTargets.length > 0) {
    for (const t of item.vrcTargets) {
      if (t.type === 'mesh') {
        const show = active ? t.onValue > 0.5 : t.offValue > 0.5;
        meshesById.get(`mesh:${t.targetName}`)?.forEach((m) => {
          m.visible = show;
        });
      } else {
        const w = item.supportsSlider
          ? THREE.MathUtils.lerp(t.offValue, t.onValue, item.value)
          : active
            ? t.onValue
            : t.offValue;
        const bsList = blendshapesById.get(`bs:${t.targetName}`);
        if (bsList && bsList.length > 0) {
          bsList.forEach((b) => {
            if (b.mesh.morphTargetInfluences) {
              b.mesh.morphTargetInfluences[b.index] = w;
            }
          });
        } else if (vrm?.expressionManager) {
          vrm.expressionManager.setValue(t.targetName, w);
        }
      }
    }
    return;
  }

  if (item.kind === 'mesh') {
    meshesById.get(item.id)?.forEach((m) => {
      m.visible = active;
    });
  } else if (item.kind === 'blendshape') {
    blendshapesById.get(item.id)?.forEach((b) => {
      if (b.mesh.morphTargetInfluences) {
        b.mesh.morphTargetInfluences[b.index] = item.value;
      }
    });
  } else if (item.kind === 'expression' && vrm?.expressionManager) {
    vrm.expressionManager.setValue(item.targetName, item.value);
  }
}

export function applySavedTogglePreset(
  modelId: string,
  toggles: ModelToggleItem[],
  meshesById: Map<string, THREE.Object3D[]>,
  blendshapesById: Map<string, BlendshapeBinding[]>,
  vrm: VRM | null
): void {
  const preset = readAllTogglePresets()[modelId];
  if (!preset) return;

  for (let i = 0; i < toggles.length; i++) {
    const item = toggles[i];
    if (!(item.id in preset)) continue;
    const rawVal = preset[item.id];
    const numVal =
      typeof rawVal === 'number'
        ? Math.max(0, Math.min(1, rawVal))
        : rawVal
          ? 1
          : 0;
    applyToggleItemValueToScene(item, numVal, meshesById, blendshapesById, vrm);
  }
}

// ---------- In-Memory VR Preload Pool (Zero-Lag Spawning in VR) ----------

interface PreloadPoolEntry {
  asset: LoadedAvatarAsset;
  inUse: boolean;
}

const preloadedPool = new Map<string, PreloadPoolEntry>();
const preloadInFlight = new Map<string, Promise<LoadedAvatarAsset>>();

export function isModelPreloaded(modelId: string): boolean {
  return preloadedPool.has(modelId);
}

export async function preloadModelById(
  modelId: string,
  onProgress?: (msg: string, pct?: number) => void
): Promise<LoadedAvatarAsset> {
  const existing = preloadedPool.get(modelId);
  if (existing) return existing.asset;

  const inflight = preloadInFlight.get(modelId);
  if (inflight) return inflight;

  const promise = (async () => {
    const rec = await getStoredModel(modelId);
    if (!rec) throw new Error('Model not found');
    const asset = await loadAvatarFromRecord(rec, onProgress);
    preloadedPool.set(modelId, { asset, inUse: false });
    return asset;
  })();

  preloadInFlight.set(modelId, promise);
  try {
    return await promise;
  } finally {
    preloadInFlight.delete(modelId);
  }
}

export async function acquireAvatarAssetForSpawn(
  modelId: string,
  onProgress?: (msg: string, pct?: number) => void
): Promise<{ asset: LoadedAvatarAsset; isFromPool: boolean }> {
  const pooled = preloadedPool.get(modelId);
  if (pooled && !pooled.inUse) {
    pooled.inUse = true;
    applySavedTogglePreset(
      modelId,
      pooled.asset.toggles,
      pooled.asset.meshesById,
      pooled.asset.blendshapesById,
      pooled.asset.vrm
    );
    return { asset: pooled.asset, isFromPool: true };
  }

  if (!pooled) {
    const asset = await preloadModelById(modelId, onProgress);
    const entry = preloadedPool.get(modelId);
    if (entry && !entry.inUse) {
      entry.inUse = true;
      applySavedTogglePreset(
        modelId,
        asset.toggles,
        asset.meshesById,
        asset.blendshapesById,
        asset.vrm
      );
      return { asset, isFromPool: true };
    }
  }

  // Spawning a 2nd simultaneous copy while primary pooled instance is active
  const rec = await getStoredModel(modelId);
  if (!rec) throw new Error('Model not found');
  const fresh = await loadAvatarFromRecord(rec, onProgress);
  return { asset: fresh, isFromPool: false };
}

export function resetPooledAvatarToggles(modelId: string): void {
  clearModelTogglePreset(modelId);
  const entry = preloadedPool.get(modelId);
  if (!entry) return;
  const { asset } = entry;
  asset.toggles.forEach((item, idx) => {
    const defVal =
      asset.defaultToggleValues[idx] ?? (item.supportsSlider ? 0 : 1);
    applyToggleItemValueToScene(
      item,
      defVal,
      asset.meshesById,
      asset.blendshapesById,
      asset.vrm
    );
  });
}

export function releasePooledAvatarAsset(modelId: string): void {
  const entry = preloadedPool.get(modelId);
  if (!entry) return;
  const { asset } = entry;
  asset.sceneRoot.position.set(0, 0, 0);
  asset.sceneRoot.quaternion.identity();
  asset.sceneRoot.scale.setScalar(1);
  entry.inUse = false;
}

export function evictPreloadedModel(modelId: string): void {
  const entry = preloadedPool.get(modelId);
  if (!entry) return;
  entry.asset.sceneRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      const disposeMat = (m: THREE.Material | THREE.Material[] | undefined) => {
        if (!m) return;
        if (Array.isArray(m)) m.forEach((x) => x.dispose());
        else m.dispose();
      };
      disposeMat(obj.material);
      disposeMat(
        obj.userData.__origMaterial as
          | THREE.Material
          | THREE.Material[]
          | undefined
      );
      disposeMat(
        obj.userData.__celMaterial as
          | THREE.Material
          | THREE.Material[]
          | undefined
      );
    }
  });
  entry.asset.textures.forEach((t) => t.dispose());
  preloadedPool.delete(modelId);
}
