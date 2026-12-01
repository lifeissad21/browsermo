import type { Molecule, ParsedResults } from '../../shared/types';
import { idealBondLength, resolveBonds } from './builder';
import { getElement } from './elements';

const IDEAL_BOND_LEN: Record<string, number> = {
  'C-H': 1.09,
  'H-N': 1.01,
  'H-O': 0.96,
  'C-C1': 1.54,
  'C-C2': 1.34,
  'C-C3': 1.2,
  'C-N1': 1.47,
  'C-N2': 1.28,
  'C-N3': 1.16,
  'C-O1': 1.43,
  'C-O2': 1.21,
  'N-O1': 1.4,
  'N-O2': 1.22,
  'O-O': 1.45,
  'H-H': 0.74,
};

function idealLength(e1: string, e2: string, order: 1 | 2 | 3): number {
  const pair = e1 < e2 ? `${e1}-${e2}` : `${e2}-${e1}`;
  return IDEAL_BOND_LEN[`${pair}${order}`] ?? IDEAL_BOND_LEN[pair] ?? idealBondLength(e1, e2, order);
}

function targetAngleRad(element: string, neighborCount: number, maxOrder: number, doubleCount: number): number {
  // sp linear (triple bond or cumulated double bonds like CO2 / allene)
  if (maxOrder === 3 || doubleCount >= 2) return Math.PI;
  // sp2 trigonal planar (alkene, carbonyl, aromatic, boron)
  if (maxOrder === 2 || element === 'B') return (120 * Math.PI) / 180;
  // Bent chalcogens
  if (element === 'O' && neighborCount === 2) return (104.5 * Math.PI) / 180;
  if (element === 'S' && neighborCount === 2) return (96 * Math.PI) / 180;
  // Pyramidal pnictogens
  if ((element === 'N' || element === 'P') && neighborCount === 3) return (107 * Math.PI) / 180;
  // Default tetrahedral sp3
  return (109.47 * Math.PI) / 180;
}

/**
 * Low-memory, O(steps * N) typed-array 3D force-field relaxer using chemically accurate
 * bond lengths, hybridization-aware 1-3 equilibrium angles, sp2 planarity restoration,
 * and a spatial hash grid for element-aware van der Waals non-bonded repulsion.
 */
export function relax3DForceField(
  molecule: Molecule,
  steps = 220,
): { molecule: Molecule; results: ParsedResults; log: string } {
  const start = performance.now();
  const n = molecule.atoms.length;
  const bonds = resolveBonds(molecule);
  const m = bonds.length;

  // Flat typed coordinate & force buffers (zero per-step object allocations)
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pz = new Float64Array(n);
  const fx = new Float64Array(n);
  const fy = new Float64Array(n);
  const fz = new Float64Array(n);
  const vdw = new Float64Array(n);

  // Packed bonds & ideal lengths
  const bondA = new Int32Array(m);
  const bondB = new Int32Array(m);
  const bondR0 = new Float64Array(m);
  const bondSet = new Set<number>();
  const adj: { to: number; r0: number; order: 1 | 2 | 3 }[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < n; i++) {
    vdw[i] = getElement(molecule.atoms[i].element).vdwRadius;
  }

  for (let k = 0; k < m; k++) {
    const a = bonds[k].a;
    const b = bonds[k].b;
    const ord = bonds[k].order;
    const r0 = idealLength(molecule.atoms[a].element, molecule.atoms[b].element, ord);
    bondA[k] = a;
    bondB[k] = b;
    bondR0[k] = r0;
    const lo = a < b ? a : b;
    const hi = a < b ? b : a;
    bondSet.add(lo * n + hi);
    adj[a].push({ to: b, r0, order: ord });
    adj[b].push({ to: a, r0, order: ord });
  }

  // Classify sp2 planar centers and sp3 non-planar centers
  const isSp2Center = new Uint8Array(n);
  const sp2Centers: number[] = [];
  let hasNonPlanarCenter = false;
  for (let i = 0; i < n; i++) {
    const nb = adj[i];
    const maxOrd = nb.reduce((mx, e) => (e.order > mx ? e.order : mx), 1);
    const dblCount = nb.filter((e) => e.order === 2).length;
    if ((maxOrd === 2 && dblCount === 1) || molecule.atoms[i].element === 'B') {
      isSp2Center[i] = 1;
      if (nb.length === 3) sp2Centers.push(i);
    } else if (nb.length >= 3 && maxOrd === 1) {
      hasNonPlanarCenter = true;
    }
  }

  const allFlat = molecule.atoms.every((a) => Math.abs(a.z) < 1e-5);
  for (let i = 0; i < n; i++) {
    const a = molecule.atoms[i];
    px[i] = a.x;
    py[i] = a.y;
    // Only apply gentle out-of-plane symmetry breaking when the molecule actually has sp3 centers
    if (allFlat && hasNonPlanarCenter && !isSp2Center[i]) {
      pz[i] = (i & 1 ? -1 : 1) * 0.08 * ((i % 3) + 1);
    } else {
      pz[i] = a.z;
    }
  }

  // Precompute 1-3 angle pairs with chemically accurate equilibrium distances r13_0
  const anglePairSet = new Set<number>();
  const a13List: number[] = [];
  const b13List: number[] = [];
  const r13List: number[] = [];
  for (let center = 0; center < n; center++) {
    const nb = adj[center];
    if (nb.length < 2) continue;
    const maxOrd = nb.reduce((mx, e) => (e.order > mx ? e.order : mx), 1);
    const dblCount = nb.filter((e) => e.order === 2).length;
    const theta0 = targetAngleRad(molecule.atoms[center].element, nb.length, maxOrd, dblCount);
    const cosT = Math.cos(theta0);

    for (let i = 0; i < nb.length; i++) {
      for (let j = i + 1; j < nb.length; j++) {
        const u = nb[i].to < nb[j].to ? nb[i].to : nb[j].to;
        const v = nb[i].to < nb[j].to ? nb[j].to : nb[i].to;
        const key = u * n + v;
        if (!bondSet.has(key) && !anglePairSet.has(key)) {
          anglePairSet.add(key);
          const r1 = nb[i].r0;
          const r2 = nb[j].r0;
          const r13 = Math.sqrt(Math.max(0.25, r1 * r1 + r2 * r2 - 2 * r1 * r2 * cosT));
          a13List.push(u);
          b13List.push(v);
          r13List.push(r13);
        }
      }
    }
  }
  const a13 = Int32Array.from(a13List);
  const b13 = Int32Array.from(b13List);
  const r13Target = Float64Array.from(r13List);
  const n13 = a13.length;

  // Single merged exclusion set (1-2 bonds + 1-3 angle pairs) -> 1 lookup instead of 2 in non-bonded loop
  const excludedSet = new Set<number>(bondSet);
  for (const k of anglePairSet) excludedSet.add(k);

  // Zero-allocation stamped spatial hash table for large molecules (n >= 64)
  const useGrid = n >= 64;
  const invCell = 1 / 3.25;
  let tableSize = 256;
  while (tableSize < n * 4) tableSize <<= 1;
  const tableMask = tableSize - 1;
  const cellStamp = useGrid ? new Int32Array(tableSize) : new Int32Array(0);
  const cellKey = useGrid ? new Int32Array(tableSize) : new Int32Array(0);
  const cellHead = useGrid ? new Int32Array(tableSize) : new Int32Array(0);
  const cellNext = useGrid ? new Int32Array(n) : new Int32Array(0);

  let energy = 0;
  const logLines: string[] = [
    `BrowserMO Client Mechanics Relaxer (Typed-Array O(N) Spatial Grid)`,
    `Atoms: ${n}, Bonds: ${m}, Angle pairs: ${n13}, Max steps: ${steps}`,
  ];

  const lr = 0.035;
  for (let iter = 0; iter < steps; iter++) {
    fx.fill(0);
    fy.fill(0);
    fz.fill(0);
    energy = 0;

    // 1. Bond stretching
    for (let k = 0; k < m; k++) {
      const i = bondA[k];
      const j = bondB[k];
      const dx = px[j] - px[i];
      const dy = py[j] - py[i];
      const dz = pz[j] - pz[i];
      const r2 = dx * dx + dy * dy + dz * dz;
      const r = r2 > 0.0025 ? Math.sqrt(r2) : 0.05;
      const diff = r - bondR0[k];
      energy += 8.0 * diff * diff;
      const f = (16.0 * diff) / r;
      const fdx = f * dx;
      const fdy = f * dy;
      const fdz = f * dz;
      fx[i] += fdx;
      fy[i] += fdy;
      fz[i] += fdz;
      fx[j] -= fdx;
      fy[j] -= fdy;
      fz[j] -= fdz;
    }

    // 2. Chemically accurate 1-3 angle harmonic spring
    for (let k = 0; k < n13; k++) {
      const i = a13[k];
      const j = b13[k];
      const dx = px[j] - px[i];
      const dy = py[j] - py[i];
      const dz = pz[j] - pz[i];
      const r2 = dx * dx + dy * dy + dz * dz;
      const r = r2 > 0.0064 ? Math.sqrt(r2) : 0.08;
      const diff = r - r13Target[k];
      energy += 2.2 * diff * diff;
      const f = (4.4 * diff) / r;
      const fdx = f * dx;
      const fdy = f * dy;
      const fdz = f * dz;
      fx[i] += fdx;
      fy[i] += fdy;
      fz[i] += fdz;
      fx[j] -= fdx;
      fy[j] -= fdy;
      fz[j] -= fdz;
    }

    // 3. Out-of-plane planarity restoration for 3-coordinate sp2 centers
    for (let s = 0; s < sp2Centers.length; s++) {
      const c = sp2Centers[s];
      const n0 = adj[c][0].to;
      const n1 = adj[c][1].to;
      const n2 = adj[c][2].to;
      const e1x = px[n1] - px[n0], e1y = py[n1] - py[n0], e1z = pz[n1] - pz[n0];
      const e2x = px[n2] - px[n0], e2y = py[n2] - py[n0], e2z = pz[n2] - pz[n0];
      let nx = e1y * e2z - e1z * e2y;
      let ny = e1z * e2x - e1x * e2z;
      let nz = e1x * e2y - e1y * e2x;
      const nLen2 = nx * nx + ny * ny + nz * nz;
      if (nLen2 < 1e-12) continue;
      const invLen = 1 / Math.sqrt(nLen2);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;
      const dist = (px[c] - px[n0]) * nx + (py[c] - py[n0]) * ny + (pz[c] - pz[n0]) * nz;
      energy += 3.0 * dist * dist;
      const force = -6.0 * dist;
      fx[c] += force * nx;
      fy[c] += force * ny;
      fz[c] += force * nz;
      const share = -force / 3;
      const sx = share * nx, sy = share * ny, sz = share * nz;
      fx[n0] += sx; fy[n0] += sy; fz[n0] += sz;
      fx[n1] += sx; fy[n1] += sy; fz[n1] += sz;
      fx[n2] += sx; fy[n2] += sy; fz[n2] += sz;
    }

    // 4. Non-bonded steric repulsion: direct O(N^2) fast path for small molecules,
    // zero-allocation stamped spatial hash for n >= 64.
    if (!useGrid) {
      for (let i = 0; i < n; i++) {
        const pxi = px[i], pyi = py[i], pzi = pz[i], vdwi = vdw[i];
        const rowOff = i * n;
        for (let j = i + 1; j < n; j++) {
          const dx = px[j] - pxi;
          const dy = py[j] - pyi;
          const dz = pz[j] - pzi;
          const d2 = dx * dx + dy * dy + dz * dz;
          // Fast upper-bound reject before Set lookup (max cutoff is 3.2 -> 10.24)
          if (d2 >= 10.24) continue;
          const cutoff = 0.68 * (vdwi + vdw[j]);
          const c = cutoff < 3.2 ? cutoff : 3.2;
          if (d2 >= c * c) continue;
          if (excludedSet.has(rowOff + j)) continue;
          const r = d2 > 0.01 ? Math.sqrt(d2) : 0.1;
          const diff = c - r;
          energy += 0.6 * diff * diff;
          const f = (1.2 * diff) / r;
          const fdx = f * dx, fdy = f * dy, fdz = f * dz;
          fx[i] -= fdx; fy[i] -= fdy; fz[i] -= fdz;
          fx[j] += fdx; fy[j] += fdy; fz[j] += fdz;
        }
      }
    } else {
      const stamp = iter + 1;
      for (let i = 0; i < n; i++) {
        const pxi = px[i], pyi = py[i], pzi = pz[i], vdwi = vdw[i];
        const cx = Math.floor(pxi * invCell);
        const cy = Math.floor(pyi * invCell);
        const cz = Math.floor(pzi * invCell);
        for (let ox = -1; ox <= 1; ox++) {
          const ncx = cx + ox;
          const kxPart = ((ncx + 512) & 1023) << 20;
          const hxPart = Math.imul(ncx, 73856093);
          for (let oy = -1; oy <= 1; oy++) {
            const ncy = cy + oy;
            const kxyPart = kxPart | (((ncy + 512) & 1023) << 10);
            const hxyPart = hxPart ^ Math.imul(ncy, 19349663);
            for (let oz = -1; oz <= 1; oz++) {
              const ncz = cz + oz;
              const pk = kxyPart | ((ncz + 512) & 1023);
              let slot = ((hxyPart ^ Math.imul(ncz, 83492791)) >>> 0) & tableMask;
              let j = -1;
              while (cellStamp[slot] === stamp) {
                if (cellKey[slot] === pk) {
                  j = cellHead[slot];
                  break;
                }
                slot = (slot + 1) & tableMask;
              }
              while (j !== -1) {
                const dx = pxi - px[j];
                const dy = pyi - py[j];
                const dz = pzi - pz[j];
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < 10.24) {
                  const cutoff = 0.68 * (vdwi + vdw[j]);
                  const c = cutoff < 3.2 ? cutoff : 3.2;
                  if (d2 < c * c && !excludedSet.has(j * n + i)) {
                    const r = d2 > 0.01 ? Math.sqrt(d2) : 0.1;
                    const diff = c - r;
                    energy += 0.6 * diff * diff;
                    const f = (1.2 * diff) / r;
                    const fdx = f * dx, fdy = f * dy, fdz = f * dz;
                    fx[j] -= fdx; fy[j] -= fdy; fz[j] -= fdz;
                    fx[i] += fdx; fy[i] += fdy; fz[i] += fdz;
                  }
                }
                j = cellNext[j];
              }
            }
          }
        }
        const pk = (((cx + 512) & 1023) << 20) | (((cy + 512) & 1023) << 10) | ((cz + 512) & 1023);
        let slot = ((Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)) >>> 0) & tableMask;
        while (cellStamp[slot] === stamp && cellKey[slot] !== pk) {
          slot = (slot + 1) & tableMask;
        }
        if (cellStamp[slot] !== stamp) {
          cellStamp[slot] = stamp;
          cellKey[slot] = pk;
          cellNext[i] = -1;
          cellHead[slot] = i;
        } else {
          cellNext[i] = cellHead[slot];
          cellHead[slot] = i;
        }
      }
    }

    let maxStep2 = 0;
    for (let i = 0; i < n; i++) {
      let sx = lr * fx[i];
      let sy = lr * fy[i];
      let sz = lr * fz[i];
      if (sx > 0.14) sx = 0.14;
      else if (sx < -0.14) sx = -0.14;
      if (sy > 0.14) sy = 0.14;
      else if (sy < -0.14) sy = -0.14;
      if (sz > 0.14) sz = 0.14;
      else if (sz < -0.14) sz = -0.14;
      px[i] += sx;
      py[i] += sy;
      pz[i] += sz;
      const s2 = sx * sx + sy * sy + sz * sz;
      if (s2 > maxStep2) maxStep2 = s2;
    }

    if (iter % 50 === 0 || iter === steps - 1) {
      logLines.push(
        `Step ${String(iter + 1).padStart(4)}: Strain Energy = ${(energy * 10).toFixed(4)} kcal/mol  (max |dr| = ${Math.sqrt(maxStep2).toFixed(5)} Å)`,
      );
    }
    if (maxStep2 < 1e-8) {
      logLines.push(`Converged at step ${iter + 1}.`);
      break;
    }
  }

  const elapsedSec = (performance.now() - start) / 1000;
  logLines.push(`Completed in ${elapsedSec.toFixed(3)} s.`);

  const outAtoms = molecule.atoms.map((a, i) => ({ ...a, x: px[i], y: py[i], z: pz[i] }));
  const finalMolecule: Molecule = { ...molecule, atoms: outAtoms, bonds };
  return {
    molecule: finalMolecule,
    log: logLines.join('\n'),
    results: {
      normalTermination: true,
      engineVersion: 'Client Mechanics (O(N) Typed-Array)',
      wallTimeSec: elapsedSec,
      energies: {
        'Mechanics Strain Energy': { value: Number((energy * 10).toFixed(4)), unit: 'kcal/mol' },
      },
      finalMolecule,
    },
  };
}
