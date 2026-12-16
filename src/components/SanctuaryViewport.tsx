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
  PhysicsCharacterInstance,
  RagdollPartKey,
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

export interface SanctuaryViewportHandle {
  startVrSession: (mode: 'vr' | 'ar' | 'desktop_sim') => Promise<void>;
  exitSession: () => Promise<void>;
  spawnModelById: (modelId: string) => Promise<void>;
  prewarmModel: (
    modelId: string,
    onProgress?: (msg: string, pct?: number) => void
  ) => Promise<void>;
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
    selectedInstanceId: string | null;
    vrMenu: VrLeftHandMenu;
    leftController: THREE.Group | null;
    rightController: THREE.Group | null;
    xrSession: XRSession | null;
    boundedRefSpace: XRBoundedReferenceSpace | null;
    xrMode: 'none' | 'vr' | 'ar' | 'desktop_sim';
    isSpawning: boolean;
    spawningStatus: string | null;
    refreshVrMenu: () => void;
  } | null>(null);

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    eng.physics.setGravityEnabled(props.room.gravityEnabled, eng.instances);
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
  }, [props.library, props.room]);

  const prewarmModelInternal = async (
    modelId: string,
    onProgress?: (msg: string, pct?: number) => void
  ) => {
    const eng = engineRef.current;
    if (!eng) return;
    const asset = await preloadModelById(modelId, onProgress);

    onProgress?.('Uploading textures to GPU...', 88);
    // 1) Upload decoded textures to WebGL VRAM on Start Menu
    for (let i = 0; i < asset.textures.length; i++) {
      eng.renderer.initTexture(asset.textures[i]);
      if (i % 4 === 3) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // 2) Pre-compile shaders for BOTH VR (with fog) and MR (no fog)
    if (typeof eng.renderer.compileAsync === 'function') {
      await eng.renderer
        .compileAsync(asset.sceneRoot, eng.camera, eng.scene)
        .catch(() => {});
      const savedFog = eng.scene.fog;
      eng.scene.fog = null;
      await eng.renderer
        .compileAsync(asset.sceneRoot, eng.camera, eng.scene)
        .catch(() => {});
      eng.scene.fog = savedFog;
    }

    // 3) Render 1 tiny offscreen warmup frame while on Start Menu so WebGL2 allocates
    //    all VBOs, Skeleton boneTextures, and MorphTarget DataArrayTextures BEFORE VR!
    if (eng.xrMode === 'none') {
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
        // Ignore if software WebGL skips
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
    onProgress?.('Ready for VR', 100);
  };

  const spawnModelInternal = async (modelId: string) => {
    const eng = engineRef.current;
    if (!eng || eng.isSpawning) return;
    eng.isSpawning = true;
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

      let desiredPos = new THREE.Vector3(0, 0.35, -0.55);
      if (eng.xrMode === 'vr' || eng.xrMode === 'ar') {
        const xrCam = eng.renderer.xr.getCamera();
        xrCam.updateMatrixWorld(true);
        xrCam.getWorldPosition(_camWorldPos);
        xrCam.getWorldDirection(_forwardVec);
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
      setAvatarCelShaded(inst.visualRoot, propsRef.current.room.celShaded);

      // Hide until async stereo shader compilation completes so XR loop never freezes!
      inst.visualRoot.visible = false;
      eng.instances.push(inst);
      eng.selectedInstanceId = inst.instanceId;

      if (typeof eng.renderer.compileAsync === 'function') {
        const activeCam = eng.renderer.xr.isPresenting
          ? eng.renderer.xr.getCamera()
          : eng.camera;
        await eng.renderer
          .compileAsync(inst.visualRoot, activeCam, eng.scene)
          .catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 16));
      inst.visualRoot.visible = true;
    } catch {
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
    prewarmModel: prewarmModelInternal,
    startVrSession: async (mode: 'vr' | 'ar' | 'desktop_sim') => {
      const eng = engineRef.current;
      if (!eng) return;

      if (mode === 'desktop_sim') {
        eng.xrMode = 'desktop_sim';
        eng.camera.add(eng.vrMenu.group);
        eng.vrMenu.group.position.set(-0.34, -0.06, -0.68);
        eng.vrMenu.group.rotation.set(-0.08, 0.28, 0);
        eng.vrMenu.group.visible = true;
        eng.refreshVrMenu();
        propsRef.current.onXrStatusChange({
          vrSupported: false,
          arSupported: false,
          checked: true,
          activeMode: 'desktop_sim',
        });
        return;
      }

      if (!navigator.xr) {
        propsRef.current.onErrorNotice(
          'WebXR is not available in this browser. Open on Meta Quest 3 Browser or use VR Preview.'
        );
        return;
      }

      const sessionType: XRSessionMode =
        mode === 'ar' ? 'immersive-ar' : 'immersive-vr';
      try {
        const supported = await navigator.xr.isSessionSupported(sessionType);
        if (!supported) {
          propsRef.current.onErrorNotice(
            mode === 'ar'
              ? 'Mixed Reality requires a Quest 3 / passthrough WebXR browser.'
              : 'VR mode requires a WebXR headset browser such as Meta Quest 3.'
          );
          return;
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
        const session = await navigator.xr.requestSession(
          sessionType,
          sessionInit
        );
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
      } catch {
        propsRef.current.onErrorNotice(
          'Could not start WebXR session. Check headset connection and permissions.'
        );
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
    renderer.setSize(container.clientWidth, container.clientHeight);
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
    const pmremGenerator = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    const envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
    scene.environment = envTarget.texture;
    roomEnv.dispose();
    pmremGenerator.dispose();

    const camera = new THREE.PerspectiveCamera(
      55,
      container.clientWidth / container.clientHeight,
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

    const getSpawnedSummaries = (): SpawnedCharacterInfo[] =>
      instances.map((inst) => ({
        instanceId: inst.instanceId,
        modelId: inst.modelId,
        name: inst.name,
        mode: inst.mode,
        scale: inst.scale,
        pinnedCount: inst.pinnedParts.size,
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
      onToggleGravity: () => {
        propsRef.current.onRoomChange((prev) => ({
          ...prev,
          gravityEnabled: !prev.gravityEnabled,
        }));
      },
      onToggleGrabBehavior: () => {
        propsRef.current.onRoomChange((prev) => ({
          ...prev,
          grabBehavior: prev.grabBehavior === 'physics' ? 'pin' : 'physics',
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
        button: 'select' | 'squeeze';
        mode: 'hand' | 'ray';
        dist: number;
        localOffset: THREE.Vector3;
        instance: PhysicsCharacterInstance;
        partKey: RagdollPartKey;
      }
    >();
    const menuDragControllers = new Set<number>();
    let leftCtrlObj: THREE.Group | null = null;
    let rightCtrlObj: THREE.Group | null = null;

    const getColliderMeshes = (): THREE.Object3D[] => {
      const list: THREE.Object3D[] = [];
      instances.forEach((inst) => {
        Object.values(inst.proxies).forEach((m) => list.push(m));
      });
      return list;
    };

    const handleControllerGrabOrClick = (
      ctrlIdx: number,
      ctrl: THREE.Group,
      button: 'select' | 'squeeze'
    ) => {
      _tempMatrix.identity().extractRotation(ctrl.matrixWorld);
      _rayOrigin.setFromMatrixPosition(ctrl.matrixWorld);
      _rayDir.set(0, 0, -1).applyMatrix4(_tempMatrix);
      _hoverRay.set(_rayOrigin, _rayDir);
      _hoverRay.near = 0.03;
      _hoverRay.far = 12;

      if (vrMenu.group.visible) {
        const panelHits = _hoverRay.intersectObject(vrMenu.mesh, false);
        if (panelHits.length > 0 && panelHits[0].uv) {
          if (vrMenu.handleUvClick(panelHits[0].uv)) {
            menuDragControllers.add(ctrlIdx);
          }
          return;
        }
      }

      ctrl.getWorldQuaternion(_ctrlQuat);

      // 1) Direct Near-Hand Proximity Grab (0.22m surface distance around controller palm)
      const near = physics.findNearestGrabbable(
        _rayOrigin,
        0.22,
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
          button,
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

      // 2) Raycast Distant Grab
      const hits = _hoverRay.intersectObjects(getColliderMeshes(), false);
      if (hits.length > 0) {
        const hit = hits[0];
        const instId = hit.object.userData.instanceId as string;
        const partKey = hit.object.userData.partKey as RagdollPartKey;
        const inst = instances.find((i) => i.instanceId === instId);
        if (inst) {
          if (engineRef.current) {
            engineRef.current.selectedInstanceId = instId;
            refreshVrMenu();
          }
          controllerGrabState.set(ctrlIdx, {
            button,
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
      if (menuDragControllers.has(ctrlIdx) && button === 'select') {
        menuDragControllers.delete(ctrlIdx);
        vrMenu.endDrag();
      }
      const existing = controllerGrabState.get(ctrlIdx);
      if (!existing || existing.button !== button) return;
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
        handleControllerGrabOrClick(index, ctrl, 'select')
      );
      ctrl.addEventListener('selectend', () =>
        releaseControllerGrab(index, 'select')
      );
      ctrl.addEventListener('squeezestart', () =>
        handleControllerGrabOrClick(index, ctrl, 'squeeze')
      );
      ctrl.addEventListener('squeezeend', () =>
        releaseControllerGrab(index, 'squeeze')
      );

      ctrl.addEventListener('connected', (ev) => {
        const data = (ev as unknown as { data?: { handedness?: string } }).data;
        if (data?.handedness === 'left') {
          leftCtrlObj = ctrl;
          if (engineRef.current) {
            engineRef.current.leftController = ctrl;
            ctrl.add(vrMenu.group);
          }
        } else if (data?.handedness === 'right') {
          rightCtrlObj = ctrl;
          if (engineRef.current) {
            engineRef.current.rightController = ctrl;
          }
        }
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

    if (!isSoftwareGl) {
      renderer.compile(scene, camera);
    }

    engineRef.current = {
      renderer,
      scene,
      camera,
      controls,
      cameraRig,
      roomBundle,
      physics,
      instances,
      selectedInstanceId: null,
      vrMenu,
      leftController: leftCtrlObj,
      rightController: rightCtrlObj,
      xrSession: null,
      boundedRefSpace: null,
      xrMode: 'none',
      isSpawning: false,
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
    let desktopGrabPart: RagdollPartKey = 'pelvis';
    let desktopHoverInst: PhysicsCharacterInstance | null = null;
    let desktopHoverPart: RagdollPartKey = 'pelvis';
    const _desktopGrabOrigin = new THREE.Vector3();
    const _hoveredParts = new Map<PhysicsCharacterInstance, Set<RagdollPartKey>>();
    const _grabbedParts = new Map<PhysicsCharacterInstance, Set<RagdollPartKey>>();
    const markPart = (
      map: Map<PhysicsCharacterInstance, Set<RagdollPartKey>>,
      inst: PhysicsCharacterInstance,
      part: RagdollPartKey
    ) => {
      let set = map.get(inst);
      if (!set) {
        set = new Set<RagdollPartKey>();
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
        const partKey = hit.object.userData.partKey as RagdollPartKey;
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

      if (instances.length > 0) {
        const hits = pointerRay.intersectObjects(getColliderMeshes(), false);
        if (hits.length > 0) {
          const hitInstId = hits[0].object.userData.instanceId as string;
          const hitPart = hits[0].object.userData.partKey as RagdollPartKey;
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
      camera.aspect = container.clientWidth / container.clientHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(container.clientWidth, container.clientHeight);
    };
    window.addEventListener('resize', onResize);

    let prevLeftMenuBtnDown = false;
    const clock = new THREE.Clock();
    let frameTimerId = 0;
    let disposed = false;

    const renderFrame = (_time?: number, xrFrame?: XRFrame) => {
      if (disposed) return;
      const delta = Math.min(clock.getDelta(), 0.05);
      const elapsed = clock.getElapsedTime();
      const eng = engineRef.current;
      if (!eng) return;

      // Sync Quest Room-Scale Guardian boundaries (VR + MR) AND MR planes/scene meshes
      if ((eng.xrMode === 'vr' || eng.xrMode === 'ar') && xrFrame) {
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
        let rightStickY = 0;
        for (const source of eng.xrSession.inputSources) {
          const gp = source.gamepad;
          if (!gp) continue;

          if (source.handedness === 'left') {
            const b4 = gp.buttons[4]?.pressed ?? false;
            const b5 = gp.buttons[5]?.pressed ?? false;
            const b6 = gp.buttons[6]?.pressed ?? false;
            if (b4 || b5 || b6) leftMenuBtnPressed = true;

            if (eng.xrMode !== 'ar' && gp.axes.length >= 4) {
              const ax = gp.axes[2];
              const az = gp.axes[3];
              if (Math.abs(ax) > 0.15 || Math.abs(az) > 0.15) {
                const xrCam = renderer.xr.getCamera();
                xrCam.getWorldDirection(_forwardVec);
                _forwardVec.y = 0;
                _forwardVec.normalize();
                _rightVec
                  .crossVectors(_forwardVec, THREE.Object3D.DEFAULT_UP)
                  .normalize();
                cameraRig.position.addScaledVector(
                  _forwardVec,
                  -az * delta * 1.8
                );
                cameraRig.position.addScaledVector(
                  _rightVec,
                  ax * delta * 1.8
                );
              }
            }
          } else if (source.handedness === 'right' && gp.axes.length >= 4) {
            rightStickY = gp.axes[3];
            if (eng.xrMode !== 'ar') {
              const ax = gp.axes[2];
              if (Math.abs(ax) > 0.45) {
                cameraRig.rotation.y -= ax * delta * 1.6;
              }
            }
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
              0.22,
              instances,
              _hoverPos
            );
            if (near) {
              markPart(_hoveredParts, near.instance, near.partKey);
              sp.position.copy(_hoverPos);
              sp.material.color.set(pinMode ? '#c084fc' : '#38bdf8');
              sp.material.opacity = THREE.MathUtils.clamp(
                1 - near.distance / 0.24,
                0.28,
                0.68
              );
              sp.scale.setScalar(pulse * 0.62);
              sp.visible = true;
            } else {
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
                  const hitPart = hits[0].object.userData.partKey as RagdollPartKey;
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

      physics.updatePartHighlights(
        instances,
        _hoveredParts,
        _grabbedParts,
        pinMode,
        Math.sin(elapsed * 5.2) * 0.5 + 0.5
      );
      physics.step(delta, elapsed, instances);
      renderer.render(scene, camera);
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
      renderFrame();
      afterDraw(softwareTick);
    };

    if (isSoftwareGl) {
      softwareTick();
    } else {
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
      envTarget.dispose();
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
