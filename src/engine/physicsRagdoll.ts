import { VRM, VRMHumanBoneName } from '@pixiv/three-vrm';
import * as CANNON from 'cannon-es';
import * as THREE from 'three';
import {
  CharacterPhysicsMode,
  GrabBehavior,
  ModelToggleItem,
  RoomTheme,
} from '../types/sanctuary';
import {
  BlendshapeBinding,
  LoadedAvatarAsset,
  releasePooledAvatarAsset,
} from './modelStorage';
import { createContactShadowTexture } from './proceduralTextures';

export const COLLISION_GROUP_ENV = 1;
export const COLLISION_GROUP_RAGDOLL = 2;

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

export interface SecondaryClothBone {
  bone: THREE.Object3D;
  restLocalQuat: THREE.Quaternion;
  localHangDir: THREE.Vector3;
  prevWorldPos: THREE.Vector3;
  vel: THREE.Vector3;
  stiffness: number;
  damping: number;
  maxAngle: number;
  gravityScale: number;
  isHairOrCloth: boolean;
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
  constraints: CANNON.Constraint[];
  constraintsAttached: boolean;
  pinnedParts: Set<RagdollPartKey>;
  posedDirs: Partial<Record<RagdollPartKey, THREE.Vector3>>;
  posedQuats: Partial<Record<RagdollPartKey, THREE.Quaternion>>;
  hasCustomPelvisRot: boolean;
  clothBones: SecondaryClothBone[];
  bones: MappedBones;
  restHipsLocalPos: THREE.Vector3 | null;
  restHipsWorldPos: THREE.Vector3;
  restWorldQuats: Partial<Record<RagdollPartKey, THREE.Quaternion>>;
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
  contactShadow: THREE.Mesh;
  contactShadowMat: THREE.MeshBasicMaterial;
  life: LifelikeExpressions;
  nextBlinkAt: number;
  blinkVal: number;
  doubleBlinkQueued: boolean;
  grabReaction: number;
  saccadeTargetYaw: number;
  saccadeTargetPitch: number;
  nextSaccadeAt: number;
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
const _segA = new THREE.Vector3();
const _segB = new THREE.Vector3();
const _segClosest = new THREE.Vector3();
const _limbOrigin = new THREE.Vector3();
const _limbMid = new THREE.Vector3();
const _limbAim = new THREE.Vector3();
const _clothCurPos = new THREE.Vector3();
const _clothVelStep = new THREE.Vector3();
const _clothDesiredW = new THREE.Vector3();
const _clothDesiredL = new THREE.Vector3();
const _clothRestW = new THREE.Vector3();
const _clothSwingQ = new THREE.Quaternion();
const _clothTargetQ = new THREE.Quaternion();
const _clothColCenter = new THREE.Vector3();
const _clothPush = new THREE.Vector3();
const _tmpEuler = new THREE.Euler();
const _tmpPlaneQuat = new THREE.Quaternion().setFromEuler(
  new THREE.Euler(-Math.PI / 2, 0, 0)
);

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
  private gravityEnabled = true;
  private grabBehavior: GrabBehavior = 'physics';
  private readonly envBodies: CANNON.Body[] = [];
  private readonly xrPlaneBodies = new Map<
    object,
    { body: CANNON.Body; lastChanged: number; shadowMesh: THREE.Mesh | null }
  >();
  private readonly xrMeshBodies = new Map<
    object,
    { body: CANNON.Body; lastChanged: number }
  >();
  private readonly xrBoundsBodies: CANNON.Body[] = [];
  private readonly xrShadowMat = new THREE.ShadowMaterial({ opacity: 0.34 });
  private contactShadowTex: THREE.CanvasTexture | null = null;
  private xrSyncTick = 0;
  private roomScalePolygon: { x: number; z: number }[] = [];
  private roomScaleCenter = new THREE.Vector3(0, 0, -0.5);
  private readonly ragdollMat: CANNON.Material;
  private readonly envMat: CANNON.Material;
  private readonly activeGrabs = new Map<
    string,
    {
      instance: PhysicsCharacterInstance;
      partKey: RagdollPartKey;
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
    this.world.broadphase = new CANNON.SAPBroadphase(this.world);
    const solver = new CANNON.GSSolver();
    solver.iterations = 10;
    solver.tolerance = 0.001;
    this.world.solver = solver;

    this.ragdollMat = new CANNON.Material('ragdoll');
    this.envMat = new CANNON.Material('env');
    this.world.addContactMaterial(
      new CANNON.ContactMaterial(this.ragdollMat, this.envMat, {
        friction: 0.65,
        restitution: 0.04,
      })
    );

    this.rebuildEnvironmentColliders('loft');
  }

  public setGravityEnabled(
    enabled: boolean,
    instances?: PhysicsCharacterInstance[]
  ): void {
    const changed = this.gravityEnabled !== enabled;
    this.gravityEnabled = enabled;
    this.world.gravity.set(0, enabled ? -9.81 : 0, 0);

    // Wake every body immediately so gravity changes take effect right away
    for (const b of this.world.bodies) {
      if (b.mass > 0) {
        b.wakeUp();
        if (changed && !enabled) {
          // Gentle zero-G float lift off floor/furniture
          b.velocity.y += b.position.y < 0.45 ? 0.28 : 0.08;
        }
      }
    }

    if (changed && !enabled && instances) {
      for (const inst of instances) {
        if (inst.mode !== 'sleep' && !inst.pinnedParts.has('pelvis')) {
          const p = inst.bodies.pelvis;
          p.angularFactor.set(1, 1, 1);
          p.velocity.y = Math.max(p.velocity.y, 0.24);
          p.wakeUp();
        }
      }
    }
  }

  public getGravityEnabled(): boolean {
    return this.gravityEnabled;
  }

  public setGrabBehavior(behavior: GrabBehavior): void {
    this.grabBehavior = behavior;
  }

  public getGrabBehavior(): GrabBehavior {
    return this.grabBehavior;
  }

  public findNearestGrabbable(
    worldPos: THREE.Vector3,
    maxDist: number,
    instances: PhysicsCharacterInstance[],
    outHitPoint: THREE.Vector3
  ): {
    instance: PhysicsCharacterInstance;
    partKey: RagdollPartKey;
    distance: number;
  } | null {
    let bestScore = maxDist;
    let bestDist = maxDist;
    let bestInst: PhysicsCharacterInstance | null = null;
    let bestKey: RagdollPartKey = 'pelvis';

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const k = ALL_PART_KEYS[p];
        const b = inst.bodies[k];
        const halfLen = inst.partCapsuleHalfLen[k] * inst.scale;
        const radius = inst.partCapsuleRadius[k] * inst.scale;

        _tmpQuat.set(
          b.quaternion.x,
          b.quaternion.y,
          b.quaternion.z,
          b.quaternion.w
        );
        _tmpVec.set(0, halfLen, 0).applyQuaternion(_tmpQuat);
        _segA.set(
          b.position.x - _tmpVec.x,
          b.position.y - _tmpVec.y,
          b.position.z - _tmpVec.z
        );
        _segB.set(
          b.position.x + _tmpVec.x,
          b.position.y + _tmpVec.y,
          b.position.z + _tmpVec.z
        );
        closestPointOnSegment(worldPos, _segA, _segB, _segClosest);
        const rawDist = worldPos.distanceTo(_segClosest);
        const surfDist = Math.max(0, rawDist - radius * 0.65);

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
    }

    return bestInst
      ? { instance: bestInst, partKey: bestKey, distance: bestDist }
      : null;
  }

  public updatePartHighlights(
    instances: PhysicsCharacterInstance[],
    hovered: Map<PhysicsCharacterInstance, Set<RagdollPartKey>>,
    grabbed: Map<PhysicsCharacterInstance, Set<RagdollPartKey>>,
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
    }
  }

  public clearXrRoomColliders(scene: THREE.Scene): void {
    this.xrPlaneBodies.forEach((entry) => {
      this.world.removeBody(entry.body);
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

    this.xrBoundsBodies.forEach((b) => this.world.removeBody(b));
    this.xrBoundsBodies.length = 0;
    this.xrSyncTick = 0;
    this.roomScalePolygon = [];
    this.roomScaleCenter.set(0, 0, -0.5);
  }

  public clampToRoomScale(
    desired: THREE.Vector3,
    theme: RoomTheme = 'loft'
  ): THREE.Vector3 {
    const out = desired.clone();
    out.y = Math.max(0.35, out.y);

    if (this.roomScalePolygon.length >= 3) {
      const margin = 0.48;
      const isSafe = (x: number, z: number) =>
        isPointInPolygon(x, z, this.roomScalePolygon) &&
        minDistToPolygonEdges(x, z, this.roomScalePolygon) >= margin;

      if (!isSafe(out.x, out.z)) {
        let placed = false;
        for (const t of [0.75, 0.5, 0.25, 0]) {
          const tx = THREE.MathUtils.lerp(this.roomScaleCenter.x, out.x, t);
          const tz = THREE.MathUtils.lerp(this.roomScaleCenter.z, out.z, t);
          if (isSafe(tx, tz)) {
            out.x = tx;
            out.z = tz;
            placed = true;
            break;
          }
        }
        if (!placed) {
          out.x = this.roomScaleCenter.x;
          out.z = this.roomScaleCenter.z;
        }
      }
      return out;
    }

    if (theme === 'loft') {
      out.x = THREE.MathUtils.clamp(out.x, -1.1, 1.1);
      out.z = THREE.MathUtils.clamp(out.z, -0.95, 1.4);
    } else if (theme === 'tatami') {
      out.x = THREE.MathUtils.clamp(out.x, -1.2, 1.2);
      out.z = THREE.MathUtils.clamp(out.z, -1.1, 1.4);
    } else {
      out.x = THREE.MathUtils.clamp(out.x, -1.4, 1.4);
      out.z = THREE.MathUtils.clamp(out.z, -1.4, 1.4);
    }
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

    let spawnDist = 0.82;
    const from = new CANNON.Vec3(
      camPos.x,
      Math.max(0.75, camPos.y - 0.35),
      camPos.z
    );
    const to = new CANNON.Vec3(
      camPos.x + dir.x * 1.1,
      from.y,
      camPos.z + dir.z * 1.1
    );
    const wallHit = new CANNON.RaycastResult();
    this.world.raycastClosest(
      from,
      to,
      { collisionFilterMask: COLLISION_GROUP_ENV, skipBackfaces: true },
      wallHit
    );
    if (wallHit.hasHit) {
      spawnDist = Math.min(spawnDist, Math.max(0.2, wallHit.distance - 0.45));
    }

    const desired = new THREE.Vector3(
      camPos.x + dir.x * spawnDist,
      0.35,
      camPos.z + dir.z * spawnDist
    );
    const clamped = this.clampToRoomScale(desired, theme);

    const downFrom = new CANNON.Vec3(
      clamped.x,
      Math.max(1.8, camPos.y),
      clamped.z
    );
    const downTo = new CANNON.Vec3(clamped.x, -0.5, clamped.z);
    const floorHit = new CANNON.RaycastResult();
    this.world.raycastClosest(
      downFrom,
      downTo,
      { collisionFilterMask: COLLISION_GROUP_ENV, skipBackfaces: true },
      floorHit
    );
    if (floorHit.hasHit) {
      clamped.y = Math.max(0.05, floorHit.hitPointWorld.y + 0.18);
    }

    return clamped;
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
      this.xrBoundsBodies.length === 0 &&
      boundsSource?.boundsGeometry &&
      boundsSource.boundsGeometry.length >= 3
    ) {
      const pts = boundsSource.boundsGeometry;
      this.roomScalePolygon = pts.map((p) => ({ x: p.x, z: p.z }));

      let cx = 0;
      let cz = 0;
      for (const p of pts) {
        cx += p.x;
        cz += p.z;
      }
      this.roomScaleCenter.set(cx / pts.length, 0, cz / pts.length);

      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        const len = Math.hypot(b.x - a.x, b.z - a.z);
        if (len < 0.05) continue;
        const wall = new CANNON.Body({
          mass: 0,
          material: this.envMat,
          collisionFilterGroup: COLLISION_GROUP_ENV,
          collisionFilterMask: COLLISION_GROUP_RAGDOLL,
        });
        wall.addShape(new CANNON.Box(new CANNON.Vec3(len * 0.5, 1.6, 0.08)));
        wall.position.set((a.x + b.x) * 0.5, 1.6, (a.z + b.z) * 0.5);
        wall.quaternion.setFromEuler(0, -Math.atan2(b.z - a.z, b.x - a.x), 0);
        this.world.addBody(wall);
        this.xrBoundsBodies.push(wall);
      }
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
        const width = Math.max(0.12, maxX - minX);
        const depth = Math.max(0.12, maxZ - minZ);
        const cx = (minX + maxX) * 0.5;
        const cz = (minZ + maxZ) * 0.5;
        const thickness = 0.06;

        if (existing) {
          this.world.removeBody(existing.body);
          if (existing.shadowMesh) {
            scene.remove(existing.shadowMesh);
            existing.shadowMesh.geometry.dispose();
          }
        }

        const localCenter = new THREE.Vector3(cx, -thickness * 0.5, cz);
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
        ).add(localCenter.clone().applyQuaternion(worldQuat));

        _tmpUp.set(0, 1, 0).applyQuaternion(worldQuat);
        const isCeiling =
          plane.semanticLabel === 'ceiling' ||
          (worldPos.y > 1.85 && Math.abs(_tmpUp.y) > 0.7);
        if (isCeiling) return;

        const body = new CANNON.Body({
          mass: 0,
          material: this.envMat,
          collisionFilterGroup: COLLISION_GROUP_ENV,
          collisionFilterMask: COLLISION_GROUP_RAGDOLL,
        });
        body.addShape(
          new CANNON.Box(
            new CANNON.Vec3(width * 0.5, thickness * 0.5, depth * 0.5)
          )
        );
        body.position.set(worldPos.x, worldPos.y, worldPos.z);
        body.quaternion.set(worldQuat.x, worldQuat.y, worldQuat.z, worldQuat.w);
        this.world.addBody(body);

        let shadowMesh: THREE.Mesh | null = null;
        if (Math.abs(_tmpUp.y) > 0.7) {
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
          lastChanged: plane.lastChangedTime,
          shadowMesh,
        });
      });

      Array.from(this.xrPlaneBodies.entries()).forEach(([plane, entry]) => {
        if (!seen.has(plane)) {
          this.world.removeBody(entry.body);
          if (entry.shadowMesh) {
            scene.remove(entry.shadowMesh);
            entry.shadowMesh.geometry.dispose();
          }
          this.xrPlaneBodies.delete(plane);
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

        const isRoomShell =
          mesh.semanticLabel === 'global_mesh' ||
          mesh.semanticLabel === 'room' ||
          (hx > 1.05 && hz > 1.05 && hy > 0.85) ||
          hx * hy * hz > 1.8;
        if (isRoomShell) {
          return;
        }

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

        const body = new CANNON.Body({
          mass: 0,
          material: this.envMat,
          collisionFilterGroup: COLLISION_GROUP_ENV,
          collisionFilterMask: COLLISION_GROUP_RAGDOLL,
        });
        body.addShape(new CANNON.Box(new CANNON.Vec3(hx, hy, hz)));
        body.position.set(worldPos.x, worldPos.y, worldPos.z);
        body.quaternion.set(worldQuat.x, worldQuat.y, worldQuat.z, worldQuat.w);
        this.world.addBody(body);

        this.xrMeshBodies.set(mesh, {
          body,
          lastChanged: mesh.lastChangedTime,
        });
      });

      Array.from(this.xrMeshBodies.entries()).forEach(([mesh, entry]) => {
        if (!seenMeshes.has(mesh)) {
          this.world.removeBody(entry.body);
          this.xrMeshBodies.delete(mesh);
        }
      });
    }
  }

  public rebuildEnvironmentColliders(theme: RoomTheme): void {
    this.envBodies.forEach((b) => this.world.removeBody(b));
    this.envBodies.length = 0;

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

    if (theme === 'passthrough') return;

    const addBox = (
      x: number,
      y: number,
      z: number,
      hx: number,
      hy: number,
      hz: number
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
    };

    if (theme === 'loft') {
      addBox(-0.1, 0.22, -1.44, 1.15, 0.22, 0.45);
      addBox(-0.1, 0.65, -1.86, 1.18, 0.3, 0.12);
      addBox(-1.75, 0.22, 0.55, 0.46, 0.22, 0.9);
      addBox(0.05, 0.22, -0.25, 0.59, 0.22, 0.34);
      addBox(1.55, 0.215, 0.48, 0.38, 0.215, 0.38);
      addBox(0, 1.8, -2.6, 4.2, 1.8, 0.1);
      addBox(-3.45, 1.8, 1.0, 0.1, 1.8, 4.2);
    } else if (theme === 'tatami') {
      addBox(0, 0.19, -0.35, 0.65, 0.19, 0.55);
      addBox(-1.75, 0.11, 0.65, 0.48, 0.11, 0.92);
      addBox(0, 1.4, -2.45, 3.3, 1.4, 0.1);
    } else if (theme === 'terrace') {
      addBox(-0.05, 0.22, -1.35, 1.1, 0.22, 0.44);
      addBox(-1.68, 0.21, 0.5, 0.45, 0.21, 0.9);
      addBox(0, 0.225, -0.25, 0.52, 0.225, 0.52);
      addBox(0, 0.52, -2.55, 3.6, 0.52, 0.06);
    }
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
    const spawnPos = this.clampToRoomScale(desiredPos, theme);
    const instanceId = `inst_${Date.now()}_${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const visualRoot = asset.sceneRoot;
    visualRoot.position.set(0, 0, 0);
    visualRoot.quaternion.identity();
    visualRoot.scale.setScalar(1);
    scene.add(visualRoot);

    const bones = extractMappedBones(visualRoot, asset.vrm);
    visualRoot.updateMatrixWorld(true);

    const restHipsLocalPos = bones.hips ? bones.hips.position.clone() : null;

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
        Math.abs(v.x) < 2.5 &&
        v.y >= -0.2 &&
        v.y < 2.8 &&
        Math.abs(v.z) < 2.5;
      return valid ? v : fallback.clone();
    };

    const rPelvis = getLocalAvatarPos(bones.hips, new THREE.Vector3(0, 0.88, 0));
    const rTorso = getLocalAvatarPos(
      bones.chest ?? bones.spine,
      new THREE.Vector3(0, 1.18, 0)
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

    const minAvatarY = Math.min(rLShin.y, rRShin.y, rPelvis.y - 0.5);
    const safeOffsetY = Math.max(0.35, spawnPos.y) - Math.min(0, minAvatarY);
    const worldOffset = new THREE.Vector3(spawnPos.x, safeOffsetY, spawnPos.z);

    const pPelvis = rPelvis.clone().add(worldOffset);
    const pTorso = rTorso.clone().add(worldOffset);
    const pHead = rHead.clone().add(worldOffset);
    const pLUA = rLUA.clone().add(worldOffset);
    const pLLA = rLLA.clone().add(worldOffset);
    const pRUA = rRUA.clone().add(worldOffset);
    const pRLA = rRLA.clone().add(worldOffset);
    const pLThigh = rLThigh.clone().add(worldOffset);
    const pLShin = rLShin.clone().add(worldOffset);
    const pRThigh = rRThigh.clone().add(worldOffset);
    const pRShin = rRShin.clone().add(worldOffset);

    const pelvisOffsetFromFloor = Math.max(0.68, Math.min(1.35, rPelvis.y));

    const makeBody = (
      mass: number,
      pos: THREE.Vector3,
      hx: number,
      hy: number,
      hz: number
    ) => {
      const b = new CANNON.Body({
        mass,
        material: this.ragdollMat,
        linearDamping: 0.34,
        angularDamping: 0.76,
        collisionFilterGroup: COLLISION_GROUP_RAGDOLL,
        collisionFilterMask: COLLISION_GROUP_ENV,
      });
      b.addShape(new CANNON.Box(new CANNON.Vec3(hx, hy, hz)));
      b.position.set(pos.x, pos.y, pos.z);
      this.world.addBody(b);
      return b;
    };

    const bodies: Record<RagdollPartKey, CANNON.Body> = {
      pelvis: makeBody(14, pPelvis, 0.11, 0.09, 0.09),
      torso: makeBody(18, pTorso, 0.12, 0.16, 0.09),
      head: makeBody(5, pHead, 0.1, 0.11, 0.1),
      leftUpperArm: makeBody(2.5, pLUA, 0.045, 0.11, 0.045),
      leftLowerArm: makeBody(1.8, pLLA, 0.04, 0.11, 0.04),
      rightUpperArm: makeBody(2.5, pRUA, 0.045, 0.11, 0.045),
      rightLowerArm: makeBody(1.8, pRLA, 0.04, 0.11, 0.04),
      leftThigh: makeBody(5.5, pLThigh, 0.065, 0.16, 0.065),
      leftShin: makeBody(3.5, pLShin, 0.055, 0.17, 0.055),
      rightThigh: makeBody(5.5, pRThigh, 0.065, 0.16, 0.065),
      rightShin: makeBody(3.5, pRShin, 0.055, 0.17, 0.055),
    };

    const constraints: CANNON.Constraint[] = [];
    const isFiniteVec = (v: CANNON.Vec3) =>
      Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);

    const link = (
      bodyA: CANNON.Body,
      bodyB: CANNON.Body,
      worldJoint: THREE.Vector3,
      angle = 0.7,
      twist = 0.4
    ) => {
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
      if (!isFiniteVec(pivotA) || !isFiniteVec(pivotB)) return;
      const c = new CANNON.ConeTwistConstraint(bodyA, bodyB, {
        pivotA,
        pivotB,
        axisA: new CANNON.Vec3(0, 1, 0),
        axisB: new CANNON.Vec3(0, 1, 0),
        angle,
        twistAngle: twist,
      });
      this.world.addConstraint(c);
      constraints.push(c);
    };

    const mid = (a: THREE.Vector3, b: THREE.Vector3) =>
      a.clone().add(b).multiplyScalar(0.5);

    link(bodies.pelvis, bodies.torso, mid(pPelvis, pTorso), 0.5, 0.35);
    link(bodies.torso, bodies.head, mid(pTorso, pHead), 0.55, 0.45);
    link(bodies.torso, bodies.leftUpperArm, pLUA, 1.15, 0.7);
    link(bodies.leftUpperArm, bodies.leftLowerArm, pLLA, 0.9, 0.35);
    link(bodies.torso, bodies.rightUpperArm, pRUA, 1.15, 0.7);
    link(bodies.rightUpperArm, bodies.rightLowerArm, pRLA, 0.9, 0.35);
    link(bodies.pelvis, bodies.leftThigh, pLThigh, 0.95, 0.35);
    link(bodies.leftThigh, bodies.leftShin, pLShin, 0.85, 0.2);
    link(bodies.pelvis, bodies.rightThigh, pRThigh, 0.95, 0.35);
    link(bodies.rightThigh, bodies.rightShin, pRShin, 0.85, 0.2);

    bodies.torso.angularVelocity.set(
      (Math.random() - 0.5) * 0.6,
      (Math.random() - 0.5) * 0.3,
      (Math.random() - 0.5) * 0.6
    );

    // Smooth anatomical Capsule/Sphere proxies (zero big rectangular boxes!)
    const colliderProxyGroup = new THREE.Group();
    const proxies = {} as Record<RagdollPartKey, THREE.Mesh>;
    const proxyMats = {} as Record<RagdollPartKey, THREE.ShaderMaterial>;

    const armSpanL = Math.max(0.14, Math.min(0.32, rLUA.distanceTo(rLLA)));
    const forearmSpanL = Math.max(0.14, Math.min(0.3, rLLA.distanceTo(rLHand)));
    const armSpanR = Math.max(0.14, Math.min(0.32, rRUA.distanceTo(rRLA)));
    const forearmSpanR = Math.max(0.14, Math.min(0.3, rRLA.distanceTo(rRHand)));
    const thighSpan = Math.max(0.2, Math.min(0.42, rLThigh.distanceTo(rLShin)));
    const shinSpan = Math.max(0.22, Math.min(0.44, rLShin.distanceTo(rLFoot)));

    const partSpecs: Record<
      RagdollPartKey,
      { radius: number; halfLen: number; isSphere?: boolean }
    > = {
      pelvis: { radius: 0.115, halfLen: 0.05 },
      torso: { radius: 0.125, halfLen: 0.11 },
      head: { radius: 0.115, halfLen: 0.0, isSphere: true },
      leftUpperArm: { radius: 0.055, halfLen: armSpanL * 0.42 },
      leftLowerArm: { radius: 0.048, halfLen: forearmSpanL * 0.44 },
      rightUpperArm: { radius: 0.055, halfLen: armSpanR * 0.42 },
      rightLowerArm: { radius: 0.048, halfLen: forearmSpanR * 0.44 },
      leftThigh: { radius: 0.075, halfLen: thighSpan * 0.42 },
      leftShin: { radius: 0.06, halfLen: shinSpan * 0.44 },
      rightThigh: { radius: 0.075, halfLen: thighSpan * 0.42 },
      rightShin: { radius: 0.06, halfLen: shinSpan * 0.44 },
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

    const clothBones = extractSecondaryClothBones(
      visualRoot,
      bones,
      asset.vrm,
      asset.physBoneNames
    );
    const life = extractLifelikeExpressions(
      asset.blendshapesById,
      asset.toggles,
      asset.vrm,
      bones
    );

    return {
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
      posedDirs: {},
      posedQuats: {},
      hasCustomPelvisRot: false,
      clothBones,
      bones,
      restHipsLocalPos,
      restHipsWorldPos: rPelvis.clone(),
      restWorldQuats,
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
      contactShadow,
      contactShadowMat,
      life,
      nextBlinkAt: 1.8 + Math.random() * 2.5,
      blinkVal: 0,
      doubleBlinkQueued: false,
      grabReaction: 0,
      saccadeTargetYaw: 0,
      saccadeTargetPitch: 0,
      nextSaccadeAt: 2.0,
    };
  }

  public setCharacterMode(
    inst: PhysicsCharacterInstance,
    mode: CharacterPhysicsMode
  ): void {
    inst.mode = mode;
    inst.pinnedParts.clear();
    inst.posedDirs = {};
    inst.posedQuats = {};
    inst.hasCustomPelvisRot = false;
    const pelvis = inst.bodies.pelvis;

    if (mode === 'sleep') {
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        b.type = CANNON.Body.DYNAMIC;
        b.collisionFilterMask = COLLISION_GROUP_ENV;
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
      ALL_PART_KEYS.forEach((k) => {
        if (k === 'pelvis') return;
        const b = inst.bodies[k];
        b.type = CANNON.Body.KINEMATIC;
        b.collisionFilterMask = 0;
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
      });

      const targetOffset =
        mode === 'sit'
          ? inst.pelvisOffsetFromFloor * 0.56 * inst.scale
          : inst.pelvisOffsetFromFloor * inst.scale;

      pelvis.type = CANNON.Body.DYNAMIC;
      pelvis.collisionFilterMask = COLLISION_GROUP_ENV;
      pelvis.angularFactor.set(1, 1, 1);
      pelvis.angularVelocity.set(0, 0, 0);
      pelvis.velocity.set(0, 0, 0);
      pelvis.quaternion.setFromEuler(0, 0, 0);
      if (pelvis.position.y < targetOffset) {
        pelvis.position.y = targetOffset;
      }
      pelvis.wakeUp();
    }
  }

  public resetPose(inst: PhysicsCharacterInstance): void {
    inst.posedDirs = {};
    inst.posedQuats = {};
    inst.hasCustomPelvisRot = false;
    if (inst.mode !== 'sleep') {
      inst.bodies.pelvis.quaternion.setFromEuler(0, 0, 0);
      inst.bodies.pelvis.angularVelocity.set(0, 0, 0);
      inst.bodies.pelvis.wakeUp();
    }
  }

  public unpinCharacter(inst: PhysicsCharacterInstance): void {
    if (inst.pinnedParts.size === 0) return;
    inst.pinnedParts.clear();
    if (inst.mode === 'sleep') {
      ALL_PART_KEYS.forEach((k) => {
        const b = inst.bodies[k];
        b.type = CANNON.Body.DYNAMIC;
        b.collisionFilterMask = COLLISION_GROUP_ENV;
        b.angularFactor.set(1, 1, 1);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);
        b.wakeUp();
      });
    } else {
      const pelvis = inst.bodies.pelvis;
      pelvis.type = CANNON.Body.DYNAMIC;
      pelvis.collisionFilterMask = COLLISION_GROUP_ENV;
      pelvis.angularFactor.set(1, 1, 1);
      pelvis.velocity.set(0, 0, 0);
      pelvis.angularVelocity.set(0, 0, 0);
      pelvis.wakeUp();
    }
  }

  public setCharacterScale(
    inst: PhysicsCharacterInstance,
    newScale: number
  ): void {
    const clamped = Math.max(0.25, Math.min(1.4, newScale));
    inst.scale = clamped;
    inst.visualRoot.scale.setScalar(clamped);
    inst.colliderProxyGroup.scale.setScalar(clamped);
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
    b.type = CANNON.Body.DYNAMIC;
    b.collisionFilterMask = COLLISION_GROUP_ENV;
    b.angularFactor.set(1, 1, 1);
    b.wakeUp();
  }

  private setPartPinned(inst: PhysicsCharacterInstance, key: RagdollPartKey): void {
    const b = inst.bodies[key];
    inst.pinnedParts.add(key);
    b.type = CANNON.Body.KINEMATIC;
    b.collisionFilterMask = 0;
    b.velocity.set(0, 0, 0);
    b.angularVelocity.set(0, 0, 0);
  }

  public startGrab(
    grabId: string,
    inst: PhysicsCharacterInstance,
    partKey: RagdollPartKey,
    worldHitPoint: THREE.Vector3,
    worldQuat?: THREE.Quaternion
  ): void {
    this.endGrab(grabId);
    const heldKey: RagdollPartKey = partKey;
    const pinMode = this.grabBehavior === 'pin';
    inst.grabReaction = 1.0;

    if (inst.mode === 'sleep') {
      if (pinMode) {
        if (heldKey !== 'pelvis' && heldKey !== 'torso') {
          this.setPartPinned(inst, 'pelvis');
          this.setPartPinned(inst, 'torso');
        }
        this.setPartPinned(inst, heldKey);
        if (heldKey === 'leftUpperArm' && !inst.pinnedParts.has('leftLowerArm')) {
          this.setPartDynamic(inst, 'leftLowerArm');
        } else if (
          heldKey === 'rightUpperArm' &&
          !inst.pinnedParts.has('rightLowerArm')
        ) {
          this.setPartDynamic(inst, 'rightLowerArm');
        } else if (heldKey === 'leftThigh' && !inst.pinnedParts.has('leftShin')) {
          this.setPartDynamic(inst, 'leftShin');
        } else if (heldKey === 'rightThigh' && !inst.pinnedParts.has('rightShin')) {
          this.setPartDynamic(inst, 'rightShin');
        }
      } else {
        this.unpinCharacter(inst);
        const targetBody = inst.bodies[heldKey];
        targetBody.linearDamping = 0.72;
        targetBody.angularDamping = 0.88;
        targetBody.wakeUp();
        if (heldKey !== 'pelvis') {
          inst.bodies.pelvis.linearDamping = 0.68;
          inst.bodies.pelvis.angularDamping = 0.85;
        }
      }
    } else {
      // Pose Mode (stand / sit): allow grabbing & posing ANY limb OR moving/rotating pelvis!
      if (heldKey === 'pelvis') {
        if (pinMode) {
          this.setPartPinned(inst, 'pelvis');
        } else {
          this.unpinCharacter(inst);
          inst.bodies.pelvis.angularFactor.set(1, 1, 1);
          inst.bodies.pelvis.linearDamping = 0.72;
          inst.bodies.pelvis.angularDamping = 0.88;
          inst.bodies.pelvis.wakeUp();
        }
      } else if (pinMode) {
        this.setPartPinned(inst, 'pelvis');
      }
    }

    const targetBody = inst.bodies[heldKey];
    const offset = new THREE.Vector3(
      worldHitPoint.x - targetBody.position.x,
      worldHitPoint.y - targetBody.position.y,
      worldHitPoint.z - targetBody.position.z
    );

    const startPartQuat =
      heldKey === 'pelvis' || inst.mode === 'sleep'
        ? new THREE.Quaternion(
            targetBody.quaternion.x,
            targetBody.quaternion.y,
            targetBody.quaternion.z,
            targetBody.quaternion.w
          )
        : (inst.posedQuats[heldKey]?.clone() ?? new THREE.Quaternion());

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
    const heldBody = inst.bodies[entry.partKey];
    heldBody.linearDamping = 0.34;
    heldBody.angularDamping = 0.76;
    inst.bodies.pelvis.linearDamping = 0.34;
    inst.bodies.pelvis.angularDamping = 0.76;

    if (entry.wasPinMode || this.grabBehavior === 'pin') {
      if (inst.mode !== 'sleep') {
        this.setPartPinned(inst, 'pelvis');
      } else if (entry.partKey === 'pelvis' || entry.partKey === 'torso') {
        ALL_PART_KEYS.forEach((k) => this.setPartPinned(inst, k));
      } else {
        this.setPartPinned(inst, entry.partKey);
        if (entry.partKey === 'leftUpperArm') this.setPartPinned(inst, 'leftLowerArm');
        if (entry.partKey === 'rightUpperArm') this.setPartPinned(inst, 'rightLowerArm');
        if (entry.partKey === 'leftThigh') this.setPartPinned(inst, 'leftShin');
        if (entry.partKey === 'rightThigh') this.setPartPinned(inst, 'rightShin');
      }
    } else if (inst.mode === 'sleep' || entry.partKey === 'pelvis') {
      heldBody.velocity.scale(0.35, heldBody.velocity);
      heldBody.angularVelocity.scale(0.35, heldBody.angularVelocity);
      heldBody.wakeUp();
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
    scene.remove(inst.contactShadow);
    inst.contactShadow.geometry.dispose();
    inst.contactShadowMat.dispose();

    if (inst.isFromPool) {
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

  private applyPoseLimbAim(
    inst: PhysicsCharacterInstance,
    partKey: RagdollPartKey,
    desiredTargetW: THREE.Vector3,
    rotDeltaQ: THREE.Quaternion | null
  ): void {
    // Convert world target direction into root-local space so poses rotate cleanly with character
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
      if (rotDeltaQ) {
        // Rotate head/torso directly in character root space along all 3 axes
        _tmpQuat
          .copy(_tmpRootQuat)
          .multiply(rotDeltaQ)
          .multiply(inst.visualRoot.quaternion);
        inst.posedQuats[partKey] = (inst.posedQuats[partKey] ?? new THREE.Quaternion()).copy(
          _tmpQuat
        );
      } else {
        const originBone =
          partKey === 'head'
            ? inst.bones.head
            : (inst.bones.spine ?? inst.bones.chest);
        if (originBone) {
          originBone.getWorldPosition(_limbOrigin);
          _limbAim.subVectors(desiredTargetW, _limbOrigin);
          if (_limbAim.lengthSq() > 0.002) {
            _limbAim.normalize().applyQuaternion(_tmpRootQuat);
            _tmpUp.set(0, 1, 0);
            _tmpDeltaQuat.setFromUnitVectors(_tmpUp, _limbAim);
            inst.posedQuats[partKey] = (
              inst.posedQuats[partKey] ?? new THREE.Quaternion()
            ).copy(_tmpDeltaQuat);
          }
        }
      }
      return;
    }

    if (partKey === 'leftUpperArm' && aimDirection(inst.bones.leftUpperArm, desiredTargetW, _tmpVec)) {
      inst.posedDirs.leftUpperArm = (inst.posedDirs.leftUpperArm ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'rightUpperArm' && aimDirection(inst.bones.rightUpperArm, desiredTargetW, _tmpVec)) {
      inst.posedDirs.rightUpperArm = (inst.posedDirs.rightUpperArm ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'leftLowerArm') {
      // 2-bone arm aim: guide upperArm slightly toward wrist target + point forearm toward wrist
      if (inst.bones.leftUpperArm && inst.bones.leftLowerArm) {
        inst.bones.leftUpperArm.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.002) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          // Slight outward/downward elbow bend unless stretched fully
          _limbMid
            .copy(_limbAim)
            .addScaledVector(inst.avatarForward, -0.25 * Math.max(0, 0.45 - dist))
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.18)
            .normalize();
          inst.posedDirs.leftUpperArm = (
            inst.posedDirs.leftUpperArm ?? new THREE.Vector3()
          ).copy(_limbMid);
        }
      }
      if (aimDirection(inst.bones.leftLowerArm, desiredTargetW, _tmpVec)) {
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
        if (_limbAim.lengthSq() > 0.002) {
          const dist = _limbAim.length();
          _limbAim.normalize().applyQuaternion(_tmpRootQuat);
          _limbMid
            .copy(_limbAim)
            .addScaledVector(inst.avatarForward, -0.25 * Math.max(0, 0.45 - dist))
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.18)
            .normalize();
          inst.posedDirs.rightUpperArm = (
            inst.posedDirs.rightUpperArm ?? new THREE.Vector3()
          ).copy(_limbMid);
        }
      }
      if (aimDirection(inst.bones.rightLowerArm, desiredTargetW, _tmpVec)) {
        inst.posedDirs.rightLowerArm = (
          inst.posedDirs.rightLowerArm ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
      return;
    }

    if (partKey === 'leftThigh' && aimDirection(inst.bones.leftUpperLeg, desiredTargetW, _tmpVec)) {
      inst.posedDirs.leftThigh = (inst.posedDirs.leftThigh ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'rightThigh' && aimDirection(inst.bones.rightUpperLeg, desiredTargetW, _tmpVec)) {
      inst.posedDirs.rightThigh = (inst.posedDirs.rightThigh ?? new THREE.Vector3()).copy(_tmpVec);
      return;
    }
    if (partKey === 'leftShin') {
      if (inst.bones.leftUpperLeg) {
        inst.bones.leftUpperLeg.getWorldPosition(_limbOrigin);
        _limbAim.subVectors(desiredTargetW, _limbOrigin);
        if (_limbAim.lengthSq() > 0.002) {
          _limbAim
            .normalize()
            .applyQuaternion(_tmpRootQuat)
            .addScaledVector(inst.avatarForward, 0.35)
            .normalize();
          inst.posedDirs.leftThigh = (
            inst.posedDirs.leftThigh ?? new THREE.Vector3()
          ).copy(_limbAim);
        }
      }
      if (aimDirection(inst.bones.leftLowerLeg, desiredTargetW, _tmpVec)) {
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
        if (_limbAim.lengthSq() > 0.002) {
          _limbAim
            .normalize()
            .applyQuaternion(_tmpRootQuat)
            .addScaledVector(inst.avatarForward, 0.35)
            .normalize();
          inst.posedDirs.rightThigh = (
            inst.posedDirs.rightThigh ?? new THREE.Vector3()
          ).copy(_limbAim);
        }
      }
      if (aimDirection(inst.bones.rightLowerLeg, desiredTargetW, _tmpVec)) {
        inst.posedDirs.rightShin = (
          inst.posedDirs.rightShin ?? new THREE.Vector3()
        ).copy(_tmpVec);
      }
    }
  }

  public step(
    delta: number,
    elapsed: number,
    instances: PhysicsCharacterInstance[]
  ): void {
    // 1) Process active grabs cleanly BEFORE physics integration
    this.activeGrabs.forEach((grab) => {
      const inst = grab.instance;
      const b = inst.bodies[grab.partKey];
      const desiredX = grab.targetPos.x - grab.offset.x;
      const desiredY = Math.max(0.08, grab.targetPos.y - grab.offset.y);
      const desiredZ = grab.targetPos.z - grab.offset.z;

      let rotDeltaQ: THREE.Quaternion | null = null;
      if (grab.hasCtrlQuat) {
        _tmpInvParentQ.copy(grab.startCtrlQuat).invert();
        _tmpDeltaQuat.copy(grab.currentCtrlQuat).multiply(_tmpInvParentQ);
        if (2 * Math.acos(Math.min(1, Math.abs(_tmpDeltaQuat.w))) > 0.015) {
          rotDeltaQ = _tmpDeltaQuat;
        }
      }

      if (inst.mode !== 'sleep' && grab.partKey !== 'pelvis') {
        // Pose Mode Limb Dragging: move limb directly toward hand with IK / aim!
        _tmpVecB.set(desiredX, desiredY, desiredZ);
        this.applyPoseLimbAim(inst, grab.partKey, _tmpVecB, rotDeltaQ);
        grab.prevBodyPos.set(desiredX, desiredY, desiredZ);
        return;
      }

      if (grab.wasPinMode || this.grabBehavior === 'pin') {
        const dx = desiredX - grab.prevBodyPos.x;
        const dy = desiredY - grab.prevBodyPos.y;
        const dz = desiredZ - grab.prevBodyPos.z;
        b.position.set(desiredX, desiredY, desiredZ);
        b.velocity.set(0, 0, 0);
        b.angularVelocity.set(0, 0, 0);

        if (rotDeltaQ) {
          _tmpQuat.copy(rotDeltaQ).multiply(grab.startPartQuat);
          b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
          if (inst.mode !== 'sleep' && grab.partKey === 'pelvis') {
            inst.hasCustomPelvisRot = true;
          }
        }

        if (
          inst.mode === 'sleep' &&
          (grab.partKey === 'pelvis' || grab.partKey === 'torso')
        ) {
          for (let p = 0; p < ALL_PART_KEYS.length; p++) {
            const pk = ALL_PART_KEYS[p];
            if (pk !== grab.partKey && inst.pinnedParts.has(pk)) {
              const pb = inst.bodies[pk];
              pb.position.x += dx;
              pb.position.y = Math.max(0.05, pb.position.y + dy);
              pb.position.z += dz;
            }
          }
        }
        grab.prevBodyPos.set(desiredX, desiredY, desiredZ);
      } else {
        // Physics Grab Mode: responsive PD velocity + gravity anti-sag + 3D orientation tracking!
        if (this.gravityEnabled) {
          b.applyForce(
            new CANNON.Vec3(0, b.mass * 9.81, 0),
            new CANNON.Vec3(0, 0, 0)
          );
        }
        const vx = THREE.MathUtils.clamp((desiredX - b.position.x) * 26, -12, 12);
        const vy = THREE.MathUtils.clamp((desiredY - b.position.y) * 26, -12, 12);
        const vz = THREE.MathUtils.clamp((desiredZ - b.position.z) * 26, -12, 12);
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
            const k = (angle / Math.max(0.001, s)) * 12;
            b.angularVelocity.set(
              THREE.MathUtils.clamp(_tmpQuat.x * k, -10, 10),
              THREE.MathUtils.clamp(_tmpQuat.y * k, -10, 10),
              THREE.MathUtils.clamp(_tmpQuat.z * k, -10, 10)
            );
            if (inst.mode !== 'sleep' && grab.partKey === 'pelvis') {
              inst.hasCustomPelvisRot = true;
            }
          } else {
            b.angularVelocity.scale(0.5, b.angularVelocity);
          }
        } else {
          b.angularVelocity.scale(0.6, b.angularVelocity);
        }
        b.wakeUp();
      }
    });

    this.world.step(1 / 60, delta, 3);

    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i];

      if (inst.mode === 'sleep') {
        const pelvis = inst.bodies.pelvis;
        if (inst.bones.hips) {
          inst.visualRoot.position.set(
            pelvis.position.x - inst.restHipsWorldPos.x * inst.scale,
            pelvis.position.y - inst.restHipsWorldPos.y * inst.scale,
            pelvis.position.z - inst.restHipsWorldPos.z * inst.scale
          );
          inst.visualRoot.quaternion.identity();
          inst.visualRoot.updateMatrixWorld(true);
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
          inst.visualRoot.updateMatrixWorld(true);
        }

        const driveBone = (
          partKey: RagdollPartKey,
          bone: THREE.Object3D | null
        ) => {
          if (!bone) return;
          const b = inst.bodies[partKey];
          const restW = inst.restWorldQuats[partKey];
          if (!restW) return;

          _tmpQuat
            .set(b.quaternion.x, b.quaternion.y, b.quaternion.z, b.quaternion.w)
            .multiply(restW);

          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            bone.quaternion.copy(_tmpInvParentQ).multiply(_tmpQuat);
          } else {
            bone.quaternion.copy(_tmpQuat);
          }
          bone.updateMatrixWorld(false);
        };

        driveBone('pelvis', inst.bones.hips);
        driveBone('torso', inst.bones.spine ?? inst.bones.chest);
        driveBone('head', inst.bones.head);
        driveBone('leftUpperArm', inst.bones.leftUpperArm);
        driveBone('leftLowerArm', inst.bones.leftLowerArm);
        driveBone('rightUpperArm', inst.bones.rightUpperArm);
        driveBone('rightLowerArm', inst.bones.rightLowerArm);
        driveBone('leftThigh', inst.bones.leftUpperLeg);
        driveBone('leftShin', inst.bones.leftLowerLeg);
        driveBone('rightThigh', inst.bones.rightUpperLeg);
        driveBone('rightShin', inst.bones.rightLowerLeg);

        // Subtle living chest breath even when resting in sleep mode
        const chestNode = inst.bones.chest ?? inst.bones.spine;
        if (chestNode) {
          const restBreath = Math.sin(elapsed * 1.45 + i) * 0.014;
          _tmpAxis.copy(inst.avatarRight);
          _tmpDeltaQuat.setFromAxisAngle(_tmpAxis, restBreath);
          chestNode.quaternion.multiply(_tmpDeltaQuat);
          chestNode.updateMatrixWorld(false);
        }
      } else {
        // Stand / Sit Pose Mode
        const pelvis = inst.bodies.pelvis;
        const targetOffset =
          inst.mode === 'sit'
            ? inst.pelvisOffsetFromFloor * 0.56 * inst.scale
            : inst.pelvisOffsetFromFloor * inst.scale;

        if (
          this.gravityEnabled &&
          !inst.grabbedBy &&
          !inst.pinnedParts.has('pelvis') &&
          pelvis.position.y <= targetOffset + 0.06
        ) {
          const err = targetOffset - pelvis.position.y;
          pelvis.velocity.y = THREE.MathUtils.clamp(err * 10 + 0.16, -1.5, 4.5);
          pelvis.velocity.x *= 0.88;
          pelvis.velocity.z *= 0.88;
        }

        // Smoothly damp out angular spin unless grabbed
        if (!inst.grabbedBy && !inst.hasCustomPelvisRot && this.gravityEnabled) {
          pelvis.angularVelocity.scale(0.82, pelvis.angularVelocity);
        }

        inst.visualRoot.position.set(
          pelvis.position.x,
          Math.max(0, pelvis.position.y - targetOffset),
          pelvis.position.z
        );
        inst.visualRoot.quaternion.set(
          pelvis.quaternion.x,
          pelvis.quaternion.y,
          pelvis.quaternion.z,
          pelvis.quaternion.w
        );

        if (inst.bones.hips && inst.restHipsLocalPos) {
          inst.bones.hips.position.copy(inst.restHipsLocalPos);
        }

        inst.visualRoot.updateMatrixWorld(true);
        _tmpRootQuat.copy(inst.visualRoot.quaternion);
        const lerpAlpha = Math.min(1, delta * 12);

        const poseBoneWorld = (
          bone: THREE.Object3D | null,
          partKey: RagdollPartKey,
          deltaRootQ: THREE.Quaternion
        ) => {
          if (!bone) return;
          const restW = inst.restWorldQuats[partKey];
          if (!restW) return;

          _tmpQuat.copy(_tmpRootQuat).multiply(deltaRootQ).multiply(restW);
          if (bone.parent) {
            bone.parent.getWorldQuaternion(_tmpParentWorldQ);
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _tmpQuat.premultiply(_tmpInvParentQ);
          }
          bone.quaternion.slerp(_tmpQuat, lerpAlpha);
          bone.updateMatrixWorld(false);
        };

        const breath = Math.sin(elapsed * 2.0 + i * 1.1);
        const sway = Math.sin(elapsed * 0.72 + i * 0.6);

        _tmpDeltaQuat.identity();
        poseBoneWorld(inst.bones.hips, 'pelvis', _tmpDeltaQuat);

        // Spine breathing + subtle weight shift (or user-posed torso angle)
        if (inst.posedQuats.torso) {
          _tmpAxis.copy(inst.avatarRight);
          _tmpQuat.setFromAxisAngle(_tmpAxis, breath * 0.018);
          _tmpDeltaQuat.copy(inst.posedQuats.torso).multiply(_tmpQuat);
        } else {
          _tmpAxis.copy(inst.avatarRight);
          _tmpDeltaQuat.setFromAxisAngle(
            _tmpAxis,
            (inst.mode === 'sit' ? -0.05 : 0.015) + breath * 0.024
          );
          _tmpQuat.setFromAxisAngle(inst.avatarForward, sway * 0.02);
          _tmpDeltaQuat.premultiply(_tmpQuat);
        }
        poseBoneWorld(inst.bones.spine ?? inst.bones.chest, 'torso', _tmpDeltaQuat);

        // Head natural look & breathing (or user-posed head angle)
        if (inst.posedQuats.head) {
          _tmpAxis.copy(inst.avatarRight);
          _tmpQuat.setFromAxisAngle(_tmpAxis, breath * 0.015);
          _tmpDeltaQuat.copy(inst.posedQuats.head).multiply(_tmpQuat);
        } else {
          _tmpAxis.copy(inst.avatarRight);
          _tmpDeltaQuat.setFromAxisAngle(
            _tmpAxis,
            breath * 0.028 + Math.sin(elapsed * 0.45 + 1.2) * 0.035
          );
          _tmpQuat.setFromAxisAngle(
            THREE.Object3D.DEFAULT_UP,
            Math.sin(elapsed * 0.58 + i) * 0.11
          );
          _tmpDeltaQuat.premultiply(_tmpQuat);
        }
        poseBoneWorld(inst.bones.head, 'head', _tmpDeltaQuat);

        // Left Upper Arm (custom posed dir or relaxed sway)
        if (inst.posedDirs.leftUpperArm) {
          _tmpTargetDir.copy(inst.posedDirs.leftUpperArm);
        } else {
          _tmpTargetDir
            .set(0, -0.94, 0)
            .addScaledVector(inst.avatarRight, -0.22 - breath * 0.015)
            .addScaledVector(
              inst.avatarForward,
              (inst.mode === 'sit' ? 0.26 : 0.1) + sway * 0.03
            )
            .normalize();
        }
        _tmpDeltaQuat.setFromUnitVectors(inst.restArmDirL, _tmpTargetDir);
        poseBoneWorld(inst.bones.leftUpperArm, 'leftUpperArm', _tmpDeltaQuat);

        // Right Upper Arm
        if (inst.posedDirs.rightUpperArm) {
          _tmpTargetDir.copy(inst.posedDirs.rightUpperArm);
        } else {
          _tmpTargetDir
            .set(0, -0.94, 0)
            .addScaledVector(inst.avatarRight, 0.22 + breath * 0.015)
            .addScaledVector(
              inst.avatarForward,
              (inst.mode === 'sit' ? 0.26 : 0.1) - sway * 0.03
            )
            .normalize();
        }
        _tmpDeltaQuat.setFromUnitVectors(inst.restArmDirR, _tmpTargetDir);
        poseBoneWorld(inst.bones.rightUpperArm, 'rightUpperArm', _tmpDeltaQuat);

        // Left Forearm
        if (inst.posedDirs.leftLowerArm) {
          _tmpTargetDir2.copy(inst.posedDirs.leftLowerArm);
        } else {
          _tmpTargetDir2
            .set(0, -0.82, 0)
            .addScaledVector(
              inst.avatarForward,
              (inst.mode === 'sit' ? 0.56 : 0.24) + breath * 0.025
            )
            .addScaledVector(inst.avatarRight, -0.1)
            .normalize();
        }
        _tmpDeltaQuat.setFromUnitVectors(inst.restForearmDirL, _tmpTargetDir2);
        poseBoneWorld(inst.bones.leftLowerArm, 'leftLowerArm', _tmpDeltaQuat);

        // Right Forearm
        if (inst.posedDirs.rightLowerArm) {
          _tmpTargetDir2.copy(inst.posedDirs.rightLowerArm);
        } else {
          _tmpTargetDir2
            .set(0, -0.82, 0)
            .addScaledVector(
              inst.avatarForward,
              (inst.mode === 'sit' ? 0.56 : 0.24) + breath * 0.025
            )
            .addScaledVector(inst.avatarRight, 0.1)
            .normalize();
        }
        _tmpDeltaQuat.setFromUnitVectors(inst.restForearmDirR, _tmpTargetDir2);
        poseBoneWorld(inst.bones.rightLowerArm, 'rightLowerArm', _tmpDeltaQuat);

        // Legs (custom posed or sit/stand)
        if (inst.posedDirs.leftThigh) {
          _tmpDeltaQuat.setFromUnitVectors(
            inst.restThighDirL,
            inst.posedDirs.leftThigh
          );
          poseBoneWorld(inst.bones.leftUpperLeg, 'leftThigh', _tmpDeltaQuat);
        } else if (inst.mode === 'sit') {
          _tmpTargetDir
            .copy(inst.avatarForward)
            .multiplyScalar(0.96)
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.18)
            .addScaledVector(inst.avatarRight, -0.12)
            .normalize();
          _tmpDeltaQuat.setFromUnitVectors(inst.restThighDirL, _tmpTargetDir);
          poseBoneWorld(inst.bones.leftUpperLeg, 'leftThigh', _tmpDeltaQuat);
        } else {
          _tmpDeltaQuat.identity();
          poseBoneWorld(inst.bones.leftUpperLeg, 'leftThigh', _tmpDeltaQuat);
        }

        if (inst.posedDirs.rightThigh) {
          _tmpDeltaQuat.setFromUnitVectors(
            inst.restThighDirR,
            inst.posedDirs.rightThigh
          );
          poseBoneWorld(inst.bones.rightUpperLeg, 'rightThigh', _tmpDeltaQuat);
        } else if (inst.mode === 'sit') {
          _tmpTargetDir
            .copy(inst.avatarForward)
            .multiplyScalar(0.96)
            .addScaledVector(THREE.Object3D.DEFAULT_UP, -0.18)
            .addScaledVector(inst.avatarRight, 0.12)
            .normalize();
          _tmpDeltaQuat.setFromUnitVectors(inst.restThighDirR, _tmpTargetDir);
          poseBoneWorld(inst.bones.rightUpperLeg, 'rightThigh', _tmpDeltaQuat);
        } else {
          _tmpDeltaQuat.identity();
          poseBoneWorld(inst.bones.rightUpperLeg, 'rightThigh', _tmpDeltaQuat);
        }

        if (inst.posedDirs.leftShin) {
          _tmpDeltaQuat.setFromUnitVectors(
            inst.restShinDirL,
            inst.posedDirs.leftShin
          );
          poseBoneWorld(inst.bones.leftLowerLeg, 'leftShin', _tmpDeltaQuat);
        } else if (inst.mode === 'sit') {
          _tmpTargetDir
            .set(0, -1, 0)
            .addScaledVector(inst.avatarForward, -0.06)
            .normalize();
          _tmpDeltaQuat.setFromUnitVectors(inst.restShinDirL, _tmpTargetDir);
          poseBoneWorld(inst.bones.leftLowerLeg, 'leftShin', _tmpDeltaQuat);
        } else {
          _tmpDeltaQuat.identity();
          poseBoneWorld(inst.bones.leftLowerLeg, 'leftShin', _tmpDeltaQuat);
        }

        if (inst.posedDirs.rightShin) {
          _tmpDeltaQuat.setFromUnitVectors(
            inst.restShinDirR,
            inst.posedDirs.rightShin
          );
          poseBoneWorld(inst.bones.rightLowerLeg, 'rightShin', _tmpDeltaQuat);
        } else if (inst.mode === 'sit') {
          _tmpTargetDir
            .set(0, -1, 0)
            .addScaledVector(inst.avatarForward, -0.06)
            .normalize();
          _tmpDeltaQuat.setFromUnitVectors(inst.restShinDirR, _tmpTargetDir);
          poseBoneWorld(inst.bones.rightLowerLeg, 'rightShin', _tmpDeltaQuat);
        } else {
          _tmpDeltaQuat.identity();
          poseBoneWorld(inst.bones.rightLowerLeg, 'rightShin', _tmpDeltaQuat);
        }

        // Sync kinematic limb collider proxies to posed bones for accurate grabbing & highlights
        inst.visualRoot.updateMatrixWorld(true);
        const syncBodyToBone = (
          partKey: RagdollPartKey,
          bone: THREE.Object3D | null
        ) => {
          if (!bone) return;
          bone.getWorldPosition(_tmpVec);
          bone.getWorldQuaternion(_tmpQuat);
          const b = inst.bodies[partKey];
          if (partKey !== 'pelvis') {
            b.position.set(_tmpVec.x, _tmpVec.y, _tmpVec.z);
            b.velocity.copy(pelvis.velocity);
          }
          const restW = inst.restWorldQuats[partKey];
          if (restW) {
            _tmpInvParentQ.copy(restW).invert();
            _tmpQuat.multiply(_tmpInvParentQ);
            b.quaternion.set(_tmpQuat.x, _tmpQuat.y, _tmpQuat.z, _tmpQuat.w);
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

      // 2) Clamp extreme ragdoll velocities & prevent floor tunneling
      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const b = inst.bodies[ALL_PART_KEYS[p]];
        if (b.type === CANNON.Body.DYNAMIC) {
          const speedSq = b.velocity.lengthSquared();
          if (speedSq > 56.25) {
            b.velocity.scale(7.5 / Math.sqrt(speedSq), b.velocity);
          }
          if (b.position.y < 0.04) {
            b.position.y = 0.04;
            if (b.velocity.y < 0) b.velocity.y *= -0.1;
          }
        }
      }

      // 3) Cloth, Hair, Ribbon & Soft-Body Spring Physics (with Zero-G lift & thigh/torso collision pushout!)
      if (inst.clothBones.length > 0 && delta > 0.0001) {
        const dt = Math.min(delta, 0.033);
        const invDt = 1 / Math.max(0.008, dt);
        const gravY = this.gravityEnabled ? -1.0 : 0.48;
        const rotMix = Math.min(1, dt * 16);

        for (let c = 0; c < inst.clothBones.length; c++) {
          const cb = inst.clothBones[c];
          cb.bone.getWorldPosition(_clothCurPos);
          _clothVelStep
            .subVectors(_clothCurPos, cb.prevWorldPos)
            .multiplyScalar(invDt);
          if (_clothVelStep.lengthSq() > 25) {
            _clothVelStep.normalize().multiplyScalar(5);
          }
          // Damped velocity response
          cb.vel.lerp(_clothVelStep, Math.min(1, dt * cb.damping));
          cb.prevWorldPos.copy(_clothCurPos);

          if (!cb.bone.parent) continue;
          cb.bone.parent.getWorldQuaternion(_tmpParentWorldQ);
          _clothRestW.copy(cb.localHangDir).applyQuaternion(_tmpParentWorldQ);

          // Soft body collision pushout against head / thighs so hair & skirts drape outside body
          _clothPush.set(0, 0, 0);
          if (cb.isHairOrCloth) {
            for (const colKey of [
              'torso',
              'leftThigh',
              'rightThigh',
            ] as RagdollPartKey[]) {
              const colBody = inst.bodies[colKey];
              _clothColCenter.set(
                colBody.position.x,
                colBody.position.y,
                colBody.position.z
              );
              const minR =
                (colKey === 'torso' ? 0.145 : 0.095) * inst.scale;
              const distSq = _clothCurPos.distanceToSquared(_clothColCenter);
              if (distSq > 1e-6 && distSq < minR * minR) {
                const dist = Math.sqrt(distSq);
                _clothPush
                  .subVectors(_clothCurPos, _clothColCenter)
                  .multiplyScalar((minR - dist) / (dist * minR) * 2.2);
              }
            }
          }

          // Subtle ambient air sway so hair/ribbons stay gently alive
          const breezeX = Math.sin(elapsed * 1.7 + c * 0.65) * 0.055;
          const breezeZ = Math.cos(elapsed * 1.35 + c * 0.85) * 0.055;

          _clothDesiredW
            .copy(_clothRestW)
            .multiplyScalar(cb.stiffness * 0.11)
            .addScaledVector(THREE.Object3D.DEFAULT_UP, gravY * cb.gravityScale)
            .addScaledVector(cb.vel, -0.42)
            .add(_clothPush);
          _clothDesiredW.x += breezeX;
          _clothDesiredW.z += breezeZ;

          if (_clothDesiredW.lengthSq() > 1e-5) {
            _clothDesiredW.normalize();
            _tmpInvParentQ.copy(_tmpParentWorldQ).invert();
            _clothDesiredL.copy(_clothDesiredW).applyQuaternion(_tmpInvParentQ);
            if (_clothDesiredL.lengthSq() > 1e-5) {
              _clothDesiredL.normalize();
              _clothSwingQ.setFromUnitVectors(cb.localHangDir, _clothDesiredL);
              const halfAngle = Math.acos(
                Math.min(1, Math.abs(_clothSwingQ.w))
              );
              if (halfAngle * 2 > cb.maxAngle) {
                const t = cb.maxAngle / Math.max(0.0001, halfAngle * 2);
                _clothSwingQ.slerp(_tmpDeltaQuat.identity(), 1 - t);
              }
              _clothTargetQ.copy(_clothSwingQ).multiply(cb.restLocalQuat);
              cb.bone.quaternion.slerp(_clothTargetQ, rotMix);
              cb.bone.updateMatrixWorld(false);
            }
          }
        }
      }

      // 4) Lifelike Facial Expressions, Blinking & Eye Saccades (respecting manual expression toggles)
      this.stepLifelikeExpressions(inst, delta, elapsed);

      if (inst.vrm) {
        inst.vrm.update(delta);
      }

      const pelvisPos = inst.bodies.pelvis.position;
      const heightFade = Math.max(
        0,
        Math.min(1, 1 - (pelvisPos.y - 0.15) * 0.45)
      );
      inst.contactShadow.position.set(pelvisPos.x, 0.005, pelvisPos.z);
      inst.contactShadow.scale.setScalar(
        (0.92 + (1 - heightFade) * 0.4) * inst.scale
      );
      inst.contactShadowMat.opacity = 0.08 + heightFade * 0.46;

      for (let p = 0; p < ALL_PART_KEYS.length; p++) {
        const k = ALL_PART_KEYS[p];
        const b = inst.bodies[k];
        const proxy = inst.proxies[k];
        proxy.position.set(b.position.x, b.position.y, b.position.z);
        proxy.quaternion.set(
          b.quaternion.x,
          b.quaternion.y,
          b.quaternion.z,
          b.quaternion.w
        );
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

    // Natural eye blinking (with occasional quick double-blink)
    if (elapsed >= inst.nextBlinkAt) {
      inst.blinkVal = Math.min(1, inst.blinkVal + delta * 14);
      if (inst.blinkVal >= 0.99) {
        inst.nextBlinkAt = elapsed + (inst.doubleBlinkQueued ? 0.14 : 2.6 + Math.random() * 3.2);
        inst.doubleBlinkQueued = !inst.doubleBlinkQueued && Math.random() < 0.2;
      }
    } else if (inst.blinkVal > 0) {
      inst.blinkVal = Math.max(0, inst.blinkVal - delta * 11);
    }

    // Subtle eye look saccades
    if (elapsed >= inst.nextSaccadeAt) {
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

    const sleepyBase =
      inst.mode === 'sleep' && !inst.grabbedBy
        ? 0.28 + Math.sin(elapsed * 0.7) * 0.08
        : 0;
    const blinkCombined = Math.max(inst.blinkVal, sleepyBase * 0.65);
    applyChannel(life.blink, blinkCombined);

    if (!hasManualMoodOverride) {
      const smilePulse =
        inst.mode !== 'sleep'
          ? 0.14 + Math.max(0, Math.sin(elapsed * 0.42)) * 0.16
          : 0.08;
      const relaxPulse = 0.16 + Math.max(0, Math.cos(elapsed * 0.35)) * 0.14;
      const blushW = inst.grabReaction * 0.38;
      const surpW =
        inst.grabReaction > 0.55 ? (inst.grabReaction - 0.55) * 0.7 : 0;

      applyChannel(life.smile, smilePulse);
      applyChannel(life.relaxed, relaxPulse);
      applyChannel(life.blush, blushW);
      applyChannel(life.surprised, surpW);
      applyChannel(life.sleepy, sleepyBase);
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
      vrm.humanoid.getNormalizedBoneNode(name) ??
      vrm.humanoid.getRawBoneNode(name) ??
      null;

    return {
      hips: getVrmBone('hips'),
      spine: getVrmBone('spine'),
      chest: getVrmBone('chest'),
      head: getVrmBone('head'),
      leftEye: getVrmBone('leftEye'),
      rightEye: getVrmBone('rightEye'),
      leftUpperArm: getVrmBone('leftUpperArm'),
      leftLowerArm: getVrmBone('leftLowerArm'),
      leftHand: getVrmBone('leftHand'),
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

  const hips = findUniqueBone(/(mixamorig:)?(hips|pelvis)\b/i);
  const chest = findUniqueBone(/upperchest|spine2|chest/i);
  const spine = findUniqueBone(/(mixamorig:)?spine\b/i, /spine2/i);
  const head = findUniqueBone(/(mixamorig:)?head\b/i, /headband|headset|top|end/i);
  const leftEye = findUniqueBone(/(left.*eye|eye[._-]?l\b)/i, /lash|brow|lid|highlight/i);
  const rightEye = findUniqueBone(/(right.*eye|eye[._-]?r\b)/i, /lash|brow|lid|highlight/i);

  const leftLowerArm = findUniqueBone(
    /(left.*(fore.?arm|lower.?arm|elbow)|(?:fore.?arm|lower.?arm)[._-]?l\b)/i,
    /upper|shoulder|hand|wrist/i
  );
  const leftUpperArm = findUniqueBone(
    /(left.*(upper.?arm|arm)|upper.?arm[._-]?l\b)/i,
    /lower|fore.?arm|elbow|hand|wrist/i
  );
  const leftHand = findUniqueBone(
    /(left.*(hand|wrist)|(?:hand|wrist)[._-]?l\b)/i,
    /finger|thumb|index|middle|ring|pinky/i
  );
  const rightLowerArm = findUniqueBone(
    /(right.*(fore.?arm|lower.?arm|elbow)|(?:fore.?arm|lower.?arm)[._-]?r\b)/i,
    /upper|shoulder|hand|wrist/i
  );
  const rightUpperArm = findUniqueBone(
    /(right.*(upper.?arm|arm)|upper.?arm[._-]?r\b)/i,
    /lower|fore.?arm|elbow|hand|wrist/i
  );
  const rightHand = findUniqueBone(
    /(right.*(hand|wrist)|(?:hand|wrist)[._-]?r\b)/i,
    /finger|thumb|index|middle|ring|pinky/i
  );

  const leftLowerLeg = findUniqueBone(
    /(left.*(lower.?leg|shin|calf|knee)|(?:lower.?leg|shin|calf)[._-]?l\b)/i,
    /upper|up.?leg|thigh|foot|ankle|toe/i
  );
  const leftUpperLeg = findUniqueBone(
    /(left.*(up.?leg|upper.?leg|thigh)|(?:up.?leg|upper.?leg|thigh)[._-]?l\b)/i,
    /lower|shin|calf|knee|foot|ankle|toe/i
  );
  const leftFoot = findUniqueBone(
    /(left.*(foot|ankle)|(?:foot|ankle)[._-]?l\b)/i,
    /toe/i
  );
  const rightLowerLeg = findUniqueBone(
    /(right.*(lower.?leg|shin|calf|knee)|(?:lower.?leg|shin|calf)[._-]?r\b)/i,
    /upper|up.?leg|thigh|foot|ankle|toe/i
  );
  const rightUpperLeg = findUniqueBone(
    /(right.*(up.?leg|upper.?leg|thigh)|(?:up.?leg|upper.?leg|thigh)[._-]?r\b)/i,
    /lower|shin|calf|knee|foot|ankle|toe/i
  );
  const rightFoot = findUniqueBone(
    /(right.*(foot|ankle)|(?:foot|ankle)[._-]?r\b)/i,
    /toe/i
  );

  return {
    hips,
    spine,
    chest,
    head,
    leftEye,
    rightEye,
    leftUpperArm,
    leftLowerArm,
    leftHand,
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
  physBoneNames?: string[]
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

  // Mark all descendants of Unity PhysBone/DynamicBone root names so complete chains simulate!
  const markedPhysNodes = new Set<THREE.Object3D>();
  if (physBoneRoots.size > 0) {
    root.traverse((obj) => {
      if (physBoneRoots.has(obj.name.toLowerCase().trim())) {
        obj.traverse((sub) => {
          if ((sub as THREE.Bone).isBone || sub.type === 'Bone') {
            markedPhysNodes.add(sub);
          }
        });
      }
    });
  }

  const clothPattern =
    /skirt|dress|coat|cape|cloth|ribbon|tie|scarf|sleeve|frill|lace|apron|hem|hair|bang|twin|ponytail|braid|ahoge|lock|strand|pigtail|tail|ear|kemono|wing|breast|bust|oppai|boob|mune|spring|pendulum|chain|sway|flutter|puff|fur|hood|sash|tassel|bow/i;
  const ignorePattern =
    /(_end$|eye|lash|brow|pupil|lid|iris|jaw|tongue|lip|teeth|mouth|nose|cheek|thumb|index|middle|ring|little|pinky|finger|toe|heel|sole|ball|hips|pelvis|spine|chest|clavicle|upper.?arm|lower.?arm|fore.?arm|wrist|upper.?leg|lower.?leg|thigh|shin|calf|ankle)/i;

  root.updateMatrixWorld(true);
  const results: SecondaryClothBone[] = [];
  const pPos = new THREE.Vector3();
  const cPos = new THREE.Vector3();
  const parPos = new THREE.Vector3();
  const pWorldQ = new THREE.Quaternion();
  const invParentQ = new THREE.Quaternion();

  root.traverse((obj) => {
    if (results.length >= 120) return;
    if (!((obj as THREE.Bone).isBone || obj.type === 'Bone')) return;
    if (excluded.has(obj) || !obj.parent) return;
    if (ignorePattern.test(obj.name)) return;

    const isExplicitPhys = markedPhysNodes.has(obj);
    if (!isExplicitPhys && !clothPattern.test(obj.name)) return;

    obj.getWorldPosition(pPos);
    const childBone = obj.children.find(
      (ch) => (ch as THREE.Bone).isBone || ch.type === 'Bone'
    );

    const dirW = new THREE.Vector3();
    if (childBone) {
      childBone.getWorldPosition(cPos);
      if (cPos.distanceToSquared(pPos) <= 1e-6) return;
      dirW.subVectors(cPos, pPos).normalize();
    } else {
      // Allow single-bone / tip physics bones by inferring hang direction from parent -> bone
      obj.parent.getWorldPosition(parPos);
      if (pPos.distanceToSquared(parPos) > 1e-6) {
        dirW.subVectors(pPos, parPos).normalize();
      } else {
        dirW.set(0, -1, 0);
      }
    }

    obj.parent.getWorldQuaternion(pWorldQ);
    invParentQ.copy(pWorldQ).invert();
    const localHangDir = dirW.clone().applyQuaternion(invParentQ).normalize();

    const isFirm = /breast|bust|oppai|boob|mune|ear/i.test(obj.name);
    const isHairOrCloth = /hair|bang|twin|pony|braid|ahoge|skirt|dress|coat|cape|cloth|ribbon|sleeve|frill|lace|scarf|tail/i.test(
      obj.name
    );

    results.push({
      bone: obj,
      restLocalQuat: obj.quaternion.clone(),
      localHangDir,
      prevWorldPos: pPos.clone(),
      vel: new THREE.Vector3(),
      stiffness: isFirm ? 18 : 8.5,
      damping: isFirm ? 13 : 9.5,
      maxAngle: isFirm ? 0.16 : 0.48,
      gravityScale: isFirm ? 0.25 : 0.72,
      isHairOrCloth,
    });
  });

  return results;
}

function extractLifelikeExpressions(
  blendshapesById: Map<string, BlendshapeBinding[]>,
  toggles: ModelToggleItem[],
  vrm: VRM | null,
  bones: MappedBones
): LifelikeExpressions {
  const makeEmpty = (): LifelikeChannel => ({
    bindings: [],
    vrmExprNames: [],
    toggleItems: [],
  });

  const blink = makeEmpty();
  const smile = makeEmpty();
  const relaxed = makeEmpty();
  const blush = makeEmpty();
  const surprised = makeEmpty();
  const sleepy = makeEmpty();
  const manualConflictToggles: ModelToggleItem[] = [];

  const toggleByShapeName = new Map<string, ModelToggleItem>();
  for (const t of toggles) {
    if (t.category === 'expressions' || t.kind === 'expression' || t.kind === 'blendshape') {
      toggleByShapeName.set(t.targetName.toLowerCase(), t);
      if (/angry|sad|sorrow|cry|tear|pout|frown|shock|ahegao|wink/i.test(t.targetName)) {
        manualConflictToggles.push(t);
      }
    }
  }

  const pushMatch = (ch: LifelikeChannel, key: string, list: BlendshapeBinding[]) => {
    for (const b of list) ch.bindings.push(b);
    const t = toggleByShapeName.get(key.toLowerCase());
    if (t && !ch.toggleItems.includes(t)) ch.toggleItems.push(t);
  };

  blendshapesById.forEach((bindings) => {
    const k = bindings[0]?.key || '';
    const lk = k.toLowerCase();
    if (/^(?:vrc\.blink|blink|eye_?close|eyes_?closed|fcl_eye_close|mabataki|まばたき)$/i.test(lk)) {
      pushMatch(blink, k, bindings);
    } else if (/^(?:smile|happy|joy|fun|fcl_all_joy|fcl_mth_fun|mouth_?smile|niko)$/i.test(lk)) {
      pushMatch(smile, k, bindings);
    } else if (/^(?:relaxed|calm|soft|gentle|neutral_?smile)$/i.test(lk)) {
      pushMatch(relaxed, k, bindings);
    } else if (/blush|shy|tereru|cheek_?red/i.test(lk)) {
      pushMatch(blush, k, bindings);
    } else if (/^(?:surprised|shock|odoroki|fcl_all_surprised)$/i.test(lk)) {
      pushMatch(surprised, k, bindings);
    } else if (/sleepy|drowsy|jiito|half_?lid/i.test(lk)) {
      pushMatch(sleepy, k, bindings);
    }
  });

  if (vrm?.expressionManager) {
    vrm.expressionManager.expressions.forEach((expr) => {
      const en = expr.expressionName;
      const len = en.toLowerCase();
      const t = toggleByShapeName.get(len);
      if (len === 'blink') {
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
