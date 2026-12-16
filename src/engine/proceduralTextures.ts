import * as THREE from 'three';

export type FaceExpression = 'open' | 'happy' | 'sleep';

export function createFaceTexture(
  eyeColor: string,
  skinTone: string,
  expression: FaceExpression,
  maxAnisotropy = 4
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  // Base skin tone
  ctx.fillStyle = skinTone;
  ctx.fillRect(0, 0, 512, 512);

  // Subtle cheek blush
  const drawBlush = (cx: number, cy: number) => {
    const grad = ctx.createRadialGradient(cx, cy, 4, cx, cy, 44);
    grad.addColorStop(0, 'rgba(244, 114, 142, 0.45)');
    grad.addColorStop(1, 'rgba(244, 114, 142, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.ellipse(cx, cy, 44, 24, 0, 0, Math.PI * 2);
    ctx.fill();
  };
  drawBlush(150, 315);
  drawBlush(362, 315);

  // Delicate eyebrows
  ctx.strokeStyle = '#3f2e28';
  ctx.lineWidth = 6;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(132, 188);
  ctx.quadraticCurveTo(168, 174, 206, 188);
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(306, 188);
  ctx.quadraticCurveTo(344, 174, 380, 188);
  ctx.stroke();

  const drawOpenEye = (cx: number, cy: number) => {
    // Sclera
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.ellipse(cx, cy, 38, 44, 0, 0, Math.PI * 2);
    ctx.fill();

    // Iris gradient
    const irisGrad = ctx.createLinearGradient(cx, cy - 34, cx, cy + 36);
    irisGrad.addColorStop(0, '#1e1b4b');
    irisGrad.addColorStop(0.45, eyeColor);
    irisGrad.addColorStop(1, '#fda4af');
    ctx.fillStyle = irisGrad;
    ctx.beginPath();
    ctx.ellipse(cx, cy + 3, 28, 34, 0, 0, Math.PI * 2);
    ctx.fill();

    // Pupil
    ctx.fillStyle = '#141225';
    ctx.beginPath();
    ctx.ellipse(cx, cy + 4, 12, 16, 0, 0, Math.PI * 2);
    ctx.fill();

    // Glossy catchlights
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.ellipse(cx - 11, cy - 12, 9, 10, -0.3, 0, Math.PI * 2);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(cx + 12, cy + 14, 4.5, 0, Math.PI * 2);
    ctx.fill();

    // Upper lash arc
    ctx.strokeStyle = '#271c19';
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy + 6, 40, Math.PI * 1.12, Math.PI * 1.88);
    ctx.stroke();
  };

  const drawHappyEye = (cx: number, cy: number) => {
    ctx.strokeStyle = '#271c19';
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy + 16, 32, Math.PI * 1.15, Math.PI * 1.85);
    ctx.stroke();
  };

  const drawSleepEye = (cx: number, cy: number) => {
    ctx.strokeStyle = '#3b2c27';
    ctx.lineWidth = 7;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.arc(cx, cy - 6, 30, Math.PI * 0.15, Math.PI * 0.85);
    ctx.stroke();
  };

  if (expression === 'open') {
    drawOpenEye(170, 250);
    drawOpenEye(342, 250);
  } else if (expression === 'happy') {
    drawHappyEye(170, 252);
    drawHappyEye(342, 252);
  } else {
    drawSleepEye(170, 255);
    drawSleepEye(342, 255);
  }

  // Subtle nose dot
  ctx.fillStyle = 'rgba(180, 110, 95, 0.45)';
  ctx.beginPath();
  ctx.arc(256, 308, 3.5, 0, Math.PI * 2);
  ctx.fill();

  // Mouth
  ctx.strokeStyle = '#a85555';
  ctx.lineWidth = 5.5;
  ctx.lineCap = 'round';
  if (expression === 'happy') {
    ctx.fillStyle = '#fb7185';
    ctx.beginPath();
    ctx.arc(256, 344, 16, 0, Math.PI);
    ctx.fill();
    ctx.stroke();
  } else if (expression === 'sleep') {
    ctx.beginPath();
    ctx.arc(256, 350, 7, 0, Math.PI * 2);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.arc(256, 340, 14, Math.PI * 0.18, Math.PI * 0.82);
    ctx.stroke();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

export function createHardwoodTexture(maxAnisotropy = 4): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#8b5e3c';
  ctx.fillRect(0, 0, 512, 512);

  const plankRows = 8;
  const plankH = 512 / plankRows;

  for (let r = 0; r < plankRows; r++) {
    const y = r * plankH;
    const offset = (r % 2) * 128;
    for (let c = -1; c < 3; c++) {
      const x = c * 256 + offset;
      const shade = ((r * 7 + c * 13) % 14) - 7;
      ctx.fillStyle = `rgb(${138 + shade}, ${94 + Math.floor(shade * 0.7)}, ${60 + Math.floor(shade * 0.5)})`;
      ctx.fillRect(x + 1, y + 1, 254, plankH - 2);

      // Fine wood grain lines
      ctx.strokeStyle = 'rgba(65, 38, 20, 0.14)';
      ctx.lineWidth = 1.5;
      for (let g = 0; g < 4; g++) {
        const gy = y + 10 + g * (plankH / 4.5);
        ctx.beginPath();
        ctx.moveTo(x + 4, gy);
        ctx.bezierCurveTo(x + 80, gy + 3, x + 170, gy - 3, x + 250, gy);
        ctx.stroke();
      }
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(4, 4);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

export function createTatamiTexture(maxAnisotropy = 4): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#b9be8a';
  ctx.fillRect(0, 0, 512, 512);

  // Reed weave
  ctx.strokeStyle = 'rgba(130, 138, 86, 0.25)';
  ctx.lineWidth = 2;
  for (let y = 0; y < 512; y += 6) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(512, y);
    ctx.stroke();
  }

  // Dark indigo cloth borders on two edges
  ctx.fillStyle = '#273043';
  ctx.fillRect(0, 0, 512, 18);
  ctx.fillRect(0, 494, 512, 18);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 6);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

export function createDeckTexture(maxAnisotropy = 4): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#5c4333';
  ctx.fillRect(0, 0, 512, 512);

  for (let i = 0; i < 8; i++) {
    const y = i * 64;
    ctx.fillStyle = i % 2 === 0 ? '#684c3a' : '#5e4434';
    ctx.fillRect(0, y + 2, 512, 60);
    ctx.fillStyle = '#2b1e16';
    ctx.fillRect(0, y, 512, 3);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(5, 5);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  return tex;
}

export function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  const grad = ctx.createRadialGradient(128, 128, 10, 128, 128, 120);
  grad.addColorStop(0, 'rgba(8, 10, 18, 0.55)');
  grad.addColorStop(0.55, 'rgba(8, 10, 18, 0.22)');
  grad.addColorStop(1, 'rgba(8, 10, 18, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 256, 256);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export function createParticleSpriteTexture(kind: 'heart' | 'note' | 'zzz'): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);

  if (kind === 'heart') {
    ctx.fillStyle = '#fb7185';
    ctx.beginPath();
    ctx.moveTo(64, 102);
    ctx.bezierCurveTo(20, 74, 16, 40, 38, 28);
    ctx.bezierCurveTo(52, 20, 64, 34, 64, 42);
    ctx.bezierCurveTo(64, 34, 76, 20, 90, 28);
    ctx.bezierCurveTo(112, 40, 108, 74, 64, 102);
    ctx.fill();
  } else if (kind === 'note') {
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.ellipse(46, 92, 16, 12, -0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillRect(57, 30, 8, 62);
    ctx.beginPath();
    ctx.moveTo(57, 30);
    ctx.quadraticCurveTo(96, 36, 92, 60);
    ctx.lineTo(84, 62);
    ctx.quadraticCurveTo(84, 46, 65, 42);
    ctx.fill();
  } else {
    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'bold 58px Outfit, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Zzz', 64, 64);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
