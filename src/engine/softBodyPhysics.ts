import { VRM } from '@pixiv/three-vrm';
import * as THREE from 'three';
import { ModelToggleItem } from '../types/sanctuary';

export type MeshPhysicsRole =
  | 'hair'
  | 'cloth_flow'
  | 'cloth_top'
  | 'cloth_fitted'
  | 'body'
  | 'none';

export interface MappedStructuralBones {
  hips: THREE.Object3D | null;
  spine: THREE.Object3D | null;
  chest: THREE.Object3D | null;
  head: THREE.Object3D | null;
  leftEye: THREE.Object3D | null;
  rightEye: THREE.Object3D | null;
  leftUpperArm: THREE.Object3D | null;
  leftLowerArm: THREE.Object3D | null;
  leftHand: THREE.Object3D | null;
  rightUpperArm: THREE.Object3D | null;
  rightLowerArm: THREE.Object3D | null;
  rightHand: THREE.Object3D | null;
  leftUpperLeg: THREE.Object3D | null;
  leftLowerLeg: THREE.Object3D | null;
  leftFoot: THREE.Object3D | null;
  rightUpperLeg: THREE.Object3D | null;
  rightLowerLeg: THREE.Object3D | null;
  rightFoot: THREE.Object3D | null;
}

export interface SoftPhysicsUniforms {
  uPhysTime: { value: number };
  uBodyScale: { value: number };
  uFloorY: { value: number };
  uWindAmp: { value: number };
  uWindDir: { value: THREE.Vector3 };
  uHairLagW: { value: THREE.Vector3 };
  uClothLagW: { value: THREE.Vector3 };
  uClothFlare: { value: number };
  uClothRippleAmp: { value: number };
  uBoobDispL: { value: THREE.Vector3 };
  uBoobDispR: { value: THREE.Vector3 };
  uButtDisp: { value: THREE.Vector3 };
  uHeadCenterW: { value: THREE.Vector3 };
  uHeadRadius: { value: number };
  uChestCenterW: { value: THREE.Vector3 };
  uChestRadius: { value: number };
  uPelvisCenterW: { value: THREE.Vector3 };
  uPelvisRadius: { value: number };
  uLThighTopW: { value: THREE.Vector3 };
  uLThighBotW: { value: THREE.Vector3 };
  uRThighTopW: { value: THREE.Vector3 };
  uRThighBotW: { value: THREE.Vector3 };
  uThighRadius: { value: number };
}

export interface SoftBodySpringState {
  initialized: boolean;
  prevHeadPosW: THREE.Vector3;
  prevChestPosW: THREE.Vector3;
  prevPelvisPosW: THREE.Vector3;
  prevHeadVelW: THREE.Vector3;
  prevChestVelW: THREE.Vector3;
  prevPelvisVelW: THREE.Vector3;
  prevChestQuat: THREE.Quaternion;
  prevPelvisQuat: THREE.Quaternion;
  hairLagW: THREE.Vector3;
  hairLagVelW: THREE.Vector3;
  clothLagW: THREE.Vector3;
  clothLagVelW: THREE.Vector3;
  clothFlare: number;
  clothRippleAmp: number;
  boobDispL: THREE.Vector3;
  boobVelL: THREE.Vector3;
  boobDispR: THREE.Vector3;
  boobVelR: THREE.Vector3;
  buttDisp: THREE.Vector3;
  buttVel: THREE.Vector3;
  prevThrustVal: number;
  handBoobPushL: THREE.Vector3;
  handBoobPushR: THREE.Vector3;
  handButtPush: THREE.Vector3;
  handHairPush: THREE.Vector3;
}

const RIGID_EXCLUDE_RE =
  /(?:eye(?:ball|lash|brow|s)?|lash|brow|iris|pupil|cornea|tear|highlight|teeth|tooth|tongue|gums|mouth|nail|shoe|boot|heel|sandal|sneaker|slipper|footwear|sole|sock_?sole|glass|glasses|goggle|visor|monocle|mask|helmet|crown|tiara|halo|headset|headphone|earphone|ring|watch|bracelet|anklet|necklace|choker_?ring|piercing|sword|katana|gun|pistol|rifle|wand|staff|shield|prop_|phone|umbrella|collider|shadowplane|__proxy)/i;

const HAIR_RE =
  /(?:hair|kami|bangs?|maegami|ushiro|yoko|ponytail|twin(?:tail)?|pigtail|ahoge|braid|\bbun\b|\blocks?\b|strand|wig|fringe|sideburn|back_?hair|front_?hair|side_?hair|fluff|kemono_?ear|cat_?ear|fox_?ear|bunny_?ear|rabbit_?ear|wolf_?ear|dog_?ear|髪|ヘア|ツインテ|ポニテ|前髪|後髪)/i;

const FLOW_CLOTH_RE =
  /(?:skirt|dress|onepiece|gown|tutu|coat|trench|cape|cloak|mantle|kimono|yukata|hakama|apron|sash|ribbon|\bbow\b|necktie|\btie\b|scarf|shawl|stole|veil|frill|ruffle|lace|hem|pleat|tassel|\btail\b|wing|feather|furisode|sleeve_?(?:frill|lace|ruffle|hem|ribbon|flare)|poncho|drape|overskirt|loincloth|wrap|スカート|リボン|マント|袖振)/i;

const TOP_CLOTH_RE =
  /(?:shirt|blouse|\btop\b|\btops\b|sweater|hoodie|jacket|cardigan|blazer|vest|tunic|uniform|pullover|crop_?top|camisole|tank_?top|corset|cloth|garment|outfit|costume|fabric|\bsuit\b|パーカー|ジャケット|シャツ|衣装|服)/i;

const FITTED_CLOTH_RE =
  /(?:\bbra\b|_bra\b|bikini|lingerie|underwear|pantie|panties|thong|gstring|g_string|bodysuit|leotard|swimsuit|swim|negligee|slip|babydoll|shorts|pants|trouser|jeans|legging|stocking|tights|socks|harness|latex|sleeve|cuff|下着|ブラ|パンティ|水着|靴下)/i;

const BODY_RE =
  /^(?:body|base(?:_?body)?|torso|skin|nude|naked|flesh|bust|breast|boob|oppai|butt|glute|hip)/i;

/**
 * Matches structural humanoid bones, limb bones (even when prefixed like `Jacket_UpperArm_L`
 * or `Dress_ForeArm_R`), twist/roll/helper/IK bones, facial bones, digits, and MMD limb kanji.
 * Hair and clothing physics must NEVER be attached to these bones (prevents "spaghetti limbs").
 */
export function isForbiddenStructuralOrLimbBone(name: string): boolean {
  const n = (name || '').trim();
  if (!n) return false;
  if (
    /(?:armature|bip\d*|mixamorig|valvebiped|root_?(?:bone|node)|hips|pelvis|spine|upper_?chest|clavicle|shoulder|upper_?arm|lower_?arm|fore_?arm|elbow|wrist|hand|upper_?leg|lower_?leg|up_?leg|low_?leg|thigh|knee|shin|calf|ankle|foot|feet|toe|toes|heel|sole|ball|finger|thumb|index|middle|ring|pinky|little|metacarpal|carpal|eye|eyeball|lash|brow|iris|pupil|jaw|tongue|mouth|teeth|lip|nose|neck|head(?!band|set|phone)|twist|roll|stretch|helper|corrective|bend_?bone|pole|target|\broot\b|\bik\b|\bfk\b|_end$|^(?:chest|torso|waist)(?:$|[._\s-]*(?:\d+|bone|jnt)))/i.test(
      n
    )
  ) {
    return true;
  }
  // Standalone `arm` / `leg` tokens with common prefixes/suffixes (won't match `garment` or `charm`)
  if (
    /(?:^|[._\s:-])(?:upper|lower|fore|up|low|main|sub)?(?:arm|leg)(?:s)?(?:[._\s:-]?(?:l|r|left|right|\d+|twist|roll|bend|ik|fk))?(?:$|[._\s:-])/i.test(
      n
    )
  ) {
    return true;
  }
  // Japanese MMD / Booth humanoid limb & spine kanji
  if (
    /センター|グルーブ|下半身|上半身|首|頭|肩|腕|ひじ|肘|手首|指|親指|人差指|中指|薬指|小指|太もも|太腿|ひざ|膝|すね|足首|つま先|顎|舌/.test(
      n
    ) ||
    /(?:^|[._\s-])(?:腰|胸|足|目|手)(?:[._\s-]?(?:L|R|左|右|\d+))?(?:$|[._\s-])/.test(n)
  ) {
    return true;
  }
  return false;
}

export function classifyNameRole(
  name: string,
  toggleCategory?: string
): MeshPhysicsRole {
  const clean = name.trim();
  if (!clean) return 'none';

  // Special allowance: ribbon/tie/scarf on collar or hair still flows
  const isFlowAccent = FLOW_CLOTH_RE.test(clean);
  if (RIGID_EXCLUDE_RE.test(clean) && !isFlowAccent) {
    return 'none';
  }

  if (HAIR_RE.test(clean)) {
    return 'hair';
  }
  if (isFlowAccent) {
    return 'cloth_flow';
  }
  if (FITTED_CLOTH_RE.test(clean)) {
    return 'cloth_fitted';
  }
  if (TOP_CLOTH_RE.test(clean)) {
    return 'cloth_top';
  }
  if (
    BODY_RE.test(clean) ||
    /(?:breast|boob|oppai|bust|butt|\bass\b|glute|torso|body|skin|肌|素体|顔|体)/i.test(clean)
  ) {
    return 'body';
  }

  // Fallback by explicit toggle category from VRChat / Unity metadata
  if (toggleCategory === 'hair') {
    if (/hat|cap|beret|beanie|ear|horn/i.test(clean)) {
      return /ear/i.test(clean) ? 'hair' : 'none';
    }
    return 'hair';
  }
  if (toggleCategory === 'outfits') {
    return 'cloth_top';
  }
  if (toggleCategory === 'nsfw') {
    if (/toy|vib|plug|penetrator|strapon/i.test(clean)) return 'none';
    return 'cloth_fitted';
  }
  if (toggleCategory === 'accessories') {
    if (/tail|wing|scarf|ribbon|cape|cloak|feather|tassel/i.test(clean)) {
      return 'cloth_flow';
    }
    return 'none';
  }

  return 'none';
}

function mergeRoles(a: MeshPhysicsRole, b: MeshPhysicsRole): MeshPhysicsRole {
  if (a === 'none') return b;
  if (b === 'none') return a;
  const rank: Record<MeshPhysicsRole, number> = {
    none: 0,
    body: 1,
    cloth_fitted: 2,
    cloth_top: 3,
    cloth_flow: 4,
    hair: 5,
  };
  return rank[b] > rank[a] ? b : a;
}

export function buildMeshRoleMap(
  visualRoot: THREE.Object3D,
  toggles: ModelToggleItem[] = []
): Map<THREE.Mesh, MeshPhysicsRole> {
  const roleByMeshName = new Map<string, MeshPhysicsRole>();

  const noteName = (meshName: string, role: MeshPhysicsRole) => {
    if (!meshName || role === 'none') return;
    const key = meshName.toLowerCase();
    const prev = roleByMeshName.get(key) ?? 'none';
    roleByMeshName.set(key, mergeRoles(prev, role));
  };

  if (Array.isArray(toggles)) {
    for (let i = 0; i < toggles.length; i++) {
      const t = toggles[i];
      if (!t) continue;
    if (t.kind === 'mesh') {
      const r1 = classifyNameRole(t.targetName, t.category);
      const r2 = classifyNameRole(t.label, t.category);
      noteName(t.targetName, mergeRoles(r1, r2));
    } else if (t.kind === 'vrc' && t.vrcTargets) {
      const labelRole = classifyNameRole(t.label, t.category);
      for (let j = 0; j < t.vrcTargets.length; j++) {
        const vt = t.vrcTargets[j];
        if (vt.type === 'mesh') {
          const targetRole = classifyNameRole(vt.targetName, t.category);
          noteName(vt.targetName, mergeRoles(targetRole, labelRole));
        }
      }
    }
    }
  }

  const result = new Map<THREE.Mesh, MeshPhysicsRole>();
  visualRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh)) return;
    if (/^(?:__proxy|shadowplane)/i.test(obj.name)) return;

    let role = roleByMeshName.get((obj.name || '').toLowerCase()) ?? 'none';
    if (role === 'none') {
      role = classifyNameRole(obj.name || '');
    }

    // Check material names when mesh name is generic (e.g. "Mesh_0" or combined FBX mesh)
    if (role === 'none') {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (let m = 0; m < mats.length; m++) {
        if (mats[m]?.name) {
          role = mergeRoles(role, classifyNameRole(mats[m].name));
        }
      }
    }

    // If still unclassified and it's a SkinnedMesh spanning upper chest/hips, treat as anatomical body candidate
    if (role === 'none' && obj instanceof THREE.SkinnedMesh) {
      const matNames = (Array.isArray(obj.material) ? obj.material : [obj.material])
        .map((m) => m?.name || '')
        .join(' ');
      if (!RIGID_EXCLUDE_RE.test(obj.name + ' ' + matNames)) {
        role = 'body';
      }
    }

    result.set(obj, role);
  });

  return result;
}

/**
 * Inspect skin weights of Hair/Cloth meshes + geometry groups and spatial breast/glute bones
 * so secondary bone chains without explicit "hair"/"skirt" names still simulate!
 */
export function discoverExtraSkinPhysicsBones(
  meshRoleMap: Map<THREE.Mesh, MeshPhysicsRole>,
  mapped: MappedStructuralBones,
  excludedBones: Set<THREE.Object3D>,
  existingOut: Map<THREE.Object3D, 'hair' | 'cloth' | 'boob' | 'ass'>
): void {
  const structuralSet = new Set<THREE.Object3D>();
  Object.values(mapped).forEach((b) => {
    if (b) structuralSet.add(b);
  });

  const isEligibleSecondaryBone = (b: THREE.Object3D): boolean => {
    if (!b || excludedBones.has(b) || structuralSet.has(b)) return false;
    if (!b.parent) return false;
    if (isForbiddenStructuralOrLimbBone(b.name || '')) return false;
    return true;
  };

  meshRoleMap.forEach((baseRole, mesh) => {
    if (!(mesh instanceof THREE.SkinnedMesh)) return;
    const geom = mesh.geometry;
    const skel = mesh.skeleton;
    if (!geom || !skel || !skel.bones.length) return;

    const skinIdxAttr = geom.getAttribute('skinIndex');
    const skinWtAttr = geom.getAttribute('skinWeight');
    if (!skinIdxAttr || !skinWtAttr) return;

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const groups = geom.groups && geom.groups.length > 0 ? geom.groups : null;
    const indexAttr = geom.getIndex();

    const boneWeightAccum = new Float32Array(skel.bones.length);
    const boneRoleCounts: Record<'hair' | 'cloth', Float32Array> = {
      hair: new Float32Array(skel.bones.length),
      cloth: new Float32Array(skel.bones.length),
    };

    const getGroupRole = (triVertexStart: number, triVertexEnd: number): MeshPhysicsRole => {
      if (!groups) return baseRole;
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        if (triVertexStart >= grp.start && triVertexEnd <= grp.start + grp.count) {
          const mat = mats[grp.materialIndex];
          if (mat?.name) {
            const mr = classifyNameRole(mat.name);
            if (mr !== 'none') return mr;
          }
          return baseRole;
        }
      }
      return baseRole;
    };

    if (groups && mats.length > 1) {
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        const mat = mats[grp.materialIndex];
        const matRole = mat?.name ? classifyNameRole(mat.name) : 'none';
        const effectiveRole = matRole !== 'none' ? matRole : baseRole;
        if (effectiveRole !== 'hair' && effectiveRole !== 'cloth_flow' && effectiveRole !== 'cloth_top') {
          continue;
        }
        const bucket: 'hair' | 'cloth' = effectiveRole === 'hair' ? 'hair' : 'cloth';
        const end = grp.start + grp.count;
        const step = Math.max(1, Math.floor(grp.count / 1200));
        for (let k = grp.start; k < end; k += step) {
          const vIdx = indexAttr ? indexAttr.getX(k) : k;
          if (vIdx >= skinIdxAttr.count) continue;
          const w0 = skinWtAttr.getX(vIdx);
          const w1 = skinWtAttr.getY(vIdx);
          const w2 = skinWtAttr.getZ(vIdx);
          const w3 = skinWtAttr.getW(vIdx);
          if (w0 > 0.2) {
            const b = Math.round(skinIdxAttr.getX(vIdx));
            if (b < skel.bones.length) {
              boneWeightAccum[b] += w0;
              boneRoleCounts[bucket][b] += w0;
            }
          }
          if (w1 > 0.2) {
            const b = Math.round(skinIdxAttr.getY(vIdx));
            if (b < skel.bones.length) {
              boneWeightAccum[b] += w1;
              boneRoleCounts[bucket][b] += w1;
            }
          }
          if (w2 > 0.2) {
            const b = Math.round(skinIdxAttr.getZ(vIdx));
            if (b < skel.bones.length) {
              boneWeightAccum[b] += w2;
              boneRoleCounts[bucket][b] += w2;
            }
          }
          if (w3 > 0.2) {
            const b = Math.round(skinIdxAttr.getW(vIdx));
            if (b < skel.bones.length) {
              boneWeightAccum[b] += w3;
              boneRoleCounts[bucket][b] += w3;
            }
          }
        }
      }
      void getGroupRole;
    } else if (baseRole === 'hair' || baseRole === 'cloth_flow' || baseRole === 'cloth_top') {
      const bucket: 'hair' | 'cloth' = baseRole === 'hair' ? 'hair' : 'cloth';
      const step = Math.max(1, Math.floor(skinIdxAttr.count / 1500));
      for (let vIdx = 0; vIdx < skinIdxAttr.count; vIdx += step) {
        const w0 = skinWtAttr.getX(vIdx);
        const w1 = skinWtAttr.getY(vIdx);
        if (w0 > 0.25) {
          const b = Math.round(skinIdxAttr.getX(vIdx));
          if (b < skel.bones.length) {
            boneWeightAccum[b] += w0;
            boneRoleCounts[bucket][b] += w0;
          }
        }
        if (w1 > 0.25) {
          const b = Math.round(skinIdxAttr.getY(vIdx));
          if (b < skel.bones.length) {
            boneWeightAccum[b] += w1;
            boneRoleCounts[bucket][b] += w1;
          }
        }
      }
    }

    for (let bi = 0; bi < skel.bones.length; bi++) {
      if (boneWeightAccum[bi] < 1.2) continue;
      const rootBone = skel.bones[bi];
      if (!isEligibleSecondaryBone(rootBone)) continue;
      const bKind: 'hair' | 'cloth' =
        boneRoleCounts.hair[bi] >= boneRoleCounts.cloth[bi] ? 'hair' : 'cloth';

      // Safely walk ONLY valid secondary child chains (stop immediately if reaching any humanoid limb/structural bone)
      const addSecondaryChain = (node: THREE.Object3D) => {
        if (!isEligibleSecondaryBone(node)) return;
        if ((node as THREE.Bone).isBone || node.type === 'Bone') {
          if (!existingOut.has(node)) {
            existingOut.set(node, bKind);
          }
        }
        for (let ch = 0; ch < node.children.length; ch++) {
          addSecondaryChain(node.children[ch]);
        }
      };
      addSecondaryChain(rootBone);
    }
  });
}

export function createSoftPhysicsUniforms(): SoftPhysicsUniforms {
  return {
    uPhysTime: { value: 0 },
    uBodyScale: { value: 1 },
    uFloorY: { value: 0 },
    uWindAmp: { value: 1 },
    uWindDir: { value: new THREE.Vector3(1, 0, 0.35).normalize() },
    uHairLagW: { value: new THREE.Vector3() },
    uClothLagW: { value: new THREE.Vector3() },
    uClothFlare: { value: 0 },
    uClothRippleAmp: { value: 0 },
    uBoobDispL: { value: new THREE.Vector3() },
    uBoobDispR: { value: new THREE.Vector3() },
    uButtDisp: { value: new THREE.Vector3() },
    uHeadCenterW: { value: new THREE.Vector3(0, 1.5, 0) },
    uHeadRadius: { value: 0.11 },
    uChestCenterW: { value: new THREE.Vector3(0, 1.2, 0) },
    uChestRadius: { value: 0.15 },
    uPelvisCenterW: { value: new THREE.Vector3(0, 0.9, 0) },
    uPelvisRadius: { value: 0.145 },
    uLThighTopW: { value: new THREE.Vector3(0.1, 0.85, 0) },
    uLThighBotW: { value: new THREE.Vector3(0.1, 0.45, 0) },
    uRThighTopW: { value: new THREE.Vector3(-0.1, 0.85, 0) },
    uRThighBotW: { value: new THREE.Vector3(-0.1, 0.45, 0) },
    uThighRadius: { value: 0.088 },
  };
}

export function createSoftBodySpringState(): SoftBodySpringState {
  return {
    initialized: false,
    prevHeadPosW: new THREE.Vector3(),
    prevChestPosW: new THREE.Vector3(),
    prevPelvisPosW: new THREE.Vector3(),
    prevHeadVelW: new THREE.Vector3(),
    prevChestVelW: new THREE.Vector3(),
    prevPelvisVelW: new THREE.Vector3(),
    prevChestQuat: new THREE.Quaternion(),
    prevPelvisQuat: new THREE.Quaternion(),
    hairLagW: new THREE.Vector3(),
    hairLagVelW: new THREE.Vector3(),
    clothLagW: new THREE.Vector3(),
    clothLagVelW: new THREE.Vector3(),
    clothFlare: 0,
    clothRippleAmp: 0,
    boobDispL: new THREE.Vector3(),
    boobVelL: new THREE.Vector3(),
    boobDispR: new THREE.Vector3(),
    boobVelR: new THREE.Vector3(),
    buttDisp: new THREE.Vector3(),
    buttVel: new THREE.Vector3(),
    prevThrustVal: 0,
    handBoobPushL: new THREE.Vector3(),
    handBoobPushR: new THREE.Vector3(),
    handButtPush: new THREE.Vector3(),
    handHairPush: new THREE.Vector3(),
  };
}

export function resetSoftBodySpringState(state: SoftBodySpringState): void {
  state.initialized = false;
  state.hairLagW.set(0, 0, 0);
  state.hairLagVelW.set(0, 0, 0);
  state.clothLagW.set(0, 0, 0);
  state.clothLagVelW.set(0, 0, 0);
  state.clothFlare = 0;
  state.clothRippleAmp = 0;
  state.boobDispL.set(0, 0, 0);
  state.boobVelL.set(0, 0, 0);
  state.boobDispR.set(0, 0, 0);
  state.boobVelR.set(0, 0, 0);
  state.buttDisp.set(0, 0, 0);
  state.buttVel.set(0, 0, 0);
  state.prevThrustVal = 0;
  state.handBoobPushL.set(0, 0, 0);
  state.handBoobPushR.set(0, 0, 0);
  state.handButtPush.set(0, 0, 0);
  state.handHairPush.set(0, 0, 0);
}

const SOFT_PHYS_VERTEX_PARS = /* glsl */ `
attribute vec4 aSoftPhys;
uniform float uPhysTime;
uniform float uBodyScale;
uniform float uFloorY;
uniform float uWindAmp;
uniform vec3 uWindDir;
uniform vec3 uHairLagW;
uniform vec3 uClothLagW;
uniform float uClothFlare;
uniform float uClothRippleAmp;
uniform vec3 uBoobDispL;
uniform vec3 uBoobDispR;
uniform vec3 uButtDisp;
uniform vec3 uHeadCenterW;
uniform float uHeadRadius;
uniform vec3 uChestCenterW;
uniform float uChestRadius;
uniform vec3 uPelvisCenterW;
uniform float uPelvisRadius;
uniform vec3 uLThighTopW;
uniform vec3 uLThighBotW;
uniform vec3 uRThighTopW;
uniform vec3 uRThighBotW;
uniform float uThighRadius;

vec3 sanctuaryClosestOnSeg(vec3 p, vec3 a, vec3 b) {
  vec3 ab = b - a;
  float lenSq = dot(ab, ab);
  float t = lenSq > 1e-6 ? clamp(dot(p - a, ab) / lenSq, 0.0, 1.0) : 0.0;
  return a + ab * t;
}
`;

const SOFT_PHYS_VERTEX_BODY = /* glsl */ `
float _spHair = aSoftPhys.x;
float _spCloth = aSoftPhys.y;
float _spBoobSigned = aSoftPhys.z;
float _spBoob = abs(_spBoobSigned);
float _spButt = aSoftPhys.w;

if (_spHair > 0.005 || _spCloth > 0.005 || _spBoob > 0.005 || _spButt > 0.005) {
  vec3 _wpOrig = (modelMatrix * vec4(transformed, 1.0)).xyz;
  vec3 _wpNew = _wpOrig;

  // 1) Hair Mesh Real-World Sway, Inertia, Travelling Strand Ripple & Head/Torso Draping
  if (_spHair > 0.005) {
    float _hPhase = _wpOrig.y * 10.5 - uPhysTime * 4.4 + (_wpOrig.x - uHeadCenterW.x) * 7.5 + (_wpOrig.z - uHeadCenterW.z) * 7.5;
    float _hFlutter = sin(_hPhase) * 0.0115 + cos(_hPhase * 0.62 + 1.4) * 0.007;
    float _hSide = cos(_hPhase * 0.85) * 0.006;
    vec3 _hOrtho = cross(uWindDir, vec3(0.0, 1.0, 0.0));
    vec3 _hWave = (uWindDir * _hFlutter + _hOrtho * _hSide) * uWindAmp;
    vec3 _hOffset = (uHairLagW + _hWave) * _spHair;
    _wpNew += _hOffset;

    // Push outward from head skull & upper chest so flowing hair never slices inside face/shoulders
    vec3 _fromHead = _wpNew - uHeadCenterW;
    float _headD = length(_fromHead);
    if (_headD > 1e-4 && _headD < uHeadRadius) {
      _wpNew = uHeadCenterW + (_fromHead / _headD) * mix(_headD, uHeadRadius, clamp(_spHair * 1.4, 0.0, 1.0));
    }
    vec3 _fromChestH = _wpNew - uChestCenterW;
    float _chestDH = length(_fromChestH);
    if (_chestDH > 1e-4 && _chestDH < uChestRadius * 0.94) {
      _wpNew = uChestCenterW + (_fromChestH / _chestDH) * mix(_chestDH, uChestRadius * 0.94, clamp(_spHair * 1.2, 0.0, 1.0));
    }

    // Floor contact flare so long hair drapes horizontally over floor/bed
    float _floorH = uFloorY + 0.016 * uBodyScale;
    if (_wpNew.y < _floorH) {
      float _pen = _floorH - _wpNew.y;
      _wpNew.y = _floorH;
      vec3 _fanH = vec3(_wpNew.x - uHeadCenterW.x, 0.0, _wpNew.z - uHeadCenterW.z);
      float _fanLen = length(_fanH);
      if (_fanLen > 1e-4) {
        _wpNew += (_fanH / _fanLen) * min(0.16 * uBodyScale, _pen * 0.65);
      }
    }
  }

  // 2) Cloth / Skirt / Dress / Cape / Ribbon Real-World Flow, Ripple, Thigh & Floor Draping
  if (_spCloth > 0.005) {
    vec3 _radXZ = vec3(_wpOrig.x - uPelvisCenterW.x, 0.0, _wpOrig.z - uPelvisCenterW.z);
    float _radLen = length(_radXZ);
    vec3 _radDir = _radLen > 1e-4 ? (_radXZ / _radLen) : vec3(0.0, 0.0, 1.0);
    float _ang = atan(_radDir.z, _radDir.x);
    float _cPhase = _wpOrig.y * 12.0 - uPhysTime * 3.4 + _ang * 3.0;
    float _ripple = (sin(_cPhase) * 0.006 + cos(_cPhase * 1.6 + 1.1) * 0.0035) * (uClothRippleAmp * 2.2);
    vec3 _clothOffset = (uClothLagW + _radDir * (uClothFlare + _ripple) + uWindDir * (_ripple * 0.45)) * _spCloth;
    _wpNew += _clothOffset;

    // Collide flowing skirts/dresses cleanly outside pelvis & thighs
    vec3 _fromPelv = _wpNew - uPelvisCenterW;
    float _pelvD = length(_fromPelv);
    if (_pelvD > 1e-4 && _pelvD < uPelvisRadius) {
      _wpNew = uPelvisCenterW + (_fromPelv / _pelvD) * mix(_pelvD, uPelvisRadius, clamp(_spCloth * 1.5, 0.0, 1.0));
    }
    vec3 _clL = sanctuaryClosestOnSeg(_wpNew, uLThighTopW, uLThighBotW);
    vec3 _fromTL = _wpNew - _clL;
    float _dTL = length(_fromTL);
    if (_dTL > 1e-4 && _dTL < uThighRadius) {
      _wpNew = _clL + (_fromTL / _dTL) * mix(_dTL, uThighRadius, clamp(_spCloth * 1.6, 0.0, 1.0));
    }
    vec3 _clR = sanctuaryClosestOnSeg(_wpNew, uRThighTopW, uRThighBotW);
    vec3 _fromTR = _wpNew - _clR;
    float _dTR = length(_fromTR);
    if (_dTR > 1e-4 && _dTR < uThighRadius) {
      _wpNew = _clR + (_fromTR / _dTR) * mix(_dTR, uThighRadius, clamp(_spCloth * 1.6, 0.0, 1.0));
    }

    // Floor contact flare so dresses/capes spread smoothly across ground without stretching uncontrollably
    float _floorC = uFloorY + 0.015 * uBodyScale;
    if (_wpNew.y < _floorC) {
      float _penC = _floorC - _wpNew.y;
      _wpNew.y = _floorC;
      _wpNew += _radDir * min(0.14 * uBodyScale, _penC * 0.35);
    }
  }

  // 3) Soft-Body Breast & Glute Jiggle Physics (Synchronized across Skin + Bra/Top/Panties)
  if (_spBoob > 0.005) {
    float _sideMix = smoothstep(-0.12, 0.12, _spBoobSigned);
    vec3 _bDisp = mix(uBoobDispL, uBoobDispR, _sideMix);
    _wpNew += _bDisp * _spBoob;
  }
  if (_spButt > 0.005) {
    _wpNew += uButtDisp * _spButt;
  }

  // Convert world displacement cleanly back to post-skinning object space without inverse()
  vec3 _dw = _wpNew - _wpOrig;
  vec3 _m0 = modelMatrix[0].xyz;
  vec3 _m1 = modelMatrix[1].xyz;
  vec3 _m2 = modelMatrix[2].xyz;
  transformed += vec3(
    dot(_dw, _m0) / max(1e-6, dot(_m0, _m0)),
    dot(_dw, _m1) / max(1e-6, dot(_m1, _m1)),
    dot(_dw, _m2) / max(1e-6, dot(_m2, _m2))
  );
}
`;

export function attachSoftPhysicsToMaterial(
  mat: THREE.Material,
  uniforms: SoftPhysicsUniforms
): void {
  if (!mat || mat.userData.__softPhysAttached) return;
  mat.userData.__softPhysAttached = true;

  const prevCompile = mat.onBeforeCompile;
  const prevCacheKey = mat.customProgramCacheKey;

  mat.onBeforeCompile = (shader, renderer) => {
    if (typeof prevCompile === 'function') {
      prevCompile.call(mat, shader, renderer);
    }

    // Assign live uniform boxes directly so CPU updates reflect immediately without recompilation
    const uRecord = uniforms as unknown as Record<string, THREE.IUniform>;
    for (const key in uRecord) {
      shader.uniforms[key] = uRecord[key];
    }

    if (
      shader.vertexShader.includes('aSoftPhys') ||
      !shader.vertexShader.includes('#include <project_vertex>')
    ) {
      return;
    }

    if (shader.vertexShader.includes('#include <common>')) {
      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>\n${SOFT_PHYS_VERTEX_PARS}`
      );
    } else {
      shader.vertexShader = `${SOFT_PHYS_VERTEX_PARS}\n${shader.vertexShader}`;
    }

    shader.vertexShader = shader.vertexShader.replace(
      '#include <project_vertex>',
      `${SOFT_PHYS_VERTEX_BODY}\n#include <project_vertex>`
    );
  };

  mat.customProgramCacheKey = () => {
    const baseKey = typeof prevCacheKey === 'function' ? prevCacheKey.call(mat) : '';
    return `${baseKey}|sanctuary_softphys_v2`;
  };
  mat.needsUpdate = true;
}

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-5, edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

const smoothBell = (x: number, low: number, high: number, peak: number): number => {
  if (x <= low || x >= high) return 0;
  if (x < peak) return smoothstep(low, peak, x);
  return 1 - smoothstep(peak, high, x);
};

/**
 * Inspects every mesh & multi-material geometry group in visualRoot, checks toggle names/categories,
 * skips vertices already controlled by real secondary bones, and bakes per-vertex soft-body weights
 * (`aSoftPhys`: x=hair, y=cloth, z=signedBoob, w=butt) while attaching vertex shaders to all materials.
 */
export function bakeAvatarSoftPhysics(
  visualRoot: THREE.Group,
  meshRoleMap: Map<THREE.Mesh, MeshPhysicsRole>,
  mapped: MappedStructuralBones,
  activeSpringBones: Set<THREE.Object3D>,
  vrm: VRM | null,
  avatarForward: THREE.Vector3,
  avatarRight: THREE.Vector3,
  rHead: THREE.Vector3,
  rTorso: THREE.Vector3,
  rPelvis: THREE.Vector3,
  breastBonePointsW?: { left: THREE.Vector3 | null; right: THREE.Vector3 | null }
): SoftPhysicsUniforms {
  let uniforms = visualRoot.userData.__softPhysUniforms as
    | SoftPhysicsUniforms
    | undefined;
  if (!uniforms) {
    uniforms = createSoftPhysicsUniforms();
    visualRoot.userData.__softPhysUniforms = uniforms;
  }

  visualRoot.userData.__attachSoftPhysics = (m: THREE.Material) => {
    attachSoftPhysicsToMaterial(m, uniforms!);
  };

  // Add VRM's native spring bones into activeSpringBones so we never double-deform bone-driven hair strands
  const vrmMgr = vrm?.springBoneManager as
    | { joints?: Set<{ bone?: THREE.Object3D }> }
    | undefined;
  if (vrmMgr?.joints) {
    vrmMgr.joints.forEach((j) => {
      if (j.bone) activeSpringBones.add(j.bone);
    });
  }

  const armAndHeadBones = new Set<THREE.Object3D>();
  [
    mapped.head,
    mapped.leftEye,
    mapped.rightEye,
    mapped.leftUpperArm,
    mapped.leftLowerArm,
    mapped.leftHand,
    mapped.rightUpperArm,
    mapped.rightLowerArm,
    mapped.rightHand,
  ].forEach((b) => {
    if (b) {
      b.traverse((sub) => armAndHeadBones.add(sub));
    }
  });

  const limbArmLegBones = new Set<THREE.Object3D>();
  [
    mapped.leftUpperArm,
    mapped.leftLowerArm,
    mapped.leftHand,
    mapped.rightUpperArm,
    mapped.rightLowerArm,
    mapped.rightHand,
    mapped.leftUpperLeg,
    mapped.leftLowerLeg,
    mapped.leftFoot,
    mapped.rightUpperLeg,
    mapped.rightLowerLeg,
    mapped.rightFoot,
  ].forEach((b) => {
    if (b) {
      limbArmLegBones.add(b);
      b.traverse((sub) => {
        if (isForbiddenStructuralOrLimbBone(sub.name || '')) {
          limbArmLegBones.add(sub);
        }
      });
    }
  });

  const forearmAndHandBones = new Set<THREE.Object3D>();
  [
    mapped.leftLowerArm,
    mapped.leftHand,
    mapped.rightLowerArm,
    mapped.rightHand,
  ].forEach((b) => {
    if (b) {
      b.traverse((sub) => forearmAndHandBones.add(sub));
    }
  });

  visualRoot.updateMatrixWorld(true);

  const torsoH = Math.max(0.24, rHead.y - rPelvis.y);
  const hs = Math.max(0.55, Math.min(1.65, torsoH / 0.6));
  const vWorld = new THREE.Vector3();

  const alreadyBaked = Boolean(visualRoot.userData.__softPhysBaked);

  // Extract geometry for all candidate meshes once so we can calibrate chest/breast shape to the exact loaded model!
  interface PreparedMeshInfo {
    mesh: THREE.Mesh;
    baseRole: MeshPhysicsRole;
    count: number;
    skinIdxAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
    skinWtAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null;
    skelBones: THREE.Bone[] | null;
    vertexRoles: MeshPhysicsRole[];
    worldCoords: Float32Array;
    clothMinY: number;
    clothMaxY: number;
    armHeadWeights: Float32Array;
  }

  const preparedMeshes: PreparedMeshInfo[] = [];
  const ribFwdSamples: number[] = [];
  let sumPeakFwdL = 0;
  let sumPeakYRelL = 0;
  let sumPeakSideL = 0;
  let maxFwdL = -Infinity;
  let sumPeakFwdR = 0;
  let sumPeakYRelR = 0;
  let sumPeakSideR = 0;
  let maxFwdR = -Infinity;

  interface ChestCand {
    yRel: number;
    fwd: number;
    side: number;
  }
  const leftChestCands: ChestCand[] = [];
  const rightChestCands: ChestCand[] = [];

  const attachMatList = (mOrList: THREE.Material | THREE.Material[] | undefined) => {
    if (!mOrList) return;
    const list = Array.isArray(mOrList) ? mOrList : [mOrList];
    for (let m = 0; m < list.length; m++) {
      if (list[m]) attachSoftPhysicsToMaterial(list[m], uniforms!);
    }
  };

  meshRoleMap.forEach((baseRole, mesh) => {
    const geom = mesh.geometry;
    const posAttr = geom?.getAttribute('position');
    if (!geom || !posAttr || posAttr.count === 0) return;

    if (alreadyBaked && geom.getAttribute('aSoftPhys')) {
      attachMatList(mesh.material);
      attachMatList(mesh.userData.__origMaterial as THREE.Material | THREE.Material[] | undefined);
      attachMatList(mesh.userData.__celMaterial as THREE.Material | THREE.Material[] | undefined);
      return;
    }

    const count = posAttr.count;
    const skinned = mesh instanceof THREE.SkinnedMesh ? mesh : null;
    const skinIdxAttr = skinned ? geom.getAttribute('skinIndex') : null;
    const skinWtAttr = skinned ? geom.getAttribute('skinWeight') : null;
    const skel = skinned?.skeleton ?? null;
    const skelBones = skel?.bones ?? null;
    const skelInvs = skel?.boneInverses ?? null;

    let skeletonValidForUpdate = Boolean(
      skel &&
        skelBones &&
        skelInvs &&
        skelBones.length > 0 &&
        skelInvs.length >= skelBones.length
    );
    if (skeletonValidForUpdate && skelBones && skelInvs) {
      for (let b = 0; b < skelBones.length; b++) {
        if (!skelBones[b] || !skelInvs[b]) {
          skeletonValidForUpdate = false;
          break;
        }
      }
    }
    if (skeletonValidForUpdate && skel) {
      try {
        skel.update();
      } catch {
        skeletonValidForUpdate = false;
      }
    }

    const canSkinVerts = Boolean(
      skeletonValidForUpdate &&
        skinned &&
        skelBones &&
        skelInvs &&
        skinIdxAttr &&
        skinWtAttr &&
        skelBones.length > 0 &&
        skelInvs.length > 0
    );

    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const groups = geom.groups && geom.groups.length > 0 ? geom.groups : null;
    const indexAttr = geom.getIndex();
    const vertexRoles = new Array<MeshPhysicsRole>(count).fill(baseRole);

    if (groups && mats.length > 1) {
      for (let g = 0; g < groups.length; g++) {
        const grp = groups[g];
        const mat = mats[grp.materialIndex ?? 0];
        const matRole = mat?.name ? classifyNameRole(mat.name) : 'none';
        const effective = matRole !== 'none' ? matRole : baseRole;
        const end = grp.start + grp.count;
        for (let k = grp.start; k < end; k++) {
          const vIdx = indexAttr ? indexAttr.getX(k) : k;
          if (vIdx < count) {
            vertexRoles[vIdx] = effective;
          }
        }
      }
    }

    let clothMinY = Infinity;
    let clothMaxY = -Infinity;
    const worldCoords = new Float32Array(count * 3);
    const armHeadWeights = new Float32Array(count);

    for (let i = 0; i < count; i++) {
      let skinnedOk = false;
      if (canSkinVerts && skinned && skelBones && skinIdxAttr && skinWtAttr) {
        const bi0 = Math.round(skinIdxAttr.getX(i));
        const bi1 = Math.round(skinIdxAttr.getY(i));
        const bi2 = Math.round(skinIdxAttr.getZ(i));
        const bi3 = Math.round(skinIdxAttr.getW(i));
        const w0 = skinWtAttr.getX(i);
        const w1 = skinWtAttr.getY(i);
        const w2 = skinWtAttr.getZ(i);
        const w3 = skinWtAttr.getW(i);
        const invs = skinned.skeleton.boneInverses;
        const validSlots =
          (w0 === 0 || Boolean(skelBones[bi0] && invs[bi0])) &&
          (w1 === 0 || Boolean(skelBones[bi1] && invs[bi1])) &&
          (w2 === 0 || Boolean(skelBones[bi2] && invs[bi2])) &&
          (w3 === 0 || Boolean(skelBones[bi3] && invs[bi3]));
        if (validSlots) {
          mesh.getVertexPosition(i, vWorld);
          skinnedOk = true;
        }
      }
      if (!skinnedOk) {
        vWorld.fromBufferAttribute(posAttr, i);
      }
      vWorld.applyMatrix4(mesh.matrixWorld);
      if (!Number.isFinite(vWorld.x) || !Number.isFinite(vWorld.y) || !Number.isFinite(vWorld.z)) {
        vWorld.set(0, rPelvis.y, 0);
      }
      worldCoords[i * 3] = vWorld.x;
      worldCoords[i * 3 + 1] = vWorld.y;
      worldCoords[i * 3 + 2] = vWorld.z;

      let ahW = 0;
      if (skelBones && skinIdxAttr && skinWtAttr) {
        const i0 = Math.round(skinIdxAttr.getX(i));
        const i1 = Math.round(skinIdxAttr.getY(i));
        const i2 = Math.round(skinIdxAttr.getZ(i));
        const i3 = Math.round(skinIdxAttr.getW(i));
        if (skinWtAttr.getX(i) > 0.01 && skelBones[i0] && armAndHeadBones.has(skelBones[i0])) ahW += skinWtAttr.getX(i);
        if (skinWtAttr.getY(i) > 0.01 && skelBones[i1] && armAndHeadBones.has(skelBones[i1])) ahW += skinWtAttr.getY(i);
        if (skinWtAttr.getZ(i) > 0.01 && skelBones[i2] && armAndHeadBones.has(skelBones[i2])) ahW += skinWtAttr.getZ(i);
        if (skinWtAttr.getW(i) > 0.01 && skelBones[i3] && armAndHeadBones.has(skelBones[i3])) ahW += skinWtAttr.getW(i);
      }
      armHeadWeights[i] = ahW;

      const vr = vertexRoles[i];
      if (vr === 'cloth_flow' || vr === 'cloth_top') {
        if (vWorld.y < clothMinY) clothMinY = vWorld.y;
        if (vWorld.y > clothMaxY) clothMaxY = vWorld.y;
      }

      // Sample anterior torso geometry of actual body/fitted skin to measure this exact model's bust profile!
      if ((vr === 'body' || vr === 'cloth_fitted') && ahW < 0.3 && i % 2 === 0) {
        const yRel = (vWorld.y - rPelvis.y) / torsoH;
        if (yRel > 0.2 && yRel < 0.8) {
          const tTorso = Math.max(0, Math.min(1, yRel / 0.55));
          const cx = THREE.MathUtils.lerp(rPelvis.x, rTorso.x, tTorso);
          const cz = THREE.MathUtils.lerp(rPelvis.z, rTorso.z, tTorso);
          const dx = vWorld.x - cx;
          const dz = vWorld.z - cz;
          const fwd = dx * avatarForward.x + dz * avatarForward.z;
          const side = dx * avatarRight.x + dz * avatarRight.z;
          if (Math.abs(side) < 0.045 * hs && fwd > 0.01 * hs && (yRel < 0.31 || yRel > 0.7)) {
            ribFwdSamples.push(fwd);
          }
          if (yRel > 0.32 && yRel < 0.72 && Math.abs(side) > 0.018 * hs && Math.abs(side) < 0.19 * hs && fwd > 0.025 * hs) {
            if (side < 0) {
              leftChestCands.push({ yRel, fwd, side });
              if (fwd > maxFwdL) maxFwdL = fwd;
            } else {
              rightChestCands.push({ yRel, fwd, side });
              if (fwd > maxFwdR) maxFwdR = fwd;
            }
          }
        }
      }
    }

    preparedMeshes.push({
      mesh,
      baseRole,
      count,
      skinIdxAttr,
      skinWtAttr,
      skelBones,
      vertexRoles,
      worldCoords,
      clothMinY,
      clothMaxY,
      armHeadWeights,
    });
  });

  if (!alreadyBaked && preparedMeshes.length > 0) {
    // Compute model-calibrated bust dimensions & centers
    let baseRibFwd = 0.048 * hs;
    if (ribFwdSamples.length >= 6) {
      ribFwdSamples.sort((a, b) => a - b);
      baseRibFwd = ribFwdSamples[Math.floor(ribFwdSamples.length * 0.5)];
    }

    let calCenterYRel = 0.52;
    let calAbsSide = 0.072 * hs;
    let calFwdThreshold = Math.max(0.03 * hs, baseRibFwd + 0.008 * hs);
    let calProtrusion = 0.065 * hs;

    const extractApex = (cands: ChestCand[], maxF: number) => {
      if (cands.length === 0 || !Number.isFinite(maxF)) return null;
      const cut = maxF * 0.84;
      let sy = 0;
      let ss = 0;
      let sf = 0;
      let n = 0;
      for (let i = 0; i < cands.length; i++) {
        if (cands[i].fwd >= cut) {
          sy += cands[i].yRel;
          ss += Math.abs(cands[i].side);
          sf += cands[i].fwd;
          n++;
        }
      }
      return n > 0 ? { yRel: sy / n, absSide: ss / n, fwd: sf / n } : null;
    };

    const apexL = extractApex(leftChestCands, maxFwdL);
    const apexR = extractApex(rightChestCands, maxFwdR);
    if (apexL && apexR) {
      calCenterYRel = 0.5 * (apexL.yRel + apexR.yRel);
      calAbsSide = THREE.MathUtils.clamp(0.5 * (apexL.absSide + apexR.absSide), 0.045 * hs, 0.145 * hs);
      const avgPeakFwd = 0.5 * (apexL.fwd + apexR.fwd);
      calProtrusion = Math.max(0.025 * hs, avgPeakFwd - baseRibFwd * 0.72);
      calFwdThreshold = THREE.MathUtils.clamp(baseRibFwd * 0.78, 0.022 * hs, avgPeakFwd - 0.015 * hs);
    }

    // Refine with explicit model breast bone positions when present!
    const bPtL = breastBonePointsW?.left ?? null;
    const bPtR = breastBonePointsW?.right ?? null;
    if (bPtL || bPtR) {
      let bYRelSum = 0;
      let bSideSum = 0;
      let bCnt = 0;
      [bPtL, bPtR].forEach((pt) => {
        if (!pt) return;
        const yr = (pt.y - rPelvis.y) / torsoH;
        const tT = Math.max(0, Math.min(1, yr / 0.55));
        const cx = THREE.MathUtils.lerp(rPelvis.x, rTorso.x, tT);
        const cz = THREE.MathUtils.lerp(rPelvis.z, rTorso.z, tT);
        const side = (pt.x - cx) * avatarRight.x + (pt.z - cz) * avatarRight.z;
        bYRelSum += yr;
        bSideSum += Math.abs(side);
        bCnt++;
      });
      if (bCnt > 0) {
        calCenterYRel = THREE.MathUtils.lerp(calCenterYRel, bYRelSum / bCnt, 0.65);
        calAbsSide = THREE.MathUtils.clamp(
          THREE.MathUtils.lerp(calAbsSide, bSideSum / bCnt, 0.55),
          0.045 * hs,
          0.145 * hs
        );
      }
    }

    // Calibrated scale multiplier for boob physics inertia/sag based on exact loaded chest geometry
    const measuredBoobScale = THREE.MathUtils.clamp(calProtrusion / (0.068 * hs), 0.35, 1.85);
    visualRoot.userData.__boobScale = measuredBoobScale;
    void sumPeakFwdL;
    void sumPeakYRelL;
    void sumPeakSideL;
    void sumPeakFwdR;
    void sumPeakYRelR;
    void sumPeakSideR;

    const domeRadiusY = THREE.MathUtils.clamp(0.16 + measuredBoobScale * 0.06, 0.16, 0.25);
    const domeRadiusSide = THREE.MathUtils.clamp(0.068 * hs + measuredBoobScale * 0.032 * hs, 0.068 * hs, 0.125 * hs);
    const fwdRampSpan = Math.max(0.042 * hs, calProtrusion * 0.88);

    for (let mi = 0; mi < preparedMeshes.length; mi++) {
      const info = preparedMeshes[mi];
      const {
        mesh,
        count,
        skinIdxAttr,
        skinWtAttr,
        skelBones,
        vertexRoles,
        worldCoords,
        clothMinY,
        clothMaxY,
        armHeadWeights,
      } = info;
      const geom = mesh.geometry;
      const data = new Float32Array(count * 4);

      const isSkirtLikeCloth = clothMaxY <= rTorso.y + 0.06 * hs;
      const clothAnchorY = isSkirtLikeCloth
        ? Math.min(clothMaxY, rPelvis.y + 0.14 * hs)
        : clothMaxY - 0.04 * hs;
      const clothSpanY = Math.max(0.1, clothAnchorY - clothMinY);

      for (let i = 0; i < count; i++) {
        const role = vertexRoles[i];
        if (role === 'none') continue;

        const vx = worldCoords[i * 3];
        const vy = worldCoords[i * 3 + 1];
        const vz = worldCoords[i * 3 + 2];

        let springBoneCoverage = 0;
        const armHeadWeight = armHeadWeights[i];
        let forearmWeight = 0;
        let limbWeight = 0;

        if (skelBones && skinIdxAttr && skinWtAttr) {
          const idx4 = [
            Math.round(skinIdxAttr.getX(i)),
            Math.round(skinIdxAttr.getY(i)),
            Math.round(skinIdxAttr.getZ(i)),
            Math.round(skinIdxAttr.getW(i)),
          ];
          const wt4 = [
            skinWtAttr.getX(i),
            skinWtAttr.getY(i),
            skinWtAttr.getZ(i),
            skinWtAttr.getW(i),
          ];
          for (let slot = 0; slot < 4; slot++) {
            const w = wt4[slot];
            if (w <= 0.01) continue;
            const b = skelBones[idx4[slot]];
            if (!b) continue;
            if (activeSpringBones.has(b)) springBoneCoverage += w;
            if (forearmAndHandBones.has(b)) forearmWeight += w;
            if (limbArmLegBones.has(b) || isForbiddenStructuralOrLimbBone(b.name || '')) {
              if (!/chest|spine|hips|pelvis/i.test(b.name || '')) {
                limbWeight += w;
              }
            }
          }
        }

        const boneAtten = Math.max(0.22, 1 - Math.min(1, springBoneCoverage) * 0.78);
        const softAtten = Math.max(0.45, 1 - Math.min(1, springBoneCoverage) * 0.55);

        let wHair = 0;
        let wCloth = 0;
        let wBoobSigned = 0;
        let wButt = 0;

        const dxHead = vx - rHead.x;
        const dzHead = vz - rHead.z;
        const relFwdHead = dxHead * avatarForward.x + dzHead * avatarForward.z;

        // Never apply vertex shader flow to skin ('body') OR sleeves/pants weighted mostly to arms/legs!
        const allowClothVertexFlow = limbWeight < 0.48;
        if (role === 'hair' && limbWeight < 0.65) {
          const crownY = rHead.y + 0.11 * hs;
          const dropBelowCrown = Math.max(0, crownY - vy);
          const horizHead = Math.hypot(dxHead, dzHead);
          const rawHang = smoothstep(0.05 * hs, 0.31 * hs, dropBelowCrown + horizHead * 0.48);
          const bangMod = relFwdHead > 0.055 * hs && vy > rHead.y - 0.04 * hs ? 0.42 : 1.0;
          wHair = Math.min(1, rawHang * bangMod * boneAtten);
        } else if (role === 'cloth_flow' && allowClothVertexFlow) {
          const downFrac = Math.max(0, clothAnchorY - vy) / clothSpanY;
          const horizPelv = Math.hypot(vx - rPelvis.x, vz - rPelvis.z);
          const radialBoost = smoothstep(0.14 * hs, 0.36 * hs, horizPelv) * 0.35;
          const startGate = isSkirtLikeCloth
            ? smoothstep(0.08, 0.72, downFrac)
            : smoothstep(0.18, 0.85, downFrac);
          wCloth = Math.min(1, (startGate * 0.92 + radialBoost) * boneAtten);
        } else if (role === 'cloth_top' && allowClothVertexFlow) {
          const downFrac = Math.max(0, clothAnchorY - vy) / clothSpanY;
          wCloth = Math.min(0.42, smoothstep(0.62, 1.0, downFrac) * 0.42 * boneAtten);
        } else if (role === 'cloth_fitted') {
          wCloth = 0;
        }

        // Model-calibrated Soft-Body Breast & Glute weights (synced identically across skin + bras/tops/dresses)
        if (
          role === 'body' ||
          role === 'cloth_fitted' ||
          role === 'cloth_top' ||
          role === 'cloth_flow'
        ) {
          const yRel = (vy - rPelvis.y) / torsoH;
          const tTorso = Math.max(0, Math.min(1, yRel / 0.55));
          const centerX = THREE.MathUtils.lerp(rPelvis.x, rTorso.x, tTorso);
          const centerZ = THREE.MathUtils.lerp(rPelvis.z, rTorso.z, tTorso);
          const dx = vx - centerX;
          const dz = vz - centerZ;
          const fwd = dx * avatarForward.x + dz * avatarForward.z;
          const side = dx * avatarRight.x + dz * avatarRight.z;

          // 1) Breasts (radially anchored to model's exact measured L/R breast centers & protrusion depth!)
          if (armHeadWeight < 0.34 && yRel > calCenterYRel - domeRadiusY && yRel < calCenterYRel + domeRadiusY) {
            const dyNorm = (yRel - calCenterYRel) / domeRadiusY;
            const dSide = (Math.abs(side) - calAbsSide) / domeRadiusSide;
            const radial = Math.hypot(dyNorm, dSide);
            const domeMask = 1 - smoothstep(0.18, 1.15, radial);
            const fwdF = smoothstep(calFwdThreshold, calFwdThreshold + fwdRampSpan, fwd);
            const mag = Math.min(1, domeMask * fwdF * softAtten);
            if (mag > 0.005) {
              const sideSign = THREE.MathUtils.clamp(side / Math.max(0.025 * hs, calAbsSide * 0.55), -1, 1);
              const signed = Math.abs(sideSign) < 0.05 ? (side >= 0 ? 0.05 : -0.05) : sideSign;
              wBoobSigned = mag * signed;
            }
          }

          // 2) Glutes / Butt (posterior hips/pelvis, excluding arms/hands)
          if (forearmWeight < 0.28 && armHeadWeight < 0.38 && yRel > -0.25 && yRel < 0.16) {
            const yBell = smoothBell(yRel, -0.25, 0.16, -0.06);
            const backF = smoothstep(0.032 * hs, 0.10 * hs, -fwd);
            const sideF = 1 - smoothstep(0.095 * hs, 0.21 * hs, Math.abs(side));
            wButt = Math.min(1, yBell * backF * sideF * softAtten);
          }
        }

        const o = i * 4;
        data[o] = wHair;
        data[o + 1] = wCloth;
        data[o + 2] = wBoobSigned;
        data[o + 3] = wButt;
      }

      geom.setAttribute('aSoftPhys', new THREE.BufferAttribute(data, 4));

      attachMatList(mesh.material);
      attachMatList(mesh.userData.__origMaterial as THREE.Material | THREE.Material[] | undefined);
      attachMatList(mesh.userData.__celMaterial as THREE.Material | THREE.Material[] | undefined);
    }
  }

  // Also ensure any remaining meshes (eyes/shoes/etc.) inside visualRoot have a zeroed aSoftPhys attribute
  // so WebGL never falls back to default (0,0,0,1) on shared materials!
  visualRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh)) return;
    if (/^(?:__proxy|shadowplane)/i.test(obj.name)) return;
    const geom = obj.geometry;
    if (!geom) return;
    const pos = geom.getAttribute('position');
    if (pos && !geom.getAttribute('aSoftPhys')) {
      geom.setAttribute('aSoftPhys', new THREE.BufferAttribute(new Float32Array(pos.count * 4), 4));
    }
  });

  visualRoot.userData.__softPhysBaked = true;
  return uniforms;
}

const _sbHeadPos = new THREE.Vector3();
const _sbChestPos = new THREE.Vector3();
const _sbPelvisPos = new THREE.Vector3();
const _sbHeadVel = new THREE.Vector3();
const _sbChestVel = new THREE.Vector3();
const _sbPelvisVel = new THREE.Vector3();
const _sbHeadAcc = new THREE.Vector3();
const _sbChestAcc = new THREE.Vector3();
const _sbPelvisAcc = new THREE.Vector3();
const _sbChestQ = new THREE.Quaternion();
const _sbPelvisQ = new THREE.Quaternion();
const _sbDeltaQ = new THREE.Quaternion();
const _sbDownBody = new THREE.Vector3();
const _sbGravSag = new THREE.Vector3();
const _sbChestFwd = new THREE.Vector3();
const _sbChestRight = new THREE.Vector3();
const _sbForce = new THREE.Vector3();
const _sbHairExt = new THREE.Vector3();
const _sbClothExt = new THREE.Vector3();
const _sbBoobExtL = new THREE.Vector3();
const _sbBoobExtR = new THREE.Vector3();
const _sbButtExt = new THREE.Vector3();

function integrateSpring3(
  pos: THREE.Vector3,
  vel: THREE.Vector3,
  extForce: THREE.Vector3,
  stiffness: number,
  damping: number,
  maxExcursion: number,
  subDt: number
): void {
  _sbForce
    .copy(pos)
    .multiplyScalar(-stiffness)
    .addScaledVector(vel, -damping)
    .add(extForce);
  vel.addScaledVector(_sbForce, subDt);
  pos.addScaledVector(vel, subDt);

  const lenSq = pos.lengthSq();
  if (lenSq > maxExcursion * maxExcursion) {
    const len = Math.sqrt(lenSq);
    pos.multiplyScalar(maxExcursion / len);
    // Damp outward radial velocity cleanly on soft limit
    const vDot = vel.dot(pos) / maxExcursion;
    if (vDot > 0) {
      vel.addScaledVector(pos, (-vDot * 0.65) / maxExcursion);
    }
  }
}

export function stepSoftBodyPhysics(
  state: SoftBodySpringState,
  uniforms: SoftPhysicsUniforms,
  headPosW: THREE.Vector3,
  chestPosW: THREE.Vector3,
  pelvisPosW: THREE.Vector3,
  chestQuatW: THREE.Quaternion,
  pelvisQuatW: THREE.Quaternion,
  lThighTopW: THREE.Vector3,
  lThighBotW: THREE.Vector3,
  rThighTopW: THREE.Vector3,
  rThighBotW: THREE.Vector3,
  avatarForward: THREE.Vector3,
  avatarRight: THREE.Vector3,
  bodyScale: number,
  floorY: number,
  thrustEnabled: boolean,
  thrustPhase: number,
  thrustSpeed: number,
  delta: number,
  elapsed: number,
  contactBoost = 0,
  boobSizeScale = 1.0,
  isSleeping = false
): void {
  if (
    !Number.isFinite(headPosW.x + headPosW.y + headPosW.z) ||
    !Number.isFinite(chestPosW.x + chestPosW.y + chestPosW.z) ||
    !Number.isFinite(pelvisPosW.x + pelvisPosW.y + pelvisPosW.z) ||
    !Number.isFinite(bodyScale)
  ) {
    return;
  }
  uniforms.uPhysTime.value = elapsed;
  uniforms.uBodyScale.value = bodyScale;
  uniforms.uFloorY.value = Number.isFinite(floorY) ? floorY : 0;
  uniforms.uHeadCenterW.value.copy(headPosW);
  uniforms.uHeadRadius.value = 0.112 * bodyScale;
  uniforms.uChestCenterW.value.copy(chestPosW);
  uniforms.uChestRadius.value = 0.148 * bodyScale;
  uniforms.uPelvisCenterW.value.copy(pelvisPosW);
  uniforms.uPelvisRadius.value = 0.142 * bodyScale;
  uniforms.uLThighTopW.value.copy(lThighTopW);
  uniforms.uLThighBotW.value.copy(lThighBotW);
  uniforms.uRThighTopW.value.copy(rThighTopW);
  uniforms.uRThighBotW.value.copy(rThighBotW);
  uniforms.uThighRadius.value = 0.088 * bodyScale;

  if (!state.initialized || delta <= 0.0001) {
    state.initialized = true;
    state.prevHeadPosW.copy(headPosW);
    state.prevChestPosW.copy(chestPosW);
    state.prevPelvisPosW.copy(pelvisPosW);
    state.prevHeadVelW.set(0, 0, 0);
    state.prevChestVelW.set(0, 0, 0);
    state.prevPelvisVelW.set(0, 0, 0);
    state.prevChestQuat.copy(chestQuatW);
    state.prevPelvisQuat.copy(pelvisQuatW);
    uniforms.uWindAmp.value = 0;
    uniforms.uClothRippleAmp.value = 0;
    return;
  }

  const dt = Math.min(delta, 0.045);
  const invDt = 1 / Math.max(0.004, dt);

  _sbHeadPos.copy(headPosW);
  _sbChestPos.copy(chestPosW);
  _sbPelvisPos.copy(pelvisPosW);

  _sbHeadVel.subVectors(_sbHeadPos, state.prevHeadPosW).multiplyScalar(invDt);
  _sbChestVel.subVectors(_sbChestPos, state.prevChestPosW).multiplyScalar(invDt);
  _sbPelvisVel.subVectors(_sbPelvisPos, state.prevPelvisPosW).multiplyScalar(invDt);

  _sbHeadAcc.subVectors(_sbHeadVel, state.prevHeadVelW).multiplyScalar(invDt);
  _sbChestAcc.subVectors(_sbChestVel, state.prevChestVelW).multiplyScalar(invDt);
  _sbPelvisAcc.subVectors(_sbPelvisVel, state.prevPelvisVelW).multiplyScalar(invDt);

  // Clamp spikes from teleporting / resetting / spawning so meshes never snap wildly
  if (_sbHeadAcc.lengthSq() > 900) _sbHeadAcc.set(0, 0, 0);
  if (_sbChestAcc.lengthSq() > 900) _sbChestAcc.set(0, 0, 0);
  if (_sbPelvisAcc.lengthSq() > 900) _sbPelvisAcc.set(0, 0, 0);

  // Measure torso yaw angular turn rate for rotational breast whip & centrifugal skirt flare
  _sbChestQ.copy(chestQuatW);
  _sbPelvisQ.copy(pelvisQuatW);
  _sbDeltaQ.copy(state.prevChestQuat).invert().multiply(_sbChestQ);
  const chestTurnRateY = THREE.MathUtils.clamp(2 * Math.asin(THREE.MathUtils.clamp(_sbDeltaQ.y, -0.5, 0.5)) * invDt, -14, 14);
  _sbDeltaQ.copy(state.prevPelvisQuat).invert().multiply(_sbPelvisQ);
  const pelvisTurnRateY = THREE.MathUtils.clamp(2 * Math.asin(THREE.MathUtils.clamp(_sbDeltaQ.y, -0.5, 0.5)) * invDt, -14, 14);

  // Save frame kinematics
  state.prevHeadPosW.copy(_sbHeadPos);
  state.prevChestPosW.copy(_sbChestPos);
  state.prevPelvisPosW.copy(_sbPelvisPos);
  state.prevHeadVelW.copy(_sbHeadVel);
  state.prevChestVelW.copy(_sbChestVel);
  state.prevPelvisVelW.copy(_sbPelvisVel);
  state.prevChestQuat.copy(_sbChestQ);
  state.prevPelvisQuat.copy(_sbPelvisQ);

  // World-space anatomical axes of chest
  _sbChestFwd.copy(avatarForward).applyQuaternion(_sbChestQ).normalize();
  _sbChestRight.copy(avatarRight).applyQuaternion(_sbChestQ).normalize();
  _sbDownBody.set(0, -1, 0).applyQuaternion(_sbPelvisQ).normalize();

  // Gravity sag delta: zero when standing upright, pulls down toward real-world floor when bent forward/sideways/lying!
  _sbGravSag.set(0, -1, 0).sub(_sbDownBody);

  // Thrusting physical acceleration impulse
  let thrustImpulse = 0;
  if (thrustEnabled) {
    const wave = Math.sin(thrustPhase);
    const strokeSnap = Math.cos(thrustPhase) * thrustSpeed;
    thrustImpulse = strokeSnap * 3.1 + Math.max(0, wave) * 1.4;
    state.prevThrustVal = wave;
  } else {
    state.prevThrustVal = 0;
  }

  // Strictly reactive airflow & cloth/hair ripple: zero ambient wind/rippling when still, and calm deadzone in Sleep mode!
  const headSpeed = _sbHeadVel.length();
  const pelvisSpeed = _sbPelvisVel.length();
  const moveSpeed = Math.min(3.8, Math.max(pelvisSpeed, headSpeed * 0.9));
  const turnSpeed = Math.max(Math.abs(chestTurnRateY), Math.abs(pelvisTurnRateY));
  const safeContact = Math.max(0, Math.min(1.8, contactBoost));
  const speedThreshold = isSleeping ? 0.16 : 0.035;
  const turnThreshold = isSleeping ? 0.35 : 0.08;
  const activeMotion =
    Math.max(0, moveSpeed - speedThreshold) +
    Math.max(0, turnSpeed - turnThreshold) * 0.18 +
    safeContact * 0.9;
  const isSleepCalm = isSleeping && activeMotion < 0.01 && !thrustEnabled;

  const targetWindAmp = activeMotion > 0.004 ? Math.min(2.6, activeMotion * 1.1) : 0;
  uniforms.uWindAmp.value = THREE.MathUtils.damp(
    uniforms.uWindAmp.value,
    targetWindAmp,
    isSleepCalm ? 14.0 : 7.5,
    dt
  );
  if (uniforms.uWindAmp.value < 0.004) {
    uniforms.uWindAmp.value = 0;
  }

  const vxAir = -(_sbPelvisVel.x * 0.6 + _sbHeadVel.x * 0.4) + state.handHairPush.x * 0.25;
  const vyAir = Math.max(0, -_sbPelvisVel.y) * 0.45 + state.handHairPush.y * 0.15;
  const vzAir = -(_sbPelvisVel.z * 0.6 + _sbHeadVel.z * 0.4) + state.handHairPush.z * 0.25;
  if (vxAir * vxAir + vyAir * vyAir + vzAir * vzAir > 1e-4) {
    uniforms.uWindDir.value.set(vxAir, vyAir, vzAir).normalize();
  } else {
    uniforms.uWindDir.value.set(0, 0.15, -1).normalize();
  }

  const targetFlare = isSleepCalm
    ? 0
    : THREE.MathUtils.clamp(
        (Math.max(0, Math.abs(pelvisTurnRateY) - (isSleeping ? 0.4 : 0.15)) * 0.015 +
          Math.max(0, -_sbPelvisVel.y - (isSleeping ? 0.18 : 0.05)) * 0.038 +
          safeContact * 0.028) *
          bodyScale,
        0,
        0.14 * bodyScale
      );
  state.clothFlare = THREE.MathUtils.damp(state.clothFlare, targetFlare, isSleepCalm ? 14.0 : 6.5, dt);
  if (state.clothFlare < 0.0005) state.clothFlare = 0;

  const targetRipple = isSleepCalm
    ? 0
    : Math.min(
        1.35,
        Math.max(0, moveSpeed - speedThreshold) * 0.58 +
          Math.max(0, turnSpeed - turnThreshold) * 0.12 +
          safeContact * 0.9
      );
  state.clothRippleAmp = THREE.MathUtils.damp(
    state.clothRippleAmp,
    targetRipple,
    isSleepCalm ? 14.0 : 6.5,
    dt
  );
  if (state.clothRippleAmp < 0.005) state.clothRippleAmp = 0;

  const subSteps = 3;
  const subDt = dt / subSteps;

  // Fluid hair spring force: longer trailing silk inertia + real gravity drape + direct hand brush push
  const gravScale = isSleepCalm ? 2.6 : 5.4;
  const clothGravScale = isSleepCalm ? 2.4 : 5.2;
  _sbHairExt
    .copy(_sbHeadAcc)
    .multiplyScalar(isSleepCalm ? -0.04 : -0.105)
    .addScaledVector(_sbHeadVel, isSleepCalm ? -0.35 : -0.82)
    .addScaledVector(_sbGravSag, gravScale)
    .add(state.handHairPush);

  // Cloth external force: lag behind pelvis/chest motion + real gravity drape
  _sbClothExt
    .copy(_sbPelvisAcc)
    .multiplyScalar(isSleepCalm ? -0.03 : -0.072)
    .addScaledVector(_sbPelvisVel, isSleepCalm ? -0.25 : -0.58)
    .addScaledVector(_sbGravSag, clothGravScale);

  // Model-calibrated Breast forces (scaled cleanly to actual measured bust volume!)
  const bs = THREE.MathUtils.clamp(boobSizeScale, 0.35, 1.85);
  const boobInertia = 0.065 + 0.055 * bs;
  const boobStiff = 128 / Math.sqrt(bs);
  const boobDamp = 5.4 / Math.pow(bs, 0.25);
  const boobMaxEx = 0.054 * bodyScale * bs;
  const contactBounce = safeContact * 1.45;

  _sbBoobExtL
    .copy(_sbChestAcc)
    .multiplyScalar(-boobInertia)
    .addScaledVector(_sbChestFwd, chestTurnRateY * 0.26 * bs - thrustImpulse * 1.4 * bs - contactBounce)
    .addScaledVector(_sbChestRight, -Math.abs(chestTurnRateY) * 0.09 * bs)
    .addScaledVector(_sbGravSag, 3.8 * bs)
    .addScaledVector(THREE.Object3D.DEFAULT_UP, (-1.15 - thrustImpulse * 0.45 - contactBounce * 0.35) * bs)
    .add(state.handBoobPushL);

  _sbBoobExtR
    .copy(_sbChestAcc)
    .multiplyScalar(-boobInertia)
    .addScaledVector(_sbChestFwd, -chestTurnRateY * 0.26 * bs - thrustImpulse * 1.4 * bs - contactBounce)
    .addScaledVector(_sbChestRight, Math.abs(chestTurnRateY) * 0.09 * bs)
    .addScaledVector(_sbGravSag, 3.8 * bs)
    .addScaledVector(THREE.Object3D.DEFAULT_UP, (-1.15 - thrustImpulse * 0.45 - contactBounce * 0.35) * bs)
    .add(state.handBoobPushR);

  // Glute force
  _sbButtExt
    .copy(_sbPelvisAcc)
    .multiplyScalar(-0.085)
    .addScaledVector(_sbChestFwd, thrustImpulse * 1.75 + contactBounce * 0.9)
    .addScaledVector(_sbGravSag, 3.0)
    .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.82 - thrustImpulse * 0.42)
    .add(state.handButtPush);

  // Decay instantaneous hand-push accumulators cleanly each step
  state.handBoobPushL.multiplyScalar(0.35);
  state.handBoobPushR.multiplyScalar(0.35);
  state.handButtPush.multiplyScalar(0.35);
  state.handHairPush.multiplyScalar(0.45);

  for (let s = 0; s < subSteps; s++) {
    integrateSpring3(
      state.hairLagW,
      state.hairLagVelW,
      _sbHairExt,
      34,
      3.4,
      0.23 * bodyScale,
      subDt
    );
    integrateSpring3(
      state.clothLagW,
      state.clothLagVelW,
      _sbClothExt,
      58,
      5.6,
      0.18 * bodyScale,
      subDt
    );
    integrateSpring3(
      state.boobDispL,
      state.boobVelL,
      _sbBoobExtL,
      boobStiff,
      boobDamp,
      boobMaxEx,
      subDt
    );
    integrateSpring3(
      state.boobDispR,
      state.boobVelR,
      _sbBoobExtR,
      boobStiff,
      boobDamp,
      boobMaxEx,
      subDt
    );
    integrateSpring3(
      state.buttDisp,
      state.buttVel,
      _sbButtExt,
      122,
      6.4,
      0.046 * bodyScale,
      subDt
    );
  }

  uniforms.uHairLagW.value.copy(state.hairLagW);
  uniforms.uClothLagW.value.copy(state.clothLagW);
  uniforms.uClothFlare.value = state.clothFlare;
  uniforms.uClothRippleAmp.value = state.clothRippleAmp;
  uniforms.uBoobDispL.value.copy(state.boobDispL);
  uniforms.uBoobDispR.value.copy(state.boobDispR);
  uniforms.uButtDisp.value.copy(state.buttDisp);
}
