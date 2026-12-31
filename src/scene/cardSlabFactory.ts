import * as THREE from 'three';
import type { SortBinId, SportsCard } from '../types.ts';
import { SORT_BIN_META } from '../types.ts';

function roundedRectShape(w: number, h: number, r: number): THREE.Shape {
  const hw = w / 2;
  const hh = h / 2;
  const s = new THREE.Shape();
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + r);
  s.lineTo(hw, hh - r);
  s.quadraticCurveTo(hw, hh, hw - r, hh);
  s.lineTo(-hw + r, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - r);
  s.lineTo(-hw, -hh + r);
  s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return s;
}

export function createSlabLabelTexture(
  card: SportsCard | null,
  maxAnisotropy = 8,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  const accent = card ? SORT_BIN_META[card.sortBin]?.color || '#d4af37' : '#d4af37';
  const grad = ctx.createLinearGradient(0, 0, 512, 128);
  grad.addColorStop(0, '#0f131a');
  grad.addColorStop(1, '#1c2330');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 512, 128);

  // Accent bar
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, 512, 10);
  ctx.fillRect(0, 118, 512, 10);

  if (!card) {
    ctx.fillStyle = '#d4af37';
    ctx.font = 'bold 30px "Google Sans", Arial, sans-serif';
    ctx.fillText('CARDVAULT XR', 26, 56);
    ctx.fillStyle = '#94a3b8';
    ctx.font = '20px "Google Sans", Arial, sans-serif';
    ctx.fillText('SCAN OR PAIR PHONE TO LOAD SLAB', 26, 94);
  } else {
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 28px "Google Sans", Arial, sans-serif';
    const title = `${card.year} ${card.brand}`.trim().slice(0, 26);
    ctx.fillText(title || 'SPORTS CARD', 22, 46);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = '22px "Google Sans", Arial, sans-serif';
    ctx.fillText(
      `${card.playerName} ${card.cardNumber ? `#${card.cardNumber}` : ''}`.slice(0, 28),
      22,
      82,
    );

    // Grade pill right side
    ctx.fillStyle = accent;
    ctx.fillRect(360, 22, 130, 84);
    ctx.fillStyle = '#090b0f';
    ctx.font = 'bold 18px "Google Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(card.grader || 'EST.', 425, 52);
    ctx.font = 'bold 26px "Google Sans", Arial, sans-serif';
    ctx.fillText((card.gradeEstimate || 'NM 8').slice(0, 7), 425, 86);
    ctx.textAlign = 'left';
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

export function createCardFaceTexture(
  card: SportsCard | null,
  maxAnisotropy = 8,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 716;
  const ctx = canvas.getContext('2d')!;

  const accent = card ? SORT_BIN_META[card.sortBin]?.color || '#d4af37' : '#d4af37';

  // Background gradient
  const bg = ctx.createLinearGradient(0, 0, 512, 716);
  bg.addColorStop(0, '#101622');
  bg.addColorStop(0.5, '#1b2435');
  bg.addColorStop(1, '#090c12');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, 512, 716);

  // Subtle holographic diagonal sheen lines
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 3;
  for (let i = -716; i < 1200; i += 36) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + 400, 716);
    ctx.stroke();
  }

  // Outer refractor border
  ctx.strokeStyle = accent;
  ctx.lineWidth = 14;
  ctx.strokeRect(20, 20, 472, 676);

  ctx.strokeStyle = 'rgba(255,255,255,0.22)';
  ctx.lineWidth = 2;
  ctx.strokeRect(36, 36, 440, 644);

  if (!card) {
    // Vault standby emblem
    ctx.fillStyle = 'rgba(212,175,55,0.12)';
    ctx.beginPath();
    ctx.arc(256, 290, 118, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = '#d4af37';
    ctx.lineWidth = 4;
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 42px "Google Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('VAULT', 256, 286);
    ctx.fillStyle = '#d4af37';
    ctx.font = 'bold 28px "Google Sans", Arial, sans-serif';
    ctx.fillText('READY', 256, 324);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '22px "Google Sans", Arial, sans-serif';
    ctx.fillText('Scan a card via Camera', 256, 470);
    ctx.fillText('or Phone Companion Link', 256, 504);

    ctx.fillStyle = '#475569';
    ctx.font = '18px "Google Sans", Arial, sans-serif';
    ctx.fillText('LIVE PRICING  ·  AUTO-SORT  ·  EBAY DRAFT', 256, 616);
    ctx.textAlign = 'left';
  } else {
    // Draw live card info
    ctx.fillStyle = accent;
    ctx.fillRect(46, 48, 420, 56);
    ctx.fillStyle = '#090b0f';
    ctx.font = 'bold 24px "Google Sans", Arial, sans-serif';
    ctx.fillText(`${card.sport.toUpperCase()}  ·  ${card.year || 'CARD'}`, 64, 84);

    // Center portrait / placeholder silhouette panel
    const innerGrad = ctx.createLinearGradient(0, 120, 0, 480);
    innerGrad.addColorStop(0, '#1e293b');
    innerGrad.addColorStop(1, '#0b1120');
    ctx.fillStyle = innerGrad;
    ctx.fillRect(54, 122, 404, 344);
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.strokeRect(54, 122, 404, 344);

    // Center monogram
    const initials = card.playerName
      .split(/\s+/)
      .map((p) => p[0] || '')
      .join('')
      .slice(0, 2)
      .toUpperCase();
    ctx.fillStyle = 'rgba(212,175,55,0.22)';
    ctx.font = 'bold 124px "Google Sans", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(initials || 'SC', 256, 330);
    ctx.textAlign = 'left';

    // Badges
    let bx = 66;
    if (card.isRookie) {
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(bx, 138, 66, 34);
      ctx.fillStyle = '#090b0f';
      ctx.font = 'bold 20px "Google Sans", Arial, sans-serif';
      ctx.fillText('RC', bx + 18, 162);
      bx += 78;
    }
    if (card.isAutographed) {
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(bx, 138, 92, 34);
      ctx.fillStyle = '#090b0f';
      ctx.font = 'bold 18px "Google Sans", Arial, sans-serif';
      ctx.fillText('AUTO', bx + 20, 162);
    }

    // Nameplate — simple description: Player, Year · Set, Parallel
    const setLabel =
      card.setName && card.setName !== 'Base'
        ? `${card.brand} ${card.setName}`.trim()
        : card.brand || card.sport;
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px "Google Sans", Arial, sans-serif';
    ctx.fillText(card.playerName.slice(0, 20), 54, 514);

    ctx.fillStyle = '#cbd5e1';
    ctx.font = 'bold 22px "Google Sans", Arial, sans-serif';
    ctx.fillText(`${card.year || '----'}  ·  ${setLabel}`.slice(0, 28), 54, 550);

    ctx.fillStyle = accent;
    ctx.font = 'bold 21px "Google Sans", Arial, sans-serif';
    ctx.fillText(
      `PARALLEL: ${card.parallel || 'Base'}${card.serialNumber ? ` (${card.serialNumber})` : ''}`.slice(0, 30),
      54,
      586,
    );

    // Price footer bar
    ctx.fillStyle = 'rgba(255,255,255,0.06)';
    ctx.fillRect(46, 610, 420, 62);
    ctx.fillStyle = accent;
    ctx.font = 'bold 30px "Google Sans", Arial, sans-serif';
    ctx.fillText(`$${Number(card.estimatedPriceMid || 0).toFixed(2)}`, 64, 651);
    ctx.fillStyle = '#cbd5e1';
    ctx.font = '20px "Google Sans", Arial, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(SORT_BIN_META[card.sortBin]?.shortLabel.toUpperCase() || 'BIN', 448, 650);
    ctx.textAlign = 'left';
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;

  // If the card has a real scanned photo thumbnail, asynchronously composite it cleanly onto the card art
  if (card?.thumbnailDataUrl) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(54, 122, 404, 344);
      ctx.clip();
      const aspect = img.width / Math.max(1, img.height);
      const boxAspect = 404 / 344;
      let dw = 404;
      let dh = 344;
      let dx = 54;
      let dy = 122;
      if (aspect > boxAspect) {
        dh = 344;
        dw = dh * aspect;
        dx = 54 - (dw - 404) / 2;
      } else {
        dw = 404;
        dh = dw / aspect;
        dy = 122 - (dh - 344) / 2;
      }
      ctx.drawImage(img, dx, dy, dw, dh);
      ctx.restore();
      tex.needsUpdate = true;
    };
    img.src = card.thumbnailDataUrl;
  }

  return tex;
}

export function createBinLabelTexture(
  binId: SortBinId,
  count: number,
  totalUsd: number,
  maxAnisotropy = 8,
): THREE.CanvasTexture {
  const meta = SORT_BIN_META[binId];
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#0c1017';
  ctx.fillRect(0, 0, 512, 128);
  ctx.fillStyle = meta.color;
  ctx.fillRect(0, 0, 12, 128);

  ctx.fillStyle = '#f8fafc';
  ctx.font = 'bold 34px "Google Sans", Arial, sans-serif';
  ctx.fillText(meta.label.toUpperCase(), 32, 54);

  ctx.fillStyle = meta.color;
  ctx.font = 'bold 26px "Google Sans", Arial, sans-serif';
  ctx.fillText(`${count} CARDS  ·  $${totalUsd.toFixed(2)}`, 32, 98);

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

export interface GradedSlabHandle {
  group: THREE.Group;
  faceMat: THREE.MeshPhysicalMaterial;
  labelMat: THREE.MeshStandardMaterial;
  updateCard(card: SportsCard | null): void;
  dispose(): void;
}

export function buildGradedSlab(
  scale = 1,
  card: SportsCard | null = null,
  maxAnisotropy = 8,
): GradedSlabHandle {
  const group = new THREE.Group();
  const s = scale;

  // 1. Outer clear acrylic slab shell (beveled ExtrudeGeometry)
  const shellGeo = new THREE.ExtrudeGeometry(roundedRectShape(0.16 * s, 0.27 * s, 0.014 * s), {
    depth: 0.016 * s,
    bevelEnabled: true,
    bevelThickness: 0.002 * s,
    bevelSize: 0.002 * s,
    bevelSegments: 2,
  });
  shellGeo.center();
  const shellMat = new THREE.MeshPhysicalMaterial({
    color: 0xe6f0ff,
    roughness: 0.06,
    metalness: 0.05,
    clearcoat: 1.0,
    clearcoatRoughness: 0.05,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  const shellMesh = new THREE.Mesh(shellGeo, shellMat);
  shellMesh.renderOrder = 3;
  group.add(shellMesh);

  // 2. Inner anodized dark metallic frame trim
  const trimGeo = new THREE.BoxGeometry(0.146 * s, 0.256 * s, 0.008 * s);
  const trimMat = new THREE.MeshStandardMaterial({
    color: 0x161c26,
    roughness: 0.45,
    metalness: 0.85,
  });
  group.add(new THREE.Mesh(trimGeo, trimMat));

  // 3. Top grading label plate
  let labelTex = createSlabLabelTexture(card, maxAnisotropy);
  const labelGeo = new THREE.PlaneGeometry(0.132 * s, 0.036 * s);
  const labelMat = new THREE.MeshStandardMaterial({
    map: labelTex,
    roughness: 0.35,
    metalness: 0.15,
  });
  const labelMesh = new THREE.Mesh(labelGeo, labelMat);
  labelMesh.position.set(0, 0.102 * s, 0.0046 * s);
  group.add(labelMesh);

  // 4. Card face plane (front)
  let faceTex = createCardFaceTexture(card, maxAnisotropy);
  const faceGeo = new THREE.PlaneGeometry(0.132 * s, 0.184 * s);
  const faceMat = new THREE.MeshPhysicalMaterial({
    map: faceTex,
    roughness: 0.22,
    metalness: 0.32,
    clearcoat: 0.8,
    clearcoatRoughness: 0.12,
    emissive: 0x0a0d14,
    emissiveIntensity: 0.3,
  });
  const faceMesh = new THREE.Mesh(faceGeo, faceMat);
  faceMesh.position.set(0, -0.018 * s, 0.0046 * s);
  group.add(faceMesh);

  // 5. Metallic card back plate
  const backMat = new THREE.MeshStandardMaterial({
    color: 0x1e2532,
    roughness: 0.52,
    metalness: 0.72,
  });
  const backMesh = new THREE.Mesh(faceGeo, backMat);
  backMesh.position.set(0, -0.018 * s, -0.0046 * s);
  backMesh.rotation.y = Math.PI;
  group.add(backMesh);

  // 6. Accent edge band
  const accentColor = card ? SORT_BIN_META[card.sortBin]?.hex ?? 0xd4af37 : 0xd4af37;
  const bandGeo = new THREE.BoxGeometry(0.162 * s, 0.005 * s, 0.018 * s);
  const bandMat = new THREE.MeshStandardMaterial({
    color: accentColor,
    metalness: 0.9,
    roughness: 0.2,
    emissive: accentColor,
    emissiveIntensity: 0.35,
  });
  const topBand = new THREE.Mesh(bandGeo, bandMat);
  topBand.position.set(0, 0.135 * s, 0);
  group.add(topBand);

  return {
    group,
    faceMat,
    labelMat,
    updateCard(nextCard: SportsCard | null) {
      faceTex.dispose();
      labelTex.dispose();
      faceTex = createCardFaceTexture(nextCard, maxAnisotropy);
      labelTex = createSlabLabelTexture(nextCard, maxAnisotropy);
      faceMat.map = faceTex;
      labelMat.map = labelTex;
      faceMat.needsUpdate = true;
      labelMat.needsUpdate = true;
      const hex = nextCard ? SORT_BIN_META[nextCard.sortBin]?.hex ?? 0xd4af37 : 0xd4af37;
      bandMat.color.setHex(hex);
      bandMat.emissive.setHex(hex);
    },
    dispose() {
      shellGeo.dispose();
      shellMat.dispose();
      trimGeo.dispose();
      trimMat.dispose();
      labelGeo.dispose();
      labelMat.dispose();
      faceGeo.dispose();
      faceMat.dispose();
      backMat.dispose();
      bandGeo.dispose();
      bandMat.dispose();
      faceTex.dispose();
      labelTex.dispose();
    },
  };
}
