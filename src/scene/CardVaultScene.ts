import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import * as xb from 'xrblocks';
import type { SortBinId, SportsCard } from '../types.ts';
import { SORT_BIN_META } from '../types.ts';
import {
  buildGradedSlab,
  createBinLabelTexture,
  type GradedSlabHandle,
} from './cardSlabFactory.ts';

const BIN_ORDER: SortBinId[] = [
  'high_value_slab',
  'ebay_singles',
  'team_lot',
  'bulk_common',
];

interface BinVisual {
  id: SortBinId;
  group: THREE.Group;
  labelMat: THREE.MeshStandardMaterial;
  labelTex: THREE.CanvasTexture;
  stackGroup: THREE.Group;
}

const _targetVec = new THREE.Vector3();

export class CardVaultScene extends xb.Script {
  private heroSlab?: GradedSlabHandle;
  private heroBaseGroup?: THREE.Group;
  private heroSpinAngle = 0;
  private bins = new Map<SortBinId, BinVisual>();
  private summaryCard?: xb.UICard;
  private summaryCountText?: xb.UIText;
  private summaryValueText?: xb.UIText;
  private summaryStatusText?: xb.UIText;
  private cardSlabs = new Map<number, GradedSlabHandle>();
  private currentCards: SportsCard[] = [];
  private focusedCardId: number | null = null;
  private maxAniso = 8;
  private lastFrameMs = performance.now();
  private envRT?: THREE.WebGLRenderTarget;
  private ownedGeos: THREE.BufferGeometry[] = [];
  private ownedMats: THREE.Material[] = [];

  public onBinSelected?: (binId: SortBinId) => void;
  public onCardSelected?: (card: SportsCard) => void;

  init() {
    // 1. Studio environment reflections via RoomEnvironment (zero external assets)
    const renderer = xb.core.renderer;
    const scene = xb.core.scene;
    if (renderer instanceof THREE.WebGLRenderer) {
      this.maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy?.() || 4);
      try {
        const pmrem = new THREE.PMREMGenerator(renderer);
        this.envRT = pmrem.fromScene(new RoomEnvironment(), 0.04);
        scene.environment = this.envRT.texture;
        pmrem.dispose();
      } catch (err) {
        console.warn('RoomEnvironment skipped:', err);
      }
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.1;
    }

    // Subtle dark vault background & horizon fog
    scene.background = new THREE.Color(0x090c12);
    scene.fog = new THREE.FogExp2(0x090c12, 0.14);

    // 2. Warm/Cool 3-point lighting rig
    const hemi = new THREE.HemisphereLight(0xd8e8ff, 0x1a1e28, 1.35);
    this.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff1dc, 2.2);
    keyLight.position.set(1.8, 3.2, 2.2);
    this.add(keyLight);

    const rimLight = new THREE.PointLight(0x38bdf8, 2.4, 8);
    rimLight.position.set(-1.6, 1.9, -2.0);
    this.add(rimLight);

    const goldAccent = new THREE.PointLight(0xd4af37, 2.0, 6);
    goldAccent.position.set(1.4, 1.6, -1.0);
    this.add(goldAccent);

    const baseY = Math.max(0.85, xb.user.height - 0.62);
    const centerZ = -Math.max(1.15, xb.user.objectDistance * 0.95);

    // 3. Obsidian sorting workbench deck
    const deskGeo = new THREE.BoxGeometry(2.35, 0.05, 0.92);
    const deskMat = new THREE.MeshStandardMaterial({
      color: 0x12161e,
      roughness: 0.36,
      metalness: 0.65,
    });
    const desk = new THREE.Mesh(deskGeo, deskMat);
    desk.position.set(0, baseY - 0.03, centerZ);
    this.add(desk);
    this.ownedGeos.push(deskGeo);
    this.ownedMats.push(deskMat);

    // Brushed gold inlay trim rail along front edge of desk
    const railGeo = new THREE.BoxGeometry(2.36, 0.012, 0.012);
    const railMat = new THREE.MeshStandardMaterial({
      color: 0xd4af37,
      roughness: 0.24,
      metalness: 0.95,
    });
    const rail = new THREE.Mesh(railGeo, railMat);
    rail.position.set(0, baseY - 0.004, centerZ + 0.462);
    this.add(rail);
    this.ownedGeos.push(railGeo);
    this.ownedMats.push(railMat);

    // 4. Center Hero Graded Card Inspection Pedestal
    const pedGroup = new THREE.Group();
    pedGroup.position.set(0, baseY, centerZ - 0.06);
    this.add(pedGroup);
    this.heroBaseGroup = pedGroup;

    const pedCylGeo = new THREE.CylinderGeometry(0.16, 0.21, 0.07, 48);
    const pedCylMat = new THREE.MeshStandardMaterial({
      color: 0x1b2230,
      roughness: 0.32,
      metalness: 0.82,
    });
    const pedCyl = new THREE.Mesh(pedCylGeo, pedCylMat);
    pedCyl.position.y = 0.035;
    pedGroup.add(pedCyl);
    this.ownedGeos.push(pedCylGeo);
    this.ownedMats.push(pedCylMat);

    const ringGeo = new THREE.TorusGeometry(0.165, 0.005, 16, 64);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xd4af37,
      metalness: 0.9,
      roughness: 0.2,
      emissive: 0xd4af37,
      emissiveIntensity: 0.45,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.071;
    pedGroup.add(ring);
    this.ownedGeos.push(ringGeo);
    this.ownedMats.push(ringMat);

    this.heroSlab = buildGradedSlab(1.85, null, this.maxAniso);
    this.heroSlab.group.position.set(0, 0.35, 0);
    this.heroSlab.group.userData = { role: 'hero-slab' };
    pedGroup.add(this.heroSlab.group);

    // 5. Four Sorting Bins arrayed along the table
    const binOffsets = [-0.82, -0.38, 0.38, 0.82];
    const binZOffsets = [0.16, 0.2, 0.2, 0.16];
    BIN_ORDER.forEach((binId, idx) => {
      const meta = SORT_BIN_META[binId];
      const group = new THREE.Group();
      group.position.set(binOffsets[idx], baseY, centerZ + binZOffsets[idx]);
      group.userData = { binId };

      const trayGeo = new THREE.BoxGeometry(0.36, 0.035, 0.3);
      const trayMat = new THREE.MeshStandardMaterial({
        color: 0x161b24,
        roughness: 0.52,
        metalness: 0.45,
      });
      const tray = new THREE.Mesh(trayGeo, trayMat);
      tray.position.y = 0.018;
      group.add(tray);

      const trimGeo = new THREE.BoxGeometry(0.37, 0.012, 0.012);
      const trimMat = new THREE.MeshStandardMaterial({
        color: meta.hex,
        metalness: 0.88,
        roughness: 0.22,
        emissive: meta.hex,
        emissiveIntensity: 0.35,
      });
      const frontTrim = new THREE.Mesh(trimGeo, trimMat);
      frontTrim.position.set(0, 0.038, 0.15);
      group.add(frontTrim);

      const labelTex = createBinLabelTexture(binId, 0, 0, this.maxAniso);
      const labelGeo = new THREE.PlaneGeometry(0.34, 0.085);
      const labelMat = new THREE.MeshStandardMaterial({
        map: labelTex,
        roughness: 0.4,
        metalness: 0.15,
      });
      const labelMesh = new THREE.Mesh(labelGeo, labelMat);
      labelMesh.position.set(0, 0.034, 0.175);
      labelMesh.rotation.x = -0.58;
      group.add(labelMesh);

      const stackGroup = new THREE.Group();
      stackGroup.position.set(0, 0.04, -0.02);
      group.add(stackGroup);

      this.add(group);
      this.ownedGeos.push(trayGeo, trimGeo, labelGeo);
      this.ownedMats.push(trayMat, trimMat);
      this.bins.set(binId, { id: binId, group, labelMat, labelTex, stackGroup });
    });

    // 6. Spatial UICard Telemetry Plaque (for XR headset viewing)
    xb.ui.theme = 'highContrast';
    this.summaryCountText = new xb.UIText({
      text: '0 cards logged',
      style: { fontSize: 22, color: '#f8fafc' },
    });
    this.summaryValueText = new xb.UIText({
      text: '$0.00 est. total',
      style: { fontSize: 28, color: '#d4af37' },
    });
    this.summaryStatusText = new xb.UIText({
      text: 'Ready for Phone Link & Live Scan',
      style: { fontSize: 16, color: '#94a3b8' },
    });
    this.summaryCard = new xb.UICard({
      size: { width: 0.42, height: 'auto' },
      manipulation: true,
      style: {
        flexDirection: 'column',
        gap: 6,
        padding: 18,
        backgroundColor: 'rgba(13, 17, 25, 0.92)',
        borderRadius: 18,
      },
      children: [
        new xb.UIText({
          text: 'CARDVAULT XR',
          style: { fontSize: 14, color: '#38bdf8' },
        }),
        this.summaryValueText,
        this.summaryCountText,
        this.summaryStatusText,
      ],
    });
    this.summaryCard.position.set(0.56, baseY + 0.56, centerZ - 0.1);
    this.summaryCard.rotation.y = -0.32;
    this.add(this.summaryCard);
  }

  public syncCards(cards: SportsCard[], focusedId: number | null = null) {
    this.currentCards = cards;
    this.focusedCardId = focusedId;

    const totalUsd = cards.reduce((acc, c) => acc + (Number(c.estimatedPriceMid) || 0), 0);
    if (this.summaryCountText) {
      this.summaryCountText.text = `${cards.length} card${cards.length === 1 ? '' : 's'} logged`;
    }
    if (this.summaryValueText) {
      this.summaryValueText.text = `$${totalUsd.toFixed(2)} est. total`;
    }

    // Update hero slab
    const heroCard =
      (focusedId ? cards.find((c) => c.id === focusedId) : null) || cards[0] || null;
    this.heroSlab?.updateCard(heroCard);

    // Update bin counts and labels
    for (const binId of BIN_ORDER) {
      const visual = this.bins.get(binId);
      if (!visual) continue;
      const inBin = cards.filter((c) => c.sortBin === binId);
      const binValue = inBin.reduce((acc, c) => acc + (Number(c.estimatedPriceMid) || 0), 0);
      visual.labelTex.dispose();
      visual.labelTex = createBinLabelTexture(binId, inBin.length, binValue, this.maxAniso);
      visual.labelMat.map = visual.labelTex;
      visual.labelMat.needsUpdate = true;

      // Clear and display up to 5 stacked mini slabs per bin
      while (visual.stackGroup.children.length > 0) {
        visual.stackGroup.remove(visual.stackGroup.children[0]);
      }
      inBin.slice(0, 5).forEach((card, i) => {
        let slab = this.cardSlabs.get(card.id);
        if (!slab) {
          slab = buildGradedSlab(0.56, card, this.maxAniso);
          slab.group.userData = { cardId: card.id };
          this.cardSlabs.set(card.id, slab);
        } else {
          slab.updateCard(card);
        }
        slab.group.position.set((i - 2) * 0.012, 0.01 + i * 0.014, -i * 0.025);
        slab.group.rotation.set(-Math.PI / 2.25, 0, (i % 2 === 0 ? 1 : -1) * 0.04);
        visual.stackGroup.add(slab.group);
      });
    }
  }

  public setStatus(text: string) {
    if (this.summaryStatusText) {
      this.summaryStatusText.text = text;
    }
  }

  public focusCard(cardId: number) {
    this.syncCards(this.currentCards, cardId);
  }

  onSelectEnd(event: xb.SelectEvent) {
    const obj = (event as unknown as { intersection?: THREE.Intersection }).intersection?.object;
    if (!obj) return;
    let cur: THREE.Object3D | null = obj;
    while (cur) {
      if (cur.userData?.cardId) {
        const card = this.currentCards.find((c) => c.id === cur!.userData.cardId);
        if (card) {
          this.onCardSelected?.(card);
          return;
        }
      }
      if (cur.userData?.binId) {
        this.onBinSelected?.(cur.userData.binId as SortBinId);
        return;
      }
      cur = cur.parent;
    }
  }

  update() {
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameMs) / 1000));
    this.lastFrameMs = now;
    if (this.heroSlab) {
      this.heroSpinAngle += dt * 0.42;
      this.heroSlab.group.rotation.y = Math.sin(this.heroSpinAngle) * 0.36;
      const bob = Math.sin(this.heroSpinAngle * 1.9) * 0.012;
      _targetVec.set(0, 0.35 + bob, 0);
      this.heroSlab.group.position.lerp(_targetVec, 0.12);
    }
  }

  dispose() {
    this.heroSlab?.dispose();
    for (const slab of this.cardSlabs.values()) {
      slab.dispose();
    }
    this.cardSlabs.clear();
    for (const b of this.bins.values()) {
      b.labelTex.dispose();
      b.labelMat.dispose();
    }
    for (const g of this.ownedGeos) g.dispose();
    for (const m of this.ownedMats) m.dispose();
    this.envRT?.dispose();
  }
}
