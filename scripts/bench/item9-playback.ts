import type { Atom, Molecule } from '../../shared/types.js';
import { resolveBonds } from '../../src/chemistry/builder.js';
import { getElement } from '../../src/chemistry/elements.js';

const N = 200;
const FRAMES = 40;
const baseAtoms: Atom[] = Array.from({ length: N }, (_, i) => ({
  element: i % 3 === 0 ? 'C' : i % 3 === 1 ? 'H' : 'N',
  x: (i % 10) * 1.45,
  y: Math.floor(i / 10) * 1.45,
  z: (i % 4) * 0.6,
}));
const frames: Atom[][] = Array.from({ length: FRAMES }, (_, f) =>
  baseAtoms.map((a) => ({ ...a, x: a.x + Math.sin(f * 0.2) * 0.05 })),
);
const baseMol: Molecule = { title: 'Traj', atoms: baseAtoms, charge: 0, multiplicity: 1 };
const baseBonds = resolveBonds(baseMol);
const posBuf = new Float32Array(N * 3);
const matBuf = new Float32Array(N * 16);

// Simulate BEFORE: bonds: undefined each frame (re-infer bonds + build elemKey + lookup element colors)
const t0 = performance.now();
for (let r = 0; r < 10; r++) {
  for (let f = 0; f < FRAMES; f++) {
    const mol: Molecule = { ...baseMol, atoms: frames[f], bonds: undefined };
    const bonds = resolveBonds(mol);
    let elemKey = '';
    for (let i = 0; i < N; i++) {
      const a = mol.atoms[i];
      elemKey += a.element + ',';
      posBuf[i * 3] = a.x;
      posBuf[i * 3 + 1] = a.y;
      posBuf[i * 3 + 2] = a.z;
      matBuf[i * 16 + 12] = a.x;
      void getElement(a.element).color;
    }
    for (let b = 0; b < bonds.length; b++) {
      void getElement(mol.atoms[bonds[b].a].element).color;
      void getElement(mol.atoms[bonds[b].b].element).color;
    }
    if (!elemKey) throw new Error();
  }
}
const beforePerFrame = (performance.now() - t0) / (10 * FRAMES);

// Simulate AFTER: reused bonds ref + element array check + coordinate-only matrix update
const prevEl = baseAtoms.map((a) => a.element);
const t1 = performance.now();
for (let r = 0; r < 10; r++) {
  for (let f = 0; f < FRAMES; f++) {
    const mol: Molecule = { ...baseMol, atoms: frames[f], bonds: baseBonds };
    let same = true;
    for (let i = 0; i < N; i++) {
      if (prevEl[i] !== mol.atoms[i].element) {
        same = false;
        break;
      }
    }
    if (same && mol.bonds === baseBonds) {
      for (let i = 0; i < N; i++) {
        const a = mol.atoms[i];
        posBuf[i * 3] = a.x;
        posBuf[i * 3 + 1] = a.y;
        posBuf[i * 3 + 2] = a.z;
        matBuf[i * 16 + 12] = a.x;
      }
    }
  }
}
const afterPerFrame = (performance.now() - t1) / (10 * FRAMES);

console.log(`Trajectory frame scripting (200 atoms, 40 frames): BEFORE ${beforePerFrame.toFixed(4)} ms/frame -> AFTER ${afterPerFrame.toFixed(4)} ms/frame (${(beforePerFrame / Math.max(afterPerFrame, 1e-6)).toFixed(1)}x faster)`);
