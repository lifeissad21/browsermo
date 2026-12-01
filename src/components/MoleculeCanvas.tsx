import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { Bond, Molecule, NormalMode } from '../../shared/types';
import type { CubeStridePref, DipoleConvention, QualityPreset, ViewportBg } from '../services/settings';
import { getElement } from '../chemistry/elements';
import { idealBondLength, resolveBonds } from '../chemistry/builder';
import { measureAngle, measureDihedral, measureDistance } from '../chemistry/formats';
import type { VolumetricCube } from '../chemistry/cubeParser';
import { extractIsosurfaceMeshes } from '../chemistry/isosurfaceClient';

export type DisplayStyle = 'ball-stick' | 'stick' | 'spacefill';
export type ViewportTool = 'draw' | 'select' | 'erase';

interface MoleculeCanvasProps {
  molecule: Molecule;
  onChangeMolecule: (next: Molecule) => void;
  style: DisplayStyle;
  tool: ViewportTool;
  activeElement: string;
  activeBondOrder: 1 | 2 | 3;
  /** 'soft' is the light-theme viewport used when the setting is 'auto'. */
  viewportBg?: Exclude<ViewportBg, 'auto'> | 'soft';
  qualityPreset?: QualityPreset;
  cubeStride?: CubeStridePref;
  selectedIndices: number[];
  onToggleSelect: (atomIdx: number) => void;
  showChargeColors?: boolean;
  showAtomLabels?: boolean;
  showLayers?: boolean;
  neighborCells?: 1 | 2 | 3;
  dipoleDebye?: { x: number; y: number; z: number; total: number };
  dipoleConvention?: DipoleConvention;
  showDipole?: boolean;
  activeMode?: NormalMode | null;
  animateMode?: boolean;
  showModeVectors?: boolean;
  activeCube?: VolumetricCube | null;
  espCube?: VolumetricCube | null;
  cubeIsoValue?: number;
  resetSignal?: number;
  onRegisterCapture?: (fn: () => string | null) => void;
  onDropFile?: (file: File) => void;
}

interface RenderedBondRecord {
  a: number;
  b: number;
  order: 1 | 2 | 3;
  bondRad: number;
}

const TMP_COLOR = new THREE.Color();
const TMP_MAT = new THREE.Matrix4();
const TMP_POS = new THREE.Vector3();
const TMP_QUAT = new THREE.Quaternion();
const TMP_SCALE = new THREE.Vector3();
const TMP_P1 = new THREE.Vector3();
const TMP_P2 = new THREE.Vector3();
const TMP_DIR = new THREE.Vector3();
const TMP_MID = new THREE.Vector3();
const TMP_PERP = new THREE.Vector3();
const TMP_SHIFT = new THREE.Vector3();
const UP_VEC = new THREE.Vector3(0, 1, 0);
const ATOM_MERGE_DIST_ANGSTROM = 0.78;
const SCREEN_SNAP_PX = 26;
const CHEMICAL_ANGLES_DEG = [60, 90, 109.5, 120, 180, -120, -109.5, -90, -60];

function writeChargeColor(q: number, target: THREE.Color) {
  const t = Math.max(-1, Math.min(1, q / 0.8));
  if (t < 0) target.setRGB(1, 1 + t * 0.78, 1 + t * 0.78);
  else target.setRGB(1 - t * 0.78, 1 - t * 0.55, 1);
}

function positionCylinderBetween(mesh: THREE.Mesh, p1: THREE.Vector3, p2: THREE.Vector3, radius: number) {
  TMP_DIR.subVectors(p2, p1);
  const len = TMP_DIR.length();
  if (len < 1e-4) {
    mesh.visible = false;
    return;
  }
  mesh.visible = true;
  TMP_DIR.multiplyScalar(1 / len);
  mesh.position.addVectors(p1, p2).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(UP_VEC, TMP_DIR);
  mesh.scale.set(radius, len, radius);
}

// Spacing between the parallel cylinders of double/triple bonds (Å). Constants so the
// animation loop doesn't allocate per bond per frame.
const SINGLE_OFFSETS = [0];
const DOUBLE_OFFSETS = [-0.06, 0.06];
const TRIPLE_OFFSETS = [-0.085, 0, 0.085];

function updateBondInstances(
  bondInst: THREE.InstancedMesh,
  bonds: RenderedBondRecord[],
  positions: Float32Array,
  useDisplaced?: { displacements: [number, number, number][]; phase: number },
) {
  let instIdx = 0;

  for (let i = 0; i < bonds.length; i++) {
    const b = bonds[i];
    const ia = b.a;
    const ib = b.b;
    let x1 = positions[ia * 3];
    let y1 = positions[ia * 3 + 1];
    let z1 = positions[ia * 3 + 2];
    let x2 = positions[ib * 3];
    let y2 = positions[ib * 3 + 1];
    let z2 = positions[ib * 3 + 2];

    if (useDisplaced) {
      const da = useDisplaced.displacements[ia];
      const db = useDisplaced.displacements[ib];
      if (da) {
        x1 += da[0] * useDisplaced.phase;
        y1 += da[1] * useDisplaced.phase;
        z1 += da[2] * useDisplaced.phase;
      }
      if (db) {
        x2 += db[0] * useDisplaced.phase;
        y2 += db[1] * useDisplaced.phase;
        z2 += db[2] * useDisplaced.phase;
      }
    }

    TMP_P1.set(x1, y1, z1);
    TMP_P2.set(x2, y2, z2);
    TMP_DIR.subVectors(TMP_P2, TMP_P1);
    const len = TMP_DIR.length();
    if (len < 1e-4) continue;
    TMP_DIR.multiplyScalar(1 / len);
    TMP_MID.addVectors(TMP_P1, TMP_P2).multiplyScalar(0.5);
    TMP_QUAT.setFromUnitVectors(UP_VEC, TMP_DIR);

    TMP_PERP.set(0, 0, 1);
    if (Math.abs(TMP_DIR.dot(TMP_PERP)) > 0.9) TMP_PERP.set(1, 0, 0);
    TMP_PERP.cross(TMP_DIR).normalize();

    const offsets = b.order === 3 ? TRIPLE_OFFSETS : b.order === 2 ? DOUBLE_OFFSETS : SINGLE_OFFSETS;
    const halfLen = len * 0.5;
    TMP_SCALE.set(b.bondRad, halfLen, b.bondRad);

    for (let o = 0; o < offsets.length; o++) {
      TMP_SHIFT.copy(TMP_PERP).multiplyScalar(offsets[o]);

      TMP_POS.copy(TMP_P1).lerp(TMP_MID, 0.5).add(TMP_SHIFT);
      TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
      bondInst.setMatrixAt(instIdx++, TMP_MAT);

      TMP_POS.copy(TMP_MID).lerp(TMP_P2, 0.5).add(TMP_SHIFT);
      TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
      bondInst.setMatrixAt(instIdx++, TMP_MAT);
    }
  }
  bondInst.instanceMatrix.needsUpdate = true;
}

const MoleculeCanvasImpl: React.FC<MoleculeCanvasProps> = ({
  molecule,
  onChangeMolecule,
  style,
  tool,
  activeElement,
  activeBondOrder,
  viewportBg = 'charcoal',
  qualityPreset = 'balanced',
  cubeStride = 'auto',
  selectedIndices,
  onToggleSelect,
  showChargeColors = false,
  showAtomLabels = false,
  showLayers = false,
  neighborCells = 1,
  dipoleDebye,
  dipoleConvention = 'chemistry',
  showDipole = false,
  activeMode = null,
  animateMode = false,
  showModeVectors = true,
  activeCube = null,
  espCube = null,
  cubeIsoValue = 0.03,
  resetSignal = 0,
  onRegisterCapture,
  onDropFile,
}) => {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const labelElsRef = useRef<(HTMLSpanElement | null)[]>([]);
  const [espColorRange, setEspColorRange] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const moleculeGroupRef = useRef<THREE.Group | null>(null);
  const isoGroupRef = useRef<THREE.Group | null>(null);
  const haloGroupRef = useRef<THREE.Group | null>(null);
  const overlayGroupRef = useRef<THREE.Group | null>(null);
  const latticeGroupRef = useRef<THREE.Group | null>(null);
  const atomInstancedRef = useRef<THREE.InstancedMesh | null>(null);
  const bondInstancedRef = useRef<THREE.InstancedMesh | null>(null);
  const renderedBondsRef = useRef<RenderedBondRecord[]>([]);
  const basePositionsRef = useRef<Float32Array>(new Float32Array(0));
  const baseRadiiRef = useRef<Float32Array>(new Float32Array(0));
  const sceneTopologyRef = useRef<{
    n: number;
    style: DisplayStyle;
    qualityPreset: QualityPreset;
    elements: string[];
    bondsRef: Bond[] | undefined;
    showChargeColors: boolean;
    layerSig: string;
    bondCapacity: number;
  } | null>(null);
  const modePhaseRef = useRef(0);
  const requestRenderRef = useRef<() => void>(() => {});

  const molRef = useRef(molecule);
  const toolRef = useRef(tool);
  const elemRef = useRef(activeElement);
  const bondOrderRef = useRef(activeBondOrder);
  const onChangeRef = useRef(onChangeMolecule);
  const onSelectRef = useRef(onToggleSelect);
  const activeModeRef = useRef(activeMode);
  const animateModeRef = useRef(animateMode);
  const showAtomLabelsRef = useRef(showAtomLabels);

  molRef.current = molecule;
  toolRef.current = tool;
  elemRef.current = activeElement;
  bondOrderRef.current = activeBondOrder;
  onChangeRef.current = onChangeMolecule;
  onSelectRef.current = onToggleSelect;
  activeModeRef.current = activeMode;
  animateModeRef.current = animateMode;
  showAtomLabelsRef.current = showAtomLabels;

  const measurementLabel = useMemo(() => {
    if (tool !== 'select') return null;
    const valid = selectedIndices.filter((i) => i >= 0 && i < molecule.atoms.length);
    if (valid.length === 0) return null;
    if (valid.length === 1) {
      const a = molecule.atoms[valid[0]];
      return `Atom #${valid[0] + 1} (${a.element}): (${a.x.toFixed(4)}, ${a.y.toFixed(4)}, ${a.z.toFixed(4)}) Å${
        a.charge !== undefined ? `  q = ${a.charge >= 0 ? '+' : ''}${a.charge.toFixed(3)} e` : ''
      }`;
    }
    if (valid.length === 2) {
      return `Distance (${valid[0] + 1}–${valid[1] + 1}): ${measureDistance(molecule.atoms[valid[0]], molecule.atoms[valid[1]]).toFixed(4)} Å`;
    }
    if (valid.length === 3) {
      const ang = measureAngle(molecule.atoms[valid[0]], molecule.atoms[valid[1]], molecule.atoms[valid[2]]);
      return `Angle (${valid[0] + 1}–${valid[1] + 1}–${valid[2] + 1}): ${ang !== null ? ang.toFixed(2) : '—'}°`;
    }
    const dih = measureDihedral(
      molecule.atoms[valid[0]],
      molecule.atoms[valid[1]],
      molecule.atoms[valid[2]],
      molecule.atoms[valid[3]],
    );
    return `Dihedral (${valid[0] + 1}–${valid[1] + 1}–${valid[2] + 1}–${valid[3] + 1}): ${dih !== null ? dih.toFixed(2) : '—'}°`;
  }, [molecule, selectedIndices, tool]);

  // Initialize Three.js with ON-DEMAND rendering
  useEffect(() => {
    const container = mountRef.current;
    if (!container) return;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#161618');

    let viewportW = Math.max(1, container.clientWidth);
    let viewportH = Math.max(1, container.clientHeight);
    const camera = new THREE.PerspectiveCamera(42, viewportW / viewportH, 0.05, 500);
    camera.position.set(0, 0, 8);

    const renderer = new THREE.WebGLRenderer({
      antialias: qualityPreset !== 'low',
      powerPreference: qualityPreset === 'low' ? 'low-power' : 'default',
      preserveDrawingBuffer: false,
    });
    const initDpr = qualityPreset === 'low' ? 1.0 : qualityPreset === 'high' ? 2.5 : 1.5;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, initDpr));
    renderer.setSize(viewportW, viewportH);
    container.innerHTML = '';
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = false;
    controls.mouseButtons =
      toolRef.current === 'draw'
        ? { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }
        : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };

    scene.add(new THREE.AmbientLight(0xffffff, 0.72));
    const keyLight = new THREE.DirectionalLight(0xffffff, 1.0);
    keyLight.position.set(8, 12, 14);
    scene.add(keyLight);
    const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.42);
    fillLight.position.set(-10, -6, 8);
    scene.add(fillLight);

    const group = new THREE.Group();
    scene.add(group);

    // Isosurfaces live in their own group so molecule edits/selection don't recompute them
    const isoGroup = new THREE.Group();
    scene.add(isoGroup);
    isoGroupRef.current = isoGroup;

    // Selection halos are separate too, so selecting atoms doesn't rebuild the molecule meshes
    const haloGroup = new THREE.Group();
    scene.add(haloGroup);
    haloGroupRef.current = haloGroup;

    const overlayGroup = new THREE.Group();
    scene.add(overlayGroup);
    overlayGroupRef.current = overlayGroup;

    const latticeGroup = new THREE.Group();
    scene.add(latticeGroup);
    latticeGroupRef.current = latticeGroup;

    // Live interactive preview overlays (hover ring, snap ring, ghost bond & atoms)
    const previewGroup = new THREE.Group();
    scene.add(previewGroup);

    const ringGeo = new THREE.RingGeometry(0.46, 0.56, 28);
    const hoverRingMat = new THREE.MeshBasicMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.85,
      side: THREE.DoubleSide,
      depthTest: false,
    });
    const hoverRing = new THREE.Mesh(ringGeo, hoverRingMat);
    hoverRing.visible = false;
    hoverRing.renderOrder = 20;
    previewGroup.add(hoverRing);

    const snapRingMat = new THREE.MeshBasicMaterial({
      color: 0x10b981,
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      depthTest: false,
    });
    const snapRing = new THREE.Mesh(ringGeo, snapRingMat);
    snapRing.visible = false;
    snapRing.renderOrder = 21;
    previewGroup.add(snapRing);

    const previewCylGeo = new THREE.CylinderGeometry(1, 1, 1, 12);
    const previewBondMat = new THREE.MeshStandardMaterial({
      color: 0xf59e0b,
      transparent: true,
      opacity: 0.75,
      roughness: 0.35,
    });
    const previewBondMesh = new THREE.Mesh(previewCylGeo, previewBondMat);
    previewBondMesh.visible = false;
    previewGroup.add(previewBondMesh);

    const previewAtomGeo = new THREE.SphereGeometry(1, 16, 12);
    const previewAtomMat = new THREE.MeshStandardMaterial({
      color: 0x60a5fa,
      transparent: true,
      opacity: 0.65,
      roughness: 0.35,
    });
    const previewStartAtom = new THREE.Mesh(previewAtomGeo, previewAtomMat);
    previewStartAtom.visible = false;
    previewGroup.add(previewStartAtom);

    const previewEndAtom = new THREE.Mesh(previewAtomGeo, previewAtomMat);
    previewEndAtom.visible = false;
    previewGroup.add(previewEndAtom);

    // Corner XYZ orientation gizmo scene
    const gizmoScene = new THREE.Scene();
    const gizmoCamera = new THREE.PerspectiveCamera(45, 1, 0.1, 20);
    gizmoScene.add(new THREE.AmbientLight(0xffffff, 1.0));
    const gizmoAxes: Array<{ dir: THREE.Vector3; color: number; label: string }> = [
      { dir: new THREE.Vector3(1, 0, 0), color: 0xef4444, label: 'X' },
      { dir: new THREE.Vector3(0, 1, 0), color: 0x22c55e, label: 'Y' },
      { dir: new THREE.Vector3(0, 0, 1), color: 0x3b82f6, label: 'Z' },
    ];
    const gizmoDisposables: Array<{ dispose: () => void }> = [];
    const gizmoShaftGeo = new THREE.CylinderGeometry(0.04, 0.04, 0.85, 8);
    const gizmoConeGeo = new THREE.ConeGeometry(0.11, 0.25, 10);
    gizmoDisposables.push(gizmoShaftGeo, gizmoConeGeo);
    for (const ax of gizmoAxes) {
      const mat = new THREE.MeshBasicMaterial({ color: ax.color });
      gizmoDisposables.push(mat);
      const shaft = new THREE.Mesh(gizmoShaftGeo, mat);
      shaft.position.copy(ax.dir).multiplyScalar(0.425);
      shaft.quaternion.setFromUnitVectors(UP_VEC, ax.dir);
      gizmoScene.add(shaft);

      const cone = new THREE.Mesh(gizmoConeGeo, mat);
      cone.position.copy(ax.dir).multiplyScalar(0.95);
      cone.quaternion.setFromUnitVectors(UP_VEC, ax.dir);
      gizmoScene.add(cone);

      // Tiny letter sprite at axis tip
      const labelCanvas = document.createElement('canvas');
      labelCanvas.width = 48;
      labelCanvas.height = 48;
      const ctx = labelCanvas.getContext('2d');
      if (ctx) {
        ctx.font = 'bold 30px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = `#${ax.color.toString(16).padStart(6, '0')}`;
        ctx.fillText(ax.label, 24, 26);
      }
      const tex = new THREE.CanvasTexture(labelCanvas);
      const spriteMat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false });
      const sprite = new THREE.Sprite(spriteMat);
      sprite.position.copy(ax.dir).multiplyScalar(1.3);
      sprite.scale.set(0.46, 0.46, 1);
      gizmoScene.add(sprite);
      gizmoDisposables.push(tex, spriteMat);
    }

    const labelProjVec = new THREE.Vector3();
    renderer.autoClear = false;

    sceneRef.current = scene;
    cameraRef.current = camera;
    rendererRef.current = renderer;
    controlsRef.current = controls;
    moleculeGroupRef.current = group;

    let frameScheduled = false;
    const renderNow = () => {
      frameScheduled = false;
      if (hoverRing.visible) hoverRing.quaternion.copy(camera.quaternion);
      if (snapRing.visible) snapRing.quaternion.copy(camera.quaternion);

      // Cached viewport dimensions (updated by ResizeObserver) avoid forced layout reflow per frame
      const w = viewportW;
      const h = viewportH;
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w, h);
      renderer.clear();
      renderer.render(scene, camera);

      // Corner XYZ gizmo in bottom-left viewport
      const gizmoSize = 72;
      const margin = 8;
      if (w > gizmoSize + margin * 2 && h > gizmoSize + margin * 2) {
        gizmoCamera.position.set(0, 0, 3.6).applyQuaternion(camera.quaternion);
        gizmoCamera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
        gizmoCamera.lookAt(0, 0, 0);
        renderer.clearDepth();
        renderer.setScissorTest(true);
        renderer.setScissor(margin, margin, gizmoSize, gizmoSize);
        renderer.setViewport(margin, margin, gizmoSize, gizmoSize);
        renderer.render(gizmoScene, gizmoCamera);
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, w, h);
      }

      // Project atom labels into screen coordinates (including normal-mode displacement when animating)
      if (showAtomLabelsRef.current) {
        const atoms = molRef.current.atoms;
        const pos = basePositionsRef.current;
        const animating = animateModeRef.current && activeModeRef.current;
        const disp = animating ? activeModeRef.current!.displacements : null;
        const phase = animating ? modePhaseRef.current : 0;
        if (atoms.length <= 300 && pos.length >= atoms.length * 3) {
          for (let i = 0; i < atoms.length; i++) {
            const el = labelElsRef.current[i];
            if (!el) continue;
            const d = disp ? disp[i] : undefined;
            const px = d ? pos[i * 3] + d[0] * phase : pos[i * 3];
            const py = d ? pos[i * 3 + 1] + d[1] * phase : pos[i * 3 + 1];
            const pz = d ? pos[i * 3 + 2] + d[2] * phase : pos[i * 3 + 2];
            labelProjVec.set(px, py, pz).project(camera);
            if (labelProjVec.z > 1 || labelProjVec.z < -1) {
              if (el.style.display !== 'none') el.style.display = 'none';
            } else {
              const sx = (labelProjVec.x * 0.5 + 0.5) * w;
              const sy = (-labelProjVec.y * 0.5 + 0.5) * h;
              if (el.style.display !== '') el.style.display = '';
              el.style.transform = `translate(-50%, -140%) translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px)`;
            }
          }
        }
      }
    };
    const scheduleRender = () => {
      if (frameScheduled) return;
      frameScheduled = true;
      requestAnimationFrame(renderNow);
    };
    requestRenderRef.current = scheduleRender;

    if (onRegisterCapture) {
      onRegisterCapture(() => {
        const prevVis = previewGroup.visible;
        previewGroup.visible = false;
        renderer.setScissorTest(false);
        renderer.setViewport(0, 0, viewportW, viewportH);
        renderer.clear();
        renderer.render(scene, camera);
        previewGroup.visible = prevVis;
        return renderer.domElement.toDataURL('image/png');
      });
    }

    controls.addEventListener('change', scheduleRender);

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();

    const getCanvasLocal = (clientX: number, clientY: number) => {
      const rect = renderer.domElement.getBoundingClientRect();
      return {
        lx: clientX - rect.left,
        ly: clientY - rect.top,
        w: Math.max(1, rect.width),
        h: Math.max(1, rect.height),
      };
    };

    const setRayFromClient = (clientX: number, clientY: number) => {
      const { lx, ly, w, h } = getCanvasLocal(clientX, clientY);
      pointer.x = (lx / w) * 2 - 1;
      pointer.y = -(ly / h) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
    };

    const projVec = new THREE.Vector3();
    const projectWorldToScreen = (wx: number, wy: number, wz: number, w: number, h: number) => {
      const v = projVec.set(wx, wy, wz).project(camera);
      return {
        sx: (v.x * 0.5 + 0.5) * w,
        sy: (-v.y * 0.5 + 0.5) * h,
        ndcZ: v.z,
      };
    };

    // Hybrid 3D raycast + generous screen-space atom picker (works reliably on H atoms and Stick mode)
    const pickAtom = (clientX: number, clientY: number, maxPx = 22, excludeIdx?: number | null): number | null => {
      setRayFromClient(clientX, clientY);
      // Analytic ray–sphere test against atom centres/radii: O(N) with no triangle work,
      // versus InstancedMesh.raycast which tests every triangle of every sphere.
      const pos = basePositionsRef.current;
      const rad = baseRadiiRef.current;
      if (atomInstancedRef.current && rad.length > 0) {
        const o = raycaster.ray.origin;
        const d = raycaster.ray.direction;
        let hitIdx = -1;
        let hitT = Infinity;
        for (let i = 0; i < rad.length; i++) {
          if (i === excludeIdx) continue;
          const cx = pos[i * 3] - o.x;
          const cy = pos[i * 3 + 1] - o.y;
          const cz = pos[i * 3 + 2] - o.z;
          const t = cx * d.x + cy * d.y + cz * d.z;
          if (t <= 0) continue;
          const dist2 = cx * cx + cy * cy + cz * cz - t * t;
          const r2 = rad[i] * rad[i];
          if (dist2 > r2) continue;
          const tHit = t - Math.sqrt(r2 - dist2);
          if (tHit < hitT) {
            hitT = tHit;
            hitIdx = i;
          }
        }
        if (hitIdx !== -1) return hitIdx;
      }

      const atoms = molRef.current.atoms;
      if (atoms.length === 0) return null;
      const { lx, ly, w, h } = getCanvasLocal(clientX, clientY);
      let bestIdx: number | null = null;
      let bestScore = Infinity;
      for (let i = 0; i < atoms.length; i++) {
        if (i === excludeIdx) continue;
        const a = atoms[i];
        const scr = projectWorldToScreen(a.x, a.y, a.z, w, h);
        if (scr.ndcZ < -1 || scr.ndcZ > 1) continue;
        const distPx = Math.hypot(scr.sx - lx, scr.sy - ly);
        if (distPx <= maxPx) {
          const score = distPx + scr.ndcZ * 4;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = i;
          }
        }
      }
      return bestIdx;
    };

    // Screen-space bond segment picker
    const pickBond = (clientX: number, clientY: number, maxPx = 10): number | null => {
      const curMol = molRef.current;
      const bonds = resolveBonds(curMol);
      if (bonds.length === 0) return null;
      const { lx, ly, w, h } = getCanvasLocal(clientX, clientY);

      let bestBondIdx: number | null = null;
      let bestDist = maxPx;
      for (let i = 0; i < bonds.length; i++) {
        const b = bonds[i];
        const a1 = curMol.atoms[b.a];
        const a2 = curMol.atoms[b.b];
        if (!a1 || !a2) continue;
        const s1 = projectWorldToScreen(a1.x, a1.y, a1.z, w, h);
        const s2 = projectWorldToScreen(a2.x, a2.y, a2.z, w, h);
        if ((s1.ndcZ < -1 || s1.ndcZ > 1) && (s2.ndcZ < -1 || s2.ndcZ > 1)) continue;
        const dx = s2.sx - s1.sx;
        const dy = s2.sy - s1.sy;
        const l2 = dx * dx + dy * dy;
        if (l2 < 16) continue;
        const t = Math.max(0.18, Math.min(0.82, ((lx - s1.sx) * dx + (ly - s1.sy) * dy) / l2));
        const px = s1.sx + t * dx;
        const py = s1.sy + t * dy;
        const d = Math.hypot(lx - px, ly - py);
        if (d < bestDist) {
          bestDist = d;
          bestBondIdx = i;
        }
      }
      return bestBondIdx;
    };

    const projectOntoCameraPlane = (clientX: number, clientY: number, anchor: THREE.Vector3): THREE.Vector3 => {
      setRayFromClient(clientX, clientY);
      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir.negate(), anchor);
      const hit = new THREE.Vector3();
      const ok = raycaster.ray.intersectPlane(plane, hit);
      return ok ? hit : anchor.clone();
    };

    const findNearestAtom3D = (pos: THREE.Vector3, maxDist: number, excludeIdx?: number | null): number | null => {
      const atoms = molRef.current.atoms;
      let bestIdx: number | null = null;
      let bestD = maxDist;
      for (let i = 0; i < atoms.length; i++) {
        if (i === excludeIdx) continue;
        const a = atoms[i];
        const d = Math.hypot(a.x - pos.x, a.y - pos.y, a.z - pos.z);
        if (d < bestD) {
          bestD = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    };

    const computeDrawTarget = (
      srcPos: THREE.Vector3,
      srcIdx: number | null,
      srcElem: string,
      clientX: number,
      clientY: number,
      freeAngle: boolean,
    ): { pos: THREE.Vector3; snapAtomIdx: number | null } | null => {
      // 1. Direct screen-space snap to an existing atom
      const screenSnap = pickAtom(clientX, clientY, SCREEN_SNAP_PX, srcIdx);
      if (screenSnap !== null) {
        const target = molRef.current.atoms[screenSnap];
        if (target) {
          return { pos: new THREE.Vector3(target.x, target.y, target.z), snapAtomIdx: screenSnap };
        }
      }

      // 2. Project onto camera plane through source atom
      const rawPt = projectOntoCameraPlane(clientX, clientY, srcPos);
      const rawDir = new THREE.Vector3().subVectors(rawPt, srcPos);
      if (rawDir.length() < 0.05) return null;

      // Build camera-plane orthonormal axes (right, up)
      const camRight = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).normalize();
      const camUp = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).normalize();
      const projX = rawDir.dot(camRight);
      const projY = rawDir.dot(camUp);
      let angle = Math.atan2(projY, projX);

      if (!freeAngle) {
        let snappedToChem = false;
        // Prefer chemical bond angles relative to existing bonds on srcIdx
        if (srcIdx !== null) {
          const curMol = molRef.current;
          const curBonds = resolveBonds(curMol);
          let bestDiff = (14 * Math.PI) / 180;
          let bestAngle = angle;

          for (const b of curBonds) {
            if (b.a !== srcIdx && b.b !== srcIdx) continue;
            const nb = curMol.atoms[b.a === srcIdx ? b.b : b.a];
            if (!nb) continue;
            const nv = new THREE.Vector3(nb.x - srcPos.x, nb.y - srcPos.y, nb.z - srcPos.z);
            const nx = nv.dot(camRight);
            const ny = nv.dot(camUp);
            if (Math.hypot(nx, ny) < 0.15) continue;
            const nbAngle = Math.atan2(ny, nx);

            for (const deg of CHEMICAL_ANGLES_DEG) {
              const cand = nbAngle + (deg * Math.PI) / 180;
              let diff = Math.abs(Math.atan2(Math.sin(angle - cand), Math.cos(angle - cand)));
              if (diff < bestDiff) {
                bestDiff = diff;
                bestAngle = cand;
                snappedToChem = true;
              }
            }
          }
          if (snappedToChem) angle = bestAngle;
        }
        // Fallback: clean 15-degree grid snapping in camera plane
        if (!snappedToChem) {
          const step = Math.PI / 12;
          angle = Math.round(angle / step) * step;
        }
      }

      const snappedDir = new THREE.Vector3()
        .addScaledVector(camRight, Math.cos(angle))
        .addScaledVector(camUp, Math.sin(angle))
        .normalize();
      const len = idealBondLength(srcElem, elemRef.current, bondOrderRef.current);
      const candidatePos = srcPos.clone().addScaledVector(snappedDir, len);

      // 3. 3D proximity merge snap (automatically closes rings & connects adjacent atoms!)
      const mergeIdx = findNearestAtom3D(candidatePos, ATOM_MERGE_DIST_ANGSTROM, srcIdx);
      if (mergeIdx !== null) {
        const target = molRef.current.atoms[mergeIdx];
        if (target) {
          return { pos: new THREE.Vector3(target.x, target.y, target.z), snapAtomIdx: mergeIdx };
        }
      }

      return { pos: candidatePos, snapAtomIdx: null };
    };

    const clearDrawPreview = () => {
      previewBondMesh.visible = false;
      previewStartAtom.visible = false;
      previewEndAtom.visible = false;
      snapRing.visible = false;
    };

    let downPos = { x: 0, y: 0 };
    let draggingDraw = false;
    let drawSourceIdx: number | null = null;
    const drawAnchor = new THREE.Vector3();

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      downPos = { x: e.clientX, y: e.clientY };

      if (toolRef.current === 'draw') {
        draggingDraw = true;
        try {
          renderer.domElement.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        const hitIdx = pickAtom(e.clientX, e.clientY, 22);
        if (hitIdx !== null) {
          const a = molRef.current.atoms[hitIdx];
          if (a) {
            drawSourceIdx = hitIdx;
            drawAnchor.set(a.x, a.y, a.z);
          }
        } else {
          drawSourceIdx = null;
          // Project onto plane passing through molecule centroid (or controls.target if empty)
          const atoms = molRef.current.atoms;
          const planeAnchor = controls.target.clone();
          if (atoms.length > 0) {
            planeAnchor.set(0, 0, 0);
            for (const a of atoms) planeAnchor.add(new THREE.Vector3(a.x, a.y, a.z));
            planeAnchor.divideScalar(atoms.length);
          }
          drawAnchor.copy(projectOntoCameraPlane(e.clientX, e.clientY, planeAnchor));
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (draggingDraw && toolRef.current === 'draw') {
        hoverRing.visible = false;
        const dragDist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);
        if (dragDist < 8) {
          clearDrawPreview();
          scheduleRender();
          return;
        }

        const srcElem = drawSourceIdx !== null ? (molRef.current.atoms[drawSourceIdx]?.element ?? elemRef.current) : elemRef.current;
        const target = computeDrawTarget(drawAnchor, drawSourceIdx, srcElem, e.clientX, e.clientY, e.shiftKey);
        if (!target) {
          clearDrawPreview();
          scheduleRender();
          return;
        }

        const elInfo = getElement(elemRef.current);
        const ghostRad = Math.max(0.22, elInfo.radius * 0.48);
        previewAtomMat.color.set(elInfo.color);

        if (drawSourceIdx === null) {
          previewStartAtom.position.copy(drawAnchor);
          previewStartAtom.scale.setScalar(ghostRad);
          previewStartAtom.visible = true;
        } else {
          previewStartAtom.visible = false;
        }

        previewBondMat.color.setHex(target.snapAtomIdx !== null ? 0x10b981 : 0xf59e0b);
        positionCylinderBetween(previewBondMesh, drawAnchor, target.pos, 0.085);

        if (target.snapAtomIdx !== null) {
          previewEndAtom.visible = false;
          const targetRad = baseRadiiRef.current[target.snapAtomIdx] ?? 0.36;
          snapRing.position.copy(target.pos);
          snapRing.scale.setScalar(Math.max(0.75, targetRad * 2.2));
          snapRing.visible = true;
        } else {
          snapRing.visible = false;
          previewEndAtom.position.copy(target.pos);
          previewEndAtom.scale.setScalar(ghostRad);
          previewEndAtom.visible = true;
        }
        scheduleRender();
        return;
      }

      // Passive hover highlight for atoms (coalesced to at most one pick per frame)
      if (e.buttons === 0) {
        hoverPending = { x: e.clientX, y: e.clientY };
        if (!hoverRaf) hoverRaf = requestAnimationFrame(processHover);
      }
    };

    let hoverPending: { x: number; y: number } | null = null;
    let hoverRaf = 0;
    const processHover = () => {
      hoverRaf = 0;
      const pending = hoverPending;
      hoverPending = null;
      if (!pending || draggingDraw) return;
      {
        const hitIdx = pickAtom(pending.x, pending.y, 20);
        if (hitIdx !== null) {
          const a = molRef.current.atoms[hitIdx];
          if (a) {
            const rad = baseRadiiRef.current[hitIdx] ?? 0.36;
            hoverRingMat.color.setHex(toolRef.current === 'erase' ? 0xf87171 : 0xf59e0b);
            hoverRing.position.set(a.x, a.y, a.z);
            hoverRing.scale.setScalar(Math.max(0.72, rad * 2.05));
            hoverRing.visible = true;
            scheduleRender();
            return;
          }
        }
        if (hoverRing.visible) {
          hoverRing.visible = false;
          scheduleRender();
        }
      }
    };

    const cancelDraw = () => {
      hoverPending = null;
      draggingDraw = false;
      drawSourceIdx = null;
      clearDrawPreview();
      hoverRing.visible = false;
      scheduleRender();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const dragDist = Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y);

      if (draggingDraw) {
        try {
          if (renderer.domElement.hasPointerCapture(e.pointerId)) {
            renderer.domElement.releasePointerCapture(e.pointerId);
          }
        } catch {
          // ignore
        }
        draggingDraw = false;
        clearDrawPreview();
        scheduleRender();
      }

      const curMol = molRef.current;
      const curBonds: Bond[] = resolveBonds(curMol).map((b) => ({ ...b }));

      if (toolRef.current === 'draw') {
        if (drawSourceIdx !== null) {
          const srcIdx = drawSourceIdx;
          drawSourceIdx = null;
          const srcAtom = curMol.atoms[srcIdx];
          if (!srcAtom) return;

          if (dragDist < 8) {
            // Single click on existing atom -> mutate element if different
            if (srcAtom.element !== elemRef.current) {
              const nextAtoms = curMol.atoms.map((a, i) => (i === srcIdx ? { ...a, element: elemRef.current } : a));
              onChangeRef.current({ ...curMol, atoms: nextAtoms, bonds: curBonds });
            }
            return;
          }

          const target = computeDrawTarget(drawAnchor, srcIdx, srcAtom.element, e.clientX, e.clientY, e.shiftKey);
          if (!target) return;

          if (target.snapAtomIdx !== null && target.snapAtomIdx !== srcIdx) {
            const dstIdx = target.snapAtomIdx;
            const existingIdx = curBonds.findIndex(
              (b) => (b.a === srcIdx && b.b === dstIdx) || (b.a === dstIdx && b.b === srcIdx),
            );
            if (existingIdx !== -1) {
              curBonds[existingIdx] = {
                ...curBonds[existingIdx],
                order: ((curBonds[existingIdx].order % 3) + 1) as 1 | 2 | 3,
              };
            } else {
              curBonds.push({ a: srcIdx, b: dstIdx, order: bondOrderRef.current });
            }
            onChangeRef.current({ ...curMol, bonds: curBonds });
            return;
          }

          const newIdx = curMol.atoms.length;
          const nextAtoms = [...curMol.atoms, { element: elemRef.current, x: target.pos.x, y: target.pos.y, z: target.pos.z }];
          curBonds.push({ a: srcIdx, b: newIdx, order: bondOrderRef.current });
          onChangeRef.current({
            ...curMol,
            title: curMol.title || 'Drawn Molecule',
            atoms: nextAtoms,
            bonds: curBonds,
          });
          return;
        }

        // Started in empty space
        if (dragDist < 8) {
          // Check if user clicked on an existing bond -> change / cycle bond order
          const hitBondIdx = pickBond(e.clientX, e.clientY, 10);
          if (hitBondIdx !== null && curBonds[hitBondIdx]) {
            const existingOrder = curBonds[hitBondIdx].order;
            const nextOrder: 1 | 2 | 3 =
              existingOrder !== bondOrderRef.current
                ? bondOrderRef.current
                : (((existingOrder % 3) + 1) as 1 | 2 | 3);
            curBonds[hitBondIdx] = { ...curBonds[hitBondIdx], order: nextOrder };
            onChangeRef.current({ ...curMol, bonds: curBonds });
            return;
          }

          // Check 3D proximity merge before placing standalone atom
          const mergeIdx = findNearestAtom3D(drawAnchor, ATOM_MERGE_DIST_ANGSTROM);
          if (mergeIdx !== null) {
            if (curMol.atoms[mergeIdx].element !== elemRef.current) {
              const nextAtoms = curMol.atoms.map((a, i) => (i === mergeIdx ? { ...a, element: elemRef.current } : a));
              onChangeRef.current({ ...curMol, atoms: nextAtoms, bonds: curBonds });
            }
            return;
          }

          const nextAtoms = [...curMol.atoms, { element: elemRef.current, x: drawAnchor.x, y: drawAnchor.y, z: drawAnchor.z }];
          onChangeRef.current({
            ...curMol,
            title: curMol.title || 'Drawn Molecule',
            atoms: nextAtoms,
            bonds: curBonds,
          });
          return;
        }

        // Dragged from empty space -> create atom A + bond to snapped atom B (or existing atom!)
        const target = computeDrawTarget(drawAnchor, null, elemRef.current, e.clientX, e.clientY, e.shiftKey);
        if (!target) return;
        const startIdx = curMol.atoms.length;
        const nextAtoms = [...curMol.atoms, { element: elemRef.current, x: drawAnchor.x, y: drawAnchor.y, z: drawAnchor.z }];
        if (target.snapAtomIdx !== null) {
          curBonds.push({ a: startIdx, b: target.snapAtomIdx, order: bondOrderRef.current });
        } else {
          const endIdx = nextAtoms.length;
          nextAtoms.push({ element: elemRef.current, x: target.pos.x, y: target.pos.y, z: target.pos.z });
          curBonds.push({ a: startIdx, b: endIdx, order: bondOrderRef.current });
        }
        onChangeRef.current({
          ...curMol,
          title: curMol.title || 'Drawn Molecule',
          atoms: nextAtoms,
          bonds: curBonds,
        });
        return;
      }

      if (dragDist > 6) return;

      const idx = pickAtom(e.clientX, e.clientY, 22);
      if (toolRef.current === 'erase') {
        if (idx !== null) {
          const nextAtoms = curMol.atoms.filter((_, i) => i !== idx);
          const nextBonds = curBonds
            .filter((b) => b.a !== idx && b.b !== idx)
            .map((b) => ({
              ...b,
              a: b.a > idx ? b.a - 1 : b.a,
              b: b.b > idx ? b.b - 1 : b.b,
            }));
          onChangeRef.current({ ...curMol, atoms: nextAtoms, bonds: nextBonds });
          return;
        }
        const hitBondIdx = pickBond(e.clientX, e.clientY, 10);
        if (hitBondIdx !== null) {
          const nextBonds = curBonds.filter((_, i) => i !== hitBondIdx);
          onChangeRef.current({ ...curMol, bonds: nextBonds });
        }
        return;
      }

      if (idx !== null) {
        onSelectRef.current(idx);
      }
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    // Trackpad gestures. Browsers deliver two-finger scrolling as wheel events, which
    // OrbitControls would treat as zoom. Instead: two-finger move orbits, Shift + two-finger
    // move pans, pinch zooms (Chrome/Firefox send pinch as ctrl+wheel, Safari sends
    // GestureEvents), and a real mouse wheel still zooms.
    const gSpherical = new THREE.Spherical();
    const gOffset = new THREE.Vector3();
    const gPanX = new THREE.Vector3();
    const gPanY = new THREE.Vector3();
    const afterCameraMove = () => {
      camera.lookAt(controls.target);
      controls.update();
      scheduleRender();
    };
    const orbitBy = (dTheta: number, dPhi: number) => {
      gOffset.copy(camera.position).sub(controls.target);
      gSpherical.setFromVector3(gOffset);
      gSpherical.theta -= dTheta;
      gSpherical.phi -= dPhi;
      gSpherical.makeSafe();
      gOffset.setFromSpherical(gSpherical);
      camera.position.copy(controls.target).add(gOffset);
      afterCameraMove();
    };
    const zoomBy = (factor: number) => {
      gOffset.copy(camera.position).sub(controls.target);
      const dist = Math.min(controls.maxDistance, Math.max(Math.max(controls.minDistance, 0.2), gOffset.length() * factor));
      gOffset.setLength(dist);
      camera.position.copy(controls.target).add(gOffset);
      afterCameraMove();
    };
    const panBy = (dxPx: number, dyPx: number) => {
      const dist = camera.position.distanceTo(controls.target);
      const unitsPerPx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / Math.max(1, renderer.domElement.clientHeight);
      gPanX.setFromMatrixColumn(camera.matrix, 0).multiplyScalar(-dxPx * unitsPerPx);
      gPanY.setFromMatrixColumn(camera.matrix, 1).multiplyScalar(dyPx * unitsPerPx);
      gPanX.add(gPanY);
      camera.position.add(gPanX);
      controls.target.add(gPanX);
      afterCameraMove();
    };

    let lastTrackpadWheel = 0;
    const looksLikeMouseWheel = (e: WheelEvent) => {
      if (e.deltaMode !== 0) return true; // line/page units only come from wheel mice
      if (e.deltaX !== 0) return false; // horizontal component => trackpad
      if (performance.now() - lastTrackpadWheel < 200) return false; // mid trackpad gesture
      const legacy = (e as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
      return legacy !== undefined && legacy !== 0 && Math.abs(legacy) % 120 === 0;
    };
    const onWheel = (e: WheelEvent) => {
      if (!controls.enabled) return;
      e.preventDefault();
      e.stopImmediatePropagation(); // keep OrbitControls' wheel-zoom from also firing
      if (e.ctrlKey) {
        // Pinch (or ctrl + wheel)
        zoomBy(Math.exp(Math.max(-50, Math.min(50, e.deltaY)) * 0.01));
        return;
      }
      if (looksLikeMouseWheel(e)) {
        const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
        zoomBy(Math.exp(Math.max(-200, Math.min(200, dy)) * 0.0015));
        return;
      }
      lastTrackpadWheel = performance.now();
      if (e.shiftKey) {
        panBy(-e.deltaX, -e.deltaY);
        return;
      }
      const h = Math.max(1, renderer.domElement.clientHeight);
      orbitBy((-2 * Math.PI * e.deltaX) / h, (-2 * Math.PI * e.deltaY) / h);
    };

    // Safari trackpad pinch
    let gestureScale = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureScale = 1;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const scale = (e as Event & { scale?: number }).scale ?? 1;
      if (scale > 0) zoomBy(gestureScale / scale);
      gestureScale = scale;
    };

    renderer.domElement.addEventListener('pointerdown', onPointerDown);
    renderer.domElement.addEventListener('pointermove', onPointerMove);
    renderer.domElement.addEventListener('pointerup', onPointerUp);
    renderer.domElement.addEventListener('pointercancel', cancelDraw);
    renderer.domElement.addEventListener('pointerleave', () => {
      if (!draggingDraw && hoverRing.visible) {
        hoverRing.visible = false;
        scheduleRender();
      }
    });
    renderer.domElement.addEventListener('contextmenu', onContextMenu);
    // Capture phase so this runs before OrbitControls' own wheel listener on the same element
    renderer.domElement.addEventListener('wheel', onWheel, { passive: false, capture: true });
    renderer.domElement.addEventListener('gesturestart', onGestureStart);
    renderer.domElement.addEventListener('gesturechange', onGestureChange);

    const resizeObserver = new ResizeObserver(() => {
      if (!container) return;
      viewportW = Math.max(1, container.clientWidth);
      viewportH = Math.max(1, container.clientHeight);
      camera.aspect = viewportW / viewportH;
      camera.updateProjectionMatrix();
      renderer.setSize(viewportW, viewportH);
      scheduleRender();
    });
    resizeObserver.observe(container);

    scheduleRender();

    return () => {
      resizeObserver.disconnect();
      if (hoverRaf) cancelAnimationFrame(hoverRaf);
      controls.removeEventListener('change', scheduleRender);
      renderer.domElement.removeEventListener('pointerdown', onPointerDown);
      renderer.domElement.removeEventListener('pointermove', onPointerMove);
      renderer.domElement.removeEventListener('pointerup', onPointerUp);
      renderer.domElement.removeEventListener('pointercancel', cancelDraw);
      renderer.domElement.removeEventListener('contextmenu', onContextMenu);
      renderer.domElement.removeEventListener('wheel', onWheel, { capture: true });
      renderer.domElement.removeEventListener('gesturestart', onGestureStart);
      renderer.domElement.removeEventListener('gesturechange', onGestureChange);
      ringGeo.dispose();
      hoverRingMat.dispose();
      snapRingMat.dispose();
      previewCylGeo.dispose();
      previewBondMat.dispose();
      previewAtomGeo.dispose();
      previewAtomMat.dispose();
      for (const d of gizmoDisposables) d.dispose();
      controls.dispose();
      renderer.dispose();
    };
  }, []);

  useEffect(() => {
    requestRenderRef.current();
  }, [showAtomLabels, molecule.atoms.length]);

  // Vibrational normal-mode animation loop: moves BOTH atoms AND bonds smoothly!
  useEffect(() => {
    if (!activeMode || !animateMode) {
      modePhaseRef.current = 0;
      const inst = atomInstancedRef.current;
      const pos = basePositionsRef.current;
      const rad = baseRadiiRef.current;
      if (inst && rad.length > 0) {
        TMP_QUAT.identity();
        for (let i = 0; i < rad.length; i++) {
          TMP_POS.set(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
          TMP_SCALE.setScalar(rad[i]);
          TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
          inst.setMatrixAt(i, TMP_MAT);
        }
        inst.instanceMatrix.needsUpdate = true;
        if (bondInstancedRef.current && renderedBondsRef.current.length > 0) {
          updateBondInstances(bondInstancedRef.current, renderedBondsRef.current, pos);
        }
        requestRenderRef.current();
      }
      return;
    }

    let rafId = 0;
    const tStart = performance.now();
    const tick = () => {
      rafId = requestAnimationFrame(tick);
      const inst = atomInstancedRef.current;
      const pos = basePositionsRef.current;
      const rad = baseRadiiRef.current;
      const mode = activeModeRef.current;
      if (!inst || !mode || rad.length === 0) return;

      const phase = Math.sin(((performance.now() - tStart) / 1000) * 5.2) * 0.45;
      modePhaseRef.current = phase;
      TMP_QUAT.identity();
      for (let i = 0; i < rad.length; i++) {
        const d = mode.displacements[i];
        const dx = d ? d[0] * phase : 0;
        const dy = d ? d[1] * phase : 0;
        const dz = d ? d[2] * phase : 0;
        TMP_POS.set(pos[i * 3] + dx, pos[i * 3 + 1] + dy, pos[i * 3 + 2] + dz);
        TMP_SCALE.setScalar(rad[i]);
        TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
        inst.setMatrixAt(i, TMP_MAT);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (bondInstancedRef.current && renderedBondsRef.current.length > 0) {
        updateBondInstances(bondInstancedRef.current, renderedBondsRef.current, pos, {
          displacements: mode.displacements,
          phase,
        });
      }
      // Go through the shared scheduler so orbiting during animation doesn't render twice per frame
      requestRenderRef.current();
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [activeMode, animateMode]);

  useEffect(() => {
    if (sceneRef.current) {
      const hex =
        viewportBg === 'white'
          ? '#ffffff'
          : viewportBg === 'soft'
            ? '#e8eaed'
            : viewportBg === 'black'
              ? '#0c0c0d'
              : '#161618';
      sceneRef.current.background = new THREE.Color(hex);
      requestRenderRef.current();
    }
  }, [viewportBg]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    const maxDpr = qualityPreset === 'low' ? 1.0 : qualityPreset === 'high' ? 2.5 : 1.5;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    requestRenderRef.current();
  }, [qualityPreset]);

  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls) return;
    controls.mouseButtons =
      tool === 'draw'
        ? { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE }
        : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
  }, [tool]);

  // GPU-Instanced Molecule Scene Builder (with zero-allocation in-place fast path for trajectory/slider updates)
  useEffect(() => {
    const group = moleculeGroupRef.current;
    if (!group) return;

    const n = molecule.atoms.length;
    if (n === 0) {
      while (group.children.length > 0) {
        const obj = group.children.pop()!;
        obj.traverse((child) => {
          if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
          const mat = (child as THREE.Mesh).material;
          if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
          else if (mat) mat.dispose();
        });
      }
      atomInstancedRef.current = null;
      bondInstancedRef.current = null;
      renderedBondsRef.current = [];
      sceneTopologyRef.current = null;
      basePositionsRef.current = new Float32Array(0);
      baseRadiiRef.current = new Float32Array(0);
      requestRenderRef.current();
      return;
    }

    const prevTopo = sceneTopologyRef.current;
    const sameBasic =
      prevTopo !== null &&
      atomInstancedRef.current !== null &&
      prevTopo.n === n &&
      prevTopo.style === style &&
      prevTopo.qualityPreset === qualityPreset;

    let sameElements = sameBasic;
    if (sameElements && prevTopo) {
      const prevEl = prevTopo.elements;
      for (let i = 0; i < n; i++) {
        if (prevEl[i] !== molecule.atoms[i].element) {
          sameElements = false;
          break;
        }
      }
    }

    const resolvedBonds = style !== 'spacefill' ? resolveBonds(molecule) : undefined;

    const hasAnyLayer = showLayers && molecule.atoms.some((a) => a.layer !== undefined);
    const layerSig = hasAnyLayer ? molecule.atoms.map((a) => a.layer ?? 'L').join('') : '';

    // Ultra-fast coordinate-only path (trajectory / IRC / scan / MD playback & slider drags):
    // when elements and bonds array reference are unchanged, rewrite only instance matrices.
    if (
      sameElements &&
      prevTopo &&
      prevTopo.bondsRef === resolvedBonds &&
      prevTopo.showChargeColors === showChargeColors &&
      prevTopo.layerSig === layerSig &&
      !hasAnyLayer &&
      !showChargeColors
    ) {
      const atomInst = atomInstancedRef.current!;
      const basePos = basePositionsRef.current;
      const baseRad = baseRadiiRef.current;
      TMP_QUAT.identity();
      for (let i = 0; i < n; i++) {
        const a = molecule.atoms[i];
        basePos[i * 3] = a.x;
        basePos[i * 3 + 1] = a.y;
        basePos[i * 3 + 2] = a.z;
        TMP_POS.set(a.x, a.y, a.z);
        TMP_SCALE.setScalar(baseRad[i]);
        TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
        atomInst.setMatrixAt(i, TMP_MAT);
      }
      atomInst.instanceMatrix.needsUpdate = true;
      const bondInst = bondInstancedRef.current;
      if (bondInst && renderedBondsRef.current.length > 0) {
        updateBondInstances(bondInst, renderedBondsRef.current, basePos);
      }
      requestRenderRef.current();
      return;
    }

    // Collect valid bonds up-front so we can check if existing GPU InstancedMeshes can be reused in-place
    const validBonds: RenderedBondRecord[] = [];
    let totalHalfCyls = 0;
    if (resolvedBonds) {
      for (let i = 0; i < resolvedBonds.length; i++) {
        const b = resolvedBonds[i];
        const a1 = molecule.atoms[b.a];
        const a2 = molecule.atoms[b.b];
        if (!a1 || !a2) continue;
        const dx = a2.x - a1.x;
        const dy = a2.y - a1.y;
        const dz = a2.z - a1.z;
        if (dx * dx + dy * dy + dz * dz < 1e-8) continue;
        const isLowBond = hasAnyLayer && (a1.layer !== 'H' || a2.layer !== 'H');
        const bondRad = isLowBond ? 0.032 : style === 'stick' ? 0.085 : b.order > 1 ? 0.038 : 0.055;
        validBonds.push({ a: b.a, b: b.b, order: b.order, bondRad });
        totalHalfCyls += b.order * 2;
      }
    }

    const canReuseMeshes =
      sameElements &&
      prevTopo !== null &&
      prevTopo.layerSig === layerSig &&
      !hasAnyLayer &&
      (totalHalfCyls === 0
        ? bondInstancedRef.current === null
        : bondInstancedRef.current !== null && totalHalfCyls <= prevTopo.bondCapacity);

    if (canReuseMeshes) {
      const atomInst = atomInstancedRef.current!;
      const basePos = basePositionsRef.current;
      const baseRad = baseRadiiRef.current;
      TMP_QUAT.identity();
      for (let i = 0; i < n; i++) {
        const a = molecule.atoms[i];
        basePos[i * 3] = a.x;
        basePos[i * 3 + 1] = a.y;
        basePos[i * 3 + 2] = a.z;
        TMP_POS.set(a.x, a.y, a.z);
        TMP_SCALE.setScalar(baseRad[i]);
        TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
        atomInst.setMatrixAt(i, TMP_MAT);

        if (showChargeColors && a.charge !== undefined) writeChargeColor(a.charge, TMP_COLOR);
        else TMP_COLOR.set(getElement(a.element).color);
        atomInst.setColorAt(i, TMP_COLOR);
      }
      atomInst.instanceMatrix.needsUpdate = true;
      if (atomInst.instanceColor) atomInst.instanceColor.needsUpdate = true;

      const bondInst = bondInstancedRef.current;
      if (bondInst && totalHalfCyls > 0) {
        updateBondInstances(bondInst, validBonds, basePos);
        let instIdx = 0;
        for (let i = 0; i < validBonds.length; i++) {
          const b = validBonds[i];
          const c1 = getElement(molecule.atoms[b.a].element).color;
          const c2 = getElement(molecule.atoms[b.b].element).color;
          for (let o = 0; o < b.order; o++) {
            bondInst.setColorAt(instIdx++, TMP_COLOR.set(c1));
            bondInst.setColorAt(instIdx++, TMP_COLOR.set(c2));
          }
        }
        bondInst.count = instIdx;
        if (bondInst.instanceColor) bondInst.instanceColor.needsUpdate = true;
        renderedBondsRef.current = validBonds;
      }
      sceneTopologyRef.current = {
        ...prevTopo,
        bondsRef: resolvedBonds,
        showChargeColors,
      };
      requestRenderRef.current();
      return;
    }

    // Full rebuild when atom count, element identity, style, quality, or bond buffer capacity changes
    while (group.children.length > 0) {
      const obj = group.children.pop()!;
      obj.traverse((child) => {
        if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
        const mat = (child as THREE.Mesh).material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      });
    }
    atomInstancedRef.current = null;
    bondInstancedRef.current = null;
    renderedBondsRef.current = [];

    const lowMode = qualityPreset === 'low';
    const highMode = qualityPreset === 'high';
    const sphereSegs = lowMode ? 10 : n > 1000 ? 8 : n > 200 ? 14 : highMode ? 28 : 22;
    const sphereRings = lowMode ? 7 : n > 1000 ? 6 : n > 200 ? 10 : highMode ? 20 : 16;
    const cylSegs = lowMode ? 6 : n > 1000 ? 6 : n > 200 ? 10 : highMode ? 18 : 14;

    const sphereGeo = new THREE.SphereGeometry(1, sphereSegs, sphereRings);
    const sharedMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.35, metalness: 0.06 });

    const atomInst = new THREE.InstancedMesh(sphereGeo, sharedMat, n);
    const lowLayerIndices: number[] = [];
    const basePos = new Float32Array(n * 3);
    const baseRad = new Float32Array(n);
    TMP_QUAT.identity();
    for (let i = 0; i < n; i++) {
      const a = molecule.atoms[i];
      const el = getElement(a.element);
      const isLow = hasAnyLayer && a.layer !== 'H';
      const radius = isLow
        ? a.layer === 'M'
          ? 0.14
          : 0.085
        : style === 'spacefill'
          ? el.vdwRadius * 0.88
          : style === 'stick'
            ? 0.09
            : Math.max(0.22, el.radius * 0.48);

      basePos[i * 3] = a.x;
      basePos[i * 3 + 1] = a.y;
      basePos[i * 3 + 2] = a.z;
      baseRad[i] = radius;

      TMP_POS.set(a.x, a.y, a.z);
      // Low/medium atoms are drawn in a dedicated translucent InstancedMesh when layer display is active
      TMP_SCALE.setScalar(isLow ? 0 : radius);
      TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
      atomInst.setMatrixAt(i, TMP_MAT);
      if (isLow) lowLayerIndices.push(i);

      if (showChargeColors && a.charge !== undefined) writeChargeColor(a.charge, TMP_COLOR);
      else TMP_COLOR.set(el.color);
      atomInst.setColorAt(i, TMP_COLOR);
    }
    atomInst.instanceMatrix.needsUpdate = true;
    if (atomInst.instanceColor) atomInst.instanceColor.needsUpdate = true;
    atomInst.computeBoundingSphere();
    group.add(atomInst);
    atomInstancedRef.current = atomInst;
    basePositionsRef.current = basePos;
    baseRadiiRef.current = baseRad;

    if (lowLayerIndices.length > 0) {
      const lowMat = new THREE.MeshStandardMaterial({
        color: 0xffffff,
        roughness: 0.45,
        transparent: true,
        opacity: 0.42,
      });
      const lowInst = new THREE.InstancedMesh(sphereGeo.clone(), lowMat, lowLayerIndices.length);
      lowLayerIndices.forEach((atomIdx, k) => {
        const a = molecule.atoms[atomIdx];
        const el = getElement(a.element);
        TMP_POS.set(a.x, a.y, a.z);
        TMP_SCALE.setScalar(baseRad[atomIdx]);
        TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
        lowInst.setMatrixAt(k, TMP_MAT);
        lowInst.setColorAt(k, TMP_COLOR.set(el.color));
      });
      lowInst.instanceMatrix.needsUpdate = true;
      if (lowInst.instanceColor) lowInst.instanceColor.needsUpdate = true;
      group.add(lowInst);
    }

    // Bonds (1 single GPU InstancedMesh for ALL bond half-cylinders)
    let bondCapacity = 0;
    if (totalHalfCyls > 0) {
      bondCapacity = totalHalfCyls;
      const cylGeo = new THREE.CylinderGeometry(1, 1, 1, cylSegs);
      const bondMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42 });
      const bondInst = new THREE.InstancedMesh(cylGeo, bondMat, bondCapacity);

      updateBondInstances(bondInst, validBonds, basePos);

      let instIdx = 0;
      for (let i = 0; i < validBonds.length; i++) {
        const b = validBonds[i];
        const c1 = getElement(molecule.atoms[b.a].element).color;
        const c2 = getElement(molecule.atoms[b.b].element).color;
        for (let o = 0; o < b.order; o++) {
          bondInst.setColorAt(instIdx++, TMP_COLOR.set(c1));
          bondInst.setColorAt(instIdx++, TMP_COLOR.set(c2));
        }
      }
      bondInst.count = instIdx;
      if (bondInst.instanceColor) bondInst.instanceColor.needsUpdate = true;
      group.add(bondInst);
      bondInstancedRef.current = bondInst;
      renderedBondsRef.current = validBonds;
    }

    const elements = new Array<string>(n);
    for (let i = 0; i < n; i++) elements[i] = molecule.atoms[i].element;
    sceneTopologyRef.current = {
      n,
      style,
      qualityPreset,
      elements,
      bondsRef: resolvedBonds,
      showChargeColors,
      layerSig,
      bondCapacity,
    };
    requestRenderRef.current();
  }, [molecule, style, showChargeColors, showLayers, qualityPreset]);

  // Unit cell wireframe and display-only periodic neighbor cell copies live in latticeGroupRef
  useEffect(() => {
    const latGroup = latticeGroupRef.current;
    if (!latGroup) return;
    while (latGroup.children.length > 0) {
      const obj = latGroup.children.pop() as THREE.Object3D;
      const geo = (obj as THREE.Mesh).geometry;
      const mat = (obj as THREE.Mesh).material;
      if (geo) geo.dispose();
      if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
      else if (mat) mat.dispose();
    }
    const lat = molecule.lattice;
    if (!lat) {
      requestRenderRef.current();
      return;
    }

    // 12 edges of the unit cell parallelepiped
    const o = [0, 0, 0] as const;
    const a = lat.a;
    const b = lat.b;
    const c = lat.c;
    const addV = (u: readonly [number, number, number], v: readonly [number, number, number]): [number, number, number] => [
      u[0] + v[0],
      u[1] + v[1],
      u[2] + v[2],
    ];
    const p000 = o;
    const p100 = a;
    const p010 = b;
    const p001 = c;
    const p110 = addV(a, b);
    const p101 = addV(a, c);
    const p011 = addV(b, c);
    const p111 = addV(p110, c);
    const edgeVerts = new Float32Array([
      ...p000, ...p100, ...p000, ...p010, ...p000, ...p001,
      ...p100, ...p110, ...p100, ...p101,
      ...p010, ...p110, ...p010, ...p011,
      ...p001, ...p101, ...p001, ...p011,
      ...p110, ...p111, ...p101, ...p111, ...p011, ...p111,
    ]);
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.BufferAttribute(edgeVerts, 3));
    const edgeMat = new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.7 });
    latGroup.add(new THREE.LineSegments(edgeGeo, edgeMat));

    // Translated display-only copies of atoms for 2x2x2 or 3x3x3 supercell previews
    const copies = neighborCells;
    if (copies > 1 && molecule.atoms.length > 0) {
      const range = copies === 2 ? [0, 1] : [-1, 0, 1];
      const shifts: [number, number, number][] = [];
      for (const ix of range) {
        if (ix !== 0 && !lat.pbc[0]) continue;
        for (const iy of range) {
          if (iy !== 0 && !lat.pbc[1]) continue;
          for (const iz of range) {
            if (iz !== 0 && !lat.pbc[2]) continue;
            if (ix === 0 && iy === 0 && iz === 0) continue;
            shifts.push([
              ix * a[0] + iy * b[0] + iz * c[0],
              ix * a[1] + iy * b[1] + iz * c[1],
              ix * a[2] + iy * b[2] + iz * c[2],
            ]);
          }
        }
      }
      const total = shifts.length * molecule.atoms.length;
      if (total > 0) {
        const sphereGeo = new THREE.SphereGeometry(1, 14, 12);
        const ghostMat = new THREE.MeshStandardMaterial({
          roughness: 0.4,
          metalness: 0.05,
          transparent: true,
          opacity: 0.55,
        });
        const inst = new THREE.InstancedMesh(sphereGeo, ghostMat, total);
        let idx = 0;
        for (const [sx, sy, sz] of shifts) {
          for (const at of molecule.atoms) {
            const info = getElement(at.element);
            const r =
              style === 'spacefill'
                ? info.vdwRadius * 0.72
                : style === 'stick'
                  ? 0.14
                  : Math.max(0.22, info.radius * 0.42);
            TMP_POS.set(at.x + sx, at.y + sy, at.z + sz);
            TMP_SCALE.set(r, r, r);
            TMP_MAT.compose(TMP_POS, TMP_QUAT.identity(), TMP_SCALE);
            inst.setMatrixAt(idx, TMP_MAT);
            inst.setColorAt(idx, TMP_COLOR.set(info.color));
            idx++;
          }
        }
        inst.instanceMatrix.needsUpdate = true;
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
        latGroup.add(inst);
      }
    }

    requestRenderRef.current();
  }, [molecule, style, neighborCells]);

  // Dipole arrow and normal-mode displacement vectors live in their own group, so
  // picking a vibrational mode or toggling the dipole doesn't rebuild atoms and bonds.
  useEffect(() => {
    const overlay = overlayGroupRef.current;
    if (!overlay) return;
    while (overlay.children.length > 0) {
      const mesh = overlay.children.pop() as THREE.Mesh;
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    const n = molecule.atoms.length;
    if (n === 0) {
      requestRenderRef.current();
      return;
    }

    if (showDipole && dipoleDebye && dipoleDebye.total > 1e-3) {
      // Anchor at mass-weighted center of mass
      const center = new THREE.Vector3();
      let totalMass = 0;
      for (const a of molecule.atoms) {
        const m = getElement(a.element).mass || 1;
        totalMass += m;
        center.x += a.x * m;
        center.y += a.y * m;
        center.z += a.z * m;
      }
      if (totalMass > 0) center.divideScalar(totalMass);

      // Engines report physics convention (- -> +); chemistry convention points + -> -
      const sign = dipoleConvention === 'chemistry' ? -1 : 1;
      const vec = new THREE.Vector3(dipoleDebye.x * sign, dipoleDebye.y * sign, dipoleDebye.z * sign).normalize();
      const length = Math.min(3.8, Math.max(1.2, dipoleDebye.total * 0.9));
      const tail = center.clone().addScaledVector(vec, -length * 0.5);
      const tip = center.clone().addScaledVector(vec, length * 0.5);

      const dipoleMat = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.3 });
      const shaftLen = length - 0.36;
      const shaft = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 12), dipoleMat);
      shaft.scale.set(0.055, shaftLen, 0.055);
      shaft.position.copy(tail).addScaledVector(vec, shaftLen * 0.5);
      shaft.quaternion.setFromUnitVectors(UP_VEC, vec);
      overlay.add(shaft);

      const cone = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.38, 14), dipoleMat.clone());
      cone.position.copy(tip).addScaledVector(vec, -0.19);
      cone.quaternion.setFromUnitVectors(UP_VEC, vec);
      overlay.add(cone);

      // "+" cross-bar sits at the positive end (tail in chemistry, near tip in physics)
      const perp = new THREE.Vector3(0, 0, 1);
      if (Math.abs(vec.dot(perp)) > 0.9) perp.set(1, 0, 0);
      perp.cross(vec).normalize();
      const bar = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 12), dipoleMat.clone());
      bar.scale.set(0.045, 0.42, 0.045);
      if (dipoleConvention === 'chemistry') {
        bar.position.copy(tail).addScaledVector(vec, 0.28);
      } else {
        bar.position.copy(tip).addScaledVector(vec, -0.48);
      }
      bar.quaternion.setFromUnitVectors(UP_VEC, perp);
      overlay.add(bar);
    }

    // Normal-mode arrows: one instanced shaft mesh + one instanced head mesh (2 draw calls total)
    if (activeMode && showModeVectors) {
      const HEAD_LEN = 0.22;
      const HEAD_RAD = 0.07;
      const SHAFT_RAD = 0.022;
      const arrows: Array<{ x: number; y: number; z: number; dx: number; dy: number; dz: number; len: number }> = [];
      for (let i = 0; i < n; i++) {
        const d = activeMode.displacements[i];
        if (!d) continue;
        const mag = Math.hypot(d[0], d[1], d[2]);
        if (mag < 0.02) continue;
        const a = molecule.atoms[i];
        arrows.push({ x: a.x, y: a.y, z: a.z, dx: d[0] / mag, dy: d[1] / mag, dz: d[2] / mag, len: mag * 1.4 });
      }
      if (arrows.length > 0) {
        const shaftInst = new THREE.InstancedMesh(
          new THREE.CylinderGeometry(1, 1, 1, 6),
          new THREE.MeshBasicMaterial({ color: 0x2563eb }),
          arrows.length,
        );
        const headInst = new THREE.InstancedMesh(
          new THREE.ConeGeometry(1, 1, 10),
          new THREE.MeshBasicMaterial({ color: 0x2563eb }),
          arrows.length,
        );
        const dir = new THREE.Vector3();
        for (let k = 0; k < arrows.length; k++) {
          const ar = arrows[k];
          dir.set(ar.dx, ar.dy, ar.dz);
          TMP_QUAT.setFromUnitVectors(UP_VEC, dir);
          const headLen = Math.min(HEAD_LEN, ar.len * 0.6);
          const shaftLen = Math.max(1e-3, ar.len - headLen);
          TMP_POS.set(ar.x, ar.y, ar.z).addScaledVector(dir, shaftLen * 0.5);
          TMP_SCALE.set(SHAFT_RAD, shaftLen, SHAFT_RAD);
          TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
          shaftInst.setMatrixAt(k, TMP_MAT);
          TMP_POS.set(ar.x, ar.y, ar.z).addScaledVector(dir, shaftLen + headLen * 0.5);
          TMP_SCALE.set(HEAD_RAD, headLen, HEAD_RAD);
          TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
          headInst.setMatrixAt(k, TMP_MAT);
        }
        TMP_QUAT.identity();
        shaftInst.instanceMatrix.needsUpdate = true;
        headInst.instanceMatrix.needsUpdate = true;
        shaftInst.computeBoundingSphere();
        headInst.computeBoundingSphere();
        overlay.add(shaftInst, headInst);
      }
    }
    requestRenderRef.current();
  }, [molecule, showDipole, dipoleDebye, dipoleConvention, activeMode, showModeVectors]);

  // Selection halos (runs after the scene builder above, which fills basePositions/baseRadii)
  useEffect(() => {
    const haloGroup = haloGroupRef.current;
    if (!haloGroup) return;
    while (haloGroup.children.length > 0) {
      const mesh = haloGroup.children.pop() as THREE.InstancedMesh;
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    const pos = basePositionsRef.current;
    const rad = baseRadiiRef.current;
    const validSel = selectedIndices.filter((i) => i >= 0 && i < rad.length);
    if (validSel.length > 0) {
      const haloGeo = new THREE.SphereGeometry(1, 16, 12);
      const haloMat = new THREE.MeshBasicMaterial({ color: 0xd97706, transparent: true, opacity: 0.35 });
      const haloInst = new THREE.InstancedMesh(haloGeo, haloMat, validSel.length);
      TMP_QUAT.identity();
      for (let k = 0; k < validSel.length; k++) {
        const idx = validSel[k];
        TMP_POS.set(pos[idx * 3], pos[idx * 3 + 1], pos[idx * 3 + 2]);
        TMP_SCALE.setScalar(rad[idx] * 1.38);
        TMP_MAT.compose(TMP_POS, TMP_QUAT, TMP_SCALE);
        haloInst.setMatrixAt(k, TMP_MAT);
      }
      haloInst.instanceMatrix.needsUpdate = true;
      haloGroup.add(haloInst);
    }
    requestRenderRef.current();
  }, [selectedIndices, molecule, style, qualityPreset]);

  // Volumetric cube isosurfaces (computed in a Web Worker, only when the cube or iso settings change)
  useEffect(() => {
    const isoGroup = isoGroupRef.current;
    if (!isoGroup) return;

    const clear = () => {
      while (isoGroup.children.length > 0) {
        const mesh = isoGroup.children.pop() as THREE.Mesh;
        mesh.geometry.dispose();
        (mesh.material as THREE.Material).dispose();
      }
    };

    if (!activeCube) {
      clear();
      setEspColorRange(null);
      requestRenderRef.current();
      return;
    }

    let cancelled = false;
    const maxDim = Math.max(activeCube.dims[0], activeCube.dims[1], activeCube.dims[2]);
    const stride = cubeStride === 'auto' ? (maxDim > 110 || qualityPreset === 'low' ? 2 : 1) : cubeStride;
    const iso = Math.max(0.002, Math.abs(cubeIsoValue));
    const lobes: Array<{ iso: number; color: number }> = [{ iso, color: 0x2563eb }];
    if (!espCube && activeCube.minVal < -iso) lobes.push({ iso: -iso, color: 0xdc2626 });

    extractIsosurfaceMeshes(
      activeCube,
      lobes.map((l) => l.iso),
      stride,
      espCube,
    ).then((meshes) => {
      if (cancelled) return;
      clear();
      let range: number | null = null;
      meshes.forEach((mesh, i) => {
        if (mesh.positions.length === 0) return;
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
        geo.setAttribute('normal', new THREE.BufferAttribute(mesh.normals, 3));
        if (mesh.indices && mesh.indices.length > 0) {
          geo.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
        }
        const hasColors = Boolean(espCube && mesh.colors && mesh.colors.length === mesh.positions.length);
        if (hasColors && mesh.colors) {
          geo.setAttribute('color', new THREE.BufferAttribute(mesh.colors, 3));
          if (mesh.colorRange !== undefined) range = mesh.colorRange;
        }
        const mat = new THREE.MeshLambertMaterial({
          color: hasColors ? 0xffffff : lobes[i].color,
          vertexColors: hasColors,
          transparent: true,
          opacity: hasColors ? 0.78 : 0.62,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        isoGroup.add(new THREE.Mesh(geo, mat));
      });
      setEspColorRange(espCube ? range : null);
      requestRenderRef.current();
    });

    return () => {
      cancelled = true;
    };
  }, [activeCube, espCube, cubeIsoValue, cubeStride, qualityPreset]);

  // Reframe on explicit reset
  useEffect(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const atoms = molRef.current.atoms;
    if (atoms.length === 0) {
      controls.target.set(0, 0, 0);
      camera.position.set(0, 0, 8);
      controls.update();
      requestRenderRef.current();
      return;
    }
    const center = new THREE.Vector3();
    for (const a of atoms) {
      center.x += a.x;
      center.y += a.y;
      center.z += a.z;
    }
    center.divideScalar(atoms.length);
    let maxR = 1.8;
    for (const a of atoms) {
      maxR = Math.max(maxR, Math.hypot(a.x - center.x, a.y - center.y, a.z - center.z));
    }
    controls.target.copy(center);
    camera.position.set(center.x + maxR * 1.2, center.y + maxR * 0.8, center.z + maxR * 2.8);
    controls.update();
    requestRenderRef.current();
  }, [resetSignal]);

  const renderLabels = showAtomLabels && molecule.atoms.length > 0 && molecule.atoms.length <= 300;

  return (
    <div
      className={`canvas-wrapper ${dragOver ? 'canvas-drag-over' : ''}`}
      onDragOver={(e) => {
        if (!onDropFile) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        setDragOver(false);
        if (!onDropFile) return;
        e.preventDefault();
        const file = e.dataTransfer.files?.[0];
        if (file) onDropFile(file);
      }}
    >
      <div ref={mountRef} className={`canvas-mount tool-${tool}`} />
      {renderLabels && (
        <div className="atom-labels-overlay" aria-hidden="true">
          {molecule.atoms.map((a, i) => (
            <span
              key={i}
              ref={(el) => {
                labelElsRef.current[i] = el;
              }}
              className="atom-label-tag"
            >
              {a.element}
              {i + 1}
            </span>
          ))}
        </div>
      )}
      {showDipole && dipoleDebye && (
        <div className="canvas-dipole-badge">
          Dipole μ = <strong>{dipoleDebye.total.toFixed(3)} D</strong> ({dipoleDebye.x.toFixed(2)},{' '}
          {dipoleDebye.y.toFixed(2)}, {dipoleDebye.z.toFixed(2)})
        </div>
      )}
      {espCube && espColorRange !== null && (
        <div className="esp-legend-hud" title="Electrostatic potential mapped on electron density (a.u.)">
          <span className="mono">-{espColorRange.toFixed(3)}</span>
          <span className="esp-legend-bar" />
          <span className="mono">+{espColorRange.toFixed(3)}</span>
        </div>
      )}
      {measurementLabel && (
        <div className="canvas-hud-bottom">
          <div className="hud-measure">{measurementLabel}</div>
        </div>
      )}
    </div>
  );
};

// Memoised: the parent re-renders on every form keystroke; the canvas only needs to
// update when its own props change.
export const MoleculeCanvas = React.memo(MoleculeCanvasImpl);
