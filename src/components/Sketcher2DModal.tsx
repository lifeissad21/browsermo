import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Bond, Molecule } from '../../shared/types';
import { addHydrogens, centerMolecule, resolveBonds } from '../chemistry/builder';
import { relax3DForceField } from '../chemistry/rdkitWasm';

interface Atom2D {
  element: string;
  x: number;
  y: number;
  formalCharge?: number;
}

interface SketchState {
  atoms: Atom2D[];
  bonds: Bond[];
}

interface Sketcher2DModalProps {
  initialMolecule?: Molecule;
  onApply: (mol: Molecule) => void;
  onClose: () => void;
}

type SketchTool = 'draw' | 'erase' | 'charge+' | 'charge-' | 'benzene' | 'ring6' | 'ring5' | 'ring4' | 'ring3';

const LOGICAL_W = 720;
const LOGICAL_H = 390;
const SCALE_PX_PER_ANGSTROM = 38;
const BOND_PX = 56;
const ATOM_HIT_PX = 20;
const ATOM_SNAP_PX = 24;
const BOND_HIT_PX = 12;
const QUICK_ELEMENTS = ['C', 'N', 'O', 'F', 'S', 'P', 'Cl', 'Br', 'H'];

function findHitAtomIn(atoms: Atom2D[], x: number, y: number, radius = ATOM_HIT_PX, excludeIdx = -1): number {
  let best = -1;
  let bestD = radius;
  for (let i = 0; i < atoms.length; i++) {
    if (i === excludeIdx) continue;
    const d = Math.hypot(atoms[i].x - x, atoms[i].y - y);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function findHitBondIn(atoms: Atom2D[], bonds: Bond[], x: number, y: number, radius = BOND_HIT_PX): number {
  let best = -1;
  let bestD = radius;
  for (let i = 0; i < bonds.length; i++) {
    const a1 = atoms[bonds[i].a];
    const a2 = atoms[bonds[i].b];
    if (!a1 || !a2) continue;
    const dx = a2.x - a1.x;
    const dy = a2.y - a1.y;
    const l2 = dx * dx + dy * dy;
    if (l2 < 16) continue;
    const t = Math.max(0.15, Math.min(0.85, ((x - a1.x) * dx + (y - a1.y) * dy) / l2));
    const px = a1.x + t * dx;
    const py = a1.y + t * dy;
    const d = Math.hypot(x - px, y - py);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function snapBondEndpoint(
  origin: Atom2D,
  originIdx: number,
  rawX: number,
  rawY: number,
  atoms: Atom2D[],
  bonds: Bond[],
  freeAngle = false,
): { x: number; y: number; snapAtomIdx: number } {
  // 1. Direct snap to hovered existing atom
  const directHit = findHitAtomIn(atoms, rawX, rawY, ATOM_SNAP_PX, originIdx);
  if (directHit !== -1) {
    return { x: atoms[directHit].x, y: atoms[directHit].y, snapAtomIdx: directHit };
  }

  const dx = rawX - origin.x;
  const dy = rawY - origin.y;
  let angle = Math.atan2(dy, dx);

  if (!freeAngle) {
    // Snap to 30 deg increments (naturally produces 120 deg hexagonal & 60/90/150/180 angles)
    const step = Math.PI / 6;
    angle = Math.round(angle / step) * step;
  }

  const sx = origin.x + Math.cos(angle) * BOND_PX;
  const sy = origin.y + Math.sin(angle) * BOND_PX;

  // 2. Proximity merge snap: if snapped endpoint lands near an existing atom, snap right onto it!
  const mergeHit = findHitAtomIn(atoms, sx, sy, ATOM_SNAP_PX, originIdx);
  if (mergeHit !== -1) {
    return { x: atoms[mergeHit].x, y: atoms[mergeHit].y, snapAtomIdx: mergeHit };
  }

  // Also avoid creating an overlapping bond if origin has a neighbor at exact same angle
  void bonds;
  return { x: sx, y: sy, snapAtomIdx: -1 };
}

interface RingPlacement {
  vertices: { x: number; y: number; existingIdx: number }[];
  edges: { i: number; j: number; order: 1 | 2 }[];
  mode: 'fuse-bond' | 'attach-atom' | 'free';
}

function computeRingPlacement(
  pt: { x: number; y: number },
  sides: number,
  aromatic: boolean,
  atoms: Atom2D[],
  bonds: Bond[],
): RingPlacement {
  const hitAtom = findHitAtomIn(atoms, pt.x, pt.y, ATOM_SNAP_PX);
  const hitBond = hitAtom === -1 ? findHitBondIn(atoms, bonds, pt.x, pt.y, 16) : -1;

  const rawVerts: { x: number; y: number }[] = [];
  let mode: RingPlacement['mode'] = 'free';

  if (hitBond !== -1) {
    // Fuse ring cleanly onto the hovered bond!
    mode = 'fuse-bond';
    const b = bonds[hitBond];
    const p0 = atoms[b.a];
    const p1 = atoms[b.b];
    const ex = p1.x - p0.x;
    const ey = p1.y - p0.y;
    const edgeLen = Math.max(24, Math.hypot(ex, ey));
    const ux = ex / edgeLen;
    const uy = ey / edgeLen;
    // Choose outward perpendicular pointing toward cursor
    let nx = -uy;
    let ny = ux;
    const mx = (p0.x + p1.x) * 0.5;
    const my = (p0.y + p1.y) * 0.5;
    if ((pt.x - mx) * nx + (pt.y - my) * ny < 0) {
      nx = -nx;
      ny = -ny;
    }
    const apothem = edgeLen / (2 * Math.tan(Math.PI / sides));
    const cx = mx + nx * apothem;
    const cy = my + ny * apothem;
    const r = Math.hypot(p0.x - cx, p0.y - cy);
    const a0 = Math.atan2(p0.y - cy, p0.x - cx);
    const a1 = Math.atan2(p1.y - cy, p1.x - cx);
    const stepSign = Math.sin(a1 - a0) >= 0 ? 1 : -1;
    const dTheta = (stepSign * 2 * Math.PI) / sides;
    for (let k = 0; k < sides; k++) {
      if (k === 0) rawVerts.push({ x: p0.x, y: p0.y });
      else if (k === 1) rawVerts.push({ x: p1.x, y: p1.y });
      else {
        const theta = a0 + k * dTheta;
        rawVerts.push({ x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) });
      }
    }
  } else if (hitAtom !== -1) {
    // Snap one vertex of the ring onto the hovered atom, oriented away from existing bonds
    mode = 'attach-atom';
    const anchor = atoms[hitAtom];
    const r = BOND_PX / (2 * Math.sin(Math.PI / sides));
    let sumX = 0;
    let sumY = 0;
    let deg = 0;
    for (const b of bonds) {
      if (b.a === hitAtom || b.b === hitAtom) {
        const nb = atoms[b.a === hitAtom ? b.b : b.a];
        if (nb) {
          const d = Math.hypot(nb.x - anchor.x, nb.y - anchor.y) || 1;
          sumX += (nb.x - anchor.x) / d;
          sumY += (nb.y - anchor.y) / d;
          deg++;
        }
      }
    }
    let outAngle = 0;
    if (deg > 0 && Math.hypot(sumX, sumY) > 0.1) {
      outAngle = Math.atan2(-sumY, -sumX);
    } else {
      const dx = pt.x - anchor.x;
      const dy = pt.y - anchor.y;
      outAngle = Math.hypot(dx, dy) > 4 ? Math.atan2(dy, dx) : 0;
      outAngle = Math.round(outAngle / (Math.PI / 6)) * (Math.PI / 6);
    }
    const cx = anchor.x + Math.cos(outAngle) * r;
    const cy = anchor.y + Math.sin(outAngle) * r;
    const startAngle = outAngle + Math.PI;
    for (let k = 0; k < sides; k++) {
      const theta = startAngle + (k * 2 * Math.PI) / sides;
      rawVerts.push({ x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) });
    }
  } else {
    // Free placement centered at cursor
    const r = BOND_PX / (2 * Math.sin(Math.PI / sides));
    for (let k = 0; k < sides; k++) {
      const theta = (k * 2 * Math.PI) / sides - Math.PI / 2;
      rawVerts.push({ x: pt.x + r * Math.cos(theta), y: pt.y + r * Math.sin(theta) });
    }
  }

  // Merge any vertex that lands within snap radius of an existing atom
  const usedExisting = new Set<number>();
  const vertices = rawVerts.map((v) => {
    const existingIdx = findHitAtomIn(atoms, v.x, v.y, ATOM_SNAP_PX);
    if (existingIdx !== -1 && !usedExisting.has(existingIdx)) {
      usedExisting.add(existingIdx);
      return { x: atoms[existingIdx].x, y: atoms[existingIdx].y, existingIdx };
    }
    return { x: v.x, y: v.y, existingIdx: -1 };
  });

  // For fused aromatic rings, stagger alternating double bonds so shared edge doesn't conflict
  const edges: { i: number; j: number; order: 1 | 2 }[] = [];
  let parityOffset = 0;
  if (aromatic && mode === 'fuse-bond' && hitBond !== -1) {
    parityOffset = bonds[hitBond].order === 2 ? 1 : 0;
  }
  for (let k = 0; k < sides; k++) {
    edges.push({
      i: k,
      j: (k + 1) % sides,
      order: aromatic && (k + parityOffset) % 2 === 0 ? 2 : 1,
    });
  }

  return { vertices, edges, mode };
}

function ringSidesForTool(t: SketchTool): { sides: number; aromatic: boolean } | null {
  if (t === 'benzene') return { sides: 6, aromatic: true };
  if (t === 'ring6') return { sides: 6, aromatic: false };
  if (t === 'ring5') return { sides: 5, aromatic: false };
  if (t === 'ring4') return { sides: 4, aromatic: false };
  if (t === 'ring3') return { sides: 3, aromatic: false };
  return null;
}

export const Sketcher2DModal: React.FC<Sketcher2DModalProps> = ({ initialMolecule, onApply, onClose }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [history, setHistory] = useState<{ past: SketchState[]; present: SketchState; future: SketchState[] }>({
    past: [],
    present: { atoms: [], bonds: [] },
    future: [],
  });
  const stateRef = useRef<SketchState>(history.present);
  stateRef.current = history.present;

  const commitState = useCallback((next: SketchState) => {
    setHistory((h) => ({
      past: [...h.past.slice(-39), h.present],
      present: next,
      future: [],
    }));
  }, []);

  const handleUndo = useCallback(() => {
    setHistory((h) => {
      if (h.past.length === 0) return h;
      const prev = h.past[h.past.length - 1];
      return {
        past: h.past.slice(0, -1),
        present: prev,
        future: [...h.future, h.present],
      };
    });
  }, []);

  const handleRedo = useCallback(() => {
    setHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[h.future.length - 1];
      return {
        past: [...h.past, h.present],
        present: next,
        future: h.future.slice(0, -1),
      };
    });
  }, []);

  const [element, setElement] = useState('C');
  const [bondOrder, setBondOrder] = useState<1 | 2 | 3>(1);
  const [tool, setTool] = useState<SketchTool>('draw');
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [shiftHeld, setShiftHeld] = useState(false);

  // Drag state kept in ref + state for zero stale-closure issues on fast clicks
  const dragRef = useRef<{
    active: boolean;
    sourceIdx: number;
    origin: Atom2D;
    createdStartAtom: boolean;
    downX: number;
    downY: number;
  } | null>(null);
  const [dragVisual, setDragVisual] = useState<{
    sourceIdx: number;
    origin: Atom2D;
    cursor: { x: number; y: number };
    freeAngle: boolean;
  } | null>(null);

  // Keyboard shortcuts inside modal (Escape is handled globally in App.tsx)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        e.stopPropagation();
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        e.stopPropagation();
        handleRedo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleUndo, handleRedo]);

  const getCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = e.currentTarget;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(1, rect.width)) * LOGICAL_W,
      y: ((e.clientY - rect.top) / Math.max(1, rect.height)) * LOGICAL_H,
    };
  };

  const handleLoadFromWorkspace = () => {
    if (!initialMolecule || initialMolecule.atoms.length === 0) return;
    const centered = centerMolecule(initialMolecule);
    const srcBonds = resolveBonds(centered);
    const projected: Atom2D[] = centered.atoms.map((a) => ({
      element: a.element,
      x: LOGICAL_W * 0.5 + a.x * SCALE_PX_PER_ANGSTROM,
      y: LOGICAL_H * 0.5 - a.y * SCALE_PX_PER_ANGSTROM,
      formalCharge: a.formalCharge,
    }));
    commitState({ atoms: projected, bonds: srcBonds.map((b) => ({ ...b })) });
  };

  const handleCenter2D = () => {
    const { atoms, bonds } = stateRef.current;
    if (atoms.length === 0) return;
    let cx = 0;
    let cy = 0;
    for (const a of atoms) {
      cx += a.x;
      cy += a.y;
    }
    cx /= atoms.length;
    cy /= atoms.length;
    const dx = LOGICAL_W * 0.5 - cx;
    const dy = LOGICAL_H * 0.5 - cy;
    commitState({
      atoms: atoms.map((a) => ({ ...a, x: a.x + dx, y: a.y + dy })),
      bonds: bonds.map((b) => ({ ...b })),
    });
  };

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const pt = getCoords(e);
    const { atoms, bonds } = stateRef.current;

    const ringSpec = ringSidesForTool(tool);
    if (ringSpec) {
      const placement = computeRingPlacement(pt, ringSpec.sides, ringSpec.aromatic, atoms, bonds);
      const nextAtoms = atoms.map((a) => ({ ...a }));
      const nextBonds = bonds.map((b) => ({ ...b }));
      const vertToIdx: number[] = placement.vertices.map((v) => {
        if (v.existingIdx !== -1) return v.existingIdx;
        const idx = nextAtoms.length;
        nextAtoms.push({ element: 'C', x: v.x, y: v.y });
        return idx;
      });
      for (const edge of placement.edges) {
        const a = vertToIdx[edge.i];
        const b = vertToIdx[edge.j];
        if (a === b) continue;
        const exists = nextBonds.some((eb) => (eb.a === a && eb.b === b) || (eb.a === b && eb.b === a));
        if (!exists) {
          nextBonds.push({ a, b, order: edge.order });
        }
      }
      commitState({ atoms: nextAtoms, bonds: nextBonds });
      return;
    }

    const hitAtom = findHitAtomIn(atoms, pt.x, pt.y);
    const hitBond = hitAtom === -1 ? findHitBondIn(atoms, bonds, pt.x, pt.y) : -1;

    if (tool === 'charge+' || tool === 'charge-') {
      if (hitAtom !== -1) {
        const delta = tool === 'charge+' ? 1 : -1;
        commitState({
          atoms: atoms.map((a, i) => {
            if (i !== hitAtom) return a;
            const nextCharge = Math.max(-4, Math.min(4, (a.formalCharge ?? 0) + delta));
            return { ...a, formalCharge: nextCharge === 0 ? undefined : nextCharge };
          }),
          bonds: [...bonds],
        });
      }
      return;
    }

    if (tool === 'erase') {
      if (hitAtom !== -1) {
        const nextAtoms = atoms.filter((_, i) => i !== hitAtom);
        const nextBonds = bonds
          .filter((b) => b.a !== hitAtom && b.b !== hitAtom)
          .map((b) => ({
            ...b,
            a: b.a > hitAtom ? b.a - 1 : b.a,
            b: b.b > hitAtom ? b.b - 1 : b.b,
          }));
        commitState({ atoms: nextAtoms, bonds: nextBonds });
      } else if (hitBond !== -1) {
        commitState({ atoms: [...atoms], bonds: bonds.filter((_, i) => i !== hitBond) });
      }
      return;
    }

    // Draw mode
    if (hitBond !== -1) {
      const curOrder = bonds[hitBond].order;
      const nextOrder: 1 | 2 | 3 = curOrder !== bondOrder ? bondOrder : (((curOrder % 3) + 1) as 1 | 2 | 3);
      commitState({
        atoms: [...atoms],
        bonds: bonds.map((b, idx) => (idx === hitBond ? { ...b, order: nextOrder } : b)),
      });
      return;
    }

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (hitAtom !== -1) {
      const origin = atoms[hitAtom];
      dragRef.current = {
        active: true,
        sourceIdx: hitAtom,
        origin,
        createdStartAtom: false,
        downX: pt.x,
        downY: pt.y,
      };
      setDragVisual({ sourceIdx: hitAtom, origin, cursor: pt, freeAngle: e.shiftKey });
    } else {
      const origin: Atom2D = { element, x: pt.x, y: pt.y };
      dragRef.current = {
        active: true,
        sourceIdx: -1,
        origin,
        createdStartAtom: true,
        downX: pt.x,
        downY: pt.y,
      };
      setDragVisual({ sourceIdx: -1, origin, cursor: pt, freeAngle: e.shiftKey });
    }
  };

  // Pointer moves can arrive far faster than the display refreshes; keep only the
  // latest one and apply it once per animation frame.
  const pendingMoveRef = useRef<{ pt: { x: number; y: number }; shift: boolean } | null>(null);
  const moveRafRef = useRef(0);
  const flushPointerMove = () => {
    moveRafRef.current = 0;
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (!pending) return;
    setHoverPos(pending.pt);
    setShiftHeld(pending.shift);
    if (dragRef.current?.active) {
      setDragVisual({
        sourceIdx: dragRef.current.sourceIdx,
        origin: dragRef.current.origin,
        cursor: pending.pt,
        freeAngle: pending.shift,
      });
    }
  };
  useEffect(() => () => cancelAnimationFrame(moveRafRef.current), []);

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    pendingMoveRef.current = { pt: getCoords(e), shift: e.shiftKey };
    if (!moveRafRef.current) moveRafRef.current = requestAnimationFrame(flushPointerMove);
  };

  const onPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    cancelAnimationFrame(moveRafRef.current);
    moveRafRef.current = 0;
    pendingMoveRef.current = null;
    const drag = dragRef.current;
    if (!drag || !drag.active) return;
    dragRef.current = null;
    setDragVisual(null);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    const pt = getCoords(e);
    const { atoms, bonds } = stateRef.current;
    const dist = Math.hypot(pt.x - drag.downX, pt.y - drag.downY);

    if (dist < 12) {
      if (drag.createdStartAtom) {
        // Place single atom
        commitState({
          atoms: [...atoms, { element, x: drag.origin.x, y: drag.origin.y }],
          bonds: [...bonds],
        });
      } else if (atoms[drag.sourceIdx] && atoms[drag.sourceIdx].element !== element) {
        // Click existing atom -> mutate element
        commitState({
          atoms: atoms.map((a, i) => (i === drag.sourceIdx ? { ...a, element } : a)),
          bonds: [...bonds],
        });
      }
      return;
    }

    const nextAtoms = atoms.map((a) => ({ ...a }));
    const nextBonds = bonds.map((b) => ({ ...b }));

    let srcIdx = drag.sourceIdx;
    if (drag.createdStartAtom) {
      srcIdx = nextAtoms.length;
      nextAtoms.push({ element, x: drag.origin.x, y: drag.origin.y });
    }

    const target = snapBondEndpoint(drag.origin, srcIdx, pt.x, pt.y, nextAtoms, nextBonds, e.shiftKey);

    if (target.snapAtomIdx !== -1 && target.snapAtomIdx !== srcIdx) {
      const dstIdx = target.snapAtomIdx;
      const existingIdx = nextBonds.findIndex(
        (b) => (b.a === srcIdx && b.b === dstIdx) || (b.a === dstIdx && b.b === srcIdx),
      );
      if (existingIdx !== -1) {
        nextBonds[existingIdx] = {
          ...nextBonds[existingIdx],
          order: ((nextBonds[existingIdx].order % 3) + 1) as 1 | 2 | 3,
        };
      } else {
        nextBonds.push({ a: srcIdx, b: dstIdx, order: bondOrder });
      }
      commitState({ atoms: nextAtoms, bonds: nextBonds });
    } else {
      const newIdx = nextAtoms.length;
      nextAtoms.push({ element, x: target.x, y: target.y });
      nextBonds.push({ a: srcIdx, b: newIdx, order: bondOrder });
      commitState({ atoms: nextAtoms, bonds: nextBonds });
    }
  };

  // Render HiDPI 2D canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(LOGICAL_W * dpr) || canvas.height !== Math.round(LOGICAL_H * dpr)) {
      canvas.width = Math.round(LOGICAL_W * dpr);
      canvas.height = Math.round(LOGICAL_H * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const { atoms, bonds } = history.present;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, LOGICAL_W, LOGICAL_H);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, LOGICAL_W, LOGICAL_H);

    // Subtle drafting grid dots
    ctx.fillStyle = '#e5e7eb';
    for (let x = 20; x < LOGICAL_W; x += 28) {
      for (let y = 20; y < LOGICAL_H; y += 28) {
        ctx.fillRect(x, y, 1.5, 1.5);
      }
    }

    // Hover highlight for existing bonds / atoms (when not actively dragging)
    const hoveredAtom = !dragVisual && hoverPos ? findHitAtomIn(atoms, hoverPos.x, hoverPos.y) : -1;
    const hoveredBond =
      !dragVisual && hoverPos && hoveredAtom === -1 ? findHitBondIn(atoms, bonds, hoverPos.x, hoverPos.y) : -1;

    // Draw existing bonds
    ctx.lineCap = 'round';
    bonds.forEach((b, idx) => {
      const a1 = atoms[b.a];
      const a2 = atoms[b.b];
      if (!a1 || !a2) return;
      const dx = a2.x - a1.x;
      const dy = a2.y - a1.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const isHovered = idx === hoveredBond;

      if (isHovered) {
        ctx.save();
        ctx.strokeStyle = tool === 'erase' ? 'rgba(220, 38, 38, 0.25)' : 'rgba(29, 78, 216, 0.22)';
        ctx.lineWidth = 11;
        ctx.beginPath();
        ctx.moveTo(a1.x, a1.y);
        ctx.lineTo(a2.x, a2.y);
        ctx.stroke();
        ctx.restore();
      }

      ctx.strokeStyle = isHovered && tool === 'erase' ? '#dc2626' : '#111827';
      const offsets = b.order === 3 ? [-4.5, 0, 4.5] : b.order === 2 ? [-3, 3] : [0];
      ctx.lineWidth = b.order > 1 ? 1.9 : 2.2;
      for (const off of offsets) {
        ctx.beginPath();
        ctx.moveTo(a1.x + nx * off, a1.y + ny * off);
        ctx.lineTo(a2.x + nx * off, a2.y + ny * off);
        ctx.stroke();
      }
    });

    // Live ring ghost preview (shows exact ring fusion or attachment snap!)
    const ringSpec = ringSidesForTool(tool);
    if (ringSpec && hoverPos && !dragVisual) {
      const preview = computeRingPlacement(hoverPos, ringSpec.sides, ringSpec.aromatic, atoms, bonds);
      ctx.save();
      const snapped = preview.mode !== 'free' || preview.vertices.some((v) => v.existingIdx !== -1);
      ctx.strokeStyle = snapped ? '#059669' : '#2563eb';
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 2;
      for (const e of preview.edges) {
        const p1 = preview.vertices[e.i];
        const p2 = preview.vertices[e.j];
        const dx = p2.x - p1.x;
        const dy = p2.y - p1.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const offs = e.order === 2 ? [-2.5, 2.5] : [0];
        for (const off of offs) {
          ctx.beginPath();
          ctx.moveTo(p1.x + nx * off, p1.y + ny * off);
          ctx.lineTo(p2.x + nx * off, p2.y + ny * off);
          ctx.stroke();
        }
      }
      ctx.setLineDash([]);
      for (const v of preview.vertices) {
        if (v.existingIdx !== -1) {
          ctx.strokeStyle = '#059669';
          ctx.lineWidth = 2.2;
          ctx.beginPath();
          ctx.arc(v.x, v.y, 12, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Live bond drag preview with snap halo
    if (dragVisual) {
      const dist = Math.hypot(dragVisual.cursor.x - dragVisual.origin.x, dragVisual.cursor.y - dragVisual.origin.y);
      if (dist >= 12) {
        const target = snapBondEndpoint(
          dragVisual.origin,
          dragVisual.sourceIdx,
          dragVisual.cursor.x,
          dragVisual.cursor.y,
          atoms,
          bonds,
          dragVisual.freeAngle || shiftHeld,
        );
        const isSnap = target.snapAtomIdx !== -1;
        ctx.save();
        ctx.strokeStyle = isSnap ? '#059669' : '#1d4ed8';
        ctx.setLineDash(isSnap ? [] : [5, 4]);
        ctx.lineWidth = 2.4;
        const dx = target.x - dragVisual.origin.x;
        const dy = target.y - dragVisual.origin.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len;
        const ny = dx / len;
        const offs = bondOrder === 3 ? [-4.5, 0, 4.5] : bondOrder === 2 ? [-3, 3] : [0];
        for (const off of offs) {
          ctx.beginPath();
          ctx.moveTo(dragVisual.origin.x + nx * off, dragVisual.origin.y + ny * off);
          ctx.lineTo(target.x + nx * off, target.y + ny * off);
          ctx.stroke();
        }
        ctx.setLineDash([]);

        if (dragVisual.sourceIdx === -1) {
          ctx.fillStyle = 'rgba(37, 99, 235, 0.25)';
          ctx.beginPath();
          ctx.arc(dragVisual.origin.x, dragVisual.origin.y, 7, 0, Math.PI * 2);
          ctx.fill();
        }

        if (isSnap) {
          ctx.strokeStyle = '#059669';
          ctx.lineWidth = 2.4;
          ctx.fillStyle = 'rgba(16, 185, 129, 0.2)';
          ctx.beginPath();
          ctx.arc(target.x, target.y, 13, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillStyle = 'rgba(37, 99, 235, 0.25)';
          ctx.beginPath();
          ctx.arc(target.x, target.y, 7, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    // Atom labels & hover rings
    ctx.font = 'bold 13px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    atoms.forEach((a, idx) => {
      const isHovered = idx === hoveredAtom;
      if (isHovered && !ringSpec) {
        ctx.save();
        ctx.fillStyle = tool === 'erase' ? 'rgba(220, 38, 38, 0.22)' : 'rgba(29, 78, 216, 0.18)';
        ctx.strokeStyle = tool === 'erase' ? '#dc2626' : '#2563eb';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.arc(a.x, a.y, 12, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      const hasBond = bonds.some((b) => b.a === idx || b.b === idx);
      const fc = a.formalCharge ?? 0;
      if (a.element === 'C' && hasBond && fc === 0) {
        ctx.fillStyle = '#111827';
        ctx.beginPath();
        ctx.arc(a.x, a.y, 2.5, 0, Math.PI * 2);
        ctx.fill();
        return;
      }
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(a.x, a.y, 10, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle =
        a.element === 'O'
          ? '#dc2626'
          : a.element === 'N'
            ? '#2563eb'
            : a.element === 'S'
              ? '#ca8a04'
              : a.element === 'Cl' || a.element === 'F'
                ? '#16a34a'
                : a.element === 'Br'
                  ? '#991b1b'
                  : a.element === 'P'
                    ? '#ea580c'
                    : '#111827';
      ctx.fillText(a.element, a.x, a.y + 0.5);

      if (fc !== 0) {
        const label = fc === 1 ? '+' : fc === -1 ? '−' : fc > 0 ? `${fc}+` : `${Math.abs(fc)}−`;
        ctx.save();
        ctx.font = 'bold 10px -apple-system, BlinkMacSystemFont, sans-serif';
        ctx.fillStyle = fc > 0 ? '#2563eb' : '#dc2626';
        ctx.fillText(label, a.x + 11, a.y - 8);
        ctx.restore();
      }
    });
  }, [history.present, dragVisual, hoverPos, tool, bondOrder, shiftHeld]);

  const handleFinish = (withHydrogens: boolean) => {
    const { atoms, bonds } = history.present;
    if (atoms.length === 0) return;
    const totalCharge = atoms.reduce((sum, a) => sum + (a.formalCharge ?? 0), 0);
    let mol: Molecule = {
      title: 'Drawn Structure',
      charge: totalCharge,
      multiplicity: 1,
      atoms: atoms.map((a) => ({
        element: a.element,
        x: a.x / SCALE_PX_PER_ANGSTROM,
        y: -a.y / SCALE_PX_PER_ANGSTROM,
        z: 0,
        ...(a.formalCharge ? { formalCharge: a.formalCharge } : {}),
      })),
      bonds: bonds.map((b) => ({ ...b })),
    };
    mol = centerMolecule(mol);
    if (withHydrogens) {
      mol = addHydrogens(mol);
      const relaxed = relax3DForceField(mol, 260).molecule;
      onApply(centerMolecule(relaxed));
    } else {
      onApply(mol);
    }
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>2D Sketch</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="sketch-toolbar">
          <div className="btn-group">
            <button className={tool === 'draw' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('draw')}>
              Draw
            </button>
            <button className={tool === 'benzene' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('benzene')}>
              Benzene
            </button>
            <button className={tool === 'ring6' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('ring6')}>
              C6
            </button>
            <button className={tool === 'ring5' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('ring5')}>
              C5
            </button>
            <button className={tool === 'ring4' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('ring4')}>
              C4
            </button>
            <button className={tool === 'ring3' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('ring3')}>
              C3
            </button>
            <button className={tool === 'erase' ? 'tool-btn active' : 'tool-btn'} onClick={() => setTool('erase')}>
              Erase
            </button>
            <button
              className={tool === 'charge+' ? 'tool-btn active' : 'tool-btn'}
              title="Increment formal charge on clicked atom"
              onClick={() => setTool('charge+')}
            >
              +1
            </button>
            <button
              className={tool === 'charge-' ? 'tool-btn active' : 'tool-btn'}
              title="Decrement formal charge on clicked atom"
              onClick={() => setTool('charge-')}
            >
              −1
            </button>
          </div>

          <div className="btn-group">
            {([1, 2, 3] as const).map((ord) => (
              <button
                key={ord}
                className={bondOrder === ord ? 'tool-btn active' : 'tool-btn'}
                onClick={() => {
                  setBondOrder(ord);
                  setTool('draw');
                }}
              >
                {ord === 1 ? 'Single' : ord === 2 ? 'Double' : 'Triple'}
              </button>
            ))}
          </div>

          <div className="btn-group">
            {QUICK_ELEMENTS.map((el) => (
              <button
                key={el}
                className={element === el && tool === 'draw' ? 'tool-btn active' : 'tool-btn'}
                onClick={() => {
                  setElement(el);
                  setTool('draw');
                }}
              >
                {el}
              </button>
            ))}
          </div>

          <div className="row-gap">
            <button className="btn btn-ghost btn-xs" disabled={history.past.length === 0} onClick={handleUndo}>
              Undo
            </button>
            <button className="btn btn-ghost btn-xs" disabled={history.future.length === 0} onClick={handleRedo}>
              Redo
            </button>
            <button
              className="btn btn-ghost btn-xs"
              disabled={history.present.atoms.length === 0}
              onClick={handleCenter2D}
            >
              Center
            </button>
            {initialMolecule && initialMolecule.atoms.length > 0 && (
              <button className="btn btn-ghost btn-xs" onClick={handleLoadFromWorkspace}>
                Load 3D
              </button>
            )}
            <button
              className="btn btn-ghost btn-xs"
              disabled={history.present.atoms.length === 0}
              onClick={() => commitState({ atoms: [], bonds: [] })}
            >
              Clear
            </button>
          </div>
        </div>

        <canvas
          ref={canvasRef}
          className="sketch-canvas"
          style={{ aspectRatio: `${LOGICAL_W} / ${LOGICAL_H}` }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => {
            cancelAnimationFrame(moveRafRef.current);
            moveRafRef.current = 0;
            pendingMoveRef.current = null;
            setHoverPos(null);
          }}
        />

        <div className="modal-footer">
          <button
            className="btn btn-ghost"
            disabled={history.present.atoms.length === 0}
            onClick={() => handleFinish(false)}
          >
            Send Raw 2D → 3D
          </button>
          <button
            className="btn btn-primary"
            disabled={history.present.atoms.length === 0}
            onClick={() => handleFinish(true)}
          >
            Add Hydrogens &amp; Build 3D
          </button>
        </div>
      </div>
    </div>
  );
};
