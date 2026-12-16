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
  UnityMaterialBinding,
  VrcActionTarget,
  VrcExtractedControl,
} from '../types/sanctuary';

const DB_NAME = 'sanctuary_vrm_library_v2';
const STORE_NAME = 'models';

const BLANK_1X1_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const yieldToMain = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listStoredModels(): Promise<ImportedModelSummary[]> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => {
        const rows = (req.result as ImportedModelRecord[]) || [];
        resolve(
          rows
            .map((r) => ({
              id: r.id,
              name: r.name,
              format: r.format,
              sourcePackage: r.sourcePackage,
              mergedCount: 1 + (r.extraModels?.length ?? 0),
              addedAt: r.addedAt,
            }))
            .sort((a, b) => b.addedAt - a.addedAt)
        );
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
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function deleteStoredModel(id: string): Promise<void> {
  evictPreloadedModel(id);
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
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

  records.sort((a, b) => {
    if (a.format === 'vrm' && b.format !== 'vrm') return -1;
    if (b.format === 'vrm' && a.format !== 'vrm') return 1;
    return b.data.byteLength - a.data.byteLength;
  });

  const primary = records[0];
  const extras: ExtraSubModel[] = [...(primary.extraModels ?? [])];
  const mergedAux: Record<string, ArrayBuffer> = { ...primary.auxFiles };
  const mergedMats: Record<string, UnityMaterialBinding> = {
    ...(primary.materialBindings ?? {}),
  };

  for (let i = 1; i < records.length; i++) {
    const sec = records[i];
    extras.push({ name: sec.name, format: sec.format, data: sec.data });
    if (sec.extraModels) extras.push(...sec.extraModels);
    Object.assign(mergedAux, sec.auxFiles);
    if (sec.materialBindings) Object.assign(mergedMats, sec.materialBindings);
  }

  const combined: ImportedModelRecord = {
    id: `merged_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    name: mergedName || primary.name,
    format: primary.format,
    sourcePackage: primary.sourcePackage,
    data: primary.data,
    extraModels: extras,
    auxFiles: mergedAux,
    materialBindings: mergedMats,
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
      (fullName.endsWith('/pathname') || fullName.endsWith('/asset'))
    ) {
      const fileData = bytes.slice(offset, offset + size);
      entries.push({ name: fullName, data: fileData });
    }
    offset += Math.ceil(size / 512) * 512;

    if (++count % 80 === 0) {
      const pct = Math.min(
        45,
        8 + Math.round((offset / Math.max(1, bytes.length)) * 37)
      );
      onProgress?.(`Reading package entries (${entries.length})...`, pct);
      await yieldToMain();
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
  const matName = nameMatch[1].trim();

  const findTexGuid = (slotName: string): string | undefined => {
    // Unity .mat YAML always uses `- _MainTex:` (with space after hyphen)
    const regex = new RegExp(
      `-\\s*${slotName}:[\\s\\S]{0,240}?guid:\\s*([0-9a-fA-F]{32})`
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
    findTexGuid('_AlbedoMap') ??
    findTexGuid('_DiffuseMap') ??
    findTexGuid('_Main2ndTex');

  const emissionTexKey = findTexGuid('_EmissionMap');

  let color: [number, number, number, number] | undefined;
  const colMatch = yamlText.match(
    /-\s*(?:_Color|_BaseColor|_MainColor):\s*\{r:\s*([\d.eE+-]+),\s*g:\s*([\d.eE+-]+),\s*b:\s*([\d.eE+-]+),\s*a:\s*([\d.eE+-]+)\}/
  );
  if (colMatch) {
    const r = Math.max(0, Math.min(1, parseFloat(colMatch[1]) || 0));
    const g = Math.max(0, Math.min(1, parseFloat(colMatch[2]) || 0));
    const b = Math.max(0, Math.min(1, parseFloat(colMatch[3]) || 0));
    const a = Math.max(0, Math.min(1, parseFloat(colMatch[4]) || 1));
    // Guard against Unity missing-shader magenta placeholder (1, 0, 1)
    const isErrorMagenta = r > 0.9 && g < 0.1 && b > 0.9;
    if (!isErrorMagenta) {
      color = [r, g, b, a];
    }
  }

  const modeMatch = yamlText.match(/_Mode:\s*(\d+)/);
  const modeVal = modeMatch ? parseInt(modeMatch[1], 10) : 0;
  const cutoffMatch = yamlText.match(/_Cutoff:\s*([\d.eE+-]+)/);
  const cutoffVal = cutoffMatch ? parseFloat(cutoffMatch[1]) || 0 : 0;
  const cullMatch = yamlText.match(/_Cull(?:Mode)?:\s*(\d+)/);
  const cullVal = cullMatch ? parseInt(cullMatch[1], 10) : -1;

  const isCutout =
    modeVal === 1 ||
    cutoffVal > 0.05 ||
    /_ALPHATEST_ON|_CUTOUT|cutout/i.test(yamlText);
  const isTransparent =
    !isCutout &&
    (modeVal === 2 ||
      modeVal === 3 ||
      /_ALPHABLEND_ON|_ALPHAPREMULTIPLY_ON/i.test(yamlText));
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
  rootMenuGuid?: string;
  hiddenNames: Set<string>;
  activeNames: Set<string>;
  physBoneNames: Set<string>;
}

function parseUnityPrefabs(prefabTexts: string[]): PrefabSummary {
  const referencedModelGuids = new Set<string>();
  const hiddenNames = new Set<string>();
  const activeNames = new Set<string>();
  const physBoneNames = new Set<string>();
  let rootMenuGuid: string | undefined;

  for (const text of prefabTexts) {
    // Find PrefabInstance m_SourcePrefab GUIDs (the actual FBXs used by the avatar prefab)
    const srcMatches = text.matchAll(
      /m_SourcePrefab:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/g
    );
    for (const m of srcMatches) {
      referencedModelGuids.add(m[1].toLowerCase());
    }

    // Find VRCAvatarDescriptor root expressionsMenu GUID
    const menuMatch = text.match(
      /expressionsMenu:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/
    );
    if (menuMatch && !rootMenuGuid) {
      rootMenuGuid = menuMatch[1].toLowerCase();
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
          if (actM) {
            if (actM[1] === '0') {
              hiddenNames.add(goName);
            } else {
              activeNames.add(goName);
            }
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

    // Extract VRCPhysBone (rootTransform) and DynamicBone (m_Root) targets
    const mbBlocks = text.split(/^--- !u!114 &/m);
    for (let i = 1; i < mbBlocks.length; i++) {
      const blk = mbBlocks[i];
      if (!/(?:rootTransform|m_Root):/i.test(blk)) continue;
      if (!/(?:spring|pull|stiffness|elasticity|immobile|damping|gravity)/i.test(blk)) continue;
      const rootRefM = blk.match(/(?:rootTransform|m_Root):\s*\{fileID:\s*(\d+)\}/);
      if (rootRefM && rootRefM[1] !== '0') {
        const tName = trIdToName.get(rootRefM[1]) ?? goIdToName.get(rootRefM[1]);
        if (tName) physBoneNames.add(tName);
      } else {
        const goRefM = blk.match(/m_GameObject:\s*\{fileID:\s*(\d+)\}/);
        const goName = goRefM ? goIdToName.get(goRefM[1]) : undefined;
        if (goName) physBoneNames.add(goName);
      }
    }
  }

  return {
    referencedModelGuids,
    rootMenuGuid,
    hiddenNames,
    activeNames,
    physBoneNames,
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

    const attr = attrM[1].trim();
    const rawPath = (pathM ? pathM[1] : '').trim();
    const leafName = getBaseName(rawPath);

    // Grab first keyframe value: `value: <num>` inside m_Curve
    const valM = blk.match(/m_Curve:[\s\S]{0,400}?\bvalue:\s*([\d.eE+-]+)/);
    if (!valM) continue;
    const val = parseFloat(valM[1]);
    if (!Number.isFinite(val)) continue;

    if (attr === 'm_IsActive' && leafName) {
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
    // 1) Map state fileID -> { name, motionGuid }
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
        const paramName = cm[2].trim();
        const threshold = parseFloat(cm[3]);
        // Only bind ON-activations (ConditionMode 1=If/True, 3=Greater, 6=Equals >= 0.5)
        if (
          paramName &&
          (mode === 1 || mode === 3 || (mode === 6 && threshold >= 0.5))
        ) {
          const targets = getAnimTargets(animGuid);
          if (targets.length > 0 && !paramMap.has(paramName)) {
            paramMap.set(paramName, targets);
          }
        }
      }
    }

    // 3) Also check BlendTree motion anims directly referenced with blend params
    const btBlocks = text.split(/^--- !u!206 &/m);
    for (let i = 1; i < btBlocks.length; i++) {
      const blk = btBlocks[i];
      const bpM = blk.match(/m_BlendParameter:\s*([^\r\n]+)/);
      if (!bpM) continue;
      const paramName = bpM[1].trim();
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

function parseVrcExpressionsMenus(
  assetTextsByGuid: Map<string, { pathname: string; text: string }>,
  rootMenuGuid: string | undefined,
  paramToActions: Map<string, VrcActionTarget[]>
): VrcExtractedControl[] {
  const menuAssets = new Map<string, string>();
  for (const [guid, entry] of assetTextsByGuid.entries()) {
    if (/\bcontrols:\s*\r?\n/m.test(entry.text) && /subMenu:|parameter:/i.test(entry.text)) {
      menuAssets.set(guid, entry.text);
    }
  }
  if (menuAssets.size === 0) return [];

  const results: VrcExtractedControl[] = [];
  const visitedMenus = new Set<string>();
  const seenKeys = new Set<string>();

  const walkMenu = (guid: string, folderHint: string, depth: number) => {
    if (depth > 5 || visitedMenus.has(guid)) return;
    visitedMenus.add(guid);
    const yaml = menuAssets.get(guid);
    if (!yaml) return;

    const controlsIdx = yaml.indexOf('controls:');
    if (controlsIdx < 0) return;
    const ctrlSection = yaml.slice(controlsIdx + 'controls:'.length);
    const items = ctrlSection.split(/\r?\n\s*-\s*name:\s*/);

    for (let i = 1; i < items.length; i++) {
      const blk = items[i];
      const label = blk.split(/\r?\n/)[0].trim();
      if (!label) continue;

      const typeM = blk.match(/\btype:\s*(\d+)/);
      const ctrlType = typeM ? parseInt(typeM[1], 10) : 102;
      const subMenuM = blk.match(/subMenu:\s*\{[^}]*guid:\s*([0-9a-fA-F]{32})/);
      const paramM = blk.match(/parameter:\s*[\r\n]+\s*name:\s*([^\r\n]+)/);
      const subParamM = blk.match(/subParameters:\s*[\r\n]+[\s\S]{0,120}?\bname:\s*([^\r\n]+)/);
      const paramName = (subParamM?.[1] || paramM?.[1] || '').trim();

      const isSubMenu = ctrlType === 3 || ctrlType === 103 || (Boolean(subMenuM) && !paramName);
      if (isSubMenu && subMenuM) {
        walkMenu(subMenuM[1].toLowerCase(), label, depth + 1);
        continue;
      }

      // Support Toggle(2/102), Button(1/101), RadialPuppet(5/201), TwoAxis/FourAxisPuppet(4/104/105)
      if (!paramName && ctrlType !== 2 && ctrlType !== 102) continue;
      const targets = paramName ? paramToActions.get(paramName) ?? [] : [];
      const supportsSlider =
        ctrlType === 4 ||
        ctrlType === 5 ||
        ctrlType === 104 ||
        ctrlType === 105 ||
        ctrlType === 201;
      const key = `${folderHint}::${label}::${paramName}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const category = classifyToggleCategory(
        supportsSlider ? 'blendshape' : 'mesh',
        `${folderHint} ${label} ${paramName}`
      );
      if (category === 'visemes') continue;

      results.push({
        id: `vrc:${results.length}_${paramName || label}`.replace(/\s+/g, '_'),
        label: cleanLabel(label) || label,
        folderHint,
        category,
        supportsSlider,
        defaultValue: 0,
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
  const tarBytes = ungzip(new Uint8Array(gzBuffer));
  await yieldToMain();
  const entries = await parseTarAsync(tarBytes, onProgress);
  const decoder = new TextDecoder('utf-8');

  const assetsByGuid = new Map<
    string,
    { pathname?: string; asset?: Uint8Array }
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
    }
    if (i % 80 === 0) await yieldToMain();
  }

  const matEntries: string[] = [];
  const prefabTexts: string[] = [];
  const controllerTexts: string[] = [];
  const animByGuid = new Map<string, string>();
  const assetTextsByGuid = new Map<string, { pathname: string; text: string }>();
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
    if (processed % 60 === 0) {
      const pct = 46 + Math.round((processed / Math.max(1, total)) * 32);
      onProgress?.(`Indexing package assets (${processed}/${total})...`, pct);
      await yieldToMain();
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
      prefabTexts.push(decoder.decode(item.asset));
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

  // 3) Extract Unity Prefab defaults + VRChat Expressions Menu controls
  const prefabInfo = parseUnityPrefabs(prefabTexts);
  const paramToActions = parseUnityControllerBindings(controllerTexts, animByGuid);
  const vrcControls = parseVrcExpressionsMenus(
    assetTextsByGuid,
    prefabInfo.rootMenuGuid,
    paramToActions
  );

  // 4) Filter & prioritize modelAssets (avoid Quest/backup/collider/animation-only FBX bloat!)
  const isNonBodyUtilityFbx = (m: { pathname: string; name: string; bytes: Uint8Array }) =>
    /(?:collider|hitbox|gogoloco|sps_|dps_|probe|dummy|pose|anim(?:ation)?s?\b|_quest\b|android|\blod\d\b|backup|_old\b)/i.test(
      m.pathname
    ) || (m.bytes.byteLength < 6_000 && modelAssets.length > 1);

  let filteredModels = modelAssets.filter((m) => !isNonBodyUtilityFbx(m));
  if (filteredModels.length === 0) filteredModels = modelAssets;

  // If Prefab explicitly references model GUIDs, keep prefab-referenced models + true outfit FBXs
  const prefabModels = filteredModels.filter((m) =>
    prefabInfo.referencedModelGuids.has(m.guid)
  );
  if (prefabModels.length > 0) {
    filteredModels = prefabModels;
  }

  filteredModels.sort((a, b) => {
    if (a.format === 'vrm' && b.format !== 'vrm') return -1;
    if (b.format === 'vrm' && a.format !== 'vrm') return 1;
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
  rawName: string
): ToggleCategory {
  if (
    kind === 'blendshape' &&
    /^(vrc\.v_|vrc\.sil|viseme|mth_a|mth_i|mth_u|mth_e|mth_o)/i.test(rawName)
  ) {
    return 'visemes';
  }
  if (
    /\bnsfw\b|lingerie|underwear|bra\b|_bra\b|pantie|panties|thong|gstring|g_string|bikini|pastie|nipple|boob|breast|oppai|cleavage|crotch|groin|nude|naked|bare\b|topless|bottomless|undress|strip|uncensor|censor|lewd|erotic|adult|mature|intimate|bondage|harness|latex|fishnet|garter|sheer|ahegao|heart_?eye|drool|saliva|dps|sps|tpa|penetrator|orifice|toy|vib|plug/i.test(
      rawName
    )
  ) {
    return 'nsfw';
  }
  if (
    kind === 'expression' ||
    /blink|wink|smile|happy|sad|angry|sorrow|fun|surprised|shock|blush|shy|cry|tear|pout|smug|tongue|blep|fang|pupil|eye|brow|mouth|cheek|fcl_|mth_|eyelid|iris|vrc\.blink/i.test(
      rawName
    )
  ) {
    return 'expressions';
  }
  if (
    /shirt|top|blouse|sweater|hoodie|jacket|coat|skirt|pants|shorts|jeans|dress|kimono|uniform|swim|socks|stocking|tights|shoe|boot|heel|sandal|glove|sleeve|belt|apron|corset|vest|outfit|costume|cloth|garment|cardigan|tie|scarf|ribbon|cape|cuff|lace|bodysuit|blazer|leotard|collar/i.test(
      rawName
    )
  ) {
    return 'outfits';
  }
  if (
    /hair|bang|ponytail|twin|ahoge|braid|bun|hat|cap|beret|beanie|glasses|goggles|mask|ear|horn|halo|headband|hairpin|bow|crown|tiara|wig/i.test(
      rawName
    )
  ) {
    return 'hair';
  }
  if (
    /wing|tail|choker|necklace|ring|bracelet|anklet|earring|piercing|bag|backpack|purse|plush|prop|sword|katana|wand|staff|gun|phone|umbrella|fan|bell|feather|accessory|acc_/i.test(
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

async function parseSingleSubModel(
  format: ImportedModelFormat,
  data: ArrayBuffer,
  manager: THREE.LoadingManager,
  isPrimary = true
): Promise<{ root: THREE.Group; vrm: VRM | null }> {
  await yieldToMain();
  if (format === 'fbx') {
    const loader = new FBXLoader(manager);
    const fbxGroup = loader.parse(data, '');
    fbxGroup.updateMatrixWorld(true);
    if (isPrimary) {
      const box = new THREE.Box3().setFromObject(fbxGroup);
      const size = box.getSize(new THREE.Vector3());
      if (isFinite(size.y) && (size.y > 2.4 || (size.y > 0.01 && size.y < 0.4))) {
        fbxGroup.scale.setScalar(1.58 / size.y);
      }
    }
    return { root: fbxGroup, vrm: null };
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
    return { root: vrm.scene, vrm };
  }
  return { root: gltf.scene, vrm: null };
}

function normalizeBoneKey(name: string): string {
  let clean = name
    .replace(/^.*[|:]/, '')
    .replace(/^mixamorig/i, '')
    .replace(/(?:\.\d+|_\d+)$/, '')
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

function findPrimaryBone(
  primaryBones: Map<string, THREE.Bone>,
  name: string
): THREE.Bone | undefined {
  return (
    primaryBones.get(name) ??
    primaryBones.get(name.toLowerCase()) ??
    primaryBones.get(normalizeBoneKey(name))
  );
}

function findLandmarkBone(
  root: THREE.Group,
  pattern: RegExp
): THREE.Bone | null {
  let found: THREE.Bone | null = null;
  root.traverse((obj) => {
    if (!found && (obj as THREE.Bone).isBone && pattern.test(obj.name)) {
      found = obj as THREE.Bone;
    }
  });
  return found;
}

function computeSkeletonBasis(
  pairs: { prim: THREE.Bone; extra: THREE.Bone }[],
  side: 'prim' | 'extra'
): THREE.Matrix4 | null {
  const findPair = (re: RegExp) =>
    pairs.find((p) => re.test(normalizeBoneKey(p.prim.name)))?.[side] ?? null;
  const hips = findPair(/hips/);
  const top = findPair(/^(?:head|neck|upperchest|chest|spine)$/);
  const left =
    findPair(/left(?:upperarm|shoulder)/) ??
    findPair(/leftupperleg/);
  const right =
    findPair(/right(?:upperarm|shoulder)/) ??
    findPair(/rightupperleg/);

  if (!hips || !top || !left || !right) return null;

  const pHips = new THREE.Vector3();
  const pTop = new THREE.Vector3();
  const pLeft = new THREE.Vector3();
  const pRight = new THREE.Vector3();
  hips.getWorldPosition(pHips);
  top.getWorldPosition(pTop);
  left.getWorldPosition(pLeft);
  right.getWorldPosition(pRight);

  const xAxis = pRight.clone().sub(pLeft);
  const yAxis = pTop.clone().sub(pHips);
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

function attachExtraModelToPrimary(
  primaryRoot: THREE.Group,
  extraRoot: THREE.Group,
  extraName: string
): void {
  primaryRoot.updateMatrixWorld(true);
  extraRoot.updateMatrixWorld(true);

  const primaryMeshNames = new Set<string>();
  const primaryMeshVertCounts = new Map<string, number>();
  primaryRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      if (obj.name) {
        const nk = normalizeMatKey(obj.name);
        primaryMeshNames.add(nk);
        const vc = obj.geometry?.attributes?.position?.count ?? 0;
        if (vc > 0) primaryMeshVertCounts.set(nk, vc);
      }
    }
  });

  // Check if extraRoot is a duplicate full avatar body rather than an outfit add-on
  let extraMeshCount = 0;
  let duplicateMeshCount = 0;
  extraRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      extraMeshCount++;
      if (obj.name && primaryMeshNames.has(normalizeMatKey(obj.name))) {
        duplicateMeshCount++;
      }
    }
  });
  const isDuplicateAvatarVariant =
    extraMeshCount >= 2 && duplicateMeshCount / extraMeshCount >= 0.55;

  const primaryBones = buildBoneLookup(primaryRoot);
  const primaryHips =
    findLandmarkBone(primaryRoot, /hips|pelvis/i) ?? primaryRoot;
  const primaryHead =
    findLandmarkBone(primaryRoot, /^(mixamorig:)?head$/i) ?? primaryHips;

  const matchedPairs: { prim: THREE.Bone; extra: THREE.Bone }[] = [];
  extraRoot.traverse((obj) => {
    if ((obj as THREE.Bone).isBone) {
      const prim = findPrimaryBone(primaryBones, obj.name);
      if (prim) {
        matchedPairs.push({ prim, extra: obj as THREE.Bone });
      }
    }
  });

  // 1) Align extraRoot scale, character-basis orientation & anchor position 1:1
  if (matchedPairs.length >= 2) {
    let bestSpanPrim = 0;
    let bestSpanExtra = 0;
    const pA = new THREE.Vector3();
    const pB = new THREE.Vector3();
    const eA = new THREE.Vector3();
    const eB = new THREE.Vector3();

    const sampleCount = Math.min(matchedPairs.length, 48);
    for (let i = 0; i < sampleCount; i++) {
      for (let j = i + 1; j < sampleCount; j++) {
        matchedPairs[i].prim.getWorldPosition(pA);
        matchedPairs[j].prim.getWorldPosition(pB);
        matchedPairs[i].extra.getWorldPosition(eA);
        matchedPairs[j].extra.getWorldPosition(eB);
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
      if (Math.abs(ratio - 1) > 0.01) {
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
      const anchor =
        matchedPairs.find((p) => /hips|pelvis/i.test(p.prim.name)) ??
        matchedPairs.find((p) => /spine|chest/i.test(p.prim.name)) ??
        matchedPairs[0];
      const primQ = new THREE.Quaternion();
      const extraQ = new THREE.Quaternion();
      anchor.prim.getWorldQuaternion(primQ);
      anchor.extra.getWorldQuaternion(extraQ);
      const rotDelta = primQ.clone().multiply(extraQ.clone().invert());
      if (2 * Math.acos(Math.min(1, Math.abs(rotDelta.w))) > 0.08) {
        extraRoot.quaternion.premultiply(rotDelta);
        extraRoot.updateMatrixWorld(true);
      }
    }

    const anchor =
      matchedPairs.find((p) => /hips|pelvis/i.test(p.prim.name)) ??
      matchedPairs.find((p) => /spine|chest/i.test(p.prim.name)) ??
      matchedPairs[0];
    const primP = new THREE.Vector3();
    const extraP = new THREE.Vector3();
    anchor.prim.getWorldPosition(primP);
    anchor.extra.getWorldPosition(extraP);
    extraRoot.position.add(primP.sub(extraP));
    extraRoot.updateMatrixWorld(true);
  } else {
    const extraBox = new THREE.Box3().setFromObject(extraRoot);
    const extraSize = extraBox.getSize(new THREE.Vector3());
    if (isFinite(extraSize.y) && extraSize.y > 4) {
      extraRoot.scale.multiplyScalar(0.01);
      extraRoot.updateMatrixWorld(true);
    }
  }

  // 2) Match limb rest-pose angles (e.g. T-pose outfit -> A-pose avatar) and bake if needed!
  let poseBaked = false;
  const poseSegments: [RegExp, RegExp][] = [
    [/^leftupperarm$/, /^leftlowerarm$/],
    [/^rightupperarm$/, /^rightlowerarm$/],
    [/^leftlowerarm$/, /^lefthand$/],
    [/^rightlowerarm$/, /^righthand$/],
    [/^leftupperleg$/, /^leftlowerleg$/],
    [/^rightupperleg$/, /^rightlowerleg$/],
    [/^leftlowerleg$/, /^leftfoot$/],
    [/^rightlowerleg$/, /^rightfoot$/],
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

    if (dPrim.angleTo(dExtra) > 0.08) {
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
      const isExactDuplicateMesh =
        primVc !== undefined && vc > 0 && Math.abs(primVc - vc) <= 4;

      // Skip duplicate base body/hands/head/eye meshes from extra FBXs so we don't stack overlapping bodies!
      const isAnatomicalBase =
        /^(?:body|base(?:_?body)?|female_?body|male_?body|avatar_?body|face|head|hands?|arms?|legs?|feet|foot|toes?|fingers?|nails?|fingernails?|toenails?|ears?|lips?|nose|skin|torso|eyes?|eyeball(?:s)?|teeth|tongue|gums|eyelash(?:es)?|eyebrow(?:s)?|nipple(?:s)?|areola|cornea|tear(?:line)?)(?:[._\s-]*(?:\d+|mesh|geo))?$/i.test(
          obj.name || ''
        );
      if (
        isExactDuplicateMesh ||
        (isDuplicateAvatarVariant && isAnatomicalBase) ||
        (nk && isAnatomicalBase && primaryMeshNames.has(nk))
      ) {
        return;
      }

      if (obj instanceof THREE.SkinnedMesh) {
        skinnedMeshes.push(obj);
      } else {
        let targetParent: THREE.Object3D =
          /eye|iris|lash|brow|hair|hat|ear|horn|glass|head/i.test(obj.name)
            ? primaryHead
            : primaryHips;
        let cur: THREE.Object3D | null = obj.parent;
        while (cur && cur !== extraRoot) {
          if ((cur as THREE.Bone).isBone) {
            const matched = findPrimaryBone(primaryBones, cur.name);
            targetParent = matched ?? cur;
            break;
          }
          cur = cur.parent;
        }
        rigidMeshes.push({ mesh: obj, targetParent });
      }
    }
  });

  // If outfit rest pose was adjusted to fit primary avatar, bake skinned vertices into geometry before rebinding!
  if (poseBaked) {
    const vPos = new THREE.Vector3();
    for (const sm of skinnedMeshes) {
      const posAttr = sm.geometry?.attributes?.position;
      if (!posAttr) continue;
      sm.bindMode = THREE.AttachedBindMode;
      sm.updateMatrixWorld(true);
      sm.skeleton.update();
      for (let v = 0; v < posAttr.count; v++) {
        sm.getVertexPosition(v, vPos);
        posAttr.setXYZ(v, vPos.x, vPos.y, vPos.z);
      }
      posAttr.needsUpdate = true;
      sm.geometry.computeVertexNormals();
      sm.geometry.computeBoundingSphere();
    }
  }

  // 3) Re-parent EVERY unmatched bone AND any non-Bone skeleton joint node onto primaryRoot
  const skeletonNodes = new Set<THREE.Object3D>();
  for (const sm of skinnedMeshes) {
    for (const b of sm.skeleton.bones) skeletonNodes.add(b);
  }

  const topUnmatchedRoots: { node: THREE.Object3D; target: THREE.Object3D }[] = [];
  extraRoot.traverse((obj) => {
    const isJoint = (obj as THREE.Bone).isBone || skeletonNodes.has(obj);
    if (!isJoint) return;
    if (findPrimaryBone(primaryBones, obj.name)) return;

    const parentIsUnmatchedJoint =
      obj.parent &&
      ((obj.parent as THREE.Bone).isBone || skeletonNodes.has(obj.parent)) &&
      !findPrimaryBone(primaryBones, obj.parent.name);
    if (parentIsUnmatchedJoint) return;

    let target: THREE.Object3D = primaryHips;
    let cur: THREE.Object3D | null = obj.parent;
    while (cur && cur !== extraRoot) {
      if ((cur as THREE.Bone).isBone || skeletonNodes.has(cur)) {
        const matchedAnc = findPrimaryBone(primaryBones, cur.name);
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
    item.target.attach(item.node);
  }

  primaryRoot.updateMatrixWorld(true);
  extraRoot.updateMatrixWorld(true);

  const wrapper = new THREE.Group();
  wrapper.name = extraName;
  primaryRoot.add(wrapper);
  wrapper.updateMatrixWorld(true);

  // 4) Rebind SkinnedMeshes cleanly onto aligned bones inside primaryRoot
  for (const sm of skinnedMeshes) {
    wrapper.attach(sm);
    sm.bindMode = THREE.AttachedBindMode;
    sm.updateMatrixWorld(true);

    const newBones: THREE.Bone[] = [];
    for (let i = 0; i < sm.skeleton.bones.length; i++) {
      const oldBone = sm.skeleton.bones[i];
      const match = findPrimaryBone(primaryBones, oldBone.name);
      const targetBone = match ?? oldBone;

      // Strict guarantee: ZERO bones may remain outside primaryRoot!
      if (!isDescendantOf(targetBone, primaryRoot)) {
        primaryHips.attach(targetBone);
      }
      targetBone.updateMatrixWorld(true);
      newBones.push(targetBone);
    }

    // Skeleton.calculateInverses() computes inv(bone.matrixWorld) matching bindMatrix = sm.matrixWorld
    const newSkel = new THREE.Skeleton(newBones);
    newSkel.calculateInverses();
    sm.bind(newSkel, sm.matrixWorld.clone());
  }

  for (const rm of rigidMeshes) {
    if (!isDescendantOf(rm.targetParent, primaryRoot)) {
      primaryHips.attach(rm.mesh);
    } else {
      rm.targetParent.attach(rm.mesh);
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

  const auxKeys = Object.keys(record.auxFiles || {});
  const maxTexDim = auxKeys.length > 16 ? 512 : 1024;

  // Pre-build blob URLs ONLY for native browser-decodable raster images;
  // .tga and .psd are decoded explicitly into CanvasTextures!
  for (const key of auxKeys) {
    const lower = key.toLowerCase();
    if (!lower.endsWith('.tga') && !lower.endsWith('.psd') && !lower.endsWith('.bin')) {
      const blobUrl = URL.createObjectURL(new Blob([record.auxFiles[key]]));
      cleanupUrls.push(blobUrl);
      auxBlobUrls.set(key, blobUrl);
    }
  }

  let pendingLoads = 0;
  let resolveAllPending: (() => void) | null = null;
  const manager = new THREE.LoadingManager();
  manager.onStart = () => {
    pendingLoads++;
  };
  manager.onLoad = () => {
    pendingLoads = 0;
    resolveAllPending?.();
  };
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    const matchKey = findMatchingAuxKey(auxKeys, url);
    if (matchKey && auxBlobUrls.has(matchKey)) {
      return auxBlobUrls.get(matchKey)!;
    }
    // Never let FBXLoader fetch nonexistent paths from the Vite server
    return BLANK_1X1_PNG;
  });

  onProgress?.(`Parsing ${record.name}...`, 15);
  const primary = await parseSingleSubModel(record.format, record.data, manager, true);
  const innerRoot = primary.root;
  const vrm = primary.vrm;

  if (record.extraModels && record.extraModels.length > 0) {
    for (let i = 0; i < record.extraModels.length; i++) {
      const sub = record.extraModels[i];
      const pct = 20 + Math.round(((i + 1) / record.extraModels.length) * 20);
      onProgress?.(
        `Merging outfit/part ${i + 1}/${record.extraModels.length}...`,
        pct
      );
      await yieldToMain();
      try {
        const extra = await parseSingleSubModel(sub.format, sub.data, manager, false);
        attachExtraModelToPrimary(innerRoot, extra.root, sub.name);
      } catch {
        // Skip non-mesh helper FBXs
      }
    }
  }

  // Wait briefly for any async TextureLoader requests started by FBXLoader before downscaling
  if (pendingLoads > 0) {
    await Promise.race([
      new Promise<void>((res) => {
        resolveAllPending = res;
      }),
      new Promise<void>((res) => setTimeout(res, 450)),
    ]);
  }

  const flipYForModel = record.format === 'fbx';
  const getTex = async (texKey: string): Promise<THREE.Texture | null> => {
    const cacheKey = `${texKey}::${flipYForModel ? 'f1' : 'f0'}`;
    if (decodedTextures.has(cacheKey)) return decodedTextures.get(cacheKey)!;
    const buf = record.auxFiles[texKey];
    if (!buf) return null;
    try {
      await yieldToMain();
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
    }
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
      obj.frustumCulled = true;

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

        // Check if current map is broken/placeholder 1x1 from missing FBX relative path
        const hasRealMap = Boolean(
          stdMat.map &&
            stdMat.map.image &&
            (stdMat.map.image as { width?: number }).width &&
            (stdMat.map.image as { width: number }).width > 2
        );
        if (stdMat.map && !hasRealMap) {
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

        if (!isMToon) {
          const matName = mat.name || '';
          const binding =
            matBindings[matName] ??
            matBindings[matName.toLowerCase()] ??
            matBindings[normalizeMatKey(matName)];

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
            if (binding.isCutout) {
              stdMat.alphaTest = 0.42;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
              stdMat.side = THREE.DoubleSide;
            } else if (binding.isTransparent) {
              stdMat.transparent = true;
              stdMat.depthWrite = false;
              stdMat.side = THREE.DoubleSide;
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
          } else if (!stdMat.map && matName && auxKeys.length > 0) {
            const cleanMat = normalizeMatKey(matName);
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
          if (/hair|lash|brow|skirt|cloth|cape|ribbon|lace|frill/i.test(matName + obj.name)) {
            stdMat.side = THREE.DoubleSide;
            if (stdMat.transparent && stdMat.alphaTest === 0) {
              stdMat.alphaTest = 0.38;
              stdMat.transparent = false;
              stdMat.depthWrite = true;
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
    for (let i = 0; i < materialFixes.length; i += 6) {
      const done = Math.min(i + 6, materialFixes.length);
      const pct = 45 + Math.round((done / materialFixes.length) * 40);
      onProgress?.(
        `Decoding textures (${done}/${materialFixes.length})...`,
        pct
      );
      await Promise.all(materialFixes.slice(i, i + 6));
    }
  }

  cleanupUrls.forEach((u) => URL.revokeObjectURL(u));
  cleanupUrls.length = 0;

  // Attach any primary-model rigid meshes sibling to Armature onto head/hips so they never detach during ragdoll
  const primHeadNode =
    findLandmarkBone(innerRoot, /^(mixamorig:)?head$/i) ??
    findLandmarkBone(innerRoot, /hips|pelvis/i);
  const primHipsNode = findLandmarkBone(innerRoot, /hips|pelvis/i);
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
        const t = /eye|iris|lash|brow|hair|hat|ear|horn|glass|head/i.test(obj.name)
          ? primHeadNode
          : primHipsNode;
        if (t) orphanPrimRigids.push({ mesh: obj, target: t });
      }
    }
  });
  orphanPrimRigids.forEach((o) => o.target.attach(o.mesh));

  // Also ensure every SkinnedMesh on primary/extra uses AttachedBindMode and has all skeleton bones inside innerRoot
  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.SkinnedMesh) {
      obj.bindMode = THREE.AttachedBindMode;
      for (const b of obj.skeleton.bones) {
        if (b && !isDescendantOf(b, innerRoot)) {
          (primHipsNode ?? innerRoot).attach(b);
        }
      }
    }
  });

  // Wrap innerRoot inside outer sceneRoot so floor-level offset is NEVER overwritten by physics!
  innerRoot.updateMatrixWorld(true);
  const initBox = new THREE.Box3().setFromObject(innerRoot);
  if (isFinite(initBox.min.y)) {
    innerRoot.position.y -= initBox.min.y;
  }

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
    const minDelta = Math.max(0.0004, diag * 0.0012);
    const arr = attr.array as ArrayLike<number>;
    const step = Math.max(1, Math.floor(arr.length / 450));
    for (let k = 0; k < arr.length; k += step) {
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

  const isCoreAnatomicalMesh = (name: string): boolean =>
    /^(?:body|base(?:_?body)?|face|head|eyelash(?:es)?|eyebrow(?:s)?|eyes?|eye_?(?:l|r|left|right)|eyeball(?:s)?|teeth|tongue|gums|cornea|tear(?:line)?|highlight)(?:[._\s-]*(?:\d+|mesh))?$/i.test(
      name.trim()
    );

  // Build full internal mesh & blendshape registries first (so VRC controls can drive ANY target!)
  const allMeshesForCount: string[] = [];
  innerRoot.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh) {
      const rawName = obj.name || `Part_${unnamedIdx++}`;
      const isUtilityMesh =
        /^(collider|bounds|raycast|gizmo|armature|__proxy|shadowplane)/i.test(
          rawName
        );
      if (!isUtilityMesh) {
        const nk = normalizeMatKey(rawName);
        if (hiddenSet.has(nk) && !activeSet.has(nk)) {
          obj.visible = false;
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

      // Determine current initial state of this VRChat toggle from scene visibility/weights
      let initVal = ctrl.defaultValue;
      const firstT = resolvedTargets[0];
      if (firstT.type === 'mesh') {
        const mList = meshesById.get(`mesh:${firstT.targetName}`);
        if (mList && mList.length > 0) {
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
      const convert = (m: THREE.Material) => {
        const cached = matPairCache.get(m);
        if (cached) return cached;
        const built = buildCelShadedMaterial(m);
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
