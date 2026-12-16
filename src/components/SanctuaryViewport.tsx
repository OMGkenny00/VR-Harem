import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  acquireAvatarAssetForSpawn,
  applyToggleItemValueToScene,
  getStoredModel,
  preloadModelById,
  resetPooledAvatarToggles,
  saveModelTogglePreset,
  setAvatarCelShaded,
} from '../engine/modelStorage';
import {
  GrabPartKey,
  HandPushProbe,
  PhysicsCharacterInstance,
  SanctuaryPhysicsWorld,
} from '../engine/physicsRagdoll';
import {
  applyRoomThemeAndLighting,
  createRoomsAndLighting,
  RoomEnvironmentBundle,
} from '../engine/roomBuilder';
import { createVrLeftHandMenu, VrLeftHandMenu } from '../engine/vrPanel';
import {
  CharacterPhysicsMode,
  ImportedModelSummary,
  ModelToggleItem,
  RoomState,
  RoomTheme,
  SpawnedCharacterInfo,
  ToggleCategory,
  XrSupportStatus,
} from '../types/sanctuary';

export type StartVrSessionResult =
  | 'started'
  | 'needs_gesture'
  | 'unsupported'
  | 'failed';

export interface SanctuaryViewportHandle {
  startVrSession: (
    mode: 'vr' | 'ar' | 'desktop_sim'
  ) => Promise<StartVrSessionResult>;
  exitSession: () => Promise<void>;
  spawnModelById: (modelId: string) => Promise<void>;
  prepareForStart: (
    mode: 'vr' | 'ar' | 'desktop_sim',
    modelIds: string[],
    onProgress?: (msg: string, pct?: number) => void,
    onModelReady?: (modelId: string) => void,
    shouldCancel?: () => boolean
  ) => Promise<boolean>;
}

interface SanctuaryViewportProps {
  library: ImportedModelSummary[];
  room: RoomState;
  onRoomChange: (updater: (prev: RoomState) => RoomState) => void;
  onTriggerImport: () => void;
  onXrStatusChange: (status: XrSupportStatus) => void;
  onErrorNotice: (msg: string) => void;
}

const _camWorldPos = new THREE.Vector3();
const _rayOrigin = new THREE.Vector3();
const _rayDir = new THREE.Vector3();
const _tempMatrix = new THREE.Matrix4();
const _grabTarget = new THREE.Vector3();
const _forwardVec = new THREE.Vector3();
const _rightVec = new THREE.Vector3();
const _hoverPos = new THREE.Vector3();
const _hoverRay = new THREE.Raycaster();
const _ctrlQuat = new THREE.Quaternion();
const _rotDelta = new THREE.Quaternion();
const _rotAxis = new THREE.Vector3();
const _desktopGrabQuat = new THREE.Quaternion();
const _probePlane = new THREE.Plane();
const _probePlanePt = new THREE.Vector3();

function createSoftHighlightTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 96;
  canvas.height = 96;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(48, 48, 2, 48, 48, 46);
  grad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
  grad.addColorStop(0.28, 'rgba(255, 255, 255, 0.55)');
  grad.addColorStop(0.65, 'rgba(255, 255, 255, 0.16)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 96, 96);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function detectSoftwareGl(): boolean {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return true;
  }
}

export const SanctuaryViewport = forwardRef<
  SanctuaryViewportHandle,
  SanctuaryViewportProps
>(function SanctuaryViewport(props, ref) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const [contextLost, setContextLost] = useState(false);

  const propsRef = useRef(props);
  propsRef.current = props;

  const engineRef = useRef<{
    renderer: THREE.WebGLRenderer;
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    cameraRig: THREE.Group;
    roomBundle: RoomEnvironmentBundle;
    physics: SanctuaryPhysicsWorld;
    instances: PhysicsCharacterInstance[];
    colliderMeshesCache: THREE.Object3D[];
    rebuildColliderMeshesCache: () => void;
    selectedInstanceId: string | null;
    vrMenu: VrLeftHandMenu;
    leftController: THREE.Group | null;
    rightController: THREE.Group | null;
    xrSession: XRSession | null;
    boundedRefSpace: XRBoundedReferenceSpace | null;
    xrMode: 'none' | 'vr' | 'ar' | 'desktop_sim';
    isSpawning: boolean;
    isStartingSession: boolean;
    isSoftwareGl: boolean;
    envInitialized: boolean;
    compiledModeKey: string | null;
    ensureSceneEnvironment: () => void;
    kickSoftwareLoop: () => void;
    cleanupSessionState: () => void;
    spawningStatus: string | null;
    refreshVrMenu: () => void;
  } | null>(null);

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    eng.physics.setGrabBehavior(props.room.grabBehavior);
    eng.instances.forEach((inst) => {
      setAvatarCelShaded(inst.visualRoot, props.room.celShaded);
    });
    if (eng.xrMode !== 'ar') {
      eng.physics.rebuildEnvironmentColliders(props.room.theme);
    }
    applyRoomThemeAndLighting(
      eng.roomBundle,
      eng.scene,
      eng.renderer,
      props.room.theme,
      props.room.lighting,
      eng.xrMode === 'ar'
    );
    eng.renderer.shadowMap.needsUpdate = true;
    eng.refreshVrMenu();
    if (eng.xrMode === 'none') {
      eng.renderer.render(eng.scene, eng.camera);
    }
  }, [props.library, props.room]);

  const prewarmModelInternal = async (
    modelId: string,
    isAr: boolean,
    onProgress?: (msg: string, pct?: number) => void
  ) => {
    const eng = engineRef.current;
    if (!eng) return;
    const asset = await preloadModelById(modelId, onProgress);

    onProgress?.('Uploading textures to GPU...', 86);
    // 1) Upload decoded textures to WebGL VRAM using time-sliced yields (no 4ms timer stalls)
    let lastSlice = performance.now();
    for (let i = 0; i < asset.textures.length; i++) {
      eng.renderer.initTexture(asset.textures[i]);
      if (performance.now() - lastSlice >= 14) {
        await new Promise((r) => setTimeout(r, 0));
        lastSlice = performance.now();
      }
    }

    // 2) Pre-compile shaders ONCE for the selected session mode (VR with fog OR MR without fog)
    onProgress?.('Compiling shaders...', 94);
    if (typeof eng.renderer.compileAsync === 'function' && !eng.isSoftwareGl) {
      const savedFog = eng.scene.fog;
      if (isAr) {
        eng.scene.fog = null;
      }
      await eng.renderer
        .compileAsync(asset.sceneRoot, eng.camera, eng.scene)
        .catch(() => {});
      eng.scene.fog = savedFog;
    }

    // 3) Render 1 tiny offscreen warmup frame so WebGL2 allocates VBOs & DataArrayTextures BEFORE XR
    if (!eng.isSoftwareGl && eng.xrMode === 'none') {
      const warmupRt = new THREE.WebGLRenderTarget(32, 32);
      const prevTarget = eng.renderer.getRenderTarget();
      const prevParent = asset.sceneRoot.parent;
      const savedPos = asset.sceneRoot.position.clone();
      const savedScale = asset.sceneRoot.scale.clone();

      const culledOverrides: THREE.Object3D[] = [];
      asset.sceneRoot.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh && obj.frustumCulled) {
          culledOverrides.push(obj);
          obj.frustumCulled = false;
        }
      });

      asset.sceneRoot.position.set(0, -1.2, -1.8);
      asset.sceneRoot.scale.setScalar(0.001);
      eng.scene.add(asset.sceneRoot);
      try {
        eng.renderer.setRenderTarget(warmupRt);
        eng.renderer.render(eng.scene, eng.camera);
      } catch {
        // Ignore if WebGL context busy
      } finally {
        eng.renderer.setRenderTarget(prevTarget);
        eng.scene.remove(asset.sceneRoot);
        if (prevParent) prevParent.add(asset.sceneRoot);
        asset.sceneRoot.position.copy(savedPos);
        asset.sceneRoot.scale.copy(savedScale);
        culledOverrides.forEach((o) => {
          o.frustumCulled = true;
        });
        warmupRt.dispose();
      }
    }
    onProgress?.('Ready', 100);
  };

  const spawnModelInternal = async (modelId: string) => {
    const eng = engineRef.current;
    if (!eng || eng.isSpawning) return;
    eng.isSpawning = true;
    let spawnedInst: PhysicsCharacterInstance | null = null;
    try {
      const record = await getStoredModel(modelId);
      if (!record) {
        propsRef.current.onErrorNotice('Model file not found in local library.');
        return;
      }

      const { asset, isFromPool } = await acquireAvatarAssetForSpawn(
        modelId,
        (msg) => {
          if (engineRef.current) {
            engineRef.current.spawningStatus = msg;
            engineRef.current.refreshVrMenu();
          }
        }
      );

      const activeTheme =
        eng.xrMode === 'ar' ? 'passthrough' : propsRef.current.room.theme;

      const desktopSlot = eng.instances.length % 3;
      const desktopOffsetX = desktopSlot === 0 ? 0 : desktopSlot === 1 ? -0.55 : 0.55;
      let desiredPos = new THREE.Vector3(desktopOffsetX, 0.25, 0.45);
      if (eng.xrMode === 'vr' || eng.xrMode === 'ar') {
        const xrCam = eng.renderer.xr.getCamera();
        eng.cameraRig.updateMatrixWorld(true);
        if (xrCam.cameras && xrCam.cameras.length > 0) {
          _tempMatrix.multiplyMatrices(eng.cameraRig.matrixWorld, xrCam.matrix);
          _camWorldPos.setFromMatrixPosition(_tempMatrix);
          _forwardVec.set(0, 0, -1).transformDirection(_tempMatrix);
        } else {
          eng.camera.updateMatrixWorld(true);
          eng.camera.getWorldPosition(_camWorldPos);
          eng.camera.getWorldDirection(_forwardVec);
        }
        desiredPos = eng.physics.findSafeSpawnInFrontOfUser(
          _camWorldPos,
          _forwardVec,
          activeTheme
        );
      }

      const inst = eng.physics.spawnCharacter(
        record.id,
        record.name,
        asset,
        isFromPool,
        desiredPos,
        activeTheme,
        eng.scene
      );
      spawnedInst = inst;
      setAvatarCelShaded(inst.visualRoot, propsRef.current.room.celShaded);

      // Hide until async stereo shader compilation completes so XR loop never freezes or ticks incomplete state!
      inst.visualRoot.visible = false;

      if (typeof eng.renderer.compileAsync === 'function' && !eng.isSoftwareGl) {
        const activeCam = eng.renderer.xr.isPresenting
          ? eng.renderer.xr.getCamera()
          : eng.camera;
        await eng.renderer
          .compileAsync(inst.visualRoot, activeCam, eng.scene)
          .catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 16));
      inst.visualRoot.visible = true;
      eng.instances.push(inst);
      eng.rebuildColliderMeshesCache();
      eng.selectedInstanceId = inst.instanceId;
      spawnedInst = null;
    } catch (err) {
      console.error('Failed to spawn character:', err);
      if (spawnedInst && engineRef.current) {
        try {
          engineRef.current.physics.removeCharacter(
            spawnedInst,
            engineRef.current.scene
          );
        } catch {
          // Ignore partial cleanup errors
        }
      }
      propsRef.current.onErrorNotice(
        'Failed to load model. Ensure it is a valid VRM, GLB, FBX, or .unitypackage.'
      );
    } finally {
      if (engineRef.current) {
        engineRef.current.isSpawning = false;
        engineRef.current.spawningStatus = null;
        engineRef.current.refreshVrMenu();
      }
    }
  };

  useImperativeHandle(ref, () => ({
    spawnModelById: spawnModelInternal,
    prepareForStart: async (
      mode: 'vr' | 'ar' | 'desktop_sim',
      modelIds: string[],
      onProgress?: (msg: string, pct?: number) => void,
      onModelReady?: (modelId: string) => void,
      shouldCancel?: () => boolean
    ): Promise<boolean> => {
      const eng = engineRef.current;
      if (!eng) return false;
      const isAr = mode === 'ar';

      onProgress?.('Initializing 3D environment & lighting...', 10);
      eng.ensureSceneEnvironment();
      if (shouldCancel?.()) return false;

      if (!isAr) {
        eng.physics.rebuildEnvironmentColliders(propsRef.current.room.theme);
      }
      applyRoomThemeAndLighting(
        eng.roomBundle,
        eng.scene,
        eng.renderer,
        propsRef.current.room.theme,
        propsRef.current.room.lighting,
        isAr
      );
      eng.renderer.shadowMap.needsUpdate = true;

      const modeKey = `${isAr ? 'ar' : 'vr'}_${propsRef.current.room.theme}`;
      if (!eng.isSoftwareGl && eng.compiledModeKey !== modeKey) {
        onProgress?.('Compiling environment shaders...', 22);
        if (typeof eng.renderer.compileAsync === 'function') {
          await eng.renderer
            .compileAsync(eng.scene, eng.camera)
            .catch(() => {});
        } else {
          eng.renderer.compile(eng.scene, eng.camera);
        }
        eng.compiledModeKey = modeKey;
      }
      if (shouldCancel?.()) return false;

      if (modelIds.length === 0) {
        onProgress?.('Sanctuary ready', 100);
        return true;
      }

      for (let i = 0; i < modelIds.length; i++) {
        if (shouldCancel?.()) return false;
        const id = modelIds[i];
        const summary = propsRef.current.library.find((m) => m.id === id);
        const label = summary?.name ?? `Avatar ${i + 1}`;
        const basePct = 25 + Math.round((i / modelIds.length) * 73);
        const spanPct = Math.round(73 / modelIds.length);
        try {
          await prewarmModelInternal(id, isAr, (msg, pct) => {
            if (shouldCancel?.()) return;
            const mapped =
              pct !== undefined
                ? Math.min(99, basePct + Math.round((pct / 100) * spanPct))
                : basePct;
            onProgress?.(`${label}: ${msg}`, mapped);
          });
          if (!shouldCancel?.()) {
            onModelReady?.(id);
          }
        } catch {
          // Skip broken single entry without blocking session launch
        }
      }

      if (shouldCancel?.()) return false;
      onProgress?.('All avatars ready!', 100);
      return true;
    },
    startVrSession: async (
      mode: 'vr' | 'ar' | 'desktop_sim'
    ): Promise<StartVrSessionResult> => {
      const eng = engineRef.current;
      if (!eng || eng.isStartingSession) return 'failed';
      eng.isStartingSession = true;

      try {
        eng.ensureSceneEnvironment();

        if (mode === 'desktop_sim') {
          eng.xrMode = 'desktop_sim';
          eng.camera.add(eng.vrMenu.group);
          eng.vrMenu.group.position.set(-0.34, -0.06, -0.68);
          eng.vrMenu.group.rotation.set(-0.08, 0.28, 0);
          eng.vrMenu.group.visible = true;
          eng.physics.rebuildEnvironmentColliders(propsRef.current.room.theme);
          applyRoomThemeAndLighting(
            eng.roomBundle,
            eng.scene,
            eng.renderer,
            propsRef.current.room.theme,
            propsRef.current.room.lighting,
            false
          );
          eng.renderer.shadowMap.needsUpdate = true;
          eng.refreshVrMenu();
          eng.kickSoftwareLoop();
          propsRef.current.onXrStatusChange({
            vrSupported: false,
            arSupported: false,
            checked: true,
            activeMode: 'desktop_sim',
          });
          return 'started';
        }

        if (!navigator.xr) {
          propsRef.current.onErrorNotice(
            'WebXR is not available in this browser. Open on Meta Quest 3 Browser or use VR Preview.'
          );
          return 'unsupported';
        }

        const sessionType: XRSessionMode =
          mode === 'ar' ? 'immersive-ar' : 'immersive-vr';
        let supported = false;
        try {
          supported = await navigator.xr.isSessionSupported(sessionType);
        } catch {
          supported = false;
        }
        if (!supported) {
          propsRef.current.onErrorNotice(
            mode === 'ar'
              ? 'Mixed Reality requires a Quest 3 / passthrough WebXR browser.'
              : 'VR mode requires a WebXR headset browser such as Meta Quest 3.'
          );
          return 'unsupported';
        }

        const sessionInit: XRSessionInit = {
          optionalFeatures: [
            'bounded-floor',
            'local-floor',
            'plane-detection',
            'mesh-detection',
            'hand-tracking',
            'hit-test',
          ],
        };

        let session: XRSession;
        try {
          session = await navigator.xr.requestSession(sessionType, sessionInit);
        } catch (err) {
          const errName = (err as { name?: string } | null)?.name ?? '';
          if (errName === 'NotAllowedError' || errName === 'SecurityError') {
            return 'needs_gesture';
          }
          throw err;
        }

        eng.xrSession = session;
        eng.xrMode = mode;
        eng.cameraRig.position.set(0, 0, 0);
        eng.cameraRig.rotation.set(0, 0, 0);

        // Try bounded-floor first so we get room-scale Guardian boundsGeometry, fall back to local-floor
        let boundedRef: XRBoundedReferenceSpace | null = null;
        try {
          boundedRef = (await session.requestReferenceSpace(
            'bounded-floor'
          )) as XRBoundedReferenceSpace;
          eng.renderer.xr.setReferenceSpaceType('bounded-floor');
        } catch {
          eng.renderer.xr.setReferenceSpaceType('local-floor');
        }
        eng.boundedRefSpace = boundedRef;

        if (eng.leftController) {
          eng.leftController.add(eng.vrMenu.group);
          eng.vrMenu.group.position.set(0.03, 0.145, -0.055);
          eng.vrMenu.group.rotation.set(-0.58, 0.12, 0);
          eng.vrMenu.group.visible = true;
        }
        eng.refreshVrMenu();

        if (mode === 'ar') {
          eng.physics.rebuildEnvironmentColliders('passthrough');
        } else {
          eng.physics.clearXrRoomColliders(eng.scene);
          eng.physics.rebuildEnvironmentColliders(propsRef.current.room.theme);
        }

        await eng.renderer.xr.setSession(session);
        if (typeof eng.renderer.xr.setFoveation === 'function') {
          eng.renderer.xr.setFoveation(1.0);
        }
        applyRoomThemeAndLighting(
          eng.roomBundle,
          eng.scene,
          eng.renderer,
          propsRef.current.room.theme,
          propsRef.current.room.lighting,
          mode === 'ar'
        );
        eng.renderer.shadowMap.needsUpdate = true;
        eng.kickSoftwareLoop();

        propsRef.current.onXrStatusChange({
          vrSupported: true,
          arSupported: true,
          checked: true,
          activeMode: mode,
        });

        session.addEventListener('end', () => {
          eng.xrSession = null;
          eng.boundedRefSpace = null;
          eng.xrMode = 'none';
          eng.cameraRig.position.set(0, 0, 0);
          eng.cameraRig.rotation.set(0, 0, 0);
          eng.vrMenu.group.visible = false;
          eng.cleanupSessionState();
          eng.physics.clearXrRoomColliders(eng.scene);
          eng.physics.rebuildEnvironmentColliders(propsRef.current.room.theme);
          applyRoomThemeAndLighting(
            eng.roomBundle,
            eng.scene,
            eng.renderer,
            propsRef.current.room.theme,
            propsRef.current.room.lighting,
            false
          );
          eng.renderer.shadowMap.needsUpdate = true;
          propsRef.current.onXrStatusChange({
            vrSupported: true,
            arSupported: true,
            checked: true,
            activeMode: 'none',
          });
        });
        return 'started';
      } catch {
        propsRef.current.onErrorNotice(
          'Could not start WebXR session. Check headset connection and permissions.'
        );
        return 'failed';
      } finally {
        eng.isStartingSession = false;
      }
    },
    exitSession: async () => {
      const eng = engineRef.current;
      if (!eng) return;
      if (eng.xrSession) {
        await eng.xrSession.end();
      } else if (eng.xrMode === 'desktop_sim') {
        eng.xrMode = 'none';
        eng.vrMenu.group.visible = false;
        eng.cleanupSessionState();
        eng.renderer.render(eng.scene, eng.camera);
        propsRef.current.onXrStatusChange({
          vrSupported: false,
          arSupported: false,
          checked: true,
          activeMode: 'none',
        });
      }
    },
  }));

  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const isSoftwareGl = detectSoftwareGl();

    const renderer = new THREE.WebGLRenderer({
      antialias: !isSoftwareGl,
      alpha: true,
      powerPreference: 'high-performance',
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.setPixelRatio(
      isSoftwareGl ? 1 : Math.min(window.devicePixelRatio, 1.5)
    );
    const initWidth = Math.max(1, container.clientWidth);
    const initHeight = Math.max(1, container.clientHeight);
    renderer.setSize(initWidth, initHeight);
    renderer.shadowMap.enabled = !isSoftwareGl;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.shadowMap.autoUpdate = !isSoftwareGl;
    renderer.shadowMap.needsUpdate = true;
    renderer.xr.enabled = true;
    renderer.xr.setReferenceSpaceType('local-floor');
    if (typeof renderer.xr.setFoveation === 'function') {
      renderer.xr.setFoveation(1.0);
    }

    container.appendChild(renderer.domElement);

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const handleContextRestored = () => setContextLost(false);
    renderer.domElement.addEventListener('webglcontextlost', handleContextLost);
    renderer.domElement.addEventListener(
      'webglcontextrestored',
      handleContextRestored
    );

    const scene = new THREE.Scene();
    let envTarget: THREE.WebGLRenderTarget | null = null;
    const ensureSceneEnvironment = () => {
      if (engineRef.current?.envInitialized) return;
      if (!envTarget) {
        const pmremGenerator = new THREE.PMREMGenerator(renderer);
        const roomEnv = new RoomEnvironment();
        envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
        scene.environment = envTarget.texture;
        roomEnv.dispose();
        pmremGenerator.dispose();
      }
      if (engineRef.current) {
        engineRef.current.envInitialized = true;
      }
    };

    const camera = new THREE.PerspectiveCamera(
      55,
      initWidth / initHeight,
      0.06,
      60
    );
    camera.position.set(0, 1.55, 2.35);

    const cameraRig = new THREE.Group();
    cameraRig.position.set(0, 0, 0);
    cameraRig.add(camera);
    scene.add(cameraRig);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0.9, -0.5);
    controls.enableDamping = !isSoftwareGl;
    controls.dampingFactor = 0.06;

    const maxAnisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    const roomBundle = createRoomsAndLighting(scene, isSoftwareGl, maxAnisotropy);
    const physics = new SanctuaryPhysicsWorld();
    const instances: PhysicsCharacterInstance[] = [];
    const colliderMeshesCache: THREE.Object3D[] = [];
    const rebuildColliderMeshesCache = () => {
      colliderMeshesCache.length = 0;
      for (let i = 0; i < instances.length; i++) {
        const vals = Object.values(instances[i].proxies);
        for (let j = 0; j < vals.length; j++) {
          colliderMeshesCache.push(vals[j]);
        }
        colliderMeshesCache.push(instances[i].moveRingDisc);
      }
    };

    const getSpawnedSummaries = (): SpawnedCharacterInfo[] =>
      instances.map((inst) => ({
        instanceId: inst.instanceId,
        modelId: inst.modelId,
        name: inst.name,
        mode: inst.mode,
        scale: inst.scale,
        pinnedCount: inst.pinnedParts.size,
        lookAtPlayer: inst.lookAtPlayer,
        thrustEnabled: inst.thrustEnabled,
        thrustSpeed: inst.thrustSpeed,
        toggles: inst.toggles,
      }));

    const refreshVrMenu = () => {
      const eng = engineRef.current;
      if (!eng) return;
      eng.vrMenu.redraw(
        propsRef.current.library,
        getSpawnedSummaries(),
        eng.selectedInstanceId,
        propsRef.current.room,
        eng.spawningStatus
      );
    };

    const applyToggleNumericValue = (
      inst: PhysicsCharacterInstance,
      it: ModelToggleItem,
      rawValue: number
    ) => {
      applyToggleItemValueToScene(
        it,
        rawValue,
        inst.meshesById,
        inst.blendshapesById,
        inst.vrm
      );
    };

    const vrMenu = createVrLeftHandMenu({
      onSpawnModel: (modelId) => {
        void spawnModelInternal(modelId);
      },
      onTriggerImport: () => {
        propsRef.current.onTriggerImport();
      },
      onSelectInstance: (instanceId) => {
        if (engineRef.current) {
          engineRef.current.selectedInstanceId = instanceId;
          refreshVrMenu();
        }
      },
      onRemoveInstance: (instanceId) => {
        const eng = engineRef.current;
        if (!eng) return;
        const idx = eng.instances.findIndex((i) => i.instanceId === instanceId);
        if (idx >= 0) {
          const [removed] = eng.instances.splice(idx, 1);
          eng.physics.removeCharacter(removed, eng.scene);
          rebuildColliderMeshesCache();
          if (eng.selectedInstanceId === instanceId) {
            eng.selectedInstanceId = eng.instances[0]?.instanceId ?? null;
          }
          refreshVrMenu();
        }
      },
      onToggleItem: (instanceId, toggleId) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        const item = inst.toggles.find((t) => t.id === toggleId);
        if (!item) return;

        applyToggleNumericValue(inst, item, item.active ? 0 : 1);
        saveModelTogglePreset(inst.modelId, inst.toggles);
        refreshVrMenu();
      },
      onSetToggleValue: (instanceId, toggleId, value) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        const item = inst.toggles.find((t) => t.id === toggleId);
        if (!item) return;
        if (Math.abs(item.value - value) < 0.008) return;

        applyToggleNumericValue(inst, item, value);
        saveModelTogglePreset(inst.modelId, inst.toggles);
        refreshVrMenu();
      },
      onBatchCategoryToggle: (
        instanceId: string,
        category: ToggleCategory,
        active: boolean
      ) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;

        inst.toggles.forEach((it) => {
          if (it.category !== category) return;
          // "All ON" ONLY enables wearable/VRC switch toggles—never mass-enables sliders or "Hide/Remove" toggles!
          if (active) {
            if (it.supportsSlider) return;
            if (/^(?:off|hide|remove|no|censor|collider)[_\s-]/i.test(it.targetName)) return;
            if (/^(?:off|hide|remove|no\s)/i.test(it.label)) return;
            if (it.vrcTargets?.[0]?.type === 'mesh' && it.vrcTargets[0].onValue === 0) return;
          }
          applyToggleNumericValue(inst, it, active ? 1 : 0);
        });
        saveModelTogglePreset(inst.modelId, inst.toggles);
        refreshVrMenu();
      },
      onResetAllToggles: (instanceId: string) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        if (inst.isFromPool) {
          resetPooledAvatarToggles(inst.modelId);
        } else {
          inst.toggles.forEach((it) => {
            applyToggleNumericValue(inst, it, it.supportsSlider ? 0 : 1);
          });
        }
        refreshVrMenu();
      },
      onSetMode: (instanceId, mode: CharacterPhysicsMode) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.setCharacterMode(inst, mode);
        refreshVrMenu();
      },
      onAdjustScale: (instanceId, delta) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.setCharacterScale(inst, inst.scale + delta);
        refreshVrMenu();
      },
      onRotateCharacter: (instanceId, yawDelta, pitchDelta, rollDelta) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.rotateCharacter(inst, yawDelta, pitchDelta, rollDelta);
        refreshVrMenu();
      },
      onToggleThrust: (instanceId) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.setThrustEnabled(inst, !inst.thrustEnabled);
        refreshVrMenu();
      },
      onAdjustThrustSpeed: (instanceId, delta) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.adjustThrustSpeed(inst, delta);
        refreshVrMenu();
      },
      onDropAboveFloor: (instanceId) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.dropAboveFloor(
          inst,
          eng.xrMode === 'ar' ? 'passthrough' : propsRef.current.room.theme
        );
        refreshVrMenu();
      },
      onToggleGrabBehavior: () => {
        propsRef.current.onRoomChange((prev) => ({
          ...prev,
          grabBehavior: prev.grabBehavior === 'physics' ? 'pin' : 'physics',
        }));
      },
      onToggleGrabReach: () => {
        propsRef.current.onRoomChange((prev) => ({
          ...prev,
          grabReach: prev.grabReach === 'far' ? 'close' : 'far',
        }));
      },
      onUnpinInstance: (instanceId: string) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.unpinCharacter(inst);
        refreshVrMenu();
      },
      onResetPose: (instanceId: string) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.resetPose(inst);
        refreshVrMenu();
      },
      onToggleLookAtPlayer: (instanceId: string) => {
        const eng = engineRef.current;
        if (!eng) return;
        const inst = eng.instances.find((i) => i.instanceId === instanceId);
        if (!inst) return;
        eng.physics.setLookAtPlayer(inst, !inst.lookAtPlayer);
        refreshVrMenu();
      },
      onToggleCelShaded: () => {
        propsRef.current.onRoomChange((prev) => ({
          ...prev,
          celShaded: !prev.celShaded,
        }));
      },
      onSetRoomTheme: (theme: RoomTheme) => {
        propsRef.current.onRoomChange((prev) => ({ ...prev, theme }));
      },
      onExitVr: () => {
        const eng = engineRef.current;
        if (eng?.xrSession) {
          void eng.xrSession.end();
        } else if (eng && eng.xrMode === 'desktop_sim') {
          eng.xrMode = 'none';
          eng.vrMenu.group.visible = false;
          eng.cleanupSessionState();
          propsRef.current.onXrStatusChange({
            vrSupported: false,
            arSupported: false,
            checked: true,
            activeMode: 'none',
          });
        }
      },
    });
    vrMenu.group.visible = false;

    const rayGeo = new THREE.BufferGeometry().setFromPoints([
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 0, -4),
    ]);
    const rayMat = new THREE.LineBasicMaterial({
      color: '#f43f5e',
      transparent: true,
      opacity: 0.8,
    });

    const softGlowTex = createSoftHighlightTexture();
    const makeGlowSprite = () => {
      const mat = new THREE.SpriteMaterial({
        map: softGlowTex,
        color: '#38bdf8',
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: false,
      });
      const sp = new THREE.Sprite(mat);
      sp.scale.setScalar(0.18);
      sp.renderOrder = 12;
      sp.visible = false;
      scene.add(sp);
      return sp;
    };
    const highlightSprites = [makeGlowSprite(), makeGlowSprite()];
    const desktopHoverSprite = makeGlowSprite();

    const controllerGrabState = new Map<
      number,
      {
        button: 'squeeze';
        mode: 'hand' | 'ray';
        dist: number;
        localOffset: THREE.Vector3;
        instance: PhysicsCharacterInstance;
        partKey: GrabPartKey;
      }
    >();
    const menuDragControllers = new Set<number>();
    const connectedControllers = new Set<number>();
    const prevCtrlPos = [new THREE.Vector3(), new THREE.Vector3()];
    const hasPrevCtrlPos = [false, false];
    const ctrlVel = [new THREE.Vector3(), new THREE.Vector3()];
    const handProbes: HandPushProbe[] = [];
    let leftCtrlObj: THREE.Group | null = null;
    let rightCtrlObj: THREE.Group | null = null;

    const getColliderMeshes = (): THREE.Object3D[] => colliderMeshesCache;

    const handleControllerMenuClick = (ctrlIdx: number, ctrl: THREE.Group) => {
      if (!vrMenu.group.visible) return;
      _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
      _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
      _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
      _hoverRay.set(_rayOrigin, _rayDir);
      _hoverRay.near = 0.03;
      _hoverRay.far = 12;

      const panelHits = _hoverRay.intersectObject(vrMenu.mesh, false);
      if (panelHits.length > 0 && panelHits[0].uv) {
        if (vrMenu.handleUvClick(panelHits[0].uv)) {
          menuDragControllers.add(ctrlIdx);
        }
      }
    };

    const handleControllerGripGrab = (ctrlIdx: number, ctrl: THREE.Group) => {
      _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
      _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
      _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
      _hoverRay.set(_rayOrigin, _rayDir);
      _hoverRay.near = 0.03;
      _hoverRay.far = 12;

      ctrl.getWorldQuaternion(_ctrlQuat);

      // 1) Direct Near-Hand Proximity Grab (0.24m surface distance around controller palm)
      const near = physics.findNearestGrabbable(
        _rayOrigin,
        0.24,
        instances,
        _hoverPos
      );
      if (near) {
        if (engineRef.current) {
          engineRef.current.selectedInstanceId = near.instance.instanceId;
          refreshVrMenu();
        }
        const localOffset = _hoverPos.clone();
        ctrl.worldToLocal(localOffset);
        controllerGrabState.set(ctrlIdx, {
          button: 'squeeze',
          mode: 'hand',
          dist: near.distance,
          localOffset,
          instance: near.instance,
          partKey: near.partKey,
        });
        physics.startGrab(
          `ctrl-${ctrlIdx}`,
          near.instance,
          near.partKey,
          _hoverPos,
          _ctrlQuat
        );
        return;
      }

      // 2) Raycast Distant Grab (only when Grab Reach is set to Far)
      if (propsRef.current.room.grabReach !== 'far') return;

      const hits = _hoverRay.intersectObjects(getColliderMeshes(), false);
      if (hits.length > 0) {
        const hit = hits[0];
        const instId = hit.object.userData.instanceId as string;
        const partKey = hit.object.userData.partKey as GrabPartKey;
        const inst = instances.find((i) => i.instanceId === instId);
        if (inst) {
          if (engineRef.current) {
            engineRef.current.selectedInstanceId = instId;
            refreshVrMenu();
          }
          controllerGrabState.set(ctrlIdx, {
            button: 'squeeze',
            mode: 'ray',
            dist: hit.distance,
            localOffset: new THREE.Vector3(),
            instance: inst,
            partKey,
          });
          physics.startGrab(
            `ctrl-${ctrlIdx}`,
            inst,
            partKey,
            hit.point,
            _ctrlQuat
          );
        }
      }
    };

    const releaseControllerGrab = (
      ctrlIdx: number,
      button: 'select' | 'squeeze'
    ) => {
      if (button === 'select') {
        if (menuDragControllers.has(ctrlIdx)) {
          menuDragControllers.delete(ctrlIdx);
          vrMenu.endDrag();
        }
        return;
      }
      const existing = controllerGrabState.get(ctrlIdx);
      if (!existing) return;
      controllerGrabState.delete(ctrlIdx);
      physics.endGrab(`ctrl-${ctrlIdx}`);
      refreshVrMenu();
    };

    const setupController = (index: number) => {
      const ctrl = renderer.xr.getController(index);
      const line = new THREE.Line(rayGeo, rayMat);
      ctrl.add(line);

      const dot = new THREE.Mesh(
        new THREE.SphereGeometry(0.012, 8, 8),
        new THREE.MeshBasicMaterial({ color: '#ffffff' })
      );
      ctrl.add(dot);

      ctrl.addEventListener('selectstart', () =>
        handleControllerMenuClick(index, ctrl)
      );
      ctrl.addEventListener('selectend', () =>
        releaseControllerGrab(index, 'select')
      );
      ctrl.addEventListener('squeezestart', () =>
        handleControllerGripGrab(index, ctrl)
      );
      ctrl.addEventListener('squeezeend', () =>
        releaseControllerGrab(index, 'squeeze')
      );

      ctrl.addEventListener('connected', (ev) => {
        connectedControllers.add(index);
        hasPrevCtrlPos[index] = false;
        const data = (ev as unknown as { data?: { handedness?: string } }).data;
        if (data?.handedness === 'left') {
          leftCtrlObj = ctrl;
          if (engineRef.current) {
            engineRef.current.leftController = ctrl;
            if (engineRef.current.xrMode === 'vr' || engineRef.current.xrMode === 'ar') {
              ctrl.add(vrMenu.group);
              vrMenu.group.position.set(0.03, 0.145, -0.055);
              vrMenu.group.rotation.set(-0.58, 0.12, 0);
            }
          }
        } else if (data?.handedness === 'right') {
          rightCtrlObj = ctrl;
          if (engineRef.current) {
            engineRef.current.rightController = ctrl;
          }
        }
      });

      ctrl.addEventListener('disconnected', () => {
        connectedControllers.delete(index);
        hasPrevCtrlPos[index] = false;
      });

      cameraRig.add(ctrl);
      return ctrl;
    };

    const ctrl0 = setupController(0);
    const ctrl1 = setupController(1);
    leftCtrlObj = ctrl0;
    rightCtrlObj = ctrl1;

    applyRoomThemeAndLighting(
      roomBundle,
      scene,
      renderer,
      propsRef.current.room.theme,
      propsRef.current.room.lighting,
      false
    );
    renderer.render(scene, camera);

    const cleanupSessionState = () => {
      controllerGrabState.forEach((_v, idx) => {
        physics.endGrab(`ctrl-${idx}`);
      });
      controllerGrabState.clear();
      menuDragControllers.clear();
      vrMenu.endDrag();
      isDraggingMenuSlider = false;
      if (isMouseGrabbing) {
        isMouseGrabbing = false;
        isMouseRotating = false;
        desktopGrabInst = null;
        physics.endGrab('mouse');
      }
      desktopHoverInst = null;
      desktopHoverSprite.visible = false;
      highlightSprites[0].visible = false;
      highlightSprites[1].visible = false;
      controls.enabled = true;
    };

    engineRef.current = {
      renderer,
      scene,
      camera,
      controls,
      cameraRig,
      roomBundle,
      physics,
      instances,
      colliderMeshesCache,
      rebuildColliderMeshesCache,
      selectedInstanceId: null,
      vrMenu,
      leftController: leftCtrlObj,
      rightController: rightCtrlObj,
      xrSession: null,
      boundedRefSpace: null,
      xrMode: 'none',
      isSpawning: false,
      isStartingSession: false,
      isSoftwareGl,
      envInitialized: false,
      compiledModeKey: null,
      ensureSceneEnvironment,
      kickSoftwareLoop: () => {
        if (isSoftwareGl && frameTimerId === 0 && !disposed) {
          softwareTick();
        }
      },
      cleanupSessionState,
      spawningStatus: null,
      refreshVrMenu,
    };

    if (navigator.xr) {
      Promise.all([
        navigator.xr.isSessionSupported('immersive-vr').catch(() => false),
        navigator.xr.isSessionSupported('immersive-ar').catch(() => false),
      ]).then(([vrSupported, arSupported]) => {
        propsRef.current.onXrStatusChange({
          vrSupported,
          arSupported,
          checked: true,
          activeMode: 'none',
        });
      });
    } else {
      propsRef.current.onXrStatusChange({
        vrSupported: false,
        arSupported: false,
        checked: true,
        activeMode: 'none',
      });
    }

    const pointerRay = new THREE.Raycaster();
    const pointerNdc = new THREE.Vector2();
    let mouseGrabDist = 0;
    let isMouseGrabbing = false;
    let isMouseRotating = false;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let isDraggingMenuSlider = false;
    let desktopGrabInst: PhysicsCharacterInstance | null = null;
    let desktopGrabPart: GrabPartKey = 'pelvis';
    let desktopHoverInst: PhysicsCharacterInstance | null = null;
    let desktopHoverPart: GrabPartKey = 'pelvis';
    let altPushActive = false;
    let altPushDepth = 1.45;
    const altPushPos = new THREE.Vector3();
    const prevAltPushPos = new THREE.Vector3();
    let hasPrevAltPush = false;
    const altPushVel = new THREE.Vector3();
    const _desktopGrabOrigin = new THREE.Vector3();
    const _hoveredParts = new Map<PhysicsCharacterInstance, Set<GrabPartKey>>();
    const _grabbedParts = new Map<PhysicsCharacterInstance, Set<GrabPartKey>>();
    const markPart = (
      map: Map<PhysicsCharacterInstance, Set<GrabPartKey>>,
      inst: PhysicsCharacterInstance,
      part: GrabPartKey
    ) => {
      let set = map.get(inst);
      if (!set) {
        set = new Set<GrabPartKey>();
        map.set(inst, set);
      }
      set.add(part);
    };

    const updateNdc = (cx: number, cy: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      pointerNdc.x = ((cx - rect.left) / rect.width) * 2 - 1;
      pointerNdc.y = -((cy - rect.top) / rect.height) * 2 + 1;
    };

    const onContextMenu = (e: MouseEvent) => {
      const eng = engineRef.current;
      if (eng && eng.xrMode === 'desktop_sim') {
        e.preventDefault();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const eng = engineRef.current;
      if (!eng || eng.xrMode !== 'desktop_sim') return;
      if (e.button !== 0 && e.button !== 2) return;

      lastPointerX = e.clientX;
      lastPointerY = e.clientY;
      updateNdc(e.clientX, e.clientY);
      pointerRay.setFromCamera(pointerNdc, camera);

      if (e.button === 0 && vrMenu.group.visible) {
        const panelHits = pointerRay.intersectObject(vrMenu.mesh, false);
        if (panelHits.length > 0 && panelHits[0].uv) {
          if (vrMenu.handleUvClick(panelHits[0].uv)) {
            isDraggingMenuSlider = true;
            controls.enabled = false;
          }
          return;
        }
      }

      const hits = pointerRay.intersectObjects(getColliderMeshes(), false);
      if (hits.length > 0) {
        const hit = hits[0];
        const instId = hit.object.userData.instanceId as string;
        const partKey = hit.object.userData.partKey as GrabPartKey;
        const inst = instances.find((i) => i.instanceId === instId);
        if (inst) {
          eng.selectedInstanceId = instId;
          refreshVrMenu();
          mouseGrabDist = hit.distance;
          isMouseGrabbing = true;
          isMouseRotating = e.button === 2 || e.shiftKey;
          desktopGrabInst = inst;
          desktopGrabPart = partKey;
          _desktopGrabOrigin.copy(hit.point);
          _desktopGrabQuat.identity();
          controls.enabled = false;
          physics.startGrab('mouse', inst, partKey, hit.point, _desktopGrabQuat);
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const eng = engineRef.current;
      if (!eng || eng.xrMode !== 'desktop_sim') {
        desktopHoverSprite.visible = false;
        desktopHoverInst = null;
        return;
      }
      const dx = e.clientX - lastPointerX;
      const dy = e.clientY - lastPointerY;
      lastPointerX = e.clientX;
      lastPointerY = e.clientY;

      updateNdc(e.clientX, e.clientY);
      pointerRay.setFromCamera(pointerNdc, camera);

      if (isDraggingMenuSlider && vrMenu.group.visible) {
        const panelHits = pointerRay.intersectObject(vrMenu.mesh, false);
        if (panelHits.length > 0 && panelHits[0].uv) {
          vrMenu.handleUvDrag(panelHits[0].uv);
        }
        return;
      }

      if (isMouseGrabbing) {
        if (isMouseRotating || e.shiftKey) {
          // Full 3-axis rotation around camera up/right vectors while holding position
          camera.getWorldDirection(_forwardVec);
          _rightVec.crossVectors(_forwardVec, THREE.Object3D.DEFAULT_UP).normalize();
          _rotDelta.setFromAxisAngle(THREE.Object3D.DEFAULT_UP, dx * 0.012);
          _desktopGrabQuat.premultiply(_rotDelta);
          _rotDelta.setFromAxisAngle(_rightVec, dy * 0.012);
          _desktopGrabQuat.premultiply(_rotDelta);
          physics.moveGrab('mouse', _desktopGrabOrigin, _desktopGrabQuat);
          desktopHoverSprite.position.copy(_desktopGrabOrigin);
        } else {
          _grabTarget
            .copy(pointerRay.ray.origin)
            .addScaledVector(pointerRay.ray.direction, mouseGrabDist);
          _desktopGrabOrigin.copy(_grabTarget);
          physics.moveGrab('mouse', _grabTarget, _desktopGrabQuat);
          desktopHoverSprite.position.copy(_grabTarget);
        }
        desktopHoverSprite.material.color.set('#fb7185');
        desktopHoverSprite.scale.setScalar(0.085);
        desktopHoverSprite.visible = true;
        return;
      }

      if (e.altKey && !isMouseGrabbing && instances.length > 0) {
        altPushActive = true;
        const targetInst =
          instances.find((it) => it.instanceId === eng.selectedInstanceId) ?? instances[0];
        const hits = pointerRay.intersectObjects(getColliderMeshes(), false);
        if (hits.length > 0) {
          altPushDepth = hits[0].distance;
          altPushPos.copy(hits[0].point);
        } else {
          camera.getWorldDirection(_forwardVec);
          const refPos = targetInst.bodies.torso.position;
          _probePlanePt.set(refPos.x, refPos.y, refPos.z);
          _probePlane.setFromNormalAndCoplanarPoint(_forwardVec, _probePlanePt);
          if (pointerRay.ray.intersectPlane(_probePlane, _grabTarget)) {
            altPushPos.copy(_grabTarget);
          } else {
            altPushPos.copy(pointerRay.ray.origin).addScaledVector(pointerRay.ray.direction, altPushDepth);
          }
        }
        desktopHoverInst = null;
        desktopHoverSprite.position.copy(altPushPos);
        desktopHoverSprite.material.color.set('#f59e0b');
        desktopHoverSprite.scale.setScalar(0.11);
        desktopHoverSprite.visible = true;
        return;
      }
      altPushActive = false;
      hasPrevAltPush = false;

      if (instances.length > 0) {
        const hits = pointerRay.intersectObjects(getColliderMeshes(), false);
        if (hits.length > 0) {
          const hitInstId = hits[0].object.userData.instanceId as string;
          const hitPart = hits[0].object.userData.partKey as GrabPartKey;
          desktopHoverInst =
            instances.find((i) => i.instanceId === hitInstId) ?? null;
          desktopHoverPart = hitPart;
          desktopHoverSprite.position.copy(hits[0].point);
          desktopHoverSprite.material.color.set(
            physics.getGrabBehavior() === 'pin' ? '#c084fc' : '#38bdf8'
          );
          desktopHoverSprite.scale.setScalar(0.085);
          desktopHoverSprite.visible = true;
          return;
        }
      }
      desktopHoverInst = null;
      desktopHoverSprite.visible = false;
    };

    const onPointerUp = () => {
      if (isDraggingMenuSlider) {
        isDraggingMenuSlider = false;
        controls.enabled = true;
        vrMenu.endDrag();
      }
      if (isMouseGrabbing) {
        isMouseGrabbing = false;
        isMouseRotating = false;
        desktopGrabInst = null;
        controls.enabled = true;
        physics.endGrab('mouse');
        desktopHoverSprite.visible = false;
        refreshVrMenu();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (!isMouseGrabbing) return;
      if (isMouseRotating || e.shiftKey) {
        camera.getWorldDirection(_rotAxis);
        _rotDelta.setFromAxisAngle(_rotAxis, e.deltaY * 0.0025);
        _desktopGrabQuat.premultiply(_rotDelta);
        physics.moveGrab('mouse', _desktopGrabOrigin, _desktopGrabQuat);
      } else {
        mouseGrabDist = THREE.MathUtils.clamp(
          mouseGrabDist - e.deltaY * 0.0015,
          0.3,
          5.0
        );
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const eng = engineRef.current;
      if (!eng || eng.xrMode !== 'desktop_sim') return;
      if (e.key === 'm' || e.key === 'M' || e.key === 'Tab') {
        e.preventDefault();
        vrMenu.group.visible = !vrMenu.group.visible;
        return;
      }
      if (isMouseGrabbing) {
        if (e.key === 'q' || e.key === 'Q' || e.key === 'e' || e.key === 'E') {
          camera.getWorldDirection(_rotAxis);
          const dir = e.key === 'q' || e.key === 'Q' ? 0.14 : -0.14;
          _rotDelta.setFromAxisAngle(_rotAxis, dir);
          _desktopGrabQuat.premultiply(_rotDelta);
          physics.moveGrab('mouse', _desktopGrabOrigin, _desktopGrabQuat);
        } else if (e.key === 'r' || e.key === 'R') {
          _desktopGrabQuat.identity();
          physics.moveGrab('mouse', _desktopGrabOrigin, _desktopGrabQuat);
        }
      }
    };

    const domEl = renderer.domElement;
    domEl.addEventListener('contextmenu', onContextMenu);
    domEl.addEventListener('pointerdown', onPointerDown);
    domEl.addEventListener('wheel', onWheel, { passive: true });
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);

    const onResize = () => {
      if (!container) return;
      const w = Math.max(1, container.clientWidth);
      const h = Math.max(1, container.clientHeight);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      const eng = engineRef.current;
      if (eng && eng.xrMode === 'none') {
        renderer.render(scene, camera);
      }
    };
    window.addEventListener('resize', onResize);

    let prevLeftMenuBtnDown = false;
    const clock = new THREE.Clock();
    let frameTimerId = 0;
    let disposed = false;

    const renderFrame = (_time?: number, xrFrame?: XRFrame) => {
      if (disposed) return;
      const eng = engineRef.current;
      if (!eng) return;

      // Pause 3D simulation & rendering while sitting on the Start Menu
      if (eng.xrMode === 'none') {
        clock.getDelta();
        return;
      }

      const delta = Math.min(clock.getDelta(), 0.05);
      const elapsed = clock.getElapsedTime();

      // Sync Quest MR planes/meshes ONLY in Passthrough AR mode (never inject real-world walls into VR)
      if (eng.xrMode === 'ar' && xrFrame) {
        const refSpace = renderer.xr.getReferenceSpace();
        physics.syncXrRoomColliders(
          xrFrame,
          refSpace,
          eng.boundedRefSpace,
          scene
        );
      }

      _hoveredParts.clear();
      _grabbedParts.clear();
      const pinMode = physics.getGrabBehavior() === 'pin';
      const pulse = 0.16 + Math.sin(elapsed * 5.2) * 0.022;

      if (eng.xrSession) {
        let leftMenuBtnPressed = false;
        let leftStickX = 0;
        let leftStickY = 0;
        let rightStickX = 0;
        let rightStickY = 0;

        for (const source of eng.xrSession.inputSources) {
          const gp = source.gamepad;
          if (!gp) continue;

          if (source.handedness === 'left') {
            const b4 = gp.buttons[4]?.pressed ?? false;
            const b5 = gp.buttons[5]?.pressed ?? false;
            const b6 = gp.buttons[6]?.pressed ?? false;
            if (b4 || b5 || b6) leftMenuBtnPressed = true;

            if (gp.axes.length >= 4) {
              leftStickX = gp.axes[2];
              leftStickY = gp.axes[3];
            }
          } else if (source.handedness === 'right' && gp.axes.length >= 4) {
            rightStickX = gp.axes[2];
            rightStickY = gp.axes[3];
          }
        }

        // Movement & turning around the space (Rotation is handled via VR panel buttons)
        let hasRayGrab = false;
        controllerGrabState.forEach((g) => {
          if (g.mode === 'ray') hasRayGrab = true;
        });

        if (eng.xrMode !== 'ar') {
          const xrCam = renderer.xr.getCamera();
          xrCam.getWorldDirection(_forwardVec);
          _forwardVec.y = 0;
          if (_forwardVec.lengthSq() > 1e-5) _forwardVec.normalize();
          _rightVec
            .crossVectors(_forwardVec, THREE.Object3D.DEFAULT_UP)
            .normalize();

          if (Math.abs(leftStickX) > 0.15 || Math.abs(leftStickY) > 0.15) {
            cameraRig.position.addScaledVector(
              _forwardVec,
              -leftStickY * delta * 1.85
            );
            cameraRig.position.addScaledVector(
              _rightVec,
              leftStickX * delta * 1.85
            );
          }

          if (Math.abs(rightStickX) > 0.22) {
            cameraRig.rotation.y -= rightStickX * delta * 1.85;
          }
          if (!hasRayGrab && Math.abs(rightStickY) > 0.18) {
            cameraRig.position.addScaledVector(
              _forwardVec,
              -rightStickY * delta * 1.85
            );
          }

          // Keep VR user inside virtual room boundaries
          const rt = propsRef.current.room.theme;
          if (rt === 'loft') {
            cameraRig.position.x = THREE.MathUtils.clamp(cameraRig.position.x, -2.95, 2.95);
            cameraRig.position.z = THREE.MathUtils.clamp(cameraRig.position.z, -2.15, 2.55);
          } else if (rt === 'tatami') {
            cameraRig.position.x = THREE.MathUtils.clamp(cameraRig.position.x, -2.55, 2.55);
            cameraRig.position.z = THREE.MathUtils.clamp(cameraRig.position.z, -2.05, 2.45);
          } else if (rt === 'terrace') {
            cameraRig.position.x = THREE.MathUtils.clamp(cameraRig.position.x, -2.85, 2.85);
            cameraRig.position.z = THREE.MathUtils.clamp(cameraRig.position.z, -2.2, 2.55);
          }
        }

        if (leftMenuBtnPressed && !prevLeftMenuBtnDown) {
          vrMenu.group.visible = !vrMenu.group.visible;
          if (vrMenu.group.visible) refreshVrMenu();
        }
        prevLeftMenuBtnDown = leftMenuBtnPressed;

        // Smooth VR slider dragging while trigger held on the left-hand menu
        menuDragControllers.forEach((ctrlIdx) => {
          if (!vrMenu.group.visible) return;
          const ctrl = renderer.xr.getController(ctrlIdx);
          _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
          _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
          _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
          _hoverRay.set(_rayOrigin, _rayDir);
          _hoverRay.near = 0.03;
          _hoverRay.far = 4;
          const hits = _hoverRay.intersectObject(vrMenu.mesh, false);
          if (hits.length > 0 && hits[0].uv) {
            vrMenu.handleUvDrag(hits[0].uv);
          }
        });

        controllerGrabState.forEach((grab, idx) => {
          const ctrl = renderer.xr.getController(idx);
          ctrl.getWorldQuaternion(_ctrlQuat);
          if (grab.mode === 'hand') {
            _grabTarget.copy(grab.localOffset);
            ctrl.localToWorld(_grabTarget);
          } else {
            if (Math.abs(rightStickY) > 0.18) {
              grab.dist = THREE.MathUtils.clamp(
                grab.dist - rightStickY * delta * 1.5,
                0.28,
                4.5
              );
            }
            _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
            _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
            _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
            _grabTarget.copy(_rayOrigin).addScaledVector(_rayDir, grab.dist);
          }
          physics.moveGrab(`ctrl-${idx}`, _grabTarget, _ctrlQuat);
          markPart(_grabbedParts, grab.instance, grab.partKey);
        });

        // Soft glow orbs + slim capsule Fresnel highlights when hovering or grabbing
        for (let idx = 0; idx < 2; idx++) {
          const sp = highlightSprites[idx];
          const grab = controllerGrabState.get(idx);
          const ctrl = renderer.xr.getController(idx);
          if (grab) {
            if (grab.mode === 'hand') {
              _grabTarget.copy(grab.localOffset);
              ctrl.localToWorld(_grabTarget);
            } else {
              _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
              _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
              _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
              _grabTarget.copy(_rayOrigin).addScaledVector(_rayDir, grab.dist);
            }
            sp.position.copy(_grabTarget);
            sp.material.color.set(pinMode ? '#e879f9' : '#fb7185');
            sp.material.opacity = 0.62;
            sp.scale.setScalar(pulse * 0.55);
            sp.visible = true;
          } else if (instances.length > 0) {
            _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
            const near = physics.findNearestGrabbable(
              _rayOrigin,
              0.24,
              instances,
              _hoverPos
            );
            if (near) {
              markPart(_hoveredParts, near.instance, near.partKey);
              sp.position.copy(_hoverPos);
              sp.material.color.set(pinMode ? '#c084fc' : '#38bdf8');
              sp.material.opacity = THREE.MathUtils.clamp(
                1 - near.distance / 0.26,
                0.28,
                0.68
              );
              sp.scale.setScalar(pulse * 0.62);
              sp.visible = true;
            } else if (propsRef.current.room.grabReach === 'far') {
              _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
              _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
              _hoverRay.set(_rayOrigin, _rayDir);
              _hoverRay.near = 0.05;
              _hoverRay.far = 5;
              const onMenu =
                vrMenu.group.visible &&
                _hoverRay.intersectObject(vrMenu.mesh, false).length > 0;
              if (!onMenu) {
                const hits = _hoverRay.intersectObjects(getColliderMeshes(), false);
                if (hits.length > 0) {
                  const hitInstId = hits[0].object.userData.instanceId as string;
                  const hitPart = hits[0].object.userData.partKey as GrabPartKey;
                  const hInst = instances.find((i) => i.instanceId === hitInstId);
                  if (hInst) {
                    markPart(_hoveredParts, hInst, hitPart);
                  }
                  sp.position.copy(hits[0].point);
                  sp.material.color.set(pinMode ? '#c084fc' : '#38bdf8');
                  sp.material.opacity = 0.48;
                  sp.scale.setScalar(0.085);
                  sp.visible = true;
                } else {
                  sp.visible = false;
                }
              } else {
                sp.visible = false;
              }
            } else {
              sp.visible = false;
            }
          } else {
            sp.visible = false;
          }
        }
      } else {
        highlightSprites[0].visible = false;
        highlightSprites[1].visible = false;
        if (desktopGrabInst) {
          markPart(_grabbedParts, desktopGrabInst, desktopGrabPart);
        } else if (desktopHoverInst) {
          markPart(_hoveredParts, desktopHoverInst, desktopHoverPart);
        }
        controls.update();
      }

      try {
        handProbes.length = 0;
        const safeInvDt = delta > 0.001 ? 1 / delta : 0;
        if (eng.xrSession) {
          for (let idx = 0; idx < 2; idx++) {
            if (!connectedControllers.has(idx) || controllerGrabState.has(idx)) {
              hasPrevCtrlPos[idx] = false;
              continue;
            }
            const ctrl = renderer.xr.getController(idx);
            _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
            if (_rayOrigin.lengthSq() < 1e-6) continue;
            if (hasPrevCtrlPos[idx] && safeInvDt > 0) {
              ctrlVel[idx].subVectors(_rayOrigin, prevCtrlPos[idx]).multiplyScalar(safeInvDt);
              if (ctrlVel[idx].lengthSq() > 64) ctrlVel[idx].normalize().multiplyScalar(8);
            } else {
              ctrlVel[idx].set(0, 0, 0);
            }
            prevCtrlPos[idx].copy(_rayOrigin);
            hasPrevCtrlPos[idx] = true;
            handProbes.push({
              id: `ctrl-${idx}`,
              pos: prevCtrlPos[idx],
              vel: ctrlVel[idx],
              radius: 0.078,
            });
          }
        } else if (altPushActive && !isMouseGrabbing) {
          if (hasPrevAltPush && safeInvDt > 0) {
            altPushVel.subVectors(altPushPos, prevAltPushPos).multiplyScalar(safeInvDt);
            if (altPushVel.lengthSq() > 64) altPushVel.normalize().multiplyScalar(8);
          } else {
            altPushVel.set(0, 0, 0);
          }
          prevAltPushPos.copy(altPushPos);
          hasPrevAltPush = true;
          handProbes.push({
            id: 'mouse-push',
            pos: altPushPos,
            vel: altPushVel,
            radius: 0.095,
          });
        }

        physics.updatePartHighlights(
          instances,
          _hoveredParts,
          _grabbedParts,
          pinMode,
          Math.sin(elapsed * 5.2) * 0.5 + 0.5
        );
        if (eng && (eng.xrMode === 'vr' || eng.xrMode === 'ar') && renderer.xr.isPresenting) {
          renderer.xr.getCamera().getWorldPosition(_camWorldPos);
        } else {
          camera.getWorldPosition(_camWorldPos);
        }
        physics.step(delta, elapsed, instances, _camWorldPos, handProbes);
        renderer.render(scene, camera);
      } catch (err) {
        console.error('Frame render/simulation error:', err);
      }
    };

    const afterDraw = (cb: () => void) => {
      const gl = renderer.getContext() as WebGL2RenderingContext;
      const sync = gl.fenceSync?.(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      const poll = () => {
        if (disposed) return;
        const status = sync
          ? gl.getSyncParameter(sync, gl.SYNC_STATUS)
          : gl.SIGNALED;
        if (status === gl.UNSIGNALED) {
          frameTimerId = window.setTimeout(poll, 5);
        } else {
          if (sync) gl.deleteSync(sync);
          frameTimerId = window.setTimeout(cb, 80);
        }
      };
      frameTimerId = window.setTimeout(poll, 5);
    };

    const softwareTick = () => {
      if (disposed) return;
      const eng = engineRef.current;
      if (!eng || eng.xrMode === 'none') {
        frameTimerId = 0;
        return;
      }
      renderFrame();
      afterDraw(softwareTick);
    };

    if (!isSoftwareGl) {
      renderer.setAnimationLoop(renderFrame);
    }

    return () => {
      disposed = true;
      window.clearTimeout(frameTimerId);
      renderer.setAnimationLoop(null);

      controls.dispose();
      domEl.removeEventListener('contextmenu', onContextMenu);
      domEl.removeEventListener('pointerdown', onPointerDown);
      domEl.removeEventListener('wheel', onWheel);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onResize);
      renderer.domElement.removeEventListener(
        'webglcontextlost',
        handleContextLost
      );
      renderer.domElement.removeEventListener(
        'webglcontextrestored',
        handleContextRestored
      );

      instances.forEach((inst) => physics.removeCharacter(inst, scene));
      physics.clearXrRoomColliders(scene);
      highlightSprites.forEach((sp) => {
        scene.remove(sp);
        sp.material.dispose();
      });
      scene.remove(desktopHoverSprite);
      desktopHoverSprite.material.dispose();
      softGlowTex.dispose();
      vrMenu.dispose();
      rayGeo.dispose();
      rayMat.dispose();
      scene.environment = null;
      (envTarget as THREE.WebGLRenderTarget | null)?.dispose();
      renderer.dispose();
      if (domEl.parentNode === container) {
        container.removeChild(domEl);
      }
      engineRef.current = null;
    };
  }, []);

  return (
    <div className="relative w-full h-full overflow-hidden select-none">
      <div ref={mountRef} className="absolute inset-0 w-full h-full" />
      {contextLost && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#0e1017] text-slate-200">
          <p className="font-display text-lg font-semibold">
            Restoring WebGL Rendering Context...
          </p>
        </div>
      )}
    </div>
  );
});
