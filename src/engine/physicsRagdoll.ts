import { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import * as CANNON from 'cannon-es';
import * as THREE from 'three';
import {
  CharacterPhysicsMode,
  GrabBehavior,
  ModelToggleItem,
  RoomTheme,
  UnityJointConstraintSpec,
  UnityPhysBoneConstraintSpec,
  UnityTransformConstraintSpec,
} from '../types/sanctuary';
import {
  BlendshapeBinding,
  LoadedAvatarAsset,
  releasePooledAvatarAsset,
} from './modelStorage';
import { createContactShadowTexture } from './proceduralTextures';
import {
  bakeAvatarSoftPhysics,
  buildMeshRoleMap,
  createSoftBodySpringState,
  discoverExtraSkinPhysicsBones,
  isForbiddenStructuralOrLimbBone,
  MeshPhysicsRole,
  SoftBodySpringState,
  SoftPhysicsUniforms,
  stepSoftBodyPhysics,
} from './softBodyPhysics';

export const COLLISION_GROUP_ENV = 1;
const PART_GROUP_BIT: Record<RagdollPartKey, number> = {
  pelvis: 1 << 1,
  torso: 1 << 2,
  head: 1 << 3,
  leftUpperArm: 1 << 4,
  leftLowerArm: 1 << 5,
  rightUpperArm: 1 << 6,
  rightLowerArm: 1 << 7,
  leftThigh: 1 << 8,
  leftShin: 1 << 9,
  rightThigh: 1 << 10,
  rightShin: 1 << 11,
};
export const COLLISION_GROUP_RAGDOLL =
  (1 << 1) |
  (1 << 2) |
  (1 << 3) |
  (1 << 4) |
  (1 << 5) |
  (1 << 6) |
  (1 << 7) |
  (1 << 8) |
  (1 << 9) |
  (1 << 10) |
  (1 << 11);

// Non-explosive anatomical collision mask: collides with ENV + non-adjacent parts while preventing hip/torso/shoulder overlap chatter
const PART_COLLISION_MASK: Record<RagdollPartKey, number> = {
  pelvis:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(
        PART_GROUP_BIT.torso |
        PART_GROUP_BIT.head |
        PART_GROUP_BIT.leftUpperArm |
        PART_GROUP_BIT.rightUpperArm |
        PART_GROUP_BIT.leftThigh |
        PART_GROUP_BIT.rightThigh
      )),
  torso:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(
        PART_GROUP_BIT.pelvis |
        PART_GROUP_BIT.head |
        PART_GROUP_BIT.leftUpperArm |
        PART_GROUP_BIT.rightUpperArm |
        PART_GROUP_BIT.leftLowerArm |
        PART_GROUP_BIT.rightLowerArm |
        PART_GROUP_BIT.leftThigh |
        PART_GROUP_BIT.rightThigh
      )),
  head:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(
        PART_GROUP_BIT.pelvis |
        PART_GROUP_BIT.torso |
        PART_GROUP_BIT.leftUpperArm |
        PART_GROUP_BIT.rightUpperArm
      )),
  leftUpperArm:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(PART_GROUP_BIT.pelvis | PART_GROUP_BIT.torso | PART_GROUP_BIT.head | PART_GROUP_BIT.leftLowerArm)),
  leftLowerArm:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL & ~(PART_GROUP_BIT.torso | PART_GROUP_BIT.leftUpperArm)),
  rightUpperArm:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(PART_GROUP_BIT.pelvis | PART_GROUP_BIT.torso | PART_GROUP_BIT.head | PART_GROUP_BIT.rightLowerArm)),
  rightLowerArm:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL & ~(PART_GROUP_BIT.torso | PART_GROUP_BIT.rightUpperArm)),
  leftThigh:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(PART_GROUP_BIT.pelvis | PART_GROUP_BIT.torso | PART_GROUP_BIT.rightThigh | PART_GROUP_BIT.leftShin)),
  leftShin:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL & ~(PART_GROUP_BIT.leftThigh | PART_GROUP_BIT.rightShin)),
  rightThigh:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL &
      ~(PART_GROUP_BIT.pelvis | PART_GROUP_BIT.torso | PART_GROUP_BIT.leftThigh | PART_GROUP_BIT.rightShin)),
  rightShin:
    COLLISION_GROUP_ENV |
    (COLLISION_GROUP_RAGDOLL & ~(PART_GROUP_BIT.rightThigh | PART_GROUP_BIT.leftShin)),
};

export type GrabPartKey = RagdollPartKey | 'moveRing';

export interface HandPushProbe {
  id: string;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  radius: number;
}

interface EnvBoxCollider {
  center: THREE.Vector3;
  halfExtents: THREE.Vector3;
  quat: THREE.Quaternion;
  invQuat: THREE.Quaternion;
  isWall: boolean;
}

export type RagdollPartKey =
  | 'pelvis'
  | 'torso'
  | 'head'
  | 'leftUpperArm'
  | 'leftLowerArm'
  | 'rightUpperArm'
  | 'rightLowerArm'
  | 'leftThigh'
  | 'leftShin'
  | 'rightThigh'
  | 'rightShin';

const ALL_PART_KEYS: RagdollPartKey[] = [
  'pelvis',
  'torso',
  'head',
  'leftUpperArm',
  'leftLowerArm',
  'rightUpperArm',
  'rightLowerArm',
  'leftThigh',
  'leftShin',
  'rightThigh',
  'rightShin',
];

interface MappedBones {
  hips: THREE.Object3D | null;
  spine: THREE.Object3D | null;
  chest: THREE.Object3D | null;
  neck: THREE.Object3D | null;
  head: THREE.Object3D | null;
  leftEye: THREE.Object3D | null;
  rightEye: THREE.Object3D | null;
  leftShoulder: THREE.Object3D | null;
  leftUpperArm: THREE.Object3D | null;
  leftLowerArm: THREE.Object3D | null;
  leftHand: THREE.Object3D | null;
  rightShoulder: THREE.Object3D | null;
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

export type SecondaryClothKind = 'boob' | 'ass' | 'hair' | 'cloth';

export interface SecondaryClothBone {
  bone: THREE.Object3D;
  restLocalQuat: THREE.Quaternion;
  localHangDir: THREE.Vector3;
  prevRootPosW: THREE.Vector3;
  tipPosW: THREE.Vector3;
  tipVelW: THREE.Vector3;
  boneLen: number;
  stiffness: number;
  damping: number;
  maxAngle: number;
  gravityScale: number;
  kind: SecondaryClothKind;
}

interface LifelikeChannel {
  bindings: BlendshapeBinding[];
  vrmExprNames: string[];
  toggleItems: ModelToggleItem[];
}

interface LifelikeExpressions {
  blink: LifelikeChannel;
  smile: LifelikeChannel;
  relaxed: LifelikeChannel;
  blush: LifelikeChannel;
  surprised: LifelikeChannel;
  sleepy: LifelikeChannel;
  manualConflictToggles: ModelToggleItem[];
  restLeftEyeQ: THREE.Quaternion | null;
  restRightEyeQ: THREE.Quaternion | null;
}

export interface JointAngularLimit {
  partA: RagdollPartKey;
  partB: RagdollPartKey;
  pivotA: THREE.Vector3;
  pivotB: THREE.Vector3;
  twistAxis: THREE.Vector3;
  flexTargetAxis: THREE.Vector3;
  sideAxis: THREE.Vector3;
  twistMin: number;
  twistMax: number;
  flexMin: number;
  flexMax: number;
  sideMin: number;
  sideMax: number;
  isHinge: boolean;
  freeSwing: boolean;
  fromPackage: boolean;
}

export interface ResolvedTransformConstraint {
  target: THREE.Object3D;
  kind: UnityTransformConstraintSpec['kind'];
  weight: number;
  sources: { obj: THREE.Object3D; weight: number; restQOffset: THREE.Quaternion; restPosOffsetLocal: THREE.Vector3 }[];
  affectRotation: [boolean, boolean, boolean];
  affectTranslation: [boolean, boolean, boolean];
  aimVector: THREE.Vector3;
  upVector: THREE.Vector3;
  restTargetLocalPos: THREE.Vector3;
  restTargetLocalQuat: THREE.Quaternion;
  restTargetLocalScale: THREE.Vector3;
  restPosOffsetW: THREE.Vector3;
}

export interface PhysicsCharacterInstance {
  instanceId: string;
  modelId: string;
  name: string;
  isFromPool: boolean;
  mode: CharacterPhysicsMode;
  scale: number;
  vrm: VRM | null;
  visualRoot: THREE.Group;
  colliderProxyGroup: THREE.Group;
  bodies: Record<RagdollPartKey, CANNON.Body>;
  partCapsuleHalfLen: Record<RagdollPartKey, number>;
  partCapsuleRadius: Record<RagdollPartKey, number>;
  proxies: Record<RagdollPartKey, THREE.Mesh>;
  proxyMats: Record<RagdollPartKey, THREE.ShaderMaterial>;
  constraints: CANNON.PointToPointConstraint[];
  constraintsAttached: boolean;
  pinnedParts: Set<RagdollPartKey>;
  pinnedAnchors: Partial<Record<RagdollPartKey, THREE.Vector3>>;
  baseBoneToBodyOffset: Record<RagdollPartKey, THREE.Vector3>;
  baseBodyShapes: Record<RagdollPartKey, { radius: number; offsets: THREE.Vector3[] }>;
  jointMeta: {
    constraint: CANNON.PointToPointConstraint;
    basePivotA: THREE.Vector3;
    basePivotB: THREE.Vector3;
  }[];
  jointLimits: JointAngularLimit[];
  transformConstraints: ResolvedTransformConstraint[];
  posedDirs: Partial<Record<RagdollPartKey, THREE.Vector3>>;
  posedQuats: Partial<Record<RagdollPartKey, THREE.Quaternion>>;
  poseRootQuat: THREE.Quaternion;
  restHeadLocalUp: THREE.Vector3;
  clothBones: SecondaryClothBone[];
  bones: MappedBones;
  restHipsLocalPos: THREE.Vector3 | null;
  restHipsWorldPos: THREE.Vector3;
  restWorldQuats: Partial<Record<RagdollPartKey, THREE.Quaternion>>;
  restChestWorldQuat: THREE.Quaternion | null;
  restNeckLocalQuat: THREE.Quaternion | null;
  restShoulderLocalQuatL: THREE.Quaternion | null;
  restShoulderLocalQuatR: THREE.Quaternion | null;
  restHandLocalQuatL: THREE.Quaternion | null;
  restHandLocalQuatR: THREE.Quaternion | null;
  restFootLocalQuatL: THREE.Quaternion | null;
  restFootLocalQuatR: THREE.Quaternion | null;
  avatarForward: THREE.Vector3;
  avatarRight: THREE.Vector3;
  restArmDirL: THREE.Vector3;
  restArmDirR: THREE.Vector3;
  restForearmDirL: THREE.Vector3;
  restForearmDirR: THREE.Vector3;
  restThighDirL: THREE.Vector3;
  restThighDirR: THREE.Vector3;
  restShinDirL: THREE.Vector3;
  restShinDirR: THREE.Vector3;
  pelvisOffsetFromFloor: number;
  toggles: ModelToggleItem[];
  meshesById: Map<string, THREE.Object3D[]>;
  blendshapesById: Map<string, BlendshapeBinding[]>;
  cleanupUrls: string[];
  grabbedBy: string | null;
  lookAtPlayer: boolean;
  thrustEnabled: boolean;
  thrustSpeed: number;
  thrustPhase: number;
  poseDropping: boolean;
  poseDropVelY: number;
  posePushOffsets: Record<RagdollPartKey, { disp: THREE.Vector3; vel: THREE.Vector3 }>;
  pushWakeUntil: number;
  boobSizeScale: number;
  moveRingGroup: THREE.Group;
  moveRingOuter: THREE.Mesh;
  moveRingDisc: THREE.Mesh;
  moveRingOuterMat: THREE.MeshBasicMaterial;
  moveRingDiscMat: THREE.MeshBasicMaterial;
  contactShadow: THREE.Mesh;
  contactShadowMat: THREE.MeshBasicMaterial;
  life: LifelikeExpressions;
  nextBlinkAt: number;
  blinkVal: number;
  blinkClosing: boolean;
  doubleBlinkQueued: boolean;
  grabReaction: number;
  saccadeTargetYaw: number;
  saccadeTargetPitch: number;
  nextSaccadeAt: number;
  softBodyState: SoftBodySpringState;
  softPhysUniforms: SoftPhysicsUniforms;
}

// Pre-allocated scratch math objects (Zero GC inside simulation tick)
const _tmpQuat = new THREE.Quaternion();
const _tmpRootQuat = new THREE.Quaternion();
const _tmpDeltaQuat = new THREE.Quaternion();
const _tmpParentWorldQ = new THREE.Quaternion();
const _tmpInvParentQ = new THREE.Quaternion();
const _tmpTargetDir = new THREE.Vector3();
const _tmpTargetDir2 = new THREE.Vector3();
const _tmpAxis = new THREE.Vector3();
const _tmpVec = new THREE.Vector3();
const _tmpVecB = new THREE.Vector3();
const _tmpUp = new THREE.Vector3();
const _tmpRightW = new THREE.Vector3();
const _tmpUpW = new THREE.Vector3();
const _tmpFwdW = new THREE.Vector3();
const _tmpNegFwd = new THREE.Vector3();
const _segA = new THREE.Vector3();
const _segB = new THREE.Vector3();
const _segClosest = new THREE.Vector3();
const _limbOrigin = new THREE.Vector3();
const _limbMid = new THREE.Vector3();
const _limbAim = new THREE.Vector3();
const _clothCurPos = new THREE.Vector3();
const _clothRestW = new THREE.Vector3();
const _clothRestTipW = new THREE.Vector3();
const _clothAccel = new THREE.Vector3();
const _clothDesiredW = new THREE.Vector3();
const _clothDesiredL = new THREE.Vector3();
const _clothSwingQ = new THREE.Quaternion();
const _clothTargetQ = new THREE.Quaternion();
const _clothColCenter = new THREE.Vector3();
const _clothPush = new THREE.Vector3();
const _tmpEuler = new THREE.Euler();
const _lookMatRest = new THREE.Matrix4();
const _lookMatTarget = new THREE.Matrix4();
const _lookDeltaQ = new THREE.Quaternion();
const _rayFrom = new CANNON.Vec3();
const _rayTo = new CANNON.Vec3();
const _rayHit = new CANNON.RaycastResult();
const _tmpPlaneQuat = new THREE.Quaternion().setFromEuler(
  new THREE.Euler(-Math.PI / 2, 0, 0)
);
const CLOTH_COLLIDE_KEYS: readonly RagdollPartKey[] = [
  'head',
  'torso',
  'pelvis',
  'leftUpperArm',
  'leftLowerArm',
  'rightUpperArm',
  'rightLowerArm',
  'leftThigh',
  'leftShin',
  'rightThigh',
  'rightShin',
];
const _clothRootVel = new THREE.Vector3();
const _torsoDeltaQ = new THREE.Quaternion();
const _torsoFwdW = new THREE.Vector3();
const _torsoUpW = new THREE.Vector3();
const _sleepHoldInsts = new Set<PhysicsCharacterInstance>();
const _cannonZeroVec = new CANNON.Vec3(0, 0, 0);
const _cannonLiftVec = new CANNON.Vec3(0, 0, 0);
const _cannonTorqueVec = new CANNON.Vec3(0, 0, 0);

const _tmpThrustDir = new THREE.Vector3();
const _tmpThrustQuat = new THREE.Quaternion();
const _tmpThrustQuat2 = new THREE.Quaternion();
const _jQ_A = new THREE.Quaternion();
const _jQ_B = new THREE.Quaternion();
const _jQ_InvB = new THREE.Quaternion();
const _jQ_Rel = new THREE.Quaternion();
const _jQ_Twist = new THREE.Quaternion();
const _jQ_Swing = new THREE.Quaternion();
const _jQ_RelClamped = new THREE.Quaternion();
const _jQ_TargetB = new THREE.Quaternion();
const _jQ_Err = new THREE.Quaternion();
const _jAxis = new THREE.Vector3();
const _jVec = new THREE.Vector3();
const _jU = new THREE.Vector3();
const _jPivotW = new THREE.Vector3();
const _jParentDir = new THREE.Vector3();
const _jParentQuat = new THREE.Quaternion();
const _jGrabbedSet = new Set<RagdollPartKey>();
const _tcPos = new THREE.Vector3();
const _tcPosSum = new THREE.Vector3();
const _tcQuat = new THREE.Quaternion();
const _tcQuatAcc = new THREE.Quaternion();
const _tcScaleSum = new THREE.Vector3();
const _tcVec = new THREE.Vector3();
const _tcDir = new THREE.Vector3();
const _tcUp = new THREE.Vector3();
const _tcRight = new THREE.Vector3();
const _tcMat = new THREE.Matrix4();
const _tcEuler = new THREE.Euler();
const _thrustOffsetRoot = new THREE.Vector3();
const _thrustOffsetW = new THREE.Vector3();
const _sbStepHeadW = new THREE.Vector3();
const _sbStepChestW = new THREE.Vector3();
const _sbStepPelvisW = new THREE.Vector3();
const _sbStepChestQ = new THREE.Quaternion();
const _sbStepPelvisQ = new THREE.Quaternion();
const _sbLTTop = new THREE.Vector3();
const _sbLTBot = new THREE.Vector3();
const _sbRTTop = new THREE.Vector3();
const _sbRTBot = new THREE.Vector3();
const _pushTargetPart: Record<RagdollPartKey, THREE.Vector3> = {
  pelvis: new THREE.Vector3(),
  torso: new THREE.Vector3(),
  head: new THREE.Vector3(),
  leftUpperArm: new THREE.Vector3(),
  leftLowerArm: new THREE.Vector3(),
  rightUpperArm: new THREE.Vector3(),
  rightLowerArm: new THREE.Vector3(),
  leftThigh: new THREE.Vector3(),
  leftShin: new THREE.Vector3(),
  rightThigh: new THREE.Vector3(),
  rightShin: new THREE.Vector3(),
};
const _pushOtherA = new THREE.Vector3();
const _pushOtherB = new THREE.Vector3();
const _pushOtherClosest = new THREE.Vector3();
const _obbLocalPt = new THREE.Vector3();
const _obbDeltaW = new THREE.Vector3();
const _obbClamped = new THREE.Vector3();
const _obbPushLocal = new THREE.Vector3();
const _obbPushW = new THREE.Vector3();
const _pushForceAcc = new THREE.Vector3();

function createSoftRimMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color('#38bdf8') },
      uOpacity: { value: 0.0 },
    },
    vertexShader: `
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPosition.xyz;
        vNormalV = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying vec3 vNormalV;
      varying vec3 vViewPos;
      void main() {
        vec3 n = normalize(vNormalV);
        vec3 v = normalize(vViewPos);
        float rim = 1.0 - abs(dot(n, v));
        float glow = pow(clamp(rim, 0.0, 1.0), 2.15);
        float alpha = (0.04 + glow * 0.96) * uOpacity;
        gl_FragColor = vec4(uColor, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
    visible: false,
  });
}

function closestPointOnSegment(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  out: THREE.Vector3
): THREE.Vector3 {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const abz = b.z - a.z;
  const lenSq = abx * abx + aby * aby + abz * abz;
  if (lenSq < 1e-6) return out.copy(a);
  const t = Math.max(
    0,
    Math.min(
      1,
      ((p.x - a.x) * abx + (p.y - a.y) * aby + (p.z - a.z) * abz) / lenSq
    )
  );
  return out.set(a.x + abx * t, a.y + aby * t, a.z + abz * t);
}

export class SanctuaryPhysicsWorld {
  public readonly world: CANNON.World;
  private grabBehavior: GrabBehavior = 'physics';
  private currentTheme: RoomTheme = 'loft';
  private readonly envBodies: CANNON.Body[] = [];
  private readonly virtualEnvBoxes: EnvBoxCollider[] = [];
  private readonly allEnvBoxes: EnvBoxCollider[] = [];
  private readonly xrPlaneBodies = new Map<
    object,
    { body: CANNON.Body | null; obb: EnvBoxCollider | null; lastChanged: number; shadowMesh: THREE.Mesh | null }
  >();
  private readonly xrMeshBodies = new Map<
    object,
    { body: CANNON.Body; obb: EnvBoxCollider; lastChanged: number }
  >();
  private readonly xrShadowMat = new THREE.ShadowMaterial({ opacity: 0.34 });
  private contactShadowTex: THREE.CanvasTexture | null = null;
  private xrSyncTick = 0;
  private roomScalePolygon: { x: number; z: number }[] = [];
  private roomScaleCenter = new THREE.Vector3(0, 0, -0.5);
  private hasRoomScaleBounds = false;
  private xrWallBounds: {
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  } | null = null;
  private readonly ragdollMat: CANNON.Material;
  private readonly envMat: CANNON.Material;
  private readonly activeGrabs = new Map<
    string,
    {
      instance: PhysicsCharacterInstance;
      partKey: GrabPartKey;
      offset: THREE.Vector3;
      targetPos: THREE.Vector3;
      prevBodyPos: THREE.Vector3;
      startCtrlQuat: THREE.Quaternion;
      currentCtrlQuat: THREE.Quaternion;
      hasCtrlQuat: boolean;
      startPartQuat: THREE.Quaternion;
      wasPinMode: boolean;
    }
  >();

  constructor() {
    this.world = new CANNON.World();
    this.world.gravity.set(0, -9.81, 0);
    this.world.allowSleep = true;
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    const solver = new CANNON.GSSolver();
    solver.iterations = 24;
    solver.tolerance = 0.0005;
    this.world.solver = solver;

    this.ragdollMat = new CANNON.Material('ragdoll');
    this.envMat = new CANNON.Material('env');
    this.world.addContactMaterial(
      new CANNON.ContactMaterial(this.ragdollMat, this.envMat, {
        friction: 0.72,
        restitution: 0.0,
        contactEquationStiffness: 1.2e6,
        contactEquationRelaxation: 5,
      })
    );
    this.world.addContactMaterial(
      new CANNON.ContactMaterial(this.ragdollMat, this.ragdollMat, {
        friction: 0.45,
        restitution: 0.0,
        contactEquationStiffness: 1.5e5,
        contactEquationRelaxation: 6,
      })
    );

    this.rebuildEnvironmentColliders('loft');
  }

  public setGrabBehavior(behavior: GrabBehavior): void {
    this.grabBehavior = behavior;
  }

  public getGrabBehavior(): GrabBehavior {
    return this.grabBehavior;
  }

  private getPartWorldSegment(
    inst: PhysicsCharacterInstance,
    partKey: RagdollPartKey,
    outA: THREE.Vector3,
    outB: THREE.Vector3
  ): boolean {
    const bones = inst.bones;
    const s = inst.scale;
    switch (partKey) {
      case 'pelvis': {
        if (bones.hips) {
          bones.hips.getWorldPosition(outA);
          const upRef = bones.spine ?? bones.chest;
          if (upRef) {
            upRef.getWorldPosition(outB);
            _limbAim.subVectors(outB, outA);
            if (_limbAim.lengthSq() > 1e-5) {
              _limbAim.normalize().multiplyScalar(0.05 * s);
              outB.copy(outA).add(_limbAim);
              outA.sub(_limbAim);
              return true;
            }
          }
          outB.copy(outA).addScaledVector(THREE.Object3D.DEFAULT_UP, 0.05 * s);
          outA.addScaledVector(THREE.Object3D.DEFAULT_UP, -0.05 * s);
          return true;
        }
        break;
      }
      case 'torso': {
        const aNode = bones.spine ?? bones.hips;
        const bNode = bones.chest ?? bones.head;
        if (aNode && bNode) {
          aNode.getWorldPosition(outA);
          bNode.getWorldPosition(outB);
          if (bNode === bones.head) {
            outB.lerpVectors(outA, outB, 0.72);
          }
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      }
      case 'head': {
        if (bones.head) {
          bones.head.getWorldPosition(outA);
          bones.head.getWorldQuaternion(_tmpQuat);
          _tmpUp.copy(inst.restHeadLocalUp).applyQuaternion(_tmpQuat);
          outA.addScaledVector(_tmpUp, 0.095 * s);
          outB.copy(outA);
          return true;
        }
        break;
      }
      case 'leftUpperArm':
        if (bones.leftUpperArm && bones.leftLowerArm) {
          bones.leftUpperArm.getWorldPosition(outA);
          bones.leftLowerArm.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'leftLowerArm':
        if (bones.leftLowerArm && bones.leftHand) {
          bones.leftLowerArm.getWorldPosition(outA);
          bones.leftHand.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'rightUpperArm':
        if (bones.rightUpperArm && bones.rightLowerArm) {
          bones.rightUpperArm.getWorldPosition(outA);
          bones.rightLowerArm.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'rightLowerArm':
        if (bones.rightLowerArm && bones.rightHand) {
          bones.rightLowerArm.getWorldPosition(outA);
          bones.rightHand.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'leftThigh':
        if (bones.leftUpperLeg && bones.leftLowerLeg) {
          bones.leftUpperLeg.getWorldPosition(outA);
          bones.leftLowerLeg.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'leftShin':
        if (bones.leftLowerLeg && bones.leftFoot) {
          bones.leftLowerLeg.getWorldPosition(outA);
          bones.leftFoot.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'rightThigh':
        if (bones.rightUpperLeg && bones.rightLowerLeg) {
          bones.rightUpperLeg.getWorldPosition(outA);
          bones.rightLowerLeg.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
      case 'rightShin':
        if (bones.rightLowerLeg && bones.rightFoot) {
          bones.rightLowerLeg.getWorldPosition(outA);
          bones.rightFoot.getWorldPosition(outB);
          if (outA.distanceToSquared(outB) > 1e-5) return true;
        }
        break;
    }

    const b = inst.bodies[partKey];
    const halfLen = inst.partCapsuleHalfLen[partKey] * s;
    _tmpQuat.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
    _tmpVec.set(0, halfLen, 0).applyQuaternion(_tmpQuat);
    outA.set(b.position.x - _tmpVec.x, b.position.y - _tmpVec.y, b.position.z - _tmpVec.z);
    outB.set(b.position.x + _tmpVec.x, b.position.y + _tmpVec.y, b.position.z + _tmpVec.z);
    return false;
  }

  public findNearestGrabbable(
    worldPos: THREE.Vector3,
    maxDist: number,
    instances: PhysicsCharacterInstance[],
    outHitPoint: THREE.Vector3
  ): {
    instance: PhysicsCharacterInstance;
    partKey: GrabPartKey;
    distance: number;
  } | null {
    let bestScore = maxDist;
    let bestDist = maxDist;
    let bestInst: PhysicsCharacterInstance | null = null;
    let bestKey: GrabPartKey = 'pelvis';

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const k = ALL_PART_KEYS[p];
        const radius = inst.partCapsuleRadius[k] * inst.scale;
        this.getPartWorldSegment(inst, k, _segA, _segB);
        closestPointOnSegment(worldPos, _segA, _segB, _segClosest);
        const rawDist = worldPos.distanceTo(_segClosest);
        const surfDist = Math.max(0, rawDist - radius * 0.72);

        // Give peripheral limbs (hands/forearms/head/feet) slight priority over large pelvis/torso
        const isLimb =
          k === 'leftLowerArm' ||
          k === 'rightLowerArm' ||
          k === 'head' ||
          k === 'leftShin' ||
          k === 'rightShin';
        const score = surfDist - (isLimb ? 0.025 : 0);

        if (surfDist < maxDist && score < bestScore) {
          bestScore = score;
          bestDist = surfDist;
          bestInst = inst;
          bestKey = k;
          outHitPoint.copy(_segClosest);
        }
      }

      // Also check floor Move Ring disc underneath the character
      const ringPos = inst.moveRingGroup.position;
      const ringScale = Math.max(0.55, inst.scale);
      const ringR = 0.34 * ringScale;
      const horizDist = Math.hypot(worldPos.x - ringPos.x, worldPos.z - ringPos.z);
      const radialExcess = Math.max(0, horizDist - ringR);
      const vertDist = Math.abs(worldPos.y - ringPos.y);
      const ringDist = Math.hypot(radialExcess, vertDist);
      if (ringDist < maxDist && ringDist < bestScore) {
        bestScore = ringDist;
        bestDist = ringDist;
        bestInst = inst;
        bestKey = 'moveRing';
        outHitPoint.set(
          THREE.MathUtils.clamp(worldPos.x, ringPos.x - ringR, ringPos.x + ringR),
          ringPos.y,
          THREE.MathUtils.clamp(worldPos.z, ringPos.z - ringR, ringPos.z + ringR)
        );
      }
    }

    return bestInst
      ? { instance: bestInst, partKey: bestKey, distance: bestDist }
      : null;
  }

  public updatePartHighlights(
    instances: PhysicsCharacterInstance[],
    hovered: Map<PhysicsCharacterInstance, Set<GrabPartKey>>,
    grabbed: Map<PhysicsCharacterInstance, Set<GrabPartKey>>,
    pinMode: boolean,
    pulse: number
  ): void {
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      const hovSet = hovered.get(inst);
      const grabSet = grabbed.get(inst);
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const k = ALL_PART_KEYS[p];
        const mat = inst.proxyMats[k];
        if (grabSet?.has(k)) {
          mat.visible = true;
          mat.uniforms.uColor.value.set(pinMode ? '#e879f9' : '#fb7185');
          mat.uniforms.uOpacity.value = 0.55;
        } else if (hovSet?.has(k)) {
          mat.visible = true;
          mat.uniforms.uColor.value.set(pinMode ? '#c084fc' : '#38bdf8');
          mat.uniforms.uOpacity.value = 0.28 + pulse * 0.14;
        } else {
          mat.visible = false;
          mat.uniforms.uOpacity.value = 0;
        }
      }

      if (grabSet?.has('moveRing')) {
        inst.moveRingOuterMat.color.set(pinMode ? '#e879f9' : '#fb7185');
        inst.moveRingOuterMat.opacity = 0.96;
        inst.moveRingDiscMat.color.set(pinMode ? '#e879f9' : '#fb7185');
        inst.moveRingDiscMat.opacity = 0.28;
      } else if (hovSet?.has('moveRing')) {
        inst.moveRingOuterMat.color.set(pinMode ? '#c084fc' : '#38bdf8');
        inst.moveRingOuterMat.opacity = 0.9;
        inst.moveRingDiscMat.color.set(pinMode ? '#c084fc' : '#38bdf8');
        inst.moveRingDiscMat.opacity = 0.18 + pulse * 0.08;
      } else {
        inst.moveRingOuterMat.color.set('#38bdf8');
        inst.moveRingOuterMat.opacity = 0.44;
        inst.moveRingDiscMat.color.set('#38bdf8');
        inst.moveRingDiscMat.opacity = 0.06;
      }
    }
  }

  private rebuildCombinedEnvColliders(): void {
    this.allEnvBoxes.length = 0;
    for (let i = 0; i < this.virtualEnvBoxes.length; i++) {
      this.allEnvBoxes.push(this.virtualEnvBoxes[i]);
    }
    this.xrPlaneBodies.forEach((entry) => {
      if (entry.obb) this.allEnvBoxes.push(entry.obb);
    });
    this.xrMeshBodies.forEach((entry) => {
      if (entry.obb) this.allEnvBoxes.push(entry.obb);
    });
  }

  public clearXrRoomColliders(scene: THREE.Scene): void {
    this.xrPlaneBodies.forEach((entry) => {
      if (entry.body) this.world.removeBody(entry.body);
      if (entry.shadowMesh) {
        scene.remove(entry.shadowMesh);
        entry.shadowMesh.geometry.dispose();
      }
    });
    this.xrPlaneBodies.clear();

    this.xrMeshBodies.forEach((entry) => {
      this.world.removeBody(entry.body);
    });
    this.xrMeshBodies.clear();

    this.xrSyncTick = 0;
    this.roomScalePolygon = [];
    this.roomScaleCenter.set(0, 0, -0.5);
    this.hasRoomScaleBounds = false;
    this.xrWallBounds = null;
    this.rebuildCombinedEnvColliders();
  }

  private clampInsideRoomPolygon(
    pos: { x: number; z: number },
    margin: number
  ): boolean {
    const poly = this.roomScalePolygon;
    if (poly.length < 3) return false;
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i].x;
      const zi = poly[i].z;
      const xj = poly[j].x;
      const zj = poly[j].z;
      const intersect =
        zi > pos.z !== zj > pos.z &&
        pos.x < ((xj - xi) * (pos.z - zi)) / (zj - zi + 1e-9) + xi;
      if (intersect) inside = !inside;
    }
    if (inside) {
      // Also keep clear of boundary edge by margin
      let minDist = Infinity;
      let bestX = pos.x;
      let bestZ = pos.z;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const ax = poly[j].x;
        const az = poly[j].z;
        const bx = poly[i].x;
        const bz = poly[i].z;
        const abx = bx - ax;
        const abz = bz - az;
        const lenSq = abx * abx + abz * abz;
        const t = lenSq > 1e-6 ? THREE.MathUtils.clamp(((pos.x - ax) * abx + (pos.z - az) * abz) / lenSq, 0, 1) : 0;
        const px = ax + abx * t;
        const pz = az + abz * t;
        const d = Math.hypot(pos.x - px, pos.z - pz);
        if (d < minDist) {
          minDist = d;
          bestX = px;
          bestZ = pz;
        }
      }
      if (minDist < margin) {
        const dx = this.roomScaleCenter.x - bestX;
        const dz = this.roomScaleCenter.z - bestZ;
        const len = Math.hypot(dx, dz);
        if (len > 1e-4) {
          pos.x = bestX + (dx / len) * margin;
          pos.z = bestZ + (dz / len) * margin;
          return true;
        }
      }
      return false;
    }

    let bestDistSq = Infinity;
    let closeX = this.roomScaleCenter.x;
    let closeZ = this.roomScaleCenter.z;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const ax = poly[j].x;
      const az = poly[j].z;
      const bx = poly[i].x;
      const bz = poly[i].z;
      const abx = bx - ax;
      const abz = bz - az;
      const lenSq = abx * abx + abz * abz;
      const t = lenSq > 1e-6 ? THREE.MathUtils.clamp(((pos.x - ax) * abx + (pos.z - az) * abz) / lenSq, 0, 1) : 0;
      const px = ax + abx * t;
      const pz = az + abz * t;
      const dSq = (pos.x - px) ** 2 + (pos.z - pz) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        closeX = px;
        closeZ = pz;
      }
    }
    const dx = this.roomScaleCenter.x - closeX;
    const dz = this.roomScaleCenter.z - closeZ;
    const len = Math.hypot(dx, dz);
    if (len > 1e-4) {
      pos.x = closeX + (dx / len) * margin;
      pos.z = closeZ + (dz / len) * margin;
    } else {
      pos.x = closeX;
      pos.z = closeZ;
    }
    return true;
  }

  private clampHorizontalInPlace(
    pos: { x: number; z: number },
    margin: number,
    theme: RoomTheme = this.currentTheme
  ): boolean {
    const oldX = pos.x;
    const oldZ = pos.z;

    if (theme === 'passthrough') {
      if (this.xrWallBounds) {
        const wb = this.xrWallBounds;
        const safeMinX = wb.minX + margin;
        const safeMaxX = wb.maxX - margin;
        const safeMinZ = wb.minZ + margin;
        const safeMaxZ = wb.maxZ - margin;
        if (safeMaxX > safeMinX) {
          pos.x = THREE.MathUtils.clamp(pos.x, safeMinX, safeMaxX);
        }
        if (safeMaxZ > safeMinZ) {
          pos.z = THREE.MathUtils.clamp(pos.z, safeMinZ, safeMaxZ);
        }
      } else if (this.hasRoomScaleBounds && this.roomScalePolygon.length >= 3) {
        this.clampInsideRoomPolygon(pos, margin);
      } else {
        // Fallback MR room bounds centered around Guardian/origin when user hasn't scanned walls
        pos.x = THREE.MathUtils.clamp(
          pos.x,
          this.roomScaleCenter.x - 2.4 + margin,
          this.roomScaleCenter.x + 2.4 - margin
        );
        pos.z = THREE.MathUtils.clamp(
          pos.z,
          this.roomScaleCenter.z - 2.4 + margin,
          this.roomScaleCenter.z + 2.4 - margin
        );
      }
      return Math.abs(pos.x - oldX) > 1e-5 || Math.abs(pos.z - oldZ) > 1e-5;
    }

    if (theme === 'loft') {
      pos.x = THREE.MathUtils.clamp(pos.x, -3.22 + margin, 3.22 - margin);
      pos.z = THREE.MathUtils.clamp(pos.z, -2.42 + margin, 2.76 - margin);
    } else if (theme === 'tatami') {
      pos.x = THREE.MathUtils.clamp(pos.x, -2.82 + margin, 2.82 - margin);
      pos.z = THREE.MathUtils.clamp(pos.z, -2.28 + margin, 2.66 - margin);
    } else if (theme === 'terrace') {
      pos.x = THREE.MathUtils.clamp(pos.x, -3.06 + margin, 3.06 - margin);
      pos.z = THREE.MathUtils.clamp(pos.z, -2.40 + margin, 2.76 - margin);
    }
    return Math.abs(pos.x - oldX) > 1e-5 || Math.abs(pos.z - oldZ) > 1e-5;
  }

  public clampToRoomScale(
    desired: THREE.Vector3,
    theme: RoomTheme = 'loft'
  ): THREE.Vector3 {
    const out = desired.clone();
    out.y = THREE.MathUtils.clamp(out.y, 0.14, 1.35);
    if (theme === 'passthrough') {
      if (this.xrWallBounds) {
        this.clampHorizontalInPlace(out, 0.65, theme);
      } else if (this.hasRoomScaleBounds && this.roomScalePolygon.length >= 3) {
        this.clampInsideRoomPolygon(out, 0.55);
      } else {
        out.x = THREE.MathUtils.clamp(
          out.x,
          this.roomScaleCenter.x - 1.55,
          this.roomScaleCenter.x + 1.55
        );
        out.z = THREE.MathUtils.clamp(
          out.z,
          this.roomScaleCenter.z - 1.55,
          this.roomScaleCenter.z + 1.55
        );
      }
      return out;
    }
    // Keep spawned characters strictly inside virtual room walls with limb/T-pose clearance
    this.clampHorizontalInPlace(out, 0.78, theme);
    return out;
  }

  public findSafeSpawnInFrontOfUser(
    camPos: THREE.Vector3,
    forwardDir: THREE.Vector3,
    theme: RoomTheme = 'loft'
  ): THREE.Vector3 {
    const dir = forwardDir.clone();
    dir.y = 0;
    if (dir.lengthSq() < 0.001) dir.set(0, 0, -1);
    dir.normalize();

    const safeCam = camPos.clone();
    if (theme !== 'passthrough') {
      // Clamp user origin inside virtual room so Guardian offsets never project spawns behind virtual walls
      this.clampHorizontalInPlace(safeCam, 0.45, theme);
    } else if (this.xrWallBounds) {
      // Only enforce scanned wall AABB if it encloses the user (never pull across room into a partial wall box)
      const wb = this.xrWallBounds;
      if (
        safeCam.x >= wb.minX - 0.1 &&
        safeCam.x <= wb.maxX + 0.1 &&
        safeCam.z >= wb.minZ - 0.1 &&
        safeCam.z <= wb.maxZ + 0.1
      ) {
        this.clampHorizontalInPlace(safeCam, 0.35, theme);
      }
    }

    let spawnDist = 0.85;
    const from = new CANNON.Vec3(
      safeCam.x,
      Math.max(0.75, safeCam.y - 0.35),
      safeCam.z
    );
    const to = new CANNON.Vec3(
      safeCam.x + dir.x * 1.15,
      from.y,
      safeCam.z + dir.z * 1.15
    );
    const wallHit = new CANNON.RaycastResult();
    this.world.raycastClosest(
      from,
      to,
      { collisionFilterMask: COLLISION_GROUP_ENV, skipBackfaces: true },
      wallHit
    );
    if (wallHit.hasHit) {
      // Pull back safely in front of wall; if user is nose-to-wall, step behind camera toward open room space
      spawnDist =
        wallHit.distance >= 0.56
          ? Math.min(spawnDist, wallHit.distance - 0.52)
          : -0.45;
    }

    const desired = new THREE.Vector3(
      safeCam.x + dir.x * spawnDist,
      0.24,
      safeCam.z + dir.z * spawnDist
    );

    let clamped: THREE.Vector3;
    if (theme === 'passthrough' && !this.xrWallBounds) {
      // Keep Passthrough spawns right near the user in their real room unless 4 enclosing walls are mapped
      clamped = desired.clone();
      if (this.hasRoomScaleBounds && this.roomScalePolygon.length >= 3) {
        const testCam = { x: safeCam.x, z: safeCam.z };
        const camOutsideGuardian = this.clampInsideRoomPolygon(testCam, 0.05);
        if (!camOutsideGuardian || Math.hypot(testCam.x - safeCam.x, testCam.z - safeCam.z) < 0.4) {
          this.clampInsideRoomPolygon(clamped, 0.45);
        }
      }
      clamped.x = THREE.MathUtils.clamp(clamped.x, safeCam.x - 1.35, safeCam.x + 1.35);
      clamped.z = THREE.MathUtils.clamp(clamped.z, safeCam.z - 1.35, safeCam.z + 1.35);
      clamped.y = THREE.MathUtils.clamp(clamped.y, 0.14, 1.15);
    } else {
      clamped = this.clampToRoomScale(desired, theme);
    }

    // Push horizontally clear of any enclosing walls or tall obstacles before floor raycast
    const testWallPt = new THREE.Vector3(clamped.x, 0.95, clamped.z);
    if (this.computeEnvBoxPush(testWallPt, 0.55, _obbPushW, true)) {
      clamped.x += _obbPushW.x;
      clamped.z += _obbPushW.z;
    }
    const testObjPt = new THREE.Vector3(clamped.x, 0.58, clamped.z);
    if (this.computeEnvBoxPush(testObjPt, 0.36, _obbPushW, false)) {
      clamped.x += _obbPushW.x;
      clamped.z += _obbPushW.z;
    }
    const finalClamped =
      theme === 'passthrough' && !this.xrWallBounds
        ? clamped
        : this.clampToRoomScale(clamped, theme);
    finalClamped.y = THREE.MathUtils.clamp(finalClamped.y, 0.14, 1.15);

    const downFrom = new CANNON.Vec3(
      finalClamped.x,
      Math.max(1.35, Math.min(1.8, safeCam.y)),
      finalClamped.z
    );
    const downTo = new CANNON.Vec3(finalClamped.x, -0.5, finalClamped.z);
    const floorHit = new CANNON.RaycastResult();
    this.world.raycastClosest(
      downFrom,
      downTo,
      { collisionFilterMask: COLLISION_GROUP_ENV, skipBackfaces: true },
      floorHit
    );
    if (floorHit.hasHit && floorHit.hitPointWorld.y <= 1.2) {
      finalClamped.y = THREE.MathUtils.clamp(floorHit.hitPointWorld.y + 0.16, 0.08, 0.65);
    } else {
      finalClamped.y = 0.22;
    }

    return finalClamped;
  }

  public syncXrRoomColliders(
    frame: XRFrame,
    refSpace: XRReferenceSpace | null,
    boundedRefSpace: XRBoundedReferenceSpace | null,
    scene: THREE.Scene
  ): void {
    const activeRef = refSpace ?? boundedRefSpace;
    if (!activeRef) return;

    const boundsSource = (refSpace as XRBoundedReferenceSpace | null)
      ?.boundsGeometry?.length
      ? (refSpace as XRBoundedReferenceSpace)
      : boundedRefSpace;

    if (
      this.roomScalePolygon.length === 0 &&
      boundsSource?.boundsGeometry &&
      boundsSource.boundsGeometry.length >= 3
    ) {
      const pts = boundsSource.boundsGeometry;
      this.roomScalePolygon = pts.map((p) => ({ x: p.x, z: p.z }));

      let cx = 0;
      let cz = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const p of pts) {
        cx += p.x;
        cz += p.z;
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
      }
      this.roomScaleCenter.set(cx / pts.length, 0, cz / pts.length);
      // Only enforce Guardian polygon as room wall when user actually configured Roomscale (not tiny Stationary Guardian!)
      this.hasRoomScaleBounds = maxX - minX >= 1.65 && maxZ - minZ >= 1.65;
    }

    this.xrSyncTick = (this.xrSyncTick + 1) % 6;
    if (this.xrSyncTick !== 1) return;

    const anyFrame = frame as unknown as {
      detectedPlanes?: Set<{
        polygon: DOMPointReadOnly[];
        planeSpace: XRSpace;
        lastChangedTime: number;
        semanticLabel?: string;
      }>;
      detectedMeshes?: Set<{
        vertices: Float32Array;
        indices: Uint32Array;
        meshSpace: XRSpace;
        lastChangedTime: number;
        semanticLabel?: string;
      }>;
    };

    let changed = false;

    if (anyFrame.detectedPlanes) {
      const seen = new Set<object>();
      anyFrame.detectedPlanes.forEach((plane) => {
        seen.add(plane);
        const existing = this.xrPlaneBodies.get(plane);
        if (existing && existing.lastChanged === plane.lastChangedTime) {
          return;
        }
        const pose = frame.getPose(plane.planeSpace, activeRef);
        if (!pose || plane.polygon.length < 3) return;

        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const pt of plane.polygon) {
          if (pt.x < minX) minX = pt.x;
          if (pt.x > maxX) maxX = pt.x;
          if (pt.z < minZ) minZ = pt.z;
          if (pt.z > maxZ) maxZ = pt.z;
        }
        const width = Math.max(0.14, maxX - minX);
        const depth = Math.max(0.14, maxZ - minZ);
        const cx = (minX + maxX) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const thickness = 0.14;

        if (existing) {
          if (existing.body) this.world.removeBody(existing.body);
          if (existing.shadowMesh) {
            scene.remove(existing.shadowMesh);
            existing.shadowMesh.geometry.dispose();
          }
        }

        const worldQuat = new THREE.Quaternion(
          pose.transform.orientation.x,
          pose.transform.orientation.y,
          pose.transform.orientation.z,
          pose.transform.orientation.w
        );
        _tmpUp.set(0, 1, 0).applyQuaternion(worldQuat);
        const isHorizontal = Math.abs(_tmpUp.y) > 0.72;

        // Offset top surface slightly outward (+2cm) so soft garments/limbs rest ON surfaces rather than clipping into them
        const localCenter = new THREE.Vector3(cx, -thickness * 0.5 + 0.02, cz);
        const worldPos = new THREE.Vector3(
          pose.transform.position.x,
          pose.transform.position.y,
          pose.transform.position.z
        ).add(localCenter.clone().applyQuaternion(worldQuat));

        const label = (plane.semanticLabel ?? '').toLowerCase();
        const isCeiling =
          label === 'ceiling' ||
          (worldPos.y > 1.35 && isHorizontal);
        if (isCeiling) {
          if (existing) {
            this.xrPlaneBodies.delete(plane);
            changed = true;
          }
          return;
        }

        const isFloorPlane =
          label === 'floor' || (isHorizontal && Math.abs(pose.transform.position.y) < 0.08);
        const isWallPlane = !isHorizontal && (label === 'wall_face' || label === 'wall');
        const isFurniturePlane =
          isHorizontal &&
          !isFloorPlane &&
          worldPos.y >= 0.1 &&
          worldPos.y <= 1.35 &&
          width <= 2.8 &&
          depth <= 2.8;

        let body: CANNON.Body | null = null;
        let obb: EnvBoxCollider | null = null;
        if (isFurniturePlane || isWallPlane) {
          const hx = width * 0.5;
          const hy = thickness * 0.5;
          const hz = depth * 0.5;
          body = new CANNON.Body({
            mass: 0,
            material: this.envMat,
            collisionFilterGroup: COLLISION_GROUP_ENV,
            collisionFilterMask: COLLISION_GROUP_RAGDOLL,
          });
          body.addShape(new CANNON.Box(new CANNON.Vec3(hx, hy, hz)));
          body.position.set(worldPos.x, worldPos.y, worldPos.z);
          body.quaternion.set(worldQuat.x, worldQuat.y, worldQuat.z, worldQuat.w);
          this.world.addBody(body);
          obb = {
            center: worldPos.clone(),
            halfExtents: new THREE.Vector3(hx, hy, hz),
            quat: worldQuat.clone(),
            invQuat: worldQuat.clone().invert(),
            isWall: isWallPlane,
          };
        }

        let shadowMesh: THREE.Mesh | null = null;
        if (isHorizontal) {
          shadowMesh = new THREE.Mesh(
            new THREE.PlaneGeometry(width, depth),
            this.xrShadowMat
          );
          const surfacePos = new THREE.Vector3(cx, 0.003, cz)
            .applyQuaternion(worldQuat)
            .add(
              new THREE.Vector3(
                pose.transform.position.x,
                pose.transform.position.y,
                pose.transform.position.z
              )
            );
          shadowMesh.position.copy(surfacePos);
          shadowMesh.quaternion.copy(worldQuat).multiply(_tmpPlaneQuat);
          shadowMesh.receiveShadow = true;
          scene.add(shadowMesh);
        }

        this.xrPlaneBodies.set(plane, {
          body,
          obb,
          lastChanged: plane.lastChangedTime,
          shadowMesh,
        });
        changed = true;
      });

      Array.from(this.xrPlaneBodies.entries()).forEach(([plane, entry]) => {
        if (!seen.has(plane)) {
          if (entry.body) this.world.removeBody(entry.body);
          if (entry.shadowMesh) {
            scene.remove(entry.shadowMesh);
            entry.shadowMesh.geometry.dispose();
          }
          this.xrPlaneBodies.delete(plane);
          changed = true;
        }
      });
    }

    if (anyFrame.detectedMeshes) {
      const seenMeshes = new Set<object>();
      anyFrame.detectedMeshes.forEach((mesh) => {
        seenMeshes.add(mesh);
        const existing = this.xrMeshBodies.get(mesh);
        if (existing && existing.lastChanged === mesh.lastChangedTime) {
          return;
        }
        const pose = frame.getPose(mesh.meshSpace, activeRef);
        if (!pose || mesh.vertices.length < 9) return;

        if (existing) {
          this.world.removeBody(existing.body);
          this.xrMeshBodies.delete(mesh);
          changed = true;
        }

        const label = (mesh.semanticLabel ?? '').toLowerCase().trim();
        // Skip Quest global room shell ("global mesh" / "global_mesh" / "other"), walls, floor, ceiling, doors, windows!
        if (/global[\s_-]?mesh|room|wall|floor|ceiling|door|window|other/.test(label)) {
          return;
        }

        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        const v = mesh.vertices;
        for (let i = 0; i < v.length; i += 3) {
          if (v[i] < minX) minX = v[i];
          if (v[i] > maxX) maxX = v[i];
          if (v[i + 1] < minY) minY = v[i + 1];
          if (v[i + 1] > maxY) maxY = v[i + 1];
          if (v[i + 2] < minZ) minZ = v[i + 2];
          if (v[i + 2] > maxZ) maxZ = v[i + 2];
        }

        const hx = Math.max(0.05, (maxX - minX) * 0.5);
        const hy = Math.max(0.04, (maxY - minY) * 0.5);
        const hz = Math.max(0.05, (maxZ - minZ) * 0.5);

        const localCenter = new THREE.Vector3(
          (minX + maxX) * 0.5,
          (minY + maxY) * 0.5,
          (minZ + maxZ) * 0.5
        );
        const worldQuat = new THREE.Quaternion(
          pose.transform.orientation.x,
          pose.transform.orientation.y,
          pose.transform.orientation.z,
          pose.transform.orientation.w
        );
        const worldPos = new THREE.Vector3(
          pose.transform.position.x,
          pose.transform.position.y,
          pose.transform.position.z
        ).add(localCenter.applyQuaternion(worldQuat));

        // Compute world-space top height of oriented mesh OBB so tall room/wall shells never spawn above/around user
        _tmpVec.set(1, 0, 0).applyQuaternion(worldQuat);
        _tmpVecB.set(0, 1, 0).applyQuaternion(worldQuat);
        _tmpUp.set(0, 0, 1).applyQuaternion(worldQuat);
        const worldHalfH =
          Math.abs(_tmpVec.y) * hx +
          Math.abs(_tmpVecB.y) * hy +
          Math.abs(_tmpUp.y) * hz;
        const worldTopY = worldPos.y + worldHalfH;

        // Allow realistic low/mid furniture (beds, couches, tables, chairs) while strictly rejecting ceiling-high room shells
        const maxSide = label === '' ? 0.95 : 1.35;
        const maxVol = label === '' ? 0.9 : 1.85;
        if (
          worldTopY > 1.35 ||
          hx > maxSide ||
          hz > maxSide ||
          hy > 0.72 ||
          hx * hy * hz > maxVol
        ) {
          return;
        }

        const padHx = hx * 0.94;
        const padHy = hy + 0.014;
        const padHz = hz * 0.94;

        const body = new CANNON.Body({
          mass: 0,
          material: this.envMat,
          collisionFilterGroup: COLLISION_GROUP_ENV,
          collisionFilterMask: COLLISION_GROUP_RAGDOLL,
        });
        body.addShape(new CANNON.Box(new CANNON.Vec3(padHx, padHy, padHz)));
        body.position.set(worldPos.x, worldPos.y, worldPos.z);
        body.quaternion.set(worldQuat.x, worldQuat.y, worldQuat.z, worldQuat.w);
        this.world.addBody(body);

        const obb: EnvBoxCollider = {
          center: worldPos.clone(),
          halfExtents: new THREE.Vector3(padHx, padHy, padHz),
          quat: worldQuat.clone(),
          invQuat: worldQuat.clone().invert(),
          isWall: false,
        };

        this.xrMeshBodies.set(mesh, {
          body,
          obb,
          lastChanged: mesh.lastChangedTime,
        });
        changed = true;
      });

      Array.from(this.xrMeshBodies.entries()).forEach(([mesh, entry]) => {
        if (!seenMeshes.has(mesh)) {
          this.world.removeBody(entry.body);
          this.xrMeshBodies.delete(mesh);
          changed = true;
        }
      });
    }

    if (changed) {
      let wMinX = Infinity;
      let wMaxX = -Infinity;
      let wMinZ = Infinity;
      let wMaxZ = -Infinity;
      let wallCount = 0;
      this.xrPlaneBodies.forEach((entry) => {
        if (entry.obb?.isWall) {
          wallCount++;
          const c = entry.obb.center;
          if (c.x < wMinX) wMinX = c.x;
          if (c.x > wMaxX) wMaxX = c.x;
          if (c.z < wMinZ) wMinZ = c.z;
          if (c.z > wMaxZ) wMaxZ = c.z;
        }
      });
      // Only enforce wall-center AABB when all 4+ enclosing room walls are detected around the center
      this.xrWallBounds =
        wallCount >= 4 && wMaxX - wMinX >= 1.8 && wMaxZ - wMinZ >= 1.8
          ? { minX: wMinX, maxX: wMaxX, minZ: wMinZ, maxZ: wMaxZ }
          : null;
      this.rebuildCombinedEnvColliders();
    }
  }

  public rebuildEnvironmentColliders(theme: RoomTheme): void {
    this.currentTheme = theme;
    this.envBodies.forEach((b) => this.world.removeBody(b));
    this.envBodies.length = 0;
    this.virtualEnvBoxes.length = 0;

    const floor = new CANNON.Body({
      mass: 0,
      material: this.envMat,
      collisionFilterGroup: COLLISION_GROUP_ENV,
      collisionFilterMask: COLLISION_GROUP_RAGDOLL,
    });
    floor.addShape(new CANNON.Plane());
    floor.quaternion.setFromEuler(-Math.PI / 2, 0, 0);
    this.world.addBody(floor);
    this.envBodies.push(floor);

    if (theme === 'passthrough') {
      this.rebuildCombinedEnvColliders();
      return;
    }

    const addBox = (
      x: number,
      y: number,
      z: number,
      hx: number,
      hy: number,
      hz: number,
      isWall = false
    ) => {
      const b = new CANNON.Body({
        mass: 0,
        material: this.envMat,
        collisionFilterGroup: COLLISION_GROUP_ENV,
        collisionFilterMask: COLLISION_GROUP_RAGDOLL,
      });
      b.addShape(new CANNON.Box(new CANNON.Vec3(hx, hy, hz)));
      b.position.set(x, y, z);
      this.world.addBody(b);
      this.envBodies.push(b);
      this.virtualEnvBoxes.push({
        center: new THREE.Vector3(x, y, z),
        halfExtents: new THREE.Vector3(hx, hy, hz),
        quat: new THREE.Quaternion(),
        invQuat: new THREE.Quaternion(),
        isWall,
      });
    };

    if (theme === 'loft') {
      addBox(-0.1, 0.22, -1.44, 1.15, 0.22, 0.45);
      addBox(-0.1, 0.65, -1.86, 1.18, 0.3, 0.12);
      addBox(-1.75, 0.22, 0.55, 0.46, 0.22, 0.9);
      addBox(0.05, 0.22, -0.25, 0.59, 0.22, 0.34);
      addBox(1.55, 0.215, 0.48, 0.38, 0.215, 0.38);
      // Full room boundary walls
      addBox(0, 1.8, -2.55, 3.6, 1.8, 0.12, true);
      addBox(0, 1.8, 2.9, 3.6, 1.8, 0.12, true);
      addBox(-3.35, 1.8, 0.2, 0.12, 1.8, 2.9, true);
      addBox(3.35, 1.8, 0.2, 0.12, 1.8, 2.9, true);
    } else if (theme === 'tatami') {
      addBox(0, 0.19, -0.35, 0.65, 0.19, 0.55);
      addBox(-1.75, 0.11, 0.65, 0.48, 0.11, 0.92);
      addBox(0, 1.4, -2.4, 3.1, 1.4, 0.12, true);
      addBox(0, 1.4, 2.8, 3.1, 1.4, 0.12, true);
      addBox(-2.95, 1.4, 0.2, 0.12, 1.4, 2.75, true);
      addBox(2.95, 1.4, 0.2, 0.12, 1.4, 2.75, true);
    } else if (theme === 'terrace') {
      addBox(-0.05, 0.22, -1.35, 1.1, 0.22, 0.44);
      addBox(-1.68, 0.21, 0.5, 0.45, 0.21, 0.9);
      addBox(0, 0.225, -0.25, 0.52, 0.225, 0.52);
      addBox(0, 0.62, -2.52, 3.4, 0.62, 0.08, true);
      addBox(0, 0.62, 2.9, 3.4, 0.62, 0.08, true);
      addBox(-3.2, 0.62, 0.2, 0.08, 0.62, 2.85, true);
      addBox(3.2, 0.62, 0.2, 0.08, 0.62, 2.85, true);
    }
    this.rebuildCombinedEnvColliders();
  }

  public spawnCharacter(
    modelId: string,
    name: string,
    asset: LoadedAvatarAsset,
    isFromPool: boolean,
    desiredPos: THREE.Vector3,
    theme: RoomTheme,
    scene: THREE.Scene
  ): PhysicsCharacterInstance {
    this.currentTheme = theme;
    const spawnPos = this.clampToRoomScale(desiredPos, theme);
    const instanceId = `inst_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const visualRoot = asset.sceneRoot;
    visualRoot.position.set(0, 0, 0);
    visualRoot.quaternion.identity();
    visualRoot.scale.setScalar(1);
    scene.add(visualRoot);

    if (asset.vrm?.humanoid) {
      asset.vrm.humanoid.autoUpdateHumanBones = false;
    }

    const bones = extractMappedBones(visualRoot, asset.vrm);
    visualRoot.updateMatrixWorld(true);

    const restHipsLocalPos = bones.hips ? bones.hips.position.clone() : null;
    const restNeckLocalQuat = bones.neck ? bones.neck.quaternion.clone() : null;
    const restShoulderLocalQuatL = bones.leftShoulder ? bones.leftShoulder.quaternion.clone() : null;
    const restShoulderLocalQuatR = bones.rightShoulder ? bones.rightShoulder.quaternion.clone() : null;
    const restHandLocalQuatL = bones.leftHand ? bones.leftHand.quaternion.clone() : null;
    const restHandLocalQuatR = bones.rightHand ? bones.rightHand.quaternion.clone() : null;
    const restFootLocalQuatL = bones.leftFoot ? bones.leftFoot.quaternion.clone() : null;
    const restFootLocalQuatR = bones.rightFoot ? bones.rightFoot.quaternion.clone() : null;

    const getLocalAvatarPos = (
      bone: THREE.Object3D | null,
      fallback: THREE.Vector3
    ) => {
      if (!bone) return fallback.clone();
      const v = new THREE.Vector3();
      bone.getWorldPosition(v);
      const valid =
        Number.isFinite(v.x) &&
        Number.isFinite(v.y) &&
        Number.isFinite(v.z) &&
        Math.abs(v.x) < 50 &&
        Math.abs(v.y) < 50 &&
        Math.abs(v.z) < 50;
      return valid ? v : fallback.clone();
    };

    const restWorldQuats: Partial<Record<RagdollPartKey, THREE.Quaternion>> = {};
    const partBoneMap: [RagdollPartKey, THREE.Object3D | null][] = [
      ['pelvis', bones.hips],
      ['torso', bones.spine ?? bones.chest],
      ['head', bones.head],
      ['leftUpperArm', bones.leftUpperArm],
      ['leftLowerArm', bones.leftLowerArm],
      ['rightUpperArm', bones.rightUpperArm],
      ['rightLowerArm', bones.rightLowerArm],
      ['leftThigh', bones.leftUpperLeg],
      ['leftShin', bones.leftLowerLeg],
      ['rightThigh', bones.rightUpperLeg],
      ['rightShin', bones.rightLowerLeg],
    ];
    partBoneMap.forEach(([pk, node]) => {
      if (node) {
        const q = new THREE.Quaternion();
        node.getWorldQuaternion(q);
        restWorldQuats[pk] = q;
      }
    });
    const chestOnlyNode = bones.chest && bones.chest !== bones.spine ? bones.chest : null;
    const restChestWorldQuat = chestOnlyNode ? chestOnlyNode.getWorldQuaternion(new THREE.Quaternion()) : null;

    const restHeadLocalUp = new THREE.Vector3(0, 1, 0);
    if (restWorldQuats.head) {
      restHeadLocalUp.applyQuaternion(restWorldQuats.head.clone().invert()).normalize();
    }

    const rPelvis = getLocalAvatarPos(bones.hips, new THREE.Vector3(0, 0.88, 0));
    const rTorsoJoint = getLocalAvatarPos(
      bones.spine ?? bones.chest,
      new THREE.Vector3(0, 1.06, 0)
    );
    const rChestRef = getLocalAvatarPos(
      bones.chest ?? bones.spine,
      new THREE.Vector3(0, 1.24, 0)
    );
    const rHead = getLocalAvatarPos(bones.head, new THREE.Vector3(0, 1.48, 0));
    const rLUA = getLocalAvatarPos(
      bones.leftUpperArm,
      new THREE.Vector3(0.18, 1.32, 0)
    );
    const rLLA = getLocalAvatarPos(
      bones.leftLowerArm,
      new THREE.Vector3(0.36, 1.18, 0)
    );
    const rLHand = getLocalAvatarPos(
      bones.leftHand,
      rLLA.clone().add(new THREE.Vector3(0.16, -0.1, 0))
    );
    const rRUA = getLocalAvatarPos(
      bones.rightUpperArm,
      new THREE.Vector3(-0.18, 1.32, 0)
    );
    const rRLA = getLocalAvatarPos(
      bones.rightLowerArm,
      new THREE.Vector3(-0.36, 1.18, 0)
    );
    const rRHand = getLocalAvatarPos(
      bones.rightHand,
      rRLA.clone().add(new THREE.Vector3(-0.16, -0.1, 0))
    );
    const rLThigh = getLocalAvatarPos(
      bones.leftUpperLeg,
      new THREE.Vector3(0.1, 0.72, 0)
    );
    const rLShin = getLocalAvatarPos(
      bones.leftLowerLeg,
      new THREE.Vector3(0.1, 0.36, 0)
    );
    const rLFoot = getLocalAvatarPos(
      bones.leftFoot,
      rLShin.clone().add(new THREE.Vector3(0, -0.34, 0))
    );
    const rRThigh = getLocalAvatarPos(
      bones.rightUpperLeg,
      new THREE.Vector3(-0.1, 0.72, 0)
    );
    const rRShin = getLocalAvatarPos(
      bones.rightLowerLeg,
      new THREE.Vector3(-0.1, 0.36, 0)
    );
    const rRFoot = getLocalAvatarPos(
      bones.rightFoot,
      rRShin.clone().add(new THREE.Vector3(0, -0.34, 0))
    );

    const avatarRight = rRUA.clone().sub(rLUA);
    avatarRight.y = 0;
    if (avatarRight.lengthSq() < 0.002) {
      avatarRight.set(-1, 0, 0);
    } else {
      avatarRight.normalize();
    }
    const avatarForward = new THREE.Vector3()
      .crossVectors(new THREE.Vector3(0, 1, 0), avatarRight)
      .normalize();

    const dirOr = (from: THREE.Vector3, to: THREE.Vector3, fb: THREE.Vector3) => {
      const d = to.clone().sub(from);
      return d.lengthSq() > 0.0005 ? d.normalize() : fb.clone();
    };

    const restArmDirL = dirOr(
      rLUA,
      rLLA,
      new THREE.Vector3().copy(avatarRight).negate()
    );
    const restArmDirR = dirOr(rRUA, rRLA, avatarRight);
    const restForearmDirL = dirOr(rLLA, rLHand, restArmDirL);
    const restForearmDirR = dirOr(rRLA, rRHand, restArmDirR);
    const restThighDirL = dirOr(rLThigh, rLShin, new THREE.Vector3(0, -1, 0));
    const restThighDirR = dirOr(rRThigh, rRShin, new THREE.Vector3(0, -1, 0));
    const restShinDirL = dirOr(rLShin, rLFoot, new THREE.Vector3(0, -1, 0));
    const restShinDirR = dirOr(rRShin, rRFoot, new THREE.Vector3(0, -1, 0));

    const minAvatarY = Math.min(rLFoot.y, rRFoot.y, rLShin.y, rRShin.y, rPelvis.y - 0.5);
    const safeOffsetY = Math.max(0.18, spawnPos.y) - minAvatarY;
    const worldOffset = new THREE.Vector3(
      spawnPos.x - rPelvis.x,
      safeOffsetY,
      spawnPos.z - rPelvis.z
    );

    const mid = (a: THREE.Vector3, b: THREE.Vector3) =>
      a.clone().add(b).multiplyScalar(0.5);

    const pPelvis = rPelvis.clone().add(worldOffset);
    const pTorsoJoint = rTorsoJoint.clone().add(worldOffset);
    const pHead = rHead.clone().add(worldOffset);
    const pLUA = rLUA.clone().add(worldOffset);
    const pLLA = rLLA.clone().add(worldOffset);
    const pLHand = rLHand.clone().add(worldOffset);
    const pRUA = rRUA.clone().add(worldOffset);
    const pRLA = rRLA.clone().add(worldOffset);
    const pRHand = rRHand.clone().add(worldOffset);
    const pLThigh = rLThigh.clone().add(worldOffset);
    const pLShin = rLShin.clone().add(worldOffset);
    const pLFoot = rLFoot.clone().add(worldOffset);
    const pRThigh = rRThigh.clone().add(worldOffset);
    const pRShin = rRShin.clone().add(worldOffset);
    const pRFoot = rRFoot.clone().add(worldOffset);

    // Place every physics body at its true anatomical segment midpoint so joints pivot cleanly and hands/feet/head collide accurately
    const headUpWorld = restWorldQuats.head
      ? restHeadLocalUp.clone().applyQuaternion(restWorldQuats.head).normalize()
      : new THREE.Vector3(0, 1, 0);
    const pTorsoMid = pTorsoJoint.clone().lerp(pHead, 0.48);
    const pHeadCenter = pHead.clone().addScaledVector(headUpWorld, 0.088);
    const pArmLMid = mid(pLUA, pLLA);
    const pForearmLMid = mid(pLLA, pLHand);
    const pArmRMid = mid(pRUA, pRLA);
    const pForearmRMid = mid(pRLA, pRHand);
    const pThighLMid = mid(pLThigh, pLShin);
    const pShinLMid = mid(pLShin, pLFoot);
    const pThighRMid = mid(pRThigh, pRShin);
    const pShinRMid = mid(pRShin, pRFoot);

    const baseBoneToBodyOffset: Record<RagdollPartKey, THREE.Vector3> = {
      pelvis: new THREE.Vector3(0, 0, 0),
      torso: pTorsoMid.clone().sub(pTorsoJoint),
      head: pHeadCenter.clone().sub(pHead),
      leftUpperArm: pArmLMid.clone().sub(pLUA),
      leftLowerArm: pForearmLMid.clone().sub(pLLA),
      rightUpperArm: pArmRMid.clone().sub(pRUA),
      rightLowerArm: pForearmRMid.clone().sub(pRLA),
      leftThigh: pThighLMid.clone().sub(pLThigh),
      leftShin: pShinLMid.clone().sub(pLShin),
      rightThigh: pThighRMid.clone().sub(pRThigh),
      rightShin: pShinRMid.clone().sub(pRShin),
    };

    const pelvisOffsetFromFloor = Math.max(0.55, Math.min(1.45, rPelvis.y - minAvatarY));

    const torsoSpan = Math.max(0.16, Math.min(0.46, rTorsoJoint.distanceTo(rHead)));
    const armSpanL = Math.max(0.14, Math.min(0.34, rLUA.distanceTo(rLLA)));
    const forearmSpanL = Math.max(0.14, Math.min(0.32, rLLA.distanceTo(rLHand)));
    const armSpanR = Math.max(0.14, Math.min(0.34, rRUA.distanceTo(rRLA)));
    const forearmSpanR = Math.max(0.14, Math.min(0.32, rRLA.distanceTo(rRHand)));
    const thighSpanL = Math.max(0.2, Math.min(0.44, rLThigh.distanceTo(rLShin)));
    const shinSpanL = Math.max(0.22, Math.min(0.46, rLShin.distanceTo(rLFoot)));
    const thighSpanR = Math.max(0.2, Math.min(0.44, rRThigh.distanceTo(rRShin)));
    const shinSpanR = Math.max(0.22, Math.min(0.46, rRShin.distanceTo(rRFoot)));

    const baseBodyShapes = {} as Record<
      RagdollPartKey,
      { radius: number; offsets: THREE.Vector3[] }
    >;

    const makeCapsuleBody = (
      key: RagdollPartKey,
      mass: number,
      pos: THREE.Vector3,
      radius: number,
      axisDir?: THREE.Vector3,
      halfSpan?: number
    ) => {
      const b = new CANNON.Body({
        mass,
        material: this.ragdollMat,
        linearDamping: 0.42,
        angularDamping: 0.82,
        allowSleep: true,
        sleepSpeedLimit: 0.14,
        sleepTimeLimit: 0.45,
        collisionFilterGroup: PART_GROUP_BIT[key],
        collisionFilterMask: PART_COLLISION_MASK[key],
      });
      const offsets: THREE.Vector3[] = [];
      if (axisDir && halfSpan && halfSpan > 0.02) {
        const d = axisDir;
        const o1 = new THREE.Vector3(-d.x * halfSpan, -d.y * halfSpan, -d.z * halfSpan);
        const o2 = new THREE.Vector3(d.x * halfSpan, d.y * halfSpan, d.z * halfSpan);
        b.addShape(new CANNON.Sphere(radius), new CANNON.Vec3(o1.x, o1.y, o1.z));
        b.addShape(new CANNON.Sphere(radius), new CANNON.Vec3(o2.x, o2.y, o2.z));
        offsets.push(o1, o2);
      } else {
        b.addShape(new CANNON.Sphere(radius));
        offsets.push(new THREE.Vector3(0, 0, 0));
      }
      baseBodyShapes[key] = { radius, offsets };
      b.position.set(pos.x, pos.y, pos.z);
      this.world.addBody(b);
      return b;
    };

    const torsoAxis = dirOr(rTorsoJoint, rHead, new THREE.Vector3(0, 1, 0));
    const bodies: Record<RagdollPartKey, CANNON.Body> = {
      pelvis: makeCapsuleBody('pelvis', 14, pPelvis, 0.082, avatarRight, 0.032),
      torso: makeCapsuleBody('torso', 18, pTorsoMid, 0.092, torsoAxis, torsoSpan * 0.26),
      head: makeCapsuleBody('head', 5, pHeadCenter, 0.092),
      leftUpperArm: makeCapsuleBody('leftUpperArm', 2.5, pArmLMid, 0.036, restArmDirL, armSpanL * 0.34),
      leftLowerArm: makeCapsuleBody('leftLowerArm', 1.8, pForearmLMid, 0.030, restForearmDirL, forearmSpanL * 0.42),
      rightUpperArm: makeCapsuleBody('rightUpperArm', 2.5, pArmRMid, 0.036, restArmDirR, armSpanR * 0.34),
      rightLowerArm: makeCapsuleBody('rightLowerArm', 1.8, pForearmRMid, 0.030, restForearmDirR, forearmSpanR * 0.42),
      leftThigh: makeCapsuleBody('leftThigh', 5.5, pThighLMid, 0.052, restThighDirL, thighSpanL * 0.36),
      leftShin: makeCapsuleBody('leftShin', 3.5, pShinLMid, 0.042, restShinDirL, shinSpanL * 0.42),
      rightThigh: makeCapsuleBody('rightThigh', 5.5, pThighRMid, 0.052, restThighDirR, thighSpanR * 0.36),
      rightShin: makeCapsuleBody('rightShin', 3.5, pShinRMid, 0.042, restShinDirR, shinSpanR * 0.42),
    };

    const constraints: CANNON.PointToPointConstraint[] = [];
    type JointMetaEntry = {
      constraint: CANNON.PointToPointConstraint;
      basePivotA: THREE.Vector3;
      basePivotB: THREE.Vector3;
    };
    const jointMeta: JointMetaEntry[] = [];
    const isFiniteVec = (v: CANNON.Vec3) =>
      Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

    // Pure ball-and-socket 3-DOF pivot attachment; damped Spook params prevent joint spikes when limbs collapse
    const link = (
      partA: RagdollPartKey,
      partB: RagdollPartKey,
      worldJoint: THREE.Vector3
    ): JointMetaEntry | null => {
      const bodyA = bodies[partA];
      const bodyB = bodies[partB];
      if (bodyA.position.distanceTo(bodyB.position) < 0.01) {
        bodyB.position.y += 0.08;
      }
      const pivotA = new CANNON.Vec3(
        worldJoint.x - bodyA.position.x,
        worldJoint.y - bodyA.position.y,
        worldJoint.z - bodyA.position.z
      );
      const pivotB = new CANNON.Vec3(
        worldJoint.x - bodyB.position.x,
        worldJoint.y - bodyB.position.y,
        worldJoint.z - bodyB.position.z
      );
      if (!isFiniteVec(pivotA) || !isFiniteVec(pivotB)) return null;
      const c = new CANNON.PointToPointConstraint(bodyA, pivotA, bodyB, pivotB, 2500);
      for (let eqIdx = 0; eqIdx < c.equations.length; eqIdx++) {
        c.equations[eqIdx].setSpookParams(2e6, 5, 1 / 60);
      }
      this.world.addConstraint(c);
      constraints.push(c);
      const entry: JointMetaEntry = {
        constraint: c,
        basePivotA: new THREE.Vector3(pivotA.x, pivotA.y, pivotA.z),
        basePivotB: new THREE.Vector3(pivotB.x, pivotB.y, pivotB.z),
      };
      jointMeta.push(entry);
      return entry;
    };

    const metaTorso = link('pelvis', 'torso', pTorsoJoint);
    const metaHead = link('torso', 'head', pHead);
    const metaLUA = link('torso', 'leftUpperArm', pLUA);
    const metaLLA = link('leftUpperArm', 'leftLowerArm', pLLA);
    const metaRUA = link('torso', 'rightUpperArm', pRUA);
    const metaRLA = link('rightUpperArm', 'rightLowerArm', pRLA);
    const metaLThigh = link('pelvis', 'leftThigh', pLThigh);
    const metaLShin = link('leftThigh', 'leftShin', pLShin);
    const metaRThigh = link('pelvis', 'rightThigh', pRThigh);
    const metaRShin = link('rightThigh', 'rightShin', pRShin);

    // Build Joint Angular Limits: ALWAYS default to UnityPackage joint constraints when present, otherwise normal anatomical bending limits!
    const pkgJoints = asset.unityConstraints?.joints ?? [];
    const normJointKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const partAliases: Record<RagdollPartKey, string[]> = {
      pelvis: ['hips', 'pelvis', 'root'],
      torso: ['spine', 'chest', 'upperchest', 'torso', 'abdomen'],
      head: ['head', 'neck'],
      leftUpperArm: ['leftupperarm', 'upperarml', 'leftarm', 'lshoulder', 'upperarmleft'],
      leftLowerArm: ['leftlowerarm', 'lowerarml', 'leftforearm', 'forearml', 'elbowleft', 'leftelbow'],
      rightUpperArm: ['rightupperarm', 'upperarmr', 'rightarm', 'rshoulder', 'upperarmright'],
      rightLowerArm: ['rightlowerarm', 'lowerarmr', 'rightforearm', 'forearmr', 'elbowright', 'rightelbow'],
      leftThigh: ['leftupperleg', 'upperlegl', 'leftthigh', 'thighl', 'lthigh', 'uplegl'],
      leftShin: ['leftlowerleg', 'lowerlegl', 'leftshin', 'shinl', 'leftcalf', 'calfl', 'kneel', 'leftknee'],
      rightThigh: ['rightupperleg', 'upperlegr', 'rightthigh', 'thighr', 'rthigh', 'uplegr'],
      rightShin: ['rightlowerleg', 'lowerlegr', 'rightshin', 'shinr', 'rightcalf', 'calfr', 'kneer', 'rightknee'],
    };
    const partBoneObj: Record<RagdollPartKey, THREE.Object3D | null> = {
      pelvis: bones.hips,
      torso: bones.spine ?? bones.chest,
      head: bones.head,
      leftUpperArm: bones.leftUpperArm,
      leftLowerArm: bones.leftLowerArm,
      rightUpperArm: bones.rightUpperArm,
      rightLowerArm: bones.rightLowerArm,
      leftThigh: bones.leftUpperLeg,
      leftShin: bones.leftLowerLeg,
      rightThigh: bones.rightUpperLeg,
      rightShin: bones.rightLowerLeg,
    };
    const matchUnityJoint = (partA: RagdollPartKey, partB: RagdollPartKey): UnityJointConstraintSpec | null => {
      if (pkgJoints.length === 0) return null;
      const bName = partBoneObj[partB]?.name ? normJointKey(partBoneObj[partB]!.name) : '';
      const aName = partBoneObj[partA]?.name ? normJointKey(partBoneObj[partA]!.name) : '';
      const bAliases = partAliases[partB];
      const aAliases = partAliases[partA];
      for (let ji = 0; ji < pkgJoints.length; ji++) {
        const spec = pkgJoints[ji];
        const tKey = normJointKey(spec.targetBone);
        if (!tKey) continue;
        const matchesB =
          (bName.length > 0 &&
            (tKey === bName ||
              (tKey.length >= 3 && bName.includes(tKey)) ||
              (bName.length >= 3 && tKey.includes(bName)))) ||
          bAliases.some((al) => tKey === al || tKey.endsWith(al));
        if (!matchesB) continue;
        if (spec.connectedBone) {
          const cKey = normJointKey(spec.connectedBone);
          if (cKey) {
            const matchesA =
              (aName.length > 0 &&
                (cKey === aName ||
                  (cKey.length >= 3 && aName.includes(cKey)) ||
                  (aName.length >= 3 && cKey.includes(aName)))) ||
              aAliases.some((al) => cKey === al || cKey.endsWith(al));
            if (!matchesA) continue;
          }
        }
        return spec;
      }
      return null;
    };

    const makeLimitBasis = (twistDir: THREE.Vector3, flexHint: THREE.Vector3) => {
      const t = twistDir.clone();
      if (!Number.isFinite(t.x + t.y + t.z) || t.lengthSq() < 1e-6) {
        t.set(0, 1, 0);
      } else {
        t.normalize();
      }
      const f = Number.isFinite(flexHint.x + flexHint.y + flexHint.z)
        ? flexHint.clone().addScaledVector(t, -flexHint.dot(t))
        : new THREE.Vector3(0, 0, 1).addScaledVector(t, -t.z);
      if (f.lengthSq() < 1e-4) {
        f.set(0, 0, 1).addScaledVector(t, -t.z);
        if (f.lengthSq() < 1e-4) f.set(1, 0, 0).addScaledVector(t, -t.x);
        if (f.lengthSq() < 1e-4) f.set(0, 1, 0).addScaledVector(t, -t.y);
      }
      f.normalize();
      const s = new THREE.Vector3().crossVectors(t, f);
      if (s.lengthSq() < 1e-6) {
        s.set(1, 0, 0);
      } else {
        s.normalize();
      }
      return { t, f, s };
    };

    const clampLimRange = (lo: number, hi: number, fbLo: number, fbHi: number): [number, number] => {
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [fbLo, fbHi];
      const a = THREE.MathUtils.clamp(Math.min(lo, hi), -Math.PI, Math.PI);
      const b = THREE.MathUtils.clamp(Math.max(lo, hi), -Math.PI, Math.PI);
      return [a, b];
    };

    const makeJointLimit = (
      meta: JointMetaEntry | null,
      partA: RagdollPartKey,
      partB: RagdollPartKey,
      twistDir: THREE.Vector3,
      flexHint: THREE.Vector3,
      def: {
        twistMin: number;
        twistMax: number;
        flexMin: number;
        flexMax: number;
        sideMin: number;
        sideMax: number;
        isHinge: boolean;
      }
    ): JointAngularLimit | null => {
      if (!meta) return null;
      const { t, f, s } = makeLimitBasis(twistDir, flexHint);
      const uSpec = matchUnityJoint(partA, partB);
      if (uSpec) {
        let twistMin = def.twistMin;
        let twistMax = def.twistMax;
        let flexMin = def.flexMin;
        let flexMax = def.flexMax;
        let sideMin = def.sideMin;
        let sideMax = def.sideMax;
        const isHinge = uSpec.kind === 'hinge' ? true : def.isHinge;
        let freeSwing = false;

        if (uSpec.kind === 'hinge') {
          if (uSpec.angularXFree) {
            flexMin = -Math.PI;
            flexMax = Math.PI;
            freeSwing = true;
          } else if (
            uSpec.hingeMinDeg !== undefined &&
            uSpec.hingeMaxDeg !== undefined &&
            Number.isFinite(uSpec.hingeMinDeg) &&
            Number.isFinite(uSpec.hingeMaxDeg)
          ) {
            let minD = Math.min(uSpec.hingeMinDeg, uSpec.hingeMaxDeg);
            let maxD = Math.max(uSpec.hingeMinDeg, uSpec.hingeMaxDeg);
            if (def.isHinge && minD < -5 && maxD <= 5) {
              const tmp = -maxD;
              maxD = -minD;
              minD = tmp;
            }
            const spanD = maxD - minD;
            if (spanD >= 22) {
              flexMin = THREE.MathUtils.degToRad(minD);
              flexMax = THREE.MathUtils.degToRad(maxD);
            }
          }
          sideMin = Math.min(-0.18, def.sideMin);
          sideMax = Math.max(0.18, def.sideMax);
          twistMin = Math.min(-0.35, def.twistMin);
          twistMax = Math.max(0.35, def.twistMax);
        } else {
          if (uSpec.angularXFree) {
            twistMin = -Math.PI;
            twistMax = Math.PI;
          } else if (
            uSpec.twistMinDeg !== undefined &&
            uSpec.twistMaxDeg !== undefined &&
            Number.isFinite(uSpec.twistMinDeg) &&
            Number.isFinite(uSpec.twistMaxDeg)
          ) {
            const lo = THREE.MathUtils.degToRad(Math.min(uSpec.twistMinDeg, uSpec.twistMaxDeg));
            const hi = THREE.MathUtils.degToRad(Math.max(uSpec.twistMinDeg, uSpec.twistMaxDeg));
            if (hi - lo >= 0.45) {
              twistMin = lo;
              twistMax = hi;
            }
          }
          if (uSpec.angularYFree && uSpec.angularZFree) {
            freeSwing = true;
          } else {
            if (uSpec.angularYFree) {
              flexMin = -Math.PI;
              flexMax = Math.PI;
            } else if (uSpec.swing1Deg !== undefined && Number.isFinite(uSpec.swing1Deg)) {
              const s1 = THREE.MathUtils.degToRad(Math.max(18, uSpec.swing1Deg));
              if (def.isHinge) {
                flexMin = -0.1;
                flexMax = Math.max(0.65, s1 * 1.45);
              } else {
                flexMin = -Math.max(0.42, s1);
                flexMax = Math.max(0.42, s1);
              }
            }
            if (uSpec.angularZFree) {
              sideMin = -Math.PI;
              sideMax = Math.PI;
            } else if (uSpec.swing2Deg !== undefined && Number.isFinite(uSpec.swing2Deg)) {
              const s2 = THREE.MathUtils.degToRad(Math.max(18, uSpec.swing2Deg));
              sideMin = -Math.max(0.35, s2);
              sideMax = Math.max(0.35, s2);
            }
          }
        }
        [twistMin, twistMax] = clampLimRange(twistMin, twistMax, def.twistMin, def.twistMax);
        [flexMin, flexMax] = clampLimRange(flexMin, flexMax, def.flexMin, def.flexMax);
        [sideMin, sideMax] = clampLimRange(sideMin, sideMax, def.sideMin, def.sideMax);
        // Ensure rest pose (0 rad) is always inside valid bounds so spawn/collapse never fires Frame-1 joint explosions
        twistMin = Math.min(twistMin, -0.05);
        twistMax = Math.max(twistMax, 0.05);
        flexMin = Math.min(flexMin, -0.05);
        flexMax = Math.max(flexMax, 0.05);
        sideMin = Math.min(sideMin, -0.05);
        sideMax = Math.max(sideMax, 0.05);
        return {
          partA,
          partB,
          pivotA: meta.basePivotA,
          pivotB: meta.basePivotB,
          twistAxis: t,
          flexTargetAxis: f,
          sideAxis: s,
          twistMin,
          twistMax,
          flexMin,
          flexMax,
          sideMin,
          sideMax,
          isHinge,
          freeSwing,
          fromPackage: true,
        };
      }

      return {
        partA,
        partB,
        pivotA: meta.basePivotA,
        pivotB: meta.basePivotB,
        twistAxis: t,
        flexTargetAxis: f,
        sideAxis: s,
        ...def,
        freeSwing: false,
        fromPackage: false,
      };
    };

    const upVec = new THREE.Vector3(0, 1, 0);
    const negFwd = avatarForward.clone().negate();
    const elbowFlexHint = avatarForward.clone().addScaledVector(upVec, 0.14).normalize();
    const hipLBasis = makeLimitBasis(restThighDirL, avatarForward);
    const hipLOutPos = hipLBasis.s.dot(avatarRight) * -1 > 0; // left outward = -avatarRight
    const hipRBasis = makeLimitBasis(restThighDirR, avatarForward);
    const hipROutPos = hipRBasis.s.dot(avatarRight) * 1 > 0; // right outward = +avatarRight

    const jointLimits = [
      // pelvis -> torso
      makeJointLimit(metaTorso, 'pelvis', 'torso', torsoAxis, avatarForward, {
        twistMin: -0.68,
        twistMax: 0.68,
        flexMin: -0.62, // back arch max ~35 deg
        flexMax: 0.96,  // forward bend max ~55 deg
        sideMin: -0.62,
        sideMax: 0.62,
        isHinge: false,
      }),
      // torso -> head
      makeJointLimit(metaHead, 'torso', 'head', dirOr(rTorsoJoint, rHead, upVec), avatarForward, {
        twistMin: -1.18, // head yaw +/-68 deg
        twistMax: 1.18,
        flexMin: -0.74, // look up max ~42 deg
        flexMax: 0.86,  // chin down max ~49 deg
        sideMin: -0.64,
        sideMax: 0.64,
        isHinge: false,
      }),
      // torso -> leftUpperArm
      makeJointLimit(metaLUA, 'torso', 'leftUpperArm', restArmDirL, avatarForward, {
        twistMin: -1.15,
        twistMax: 1.15,
        flexMin: -0.88,
        flexMax: 2.25,
        sideMin: -2.25,
        sideMax: 2.25,
        isHinge: false,
      }),
      // leftUpperArm -> leftLowerArm
      makeJointLimit(metaLLA, 'leftUpperArm', 'leftLowerArm', restForearmDirL, elbowFlexHint, {
        twistMin: -0.65,
        twistMax: 0.65,
        flexMin: -0.06,
        flexMax: 2.48,
        sideMin: -0.14,
        sideMax: 0.14,
        isHinge: true,
      }),
      // torso -> rightUpperArm
      makeJointLimit(metaRUA, 'torso', 'rightUpperArm', restArmDirR, avatarForward, {
        twistMin: -1.15,
        twistMax: 1.15,
        flexMin: -0.88,
        flexMax: 2.25,
        sideMin: -2.25,
        sideMax: 2.25,
        isHinge: false,
      }),
      // rightUpperArm -> rightLowerArm
      makeJointLimit(metaRLA, 'rightUpperArm', 'rightLowerArm', restForearmDirR, elbowFlexHint, {
        twistMin: -0.65,
        twistMax: 0.65,
        flexMin: -0.06,
        flexMax: 2.48,
        sideMin: -0.14,
        sideMax: 0.14,
        isHinge: true,
      }),
      // pelvis -> leftThigh
      makeJointLimit(metaLThigh, 'pelvis', 'leftThigh', restThighDirL, avatarForward, {
        twistMin: -0.62,
        twistMax: 0.62,
        flexMin: -0.62,
        flexMax: 2.15,
        sideMin: hipLOutPos ? -0.36 : -1.25,
        sideMax: hipLOutPos ? 1.25 : 0.36,
        isHinge: false,
      }),
      // leftThigh -> leftShin
      makeJointLimit(metaLShin, 'leftThigh', 'leftShin', restShinDirL, negFwd, {
        twistMin: -0.22,
        twistMax: 0.22,
        flexMin: -0.05,
        flexMax: 2.42,
        sideMin: -0.12,
        sideMax: 0.12,
        isHinge: true,
      }),
      // pelvis -> rightThigh
      makeJointLimit(metaRThigh, 'pelvis', 'rightThigh', restThighDirR, avatarForward, {
        twistMin: -0.62,
        twistMax: 0.62,
        flexMin: -0.62,
        flexMax: 2.15,
        sideMin: hipROutPos ? -0.36 : -1.25,
        sideMax: hipROutPos ? 1.25 : 0.36,
        isHinge: false,
      }),
      // rightThigh -> rightShin
      makeJointLimit(metaRShin, 'rightThigh', 'rightShin', restShinDirR, negFwd, {
        twistMin: -0.22,
        twistMax: 0.22,
        flexMin: -0.05,
        flexMax: 2.42,
        sideMin: -0.12,
        sideMax: 0.12,
        isHinge: true,
      }),
    ].filter((x): x is JointAngularLimit => x !== null);

    // Smooth anatomical Capsule/Sphere proxies (zero big rectangular boxes!)
    const colliderProxyGroup = new THREE.Group();
    const proxies = {} as Record<RagdollPartKey, THREE.Mesh>;
    const proxyMats = {} as Record<RagdollPartKey, THREE.ShaderMaterial>;

    const partSpecs: Record<
      RagdollPartKey,
      { radius: number; halfLen: number; isSphere?: boolean }
    > = {
      pelvis: { radius: 0.115, halfLen: 0.05 },
      torso: { radius: 0.125, halfLen: torsoSpan * 0.42 },
      head: { radius: 0.115, halfLen: 0.0, isSphere: true },
      leftUpperArm: { radius: 0.052, halfLen: armSpanL * 0.34 },
      leftLowerArm: { radius: 0.045, halfLen: forearmSpanL * 0.36 },
      rightUpperArm: { radius: 0.052, halfLen: armSpanR * 0.34 },
      rightLowerArm: { radius: 0.045, halfLen: forearmSpanR * 0.36 },
      leftThigh: { radius: 0.072, halfLen: thighSpanL * 0.36 },
      leftShin: { radius: 0.058, halfLen: shinSpanL * 0.38 },
      rightThigh: { radius: 0.072, halfLen: thighSpanR * 0.36 },
      rightShin: { radius: 0.058, halfLen: shinSpanR * 0.38 },
    };

    const partCapsuleHalfLen = {} as Record<RagdollPartKey, number>;
    const partCapsuleRadius = {} as Record<RagdollPartKey, number>;

    ALL_PART_KEYS.forEach((key) => {
      const spec = partSpecs[key];
      partCapsuleHalfLen[key] = spec.halfLen;
      partCapsuleRadius[key] = spec.radius;
      const mat = createSoftRimMaterial();
      const geom = spec.isSphere
        ? new THREE.SphereGeometry(spec.radius, 16, 12)
        : new THREE.CapsuleGeometry(spec.radius, spec.halfLen * 2, 6, 14);
      const mesh = new THREE.Mesh(geom, mat);
      mesh.userData.instanceId = instanceId;
      mesh.userData.partKey = key;
      mesh.renderOrder = 8;
      colliderProxyGroup.add(mesh);
      proxies[key] = mesh;
      proxyMats[key] = mat;
    });
    scene.add(colliderProxyGroup);

    if (!this.contactShadowTex) {
      this.contactShadowTex = createContactShadowTexture();
    }
    const contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: 0.48,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.76, 0.76),
      contactShadowMat
    );
    contactShadow.rotation.x = -Math.PI / 2;
    contactShadow.position.set(pPelvis.x, 0.005, pPelvis.z);
    contactShadow.renderOrder = 1;
    scene.add(contactShadow);

    // Floor Move Circle underneath character for effortless whole-body 3D translation
    const moveRingGroup = new THREE.Group();
    moveRingGroup.position.set(pPelvis.x, 0.014, pPelvis.z);

    const moveRingOuterMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.44,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const moveRingOuter = new THREE.Mesh(
      new THREE.RingGeometry(0.28, 0.34, 48),
      moveRingOuterMat
    );
    moveRingOuter.rotation.x = -Math.PI / 2;
    moveRingOuter.renderOrder = 5;
    moveRingGroup.add(moveRingOuter);

    // Directional notch indicating front facing direction
    const arrowShape = new THREE.Shape();
    arrowShape.moveTo(0, 0.41);
    arrowShape.lineTo(-0.045, 0.345);
    arrowShape.lineTo(0.045, 0.345);
    arrowShape.closePath();
    const moveRingArrow = new THREE.Mesh(
      new THREE.ShapeGeometry(arrowShape),
      moveRingOuterMat
    );
    moveRingArrow.rotation.x = Math.PI / 2;
    moveRingArrow.position.y = 0.001;
    moveRingArrow.renderOrder = 5;
    moveRingGroup.add(moveRingArrow);

    const moveRingDiscMat = new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.06,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const moveRingDisc = new THREE.Mesh(
      new THREE.CircleGeometry(0.34, 48),
      moveRingDiscMat
    );
    moveRingDisc.rotation.x = -Math.PI / 2;
    moveRingDisc.renderOrder = 4;
    moveRingDisc.userData.instanceId = instanceId;
    moveRingDisc.userData.partKey = 'moveRing';
    moveRingDisc.userData.isMoveRing = true;
    moveRingGroup.add(moveRingDisc);
    scene.add(moveRingGroup);

    const meshRoleMap = buildMeshRoleMap(visualRoot, asset.toggles);
    const clothBones = extractSecondaryClothBones(
      visualRoot,
      bones,
      asset.vrm,
      asset.physBoneNames,
      asset.unityConstraints?.physBones,
      meshRoleMap,
      avatarForward
    );
    const activeSpringBoneSet = new Set<THREE.Object3D>(
      clothBones.map((cb) => cb.bone)
    );

    // Resolve UnityPackage Transform Constraints (Rotation / Position / Parent / Aim / LookAt / Scale)
    const transformConstraints: ResolvedTransformConstraint[] = [];
    const pkgTransforms = asset.unityConstraints?.transforms ?? [];
    if (pkgTransforms.length > 0) {
      const objByLower = new Map<string, THREE.Object3D>();
      const objByNorm = new Map<string, THREE.Object3D>();
      visualRoot.traverse((o) => {
        if (!o.name) return;
        const low = o.name.toLowerCase();
        if (!objByLower.has(low)) objByLower.set(low, o);
        const nk = normJointKey(o.name);
        if (nk && !objByNorm.has(nk)) objByNorm.set(nk, o);
      });
      const findObj = (n: string): THREE.Object3D | null =>
        objByLower.get(n.toLowerCase()) ?? objByNorm.get(normJointKey(n)) ?? null;

      visualRoot.updateMatrixWorld(true);
      const tPosW = new THREE.Vector3();
      const tQuatW = new THREE.Quaternion();
      const sPosW = new THREE.Vector3();
      const sQuatW = new THREE.Quaternion();

      for (let ti = 0; ti < pkgTransforms.length; ti++) {
        const spec = pkgTransforms[ti];
        const target = findObj(spec.targetBone);
        if (!target || target === bones.hips) continue;
        target.getWorldPosition(tPosW);
        target.getWorldQuaternion(tQuatW);

        const resSources: ResolvedTransformConstraint['sources'] = [];
        for (let si = 0; si < spec.sources.length; si++) {
          const srcObj = findObj(spec.sources[si].sourceBone);
          if (!srcObj || srcObj === target) continue;
          srcObj.getWorldPosition(sPosW);
          srcObj.getWorldQuaternion(sQuatW);
          const restQOffset = sQuatW.clone().invert().multiply(tQuatW).normalize();
          const restPosOffsetLocal = tPosW.clone().sub(sPosW).applyQuaternion(sQuatW.clone().invert());
          resSources.push({
            obj: srcObj,
            weight: spec.sources[si].weight,
            restQOffset,
            restPosOffsetLocal,
          });
        }
        if (resSources.length === 0) continue;
        resSources[0].obj.getWorldPosition(sPosW);

        const rawAim = spec.aimVector
          ? new THREE.Vector3(spec.aimVector[0], spec.aimVector[1], spec.aimVector[2])
          : new THREE.Vector3(0, 0, 1);
        const safeAim =
          Number.isFinite(rawAim.x + rawAim.y + rawAim.z) && rawAim.lengthSq() > 1e-6
            ? rawAim.normalize()
            : new THREE.Vector3(0, 0, 1);
        const rawUp = spec.upVector
          ? new THREE.Vector3(spec.upVector[0], spec.upVector[1], spec.upVector[2])
          : new THREE.Vector3(0, 1, 0);
        const safeUp =
          Number.isFinite(rawUp.x + rawUp.y + rawUp.z) && rawUp.lengthSq() > 1e-6
            ? rawUp.normalize()
            : new THREE.Vector3(0, 1, 0);

        transformConstraints.push({
          target,
          kind: spec.kind,
          weight: Number.isFinite(spec.weight) ? THREE.MathUtils.clamp(spec.weight, 0, 1) : 1,
          sources: resSources,
          affectRotation: spec.affectRotation ?? [true, true, true],
          affectTranslation: spec.affectTranslation ?? [true, true, true],
          aimVector: safeAim,
          upVector: safeUp,
          restTargetLocalPos: target.position.clone(),
          restTargetLocalQuat: target.quaternion.clone(),
          restTargetLocalScale: target.scale.clone(),
          restPosOffsetW: tPosW.clone().sub(sPosW),
        });
      }
    }

    // Locate explicit left/right breast secondary bone centers for exact chest weight calibration
    const breastBonePts: { left: THREE.Vector3 | null; right: THREE.Vector3 | null } = {
      left: null,
      right: null,
    };
    clothBones.forEach((cb) => {
      if (cb.kind !== 'boob') return;
      const wp = cb.bone.getWorldPosition(new THREE.Vector3());
      const dx = wp.x - rPelvis.x;
      const dz = wp.z - rPelvis.z;
      const side = dx * avatarRight.x + dz * avatarRight.z;
      if (side < 0 && !breastBonePts.left) breastBonePts.left = wp;
      else if (side >= 0 && !breastBonePts.right) breastBonePts.right = wp;
    });

    const softPhysUniforms = bakeAvatarSoftPhysics(
      visualRoot,
      meshRoleMap,
      bones,
      activeSpringBoneSet,
      asset.vrm,
      avatarForward,
      avatarRight,
      rHead,
      rChestRef,
      rPelvis,
      breastBonePts
    );
    const boobSizeScale =
      typeof visualRoot.userData.__boobScale === 'number' &&
      Number.isFinite(visualRoot.userData.__boobScale)
        ? (visualRoot.userData.__boobScale as number)
        : 1.0;

    // Scale secondary bone breast springs accurately to measured bust size of this model
    clothBones.forEach((cb) => {
      if (cb.kind === 'boob') {
        cb.stiffness = THREE.MathUtils.clamp(cb.stiffness / Math.sqrt(boobSizeScale), 52, 165);
        cb.damping = THREE.MathUtils.clamp(cb.damping / Math.pow(boobSizeScale, 0.25), 2.4, 5.2);
        cb.gravityScale = THREE.MathUtils.clamp(cb.gravityScale * boobSizeScale, 0.22, 0.95);
        cb.maxAngle = THREE.MathUtils.clamp(cb.maxAngle * (0.75 + 0.25 * boobSizeScale), 0.25, 0.65);
      }
    });

    const posePushOffsets = {} as Record<
      RagdollPartKey,
      { disp: THREE.Vector3; vel: THREE.Vector3 }
    >;
    ALL_PART_KEYS.forEach((k) => {
      posePushOffsets[k] = {
        disp: new THREE.Vector3(),
        vel: new THREE.Vector3(),
      };
    });

    const softBodyState = createSoftBodySpringState();
    const life = extractLifelikeExpressions(
      asset.blendshapesById,
      asset.toggles,
      asset.vrm,
      bones
    );

    const inst: PhysicsCharacterInstance = {
      instanceId,
      modelId,
      name,
      isFromPool,
      mode: 'sleep',
      scale: 1.0,
      vrm: asset.vrm,
      visualRoot,
      colliderProxyGroup,
      bodies,
      partCapsuleHalfLen,
      partCapsuleRadius,
      proxies,
      proxyMats,
      constraints,
      constraintsAttached: true,
      pinnedParts: new Set<RagdollPartKey>(),
      pinnedAnchors: {},
      baseBoneToBodyOffset,
      baseBodyShapes,
      jointMeta,
      jointLimits,
      transformConstraints,
      posedDirs: {},
      posedQuats: {},
      poseRootQuat: new THREE.Quaternion(),
      restHeadLocalUp,
      clothBones,
      bones,
      restHipsLocalPos,
      restHipsWorldPos: rPelvis.clone(),
      restWorldQuats,
      restChestWorldQuat,
      restNeckLocalQuat,
      restShoulderLocalQuatL,
      restShoulderLocalQuatR,
      restHandLocalQuatL,
      restHandLocalQuatR,
      restFootLocalQuatL,
      restFootLocalQuatR,
      avatarForward,
      avatarRight,
      restArmDirL,
      restArmDirR,
      restForearmDirL,
      restForearmDirR,
      restThighDirL,
      restThighDirR,
      restShinDirL,
      restShinDirR,
      pelvisOffsetFromFloor,
      toggles: asset.toggles,
      meshesById: asset.meshesById,
      blendshapesById: asset.blendshapesById,
      cleanupUrls: asset.cleanupUrls,
      grabbedBy: null,
      lookAtPlayer: false,
      thrustEnabled: false,
      thrustSpeed: 1.0,
      thrustPhase: 0,
      poseDropping: false,
      poseDropVelY: 0,
      posePushOffsets,
      pushWakeUntil: 0,
      boobSizeScale,
      moveRingGroup,
      moveRingOuter,
      moveRingDisc,
      moveRingOuterMat,
      moveRingDiscMat,
      contactShadow,
      contactShadowMat,
      life,
      nextBlinkAt: -1,
      blinkVal: 0,
      blinkClosing: false,
      doubleBlinkQueued: false,
      grabReaction: 0,
      saccadeTargetYaw: 0,
      saccadeTargetPitch: 0,
      nextSaccadeAt: 2.0,
      softBodyState,
      softPhysUniforms,
    };

    if (bones.hips) {
      visualRoot.position.set(
        pPelvis.x - rPelvis.x,
        pPelvis.y - rPelvis.y,
        pPelvis.z - rPelvis.z
      );
    } else {
      visualRoot.position.set(
        pPelvis.x,
        Math.max(0.05, pPelvis.y - pelvisOffsetFromFloor),
        pPelvis.z
      );
    }
    visualRoot.updateMatrixWorld(true);

    // Post-spawn visible-mesh verification: ensure rendered meshes (not just MoveRing/pelvis) stay inside room bounds
    const visBox = new THREE.Box3();
    const tmpVisBox = new THREE.Box3();
    visualRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh || obj instanceof THREE.SkinnedMesh)) return;
      if (/^(collider|bounds|raycast|gizmo|armature|__proxy|shadowplane)/i.test(obj.name || '')) return;
      let vis = true;
      let cur: THREE.Object3D | null = obj;
      while (cur) {
        if (!cur.visible) {
          vis = false;
          break;
        }
        if (cur === visualRoot) break;
        cur = cur.parent;
      }
      if (!vis) return;
      if (obj instanceof THREE.SkinnedMesh) {
        obj.skeleton?.update();
        obj.computeBoundingBox();
        if (obj.boundingBox) {
          tmpVisBox.copy(obj.boundingBox).applyMatrix4(obj.matrixWorld);
          visBox.union(tmpVisBox);
          return;
        }
      }
      if (!obj.geometry?.boundingBox) obj.geometry?.computeBoundingBox();
      if (obj.geometry?.boundingBox) {
        tmpVisBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
        visBox.union(tmpVisBox);
      }
    });

    if (!visBox.isEmpty() && Number.isFinite(visBox.min.x + visBox.max.x + visBox.min.y + visBox.min.z + visBox.max.z)) {
      const visCenter = visBox.getCenter(new THREE.Vector3());
      let fixX = 0;
      let fixY = 0;
      let fixZ = 0;

      // Keep vertical bounds above floor and below ceiling (capped so stray mesh bounds never launch character upward)
      if (visBox.min.y < 0.02) {
        fixY = THREE.MathUtils.clamp(0.08 - visBox.min.y, 0, 0.55);
      } else if (visBox.max.y > 2.45) {
        fixY = Math.max(-visBox.min.y + 0.05, 2.35 - visBox.max.y);
      }

      // If visible mesh sits outside room bounds or far from spawnPos, shift into safe room interior
      if (theme !== 'passthrough' || this.xrWallBounds) {
        const clampedVisCenter = this.clampToRoomScale(
          new THREE.Vector3(visCenter.x, spawnPos.y, visCenter.z),
          theme
        );
        if (Math.hypot(clampedVisCenter.x - visCenter.x, clampedVisCenter.z - visCenter.z) > 0.02) {
          fixX = clampedVisCenter.x - visCenter.x;
          fixZ = clampedVisCenter.z - visCenter.z;
        }
      }

      if (Math.abs(fixX) > 0.01 || Math.abs(fixY) > 0.01 || Math.abs(fixZ) > 0.01) {
        if (bones.hips && Math.hypot(visCenter.x - pPelvis.x, visCenter.z - pPelvis.z) > 0.65) {
          // Skinned or rigid mesh vertices inside innerRoot are displaced relative to hips: recenter child root directly
          const innerChild = visualRoot.children[0];
          if (innerChild) {
            innerChild.position.x += spawnPos.x - visCenter.x;
            innerChild.position.y += Math.max(0.05, spawnPos.y) - visBox.min.y;
            innerChild.position.z += spawnPos.z - visCenter.z;
            visualRoot.updateMatrixWorld(true);
            const updatedHip = new THREE.Vector3();
            bones.hips.getWorldPosition(updatedHip);
            const newLocalHip = updatedHip.sub(visualRoot.position);
            if (Number.isFinite(newLocalHip.x + newLocalHip.y + newLocalHip.z)) {
              inst.restHipsWorldPos.copy(newLocalHip);
            }
          }
        } else {
          ALL_PART_KEYS.forEach((k) => {
            bodies[k].position.x += fixX;
            bodies[k].position.y = Math.max(0.04, bodies[k].position.y + fixY);
            bodies[k].position.z += fixZ;
          });
          visualRoot.position.x += fixX;
          visualRoot.position.y += fixY;
          visualRoot.position.z += fixZ;
          moveRingGroup.position.x += fixX;
          moveRingGroup.position.z += fixZ;
          contactShadow.position.x += fixX;
          contactShadow.position.z += fixZ;
        }
        visualRoot.updateMatrixWorld(true);
      }
    }

    this.applySleepCollapseRelaxation(inst);
    return inst;
  }

  private applySleepCollapseRelaxation(inst: PhysicsCharacterInstance): void {
    // Pure gravity settle with zero artificial angular/linear impulses so the body never moves on its own
    ALL_PART_KEYS.forEach((k) => {
      const b = inst.bodies[k];
      b.velocity.set(0, 0, 0);
      b.angularVelocity.set(0, 0, 0);
    });
  }

  private syncRagdollBodiesFromBones(inst: PhysicsCharacterInstance): void {
    inst.visualRoot.updateMatrixWorld(true);
    const partBoneMap: [RagdollPartKey, THREE.Object3D | null][] = [
      ['pelvis', inst.bones.hips],
      ['torso', inst.bones.spine ?? inst.bones.chest],
      ['head', inst.bones.head],
      ['leftUpperArm', inst.bones.leftUpperArm],
      ['leftLowerArm', inst.bones.leftLowerArm],
      ['rightUpperArm', inst.bones.rightUpperArm],
      ['rightLowerArm', inst.bones.rightLowerArm],
      ['leftThigh', inst.bones.leftUpperLeg],
      ['leftShin', inst.bones.leftLowerLeg],
      ['rightThigh', inst.bones.rightUpperLeg],
      ['rightShin', inst.bones.rightLowerLeg],
    ];
    let minY = Infinity;
    for (let i = 0; i < partBoneMap.length; i++) {
      const [pk, bone] = partBoneMap[i];
      const b = inst.bodies[pk];
      const restW = inst.restWorldQuats[pk];
      if (bone && restW) {
        bone.getWorldPosition(_tmpVec);
        bone.getWorldQuaternion(_tmpQuat);
        _tmpInvParentQ.copy(restW).invert();
        _tmpDeltaQuat.copy(_tmpQuat).multiply(_tmpInvParentQ).normalize();
        _tmpVecB
          .copy(inst.baseBoneToBodyOffset[pk])
          .multiplyScalar(inst.scale)
          .applyQuaternion(_tmpDeltaQuat);
        b.position.set(_tmpVec.x + _tmpVecB.x, _tmpVec.y + _tmpVecB.y, _tmpVec.z + _tmpVecB.z);
        b.quaternion.set(_tmpDeltaQuat.x, _tmpDeltaQuat.y, _tmpDeltaQuat.z, _tmpDeltaQuat.w);
      }
      const bottomY = b.position.y - inst.partCapsuleRadius[pk] * inst.scale;
      if (bottomY < minY) minY = bottomY;
    }
    const surfY = this.getSurfaceHeightUnder(
      inst.bodies.pelvis.position.x,
      Math.max(inst.bodies.pelvis.position.y + 0.35, 1.0),
      inst.bodies.pelvis.position.z
    );
    const minClearance = surfY + 0.03 * inst.scale;
    if (minY < minClearance) {
      const lift = minClearance - minY;
      for (let i = 0; i < ALL_PART_KEYS.length; i++) {
        inst.bodies[ALL_PART_KEYS[i]].position.y += lift;
      }
    }
  }

  private getPoseFloorOffset(inst: PhysicsCharacterInstance): number {
    let baseFactor = inst.pelvisOffsetFromFloor;
    switch (inst.mode) {
      case 'sit':
        baseFactor = inst.pelvisOffsetFromFloor * 0.46;
        break;
      case 'kneel':
        baseFactor = inst.pelvisOffsetFromFloor * 0.50;
        break;
      case 'all_fours':
        baseFactor = inst.pelvisOffsetFromFloor * 0.46;
        break;
      case 'recline':
        baseFactor = inst.pelvisOffsetFromFloor * 0.22;
        break;
      case 'lie_back':
        baseFactor = Math.max(0.11, inst.pelvisOffsetFromFloor * 0.13);
        break;
      default:
        baseFactor = inst.pelvisOffsetFromFloor;
        break;
    }
    const targetOffset = baseFactor * inst.scale;
    _tmpVec.copy(THREE.Object3D.DEFAULT_UP).applyQuaternion(inst.poseRootQuat);
    const uprightFactor = Math.max(0.28, Math.abs(_tmpVec.y));
    return Math.max(0.11 * inst.scale, targetOffset * uprightFactor);
  }

  public setLookAtPlayer(
    inst: PhysicsCharacterInstance,
    enabled: boolean
  ): void {
    inst.lookAtPlayer = enabled;
    if (enabled) {
      delete inst.posedQuats.head;
    }
  }

  public setThrustEnabled(
    inst: PhysicsCharacterInstance,
    enabled: boolean
  ): void {
    inst.thrustEnabled = enabled;
    if (!enabled) {
      inst.thrustPhase = 0;
    }
  }

  public adjustThrustSpeed(
    inst: PhysicsCharacterInstance,
    delta: number
  ): void {
    inst.thrustSpeed = Math.round(
      THREE.MathUtils.clamp(inst.thrustSpeed + delta, 0.25, 3.0) * 100
    ) / 100;
  }

  public setCharacterMode(
    inst: PhysicsCharacterInstance,
    mode: CharacterPhysicsMode
  ): void {
    const prevMode = inst.mode;
    inst.mode = mode;
    inst.pinnedParts.clear();
    inst.pinnedAnchors = {};
    inst.posedDirs = {};
    inst.posedQuats = {};
    inst.poseRootQuat.identity();
    inst.poseDropping = false;
    inst.poseDropVelY = 0;
    inst.pushWakeUntil = 0;
    ALL_PART_KEYS.forEach((k) => {
      inst.posePushOffsets[k].disp.set(0, 0, 0);
      inst.posePushOffsets[k].vel.set(0, 0, 0);
    });
    const pelvis = inst.bodies.pelvis;

    if (mode === 'sleep') {
      if (prevMode !== 'sleep') {
        this.syncRagdollBodiesFromBones(inst);
      }
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        b.type = CANNON.Body.DYNAMIC;
        b.collisionFilterGroup = PART_GROUP_BIT[k];
        b.collisionFilterMask = PART_COLLISION_MASK[k];
        b.angularFactor.set(1, 1, 1);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
        b.wakeUp();
      });
      if (!inst.constraintsAttached) {
        inst.constraints.forEach((c) => this.world.addConstraint(c));
        inst.constraintsAttached = true;
      }
    } else {
      if (inst.constraintsAttached) {
        inst.constraints.forEach((c) => this.world.removeConstraint(c));
        inst.constraintsAttached = false;
      }
      // Keep ALL bodies KINEMATIC in Pose Modes; surface & boundary collisions are resolved cleanly in step()
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        b.type = CANNON.Body.KINEMATIC;
        b.collisionFilterMask = 0;
        b.angularFactor.set(0, 0, 0);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
      });

      const surfaceY = this.getSurfaceHeightUnder(pelvis.position.x, Math.max(pelvis.position.y, 1.0), pelvis.position.z);
      const targetOffset = surfaceY + this.getPoseFloorOffset(inst);
      pelvis.quaternion.set(0, 0, 0, 1);
      if (pelvis.position.y < targetOffset) {
        pelvis.position.y = targetOffset;
      } else if (
        (mode === 'lie_back' || mode === 'recline' || mode === 'all_fours' || mode === 'kneel' || mode === 'sit') &&
        pelvis.position.y > targetOffset + 0.28
      ) {
        pelvis.position.y = targetOffset;
      }
      this.clampHorizontalInPlace(pelvis.position, 0.24 * inst.scale, this.currentTheme);
    }
  }

  public rotateCharacter(
    inst: PhysicsCharacterInstance,
    yawDelta: number,
    pitchDelta: number,
    rollDelta: number
  ): void {
    const applyRot = (q: THREE.Quaternion) => {
      if (Math.abs(yawDelta) > 1e-5) {
        _tmpDeltaQuat.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yawDelta);
        q.premultiply(_tmpDeltaQuat);
      }
      if (Math.abs(pitchDelta) > 1e-5) {
        _tmpDeltaQuat.setFromAxisAngle(inst.avatarRight, pitchDelta);
        q.multiply(_tmpDeltaQuat);
      }
      if (Math.abs(rollDelta) > 1e-5) {
        _tmpDeltaQuat.setFromAxisAngle(inst.avatarForward, rollDelta);
        q.multiply(_tmpDeltaQuat);
      }
      q.normalize();
    };

    if (inst.mode === 'sleep') {
      // Rotate entire sleeping ragdoll smoothly around pelvis center
      _tmpDeltaQuat.identity();
      applyRot(_tmpDeltaQuat);
      const px = inst.bodies.pelvis.position.x;
      const py = inst.bodies.pelvis.position.y;
      const pz = inst.bodies.pelvis.position.z;
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        _tmpVec.set(b.position.x - px, b.position.y - py, b.position.z - pz);
        _tmpVec.applyQuaternion(_tmpDeltaQuat);
        b.position.set(px + _tmpVec.x, Math.max(0.06, py + _tmpVec.y), pz + _tmpVec.z);
        _tmpQuat.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
        _tmpQuat.premultiply(_tmpDeltaQuat).normalize();
        b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
        if (inst.pinnedParts.has(k)) {
          inst.pinnedAnchors[k] = new THREE.Vector3(b.position.x, b.position.y, b.position.z);
        }
      });
      return;
    }

    applyRot(inst.poseRootQuat);
    this.activeGrabs.forEach((grab) => {
      if (grab.instance === inst && (grab.partKey === 'pelvis' || grab.partKey === 'moveRing')) {
        applyRot(grab.startPartQuat);
      }
    });
    if (inst.bodies.pelvis.position.y < 0.04) {
      inst.bodies.pelvis.position.y = 0.04;
    }
    inst.bodies.pelvis.quaternion.set(
      inst.poseRootQuat.x,
      inst.poseRootQuat.y,
      inst.poseRootQuat.z,
      inst.poseRootQuat.w
    );
  }

  public rotatePosedCharacter(
    inst: PhysicsCharacterInstance,
    yawDelta: number,
    pitchDelta: number,
    rollDelta: number
  ): void {
    this.rotateCharacter(inst, yawDelta, pitchDelta, rollDelta);
  }

  public resetPose(inst: PhysicsCharacterInstance): void {
    inst.posedDirs = {};
    inst.posedQuats = {};
    inst.poseRootQuat.identity();
    inst.pinnedParts.clear();
    inst.pinnedAnchors = {};
    if (inst.mode !== 'sleep') {
      const minY = this.getPoseFloorOffset(inst);
      if (inst.bodies.pelvis.position.y < minY) {
        inst.bodies.pelvis.position.y = minY;
      }
      inst.bodies.pelvis.quaternion.set(0, 0, 0, 1);
      inst.bodies.pelvis.velocity.set(0, 0, 0);
      inst.bodies.pelvis.angularVelocity.set(0, 0, 0);
    } else {
      // Reset sleep ragdoll cleanly to natural upright drop above current location
      const px = inst.bodies.pelvis.position.x;
      const pz = inst.bodies.pelvis.position.z;
      const surfY = this.getSurfaceHeightUnder(px, 1.5, pz);
      inst.visualRoot.position.set(
        px - inst.restHipsWorldPos.x * inst.scale,
        surfY + 0.08 * inst.scale,
        pz - inst.restHipsWorldPos.z * inst.scale
      );
      inst.visualRoot.quaternion.identity();
      if (inst.bones.hips && inst.restHipsLocalPos) {
        inst.bones.hips.position.copy(inst.restHipsLocalPos);
      }
      const partBoneMap: [RagdollPartKey, THREE.Object3D | null][] = [
        ['pelvis', inst.bones.hips],
        ['torso', inst.bones.spine ?? inst.bones.chest],
        ['head', inst.bones.head],
        ['leftUpperArm', inst.bones.leftUpperArm],
        ['leftLowerArm', inst.bones.leftLowerArm],
        ['rightUpperArm', inst.bones.rightUpperArm],
        ['rightLowerArm', inst.bones.rightLowerArm],
        ['leftThigh', inst.bones.leftUpperLeg],
        ['leftShin', inst.bones.leftLowerLeg],
        ['rightThigh', inst.bones.rightUpperLeg],
        ['rightShin', inst.bones.rightLowerLeg],
      ];
      partBoneMap.forEach(([pk, bone]) => {
        const restW = inst.restWorldQuats[pk];
        if (bone && restW) {
          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            bone.quaternion.copy(_tmpInvParentQ).multiply(restW);
          } else {
            bone.quaternion.copy(restW);
          }
        }
      });
      this.syncRagdollBodiesFromBones(inst);
      this.unpinCharacter(inst);
      if (!inst.constraintsAttached) {
        inst.constraints.forEach((c) => this.world.addConstraint(c));
        inst.constraintsAttached = true;
      }
      this.applySleepCollapseRelaxation(inst);
    }
  }

  public unpinCharacter(inst: PhysicsCharacterInstance): void {
    inst.pinnedParts.clear();
    inst.pinnedAnchors = {};
    if (inst.mode === 'sleep') {
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        b.type = CANNON.Body.DYNAMIC;
        b.collisionFilterGroup = PART_GROUP_BIT[k];
        b.collisionFilterMask = PART_COLLISION_MASK[k];
        b.angularFactor.set(1, 1, 1);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
        b.wakeUp();
      });
    } else {
      const pelvis = inst.bodies.pelvis;
      pelvis.type = CANNON.Body.KINEMATIC;
      pelvis.collisionFilterMask = 0;
      pelvis.angularFactor.set(0, 0, 0);
      pelvis.velocity.set(0, 0, 0);
      pelvis.angularVelocity.set(0, 0, 0);
    }
  }

  public setCharacterScale(
    inst: PhysicsCharacterInstance,
    newScale: number
  ): void {
    const prevScale = inst.scale;
    const clamped = Math.max(0.25, Math.min(1.4, newScale));
    inst.scale = clamped;
    inst.visualRoot.scale.setScalar(clamped);
    inst.colliderProxyGroup.scale.setScalar(1);

    const ratio = prevScale > 1e-4 ? clamped / prevScale : 1;
    const px = inst.bodies.pelvis.position.x;
    const py = inst.bodies.pelvis.position.y;
    const pz = inst.bodies.pelvis.position.z;

    ALL_PART_KEYS.forEach((k) => {
      inst.proxies[k].scale.setScalar(clamped);
      const b = inst.bodies[k];
      const base = inst.baseBodyShapes[k];
      if (base) {
        for (let s = 0; s < b.shapes.length; s++) {
          const shape = b.shapes[s];
          if (shape instanceof CANNON.Sphere) {
            shape.radius = base.radius * clamped;
            shape.updateBoundingSphereRadius();
          }
          const baseOff = base.offsets[s];
          if (baseOff && b.shapeOffsets[s]) {
            b.shapeOffsets[s].set(
              baseOff.x * clamped,
              baseOff.y * clamped,
              baseOff.z * clamped
            );
          }
        }
        b.updateBoundingRadius();
        b.updateMassProperties();
      }
      if (inst.mode === 'sleep' && k !== 'pelvis') {
        b.position.set(
          px + (b.position.x - px) * ratio,
          Math.max(0.05, py + (b.position.y - py) * ratio),
          pz + (b.position.z - pz) * ratio
        );
        if (inst.pinnedParts.has(k)) {
          inst.pinnedAnchors[k] = new THREE.Vector3(b.position.x, b.position.y, b.position.z);
        }
      }
    });

    inst.jointMeta.forEach(({ constraint, basePivotA, basePivotB }) => {
      constraint.pivotA.set(
        basePivotA.x * clamped,
        basePivotA.y * clamped,
        basePivotA.z * clamped
      );
      constraint.pivotB.set(
        basePivotB.x * clamped,
        basePivotB.y * clamped,
        basePivotB.z * clamped
      );
    });

    if (inst.mode !== 'sleep') {
      if (inst.bodies.pelvis.position.y < 0.04) {
        inst.bodies.pelvis.position.y = 0.04;
      }
    }
  }

  public dropAboveFloor(
    inst: PhysicsCharacterInstance,
    theme: RoomTheme = 'loft'
  ): void {
    this.unpinCharacter(inst);
    const p = inst.bodies.pelvis.position;
    const clamped = this.clampToRoomScale(
      new THREE.Vector3(p.x, 1.35, p.z),
      theme
    );
    const dx = clamped.x - p.x;
    const dz = clamped.z - p.z;
    if (inst.mode !== 'sleep') {
      inst.bodies.pelvis.position.set(
        clamped.x,
        Math.max(p.y, this.getPoseFloorOffset(inst) + 0.45),
        clamped.z
      );
      inst.bodies.pelvis.velocity.set(0, 0, 0);
      inst.poseDropping = true;
      inst.poseDropVelY = 0;
      return;
    }
    const liftY = Math.max(0.5, 1.35 - p.y);
    ALL_PART_KEYS.forEach((k) => {
      const b = inst.bodies[k];
      b.position.x += dx;
      b.position.y += liftY;
      b.position.z += dz;
      b.velocity.set(0, -0.3, 0);
      b.wakeUp();
    });
  }

  private setPartDynamic(inst: PhysicsCharacterInstance, key: RagdollPartKey): void {
    const b = inst.bodies[key];
    inst.pinnedParts.delete(key);
    delete inst.pinnedAnchors[key];
    b.type = CANNON.Body.DYNAMIC;
    b.collisionFilterGroup = PART_GROUP_BIT[key];
    b.collisionFilterMask = PART_COLLISION_MASK[key];
    b.angularFactor.set(1, 1, 1);
    b.wakeUp();
  }

  private setPartPinned(inst: PhysicsCharacterInstance, key: RagdollPartKey): void {
    const b = inst.bodies[key];
    inst.pinnedParts.add(key);
    inst.pinnedAnchors[key] = new THREE.Vector3(b.position.x, b.position.y, b.position.z);
    if (inst.mode === 'sleep') {
      b.type = CANNON.Body.KINEMATIC;
      b.collisionFilterMask = 0;
      b.velocity.set(0, 0, 0);
      b.angularVelocity.set(0, 0, 0);
    }
  }

  public startGrab(
    grabId: string,
    inst: PhysicsCharacterInstance,
    partKey: GrabPartKey,
    worldHitPoint: THREE.Vector3,
    worldQuat?: THREE.Quaternion
  ): void {
    this.endGrab(grabId);
    const pinMode = this.grabBehavior === 'pin';
    inst.grabReaction = 1.0;
    inst.poseDropping = false;
    inst.poseDropVelY = 0;

    if (partKey === 'moveRing') {
      // Whole-body floor ring translation in both Sleep and Pose modes!
      if (inst.mode === 'sleep') {
        ALL_PART_KEYS.forEach((k) => {
          const b = inst.bodies[k];
          b.velocity.set(0, 0, 0);
          b.angularVelocity.set(0, 0, 0);
        });
      }
      const pelvis = inst.bodies.pelvis;
      const offset = new THREE.Vector3(
        worldHitPoint.x - pelvis.position.x,
        worldHitPoint.y - pelvis.position.y,
        worldHitPoint.z - pelvis.position.z
      );
      inst.grabbedBy = grabId;
      this.activeGrabs.set(grabId, {
        instance: inst,
        partKey: 'moveRing',
        offset,
        targetPos: worldHitPoint.clone(),
        prevBodyPos: new THREE.Vector3(
          pelvis.position.x,
          pelvis.position.y,
          pelvis.position.z
        ),
        startCtrlQuat: worldQuat ? worldQuat.clone() : new THREE.Quaternion(),
        currentCtrlQuat: worldQuat ? worldQuat.clone() : new THREE.Quaternion(),
        hasCtrlQuat: Boolean(worldQuat),
        startPartQuat:
          inst.mode === 'sleep'
            ? new THREE.Quaternion(
                pelvis.quaternion.x,
                pelvis.quaternion.y,
                pelvis.quaternion.z,
                pelvis.quaternion.w
              )
            : inst.poseRootQuat.clone(),
        wasPinMode: pinMode,
      });
      return;
    }

    const heldKey: RagdollPartKey = partKey;

    if (inst.mode === 'sleep') {
      if (pinMode) {
        // Pin ONLY the grabbed body part so individual limbs, head, or torso can be pinned independently
        this.setPartPinned(inst, heldKey);
      } else {
        // Unpin ONLY the grabbed part (preserving all other user-pinned body parts!)
        this.setPartDynamic(inst, heldKey);
        const targetBody = inst.bodies[heldKey];
        targetBody.linearDamping = 0.56;
        targetBody.angularDamping = 0.78;
        targetBody.wakeUp();
      }
    } else {
      const pelvis = inst.bodies.pelvis;
      pelvis.type = CANNON.Body.KINEMATIC;
      pelvis.collisionFilterMask = 0;
      pelvis.angularFactor.set(0, 0, 0);
      pelvis.velocity.set(0, 0, 0);
      pelvis.angularVelocity.set(0, 0, 0);
      if (pinMode) {
        inst.pinnedParts.add(heldKey);
      } else {
        inst.pinnedParts.delete(heldKey);
      }
    }

    const targetBody = inst.bodies[heldKey];
    const offset = new THREE.Vector3(
      worldHitPoint.x - targetBody.position.x,
      worldHitPoint.y - targetBody.position.y,
      worldHitPoint.z - targetBody.position.z
    );

    let startPartQuat = new THREE.Quaternion();
    if (inst.mode !== 'sleep' && heldKey === 'pelvis') {
      startPartQuat.copy(inst.poseRootQuat);
    } else if (inst.mode === 'sleep') {
      startPartQuat.set(
        targetBody.quaternion.x,
        targetBody.quaternion.y,
        targetBody.quaternion.z,
        targetBody.quaternion.w
      );
    } else if (inst.posedQuats[heldKey]) {
      startPartQuat.copy(inst.posedQuats[heldKey]!);
    } else {
      // Capture current bone pose delta in root space so wrist rotation never snaps to identity
      const boneNode =
        heldKey === 'head'
          ? inst.bones.head
          : heldKey === 'torso'
            ? (inst.bones.spine ?? inst.bones.chest)
            : null;
      const restW = inst.restWorldQuats[heldKey];
      if (boneNode && restW) {
        boneNode.getWorldQuaternion(_tmpQuat);
        _tmpRootQuat.copy(inst.visualRoot.quaternion).invert();
        _tmpInvParentQ.copy(restW).invert();
        startPartQuat.copy(_tmpRootQuat).multiply(_tmpQuat).multiply(_tmpInvParentQ).normalize();
      }
    }

    inst.grabbedBy = grabId;
    this.activeGrabs.set(grabId, {
      instance: inst,
      partKey: heldKey,
      offset,
      targetPos: worldHitPoint.clone(),
      prevBodyPos: new THREE.Vector3(
        targetBody.position.x,
        targetBody.position.y,
        targetBody.position.z
      ),
      startCtrlQuat: worldQuat ? worldQuat.clone() : new THREE.Quaternion(),
      currentCtrlQuat: worldQuat ? worldQuat.clone() : new THREE.Quaternion(),
      hasCtrlQuat: Boolean(worldQuat),
      startPartQuat,
      wasPinMode: pinMode,
    });
  }

  public moveGrab(
    grabId: string,
    worldPos: THREE.Vector3,
    worldQuat?: THREE.Quaternion
  ): void {
    const entry = this.activeGrabs.get(grabId);
    if (!entry) return;
    entry.targetPos.copy(worldPos);
    if (worldQuat) {
      if (!entry.hasCtrlQuat) {
        entry.startCtrlQuat.copy(worldQuat);
        entry.hasCtrlQuat = true;
      }
      entry.currentCtrlQuat.copy(worldQuat);
    }
  }

  public endGrab(grabId: string): void {
    const entry = this.activeGrabs.get(grabId);
    if (!entry) return;

    const inst = entry.instance;
    inst.bodies.pelvis.linearDamping = 0.34;
    inst.bodies.pelvis.angularDamping = 0.72;

    if (entry.partKey === 'moveRing') {
      if (inst.mode === 'sleep') {
        if (entry.wasPinMode || this.grabBehavior === 'pin') {
          ALL_PART_KEYS.forEach((k) => this.setPartPinned(inst, k));
        } else {
          ALL_PART_KEYS.forEach((k) => {
            const b = inst.bodies[k];
            if (inst.pinnedParts.has(k)) {
              inst.pinnedAnchors[k] = new THREE.Vector3(b.position.x, b.position.y, b.position.z);
            } else {
              b.velocity.set(0, -0.02, 0);
              b.angularVelocity.set(0, 0, 0);
              b.wakeUp();
            }
          });
        }
      } else {
        const pelvis = inst.bodies.pelvis;
        pelvis.velocity.set(0, 0, 0);
        pelvis.angularVelocity.set(0, 0, 0);
      }
    } else {
      const heldKey = entry.partKey;
      const heldBody = inst.bodies[heldKey];
      heldBody.linearDamping = 0.34;
      heldBody.angularDamping = 0.72;

      if (inst.mode !== 'sleep') {
        const pelvis = inst.bodies.pelvis;
        pelvis.type = CANNON.Body.KINEMATIC;
        pelvis.collisionFilterMask = 0;
        pelvis.velocity.set(0, 0, 0);
        pelvis.angularVelocity.set(0, 0, 0);
        if (pelvis.position.y < 0.04) {
          pelvis.position.y = 0.04;
        }
        if (entry.wasPinMode || this.grabBehavior === 'pin') {
          inst.pinnedParts.add(heldKey);
        }
      } else if (entry.wasPinMode || this.grabBehavior === 'pin') {
        this.setPartPinned(inst, heldKey);
      } else {
        heldBody.velocity.scale(0.12, heldBody.velocity);
        heldBody.angularVelocity.scale(0.12, heldBody.angularVelocity);
        const spSq = heldBody.velocity.lengthSquared();
        if (spSq > 2.25) {
          heldBody.velocity.scale(1.5 / Math.sqrt(spSq), heldBody.velocity);
        }
        heldBody.wakeUp();
      }
    }

    this.activeGrabs.delete(grabId);
    let stillGrabbed: string | null = null;
    this.activeGrabs.forEach((e, id) => {
      if (e.instance.instanceId === inst.instanceId) stillGrabbed = id;
    });
    inst.grabbedBy = stillGrabbed;
  }

  public removeCharacter(
    inst: PhysicsCharacterInstance,
    scene: THREE.Scene
  ): void {
    Array.from(this.activeGrabs.entries()).forEach(([gid, entry]) => {
      if (entry.instance.instanceId === inst.instanceId) {
        this.endGrab(gid);
      }
    });

    if (inst.constraintsAttached) {
      inst.constraints.forEach((c) => this.world.removeConstraint(c));
      inst.constraintsAttached = false;
    }
    ALL_PART_KEYS.forEach((k) => this.world.removeBody(inst.bodies[k]));

    scene.remove(inst.visualRoot);
    scene.remove(inst.colliderProxyGroup);
    scene.remove(inst.moveRingGroup);
    scene.remove(inst.contactShadow);
    inst.moveRingOuter.geometry.dispose();
    inst.moveRingDisc.geometry.dispose();
    inst.moveRingOuterMat.dispose();
    inst.moveRingDiscMat.dispose();
    inst.contactShadow.geometry.dispose();
    inst.contactShadowMat.dispose();

    if (inst.isFromPool) {
      // Restore rest bone transforms before returning pooled visualRoot so subsequent spawns start clean
      if (inst.bones.hips && inst.restHipsLocalPos) {
        inst.bones.hips.position.copy(inst.restHipsLocalPos);
      }
      const partBoneMap: [RagdollPartKey, THREE.Object3D | null][] = [
        ['pelvis', inst.bones.hips],
        ['torso', inst.bones.spine ?? inst.bones.chest],
        ['head', inst.bones.head],
        ['leftUpperArm', inst.bones.leftUpperArm],
        ['leftLowerArm', inst.bones.leftLowerArm],
        ['rightUpperArm', inst.bones.rightUpperArm],
        ['rightLowerArm', inst.bones.rightLowerArm],
        ['leftThigh', inst.bones.leftUpperLeg],
        ['leftShin', inst.bones.leftLowerLeg],
        ['rightThigh', inst.bones.rightUpperLeg],
        ['rightShin', inst.bones.rightLowerLeg],
      ];
      partBoneMap.forEach(([pk, bone]) => {
        const restW = inst.restWorldQuats[pk];
        if (!bone || !restW) return;
        if (bone.parent) {
          bone.parent.getWorldQuaternion(_tmpParentWorldQ);
          _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
          bone.quaternion.copy(_tmpInvParentQ).multiply(restW);
        } else {
          bone.quaternion.copy(restW);
        }
      });
      inst.visualRoot.updateMatrixWorld(true);
      releasePooledAvatarAsset(inst.modelId);
    } else {
      inst.visualRoot.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          const disposeMat = (m: THREE.Material | THREE.Material[] | undefined) => {
            if (!m) return;
            if (Array.isArray(m)) m.forEach((x) => x.dispose());
            else m.dispose();
          };
          disposeMat(obj.material);
          disposeMat(obj.userData.__origMaterial as THREE.Material | THREE.Material[] | undefined);
          disposeMat(obj.userData.__celMaterial as THREE.Material | THREE.Material[] | undefined);
        }
      });
      inst.cleanupUrls.forEach((u) => URL.revokeObjectURL(u));
    }

    ALL_PART_KEYS.forEach((k) => {
      inst.proxies[k].geometry.dispose();
      inst.proxyMats[k].dispose();
    });
  }

  private enforceRagdollJointLimits(inst: PhysicsCharacterInstance): void {
    _jGrabbedSet.clear();
    this.activeGrabs.forEach((g) => {
      if (g.instance === inst && g.partKey !== 'moveRing') {
        _jGrabbedSet.add(g.partKey);
      }
    });

    for (let iter = 0; iter < 2; iter++) {
      for (let j = 0; j < inst.jointLimits.length; j++) {
        const jl = inst.jointLimits[j];
        if (jl.freeSwing) continue;
        const bodyA = inst.bodies[jl.partA];
        const bodyB = inst.bodies[jl.partB];

        const aPin = bodyA.type !== CANNON.Body.DYNAMIC;
        const bPin = bodyB.type !== CANNON.Body.DYNAMIC;
        if (aPin && bPin) continue;
        const aGrab = _jGrabbedSet.has(jl.partA);
        const bGrab = _jGrabbedSet.has(jl.partB);
        if (aGrab && bGrab) continue;

        let wA = 0;
        let wB = 1;
        if (aPin || aGrab) {
          wA = 0;
          wB = 1;
        } else if (bPin) {
          wA = 1;
          wB = 0;
        } else if (bGrab) {
          wA = 0.82;
          wB = 0.18;
        } else {
          const invA = 1 / Math.max(0.5, bodyA.mass);
          const invB = 1 / Math.max(0.5, bodyB.mass);
          const sumInv = invA + invB;
          wA = invA / sumInv;
          wB = invB / sumInv;
        }

        _jQ_A.set(bodyA.quaternion.x, bodyA.quaternion.y, bodyA.quaternion.z, bodyA.quaternion.w);
        _jQ_B.set(bodyB.quaternion.x, bodyB.quaternion.y, bodyB.quaternion.z, bodyB.quaternion.w);
        if (
          !Number.isFinite(_jQ_A.x + _jQ_A.y + _jQ_A.z + _jQ_A.w) ||
          !Number.isFinite(_jQ_B.x + _jQ_B.y + _jQ_B.z + _jQ_B.w) ||
          _jQ_A.lengthSq() < 1e-10 ||
          _jQ_B.lengthSq() < 1e-10
        ) {
          continue;
        }
        _jQ_A.normalize();
        _jQ_B.normalize();
        _jQ_InvB.copy(_jQ_A).invert();
        _jQ_Rel.copy(_jQ_InvB).multiply(_jQ_B).normalize();
        if (_jQ_Rel.w < 0) _jQ_Rel.set(-_jQ_Rel.x, -_jQ_Rel.y, -_jQ_Rel.z, -_jQ_Rel.w);

        const dotV =
          _jQ_Rel.x * jl.twistAxis.x +
          _jQ_Rel.y * jl.twistAxis.y +
          _jQ_Rel.z * jl.twistAxis.z;
        _jQ_Twist.set(jl.twistAxis.x * dotV, jl.twistAxis.y * dotV, jl.twistAxis.z * dotV, _jQ_Rel.w);
        const twLenSq = _jQ_Twist.lengthSq();
        if (twLenSq < 1e-10) {
          _jQ_Twist.identity();
        } else {
          _jQ_Twist.normalize();
        }
        if (_jQ_Twist.w < 0) {
          _jQ_Twist.set(-_jQ_Twist.x, -_jQ_Twist.y, -_jQ_Twist.z, -_jQ_Twist.w);
        }
        const tDot =
          _jQ_Twist.x * jl.twistAxis.x +
          _jQ_Twist.y * jl.twistAxis.y +
          _jQ_Twist.z * jl.twistAxis.z;
        let twistAngle = 2 * Math.atan2(tDot, _jQ_Twist.w);
        let violated = false;
        if (twistAngle < jl.twistMin) {
          twistAngle = jl.twistMin;
          violated = true;
        } else if (twistAngle > jl.twistMax) {
          twistAngle = jl.twistMax;
          violated = true;
        }

        _jQ_Swing.copy(_jQ_Twist).invert().premultiply(_jQ_Rel).normalize();
        if (_jQ_Swing.w < 0) _jQ_Swing.set(-_jQ_Swing.x, -_jQ_Swing.y, -_jQ_Swing.z, -_jQ_Swing.w);
        if (violated) {
          _jQ_Twist.setFromAxisAngle(jl.twistAxis, twistAngle);
        }

        _jU.copy(jl.twistAxis).applyQuaternion(_jQ_Swing);
        const cT = THREE.MathUtils.clamp(_jU.dot(jl.twistAxis), -1, 1);
        const cF = _jU.dot(jl.flexTargetAxis);
        const cS = _jU.dot(jl.sideAxis);
        const theta = Math.acos(cT);
        if (theta > 1e-4) {
          const sinT = Math.hypot(cF, cS);
          if (sinT > 1e-6) {
            const angF = theta * (cF / sinT);
            const angS = theta * (cS / sinT);
            let clF = angF;
            let clS = angS;
            let swingViolated = false;

            if (jl.isHinge) {
              if (clF < jl.flexMin) {
                clF = jl.flexMin;
                swingViolated = true;
              } else if (clF > jl.flexMax) {
                clF = jl.flexMax;
                swingViolated = true;
              }
              if (clS < jl.sideMin) {
                clS = jl.sideMin;
                swingViolated = true;
              } else if (clS > jl.sideMax) {
                clS = jl.sideMax;
                swingViolated = true;
              }
            } else {
              const midF = 0.5 * (jl.flexMin + jl.flexMax);
              const radF = Math.max(0.05, 0.5 * (jl.flexMax - jl.flexMin));
              const midS = 0.5 * (jl.sideMin + jl.sideMax);
              const radS = Math.max(0.05, 0.5 * (jl.sideMax - jl.sideMin));
              const nx = (angF - midF) / radF;
              const ny = (angS - midS) / radS;
              const n2 = nx * nx + ny * ny;
              if (n2 > 1.0001) {
                const invN = 1 / Math.sqrt(n2);
                clF = midF + nx * invN * radF;
                clS = midS + ny * invN * radS;
                swingViolated = true;
              }
            }

            if (swingViolated) {
              violated = true;
              const clTheta = Math.min(Math.PI - 0.02, Math.hypot(clF, clS));
              if (clTheta < 1e-5) {
                _jQ_Swing.identity();
              } else {
                const scaleS = Math.sin(clTheta) / clTheta;
                _jU
                  .copy(jl.twistAxis)
                  .multiplyScalar(Math.cos(clTheta))
                  .addScaledVector(jl.flexTargetAxis, clF * scaleS)
                  .addScaledVector(jl.sideAxis, clS * scaleS);
                if (_jU.lengthSq() > 1e-8) {
                  _jU.normalize();
                  _jQ_Swing.setFromUnitVectors(jl.twistAxis, _jU);
                } else {
                  _jQ_Swing.identity();
                }
              }
            }
          }
        }

        if (!violated) continue;

        _jQ_RelClamped.copy(_jQ_Swing).multiply(_jQ_Twist).normalize();
        _jQ_TargetB.copy(_jQ_A).multiply(_jQ_RelClamped);
        _jQ_InvB.copy(_jQ_B).invert();
        _jQ_Err.copy(_jQ_TargetB).multiply(_jQ_InvB);
        if (_jQ_Err.w < 0) _jQ_Err.set(-_jQ_Err.x, -_jQ_Err.y, -_jQ_Err.z, -_jQ_Err.w);

        const errAngle = 2 * Math.acos(Math.min(1, _jQ_Err.w));
        if (!Number.isFinite(errAngle) || errAngle <= 0.04) continue;

        const bothSleeping =
          bodyA.sleepState === CANNON.Body.SLEEPING &&
          bodyB.sleepState === CANNON.Body.SLEEPING;
        if (bothSleeping) continue;

        const aSpeedSq = bodyA.velocity.lengthSquared() + bodyA.angularVelocity.lengthSquared();
        const bSpeedSq = bodyB.velocity.lengthSquared() + bodyB.angularVelocity.lengthSquared();
        if (!aGrab && !bGrab && aSpeedSq < 0.03 && bSpeedSq < 0.03 && errAngle < 0.25) continue;

        const sinHalf = Math.sqrt(Math.max(1e-10, 1 - _jQ_Err.w * _jQ_Err.w));
        _jAxis.set(_jQ_Err.x / sinHalf, _jQ_Err.y / sinHalf, _jQ_Err.z / sinHalf);
        if (_jAxis.lengthSq() < 1e-10) continue;
        _jAxis.normalize();

        // Pure angular-velocity stop + soft velocity-level spring (never teleport quaternions around CoM, which tears PointToPoint pivots!)
        const relWx = bodyB.angularVelocity.x - bodyA.angularVelocity.x;
        const relWy = bodyB.angularVelocity.y - bodyA.angularVelocity.y;
        const relWz = bodyB.angularVelocity.z - bodyA.angularVelocity.z;
        const comp = relWx * _jAxis.x + relWy * _jAxis.y + relWz * _jAxis.z;
        let deltaW = 0;
        if (comp < 0) {
          deltaW += -comp * 0.92;
        }
        if (errAngle > 0.06) {
          const pullW = Math.min(3.2, (errAngle - 0.06) * 5.2);
          if (comp < pullW) {
            deltaW += (pullW - Math.max(0, comp)) * 0.45;
          }
        }
        if (deltaW > 0.001) {
          if (!bPin && wB > 0) {
            bodyB.angularVelocity.x += _jAxis.x * deltaW * wB;
            bodyB.angularVelocity.y += _jAxis.y * deltaW * wB;
            bodyB.angularVelocity.z += _jAxis.z * deltaW * wB;
          }
          if (!aPin && wA > 0) {
            bodyA.angularVelocity.x -= _jAxis.x * deltaW * wA;
            bodyA.angularVelocity.y -= _jAxis.y * deltaW * wA;
            bodyA.angularVelocity.z -= _jAxis.z * deltaW * wA;
          }
        }
      }
    }
  }

  private stepUnityTransformConstraints(inst: PhysicsCharacterInstance): void {
    for (let i = 0; i < inst.transformConstraints.length; i++) {
      const tc = inst.transformConstraints[i];
      if (!tc.target || tc.sources.length === 0 || tc.weight <= 0.001) continue;

      let totalW = 0;
      for (let s = 0; s < tc.sources.length; s++) {
        totalW += tc.sources[s].weight;
      }
      if (totalW <= 1e-5) continue;

      if (tc.kind === 'rotation' || tc.kind === 'parent') {
        _tcQuatAcc.set(0, 0, 0, 0);
        for (let s = 0; s < tc.sources.length; s++) {
          const src = tc.sources[s];
          src.obj.getWorldQuaternion(_tcQuat);
          _tcQuat.multiply(src.restQOffset);
          const sw = src.weight / totalW;
          const dot =
            _tcQuatAcc.x * _tcQuat.x +
            _tcQuatAcc.y * _tcQuat.y +
            _tcQuatAcc.z * _tcQuat.z +
            _tcQuatAcc.w * _tcQuat.w;
          const sign = dot < 0 ? -sw : sw;
          _tcQuatAcc.x += _tcQuat.x * sign;
          _tcQuatAcc.y += _tcQuat.y * sign;
          _tcQuatAcc.z += _tcQuat.z * sign;
          _tcQuatAcc.w += _tcQuat.w * sign;
        }
        const qLen = Math.hypot(_tcQuatAcc.x, _tcQuatAcc.y, _tcQuatAcc.z, _tcQuatAcc.w);
        if (qLen > 1e-5 && Number.isFinite(qLen)) {
          _tcQuatAcc.normalize();
          if (tc.target.parent) {
            tc.target.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _tcQuatAcc.premultiply(_tmpInvParentQ).normalize();
          }
          _tcQuat.copy(tc.restTargetLocalQuat).slerp(_tcQuatAcc, tc.weight);
          if (!tc.affectRotation[0] || !tc.affectRotation[1] || !tc.affectRotation[2]) {
            _tcEuler.setFromQuaternion(_tcQuat, 'YXZ');
            _tmpEuler.setFromQuaternion(tc.target.quaternion, 'YXZ');
            if (!tc.affectRotation[0]) _tcEuler.x = _tmpEuler.x;
            if (!tc.affectRotation[1]) _tcEuler.y = _tmpEuler.y;
            if (!tc.affectRotation[2]) _tcEuler.z = _tmpEuler.z;
            _tcQuat.setFromEuler(_tcEuler);
          }
          if (Number.isFinite(_tcQuat.x + _tcQuat.y + _tcQuat.z + _tcQuat.w)) {
            tc.target.quaternion.copy(_tcQuat);
          }
        }
      }

      if (tc.kind === 'position' || tc.kind === 'parent') {
        _tcPosSum.set(0, 0, 0);
        for (let s = 0; s < tc.sources.length; s++) {
          const src = tc.sources[s];
          src.obj.getWorldPosition(_tcPos);
          if (tc.kind === 'parent') {
            src.obj.getWorldQuaternion(_tcQuat);
            _tcVec.copy(src.restPosOffsetLocal).applyQuaternion(_tcQuat);
            _tcPos.add(_tcVec);
          } else {
            _tcPos.add(tc.restPosOffsetW);
          }
          _tcPosSum.addScaledVector(_tcPos, src.weight / totalW);
        }
        if (tc.target.parent) {
          tc.target.parent.worldToLocal(_tcPosSum);
        }
        _tcPos.copy(tc.restTargetLocalPos).lerp(_tcPosSum, tc.weight);
        if (Number.isFinite(_tcPos.x + _tcPos.y + _tcPos.z)) {
          if (tc.affectTranslation[0]) tc.target.position.x = _tcPos.x;
          if (tc.affectTranslation[1]) tc.target.position.y = _tcPos.y;
          if (tc.affectTranslation[2]) tc.target.position.z = _tcPos.z;
        }
      }

      if (tc.kind === 'aim' || tc.kind === 'lookAt') {
        _tcPosSum.set(0, 0, 0);
        for (let s = 0; s < tc.sources.length; s++) {
          tc.sources[s].obj.getWorldPosition(_tcPos);
          _tcPosSum.addScaledVector(_tcPos, tc.sources[s].weight / totalW);
        }
        tc.target.getWorldPosition(_tcPos);
        _tcDir.subVectors(_tcPosSum, _tcPos);
        if (_tcDir.lengthSq() > 1e-5) {
          _tcDir.normalize();
          if (tc.upVector.lengthSq() > 1e-6) {
            _tcUp.copy(tc.upVector).normalize();
          } else {
            _tcUp.set(0, 1, 0);
          }
          if (Math.abs(_tcDir.dot(_tcUp)) > 0.99) _tcUp.set(1, 0, 0);
          _tcRight.crossVectors(_tcUp, _tcDir);
          if (_tcRight.lengthSq() < 1e-6) {
            _tcUp.set(0, 0, 1);
            _tcRight.crossVectors(_tcUp, _tcDir);
          }
          if (_tcRight.lengthSq() > 1e-6) {
            _tcRight.normalize();
            _tcUp.crossVectors(_tcDir, _tcRight).normalize();
            _tcMat.makeBasis(_tcRight, _tcUp, _tcDir);
            _tcQuatAcc.setFromRotationMatrix(_tcMat);
            if (tc.aimVector.lengthSq() > 1e-6) {
              _tcQuat.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, tc.aimVector);
              _tcQuatAcc.multiply(_tcQuat);
            }
            if (tc.target.parent) {
              tc.target.parent.getWorldQuaternion(_tmpParentWorldQ);
              _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
              _tcQuatAcc.premultiply(_tmpInvParentQ).normalize();
            }
            if (Number.isFinite(_tcQuatAcc.x + _tcQuatAcc.y + _tcQuatAcc.z + _tcQuatAcc.w)) {
              tc.target.quaternion.copy(tc.restTargetLocalQuat).slerp(_tcQuatAcc, tc.weight);
            }
          }
        }
      }

      if (tc.kind === 'scale') {
        _tcScaleSum.set(0, 0, 0);
        for (let s = 0; s < tc.sources.length; s++) {
          _tcScaleSum.addScaledVector(tc.sources[s].obj.scale, tc.sources[s].weight / totalW);
        }
        _tcVec.copy(tc.restTargetLocalScale).lerp(_tcScaleSum, tc.weight);
        if (Number.isFinite(_tcVec.x + _tcVec.y + _tcVec.z)) {
          tc.target.scale.set(
            Math.max(1e-4, Math.abs(_tcVec.x)),
            Math.max(1e-4, Math.abs(_tcVec.y)),
            Math.max(1e-4, Math.abs(_tcVec.z))
          );
        }
      }

      tc.target.updateMatrix();
      tc.target.updateMatrixWorld(true);
    }
  }

  private clampDirToJointLimit(
    inst: PhysicsCharacterInstance,
    jointPartB: RagdollPartKey,
    parentQuat: THREE.Quaternion,
    rawDirLocal: THREE.Vector3
  ): void {
    const jl = inst.jointLimits.find((j) => j.partB === jointPartB);
    if (!jl || jl.freeSwing) return;
    _jQ_InvB.copy(parentQuat).invert();
    _jU.copy(rawDirLocal).normalize().applyQuaternion(_jQ_InvB).normalize();
    const cT = THREE.MathUtils.clamp(_jU.dot(jl.twistAxis), -1, 1);
    const cF = _jU.dot(jl.flexTargetAxis);
    const cS = _jU.dot(jl.sideAxis);
    const theta = Math.acos(cT);
    if (theta < 1e-4) return;
    const sinT = Math.hypot(cF, cS);
    if (sinT < 1e-6) return;
    const angF = theta * (cF / sinT);
    const angS = theta * (cS / sinT);
    let clF = angF;
    let clS = angS;
    let changed = false;

    if (jl.isHinge) {
      if (clF < jl.flexMin) {
        clF = jl.flexMin;
        changed = true;
      } else if (clF > jl.flexMax) {
        clF = jl.flexMax;
        changed = true;
      }
      if (clS < jl.sideMin) {
        clS = jl.sideMin;
        changed = true;
      } else if (clS > jl.sideMax) {
        clS = jl.sideMax;
        changed = true;
      }
    } else {
      const midF = 0.5 * (jl.flexMin + jl.flexMax);
      const radF = Math.max(0.05, 0.5 * (jl.flexMax - jl.flexMin));
      const midS = 0.5 * (jl.sideMin + jl.sideMax);
      const radS = Math.max(0.05, 0.5 * (jl.sideMax - jl.sideMin));
      const nx = (angF - midF) / radF;
      const ny = (angS - midS) / radS;
      const n2 = nx * nx + ny * ny;
      if (n2 > 1.0001) {
        const invN = 1 / Math.sqrt(n2);
        clF = midF + nx * invN * radF;
        clS = midS + ny * invN * radS;
        changed = true;
      }
    }
    if (!changed) return;
    const clTheta = Math.min(Math.PI - 0.02, Math.hypot(clF, clS));
    if (clTheta < 1e-5) {
      _jU.copy(jl.twistAxis);
    } else {
      const scaleS = Math.sin(clTheta) / clTheta;
      _jU
        .copy(jl.twistAxis)
        .multiplyScalar(Math.cos(clTheta))
        .addScaledVector(jl.flexTargetAxis, clF * scaleS)
        .addScaledVector(jl.sideAxis, clS * scaleS)
        .normalize();
    }
    rawDirLocal.copy(_jU).applyQuaternion(parentQuat).normalize();
  }

  private clampQuatToJointLimit(
    inst: PhysicsCharacterInstance,
    jointPartB: RagdollPartKey,
    parentQuat: THREE.Quaternion,
    targetQuat: THREE.Quaternion
  ): void {
    const jl = inst.jointLimits.find((j) => j.partB === jointPartB);
    if (!jl || jl.freeSwing) return;
    _jQ_InvB.copy(parentQuat).invert();
    _jQ_Rel.copy(_jQ_InvB).multiply(targetQuat).normalize();
    if (_jQ_Rel.w < 0) _jQ_Rel.set(-_jQ_Rel.x, -_jQ_Rel.y, -_jQ_Rel.z, -_jQ_Rel.w);

    const dotV =
      _jQ_Rel.x * jl.twistAxis.x +
      _jQ_Rel.y * jl.twistAxis.y +
      _jQ_Rel.z * jl.twistAxis.z;
    _jQ_Twist.set(jl.twistAxis.x * dotV, jl.twistAxis.y * dotV, jl.twistAxis.z * dotV, _jQ_Rel.w);
    const twLenSq = _jQ_Twist.lengthSq();
    if (twLenSq < 1e-10) {
      _jQ_Twist.identity();
    } else {
      _jQ_Twist.normalize();
    }
    if (_jQ_Twist.w < 0) {
      _jQ_Twist.set(-_jQ_Twist.x, -_jQ_Twist.y, -_jQ_Twist.z, -_jQ_Twist.w);
    }
    const tDot =
      _jQ_Twist.x * jl.twistAxis.x +
      _jQ_Twist.y * jl.twistAxis.y +
      _jQ_Twist.z * jl.twistAxis.z;
    let twistAngle = 2 * Math.atan2(tDot, _jQ_Twist.w);
    let violated = false;
    if (twistAngle < jl.twistMin) {
      twistAngle = jl.twistMin;
      violated = true;
    } else if (twistAngle > jl.twistMax) {
      twistAngle = jl.twistMax;
      violated = true;
    }
    _jQ_Swing.copy(_jQ_Twist).invert().premultiply(_jQ_Rel).normalize();
    if (_jQ_Swing.w < 0) _jQ_Swing.set(-_jQ_Swing.x, -_jQ_Swing.y, -_jQ_Swing.z, -_jQ_Swing.w);
    if (violated) {
      _jQ_Twist.setFromAxisAngle(jl.twistAxis, twistAngle);
    }

    _jU.copy(jl.twistAxis).applyQuaternion(_jQ_Swing);
    const cT = THREE.MathUtils.clamp(_jU.dot(jl.twistAxis), -1, 1);
    const cF = _jU.dot(jl.flexTargetAxis);
    const cS = _jU.dot(jl.sideAxis);
    const theta = Math.acos(cT);
    if (theta > 1e-4) {
      const sinT = Math.hypot(cF, cS);
      if (sinT > 1e-6) {
        const angF = theta * (cF / sinT);
        const angS = theta * (cS / sinT);
        const midF = 0.5 * (jl.flexMin + jl.flexMax);
        const radF = Math.max(0.05, 0.5 * (jl.flexMax - jl.flexMin));
        const midS = 0.5 * (jl.sideMin + jl.sideMax);
        const radS = Math.max(0.05, 0.5 * (jl.sideMax - jl.sideMin));
        const nx = (angF - midF) / radF;
        const ny = (angS - midS) / radS;
        const n2 = nx * nx + ny * ny;
        if (n2 > 1.0001) {
          violated = true;
          const invN = 1 / Math.sqrt(n2);
          const clF = midF + nx * invN * radF;
          const clS = midS + ny * invN * radS;
          const clTheta = Math.min(Math.PI - 0.02, Math.hypot(clF, clS));
          if (clTheta < 1e-5) {
            _jQ_Swing.identity();
          } else {
            const scaleS = Math.sin(clTheta) / clTheta;
            _jU
              .copy(jl.twistAxis)
              .multiplyScalar(Math.cos(clTheta))
              .addScaledVector(jl.flexTargetAxis, clF * scaleS)
              .addScaledVector(jl.sideAxis, clS * scaleS)
              .normalize();
            _jQ_Swing.setFromUnitVectors(jl.twistAxis, _jU);
          }
        }
      }
    }

    if (violated) {
      targetQuat.copy(parentQuat).multiply(_jQ_Swing).multiply(_jQ_Twist).normalize();
    }
  }

  private getCurrentPartRootQuat(
    inst: PhysicsCharacterInstance,
    partKey: RagdollPartKey,
    outQuat: THREE.Quaternion
  ): void {
    const bone =
      partKey === 'pelvis'
        ? inst.bones.hips
        : partKey === 'torso'
          ? (inst.bones.spine ?? inst.bones.chest)
          : partKey === 'head'
            ? inst.bones.head
            : partKey === 'leftUpperArm'
              ? inst.bones.leftUpperArm
              : partKey === 'rightUpperArm'
                ? inst.bones.rightUpperArm
                : partKey === 'leftThigh'
                  ? inst.bones.leftUpperLeg
                  : partKey === 'rightThigh'
                    ? inst.bones.rightUpperLeg
                    : null;
    const restW = inst.restWorldQuats[partKey];
    if (bone && restW) {
      bone.getWorldQuaternion(outQuat);
      _jQ_InvB.copy(inst.visualRoot.quaternion).invert();
      outQuat.premultiply(_jQ_InvB);
      _jQ_InvB.copy(restW).invert();
      outQuat.multiply(_jQ_InvB).normalize();
    } else {
      outQuat.identity();
    }
  }

  private applyPoseLimbAim(
    inst: PhysicsCharacterInstance,
    partKey: RagdollPartKey,
    desiredTargetW: THREE.Vector3,
    rotDeltaQ: THREE.Quaternion | null,
    startPartQuat?: THREE.Quaternion
  ): void {
    // Convert world target direction into root-local space and clamp cleanly to anatomical / UnityPackage joint limits
    _tmpRootQuat.copy(inst.visualRoot.quaternion).invert();

    const aimDirection = (
      fromBone: THREE.Object3D | null,
      targetW: THREE.Vector3,
      outLocalDir: THREE.Vector3
    ): boolean => {
      if (!fromBone) return false;
      fromBone.getWorldPosition(_limbOrigin);
      _limbAim.subVectors(targetW, _limbOrigin);
      if (_limbAim.lengthSq() < 1e-5) return false;
      _limbAim.normalize().applyQuaternion(_tmpRootQuat);
      outLocalDir.copy(_limbAim);
      return true;
    };

    if (partKey === 'head' || partKey === 'torso') {
      if (rotDeltaQ && startPartQuat) {
        _tmpQuat
          .copy(_tmpRootQuat)
          .multiply(rotDeltaQ)
          .multiply(inst.visualRoot.quaternion)
          .multiply(startPartQuat)
          .normalize();
      } else {
        const originBone =
          partKey === 'head'
            ? (inst.bones.chest ?? inst.bones.head)
            : (inst.bones.hips ?? inst.bones.spine ?? inst.bones.chest);
        if (!originBone) return;
        originBone.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() <= 0.0004) return;
        _limbAim.normalize().applyQuaternion(_tmpRootQuat);
        _tmpUp.set(0, 1, 0);
        _tmpQuat.setFromUnitVectors(_tmpUp, _limbAim);
      }
      if (partKey === 'head') {
        this.getCurrentPartRootQuat(inst, 'torso', _jParentQuat);
        this.clampQuatToJointLimit(inst, 'head', _jParentQuat, _tmpQuat);
      } else {
        this.getCurrentPartRootQuat(inst, 'pelvis', _jParentQuat);
        this.clampQuatToJointLimit(inst, 'torso', _jParentQuat, _tmpQuat);
      }
      inst.posedQuats[partKey] = (inst.posedQuats[partKey] ?? new THREE.Quaternion()).copy(
        _tmpQuat
      );
      return;
    }

    if (partKey === 'leftUpperArm' && aimDirection(inst.bones.leftUpperArm, desiredTargetW, _tmpVec)) {
      this.getCurrentPartRootQuat(inst, 'torso', _jParentQuat);
      this.clampDirToJointLimit(inst, 'leftUpperArm', _jParentQuat, _tmpVec);
      inst.posedDirs.leftUpperArm = (inst.posedDirs.leftUpperArm ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'rightUpperArm' && aimDirection(inst.bones.rightUpperArm, desiredTargetW, _tmpVec)) {
      this.getCurrentPartRootQuat(inst, 'torso', _jParentQuat);
      this.clampDirToJointLimit(inst, 'rightUpperArm', _jParentQuat, _tmpVec);
      inst.posedDirs.rightUpperArm = (inst.posedDirs.rightUpperArm ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'leftLowerArm') {
      if (inst.bones.leftUpperArm && inst.bones.leftLowerArm) {
        inst.bones.leftUpperArm.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.0005) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          _limbMid
            .copy(_limbAim)
            .addScaledVector(inst.avatarForward, -0.18 * Math.max(0, 0.42 - dist))
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.1)
            .normalize();
          this.getCurrentPartRootQuat(inst, 'torso', _jParentQuat);
          this.clampDirToJointLimit(inst, 'leftUpperArm', _jParentQuat, _limbMid);
          inst.posedDirs.leftUpperArm = (
            inst.posedDirs.leftUpperArm ?? new THREE.Vector3()
          ).copy(_limbMid);
        }
      }
      if (aimDirection(inst.bones.leftLowerArm, desiredTargetW, _tmpVec)) {
        if (inst.posedDirs.leftUpperArm) {
          _jParentQuat.setFromUnitVectors(inst.restArmDirL, inst.posedDirs.leftUpperArm);
        } else {
          this.getCurrentPartRootQuat(inst, 'leftUpperArm', _jParentQuat);
        }
        this.clampDirToJointLimit(inst, 'leftLowerArm', _jParentQuat, _tmpVec);
        inst.posedDirs.leftLowerArm = (
          inst.posedDirs.leftLowerArm ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
      return;
    }
    if (partKey === 'rightLowerArm') {
      if (inst.bones.rightUpperArm && inst.bones.rightLowerArm) {
        inst.bones.rightUpperArm.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.0005) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          _limbMid
            .copy(_limbAim)
            .addScaledVector(inst.avatarForward, -0.18 * Math.max(0, 0.42 - dist))
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.1)
            .normalize();
          this.getCurrentPartRootQuat(inst, 'torso', _jParentQuat);
          this.clampDirToJointLimit(inst, 'rightUpperArm', _jParentQuat, _limbMid);
          inst.posedDirs.rightUpperArm = (
            inst.posedDirs.rightUpperArm ?? new THREE.Vector3()
          ).copy(_limbMid);
        }
      }
      if (aimDirection(inst.bones.rightLowerArm, desiredTargetW, _tmpVec)) {
        if (inst.posedDirs.rightUpperArm) {
          _jParentQuat.setFromUnitVectors(inst.restArmDirR, inst.posedDirs.rightUpperArm);
        } else {
          this.getCurrentPartRootQuat(inst, 'rightUpperArm', _jParentQuat);
        }
        this.clampDirToJointLimit(inst, 'rightLowerArm', _jParentQuat, _tmpVec);
        inst.posedDirs.rightLowerArm = (
          inst.posedDirs.rightLowerArm ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
      return;
    }

    if (partKey === 'leftThigh' && aimDirection(inst.bones.leftUpperLeg, desiredTargetW, _tmpVec)) {
      this.getCurrentPartRootQuat(inst, 'pelvis', _jParentQuat);
      this.clampDirToJointLimit(inst, 'leftThigh', _jParentQuat, _tmpVec);
      inst.posedDirs.leftThigh = (inst.posedDirs.leftThigh ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'rightThigh' && aimDirection(inst.bones.rightUpperLeg, desiredTargetW, _tmpVec)) {
      this.getCurrentPartRootQuat(inst, 'pelvis', _jParentQuat);
      this.clampDirToJointLimit(inst, 'rightThigh', _jParentQuat, _tmpVec);
      inst.posedDirs.rightThigh = (inst.posedDirs.rightThigh ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'leftShin') {
      if (inst.bones.leftUpperLeg) {
        inst.bones.leftUpperLeg.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.0005) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          const bendHint = Math.max(0, 0.65 - dist) * 0.45;
          _limbAim.addScaledVector(inst.avatarForward, bendHint).normalize();
          this.getCurrentPartRootQuat(inst, 'pelvis', _jParentQuat);
          this.clampDirToJointLimit(inst, 'leftThigh', _jParentQuat, _limbAim);
          inst.posedDirs.leftThigh = (
            inst.posedDirs.leftThigh ?? new THREE.Vector3()
          ).copy(_limbAim);
        }
      }
      if (aimDirection(inst.bones.leftLowerLeg, desiredTargetW, _tmpVec)) {
        if (inst.posedDirs.leftThigh) {
          _jParentQuat.setFromUnitVectors(inst.restThighDirL, inst.posedDirs.leftThigh);
        } else {
          this.getCurrentPartRootQuat(inst, 'leftThigh', _jParentQuat);
        }
        this.clampDirToJointLimit(inst, 'leftShin', _jParentQuat, _tmpVec);
        inst.posedDirs.leftShin = (
          inst.posedDirs.leftShin ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
      return;
    }
    if (partKey === 'rightShin') {
      if (inst.bones.rightUpperLeg) {
        inst.bones.rightUpperLeg.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.0005) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          const bendHint = Math.max(0, 0.65 - dist) * 0.45;
          _limbAim.addScaledVector(inst.avatarForward, bendHint).normalize();
          this.getCurrentPartRootQuat(inst, 'pelvis', _jParentQuat);
          this.clampDirToJointLimit(inst, 'rightThigh', _jParentQuat, _limbAim);
          inst.posedDirs.rightThigh = (
            inst.posedDirs.rightThigh ?? new THREE.Vector3()
          ).copy(_limbAim);
        }
      }
      if (aimDirection(inst.bones.rightLowerLeg, desiredTargetW, _tmpVec)) {
        if (inst.posedDirs.rightThigh) {
          _jParentQuat.setFromUnitVectors(inst.restThighDirR, inst.posedDirs.rightThigh);
        } else {
          this.getCurrentPartRootQuat(inst, 'rightThigh', _jParentQuat);
        }
        this.clampDirToJointLimit(inst, 'rightShin', _jParentQuat, _tmpVec);
        inst.posedDirs.rightShin = (
          inst.posedDirs.rightShin ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
    }
  }

  private getSurfaceHeightUnder(x: number, y: number, z: number): number {
    _rayFrom.set(x, y + 0.18, z);
    _rayTo.set(x, -0.5, z);
    _rayHit.reset();
    this.world.raycastClosest(
      _rayFrom,
      _rayTo,
      { collisionFilterMask: COLLISION_GROUP_ENV, skipBackfaces: true },
      _rayHit
    );
    let maxH = _rayHit.hasHit ? Math.max(0, _rayHit.hitPointWorld.y) : 0;

    // Also inspect OBB furniture/plane top faces directly so large beds/couches/tables never report 0 at edges
    for (let i = 0; i < this.allEnvBoxes.length; i++) {
      const box = this.allEnvBoxes[i];
      if (box.isWall) continue;
      _obbDeltaW.set(x - box.center.x, y + 0.06 - box.center.y, z - box.center.z);
      _obbLocalPt.copy(_obbDeltaW).applyQuaternion(box.invQuat);
      if (
        Math.abs(_obbLocalPt.x) <= box.halfExtents.x &&
        Math.abs(_obbLocalPt.z) <= box.halfExtents.z
      ) {
        // Approximate top height at this (x,z) without pulling limbs that are well below the tabletop
        _obbPushLocal.set(_obbLocalPt.x, box.halfExtents.y, _obbLocalPt.z);
        _obbPushLocal.applyQuaternion(box.quat).add(box.center);
        if (_obbPushLocal.y <= y + 0.05 && _obbPushLocal.y > maxH) {
          maxH = _obbPushLocal.y;
        }
      }
    }

    return maxH;
  }

  private computeEnvBoxPush(
    pointW: THREE.Vector3,
    radius: number,
    outPush: THREE.Vector3,
    wallsOnly = false
  ): boolean {
    outPush.set(0, 0, 0);
    let pushed = false;

    // Floor plane at y = 0
    if (!wallsOnly && pointW.y < radius) {
      outPush.y += radius - pointW.y;
      pushed = true;
    }

    for (let i = 0; i < this.allEnvBoxes.length; i++) {
      const box = this.allEnvBoxes[i];
      if (wallsOnly && !box.isWall) continue;
      _obbDeltaW.subVectors(pointW, box.center);
      _obbLocalPt.copy(_obbDeltaW).applyQuaternion(box.invQuat);

      const hx = box.halfExtents.x;
      const hy = box.halfExtents.y;
      const hz = box.halfExtents.z;

      // Closest point on OBB in local coordinates
      const cx = THREE.MathUtils.clamp(_obbLocalPt.x, -hx, hx);
      const cy = THREE.MathUtils.clamp(_obbLocalPt.y, -hy, hy);
      const cz = THREE.MathUtils.clamp(_obbLocalPt.z, -hz, hz);

      const dx = _obbLocalPt.x - cx;
      const dy = _obbLocalPt.y - cy;
      const dz = _obbLocalPt.z - cz;
      const distSq = dx * dx + dy * dy + dz * dz;

      if (distSq >= radius * radius) continue;

      if (distSq > 1e-7) {
        const dist = Math.sqrt(distSq);
        const pen = radius - dist;
        _obbPushLocal.set((dx / dist) * pen, (dy / dist) * pen, (dz / dist) * pen);
      } else {
        // Point is deep inside OBB: check whether local Y is world-vertical or an XR wall normal
        _tmpVec.set(0, 1, 0).applyQuaternion(box.quat);
        const isLocalYVertical = Math.abs(_tmpVec.y) > 0.7;
        const px = hx - Math.abs(_obbLocalPt.x);
        const py = hy - Math.abs(_obbLocalPt.y);
        const pz = hz - Math.abs(_obbLocalPt.z);
        if (box.isWall && !isLocalYVertical) {
          // XR wall_face plane: local +Y points INTO the room, so push strictly toward +Y interior!
          _obbPushLocal.set(0, hy + radius - _obbLocalPt.y, 0);
        } else if (py <= px && py <= pz && !box.isWall) {
          _obbPushLocal.set(0, (_obbLocalPt.y >= 0 ? 1 : -1) * (py + radius), 0);
        } else if (px <= pz) {
          _obbPushLocal.set((_obbLocalPt.x >= 0 ? 1 : -1) * (px + radius), 0, 0);
        } else {
          _obbPushLocal.set(0, 0, (_obbLocalPt.z >= 0 ? 1 : -1) * (pz + radius));
        }
      }

      _obbPushLocal.applyQuaternion(box.quat);
      outPush.add(_obbPushLocal);
      pushed = true;
    }

    return pushed;
  }

  private applyExternalAndSelfPush(
    inst: PhysicsCharacterInstance,
    allInstances: PhysicsCharacterInstance[],
    handProbes: HandPushProbe[] | undefined,
    delta: number,
    elapsed: number
  ): number {
    const s = inst.scale;
    const sb = inst.softBodyState;
    sb.handBoobPushL.set(0, 0, 0);
    sb.handBoobPushR.set(0, 0, 0);
    sb.handButtPush.set(0, 0, 0);
    sb.handHairPush.set(0, 0, 0);

    let softBoost = 0;

    // 1) Collect active interaction points (non-grabbing hand probes + grabbing hands)
    const probes = handProbes ?? [];

    // Soft-tissue & hair controller/hand brush detection (active in BOTH awake & sleep modes!)
    if (probes.length > 0 || this.activeGrabs.size > 0) {
      const chestB = inst.bodies.torso;
      const pelvisB = inst.bodies.pelvis;
      const headB = inst.bodies.head;
      const qChest = _sbStepChestQ.set(
        chestB.quaternion.x,
        chestB.quaternion.y,
        chestB.quaternion.z,
        chestB.quaternion.w
      );
      _tmpFwdW.copy(inst.avatarForward).applyQuaternion(qChest).normalize();
      _tmpRightW.copy(inst.avatarRight).applyQuaternion(qChest).normalize();
      _tmpUpW.copy(THREE.Object3D.DEFAULT_UP).applyQuaternion(qChest).normalize();

      const boobFwd = (0.088 + 0.022 * inst.boobSizeScale) * s;
      const boobSide = 0.068 * s;
      const boobUp = 0.022 * s;
      const boobHitR = (0.085 + 0.024 * inst.boobSizeScale) * s;

      // Left Breast center
      _sbLTTop
        .set(chestB.position.x, chestB.position.y, chestB.position.z)
        .addScaledVector(_tmpFwdW, boobFwd)
        .addScaledVector(_tmpRightW, -boobSide)
        .addScaledVector(_tmpUpW, boobUp);
      // Right Breast center
      _sbRTTop
        .set(chestB.position.x, chestB.position.y, chestB.position.z)
        .addScaledVector(_tmpFwdW, boobFwd)
        .addScaledVector(_tmpRightW, boobSide)
        .addScaledVector(_tmpUpW, boobUp);

      // Butt/Glutes center
      const qPel = _sbStepPelvisQ.set(
        pelvisB.quaternion.x,
        pelvisB.quaternion.y,
        pelvisB.quaternion.z,
        pelvisB.quaternion.w
      );
      _torsoFwdW.copy(inst.avatarForward).applyQuaternion(qPel).normalize();
      _sbLTBot
        .set(pelvisB.position.x, pelvisB.position.y, pelvisB.position.z)
        .addScaledVector(_torsoFwdW, -0.095 * s);

      // Head/Hair center
      _sbRTBot.set(headB.position.x, headB.position.y + 0.03 * s, headB.position.z);

      const applyTouchToSoft = (pt: THREE.Vector3, vel: THREE.Vector3 | null, pr: number) => {
        const dL = pt.distanceTo(_sbLTTop);
        const effBoobR = boobHitR + pr;
        if (dL < effBoobR) {
          const w = (effBoobR - dL) / effBoobR;
          _pushOtherA.subVectors(_sbLTTop, pt);
          if (_pushOtherA.lengthSq() > 1e-6) _pushOtherA.normalize();
          else _pushOtherA.copy(_tmpFwdW).negate();
          sb.handBoobPushL.addScaledVector(_pushOtherA, w * 0.045 * s);
          if (vel) sb.handBoobPushL.addScaledVector(vel, w * 0.012);
          softBoost = Math.max(softBoost, w);
        }

        const dR = pt.distanceTo(_sbRTTop);
        if (dR < effBoobR) {
          const w = (effBoobR - dR) / effBoobR;
          _pushOtherA.subVectors(_sbRTTop, pt);
          if (_pushOtherA.lengthSq() > 1e-6) _pushOtherA.normalize();
          else _pushOtherA.copy(_tmpFwdW).negate();
          sb.handBoobPushR.addScaledVector(_pushOtherA, w * 0.045 * s);
          if (vel) sb.handBoobPushR.addScaledVector(vel, w * 0.012);
          softBoost = Math.max(softBoost, w);
        }

        const effButtR = 0.125 * s + pr;
        const dB = pt.distanceTo(_sbLTBot);
        if (dB < effButtR) {
          const w = (effButtR - dB) / effButtR;
          _pushOtherA.subVectors(_sbLTBot, pt);
          if (_pushOtherA.lengthSq() > 1e-6) _pushOtherA.normalize();
          else _pushOtherA.copy(_torsoFwdW);
          sb.handButtPush.addScaledVector(_pushOtherA, w * 0.04 * s);
          if (vel) sb.handButtPush.addScaledVector(vel, w * 0.01);
          softBoost = Math.max(softBoost, w);
        }

        const effHairR = 0.165 * s + pr;
        const dH = pt.distanceTo(_sbRTBot);
        if (dH < effHairR) {
          const w = (effHairR - dH) / effHairR;
          _pushOtherA.subVectors(_sbRTBot, pt);
          if (_pushOtherA.lengthSq() > 1e-6) _pushOtherA.normalize();
          else _pushOtherA.set(0, 1, 0);
          sb.handHairPush.addScaledVector(_pushOtherA, w * 0.055 * s);
          if (vel) sb.handHairPush.addScaledVector(vel, w * 0.015);
          softBoost = Math.max(softBoost, w * 0.9);
        }
      };

      for (let i = 0; i < probes.length; i++) {
        applyTouchToSoft(probes[i].pos, probes[i].vel, probes[i].radius);
      }
      this.activeGrabs.forEach((g) => {
        applyTouchToSoft(g.targetPos, null, 0.055);
      });
    }

    // 2) Sleep mode: controller push wakes & imparts velocity/gravity fall cleanly
    if (inst.mode === 'sleep') {
      if (probes.length === 0) return softBoost;
      let anyWoken = false;
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const pk = ALL_PART_KEYS[p];
        const b = inst.bodies[pk];
        if (b.type !== CANNON.Body.DYNAMIC) continue;
        const partR = inst.partCapsuleRadius[pk] * s;
        this.getPartWorldSegment(inst, pk, _segA, _segB);

        for (let hi = 0; hi < probes.length; hi++) {
          const probe = probes[hi];
          closestPointOnSegment(probe.pos, _segA, _segB, _segClosest);
          const dist = probe.pos.distanceTo(_segClosest);
          const effR = partR + probe.radius + 0.012 * s;
          if (dist < effR) {
            const pen = effR - dist;
            if (dist > 1e-5) {
              _pushOtherA.subVectors(_segClosest, probe.pos).divideScalar(dist);
            } else if (probe.vel.lengthSq() > 1e-4) {
              _pushOtherA.copy(probe.vel).normalize();
            } else {
              _pushOtherA.set(0, 0.35, 0.94).normalize();
            }

            if (!anyWoken) {
              anyWoken = true;
              inst.pushWakeUntil = elapsed + 0.85;
              inst.grabReaction = Math.max(inst.grabReaction, 0.72);
              for (let k = 0; k < ALL_PART_KEYS.length; k++) {
                const wb = inst.bodies[ALL_PART_KEYS[k]];
                if (wb.type === CANNON.Body.DYNAMIC) wb.wakeUp();
              }
            }

            const pushMag = Math.min(0.045, pen * 0.45);
            const surfY = this.getSurfaceHeightUnder(b.position.x, b.position.y, b.position.z);
            b.position.set(
              b.position.x + _pushOtherA.x * pushMag,
              Math.max(Math.max(0.04, surfY + 0.016), b.position.y + _pushOtherA.y * pushMag),
              b.position.z + _pushOtherA.z * pushMag
            );

            const imp = Math.min(3.6, 0.48 + pen * 18.0);
            b.velocity.x = THREE.MathUtils.clamp(
              b.velocity.x * 0.7 + _pushOtherA.x * imp + probe.vel.x * 0.72,
              -3.8,
              3.8
            );
            b.velocity.y = THREE.MathUtils.clamp(
              b.velocity.y * 0.7 + _pushOtherA.y * imp + probe.vel.y * 0.72,
              -3.8,
              3.8
            );
            b.velocity.z = THREE.MathUtils.clamp(
              b.velocity.z * 0.7 + _pushOtherA.z * imp + probe.vel.z * 0.72,
              -3.8,
              3.8
            );
            softBoost = Math.max(softBoost, Math.min(1, imp * 0.45));
          }
        }
      }
      return softBoost;
    }

    // 3) Awake Pose mode: push against handProbes, environment OBBs/floor, & other characters, then rubberband back!
    const maxDisp = 0.42 * s;
    const dt = Math.min(delta, 0.033);
    const surfMargin = 0.024 * s;
    const isPoseStanding = inst.mode === 'stand' || inst.mode === 'sit' || inst.mode === 'kneel';

    for (let p = 0; p < ALL_PART_KEYS.length; p++) {
      const pk = ALL_PART_KEYS[p];
      const off = inst.posePushOffsets[pk];
      this.getPartWorldSegment(inst, pk, _segA, _segB);
      // Recover un-pushed target world midpoint
      _pushTargetPart[pk].lerpVectors(_segA, _segB, 0.5).sub(off.disp);
    }

    for (let p = 0; p < ALL_PART_KEYS.length; p++) {
      const pk = ALL_PART_KEYS[p];
      const off = inst.posePushOffsets[pk];
      const partR = inst.partCapsuleRadius[pk] * s;
      const halfLen = inst.partCapsuleHalfLen[pk] * s;
      const unpushedMid = _pushTargetPart[pk];
      _pushForceAcc.set(0, 0, 0);

      // Approximate segment around unpushedMid using current bone axis
      this.getPartWorldSegment(inst, pk, _segA, _segB);
      _limbAim.subVectors(_segB, _segA);
      if (_limbAim.lengthSq() > 1e-6) {
        _limbAim.multiplyScalar(0.5);
      } else {
        _limbAim.set(0, halfLen, 0);
      }
      const uA = _segA.copy(unpushedMid).sub(_limbAim);
      const uB = _segB.copy(unpushedMid).add(_limbAim);

      // (a) Controller hand probes
      for (let hi = 0; hi < probes.length; hi++) {
        const probe = probes[hi];
        closestPointOnSegment(probe.pos, uA, uB, _segClosest);
        const dist = probe.pos.distanceTo(_segClosest);
        const effR = partR + probe.radius + 0.016 * s;
        if (dist < effR) {
          const pen = effR - dist;
          if (dist > 1e-5) {
            _pushOtherA.subVectors(_segClosest, probe.pos).divideScalar(dist);
          } else if (probe.vel.lengthSq() > 1e-4) {
            _pushOtherA.copy(probe.vel).normalize();
          } else {
            _pushOtherA.copy(inst.avatarForward).applyQuaternion(inst.poseRootQuat);
          }
          _pushForceAcc.addScaledVector(_pushOtherA, pen * 1.18 + Math.min(0.06, probe.vel.length() * 0.018));
          inst.grabReaction = Math.max(inst.grabReaction, 0.72);
          softBoost = Math.max(softBoost, Math.min(1, pen * 14));
        }
      }

      // (b) Environment surfaces & walls (improved collision distance!)
      // Check midpoint and distal tip uB against floor + OBB furniture/walls
      // Skip downward feet push in standing/sitting poses when only resting cleanly on floor
      if (pk !== 'pelvis') {
        if (this.computeEnvBoxPush(unpushedMid, partR + surfMargin, _obbPushW)) {
          if (isPoseStanding && (pk === 'leftShin' || pk === 'rightShin') && _obbPushW.y > 0) {
            _obbPushW.y = Math.max(0, _obbPushW.y - 0.045 * s);
          }
          _pushForceAcc.add(_obbPushW);
        }
        if (pk === 'leftLowerArm' || pk === 'rightLowerArm' || pk === 'head' || pk === 'leftShin' || pk === 'rightShin') {
          if (this.computeEnvBoxPush(uB, partR * 0.85 + surfMargin, _obbPushW)) {
            if (isPoseStanding && (pk === 'leftShin' || pk === 'rightShin') && _obbPushW.y > 0) {
              _obbPushW.y = Math.max(0, _obbPushW.y - 0.055 * s);
            }
            _pushForceAcc.addScaledVector(_obbPushW, 0.85);
          }
        }
      }

      // (c) Other characters' capsules (soft mutual collision push)
      for (let oi = 0; oi < allInstances.length; oi++) {
        const other = allInstances[oi];
        if (other === inst) continue;
        const otherScale = other.scale;
        for (let op = 0; op < ALL_PART_KEYS.length; op++) {
          const opk = ALL_PART_KEYS[op];
          this.getPartWorldSegment(other, opk, _pushOtherA, _pushOtherB);
          closestPointOnSegment(unpushedMid, _pushOtherA, _pushOtherB, _pushOtherClosest);
          const dist = unpushedMid.distanceTo(_pushOtherClosest);
          const minDist = partR + other.partCapsuleRadius[opk] * otherScale + 0.016 * s;
          if (dist < minDist) {
            const pen = minDist - dist;
            if (dist > 1e-5) {
              _obbPushW.subVectors(unpushedMid, _pushOtherClosest).divideScalar(dist);
            } else {
              _obbPushW.set(1, 0, 0);
            }
            _pushForceAcc.addScaledVector(_obbPushW, pen * 0.55);
          }
        }
      }

      if (_pushForceAcc.lengthSq() > maxDisp * maxDisp) {
        _pushForceAcc.normalize().multiplyScalar(maxDisp);
      }

      // Underdamped rubberband spring integration (snaps back smoothly with subtle overshoot!)
      if (dt > 0.0001) {
        if (
          _pushForceAcc.lengthSq() > 1e-6 ||
          off.disp.lengthSq() > 1e-6 ||
          off.vel.lengthSq() > 1e-5
        ) {
          _obbPushW
            .subVectors(_pushForceAcc, off.disp)
            .multiplyScalar(92.0)
            .addScaledVector(off.vel, -10.4);
          off.vel.addScaledVector(_obbPushW, dt);
          if (off.vel.lengthSq() > 36) off.vel.normalize().multiplyScalar(6.0);
          off.disp.addScaledVector(off.vel, dt);
          if (off.disp.lengthSq() > maxDisp * maxDisp) {
            off.disp.normalize().multiplyScalar(maxDisp);
          }
        } else {
          off.disp.set(0, 0, 0);
          off.vel.set(0, 0, 0);
        }
      }
    }

    return softBoost;
  }

  private resolvePoseEnvironmentCollisions(
    inst: PhysicsCharacterInstance,
    delta: number,
    holdingRoot: boolean
  ): number {
    const pelvis = inst.bodies.pelvis;
    const minOffset = this.getPoseFloorOffset(inst);

    // Always clamp horizontally & push pelvis out from solid walls even while dragging moveRing!
    this.clampHorizontalInPlace(pelvis.position, 0.34 * inst.scale, this.currentTheme);
    if (
      this.computeEnvBoxPush(
        _tmpVec.set(pelvis.position.x, pelvis.position.y, pelvis.position.z),
        0.24 * inst.scale,
        _obbPushW,
        true
      )
    ) {
      pelvis.position.x += _obbPushW.x;
      pelvis.position.z += _obbPushW.z;
    }

    // Push pelvis away from solid furniture sides when moved against objects
    if (
      !holdingRoot &&
      this.computeEnvBoxPush(
        _tmpVec.set(pelvis.position.x, pelvis.position.y, pelvis.position.z),
        0.16 * inst.scale + 0.025 * inst.scale,
        _obbPushW
      )
    ) {
      pelvis.position.x += _obbPushW.x * 0.45;
      pelvis.position.z += _obbPushW.z * 0.45;
    }

    const surfaceY = this.getSurfaceHeightUnder(pelvis.position.x, pelvis.position.y, pelvis.position.z);
    const targetLandY = surfaceY + minOffset;
    if (inst.poseDropping && !holdingRoot) {
      inst.poseDropVelY = Math.max(-7.5, inst.poseDropVelY - 9.81 * delta);
      pelvis.position.y += inst.poseDropVelY * delta;
      if (pelvis.position.y <= targetLandY) {
        pelvis.position.y = targetLandY;
        inst.poseDropping = false;
        inst.poseDropVelY = 0;
      }
    } else if (!holdingRoot && pelvis.position.y < targetLandY - 0.008) {
      // Smoothly climb onto furniture/bed surfaces instead of clipping through mattresses
      pelvis.position.y = Math.min(targetLandY, pelvis.position.y + Math.max(0.02, delta * 3.8));
    } else if (pelvis.position.y < Math.max(0.04, surfaceY + 0.04)) {
      pelvis.position.y = Math.max(0.04, surfaceY + 0.04);
    }

    return surfaceY;
  }

  public step(
    delta: number,
    elapsed: number,
    instances: PhysicsCharacterInstance[],
    playerHeadPos?: THREE.Vector3,
    handProbes?: HandPushProbe[]
  ): void {
    _sleepHoldInsts.clear();

    // 1) Process active grabs cleanly BEFORE physics integration
    this.activeGrabs.forEach((grab) => {
      const inst = grab.instance;

      let rotDeltaQ: THREE.Quaternion | null = null;
      if (grab.hasCtrlQuat) {
        _tmpInvParentQ.copy(grab.startCtrlQuat).invert();
        _tmpDeltaQuat.copy(grab.currentCtrlQuat).multiply(_tmpInvParentQ);
        if (2 * Math.acos(Math.min(1, Math.abs(_tmpDeltaQuat.w))) > 0.015) {
          rotDeltaQ = _tmpDeltaQuat;
        }
      }

      if (grab.partKey === 'moveRing') {
        const pelvis = inst.bodies.pelvis;
        const desiredX = grab.targetPos.x - grab.offset.x;
        const desiredY = THREE.MathUtils.clamp(grab.targetPos.y - grab.offset.y, 0.04, 2.25);
        const desiredZ = grab.targetPos.z - grab.offset.z;
        const clampedXZ = { x: desiredX, z: desiredZ };
        this.clampHorizontalInPlace(clampedXZ, 0.34 * inst.scale, this.currentTheme);
        if (
          this.computeEnvBoxPush(
            _tmpVec.set(clampedXZ.x, Math.max(0.5, desiredY), clampedXZ.z),
            0.28 * inst.scale,
            _obbPushW,
            true
          )
        ) {
          clampedXZ.x += _obbPushW.x;
          clampedXZ.z += _obbPushW.z;
        }

        if (inst.mode === 'sleep') {
          _sleepHoldInsts.add(inst);
          const dx = clampedXZ.x - pelvis.position.x;
          const dy = desiredY - pelvis.position.y;
          const dz = clampedXZ.z - pelvis.position.z;
          for (let p = 0; p < ALL_PART_KEYS.length; p++) {
            const pk = ALL_PART_KEYS[p];
            const pb = inst.bodies[pk];
            pb.position.x += dx;
            pb.position.y = Math.max(0.04, pb.position.y + dy);
            pb.position.z += dz;
            this.clampHorizontalInPlace(pb.position, 0.16 * inst.scale, this.currentTheme);
            pb.velocity.set(0, 0, 0);
            pb.angularVelocity.set(0, 0, 0);
            pb.wakeUp();
            if (pb.type === CANNON.Body.DYNAMIC) {
              _cannonLiftVec.set(0, pb.mass * 9.81, 0);
              pb.applyForce(_cannonLiftVec, _cannonZeroVec);
            }
            if (inst.pinnedParts.has(pk)) {
              inst.pinnedAnchors[pk] = new THREE.Vector3(pb.position.x, pb.position.y, pb.position.z);
            }
          }
          if (rotDeltaQ) {
            _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat).normalize();
            _tmpInvParentQ.set(
              pelvis.quaternion.x,
              pelvis.quaternion.y,
              pelvis.quaternion.z,
              pelvis.quaternion.w
            ).invert();
            _tmpQuat.multiply(_tmpInvParentQ).normalize();
            if (2 * Math.acos(Math.min(1, Math.abs(_tmpQuat.w))) > 0.002) {
              const px = pelvis.position.x;
              const py = pelvis.position.y;
              const pz = pelvis.position.z;
              for (let p = 0; p < ALL_PART_KEYS.length; p++) {
                const pk = ALL_PART_KEYS[p];
                const pb = inst.bodies[pk];
                _tmpVec.set(pb.position.x - px, pb.position.y - py, pb.position.z - pz);
                _tmpVec.applyQuaternion(_tmpQuat);
                pb.position.set(px + _tmpVec.x, Math.max(0.04, py + _tmpVec.y), pz + _tmpVec.z);
                this.clampHorizontalInPlace(pb.position, 0.16 * inst.scale, this.currentTheme);
                _tmpThrustQuat.set(pb.quaternion.x, pb.quaternion.y, pb.quaternion.z, pb.quaternion.w);
                _tmpThrustQuat.premultiply(_tmpQuat).normalize();
                pb.quaternion.set(_tmpThrustQuat.x, _tmpThrustQuat.y, _tmpThrustQuat.z, _tmpThrustQuat.w);
                if (inst.pinnedParts.has(pk)) {
                  inst.pinnedAnchors[pk] = new THREE.Vector3(pb.position.x, pb.position.y, pb.position.z);
                }
              }
            }
          }
        } else {
          pelvis.position.set(clampedXZ.x, desiredY, clampedXZ.z);
          pelvis.velocity.set(0, 0, 0);
          pelvis.angularVelocity.set(0, 0, 0);
          if (rotDeltaQ) {
            _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat).normalize();
            inst.poseRootQuat.copy(_tmpQuat);
            pelvis.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
          }
        }
        grab.prevBodyPos.set(pelvis.position.x, pelvis.position.y, pelvis.position.z);
        return;
      }

      const heldKey = grab.partKey;
      const b = inst.bodies[heldKey];
      const desiredX = grab.targetPos.x - grab.offset.x;
      const desiredY = Math.max(0.04, grab.targetPos.y - grab.offset.y);
      const desiredZ = grab.targetPos.z - grab.offset.z;

      if (inst.mode !== 'sleep' && heldKey !== 'pelvis') {
        // Pose Mode Limb/Head/Torso Dragging: aim directly at grab.targetPos so every part moves freely!
        this.applyPoseLimbAim(
          inst,
          heldKey,
          grab.targetPos,
          rotDeltaQ,
          grab.startPartQuat
        );
        grab.prevBodyPos.copy(grab.targetPos);
        return;
      }

      if (inst.mode !== 'sleep' && heldKey === 'pelvis') {
        const clampedXZ = { x: desiredX, z: desiredZ };
        this.clampHorizontalInPlace(clampedXZ, 0.24 * inst.scale, this.currentTheme);
        b.position.set(clampedXZ.x, desiredY, clampedXZ.z);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
        if (rotDeltaQ) {
          _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat).normalize();
          inst.poseRootQuat.copy(_tmpQuat);
          b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
        }
        grab.prevBodyPos.set(b.position.x, b.position.y, b.position.z);
        return;
      }

      if (grab.wasPinMode || this.grabBehavior === 'pin') {
        b.position.set(desiredX, desiredY, desiredZ);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);

        if (rotDeltaQ) {
          _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat).normalize();
          b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
        }

        if (inst.mode === 'sleep') {
          inst.pinnedAnchors[heldKey] = new THREE.Vector3(desiredX, desiredY, desiredZ);
        }
        grab.prevBodyPos.set(desiredX, desiredY, desiredZ);
      } else {
        // Sleep Physics Grab Mode: smooth PD velocity + gravity lift + 3D orientation tracking
        const liftMult =
          heldKey === 'pelvis' || heldKey === 'torso' ? 1.5 : 1.1;
        _cannonLiftVec.set(0, b.mass * 9.81 * liftMult, 0);
        b.applyForce(_cannonLiftVec, _cannonZeroVec);
        const vx = THREE.MathUtils.clamp((desiredX - b.position.x) * 14, -5.5, 5.5);
        const vy = THREE.MathUtils.clamp((desiredY - b.position.y) * 14, -5.5, 5.5);
        const vz = THREE.MathUtils.clamp((desiredZ - b.position.z) * 14, -5.5, 5.5);
        b.velocity.set(vx, vy, vz);

        if (rotDeltaQ) {
          _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat);
          _tmpInvParentQ.set(
            b.quaternion.x,
            b.quaternion.y,
            b.quaternion.z,
            b.quaternion.w
          ).invert();
          _tmpQuat.multiply(_tmpInvParentQ);
          if (_tmpQuat.w < 0) _tmpQuat.set(-_tmpQuat.x, -_tmpQuat.y, -_tmpQuat.z, -_tmpQuat.w);
          const angle = 2 * Math.acos(Math.min(1, _tmpQuat.w));
          if (angle > 0.02) {
            const s = Math.sin(angle * 0.5);
            const k = (angle / Math.max(0.001, s)) * 8;
            b.angularVelocity.set(
              THREE.MathUtils.clamp(_tmpQuat.x * k, -6, 6),
              THREE.MathUtils.clamp(_tmpQuat.y * k, -6, 6),
              THREE.MathUtils.clamp(_tmpQuat.z * k, -6, 6)
            );
          } else {
            b.angularVelocity.scale(0.5, b.angularVelocity);
          }
        } else {
          b.angularVelocity.scale(0.6, b.angularVelocity);
        }
        b.wakeUp();
      }
    });

    // Enforce joint angular stops in velocity space BEFORE world.step() so PointToPointConstraint stays locked cleanly
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      if (inst.mode === 'sleep' && inst.constraintsAttached && inst.jointLimits.length > 0) {
        this.enforceRagdollJointLimits(inst);
      }
    }

    this.world.step(1 / 60, delta, 3);

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const b = inst.bodies[ALL_PART_KEYS[p]];
        if (!Number.isFinite(b.position.x + b.position.y + b.position.z)) {
          b.position.set(0, 0.9, -0.5);
          b.velocity.set(0, 0, 0);
        }
        if (!Number.isFinite(b.velocity.x + b.velocity.y + b.velocity.z)) {
          b.velocity.set(0, 0, 0);
        }
        if (!Number.isFinite(b.angularVelocity.x + b.angularVelocity.y + b.angularVelocity.z)) {
          b.angularVelocity.set(0, 0, 0);
        }
        const qLenSq =
          b.quaternion.x * b.quaternion.x +
          b.quaternion.y * b.quaternion.y +
          b.quaternion.z * b.quaternion.z +
          b.quaternion.w * b.quaternion.w;
        if (!Number.isFinite(qLenSq) || qLenSq < 1e-10) {
          b.quaternion.set(0, 0, 0, 1);
        }
      }
      if (inst.thrustEnabled) {
        inst.thrustPhase += delta * inst.thrustSpeed * Math.PI * 2 * 1.15;
      }
      const phase = inst.thrustPhase;
      // Snappy forward surge + smooth recovery wave with cascaded phase lag for fluid body motion
      const thrustWave = inst.thrustEnabled
        ? Math.sin(phase) + 0.24 * Math.sin(phase * 2 - 0.35)
        : 0;
      const thrustLag = inst.thrustEnabled
        ? Math.sin(phase - 0.42) + 0.22 * Math.sin((phase - 0.42) * 2 - 0.35)
        : 0;
      const thrustLag2 = inst.thrustEnabled
        ? Math.sin(phase - 0.78) + 0.18 * Math.sin((phase - 0.78) * 2 - 0.35)
        : 0;
      const thrust01 = inst.thrustEnabled
        ? THREE.MathUtils.clamp(0.5 + 0.45 * thrustWave, 0, 1)
        : 0;

      if (inst.mode === 'sleep') {
        // Orientation-adaptive fluid pelvic thrusting in sleep ragdoll mode (supports pinned limbs & pinned pelvis!)
        if (inst.thrustEnabled) {
          const pb = inst.bodies.pelvis;
          const isHoldingPelvis = Array.from(this.activeGrabs.values()).some(
            (g) => g.instance === inst && (g.partKey === 'pelvis' || g.partKey === 'moveRing')
          );
          _tmpQuat.set(pb.quaternion.x, pb.quaternion.y, pb.quaternion.z, pb.quaternion.w);
          _tmpFwdW.copy(inst.avatarForward).applyQuaternion(_tmpQuat).normalize();
          _tmpUpW.copy(THREE.Object3D.DEFAULT_UP).applyQuaternion(_tmpQuat).normalize();
          _tmpRightW.copy(inst.avatarRight).applyQuaternion(_tmpQuat).normalize();

          // Detect ragdoll posture (lying on back, face-down prone, on side, or upright) and adjust thrust direction
          if (_tmpFwdW.y > 0.38) {
            // Supine (on back): drive upward bridge & slight pelvic forward tilt
            _tmpThrustDir.set(0, 0.88, 0).addScaledVector(_tmpFwdW, 0.36).normalize();
          } else if (_tmpFwdW.y < -0.38) {
            // Prone (face-down): drive upward hip lift & rhythmic press down
            _tmpThrustDir.set(0, 0.86, 0).addScaledVector(_tmpUpW, -0.32).normalize();
          } else if (Math.abs(_tmpRightW.y) > 0.55) {
            // Side-lying: drive along body forward axis + slight lift
            _tmpThrustDir.copy(_tmpFwdW).multiplyScalar(0.92).addScaledVector(THREE.Object3D.DEFAULT_UP, 0.28).normalize();
          } else {
            // Upright / slumped sitting: drive forward along hips + slight lift
            _tmpThrustDir.copy(_tmpFwdW).multiplyScalar(0.94).addScaledVector(THREE.Object3D.DEFAULT_UP, 0.24).normalize();
          }

          if (!isHoldingPelvis) {
            if (pb.type === CANNON.Body.DYNAMIC) {
              const forceScale = 148 * inst.scale;
              const fAlong = thrustWave * forceScale;
              _cannonLiftVec.set(
                _tmpThrustDir.x * fAlong,
                Math.max(-forceScale * 0.45, _tmpThrustDir.y * fAlong + (thrust01 * 28 * inst.scale)),
                _tmpThrustDir.z * fAlong
              );
              pb.applyForce(_cannonLiftVec, _cannonZeroVec);
              pb.wakeUp();

              const tMag = thrustLag * 18 * inst.scale;
              _cannonTorqueVec.set(_tmpRightW.x * tMag, _tmpRightW.y * tMag, _tmpRightW.z * tMag);
              pb.applyTorque(_cannonTorqueVec);
            } else if (inst.pinnedParts.has('pelvis') && inst.pinnedAnchors.pelvis) {
              // If pelvis itself is pinned, smoothly oscillate kinematic pelvis around its anchor so unpinned parts react fluidly!
              const anc = inst.pinnedAnchors.pelvis;
              const amp = 0.055 * inst.scale;
              pb.position.set(
                anc.x + _tmpThrustDir.x * thrustWave * amp,
                Math.max(0.05, anc.y + _tmpThrustDir.y * thrust01 * amp),
                anc.z + _tmpThrustDir.z * thrustWave * amp
              );
              pb.velocity.set(0, 0, 0);
            }
          }

          // Fluid secondary counter-motion on unpinned torso & thighs
          const tb = inst.bodies.torso;
          if (tb.type === CANNON.Body.DYNAMIC) {
            const cTorso = -thrustLag * 48 * inst.scale;
            _cannonLiftVec.set(_tmpThrustDir.x * cTorso, _tmpThrustDir.y * cTorso * 0.5, _tmpThrustDir.z * cTorso);
            tb.applyForce(_cannonLiftVec, _cannonZeroVec);
            const tTorso = -thrustLag * 11 * inst.scale;
            _cannonTorqueVec.set(_tmpRightW.x * tTorso, _tmpRightW.y * tTorso, _tmpRightW.z * tTorso);
            tb.applyTorque(_cannonTorqueVec);
            tb.wakeUp();
          }
          const lThigh = inst.bodies.leftThigh;
          if (lThigh.type === CANNON.Body.DYNAMIC) {
            const cLeg = -thrustWave * 24 * inst.scale;
            _cannonLiftVec.set(_tmpThrustDir.x * cLeg, _tmpThrustDir.y * cLeg * 0.4, _tmpThrustDir.z * cLeg);
            lThigh.applyForce(_cannonLiftVec, _cannonZeroVec);
            lThigh.wakeUp();
          }
          const rThigh = inst.bodies.rightThigh;
          if (rThigh.type === CANNON.Body.DYNAMIC) {
            const cLeg = -thrustWave * 24 * inst.scale;
            _cannonLiftVec.set(_tmpThrustDir.x * cLeg, _tmpThrustDir.y * cLeg * 0.4, _tmpThrustDir.z * cLeg);
            rThigh.applyForce(_cannonLiftVec, _cannonZeroVec);
            rThigh.wakeUp();
          }
        }

        // Keep all ragdoll bodies inside room boundary (passthrough allows full physical room range)
        for (let p = 0; p < ALL_PART_KEYS.length; p++) {
          const b = inst.bodies[ALL_PART_KEYS[p]];
          if (this.clampHorizontalInPlace(b.position, 0.14 * inst.scale, this.currentTheme)) {
            b.velocity.x *= 0.15;
            b.velocity.z *= 0.15;
          }
        }

        const pelvis = inst.bodies.pelvis;
        if (inst.bones.hips) {
          inst.visualRoot.position.set(
            pelvis.position.x - inst.restHipsWorldPos.x * inst.scale,
            pelvis.position.y - inst.restHipsWorldPos.y * inst.scale,
            pelvis.position.z - inst.restHipsWorldPos.z * inst.scale
          );
          inst.visualRoot.quaternion.identity();
          if (inst.restHipsLocalPos) {
            inst.bones.hips.position.copy(inst.restHipsLocalPos);
          }
        } else {
          inst.visualRoot.position.set(
            pelvis.position.x,
            Math.max(0, pelvis.position.y - inst.pelvisOffsetFromFloor * inst.scale),
            pelvis.position.z
          );
          inst.visualRoot.quaternion.set(
            pelvis.quaternion.x,
            pelvis.quaternion.y,
            pelvis.quaternion.z,
            pelvis.quaternion.w
          );
        }
        inst.visualRoot.updateMatrixWorld(true);

        const driveBone = (
          partKey: RagdollPartKey,
          bone: THREE.Object3D | null,
          updateDescendants = false
        ) => {
          if (!bone) return;
          const b = inst.bodies[partKey];
          const restW = inst.restWorldQuats[partKey];
          if (!restW) return;

          // Minimal constraints in ragdoll sleep mode: gravity + collisions drive natural calm draping
          _tmpQuat.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
          _tmpQuat.multiply(restW);

          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            bone.quaternion.copy(_tmpInvParentQ).multiply(_tmpQuat);
            if (updateDescendants) {
              bone.updateMatrixWorld(true);
            } else {
              bone.updateMatrix();
              bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
            }
          } else {
            bone.quaternion.copy(_tmpQuat);
            bone.updateMatrix();
            bone.matrixWorld.copy(bone.matrix);
          }
        };

        driveBone('pelvis', inst.bones.hips, true);
        driveBone('torso', inst.bones.spine ?? inst.bones.chest, true);
        driveBone('head', inst.bones.head, true);
        driveBone('leftUpperArm', inst.bones.leftUpperArm, true);
        driveBone('leftLowerArm', inst.bones.leftLowerArm, true);
        driveBone('rightUpperArm', inst.bones.rightUpperArm, true);
        driveBone('rightLowerArm', inst.bones.rightLowerArm, true);
        driveBone('leftThigh', inst.bones.leftUpperLeg, true);
        driveBone('leftShin', inst.bones.leftLowerLeg, true);
        driveBone('rightThigh', inst.bones.rightUpperLeg, true);
        driveBone('rightShin', inst.bones.rightLowerLeg, true);

        if (inst.clothBones.length > 0) {
          inst.visualRoot.updateMatrixWorld(true);
        }
      } else {
        const pelvis = inst.bodies.pelvis;
        // Pose-specific base torso angles (+pitch leans back, -pitch bends forward around avatarRight)
        const baseTorsoPitch =
          inst.mode === 'sit'
            ? 0.10
            : inst.mode === 'kneel'
              ? 0.06
              : inst.mode === 'all_fours'
                ? -1.20
                : inst.mode === 'recline'
                  ? 0.64
                  : inst.mode === 'lie_back'
                    ? 1.46
                    : -0.02;
        const baseChestCurve =
          inst.mode === 'sit'
            ? 0.07
            : inst.mode === 'kneel'
              ? 0.08
              : inst.mode === 'all_fours'
                ? -0.22
                : inst.mode === 'recline'
                  ? 0.16
                  : inst.mode === 'lie_back'
                    ? 0.08
                    : 0.05;

        const pelvisPinned = inst.pinnedParts.has('pelvis');
        const torsoPinned = inst.pinnedParts.has('torso');
        const headPinned = inst.pinnedParts.has('head');
        const holdingRoot = Array.from(this.activeGrabs.values()).some(
          (g) => g.instance === inst && (g.partKey === 'pelvis' || g.partKey === 'moveRing')
        );
        this.resolvePoseEnvironmentCollisions(inst, delta, holdingRoot);

        pelvis.velocity.set(0, 0, 0);
        pelvis.angularVelocity.set(0, 0, 0);
        pelvis.quaternion.set(
          inst.poseRootQuat.x,
          inst.poseRootQuat.y,
          inst.poseRootQuat.z,
          inst.poseRootQuat.w
        );

        // Compute current torso orientation delta so thrust ALWAYS aligns cleanly with the pose direction!
        if (inst.posedQuats.torso) {
          _torsoDeltaQ.copy(inst.posedQuats.torso);
        } else {
          _tmpAxis.copy(inst.avatarRight);
          _torsoDeltaQ.setFromAxisAngle(_tmpAxis, baseTorsoPitch + baseChestCurve * 0.5);
        }
        _torsoFwdW.copy(inst.avatarForward).applyQuaternion(_torsoDeltaQ).normalize();
        _torsoUpW.copy(THREE.Object3D.DEFAULT_UP).applyQuaternion(_torsoDeltaQ).normalize();

        // Determine pose-aligned thrust vector in character root space
        _thrustOffsetRoot.set(0, 0, 0);
        if (inst.thrustEnabled && !pelvisPinned) {
          const s = inst.scale;
          if (_torsoUpW.y < 0.45 && _torsoFwdW.y < -0.35) {
            // Forward bent poses (e.g. All Fours): drive along the bent pelvis-to-chest line forward + subtle lift
            _tmpThrustDir
              .copy(_torsoUpW)
              .multiplyScalar(0.68)
              .addScaledVector(inst.avatarForward, 0.72)
              .normalize();
            _thrustOffsetRoot
              .addScaledVector(_tmpThrustDir, thrustWave * 0.082 * s)
              .addScaledVector(_torsoFwdW, -thrustLag * 0.015 * s);
          } else {
            // Upright, Kneeling, Sitting, Reclining, and Supine poses: thrust along actual anterior pelvis/torso forward axis
            const amp =
              inst.mode === 'lie_back'
                ? 0.072
                : inst.mode === 'recline'
                  ? 0.068
                  : inst.mode === 'sit'
                    ? 0.058
                    : 0.074;
            _tmpThrustDir
              .copy(_torsoFwdW)
              .multiplyScalar(0.96)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, inst.mode === 'stand' ? 0.06 : 0.14)
              .normalize();
            _thrustOffsetRoot
              .addScaledVector(_tmpThrustDir, thrustWave * amp * s)
              .addScaledVector(_torsoUpW, thrustLag * 0.010 * s);
          }
        }
        _thrustOffsetW.copy(_thrustOffsetRoot).applyQuaternion(inst.poseRootQuat);

        // Pivot visualRoot cleanly around the pelvis/hips core + elastic push deflection
        const pelDisp = inst.posePushOffsets.pelvis.disp;
        _tmpVec
          .copy(inst.restHipsWorldPos)
          .multiplyScalar(inst.scale)
          .applyQuaternion(inst.poseRootQuat);
        inst.visualRoot.position.set(
          pelvis.position.x - _tmpVec.x + _thrustOffsetW.x + pelDisp.x,
          Math.max(0.02, pelvis.position.y - _tmpVec.y + _thrustOffsetW.y + pelDisp.y),
          pelvis.position.z - _tmpVec.z + _thrustOffsetW.z + pelDisp.z
        );
        inst.visualRoot.quaternion.copy(inst.poseRootQuat);

        if (inst.bones.hips && inst.restHipsLocalPos) {
          inst.bones.hips.position.copy(inst.restHipsLocalPos);
        }

        inst.visualRoot.updateMatrixWorld(true);
        _tmpRootQuat.copy(inst.visualRoot.quaternion);
        const lerpAlpha = Math.min(1, delta * 11.5);

        const poseBoneWorld = (
          bone: THREE.Object3D | null,
          partKey: RagdollPartKey,
          deltaRootQ: THREE.Quaternion,
          updateDescendants = false
        ) => {
          if (!bone) return;
          const restW = inst.restWorldQuats[partKey];
          if (!restW) return;

          _tmpQuat.copy(_tmpRootQuat).multiply(deltaRootQ).multiply(restW);
          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _tmpQuat.premultiply(_tmpInvParentQ);
            bone.quaternion.slerp(_tmpQuat, lerpAlpha);
            if (updateDescendants) {
              bone.updateMatrixWorld(true);
            } else {
              bone.updateMatrix();
              bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
            }
          } else {
            bone.quaternion.slerp(_tmpQuat, lerpAlpha);
            bone.updateMatrix();
            bone.matrixWorld.copy(bone.matrix);
          }
        };

        // Helper for distal/secondary articulation bones (clavicles, neck, wrists, ankles)
        const poseExtraBone = (
          bone: THREE.Object3D | null,
          restLocalQ: THREE.Quaternion | null,
          pitchRad: number,
          yawRad: number,
          rollRad: number,
          updateDescendants = false
        ) => {
          if (!bone || !restLocalQ) return;
          _tmpQuat.identity();
          if (Math.abs(pitchRad) > 1e-4) {
            _tmpThrustQuat2.setFromAxisAngle(inst.avatarRight, pitchRad);
            _tmpQuat.premultiply(_tmpThrustQuat2);
          }
          if (Math.abs(yawRad) > 1e-4) {
            _tmpThrustQuat2.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, yawRad);
            _tmpQuat.premultiply(_tmpThrustQuat2);
          }
          if (Math.abs(rollRad) > 1e-4) {
            _tmpThrustQuat2.setFromAxisAngle(inst.avatarForward, rollRad);
            _tmpQuat.premultiply(_tmpThrustQuat2);
          }
          // Convert root-space delta rotation into bone-local delta on top of restLocalQ
          _tmpDeltaQuat.copy(_tmpRootQuat).multiply(_tmpQuat).multiply(_tmpInvParentQ.copy(_tmpRootQuat).invert());
          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _tmpQuat.copy(_tmpInvParentQ).multiply(_tmpDeltaQuat).multiply(_tmpParentWorldQ).multiply(restLocalQ);
          } else {
            _tmpQuat.copy(_tmpDeltaQuat).multiply(restLocalQ);
          }
          bone.quaternion.slerp(_tmpQuat, lerpAlpha);
          if (updateDescendants) {
            bone.updateMatrixWorld(true);
          } else {
            bone.updateMatrix();
            if (bone.parent) {
              bone.matrixWorld.multiplyMatrices(bone.parent.matrixWorld, bone.matrix);
            } else {
              bone.matrixWorld.copy(bone.matrix);
            }
          }
        };

        const computePushBendQuat = (
          dispW: THREE.Vector3,
          pivotDirRoot: THREE.Vector3,
          leverage: number,
          maxAngle: number,
          outQ: THREE.Quaternion
        ): boolean => {
          const dSq = dispW.lengthSq();
          if (dSq < 1e-6) {
            outQ.identity();
            return false;
          }
          _tmpInvParentQ.copy(_tmpRootQuat).invert();
          _tmpVecB.copy(dispW).applyQuaternion(_tmpInvParentQ);
          _tmpAxis.crossVectors(pivotDirRoot, _tmpVecB);
          if (_tmpAxis.lengthSq() < 1e-7) {
            outQ.identity();
            return false;
          }
          _tmpAxis.normalize();
          const ang = THREE.MathUtils.clamp(Math.sqrt(dSq) / Math.max(0.12, leverage * inst.scale), 0, maxAngle);
          outQ.setFromAxisAngle(_tmpAxis, ang);
          return true;
        };

        const breath = Math.sin(elapsed * 1.25 + i * 1.1);
        const sway = Math.sin(elapsed * 0.55 + i * 0.6);

        if (inst.thrustEnabled && !pelvisPinned) {
          const pelvicPitchAmp =
            inst.mode === 'all_fours' || inst.mode === 'lie_back'
              ? 0.22
              : inst.mode === 'sit' || inst.mode === 'recline'
                ? 0.19
                : 0.17;
          _tmpAxis.copy(inst.avatarRight);
          _tmpDeltaQuat.setFromAxisAngle(_tmpAxis, thrustWave * pelvicPitchAmp);
        } else {
          _tmpDeltaQuat.identity();
        }
        // Subtle hip weight shift when standing
        if (inst.mode === 'stand' && !pelvisPinned) {
          _tmpQuat.setFromAxisAngle(inst.avatarForward, 0.032 + sway * 0.012);
          _tmpDeltaQuat.premultiply(_tmpQuat);
        }
        poseBoneWorld(inst.bones.hips, 'pelvis', _tmpDeltaQuat, true);

        const thrustCounterTorso =
          inst.thrustEnabled && !torsoPinned
            ? -thrustLag * (inst.mode === 'all_fours' || inst.mode === 'lie_back' ? 0.13 : 0.11)
            : 0;

        if (inst.posedQuats.torso) {
          _tmpAxis.copy(inst.avatarRight);
          _tmpQuat.setFromAxisAngle(_tmpAxis, breath * 0.006 + thrustCounterTorso);
          _tmpDeltaQuat.copy(inst.posedQuats.torso).multiply(_tmpQuat);
        } else {
          _tmpAxis.copy(inst.avatarRight);
          _tmpDeltaQuat.setFromAxisAngle(
            _tmpAxis,
            baseTorsoPitch + breath * 0.007 + thrustCounterTorso
          );
          if (inst.mode !== 'all_fours' && inst.mode !== 'lie_back') {
            _tmpQuat.setFromAxisAngle(inst.avatarForward, sway * 0.008 - (inst.mode === 'stand' ? 0.025 : 0));
            _tmpDeltaQuat.premultiply(_tmpQuat);
          }
        }
        if (
          computePushBendQuat(
            inst.posePushOffsets.torso.disp,
            THREE.Object3D.DEFAULT_UP,
            0.34,
            0.68,
            _tmpThrustQuat
          )
        ) {
          _tmpDeltaQuat.premultiply(_tmpThrustQuat);
        }
        poseBoneWorld(inst.bones.spine ?? inst.bones.chest, 'torso', _tmpDeltaQuat, true);

        // Secondary chest curve across upper spine/chest when present so postures look fluid instead of single-hinge
        if (
          inst.bones.chest &&
          inst.bones.chest !== inst.bones.spine &&
          inst.restChestWorldQuat
        ) {
          _tmpAxis.copy(inst.avatarRight);
          const extraCurve = inst.posedQuats.torso ? 0 : baseChestCurve;
          _tmpQuat.setFromAxisAngle(
            _tmpAxis,
            extraCurve + breath * 0.008 + thrustCounterTorso * 0.45
          );
          const combinedChestDelta = _tmpDeltaQuat.clone().multiply(_tmpQuat);
          _tmpQuat.copy(_tmpRootQuat).multiply(combinedChestDelta).multiply(inst.restChestWorldQuat);
          if (inst.bones.chest.parent) {
            inst.bones.chest.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _tmpQuat.premultiply(_tmpInvParentQ);
          }
          inst.bones.chest.quaternion.slerp(_tmpQuat, lerpAlpha);
          inst.bones.chest.updateMatrixWorld(true);
        }

        // Clavicle articulation (relaxed posture drop or bracing shift)
        const shRoll =
          inst.mode === 'all_fours'
            ? 0.04
            : inst.mode === 'recline' || inst.mode === 'lie_back'
              ? -0.09
              : -0.05;
        const shYaw = inst.mode === 'all_fours' ? 0.10 : inst.mode === 'recline' ? -0.10 : 0.03;
        poseExtraBone(inst.bones.leftShoulder, inst.restShoulderLocalQuatL, 0, -shYaw, shRoll, true);
        poseExtraBone(inst.bones.rightShoulder, inst.restShoulderLocalQuatR, 0, shYaw, -shRoll, true);

        // Neck & Head look (when not overridden by lookAtPlayer gaze tracking right after limbs)
        const neckPitch =
          inst.mode === 'all_fours'
            ? 0.42
            : inst.mode === 'recline'
              ? -0.20
              : inst.mode === 'lie_back'
                ? -0.08
                : 0.0;
        poseExtraBone(inst.bones.neck, inst.restNeckLocalQuat, neckPitch, 0, 0, true);

        if (!inst.lookAtPlayer) {
          const baseHeadPitch =
            inst.mode === 'all_fours'
              ? 1.06
              : inst.mode === 'recline'
                ? -0.44
                : inst.mode === 'lie_back'
                  ? -0.18
                  : inst.mode === 'kneel'
                    ? -0.04
                    : 0.0;
          const headThrustBob = inst.thrustEnabled && !headPinned ? thrustLag2 * 0.058 : 0;
          if (inst.posedQuats.head) {
            _tmpAxis.copy(inst.avatarRight);
            _tmpQuat.setFromAxisAngle(_tmpAxis, breath * 0.005 + headThrustBob);
            _tmpDeltaQuat.copy(inst.posedQuats.head).multiply(_tmpQuat);
          } else {
            _tmpAxis.copy(inst.avatarRight);
            _tmpDeltaQuat.setFromAxisAngle(
              _tmpAxis,
              baseHeadPitch + breath * 0.008 + Math.sin(elapsed * 0.4 + 1.2) * 0.01 + headThrustBob
            );
            _tmpQuat.setFromAxisAngle(
              THREE.Object3D.DEFAULT_UP,
              Math.sin(elapsed * 0.5 + i) * 0.035
            );
            _tmpDeltaQuat.premultiply(_tmpQuat);
          }
          if (
            computePushBendQuat(
              inst.posePushOffsets.head.disp,
              THREE.Object3D.DEFAULT_UP,
              0.24,
              0.72,
              _tmpThrustQuat
            )
          ) {
            _tmpDeltaQuat.premultiply(_tmpThrustQuat);
          }
          poseBoneWorld(inst.bones.head, 'head', _tmpDeltaQuat, true);
        }

        const applyLimbSide = (
          side: -1 | 1, // -1 = left, +1 = right
          upperKey: RagdollPartKey,
          lowerKey: RagdollPartKey,
          upperBone: THREE.Object3D | null,
          lowerBone: THREE.Object3D | null,
          handBone: THREE.Object3D | null,
          restHandQ: THREE.Quaternion | null,
          restUpper: THREE.Vector3,
          restLower: THREE.Vector3,
          thighKey: RagdollPartKey,
          shinKey: RagdollPartKey,
          thighBone: THREE.Object3D | null,
          shinBone: THREE.Object3D | null,
          footBone: THREE.Object3D | null,
          restFootQ: THREE.Quaternion | null,
          restThigh: THREE.Vector3,
          restShin: THREE.Vector3
        ) => {
          const addThrustDirDelta = (
            dir: THREE.Vector3,
            angleRad: number,
            axis: THREE.Vector3
          ) => {
            if (Math.abs(angleRad) < 1e-5) return;
            _tmpThrustQuat2.setFromAxisAngle(axis, angleRad);
            dir.applyQuaternion(_tmpThrustQuat2).normalize();
          };

          const blendPushOffset = (
            dir: THREE.Vector3,
            primaryDispW: THREE.Vector3,
            childDispW: THREE.Vector3 | null,
            segLen: number,
            childWeight = 0.55
          ) => {
            const hasPrimary = primaryDispW.lengthSq() > 1e-6;
            const hasChild = childDispW && childDispW.lengthSq() > 1e-6;
            if (!hasPrimary && !hasChild) return;
            _tmpInvParentQ.copy(_tmpRootQuat).invert();
            _tmpVec.copy(dir).multiplyScalar(segLen);
            if (hasPrimary) {
              _tmpVecB.copy(primaryDispW).applyQuaternion(_tmpInvParentQ);
              _tmpVec.addScaledVector(_tmpVecB, 0.85);
            }
            if (childDispW && hasChild) {
              _tmpVecB.copy(childDispW).applyQuaternion(_tmpInvParentQ);
              _tmpVec.addScaledVector(_tmpVecB, childWeight);
            }
            if (_tmpVec.lengthSq() > 1e-5) {
              dir.copy(_tmpVec).normalize();
            }
          };

          // Upper Arm
          if (inst.posedDirs[upperKey]) {
            _tmpTargetDir.copy(inst.posedDirs[upperKey]!);
          } else if (inst.mode === 'all_fours') {
            _tmpTargetDir
              .set(0, -0.97, 0)
              .addScaledVector(inst.avatarForward, 0.10)
              .addScaledVector(inst.avatarRight, side * 0.09)
              .normalize();
          } else if (inst.mode === 'recline') {
            _tmpTargetDir
              .set(0, -0.68, 0)
              .addScaledVector(inst.avatarForward, -0.60)
              .addScaledVector(inst.avatarRight, side * 0.35)
              .normalize();
          } else if (inst.mode === 'lie_back') {
            // Arms sweep naturally down along hips/bed instead of overhead T-pose!
            _tmpTargetDir
              .set(0, -0.18, 0)
              .addScaledVector(inst.avatarForward, 0.92)
              .addScaledVector(inst.avatarRight, side * 0.24)
              .normalize();
          } else if (inst.mode === 'kneel') {
            _tmpTargetDir
              .set(0, -0.88, 0)
              .addScaledVector(inst.avatarForward, 0.18)
              .addScaledVector(inst.avatarRight, side * 0.22)
              .normalize();
          } else if (inst.mode === 'sit') {
            _tmpTargetDir
              .set(0, -0.90, 0)
              .addScaledVector(inst.avatarRight, side * (0.20 + breath * 0.004))
              .addScaledVector(inst.avatarForward, 0.18 + (side < 0 ? sway : -sway) * 0.008)
              .normalize();
          } else {
            _tmpTargetDir
              .set(0, -0.96, 0)
              .addScaledVector(inst.avatarRight, side * (0.14 + breath * 0.004))
              .addScaledVector(inst.avatarForward, 0.06 + (side < 0 ? 0.02 : -0.01) + (side < 0 ? sway : -sway) * 0.008)
              .normalize();
          }
          if (inst.thrustEnabled && !inst.pinnedParts.has(upperKey)) {
            const armAmp = inst.mode === 'all_fours' ? 0.06 : 0.044;
            addThrustDirDelta(_tmpTargetDir, thrustLag2 * armAmp, inst.avatarRight);
          }
          blendPushOffset(
            _tmpTargetDir,
            inst.posePushOffsets[upperKey].disp,
            inst.posePushOffsets[lowerKey].disp,
            Math.max(0.18, inst.partCapsuleHalfLen[upperKey] * 2 * inst.scale),
            0.6
          );
          _tmpDeltaQuat.setFromUnitVectors(restUpper, _tmpTargetDir);
          poseBoneWorld(upperBone, upperKey, _tmpDeltaQuat, true);

          // Forearm
          if (inst.posedDirs[lowerKey]) {
            _tmpTargetDir2.copy(inst.posedDirs[lowerKey]!);
          } else if (inst.mode === 'all_fours') {
            _tmpTargetDir2
              .set(0, -0.97, 0)
              .addScaledVector(inst.avatarForward, 0.14)
              .addScaledVector(inst.avatarRight, side * 0.04)
              .normalize();
          } else if (inst.mode === 'recline') {
            _tmpTargetDir2
              .set(0, -0.92, 0)
              .addScaledVector(inst.avatarForward, -0.26)
              .addScaledVector(inst.avatarRight, side * 0.08)
              .normalize();
          } else if (inst.mode === 'lie_back') {
            _tmpTargetDir2
              .set(0, -0.08, 0)
              .addScaledVector(inst.avatarForward, 0.96)
              .addScaledVector(inst.avatarRight, -side * 0.10)
              .normalize();
          } else if (inst.mode === 'kneel') {
            _tmpTargetDir2
              .set(0, -0.52, 0)
              .addScaledVector(inst.avatarForward, 0.74)
              .addScaledVector(inst.avatarRight, -side * 0.18)
              .normalize();
          } else if (inst.mode === 'sit') {
            _tmpTargetDir2
              .set(0, -0.50, 0)
              .addScaledVector(inst.avatarForward, 0.76 + breath * 0.006)
              .addScaledVector(inst.avatarRight, -side * 0.24)
              .normalize();
          } else {
            _tmpTargetDir2
              .set(0, -0.88, 0)
              .addScaledVector(inst.avatarForward, 0.28 + (side < 0 ? 0.03 : 0) + breath * 0.006)
              .addScaledVector(inst.avatarRight, -side * 0.06)
              .normalize();
          }
          if (inst.thrustEnabled && !inst.pinnedParts.has(lowerKey)) {
            addThrustDirDelta(_tmpTargetDir2, -thrustLag2 * 0.038, inst.avatarRight);
          }
          blendPushOffset(
            _tmpTargetDir2,
            inst.posePushOffsets[lowerKey].disp,
            null,
            Math.max(0.16, inst.partCapsuleHalfLen[lowerKey] * 2 * inst.scale)
          );
          _tmpDeltaQuat.setFromUnitVectors(restLower, _tmpTargetDir2);
          poseBoneWorld(lowerBone, lowerKey, _tmpDeltaQuat, true);

          // Wrist / Hand articulation
          const wristPitch =
            inst.mode === 'all_fours'
              ? 1.02
              : inst.mode === 'recline'
                ? 0.88
                : inst.mode === 'sit' || inst.mode === 'kneel'
                  ? 0.16
                  : 0.0;
          const wristRoll = inst.mode === 'lie_back' ? -side * 0.22 : 0;
          poseExtraBone(handBone, restHandQ, wristPitch, 0, wristRoll);

          // Thigh (counter-pivots cleanly around knees/hips during thrust unless pinned)
          if (inst.posedDirs[thighKey]) {
            _tmpTargetDir.copy(inst.posedDirs[thighKey]!);
          } else if (inst.mode === 'sit') {
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(0.94)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.16)
              .addScaledVector(inst.avatarRight, side * (side < 0 ? 0.19 : 0.17))
              .normalize();
          } else if (inst.mode === 'kneel') {
            _tmpTargetDir
              .set(0, -0.92, 0)
              .addScaledVector(inst.avatarForward, 0.20)
              .addScaledVector(inst.avatarRight, side * 0.17)
              .normalize();
          } else if (inst.mode === 'all_fours') {
            _tmpTargetDir
              .set(0, -0.95, 0)
              .addScaledVector(inst.avatarForward, -0.16)
              .addScaledVector(inst.avatarRight, side * 0.15)
              .normalize();
          } else if (inst.mode === 'recline') {
            // Subtle natural asymmetry: left knee slightly raised vs relaxed right leg
            const upAmt = side < 0 ? 0.34 : 0.16;
            const fwdAmt = side < 0 ? 0.88 : 0.94;
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(fwdAmt)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, upAmt)
              .addScaledVector(inst.avatarRight, side * (side < 0 ? 0.18 : 0.22))
              .normalize();
          } else if (inst.mode === 'lie_back') {
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(0.97)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, side < 0 ? 0.04 : -0.06)
              .addScaledVector(inst.avatarRight, side * 0.17)
              .normalize();
          } else {
            _tmpTargetDir
              .copy(restThigh)
              .addScaledVector(inst.avatarForward, side < 0 ? 0.035 : -0.025)
              .addScaledVector(inst.avatarRight, side * 0.045)
              .normalize();
          }
          if (inst.thrustEnabled && !inst.pinnedParts.has(thighKey)) {
            const thighAmp =
              inst.mode === 'kneel' || inst.mode === 'all_fours'
                ? 0.13
                : inst.mode === 'lie_back' || inst.mode === 'recline' || inst.mode === 'stand'
                  ? -0.095
                  : 0.06;
            addThrustDirDelta(_tmpTargetDir, thrustWave * thighAmp, inst.avatarRight);
          }
          blendPushOffset(
            _tmpTargetDir,
            inst.posePushOffsets[thighKey].disp,
            inst.posePushOffsets[shinKey].disp,
            Math.max(0.24, inst.partCapsuleHalfLen[thighKey] * 2 * inst.scale),
            0.55
          );
          _tmpDeltaQuat.setFromUnitVectors(restThigh, _tmpTargetDir);
          poseBoneWorld(thighBone, thighKey, _tmpDeltaQuat, true);

          // Shin (absorbs knee flex cleanly so feet/shins stay fluidly grounded during thrust)
          if (inst.posedDirs[shinKey]) {
            _tmpTargetDir.copy(inst.posedDirs[shinKey]!);
          } else if (inst.mode === 'sit') {
            _tmpTargetDir
              .set(0, -0.97, 0)
              .addScaledVector(inst.avatarForward, -0.14)
              .addScaledVector(inst.avatarRight, side * 0.05)
              .normalize();
          } else if (inst.mode === 'kneel') {
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(-0.96)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.20)
              .addScaledVector(inst.avatarRight, side * 0.06)
              .normalize();
          } else if (inst.mode === 'all_fours') {
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(-0.97)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.14)
              .addScaledVector(inst.avatarRight, side * 0.05)
              .normalize();
          } else if (inst.mode === 'recline') {
            const fwdAmt = side < 0 ? 0.62 : 0.86;
            const downAmt = side < 0 ? -0.76 : -0.46;
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(fwdAmt)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, downAmt)
              .addScaledVector(inst.avatarRight, side * 0.12)
              .normalize();
          } else if (inst.mode === 'lie_back') {
            _tmpTargetDir
              .copy(inst.avatarForward)
              .multiplyScalar(0.98)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, side < 0 ? -0.14 : -0.06)
              .addScaledVector(inst.avatarRight, side * 0.11)
              .normalize();
          } else {
            _tmpTargetDir
              .copy(restShin)
              .addScaledVector(inst.avatarForward, side < 0 ? 0.015 : -0.03)
              .addScaledVector(inst.avatarRight, side * 0.03)
              .normalize();
          }
          if (inst.thrustEnabled && !inst.pinnedParts.has(shinKey)) {
            const shinAmp =
              inst.mode === 'stand' || inst.mode === 'lie_back' || inst.mode === 'recline'
                ? 0.095
                : inst.mode === 'kneel' || inst.mode === 'all_fours'
                  ? -0.085
                  : -0.045;
            addThrustDirDelta(_tmpTargetDir, thrustLag * shinAmp, inst.avatarRight);
          }
          blendPushOffset(
            _tmpTargetDir,
            inst.posePushOffsets[shinKey].disp,
            null,
            Math.max(0.24, inst.partCapsuleHalfLen[shinKey] * 2 * inst.scale)
          );
          _tmpDeltaQuat.setFromUnitVectors(restShin, _tmpTargetDir);
          poseBoneWorld(shinBone, shinKey, _tmpDeltaQuat, true);

          // Ankle / Foot articulation (point toes in kneel/all_fours, relax feet in lie_back/recline)
          const footPitch =
            inst.mode === 'kneel' || inst.mode === 'all_fours'
              ? -0.76
              : inst.mode === 'lie_back'
                ? -0.38
                : inst.mode === 'recline'
                  ? (side < 0 ? 0.28 : -0.32)
                  : inst.mode === 'sit'
                    ? -0.14
                    : 0.0;
          const footYaw = inst.mode === 'stand' || inst.mode === 'lie_back' ? side * 0.08 : 0;
          poseExtraBone(footBone, restFootQ, footPitch, footYaw, 0);
        };

        applyLimbSide(
          -1,
          'leftUpperArm',
          'leftLowerArm',
          inst.bones.leftUpperArm,
          inst.bones.leftLowerArm,
          inst.bones.leftHand,
          inst.restHandLocalQuatL,
          inst.restArmDirL,
          inst.restForearmDirL,
          'leftThigh',
          'leftShin',
          inst.bones.leftUpperLeg,
          inst.bones.leftLowerLeg,
          inst.bones.leftFoot,
          inst.restFootLocalQuatL,
          inst.restThighDirL,
          inst.restShinDirL
        );
        applyLimbSide(
          1,
          'rightUpperArm',
          'rightLowerArm',
          inst.bones.rightUpperArm,
          inst.bones.rightLowerArm,
          inst.bones.rightHand,
          inst.restHandLocalQuatR,
          inst.restArmDirR,
          inst.restForearmDirR,
          'rightThigh',
          'rightShin',
          inst.bones.rightUpperLeg,
          inst.bones.rightLowerLeg,
          inst.bones.rightFoot,
          inst.restFootLocalQuatR,
          inst.restThighDirR,
          inst.restShinDirR
        );
      }

      // Optional Head-Follow Gaze: smoothly turn head to stare at the player (anatomically clamped!)
      const isGrabbingThisHead = Array.from(this.activeGrabs.values()).some(
        (g) => g.instance === inst && g.partKey === 'head'
      );
      if (inst.lookAtPlayer && playerHeadPos && inst.bones.head && !isGrabbingThisHead) {
        inst.visualRoot.updateMatrixWorld(true);
        const headBone = inst.bones.head;
        const torsoNode = inst.bones.chest ?? inst.bones.spine ?? inst.bones.hips;
        const restTorsoW = inst.restWorldQuats.torso ?? inst.restWorldQuats.pelvis;
        const restHeadW = inst.restWorldQuats.head;

        if (restHeadW) {
          headBone.getWorldPosition(_tmpVec);
          _tmpVecB.subVectors(playerHeadPos, _tmpVec);
          if (_tmpVecB.lengthSq() > 0.0025) {
            _tmpVecB.normalize();
            if (torsoNode && restTorsoW) {
              torsoNode.getWorldQuaternion(_tmpParentWorldQ);
              _tmpInvParentQ.copy(restTorsoW).invert();
              _tmpQuat.copy(_tmpParentWorldQ).multiply(_tmpInvParentQ);
            } else {
              _tmpQuat.copy(inst.visualRoot.quaternion);
            }
            _tmpRightW.copy(inst.avatarRight).applyQuaternion(_tmpQuat).normalize();
            _tmpUpW.copy(THREE.Object3D.DEFAULT_UP).applyQuaternion(_tmpQuat).normalize();
            _tmpFwdW.copy(inst.avatarForward).applyQuaternion(_tmpQuat).normalize();

            const dotR = _tmpVecB.dot(_tmpRightW);
            const dotU = _tmpVecB.dot(_tmpUpW);
            const dotF = _tmpVecB.dot(_tmpFwdW);
            const yaw = THREE.MathUtils.clamp(Math.atan2(dotR, dotF), -1.18, 1.18);
            const horiz = Math.hypot(dotR, dotF);
            const pitch = THREE.MathUtils.clamp(Math.atan2(dotU, horiz), -0.68, 0.72);

            _tmpTargetDir
              .set(0, 0, 0)
              .addScaledVector(_tmpFwdW, Math.cos(pitch) * Math.cos(yaw))
              .addScaledVector(_tmpRightW, Math.cos(pitch) * Math.sin(yaw))
              .addScaledVector(_tmpUpW, Math.sin(pitch))
              .normalize();

            _tmpNegFwd.copy(_tmpFwdW).negate();
            _lookMatRest.makeBasis(_tmpRightW, _tmpUpW, _tmpNegFwd);

            _tmpTargetDir2.crossVectors(_tmpTargetDir, _tmpUpW);
            if (_tmpTargetDir2.lengthSq() < 1e-4) {
              _tmpTargetDir2.copy(_tmpRightW);
            } else {
              _tmpTargetDir2.normalize();
            }
            _tmpAxis.crossVectors(_tmpTargetDir2, _tmpTargetDir).normalize();
            _tmpNegFwd.copy(_tmpTargetDir).negate();
            _lookMatTarget.makeBasis(_tmpTargetDir2, _tmpAxis, _tmpNegFwd);

            _lookMatRest.transpose();
            _lookMatTarget.multiply(_lookMatRest);
            _lookDeltaQ.setFromRotationMatrix(_lookMatTarget);

            _tmpDeltaQuat.copy(_lookDeltaQ).multiply(_tmpQuat).multiply(restHeadW);
            if (headBone.parent) {
              headBone.parent.getWorldQuaternion(_tmpParentWorldQ);
              _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
              _tmpDeltaQuat.premultiply(_tmpInvParentQ);
            }
            headBone.quaternion.slerp(_tmpDeltaQuat, Math.min(1, delta * 7.5));
            headBone.updateMatrixWorld(true);
          }
        }
      }

      if (inst.mode !== 'sleep') {
        // Sync kinematic limb collider midpoints & orientations cleanly to posed bones
        inst.visualRoot.updateMatrixWorld(true);
        const syncBodyToBone = (
          partKey: RagdollPartKey,
          bone: THREE.Object3D | null
        ) => {
          if (!bone) return;
          bone.getWorldPosition(_tmpVec);
          bone.getWorldQuaternion(_tmpQuat);
          const b = inst.bodies[partKey];
          const restW = inst.restWorldQuats[partKey];
          if (restW) {
            _tmpInvParentQ.copy(restW).invert();
            _tmpQuat.multiply(_tmpInvParentQ).normalize();
            b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
            if (partKey !== 'pelvis') {
              _tmpVecB
                .copy(inst.baseBoneToBodyOffset[partKey])
                .multiplyScalar(inst.scale)
                .applyQuaternion(_tmpQuat);
              b.position.set(_tmpVec.x + _tmpVecB.x, _tmpVec.y + _tmpVecB.y, _tmpVec.z + _tmpVecB.z);
              b.velocity.set(0, 0, 0);
            }
          } else if (partKey !== 'pelvis') {
            b.position.set(_tmpVec.x, _tmpVec.y, _tmpVec.z);
            b.velocity.set(0, 0, 0);
          }
        };
        syncBodyToBone('torso', inst.bones.spine ?? inst.bones.chest);
        syncBodyToBone('head', inst.bones.head);
        syncBodyToBone('leftUpperArm', inst.bones.leftUpperArm);
        syncBodyToBone('leftLowerArm', inst.bones.leftLowerArm);
        syncBodyToBone('rightUpperArm', inst.bones.rightUpperArm);
        syncBodyToBone('rightLowerArm', inst.bones.rightLowerArm);
        syncBodyToBone('leftThigh', inst.bones.leftUpperLeg);
        syncBodyToBone('leftShin', inst.bones.leftLowerLeg);
        syncBodyToBone('rightThigh', inst.bones.rightUpperLeg);
        syncBodyToBone('rightShin', inst.bones.rightLowerLeg);
      }

      // 2) Clamp velocities, enforce calm gravity-settled sleep state, & keep floor/wall safety net without fighting Cannon contacts
      const holdingThisSleep = _sleepHoldInsts.has(inst);
      let allDynamicSettled = !holdingThisSleep && !inst.thrustEnabled && elapsed > inst.pushWakeUntil;
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const pk = ALL_PART_KEYS[p];
        const b = inst.bodies[pk];
        if (b.type === CANNON.Body.DYNAMIC) {
          const speedSq = b.velocity.lengthSquared();
          const angSq = b.angularVelocity.lengthSquared();
          if (speedSq > 42.25) {
            b.velocity.scale(6.5 / Math.sqrt(speedSq), b.velocity);
          }
          if (angSq > 64) {
            b.angularVelocity.scale(8.0 / Math.sqrt(angSq), b.angularVelocity);
          }
          if (
            !holdingThisSleep &&
            !inst.thrustEnabled &&
            elapsed > inst.pushWakeUntil &&
            b.sleepState !== CANNON.Body.SLEEPING
          ) {
            // Only settle/sleep once gravity has landed the part calmly on a supporting surface
            if (speedSq < 0.06 && angSq < 0.30 && Math.abs(b.velocity.y) < 0.14) {
              b.velocity.scale(0.68, b.velocity);
              b.angularVelocity.scale(0.58, b.angularVelocity);
              if (speedSq >= 0.012 || angSq >= 0.05 || Math.abs(b.velocity.y) >= 0.06) {
                allDynamicSettled = false;
              }
            } else {
              allDynamicSettled = false;
            }
          }
          // Keep ragdoll parts inside room horizontal bounds and above y=0 floor plane
          this.clampHorizontalInPlace(b.position, 0.14 * inst.scale, this.currentTheme);
          const minFloorCenterY = (inst.baseBodyShapes[pk]?.radius ?? 0.04) * inst.scale * 0.45;
          if (b.position.y < minFloorCenterY) {
            b.position.y = minFloorCenterY;
            if (b.velocity.y < 0) b.velocity.y = 0;
          }
        }
      }
      if (inst.mode === 'sleep' && allDynamicSettled) {
        for (let p = 0; p < ALL_PART_KEYS.length; p++) {
          const b = inst.bodies[ALL_PART_KEYS[p]];
          if (b.type === CANNON.Body.DYNAMIC && b.sleepState !== CANNON.Body.SLEEPING) {
            b.velocity.set(0, 0, 0);
            b.angularVelocity.set(0, 0, 0);
            b.sleep();
          }
        }
      }

      // 2b) External controller push, object/surface pushout, & cross-character deflection
      const pushSoftBoost = this.applyExternalAndSelfPush(
        inst,
        instances,
        handProbes,
        delta,
        elapsed
      );

      // 3) Underdamped 2nd-order Spring Physics for Hair, Clothing, Boob & Ass Jiggle (reactive to movement & contact)
      let clothContactBoost = Math.max(inst.grabReaction * 0.45, pushSoftBoost);
      if (inst.clothBones.length > 0 && delta > 0.0001) {
        const dt = Math.min(delta, 0.033);
        const invDt = 1 / Math.max(0.004, dt);
        const subDt = dt * 0.5;
        if (inst.mode === 'sleep') {
          const pbq = inst.bodies.pelvis.quaternion;
          _tmpQuat.set(pbq.x, pbq.y, pbq.z, pbq.w);
          _tmpFwdW.copy(inst.avatarForward).applyQuaternion(_tmpQuat);
        } else {
          _tmpFwdW.copy(inst.avatarForward).applyQuaternion(inst.poseRootQuat);
        }
        const thrustImpulseB = inst.thrustEnabled
          ? Math.cos(inst.thrustPhase) * inst.thrustSpeed
          : 0;

        for (let c = 0; c < inst.clothBones.length; c++) {
          const cb = inst.clothBones[c];
          if (!cb.bone.parent) continue;

          cb.bone.getWorldPosition(_clothCurPos);
          cb.bone.parent.getWorldQuaternion(_tmpParentWorldQ);
          _clothRestW.copy(cb.localHangDir).applyQuaternion(_tmpParentWorldQ);
          const targetLen = cb.boneLen * inst.scale;
          _clothRestTipW.copy(_clothCurPos).addScaledVector(_clothRestW, targetLen);

          // Track true bone root velocity so hair/cloth stay calm when stationary and react naturally to movement
          _clothRootVel.subVectors(_clothCurPos, cb.prevRootPosW).multiplyScalar(invDt);
          cb.prevRootPosW.copy(_clothCurPos);
          if (_clothRootVel.lengthSq() > 64) {
            _clothRootVel.set(0, 0, 0);
          }
          const boneSpeed = _clothRootVel.length();

          // Initialize or re-anchor tip if teleported abnormally far
          if (cb.tipPosW.distanceToSquared(_clothCurPos) > Math.max(0.4, targetLen * 6) ** 2) {
            cb.tipPosW.copy(_clothRestTipW);
            cb.tipVelW.set(0, 0, 0);
          }

          const isHairOrCloth = cb.kind === 'hair' || cb.kind === 'cloth';
          const airDeadzone = inst.mode === 'sleep' ? 0.16 : 0.045;
          const airActivity = isHairOrCloth ? Math.max(0, boneSpeed - airDeadzone) * (cb.kind === 'hair' ? 0.65 : 0.45) : 0;
          const wakeX = airActivity > 0 ? Math.sin(elapsed * 2.3 + c * 0.7) * airActivity : 0;
          const wakeZ = airActivity > 0 ? Math.cos(elapsed * 2.0 + c * 0.9) * airActivity : 0;

          for (let sub = 0; sub < 2; sub++) {
            const lagFactor = cb.kind === 'hair' ? -2.9 : cb.kind === 'cloth' ? -1.8 : -2.8;
            _clothAccel
              .subVectors(_clothRestTipW, cb.tipPosW)
              .multiplyScalar(cb.stiffness)
              .addScaledVector(THREE.Object3D.DEFAULT_UP, -9.81 * cb.gravityScale)
              .addScaledVector(cb.tipVelW, -cb.damping)
              .addScaledVector(_clothRootVel, lagFactor);
            _clothAccel.x += wakeX;
            _clothAccel.z += wakeZ;

            if ((cb.kind === 'boob' || cb.kind === 'ass') && (thrustImpulseB !== 0 || inst.grabReaction > 0.05)) {
              const signF = cb.kind === 'boob' ? -6.4 * Math.sqrt(inst.boobSizeScale) : 5.4;
              const jigglePulse = thrustImpulseB + inst.grabReaction * 0.9 * Math.sin(elapsed * 18 + c);
              _clothAccel.addScaledVector(_tmpFwdW, jigglePulse * signF);
              _clothAccel.y -= Math.abs(Math.sin(inst.thrustPhase)) * 2.6 * Math.sqrt(inst.boobSizeScale);
            }

            cb.tipVelW.addScaledVector(_clothAccel, subDt);
            if (cb.tipVelW.lengthSq() > 25) {
              cb.tipVelW.normalize().multiplyScalar(5.0);
            }
            cb.tipPosW.addScaledVector(cb.tipVelW, subDt);

            // Soft-body sphere, hand/controller brush, & surface collision pushout
            if (isHairOrCloth) {
              for (let ck = 0; ck < CLOTH_COLLIDE_KEYS.length; ck++) {
                const colKey = CLOTH_COLLIDE_KEYS[ck];
                const colBody = inst.bodies[colKey];
                _clothColCenter.set(
                  colBody.position.x,
                  colBody.position.y,
                  colBody.position.z
                );
                const minR =
                  (colKey === 'head'
                    ? 0.114
                    : colKey === 'torso'
                      ? 0.146
                      : colKey === 'pelvis'
                        ? 0.132
                        : colKey === 'leftUpperArm' || colKey === 'rightUpperArm'
                          ? 0.064
                          : colKey === 'leftLowerArm' || colKey === 'rightLowerArm'
                            ? 0.056
                            : colKey === 'leftShin' || colKey === 'rightShin'
                              ? 0.072
                              : 0.095) * inst.scale;
                const distSq = cb.tipPosW.distanceToSquared(_clothColCenter);
                if (distSq > 1e-6 && distSq < minR * minR) {
                  const dist = Math.sqrt(distSq);
                  const pen = minR - dist;
                  _clothPush
                    .subVectors(cb.tipPosW, _clothColCenter)
                    .multiplyScalar(pen / dist);
                  cb.tipPosW.add(_clothPush);
                  cb.tipVelW.multiplyScalar(0.75);
                  if (pen > 0.004 && boneSpeed > 0.04) {
                    clothContactBoost = Math.max(clothContactBoost, Math.min(1, boneSpeed * 0.6));
                  }
                }
              }

              // React if user's grabbing hand OR open controller brushes against hair or clothes
              if (this.activeGrabs.size > 0) {
                const handR = 0.11 * inst.scale;
                this.activeGrabs.forEach((g) => {
                  const distSq = cb.tipPosW.distanceToSquared(g.targetPos);
                  if (distSq > 1e-6 && distSq < handR * handR) {
                    const dist = Math.sqrt(distSq);
                    _clothPush
                      .subVectors(cb.tipPosW, g.targetPos)
                      .multiplyScalar((handR - dist) / dist);
                    cb.tipPosW.add(_clothPush);
                    cb.tipVelW.addScaledVector(_clothPush, 4.8);
                    clothContactBoost = Math.max(clothContactBoost, 0.85);
                  }
                });
              }
              if (handProbes && handProbes.length > 0) {
                for (let hi = 0; hi < handProbes.length; hi++) {
                  const hp = handProbes[hi];
                  const probeR = (cb.kind === 'hair' ? 0.125 : 0.105) * inst.scale + hp.radius * 0.6;
                  const distSq = cb.tipPosW.distanceToSquared(hp.pos);
                  if (distSq > 1e-6 && distSq < probeR * probeR) {
                    const dist = Math.sqrt(distSq);
                    _clothPush
                      .subVectors(cb.tipPosW, hp.pos)
                      .multiplyScalar((probeR - dist) / dist);
                    cb.tipPosW.add(_clothPush);
                    cb.tipVelW.addScaledVector(_clothPush, cb.kind === 'hair' ? 6.2 : 4.6);
                    cb.tipVelW.addScaledVector(hp.vel, 0.55);
                    clothContactBoost = Math.max(clothContactBoost, 0.9);
                  }
                }
              }

              const tipSurfY = this.getSurfaceHeightUnder(cb.tipPosW.x, cb.tipPosW.y, cb.tipPosW.z);
              if (cb.tipPosW.y < tipSurfY + 0.025) {
                cb.tipPosW.y = tipSurfY + 0.025;
                if (cb.tipVelW.y < -0.05) {
                  clothContactBoost = Math.max(clothContactBoost, 0.45);
                }
                if (cb.tipVelW.y < 0) cb.tipVelW.y = 0;
              }
            }

            _clothDesiredW.subVectors(cb.tipPosW, _clothCurPos);
            if (_clothDesiredW.lengthSq() > 1e-6) {
              _clothDesiredW.normalize();
              cb.tipPosW.copy(_clothCurPos).addScaledVector(_clothDesiredW, targetLen);
            } else {
              _clothDesiredW.copy(_clothRestW);
              cb.tipPosW.copy(_clothRestTipW);
            }
          }

          if (inst.mode === 'sleep' && boneSpeed < 0.035 && clothContactBoost < 0.05) {
            cb.tipVelW.multiplyScalar(0.65);
          }
          if (boneSpeed < 0.015 && cb.tipVelW.lengthSq() < 0.0005) {
            cb.tipVelW.set(0, 0, 0);
          }

          _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
          _clothDesiredL.copy(_clothDesiredW).applyQuaternion(_tmpInvParentQ);
          if (_clothDesiredL.lengthSq() > 1e-5) {
            _clothDesiredL.normalize();
            _clothSwingQ.setFromUnitVectors(cb.localHangDir, _clothDesiredL);
            const halfAngle = Math.acos(Math.min(1, Math.abs(_clothSwingQ.w)));
            if (halfAngle * 2 > cb.maxAngle) {
              const t = cb.maxAngle / Math.max(0.0001, halfAngle * 2);
              _clothSwingQ.slerp(_tmpDeltaQuat.identity(), 1 - t);
            }
            _clothTargetQ.copy(_clothSwingQ).multiply(cb.restLocalQuat);
            cb.bone.quaternion.copy(_clothTargetQ);
            // Parent-before-child ordering guarantees O(1) world matrix update without recursive tree walks
            cb.bone.updateMatrix();
            cb.bone.matrixWorld.multiplyMatrices(
              cb.bone.parent.matrixWorld,
              cb.bone.matrix
            );
          }
        }
      }

      // 3b) Update automatic toggle/mesh-level Hair, Cloth, Boob & Butt Soft-Body Shader Springs
      const pelvisPos = inst.bodies.pelvis.position;
      const groundY = this.getSurfaceHeightUnder(pelvisPos.x, pelvisPos.y, pelvisPos.z);

      if (inst.bones.head) {
        inst.bones.head.getWorldPosition(_sbStepHeadW);
      } else {
        _sbStepHeadW.set(inst.bodies.head.position.x, inst.bodies.head.position.y, inst.bodies.head.position.z);
      }
      const chestBone = inst.bones.chest ?? inst.bones.spine;
      if (chestBone) {
        chestBone.getWorldPosition(_sbStepChestW);
        chestBone.getWorldQuaternion(_sbStepChestQ);
      } else {
        _sbStepChestW.set(inst.bodies.torso.position.x, inst.bodies.torso.position.y, inst.bodies.torso.position.z);
        const tbq = inst.bodies.torso.quaternion;
        _sbStepChestQ.set(tbq.x, tbq.y, tbq.z, tbq.w);
      }
      if (inst.bones.hips) {
        inst.bones.hips.getWorldPosition(_sbStepPelvisW);
        inst.bones.hips.getWorldQuaternion(_sbStepPelvisQ);
      } else {
        _sbStepPelvisW.set(pelvisPos.x, pelvisPos.y, pelvisPos.z);
        const pbq = inst.bodies.pelvis.quaternion;
        _sbStepPelvisQ.set(pbq.x, pbq.y, pbq.z, pbq.w);
      }
      this.getPartWorldSegment(inst, 'leftThigh', _sbLTTop, _sbLTBot);
      this.getPartWorldSegment(inst, 'rightThigh', _sbRTTop, _sbRTBot);

      stepSoftBodyPhysics(
        inst.softBodyState,
        inst.softPhysUniforms,
        _sbStepHeadW,
        _sbStepChestW,
        _sbStepPelvisW,
        _sbStepChestQ,
        _sbStepPelvisQ,
        _sbLTTop,
        _sbLTBot,
        _sbRTTop,
        _sbRTBot,
        inst.avatarForward,
        inst.avatarRight,
        inst.scale,
        groundY,
        inst.thrustEnabled,
        inst.thrustPhase,
        inst.thrustSpeed,
        delta,
        elapsed,
        clothContactBoost,
        inst.boobSizeScale,
        inst.mode === 'sleep'
      );

      // 4) Run VRM expression/spring update safely (never let humanoid autoUpdate overwrite posed/sleeping raw bones!)
      if (inst.vrm) {
        try {
          if (inst.vrm.humanoid) {
            inst.vrm.humanoid.autoUpdateHumanBones = false;
          }
          const sleepRestingCalm =
            inst.mode === 'sleep' &&
            !holdingThisSleep &&
            !inst.thrustEnabled &&
            elapsed > inst.pushWakeUntil &&
            clothContactBoost < 0.05;
          if (sleepRestingCalm) {
            inst.vrm.expressionManager?.update();
          } else {
            inst.vrm.update(delta);
          }
        } catch {
          // Guard against corrupted VRM springBone/expression state
        }
      }
      this.stepLifelikeExpressions(inst, delta, elapsed);
      if (inst.transformConstraints.length > 0) {
        this.stepUnityTransformConstraints(inst);
      }
      const heightFade = Math.max(
        0,
        Math.min(1, 1 - (pelvisPos.y - groundY - 0.15) * 0.45)
      );
      inst.contactShadow.position.set(pelvisPos.x, groundY + 0.005, pelvisPos.z);
      inst.contactShadow.scale.setScalar(
        (0.92 + (1 - heightFade) * 0.4) * inst.scale
      );
      inst.contactShadowMat.opacity = 0.08 + heightFade * 0.46;

      // Sync Move Ring underneath character in full 3D space (follows elevated/airborne characters freely, rests on surface when grounded!)
      let minCharY = Infinity;
      if (inst.bones.leftFoot) {
        inst.bones.leftFoot.getWorldPosition(_tmpVec);
        if (_tmpVec.y < minCharY) minCharY = _tmpVec.y;
      }
      if (inst.bones.rightFoot) {
        inst.bones.rightFoot.getWorldPosition(_tmpVec);
        if (_tmpVec.y < minCharY) minCharY = _tmpVec.y;
      }
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const pk = ALL_PART_KEYS[p];
        const by = inst.bodies[pk].position.y - inst.partCapsuleRadius[pk] * inst.scale;
        if (by < minCharY) minCharY = by;
      }
      if (!Number.isFinite(minCharY)) minCharY = groundY;
      const ringY =
        minCharY > groundY + 0.05
          ? Math.max(groundY + 0.014, minCharY - 0.018)
          : groundY + 0.014;
      inst.moveRingGroup.position.set(pelvisPos.x, ringY, pelvisPos.z);
      inst.moveRingGroup.scale.setScalar(Math.max(0.55, inst.scale));
      if (inst.mode === 'sleep') {
        const pbq = inst.bodies.pelvis.quaternion;
        _tmpQuat.set(pbq.x, pbq.y, pbq.z, pbq.w);
        _tmpFwdW.copy(inst.avatarForward).applyQuaternion(_tmpQuat);
      } else {
        _tmpFwdW.copy(inst.avatarForward).applyQuaternion(inst.poseRootQuat);
      }
      inst.moveRingGroup.rotation.set(0, Math.atan2(_tmpFwdW.x, _tmpFwdW.z), 0);

      // Sync every highlight & grab collider proxy directly to actual rendered bone segments
      inst.visualRoot.updateMatrixWorld(true);
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const k = ALL_PART_KEYS[p];
        const proxy = inst.proxies[k];
        this.getPartWorldSegment(inst, k, _segA, _segB);
        proxy.position.lerpVectors(_segA, _segB, 0.5);
        proxy.scale.setScalar(inst.scale);
        if (k === 'head') {
          if (inst.bones.head) {
            inst.bones.head.getWorldQuaternion(_tmpQuat);
            proxy.quaternion.copy(_tmpQuat);
          } else {
            const b = inst.bodies.head;
            proxy.quaternion.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
          }
        } else {
          _limbAim.subVectors(_segB, _segA);
          if (_limbAim.lengthSq() > 1e-6) {
            _limbAim.normalize();
            proxy.quaternion.setFromUnitVectors(THREE.Object3D.DEFAULT_UP, _limbAim);
          } else {
            const b = inst.bodies[k];
            proxy.quaternion.set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w);
          }
        }
      }
    }
  }

  private stepLifelikeExpressions(
    inst: PhysicsCharacterInstance,
    delta: number,
    elapsed: number
  ): void {
    const life = inst.life;
    inst.grabReaction = Math.max(0, inst.grabReaction - delta * 0.85);

    const isSleeping = inst.mode === 'sleep';
    if (inst.nextBlinkAt < 0) {
      inst.nextBlinkAt = elapsed + 1.4 + Math.random() * 2.2;
    }

    // Eyes closed in sleep mode; natural single non-overlapping blink curve when awake
    if (isSleeping) {
      inst.blinkClosing = false;
      inst.blinkVal = Math.min(0.95, inst.blinkVal + delta * 10);
    } else if (inst.blinkClosing) {
      inst.blinkVal = Math.min(0.95, inst.blinkVal + delta * 14);
      if (inst.blinkVal >= 0.94) {
        inst.blinkClosing = false;
        inst.nextBlinkAt =
          elapsed + (inst.doubleBlinkQueued ? 0.14 : 2.8 + Math.random() * 3.2);
        inst.doubleBlinkQueued = !inst.doubleBlinkQueued && Math.random() < 0.2;
      }
    } else if (elapsed >= inst.nextBlinkAt) {
      inst.blinkClosing = true;
    } else if (inst.blinkVal > 0) {
      inst.blinkVal = Math.max(0, inst.blinkVal - delta * 9);
    }

    // Subtle eye look saccades when awake & not staring at player; centered when sleeping or looking at player
    if (isSleeping || inst.lookAtPlayer) {
      inst.saccadeTargetYaw = 0;
      inst.saccadeTargetPitch = 0;
    } else if (elapsed >= inst.nextSaccadeAt) {
      inst.nextSaccadeAt = elapsed + 1.4 + Math.random() * 2.4;
      inst.saccadeTargetYaw = (Math.random() - 0.5) * 0.11;
      inst.saccadeTargetPitch = (Math.random() - 0.5) * 0.06;
    }
    if (inst.bones.leftEye && life.restLeftEyeQ) {
      _tmpEuler.set(inst.saccadeTargetPitch, inst.saccadeTargetYaw, 0);
      _tmpQuat.setFromEuler(_tmpEuler).multiply(life.restLeftEyeQ);
      inst.bones.leftEye.quaternion.slerp(_tmpQuat, Math.min(1, delta * 9));
    }
    if (inst.bones.rightEye && life.restRightEyeQ) {
      _tmpEuler.set(inst.saccadeTargetPitch, inst.saccadeTargetYaw, 0);
      _tmpQuat.setFromEuler(_tmpEuler).multiply(life.restRightEyeQ);
      inst.bones.rightEye.quaternion.slerp(_tmpQuat, Math.min(1, delta * 9));
    }

    // Check if the user manually enabled a mood expression toggle so we never clash
    let hasManualMoodOverride = false;
    for (let i = 0; i < life.manualConflictToggles.length; i++) {
      const t = life.manualConflictToggles[i];
      if (t.active && t.value > 0.12) {
        hasManualMoodOverride = true;
        break;
      }
    }

    const applyChannel = (ch: LifelikeChannel, animWeight: number) => {
      let userBase = 0;
      for (let i = 0; i < ch.toggleItems.length; i++) {
        if (ch.toggleItems[i].value > userBase) {
          userBase = ch.toggleItems[i].value;
        }
      }
      const finalW = Math.max(userBase, Math.max(0, Math.min(1, animWeight)));
      for (let i = 0; i < ch.bindings.length; i++) {
        const b = ch.bindings[i];
        if (b.mesh.morphTargetInfluences) {
          b.mesh.morphTargetInfluences[b.index] = finalW;
        }
      }
      if (inst.vrm?.expressionManager) {
        for (let i = 0; i < ch.vrmExprNames.length; i++) {
          inst.vrm.expressionManager.setValue(ch.vrmExprNames[i], finalW);
        }
      }
    };

    // Use strictly the single non-overlapping blink closed state (never stack sleepy/smile/relaxed on closed eyelids)
    const blinkCombined = isSleeping ? 0.95 : inst.blinkVal;
    applyChannel(life.blink, blinkCombined);

    if (!hasManualMoodOverride) {
      const openFactor = isSleeping ? 0 : Math.max(0, 1 - blinkCombined * 0.95);
      const smilePulse = (0.12 + Math.max(0, Math.sin(elapsed * 0.42)) * 0.14) * openFactor;
      const relaxPulse = (0.14 + Math.max(0, Math.cos(elapsed * 0.35)) * 0.12) * openFactor;
      const blushW = inst.grabReaction * 0.38;
      const surpW =
        !isSleeping && inst.grabReaction > 0.55
          ? (inst.grabReaction - 0.55) * 0.7 * openFactor
          : 0;

      applyChannel(life.smile, smilePulse);
      applyChannel(life.relaxed, relaxPulse);
      applyChannel(life.blush, blushW);
      applyChannel(life.surprised, surpW);
      applyChannel(life.sleepy, 0);
    }
  }
}

function isPointInPolygon(
  x: number,
  z: number,
  poly: { x: number; z: number }[]
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const zi = poly[i].z;
    const xj = poly[j].x;
    const zj = poly[j].z;
    const intersect =
      zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function minDistToPolygonEdges(
  x: number,
  z: number,
  poly: { x: number; z: number }[]
): number {
  let minD = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = poly[j].x;
    const az = poly[j].z;
    const bx = poly[i].x;
    const bz = poly[i].z;
    const dx = bx - ax;
    const dz = bz - az;
    const lenSq = dx * dx + dz * dz;
    const t =
      lenSq > 1e-8
        ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / lenSq))
        : 0;
    const px = ax + t * dx;
    const pz = az + t * dz;
    const d = Math.hypot(x - px, z - pz);
    if (d < minD) minD = d;
  }
  return minD;
}

function extractMappedBones(root: THREE.Group, vrm: VRM | null): MappedBones {
  if (vrm?.humanoid) {
    const getVrmBone = (name: VRMHumanBoneName): THREE.Object3D | null =>
      vrm.humanoid.getRawBoneNode(name) ??
      vrm.humanoid.getNormalizedBoneNode(name) ??
      null;

    return {
      hips: getVrmBone('hips'),
      spine: getVrmBone('spine'),
      chest: getVrmBone('chest'),
      neck: getVrmBone('neck'),
      head: getVrmBone('head'),
      leftEye: getVrmBone('leftEye'),
      rightEye: getVrmBone('rightEye'),
      leftShoulder: getVrmBone('leftShoulder'),
      leftUpperArm: getVrmBone('leftUpperArm'),
      leftLowerArm: getVrmBone('leftLowerArm'),
      leftHand: getVrmBone('leftHand'),
      rightShoulder: getVrmBone('rightShoulder'),
      rightUpperArm: getVrmBone('rightUpperArm'),
      rightLowerArm: getVrmBone('rightLowerArm'),
      rightHand: getVrmBone('rightHand'),
      leftUpperLeg: getVrmBone('leftUpperLeg'),
      leftLowerLeg: getVrmBone('leftLowerLeg'),
      leftFoot: getVrmBone('leftFoot'),
      rightUpperLeg: getVrmBone('rightUpperLeg'),
      rightLowerLeg: getVrmBone('rightLowerLeg'),
      rightFoot: getVrmBone('rightFoot'),
    };
  }

  const allBones: THREE.Object3D[] = [];
  root.traverse((obj) => {
    if ((obj as THREE.Bone).isBone || obj.type === 'Bone') {
      allBones.push(obj);
    }
  });

  const used = new Set<THREE.Object3D>();
  const findUniqueBone = (
    pattern: RegExp,
    exclude?: RegExp
  ): THREE.Object3D | null => {
    const match = allBones.find(
      (b) => !used.has(b) && pattern.test(b.name) && (!exclude || !exclude.test(b.name))
    );
    if (match) used.add(match);
    return match ?? null;
  };

  const hips = findUniqueBone(/((?:mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:hips|pelvis|腰|センター))\b/i, /twist|roll|helper/i);
  const chest = findUniqueBone(/upper[._\s-]?chest|spine2|j_bip_c_chest|(?:\b胸\b)/i, /twist|roll|helper|breast|boob|oppai|chest[._-]?[lr]/i);
  const spine = findUniqueBone(/(mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:spine\b|上半身)/i, /spine2|upper|twist|roll|helper/i);
  const neck = findUniqueBone(/(mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:neck\b|首)/i, /twist|roll|helper/i);
  const head = findUniqueBone(/(mixamorig:|j_bip_c_|bip\d+[._\s-]*)?(?:head\b|頭)/i, /headband|headset|top|end|twist|roll/i);
  const leftEye = findUniqueBone(/(left.*eye|j_adj_l_eye|eye[._-]?l\b|左目)/i, /lash|brow|lid|highlight/i);
  const rightEye = findUniqueBone(/(right.*eye|j_adj_r_eye|eye[._-]?r\b|右目)/i, /lash|brow|lid|highlight/i);

  const leftShoulder = findUniqueBone(
    /(left.*(clavicle|shoulder)|(?:j_bip_l_)?(?:clavicle|shoulder)(?:[._-]?l)?\b|l[._-]?(?:clavicle|shoulder)|左肩)/i,
    /upper|lower|arm|hand|twist|roll|helper/i
  );
  const leftLowerArm = findUniqueBone(
    /(left.*(fore.?arm|lower.?arm|elbow)|(?:j_bip_l_)?(?:fore.?arm|lower.?arm)(?:[._-]?l)?\b|l[._-]?(?:fore.?arm|lower.?arm)|左ひじ|左腕下)/i,
    /upper|shoulder|hand|wrist|twist|roll|helper/i
  );
  const leftUpperArm = findUniqueBone(
    /(left.*(upper.?arm|arm)|(?:j_bip_l_)?(?:upper.?arm|arm)(?:[._-]?l)?\b|l[._-]?(?:upper.?arm|arm)|左腕)/i,
    /lower|fore.?arm|elbow|hand|wrist|twist|roll|helper/i
  );
  const leftHand = findUniqueBone(
    /(left.*(hand|wrist)|(?:j_bip_l_)?(?:hand|wrist)(?:[._-]?l)?\b|l[._-]?(?:hand|wrist)|左手首)/i,
    /finger|thumb|index|middle|ring|pinky|twist|roll|helper/i
  );
  const rightShoulder = findUniqueBone(
    /(right.*(clavicle|shoulder)|(?:j_bip_r_)?(?:clavicle|shoulder)(?:[._-]?r)?\b|r[._-]?(?:clavicle|shoulder)|右肩)/i,
    /upper|lower|arm|hand|twist|roll|helper/i
  );
  const rightLowerArm = findUniqueBone(
    /(right.*(fore.?arm|lower.?arm|elbow)|(?:j_bip_r_)?(?:fore.?arm|lower.?arm)(?:[._-]?r)?\b|r[._-]?(?:fore.?arm|lower.?arm)|右ひじ|右腕下)/i,
    /upper|shoulder|hand|wrist|twist|roll|helper/i
  );
  const rightUpperArm = findUniqueBone(
    /(right.*(upper.?arm|arm)|(?:j_bip_r_)?(?:upper.?arm|arm)(?:[._-]?r)?\b|r[._-]?(?:upper.?arm|arm)|右腕)/i,
    /lower|fore.?arm|elbow|hand|wrist|twist|roll|helper/i
  );
  const rightHand = findUniqueBone(
    /(right.*(hand|wrist)|(?:j_bip_r_)?(?:hand|wrist)(?:[._-]?r)?\b|r[._-]?(?:hand|wrist)|右手首)/i,
    /finger|thumb|index|middle|ring|pinky|twist|roll|helper/i
  );

  const leftLowerLeg = findUniqueBone(
    /(left.*(lower.?leg|shin|calf|knee)|(?:j_bip_l_)?(?:lower.?leg|shin|calf)(?:[._-]?l)?\b|l[._-]?(?:lower.?leg|shin|calf)|左ひざ)/i,
    /upper|up.?leg|thigh|foot|ankle|toe|twist|roll|helper/i
  );
  const leftUpperLeg = findUniqueBone(
    /(left.*(up.?leg|upper.?leg|thigh)|(?:j_bip_l_)?(?:up.?leg|upper.?leg|thigh)(?:[._-]?l)?\b|l[._-]?(?:up.?leg|upper.?leg|thigh)|左足)/i,
    /lower|shin|calf|knee|foot|ankle|toe|twist|roll|helper/i
  );
  const leftFoot = findUniqueBone(
    /(left.*(foot|ankle)|(?:j_bip_l_)?(?:foot|ankle)(?:[._-]?l)?\b|l[._-]?(?:foot|ankle)|左足首)/i,
    /toe|twist|roll|helper/i
  );
  const rightLowerLeg = findUniqueBone(
    /(right.*(lower.?leg|shin|calf|knee)|(?:j_bip_r_)?(?:lower.?leg|shin|calf)(?:[._-]?r)?\b|r[._-]?(?:lower.?leg|shin|calf)|右ひざ)/i,
    /upper|up.?leg|thigh|foot|ankle|toe|twist|roll|helper/i
  );
  const rightUpperLeg = findUniqueBone(
    /(right.*(up.?leg|upper.?leg|thigh)|(?:j_bip_r_)?(?:up.?leg|upper.?leg|thigh)(?:[._-]?r)?\b|r[._-]?(?:up.?leg|upper.?leg|thigh)|右足)/i,
    /lower|shin|calf|knee|foot|ankle|toe|twist|roll|helper/i
  );
  const rightFoot = findUniqueBone(
    /(right.*(foot|ankle)|(?:j_bip_r_)?(?:foot|ankle)(?:[._-]?r)?\b|r[._-]?(?:foot|ankle)|右足首)/i,
    /toe|twist|roll|helper/i
  );

  return {
    hips,
    spine,
    chest,
    neck,
    head,
    leftEye,
    rightEye,
    leftShoulder,
    leftUpperArm,
    leftLowerArm,
    leftHand,
    rightShoulder,
    rightUpperArm,
    rightLowerArm,
    rightHand,
    leftUpperLeg,
    leftLowerLeg,
    leftFoot,
    rightUpperLeg,
    rightLowerLeg,
    rightFoot,
  };
}

function extractSecondaryClothBones(
  root: THREE.Group,
  mapped: MappedBones,
  vrm: VRM | null,
  physBoneNames?: string[],
  unityPhysBones?: UnityPhysBoneConstraintSpec[],
  meshRoleMap?: Map<THREE.Mesh, MeshPhysicsRole>,
  avatarForward?: THREE.Vector3
): SecondaryClothBone[] {
  const excluded = new Set<THREE.Object3D>();
  Object.values(mapped).forEach((b) => {
    if (b) excluded.add(b);
  });

  const vrmMgr = vrm?.springBoneManager as
    | { joints?: Set<{ bone?: THREE.Object3D }> }
    | undefined;
  if (vrmMgr?.joints) {
    vrmMgr.joints.forEach((j) => {
      if (j.bone) excluded.add(j.bone);
    });
  }

  const physBoneRoots = new Set<string>(
    (physBoneNames ?? []).map((n) => n.toLowerCase().trim())
  );
  const pbSpecByRoot = new Map<string, UnityPhysBoneConstraintSpec>();
  const ignoredPhysNames = new Set<string>();
  (unityPhysBones ?? []).forEach((spec) => {
    const rk = spec.rootBone.toLowerCase().trim();
    physBoneRoots.add(rk);
    if (!pbSpecByRoot.has(rk)) pbSpecByRoot.set(rk, spec);
    (spec.ignoreBones ?? []).forEach((ig) => ignoredPhysNames.add(ig.toLowerCase().trim()));
  });

  // Mark all non-structural descendants of Unity PhysBone/DynamicBone root names so complete chains simulate & inherit package constraints
  const markedPhysNodes = new Set<THREE.Object3D>();
  const nodeUnitySpec = new Map<THREE.Object3D, UnityPhysBoneConstraintSpec>();
  const walkPhysSubtree = (
    sub: THREE.Object3D,
    rootSpec: UnityPhysBoneConstraintSpec | undefined
  ) => {
    const subName = sub.name || '';
    const subK = subName.toLowerCase().trim();
    if (ignoredPhysNames.has(subK)) return;
    if (excluded.has(sub) || isForbiddenStructuralOrLimbBone(subName)) {
      // Never convert humanoid limb/spine/twist bones even if a badly configured PhysBone sits above them!
      return;
    }
    if ((sub as THREE.Bone).isBone || sub.type === 'Bone') {
      markedPhysNodes.add(sub);
      if (rootSpec && !nodeUnitySpec.has(sub)) {
        nodeUnitySpec.set(sub, rootSpec);
      }
    }
    for (let c = 0; c < sub.children.length; c++) {
      walkPhysSubtree(sub.children[c], rootSpec);
    }
  };
  if (physBoneRoots.size > 0) {
    root.traverse((obj) => {
      const k = obj.name.toLowerCase().trim();
      if (physBoneRoots.has(k)) {
        const rootSpec = pbSpecByRoot.get(k);
        if (excluded.has(obj) || isForbiddenStructuralOrLimbBone(obj.name || '')) {
          // Even if the PhysBone component lives on a structural bone (e.g. Head/Hips), only inspect non-structural children
          for (let c = 0; c < obj.children.length; c++) {
            walkPhysSubtree(obj.children[c], rootSpec);
          }
        } else {
          walkPhysSubtree(obj, rootSpec);
        }
      }
    });
  }

  // Also discover non-structural secondary bones skinned to Hair/Cloth toggle meshes & geometry groups
  const skinDiscoveredBones = new Map<THREE.Object3D, SecondaryClothKind>();
  if (meshRoleMap) {
    discoverExtraSkinPhysicsBones(meshRoleMap, mapped, excluded, skinDiscoveredBones);
  }

  const boobPattern =
    /breast|bust|oppai|boob|mune|chichi|pec|tit|munya|(?:^|[._-])chest[._-]?(?:l|r|left|right)|(?:l|r|left|right)[._-]?chest(?:$|[._-])/i;
  const assPattern =
    /butt|ass\b|glute|oshiri|siri|shiri|booty|rump|cheek.*(?:butt|ass|hip)|(?:^|[._-])(?:hip|pelvis)[._-]?(?:l|r|left|right)|(?:l|r|left|right)[._-]?(?:hip|pelvis)(?:$|[._-])/i;
  const hairPattern =
    /(?:hair|bangs?|twin(?:tail)?|pony(?:tail)?|braid|ahoge|\blocks?\b|strand|pigtail|wig|maegami|ushiro|yoko|kami|髪|ヘア)/i;
  const clothPattern =
    /(?:skirt|dress|coat|cape|cloth|ribbon|\btie\b|scarf|sleeve_?(?:frill|lace|ruffle|hem)|frill|lace|apron|hem|hood\b|sash|tassel|\btail\b|kemono|wing|strap|pendulum|chain|fur|スカート|リボン|マント)/i;

  const ignoreFacialAndDigits =
    /(?:_end$|eye|lash|brow|pupil|lid|iris|jaw|tongue|lip|teeth|mouth|nose|thumb|index|middle|ring|little|pinky|finger|toe|heel|sole|ball)/i;

  root.updateMatrixWorld(true);
  const candidates: {
    bone: THREE.Object3D;
    kind: SecondaryClothKind;
    priority: number;
    depth: number;
  }[] = [];
  const pPos = new THREE.Vector3();
  const cPos = new THREE.Vector3();
  const parPos = new THREE.Vector3();
  const pWorldQ = new THREE.Quaternion();
  const invParentQ = new THREE.Quaternion();

  const walkClothTree = (obj: THREE.Object3D, depth: number) => {
    if (
      ((obj as THREE.Bone).isBone || obj.type === 'Bone') &&
      !excluded.has(obj) &&
      obj.parent
    ) {
      const nm = obj.name || '';
      const isStrictLimbOrStructural = isForbiddenStructuralOrLimbBone(nm);
      if (
        !ignoredPhysNames.has(nm.toLowerCase().trim()) &&
        !ignoreFacialAndDigits.test(nm) &&
        !(/cheek/i.test(nm) && !/butt|ass|glute|hip/i.test(nm))
      ) {
        const isExplicitPhys = markedPhysNodes.has(obj);
        const skinKind = skinDiscoveredBones.get(obj);
        let kind: SecondaryClothKind | null = null;
        if (!isStrictLimbOrStructural && boobPattern.test(nm)) kind = 'boob';
        else if (!isStrictLimbOrStructural && assPattern.test(nm)) kind = 'ass';
        else if (!isStrictLimbOrStructural && hairPattern.test(nm)) kind = 'hair';
        else if (!isStrictLimbOrStructural && clothPattern.test(nm)) kind = 'cloth';
        else if (!isStrictLimbOrStructural && skinKind) kind = skinKind;
        else if (!isStrictLimbOrStructural && isExplicitPhys) kind = 'cloth';

        if (kind) {
          const priority =
            kind === 'boob' || kind === 'ass'
              ? 0
              : isExplicitPhys || skinKind
                ? 1
                : 2;
          candidates.push({ bone: obj, kind, priority, depth });
        }
      }
    }
    for (let k = 0; k < obj.children.length; k++) {
      walkClothTree(obj.children[k], depth + 1);
    }
  };
  walkClothTree(root, 0);

  // Prioritize boob/ass jiggle & explicit PhysBone/mesh-discovered chains when capping to 240 bones,
  // then sort selected bones by hierarchy depth so parents always update before children in O(1)!
  candidates.sort((a, b) => a.priority - b.priority || a.depth - b.depth);
  const selectedCandidates = candidates.slice(0, 240);
  selectedCandidates.sort((a, b) => a.depth - b.depth);

  const fwdFallback = avatarForward ?? new THREE.Vector3(0, 0, 1);
  const results: SecondaryClothBone[] = [];
  for (let i = 0; i < selectedCandidates.length; i++) {
    const { bone: obj, kind } = selectedCandidates[i];
    if (!obj.parent) continue;

    obj.getWorldPosition(pPos);
    const childBone = obj.children.find(
      (ch) => (ch as THREE.Bone).isBone || ch.type === 'Bone'
    );

    const dirW = new THREE.Vector3();
    let boneLen = 0.12;
    if (childBone) {
      childBone.getWorldPosition(cPos);
      const dist = cPos.distanceTo(pPos);
      if (dist <= 1e-4) continue;
      dirW.subVectors(cPos, pPos).divideScalar(dist);
      boneLen = Math.max(0.05, Math.min(0.28, dist));
    } else {
      obj.parent.getWorldPosition(parPos);
      if (pPos.distanceToSquared(parPos) > 1e-6) {
        dirW.subVectors(pPos, parPos).normalize();
        if ((kind === 'boob' || kind === 'ass') && Math.abs(dirW.y) > 0.82) {
          dirW
            .addScaledVector(fwdFallback, kind === 'boob' ? 0.85 : -0.85)
            .normalize();
        }
      } else if (kind === 'boob' || kind === 'ass') {
        dirW.copy(fwdFallback).multiplyScalar(kind === 'boob' ? 1 : -1);
      } else {
        dirW.set(0, -1, 0);
      }
    }

    obj.parent.getWorldQuaternion(pWorldQ);
    invParentQ.copy(pWorldQ).invert();
    const localHangDir = dirW.clone().applyQuaternion(invParentQ).normalize();

    const params =
      kind === 'boob'
        ? { stiffness: 90, damping: 3.5, maxAngle: 0.44, gravityScale: 0.46 }
        : kind === 'ass'
          ? { stiffness: 110, damping: 4.0, maxAngle: 0.34, gravityScale: 0.32 }
          : kind === 'hair'
            ? { stiffness: 26, damping: 2.6, maxAngle: 1.44, gravityScale: 1.05 }
            : { stiffness: 46, damping: 4.0, maxAngle: 1.28, gravityScale: 0.88 };

    // Always default to UnityPackage VRCPhysBone / DynamicBone constraints when present!
    const uSpec = nodeUnitySpec.get(obj);
    if (uSpec) {
      if (uSpec.limitType === 0) {
        params.maxAngle = kind === 'boob' || kind === 'ass' ? 0.48 : 1.52;
      } else if (uSpec.maxAngleXDeg !== undefined || uSpec.maxAngleZDeg !== undefined) {
        const angDeg = Math.max(uSpec.maxAngleXDeg ?? 0, uSpec.maxAngleZDeg ?? 0);
        if (angDeg > 0.5) {
          params.maxAngle = THREE.MathUtils.degToRad(Math.min(170, angDeg));
        }
      }
      if (uSpec.pull !== undefined || uSpec.stiffness !== undefined) {
        const pullV = Math.max(0, Math.min(1, uSpec.pull ?? 0.2));
        const stiffV = Math.max(0, Math.min(1, uSpec.stiffness ?? 0.2));
        if (kind === 'hair') {
          params.stiffness = THREE.MathUtils.clamp(16 + pullV * 24 + stiffV * 18, 16, 34);
        } else {
          params.stiffness = THREE.MathUtils.clamp(22 + pullV * 210 + stiffV * 130, 14, 280);
        }
      }
      if (uSpec.spring !== undefined || uSpec.immobile !== undefined) {
        const sprV = Math.max(0, Math.min(1, uSpec.spring ?? 0.3));
        const immV = Math.max(0, Math.min(1, uSpec.immobile ?? 0.1));
        if (kind === 'hair') {
          params.damping = THREE.MathUtils.clamp(1.8 + sprV * 1.4 + immV * 0.9, 1.8, 3.4);
        } else {
          params.damping = THREE.MathUtils.clamp(2.2 + sprV * 8.0 + immV * 4.0, 0.8, 12);
        }
      }
      if (uSpec.gravity !== undefined) {
        if (kind === 'hair') {
          params.gravityScale = THREE.MathUtils.clamp(Math.abs(uSpec.gravity) * 3.5 + 0.65, 0.75, 1.3);
        } else {
          params.gravityScale = THREE.MathUtils.clamp(Math.abs(uSpec.gravity) * 4.5 + 0.12, 0.05, 1.8);
        }
      }
    }

    results.push({
      bone: obj,
      restLocalQuat: obj.quaternion.clone(),
      localHangDir,
      prevRootPosW: pPos.clone(),
      tipPosW: pPos.clone().addScaledVector(dirW, boneLen),
      tipVelW: new THREE.Vector3(),
      boneLen,
      stiffness: params.stiffness,
      damping: params.damping,
      maxAngle: params.maxAngle,
      gravityScale: params.gravityScale,
      kind,
    });
  }

  return results;
}

function extractLifelikeExpressions(
  blendshapesById: Map<string, BlendshapeBinding[]>,
  toggles: ModelToggleItem[] = [],
  vrm: VRM | null,
  bones: MappedBones
): LifelikeExpressions {
  const makeEmpty = (): LifelikeChannel => ({
    bindings: [],
    vrmExprNames: [],
    toggleItems: [],
  });

  const blink = makeEmpty();
  const winkFallback = makeEmpty();
  const smile = makeEmpty();
  const relaxed = makeEmpty();
  const blush = makeEmpty();
  const surprised = makeEmpty();
  const sleepy = makeEmpty();
  const manualConflictToggles: ModelToggleItem[] = [];

  const toggleByShapeName = new Map<string, ModelToggleItem>();
  if (Array.isArray(toggles)) {
    for (const t of toggles) {
      if (!t) continue;
      if (t.category === 'expressions' || t.kind === 'expression' || t.kind === 'blendshape') {
        toggleByShapeName.set(t.targetName.toLowerCase(), t);
        if (/angry|sad|sorrow|cry|tear|pout|frown|shock|ahegao|wink/i.test(t.targetName)) {
          manualConflictToggles.push(t);
        }
      }
    }
  }

  const pushMatch = (ch: LifelikeChannel, key: string, list: BlendshapeBinding[]) => {
    for (const b of list) ch.bindings.push(b);
    const t = toggleByShapeName.get(key.toLowerCase());
    if (t && !ch.toggleItems.includes(t)) ch.toggleItems.push(t);
  };

  // Pick strictly ONE non-overlapping blink target so additive morphs never multiply eyelid displacement 2x–3x!
  const blinkCombinedCands: { key: string; bindings: BlendshapeBinding[]; score: number }[] = [];
  const blinkLeftCands: { key: string; bindings: BlendshapeBinding[]; score: number }[] = [];
  const blinkRightCands: { key: string; bindings: BlendshapeBinding[]; score: number }[] = [];

  const scoreBlinkKey = (lk: string): number => {
    if (/(?:lower|half|small|wide|open|look|pupil|iris|highlight|brow)/i.test(lk)) return -1;
    if (/^vrc\.?blink$/.test(lk)) return 100;
    if (/^blink$/.test(lk)) return 95;
    if (/^(?:eye_?blink|eyeblink|fcl_eye_close|mabataki|まばたき|閉じ目|目閉じ)$/.test(lk)) return 90;
    if (/^vrc\.?blink[._-]?(?:left|right|l|r)$/.test(lk)) return 85;
    if (/^blink[._-]?(?:left|right|l|r)$/.test(lk)) return 80;
    if (/(?:^|[._\s-])(?:vrc\.?blink(?:[._-]?(?:left|right|l|r))?|blink(?:[._-]?(?:left|right|l|r))?|eye[._-]?blink(?:[._-]?(?:left|right|l|r))?|eyeblink(?:[._-]?(?:left|right|l|r))?|eye[._-]?close(?:d)?(?:[._-]?(?:left|right|l|r))?|eyes[._-]?close(?:d)?|close[._-]?eyes?(?:[._-]?(?:l|r))?|fcl_eye_close(?:_[lr])?|mabataki|まばたき|閉じ目|目閉じ|両目閉じ|瞳閉じ)(?:$|[._\s-])/.test(lk)) {
      return 60;
    }
    return -1;
  };

  blendshapesById?.forEach((bindings) => {
    if (!Array.isArray(bindings) || bindings.length === 0) return;
    const k = bindings[0]?.key || '';
    const lk = k.toLowerCase().trim();
    const bScore = scoreBlinkKey(lk);
    if (bScore >= 0) {
      if (/(?:left|[._-]l$)/i.test(lk)) {
        blinkLeftCands.push({ key: k, bindings, score: bScore });
      } else if (/(?:right|[._-]r$)/i.test(lk)) {
        blinkRightCands.push({ key: k, bindings, score: bScore });
      } else {
        blinkCombinedCands.push({ key: k, bindings, score: bScore });
      }
    } else if (
      !/(?:half|brow)/i.test(lk) &&
      /(?:^|[._\s-])(?:wink(?:[._-]?(?:left|right|l|r))?|ウィンク)/i.test(lk)
    ) {
      pushMatch(winkFallback, k, bindings);
    } else if (/(?:smile|happy|joy|fun|fcl_all_joy|fcl_mth_fun|mouth[._-]?smile|niko|笑顔|にっこり)/i.test(lk)) {
      pushMatch(smile, k, bindings);
    } else if (/(?:relaxed|calm|soft|gentle|neutral[._-]?smile)/i.test(lk)) {
      pushMatch(relaxed, k, bindings);
    } else if (/blush|shy|tereru|cheek[._-]?red|赤面|照れ/i.test(lk)) {
      pushMatch(blush, k, bindings);
    } else if (/(?:surprised|shock|odoroki|fcl_all_surprised|驚き)/i.test(lk)) {
      pushMatch(surprised, k, bindings);
    } else if (/sleepy|drowsy|jiito|half[._-]?lid|眠い|ジト目/i.test(lk)) {
      pushMatch(sleepy, k, bindings);
    }
  });

  if (vrm?.expressionManager) {
    let vrmHasCombinedBlink = false;
    let vrmHasLeft = false;
    let vrmHasRight = false;
    vrm.expressionManager.expressions.forEach((expr) => {
      const len = expr.expressionName.toLowerCase();
      if (len === 'blink') vrmHasCombinedBlink = true;
    });
    vrm.expressionManager.expressions.forEach((expr) => {
      const en = expr.expressionName;
      const len = en.toLowerCase();
      const t = toggleByShapeName.get(len);
      if (len === 'blink') {
        blink.vrmExprNames.push(en);
        if (t && !blink.toggleItems.includes(t)) blink.toggleItems.push(t);
      } else if (
        !vrmHasCombinedBlink &&
        !vrmHasLeft &&
        (len === 'blinkleft' || len === 'blink_l')
      ) {
        vrmHasLeft = true;
        blink.vrmExprNames.push(en);
        if (t && !blink.toggleItems.includes(t)) blink.toggleItems.push(t);
      } else if (
        !vrmHasCombinedBlink &&
        !vrmHasRight &&
        (len === 'blinkright' || len === 'blink_r')
      ) {
        vrmHasRight = true;
        blink.vrmExprNames.push(en);
        if (t && !blink.toggleItems.includes(t)) blink.toggleItems.push(t);
      } else if (len === 'happy' || len === 'joy' || len === 'fun') {
        smile.vrmExprNames.push(en);
        if (t && !smile.toggleItems.includes(t)) smile.toggleItems.push(t);
      } else if (len === 'relaxed') {
        relaxed.vrmExprNames.push(en);
        if (t && !relaxed.toggleItems.includes(t)) relaxed.toggleItems.push(t);
      } else if (len === 'surprised') {
        surprised.vrmExprNames.push(en);
        if (t && !surprised.toggleItems.includes(t)) surprised.toggleItems.push(t);
      }
    });
  }

  // Only drive raw blink morph bindings if VRM ExpressionManager isn't already driving them!
  if (blink.vrmExprNames.length === 0) {
    if (blinkCombinedCands.length > 0) {
      blinkCombinedCands.sort((a, b) => b.score - a.score);
      const best = blinkCombinedCands[0];
      pushMatch(blink, best.key, best.bindings);
    } else {
      if (blinkLeftCands.length > 0) {
        blinkLeftCands.sort((a, b) => b.score - a.score);
        pushMatch(blink, blinkLeftCands[0].key, blinkLeftCands[0].bindings);
      }
      if (blinkRightCands.length > 0) {
        blinkRightCands.sort((a, b) => b.score - a.score);
        pushMatch(blink, blinkRightCands[0].key, blinkRightCands[0].bindings);
      }
      if (blink.bindings.length === 0 && winkFallback.bindings.length > 0) {
        blink.bindings.push(...winkFallback.bindings);
        blink.toggleItems.push(...winkFallback.toggleItems);
      }
    }
  }

  return {
    blink,
    smile,
    relaxed,
    blush,
    surprised,
    sleepy,
    manualConflictToggles,
    restLeftEyeQ: bones.leftEye ? bones.leftEye.quaternion.clone() : null,
    restRightEyeQ: bones.rightEye ? bones.rightEye.quaternion.clone() : null,
  };
}
