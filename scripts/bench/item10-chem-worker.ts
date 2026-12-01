import type { Molecule } from '../../shared/types.js';
import { addHydrogens } from '../../src/chemistry/builder.js';
import { relax3DForceField } from '../../src/chemistry/forceField.js';
import { relax3DForceFieldAsync } from '../../src/chemistry/chemWorkerClient.js';

// Build a 3,002-atom alkane chain (1,000 carbons + 2,002 hydrogens)
const carbons = Array.from({ length: 1000 }, (_, i) => ({
  element: 'C',
  x: i * 1.5,
  y: (i & 1) * 0.5,
  z: 0,
}));
const bonds = Array.from({ length: 999 }, (_, i) => ({ a: i, b: i + 1, order: 1 as const }));
const bigMol: Molecule = addHydrogens({ title: 'C1000', atoms: carbons, bonds, charge: 0, multiplicity: 1 });

// Measure main-thread stall during sync relax3DForceField
let maxSyncLag = 0;
let lastS = performance.now();
const sTimer = setInterval(() => {
  const now = performance.now();
  const lag = now - lastS - 10;
  if (lag > maxSyncLag) maxSyncLag = lag;
  lastS = now;
}, 10);
await new Promise((r) => setTimeout(r, 30));
const t0 = performance.now();
const syncRes = relax3DForceField(bigMol, 220);
const syncMs = performance.now() - t0;
await new Promise((r) => setTimeout(r, 30));
clearInterval(sTimer);

// Measure main-thread stall during worker relax3DForceFieldAsync
// Warm worker once with 501 atoms
await relax3DForceFieldAsync({ ...bigMol, atoms: bigMol.atoms.slice(0, 501), bonds: undefined }, 5);

let maxWorkerLag = 0;
let lastW = performance.now();
const wTimer = setInterval(() => {
  const now = performance.now();
  const lag = now - lastW - 10;
  if (lag > maxWorkerLag) maxWorkerLag = lag;
  lastW = now;
}, 10);
await new Promise((r) => setTimeout(r, 30));
const t1 = performance.now();
const workerRes = await relax3DForceFieldAsync(bigMol, 220);
const workerMs = performance.now() - t1;
await new Promise((r) => setTimeout(r, 30));
clearInterval(wTimer);

console.log(`3,002-atom cleanup SYNC:   total ${syncMs.toFixed(1)} ms | longest main-thread task: ${maxSyncLag.toFixed(1)} ms`);
console.log(`3,002-atom cleanup WORKER: total ${workerMs.toFixed(1)} ms | longest main-thread task: ${maxWorkerLag.toFixed(1)} ms | same atoms: ${workerRes.molecule.atoms.length === syncRes.molecule.atoms.length}`);
process.exit(0);
