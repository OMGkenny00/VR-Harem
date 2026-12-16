export type RoomTheme = 'loft' | 'tatami' | 'terrace' | 'passthrough';

export type LightingPreset = 'sunset' | 'night' | 'morning' | 'lofi';

export type CharacterPhysicsMode =
  | 'sleep'
  | 'stand'
  | 'sit'
  | 'kneel'
  | 'all_fours'
  | 'recline'
  | 'lie_back';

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

export interface UnityJointConstraintSpec {
  targetBone: string;
  connectedBone?: string;
  kind: 'character' | 'configurable' | 'hinge';
  twistMinDeg?: number;
  twistMaxDeg?: number;
  swing1Deg?: number;
  swing2Deg?: number;
  hingeMinDeg?: number;
  hingeMaxDeg?: number;
  angularXFree?: boolean;
  angularYFree?: boolean;
  angularZFree?: boolean;
}

export interface UnityPhysBoneConstraintSpec {
  rootBone: string;
  limitType?: number;
  maxAngleXDeg?: number;
  maxAngleZDeg?: number;
  limitRotationDeg?: [number, number, number];
  pull?: number;
  spring?: number;
  stiffness?: number;
  gravity?: number;
  immobile?: number;
  radius?: number;
  ignoreBones?: string[];
}

export interface UnityTransformConstraintSource {
  sourceBone: string;
  weight: number;
}

export interface UnityTransformConstraintSpec {
  targetBone: string;
  kind: 'rotation' | 'position' | 'parent' | 'aim' | 'lookAt' | 'scale';
  weight: number;
  sources: UnityTransformConstraintSource[];
  affectRotation?: [boolean, boolean, boolean];
  affectTranslation?: [boolean, boolean, boolean];
  aimVector?: [number, number, number];
  upVector?: [number, number, number];
}

export interface UnityPackageConstraints {
  joints?: UnityJointConstraintSpec[];
  physBones?: UnityPhysBoneConstraintSpec[];
  transforms?: UnityTransformConstraintSpec[];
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
  unityConstraints?: UnityPackageConstraints;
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

export type GrabReach = 'far' | 'close';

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
  lookAtPlayer: boolean;
  thrustEnabled: boolean;
  thrustSpeed: number;
  toggles: ModelToggleItem[];
}

export interface RoomState {
  theme: RoomTheme;
  lighting: LightingPreset;
  grabBehavior: GrabBehavior;
  grabReach: GrabReach;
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
  grabBehavior: 'physics',
  grabReach: 'far',
  celShaded: false,
};
