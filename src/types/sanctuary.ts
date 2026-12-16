export type RoomTheme = 'loft' | 'tatami' | 'terrace' | 'passthrough';

export type LightingPreset = 'sunset' | 'night' | 'morning' | 'lofi';

export type CharacterPhysicsMode = 'sleep' | 'stand' | 'sit';

export type ImportedModelFormat = 'vrm' | 'glb' | 'fbx';

export interface ExtraSubModel {
  name: string;
  format: ImportedModelFormat;
  data: ArrayBuffer;
}

export interface UnityMaterialBinding {
  name: string;
  mainTexKey?: string;
  emissionTexKey?: string;
  color?: [number, number, number, number];
  isCutout?: boolean;
  isTransparent?: boolean;
  doubleSide?: boolean;
}

export interface VrcActionTarget {
  type: 'mesh' | 'blendshape';
  targetName: string;
  onValue: number;
  offValue: number;
}

export interface VrcExtractedControl {
  id: string;
  label: string;
  folderHint?: string;
  category: ToggleCategory;
  supportsSlider: boolean;
  defaultValue: number;
  targets: VrcActionTarget[];
}

export interface ImportedModelRecord {
  id: string;
  name: string;
  format: ImportedModelFormat;
  sourcePackage?: string;
  data: ArrayBuffer;
  extraModels?: ExtraSubModel[];
  auxFiles: Record<string, ArrayBuffer>;
  materialBindings?: Record<string, UnityMaterialBinding>;
  vrcControls?: VrcExtractedControl[];
  prefabHiddenMeshes?: string[];
  prefabActiveMeshes?: string[];
  physBoneNames?: string[];
  addedAt: number;
}

export interface ImportedModelSummary {
  id: string;
  name: string;
  format: ImportedModelFormat;
  sourcePackage?: string;
  mergedCount: number;
  addedAt: number;
}

export type ModelToggleKind = 'mesh' | 'blendshape' | 'expression' | 'vrc';

export type ToggleCategory =
  | 'outfits'
  | 'hair'
  | 'accessories'
  | 'nsfw'
  | 'expressions'
  | 'body'
  | 'visemes';

export type GrabBehavior = 'physics' | 'pin';

export interface ModelToggleItem {
  id: string;
  kind: ModelToggleKind;
  category: ToggleCategory;
  label: string;
  targetName: string;
  active: boolean;
  value: number;
  supportsSlider: boolean;
  vrcTargets?: VrcActionTarget[];
}

export interface SpawnedCharacterInfo {
  instanceId: string;
  modelId: string;
  name: string;
  mode: CharacterPhysicsMode;
  scale: number;
  pinnedCount: number;
  toggles: ModelToggleItem[];
}

export interface RoomState {
  theme: RoomTheme;
  lighting: LightingPreset;
  gravityEnabled: boolean;
  grabBehavior: GrabBehavior;
  celShaded: boolean;
}

export interface XrSupportStatus {
  vrSupported: boolean;
  arSupported: boolean;
  checked: boolean;
  activeMode: 'none' | 'vr' | 'ar' | 'desktop_sim';
}

export const INITIAL_ROOM_STATE: RoomState = {
  theme: 'loft',
  lighting: 'sunset',
  gravityEnabled: true,
  grabBehavior: 'physics',
  celShaded: false,
};
