import * as THREE from 'three';
import { LightingPreset, RoomTheme } from '../types/sanctuary';
import {
  createDeckTexture,
  createHardwoodTexture,
  createTatamiTexture,
} from './proceduralTextures';

export interface RoomEnvironmentBundle {
  root: THREE.Group;
  themeGroups: Record<RoomTheme, THREE.Group>;
  shadowCatcher: THREE.Mesh;
  lampShadeMat: THREE.MeshStandardMaterial;
  keyLight: THREE.DirectionalLight;
  fillLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  accentLight: THREE.PointLight;
  rimLight: THREE.DirectionalLight;
}

interface LightingConfig {
  skyColor: string;
  fogColor: string;
  keyColor: string;
  keyIntensity: number;
  hemiSky: string;
  hemiGround: string;
  hemiIntensity: number;
  accentColor: string;
  accentIntensity: number;
}

const LIGHTING_CONFIGS: Record<LightingPreset, LightingConfig> = {
  sunset: {
    skyColor: '#1f182a',
    fogColor: '#1f182a',
    keyColor: '#ffbe8a',
    keyIntensity: 2.2,
    hemiSky: '#c7b8ff',
    hemiGround: '#593e31',
    hemiIntensity: 0.9,
    accentColor: '#ff9f59',
    accentIntensity: 2.0,
  },
  night: {
    skyColor: '#0b0e18',
    fogColor: '#0b0e18',
    keyColor: '#9db8ff',
    keyIntensity: 0.95,
    hemiSky: '#3b4a7a',
    hemiGround: '#1a1a2e',
    hemiIntensity: 0.6,
    accentColor: '#ffb76b',
    accentIntensity: 2.8,
  },
  morning: {
    skyColor: '#d9e8f5',
    fogColor: '#d9e8f5',
    keyColor: '#fff6e5',
    keyIntensity: 2.6,
    hemiSky: '#e0f2fe',
    hemiGround: '#8d7b68',
    hemiIntensity: 1.15,
    accentColor: '#ffe4b5',
    accentIntensity: 0.9,
  },
  lofi: {
    skyColor: '#161124',
    fogColor: '#161124',
    keyColor: '#e879f9',
    keyIntensity: 1.3,
    hemiSky: '#38bdf8',
    hemiGround: '#2e1065',
    hemiIntensity: 0.85,
    accentColor: '#38bdf8',
    accentIntensity: 2.6,
  },
};

export function createRoomsAndLighting(
  scene: THREE.Scene,
  isSoftwareGl: boolean,
  maxAnisotropy: number
): RoomEnvironmentBundle {
  const root = new THREE.Group();
  scene.add(root);

  const hemiLight = new THREE.HemisphereLight('#d4d8ff', '#5c4638', 1.0);
  hemiLight.position.set(0, 6, 0);
  root.add(hemiLight);

  const keyLight = new THREE.DirectionalLight('#ffbe8a', 2.25);
  keyLight.position.set(2.8, 4.8, 3.2);
  keyLight.target.position.set(0, 0.75, -0.45);
  root.add(keyLight.target);
  if (!isSoftwareGl) {
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.width = 1024;
    keyLight.shadow.mapSize.height = 1024;
    keyLight.shadow.camera.near = 0.5;
    keyLight.shadow.camera.far = 14;
    const d = 2.9;
    keyLight.shadow.camera.left = -d;
    keyLight.shadow.camera.right = d;
    keyLight.shadow.camera.top = d;
    keyLight.shadow.camera.bottom = -d;
    keyLight.shadow.bias = -0.0004;
    keyLight.shadow.normalBias = 0.024;
    keyLight.shadow.radius = 2.4;
  }
  root.add(keyLight);

  // Soft front-side fill so faces and front outfits stay clearly lit without washing out shadows
  const fillLight = new THREE.DirectionalLight('#dbeafe', 0.65);
  fillLight.position.set(-2.6, 2.2, 3.0);
  root.add(fillLight);

  const rimLight = new THREE.DirectionalLight('#bae6fd', 0.85);
  rimLight.position.set(-3.2, 3.6, -3.5);
  root.add(rimLight);

  const accentLight = new THREE.PointLight('#ff9f59', 2.0, 9, 1.5);
  accentLight.position.set(1.8, 1.85, -1.7);
  root.add(accentLight);

  const lampShadeMat = new THREE.MeshStandardMaterial({
    color: '#fff1db',
    emissive: '#ffab5e',
    emissiveIntensity: 0.65,
    roughness: 0.85,
  });

  const themeGroups: Record<RoomTheme, THREE.Group> = {
    loft: buildCozyLoft(maxAnisotropy, lampShadeMat),
    tatami: buildTatamiSuite(maxAnisotropy),
    terrace: buildRooftopTerrace(maxAnisotropy),
    passthrough: new THREE.Group(),
  };

  Object.values(themeGroups).forEach((grp) => root.add(grp));

  // Shadow-catcher floor for Mixed Reality Passthrough
  const shadowCatcher = new THREE.Mesh(
    new THREE.PlaneGeometry(14, 14),
    new THREE.ShadowMaterial({ opacity: 0.36 })
  );
  shadowCatcher.rotation.x = -Math.PI / 2;
  shadowCatcher.position.y = 0.002;
  shadowCatcher.receiveShadow = true;
  shadowCatcher.visible = false;
  root.add(shadowCatcher);

  return {
    root,
    themeGroups,
    shadowCatcher,
    lampShadeMat,
    keyLight,
    fillLight,
    hemiLight,
    accentLight,
    rimLight,
  };
}

function buildCozyLoft(
  maxAnisotropy: number,
  lampShadeMat: THREE.MeshStandardMaterial
): THREE.Group {
  const grp = new THREE.Group();

  const woodTex = createHardwoodTexture(maxAnisotropy);
  // Exact room interior span: x in [-3.35, 3.35] (6.7m), z in [-2.55, 2.90] (5.45m)
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(6.7, 5.45),
    new THREE.MeshStandardMaterial({ map: woodTex, roughness: 0.62, metalness: 0.05 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, 0.175);
  floor.receiveShadow = true;
  grp.add(floor);

  const rug = new THREE.Mesh(
    new THREE.BoxGeometry(3.7, 0.02, 2.7),
    new THREE.MeshStandardMaterial({ color: '#e7dfd3', roughness: 0.94 })
  );
  rug.position.set(0, 0.015, -0.35);
  rug.receiveShadow = true;
  grp.add(rug);

  const wallMat = new THREE.MeshStandardMaterial({ color: '#2b2f42', roughness: 0.88 });
  const frontCullWallMat = new THREE.MeshStandardMaterial({
    color: '#25293b',
    roughness: 0.9,
    side: THREE.FrontSide,
  });
  const trimMat = new THREE.MeshStandardMaterial({
    color: '#181a24',
    roughness: 0.5,
    side: THREE.FrontSide,
  });

  const backWall = new THREE.Mesh(new THREE.BoxGeometry(6.84, 3.6, 0.14), wallMat);
  backWall.position.set(0, 1.8, -2.55);
  backWall.receiveShadow = true;
  grp.add(backWall);

  const leftWall = new THREE.Mesh(new THREE.BoxGeometry(0.14, 3.6, 5.59), wallMat);
  leftWall.position.set(-3.35, 1.8, 0.175);
  leftWall.receiveShadow = true;
  grp.add(leftWall);

  // Inward-facing right & front walls (visible from inside VR/room, one-way culled from outside for desktop orbit)
  const rightWall = new THREE.Mesh(new THREE.PlaneGeometry(5.45, 3.6), frontCullWallMat);
  rightWall.position.set(3.28, 1.8, 0.175);
  rightWall.rotation.y = -Math.PI / 2;
  rightWall.receiveShadow = true;
  grp.add(rightWall);

  const frontWall = new THREE.Mesh(new THREE.PlaneGeometry(6.7, 3.6), frontCullWallMat);
  frontWall.position.set(0, 1.8, 2.83);
  frontWall.rotation.y = Math.PI;
  frontWall.receiveShadow = true;
  grp.add(frontWall);

  // Subtle floor baseboards around all 4 room boundaries
  const baseboardBack = new THREE.Mesh(new THREE.BoxGeometry(6.6, 0.09, 0.03), trimMat);
  baseboardBack.position.set(0, 0.045, -2.47);
  const baseboardLeft = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.09, 5.3), trimMat);
  baseboardLeft.position.set(-3.27, 0.045, 0.175);
  const baseboardRight = new THREE.Mesh(new THREE.PlaneGeometry(5.3, 0.09), trimMat);
  baseboardRight.position.set(3.275, 0.045, 0.175);
  baseboardRight.rotation.y = -Math.PI / 2;
  const baseboardFront = new THREE.Mesh(new THREE.PlaneGeometry(6.6, 0.09), trimMat);
  baseboardFront.position.set(0, 0.045, 2.825);
  baseboardFront.rotation.y = Math.PI;
  grp.add(baseboardBack, baseboardLeft, baseboardRight, baseboardFront);

  const windowFrameMat = new THREE.MeshStandardMaterial({ color: '#181a24', roughness: 0.4, metalness: 0.4 });
  const windowPane = new THREE.Mesh(
    new THREE.PlaneGeometry(3.2, 2.0),
    new THREE.MeshStandardMaterial({
      color: '#3b4a7a',
      emissive: '#312e81',
      emissiveIntensity: 0.35,
      roughness: 0.2,
      metalness: 0.2,
    })
  );
  windowPane.position.set(-0.1, 1.85, -2.47);
  grp.add(windowPane);

  for (const x of [-1.7, -0.1, 1.5]) {
    const mullion = new THREE.Mesh(new THREE.BoxGeometry(0.06, 2.05, 0.06), windowFrameMat);
    mullion.position.set(x, 1.85, -2.45);
    grp.add(mullion);
  }

  // 3-Seat Sofa (matches Cannon-es collider at y = 0.44)
  const sofaFabric = new THREE.MeshStandardMaterial({ color: '#475569', roughness: 0.88 });
  const sofaWood = new THREE.MeshStandardMaterial({ color: '#4a3222', roughness: 0.55 });
  const pillowCoral = new THREE.MeshStandardMaterial({ color: '#fb7185', roughness: 0.85 });
  const pillowCream = new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.85 });

  const sofaBase = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.16, 0.92), sofaWood);
  sofaBase.position.set(-0.1, 0.16, -1.48);
  sofaBase.castShadow = true;
  sofaBase.receiveShadow = true;
  grp.add(sofaBase);

  const seatCushion = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.2, 0.84), sofaFabric);
  seatCushion.position.set(-0.1, 0.34, -1.44);
  seatCushion.castShadow = true;
  seatCushion.receiveShadow = true;
  grp.add(seatCushion);

  const backrest = new THREE.Mesh(new THREE.BoxGeometry(2.35, 0.55, 0.2), sofaFabric);
  backrest.position.set(-0.1, 0.65, -1.86);
  backrest.castShadow = true;
  grp.add(backrest);

  // Daybed
  const dbFrame = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.24, 1.85), sofaWood);
  dbFrame.position.set(-1.75, 0.16, 0.55);
  dbFrame.castShadow = true;
  grp.add(dbFrame);
  const dbMattress = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.16, 1.76), pillowCream);
  dbMattress.position.set(-1.75, 0.36, 0.55);
  dbMattress.receiveShadow = true;
  grp.add(dbMattress);

  // Armchair
  const chairSeat = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.36, 0.18, 20), pillowCoral);
  chairSeat.position.set(1.55, 0.34, 0.48);
  chairSeat.castShadow = true;
  grp.add(chairSeat);
  const chairBase = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.25, 0.25, 14), sofaWood);
  chairBase.position.set(1.55, 0.13, 0.48);
  grp.add(chairBase);

  // Coffee Table
  const tableTopMat = new THREE.MeshStandardMaterial({ color: '#5c3c28', roughness: 0.4, metalness: 0.05 });
  const tableTop = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.06, 0.68), tableTopMat);
  tableTop.position.set(0.05, 0.41, -0.25);
  tableTop.castShadow = true;
  tableTop.receiveShadow = true;
  grp.add(tableTop);

  for (const tx of [-0.46, 0.56]) {
    for (const tz of [-0.52, 0.02]) {
      const tLeg = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.018, 0.38, 10), tableTopMat);
      tLeg.position.set(tx, 0.19, tz);
      grp.add(tLeg);
    }
  }

  // Floor Lamp
  const lampBase = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.2, 0.04, 18),
    new THREE.MeshStandardMaterial({ color: '#ca8a04', metalness: 0.7, roughness: 0.3 })
  );
  lampBase.position.set(2.15, 0.02, -1.85);
  const lampPole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.02, 0.02, 1.65, 10),
    new THREE.MeshStandardMaterial({ color: '#ca8a04', metalness: 0.7, roughness: 0.3 })
  );
  lampPole.position.set(2.15, 0.84, -1.85);
  const lampShade = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.26, 0.34, 20), lampShadeMat);
  lampShade.position.set(2.15, 1.68, -1.85);
  grp.add(lampBase, lampPole, lampShade);

  return grp;
}

function buildTatamiSuite(maxAnisotropy: number): THREE.Group {
  const grp = new THREE.Group();
  const tatamiTex = createTatamiTexture(maxAnisotropy);

  // Exact room interior span: x in [-2.95, 2.95] (5.9m), z in [-2.40, 2.80] (5.2m)
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(5.9, 5.2),
    new THREE.MeshStandardMaterial({ map: tatamiTex, roughness: 0.86 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, 0, 0.2);
  floor.receiveShadow = true;
  grp.add(floor);

  const shojiPaperMat = new THREE.MeshStandardMaterial({
    color: '#fef3c7',
    emissive: '#fbbf24',
    emissiveIntensity: 0.15,
    roughness: 0.9,
  });
  const shojiInwardMat = new THREE.MeshStandardMaterial({
    color: '#f5e7bd',
    emissive: '#fbbf24',
    emissiveIntensity: 0.08,
    roughness: 0.92,
    side: THREE.FrontSide,
  });
  const woodFrameMat = new THREE.MeshStandardMaterial({ color: '#452815', roughness: 0.6 });

  const shojiBack = new THREE.Mesh(new THREE.BoxGeometry(6.0, 2.8, 0.08), shojiPaperMat);
  shojiBack.position.set(0, 1.4, -2.4);
  grp.add(shojiBack);

  const shojiLeft = new THREE.Mesh(new THREE.BoxGeometry(0.08, 2.8, 5.28), shojiPaperMat);
  shojiLeft.position.set(-2.95, 1.4, 0.2);
  grp.add(shojiLeft);

  // Inward-facing right & front shoji screens so room is enclosed inside VR while desktop orbit stays clear
  const shojiRight = new THREE.Mesh(new THREE.PlaneGeometry(5.2, 2.8), shojiInwardMat);
  shojiRight.position.set(2.89, 1.4, 0.2);
  shojiRight.rotation.y = -Math.PI / 2;
  grp.add(shojiRight);

  const shojiFront = new THREE.Mesh(new THREE.PlaneGeometry(5.9, 2.8), shojiInwardMat);
  shojiFront.position.set(0, 1.4, 2.74);
  shojiFront.rotation.y = Math.PI;
  grp.add(shojiFront);

  // Subtle floor sill framing
  const sillBack = new THREE.Mesh(new THREE.BoxGeometry(5.86, 0.07, 0.04), woodFrameMat);
  sillBack.position.set(0, 0.035, -2.35);
  const sillLeft = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.07, 5.1), woodFrameMat);
  sillLeft.position.set(-2.9, 0.035, 0.2);
  grp.add(sillBack, sillLeft);

  const kotatsuTop = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.05, 0.95), woodFrameMat);
  kotatsuTop.position.set(0, 0.355, -0.35);
  kotatsuTop.castShadow = true;
  grp.add(kotatsuTop);

  const kotatsuBlanket = new THREE.Mesh(
    new THREE.BoxGeometry(1.38, 0.28, 1.18),
    new THREE.MeshStandardMaterial({ color: '#991b1b', roughness: 0.92 })
  );
  kotatsuBlanket.position.set(0, 0.15, -0.35);
  grp.add(kotatsuBlanket);

  const futon = new THREE.Mesh(
    new THREE.BoxGeometry(0.95, 0.22, 1.85),
    new THREE.MeshStandardMaterial({ color: '#f8fafc', roughness: 0.9 })
  );
  futon.position.set(-1.75, 0.11, 0.65);
  futon.receiveShadow = true;
  grp.add(futon);

  return grp;
}

function buildRooftopTerrace(maxAnisotropy: number): THREE.Group {
  const grp = new THREE.Group();
  const deckTex = createDeckTexture(maxAnisotropy);

  // Exact terrace deck span: x in [-3.2, 3.2] (6.4m), z in [-2.52, 2.90] (5.42m)
  const deck = new THREE.Mesh(
    new THREE.PlaneGeometry(6.4, 5.42),
    new THREE.MeshStandardMaterial({ map: deckTex, roughness: 0.72 })
  );
  deck.rotation.x = -Math.PI / 2;
  deck.position.set(0, 0, 0.19);
  deck.receiveShadow = true;
  grp.add(deck);

  const railMat = new THREE.MeshStandardMaterial({ color: '#334155', metalness: 0.6, roughness: 0.3 });
  const glassMat = new THREE.MeshStandardMaterial({
    color: '#bae6fd',
    transparent: true,
    opacity: 0.28,
    roughness: 0.1,
  });

  // 4-sided perimeter glass & metal railing matching exact Cannon boundaries
  const addRailingSegment = (
    x: number,
    z: number,
    len: number,
    rotY: number
  ) => {
    const rGrp = new THREE.Group();
    rGrp.position.set(x, 0, z);
    rGrp.rotation.y = rotY;
    const top = new THREE.Mesh(new THREE.BoxGeometry(len, 0.06, 0.08), railMat);
    top.position.set(0, 1.05, 0);
    const glass = new THREE.Mesh(new THREE.BoxGeometry(len, 0.95, 0.03), glassMat);
    glass.position.set(0, 0.52, 0);
    rGrp.add(top, glass);
    grp.add(rGrp);
  };

  addRailingSegment(0, -2.52, 6.4, 0);
  addRailingSegment(0, 2.86, 6.4, 0);
  addRailingSegment(-3.18, 0.17, 5.42, Math.PI / 2);
  addRailingSegment(3.18, 0.17, 5.42, Math.PI / 2);

  const rattanMat = new THREE.MeshStandardMaterial({ color: '#6b4c35', roughness: 0.8 });
  const cushionMat = new THREE.MeshStandardMaterial({ color: '#f1f5f9', roughness: 0.85 });

  const sofaBase = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.24, 0.88), rattanMat);
  sofaBase.position.set(-0.05, 0.12, -1.35);
  const sofaCushion = new THREE.Mesh(new THREE.BoxGeometry(2.05, 0.2, 0.82), cushionMat);
  sofaCushion.position.set(-0.05, 0.34, -1.35);
  grp.add(sofaBase, sofaCushion);

  const lounger = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.24, 1.8), rattanMat);
  lounger.position.set(-1.68, 0.12, 0.5);
  const loungerPad = new THREE.Mesh(new THREE.BoxGeometry(0.84, 0.18, 1.72), cushionMat);
  loungerPad.position.set(-1.68, 0.33, 0.5);
  grp.add(lounger, loungerPad);

  const patioTable = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.05, 24), glassMat);
  patioTable.position.set(0, 0.425, -0.25);
  const tablePedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.24, 0.4, 14), railMat);
  tablePedestal.position.set(0, 0.2, -0.25);
  grp.add(patioTable, tablePedestal);

  return grp;
}

export function applyRoomThemeAndLighting(
  bundle: RoomEnvironmentBundle,
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  theme: RoomTheme,
  lighting: LightingPreset,
  isXrAr: boolean
): void {
  const isPassthrough = theme === 'passthrough' || isXrAr;

  (Object.keys(bundle.themeGroups) as RoomTheme[]).forEach((t) => {
    bundle.themeGroups[t].visible = !isPassthrough && t === theme;
  });

  bundle.shadowCatcher.visible = isPassthrough;

  const cfg = LIGHTING_CONFIGS[lighting];
  bundle.keyLight.color.set(cfg.keyColor);
  bundle.keyLight.intensity = isPassthrough
    ? Math.max(2.0, cfg.keyIntensity * 1.1)
    : cfg.keyIntensity;
  bundle.fillLight.color.set(cfg.hemiSky);
  bundle.fillLight.intensity = isPassthrough ? 0.72 : Math.max(0.5, cfg.hemiIntensity * 0.65);
  bundle.rimLight.color.set(cfg.hemiSky);
  bundle.rimLight.intensity = isPassthrough ? 0.85 : 0.8;
  bundle.hemiLight.color.set(cfg.hemiSky);
  bundle.hemiLight.groundColor.set(cfg.hemiGround);
  bundle.hemiLight.intensity = isPassthrough ? Math.max(0.95, cfg.hemiIntensity) : cfg.hemiIntensity;
  bundle.accentLight.color.set(cfg.accentColor);
  bundle.accentLight.intensity = cfg.accentIntensity;
  bundle.lampShadeMat.emissive.set(cfg.accentColor);

  if (isPassthrough) {
    scene.background = null;
    scene.fog = null;
    renderer.setClearColor(0x000000, 0);
  } else {
    const bgCol = new THREE.Color(cfg.skyColor);
    scene.background = bgCol;
    scene.fog = new THREE.FogExp2(cfg.fogColor, 0.045);
    renderer.setClearColor(bgCol, 1);
  }
}
