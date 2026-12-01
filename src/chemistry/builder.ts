import type { Atom, Bond, Molecule } from '../../shared/types';
import { getElement } from './elements';
import { inferBonds } from './formats';

const DEFAULT_VALENCE: Record<string, number> = {
  H: 1,
  B: 3,
  C: 4,
  N: 3,
  O: 2,
  F: 1,
  Si: 4,
  P: 3,
  S: 2,
  Cl: 1,
  Br: 1,
  I: 1,
};

// Bond lists are cached per atoms/bonds array. Molecules are treated as immutable
// (every edit produces new arrays), so the canvas, pickers and builders that call
// resolveBonds repeatedly for the same structure don't re-run bond perception.
// Callers must not mutate the returned array.
const inferredBondCache = new WeakMap<Atom[], Bond[]>();
const explicitBondCache = new WeakMap<Bond[], { n: number; bonds: Bond[] }>();

export function resolveBonds(molecule: Molecule): Bond[] {
  const n = molecule.atoms.length;
  if (molecule.bonds !== undefined) {
    const hit = explicitBondCache.get(molecule.bonds);
    if (hit && hit.n === n) return hit.bonds;
    const bonds = molecule.bonds.filter((b) => b.a >= 0 && b.b >= 0 && b.a < n && b.b < n && b.a !== b.b);
    explicitBondCache.set(molecule.bonds, { n, bonds });
    return bonds;
  }
  if (molecule.lattice) {
    return inferBonds(molecule.atoms, molecule.lattice);
  }
  let bonds = inferredBondCache.get(molecule.atoms);
  if (!bonds) {
    bonds = inferBonds(molecule.atoms);
    inferredBondCache.set(molecule.atoms, bonds);
  }
  return bonds;
}

export function idealBondLength(elA: string, elB: string, order: 1 | 2 | 3 = 1): number {
  const sum = getElement(elA).radius + getElement(elB).radius;
  const factor = order === 3 ? 0.8 : order === 2 ? 0.88 : 1.0;
  return Math.max(0.74, sum * factor);
}

export function centerMolecule(molecule: Molecule): Molecule {
  if (molecule.atoms.length === 0) return molecule;
  let cx = 0, cy = 0, cz = 0;
  for (const a of molecule.atoms) {
    cx += a.x;
    cy += a.y;
    cz += a.z;
  }
  cx /= molecule.atoms.length;
  cy /= molecule.atoms.length;
  cz /= molecule.atoms.length;
  return {
    ...molecule,
    atoms: molecule.atoms.map((a) => ({ ...a, x: a.x - cx, y: a.y - cy, z: a.z - cz })),
  };
}

function normalize(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z);
  if (len < 1e-8) return [0, 0, 1];
  return [x / len, y / len, z / len];
}

function cross(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/**
 * Computes candidate 3D unit vectors for adding `needed` hydrogens to an atom
 * given existing neighbor unit vectors `existing` and highest bond order `maxBondOrder`.
 */
function candidateDirections(
  existing: [number, number, number][],
  needed: number,
  maxBondOrder: 1 | 2 | 3 = 1,
): [number, number, number][] {
  const dirs: [number, number, number][] = [];

  // Orthonormal basis perpendicular to unit vector u
  const basisFor = (u: [number, number, number]) => {
    const ref: [number, number, number] = Math.abs(u[2]) < 0.85 ? [0, 0, 1] : [1, 0, 0];
    const v = normalize(...cross(u, ref));
    const w = normalize(...cross(u, v));
    return { v, w };
  };

  if (existing.length === 0) {
    const tet: [number, number, number][] = [
      normalize(1, 1, 1),
      normalize(-1, -1, 1),
      normalize(-1, 1, -1),
      normalize(1, -1, -1),
    ];
    return tet.slice(0, needed);
  }

  if (existing.length === 1) {
    const u = existing[0];
    const { v, w } = basisFor(u);
    if (needed === 1) {
      if (maxBondOrder === 3) {
        // sp linear (e.g. C#C-H)
        dirs.push(normalize(-u[0], -u[1], -u[2]));
      } else if (maxBondOrder === 2) {
        // sp2 120 deg (e.g. C=N-H)
        dirs.push(normalize(-u[0] * 0.5 + v[0] * 0.866, -u[1] * 0.5 + v[1] * 0.866, -u[2] * 0.5 + v[2] * 0.866));
      } else {
        // Bent / tetrahedral (e.g. R-O-H at ~109 deg)
        dirs.push(normalize(-u[0] * 0.333 + v[0] * 0.943, -u[1] * 0.333 + v[1] * 0.943, -u[2] * 0.333 + v[2] * 0.943));
      }
    } else if (needed === 2) {
      if (maxBondOrder === 2) {
        // sp2 trigonal planar (e.g. C=CH2, H2C=O): 120 deg in one plane
        for (const sign of [1, -1]) {
          dirs.push(
            normalize(
              -u[0] * 0.5 + sign * v[0] * 0.866,
              -u[1] * 0.5 + sign * v[1] * 0.866,
              -u[2] * 0.5 + sign * v[2] * 0.866,
            ),
          );
        }
      } else {
        // sp3 pyramidal / bent (e.g. R-NH2)
        for (const sign of [1, -1]) {
          const ang = (sign * Math.PI) / 3;
          const c = Math.cos(ang), s = Math.sin(ang);
          dirs.push(
            normalize(
              -u[0] * 0.333 + (v[0] * c + w[0] * s) * 0.943,
              -u[1] * 0.333 + (v[1] * c + w[1] * s) * 0.943,
              -u[2] * 0.333 + (v[2] * c + w[2] * s) * 0.943,
            ),
          );
        }
      }
    } else {
      // 3 hydrogens (methyl CH3) at tetrahedral cone around -u
      for (let k = 0; k < needed; k++) {
        const phi = (k * 2 * Math.PI) / needed;
        const c = Math.cos(phi), s = Math.sin(phi);
        dirs.push(
          normalize(
            -u[0] * 0.333 + (v[0] * c + w[0] * s) * 0.943,
            -u[1] * 0.333 + (v[1] * c + w[1] * s) * 0.943,
            -u[2] * 0.333 + (v[2] * c + w[2] * s) * 0.943,
          ),
        );
      }
    }
    return dirs;
  }

  if (existing.length === 2) {
    const [u1, u2] = existing;
    const sumX = -(u1[0] + u2[0]);
    const sumY = -(u1[1] + u2[1]);
    const sumZ = -(u1[2] + u2[2]);
    const sumLen = Math.hypot(sumX, sumY, sumZ);

    let bisector: [number, number, number];
    let normal: [number, number, number];
    if (sumLen < 0.05) {
      // Nearly collinear existing bonds: build orthogonal basis from u1
      const { v, w } = basisFor(u1);
      bisector = v;
      normal = w;
    } else {
      bisector = [sumX / sumLen, sumY / sumLen, sumZ / sumLen];
      const cr = cross(u1, u2);
      const crLen = Math.hypot(cr[0], cr[1], cr[2]);
      normal = crLen < 1e-5 ? basisFor(u1).w : [cr[0] / crLen, cr[1] / crLen, cr[2] / crLen];
    }

    if (needed === 1) {
      dirs.push(bisector);
    } else {
      for (const sign of [1, -1]) {
        dirs.push(
          normalize(
            bisector[0] * 0.58 + sign * normal[0] * 0.815,
            bisector[1] * 0.58 + sign * normal[1] * 0.815,
            bisector[2] * 0.58 + sign * normal[2] * 0.815,
          ),
        );
      }
    }
    return dirs;
  }

  // 3+ existing neighbors: place opposite the average vector, or along plane normal if coplanar
  let sx = 0, sy = 0, sz = 0;
  for (const u of existing) {
    sx += u[0];
    sy += u[1];
    sz += u[2];
  }
  if (Math.hypot(sx, sy, sz) < 0.15 && existing.length >= 3) {
    const e1: [number, number, number] = [
      existing[1][0] - existing[0][0],
      existing[1][1] - existing[0][1],
      existing[1][2] - existing[0][2],
    ];
    const e2: [number, number, number] = [
      existing[2][0] - existing[0][0],
      existing[2][1] - existing[0][1],
      existing[2][2] - existing[0][2],
    ];
    dirs.push(normalize(...cross(e1, e2)));
  } else {
    dirs.push(normalize(-sx, -sy, -sz));
  }
  return dirs.slice(0, needed);
}

export function addHydrogens(molecule: Molecule): Molecule {
  const atoms: Atom[] = molecule.atoms.map((a) => ({ ...a }));
  const bonds: Bond[] = resolveBonds(molecule).map((b) => ({ ...b }));

  // Pre-build O(M) adjacency list so hydrogen saturation is O(N + M) instead of O(N * M).
  const originalCount = atoms.length;
  const adj: { to: number; order: 1 | 2 | 3 }[][] = Array.from({ length: originalCount }, () => []);
  for (let k = 0; k < bonds.length; k++) {
    const b = bonds[k];
    if (b.a < originalCount && b.b < originalCount) {
      adj[b.a].push({ to: b.b, order: b.order });
      adj[b.b].push({ to: b.a, order: b.order });
    }
  }

  for (let i = 0; i < originalCount; i++) {
    const atom = atoms[i];
    const targetValence = DEFAULT_VALENCE[atom.element];
    if (!targetValence || atom.element === 'H') continue;

    let usedValence = 0;
    let maxOrder: 1 | 2 | 3 = 1;
    const neighbors = adj[i];
    const neighborDirs: [number, number, number][] = [];
    for (let k = 0; k < neighbors.length; k++) {
      const nb = neighbors[k];
      usedValence += nb.order;
      if (nb.order > maxOrder) maxOrder = nb.order;
      const other = atoms[nb.to];
      if (other) {
        neighborDirs.push(normalize(other.x - atom.x, other.y - atom.y, other.z - atom.z));
      }
    }

    const needed = Math.max(0, targetValence - usedValence);
    if (needed === 0) continue;

    const bondLen = idealBondLength(atom.element, 'H', 1);
    const dirs = candidateDirections(neighborDirs, needed, maxOrder);
    for (const d of dirs) {
      const hIdx = atoms.length;
      atoms.push({
        element: 'H',
        x: atom.x + d[0] * bondLen,
        y: atom.y + d[1] * bondLen,
        z: atom.z + d[2] * bondLen,
      });
      bonds.push({ a: i, b: hIdx, order: 1 });
    }
  }

  return { ...molecule, atoms, bonds };
}

/** Removes every hydrogen atom and remaps the remaining bonds. */
export function removeHydrogens(molecule: Molecule): Molecule {
  const bonds = resolveBonds(molecule);
  const newIndex = new Int32Array(molecule.atoms.length).fill(-1);
  const atoms: Atom[] = [];
  molecule.atoms.forEach((a, i) => {
    if (a.element !== 'H') {
      newIndex[i] = atoms.length;
      atoms.push(a);
    }
  });
  const kept: Bond[] = [];
  for (const b of bonds) {
    const a = newIndex[b.a];
    const c = newIndex[b.b];
    if (a >= 0 && c >= 0) kept.push({ a, b: c, order: b.order });
  }
  return { ...molecule, atoms, bonds: kept };
}

/** Discards stored bonds and re-perceives connectivity from interatomic distances. */
export function regenerateBonds(molecule: Molecule): Molecule {
  return { ...molecule, atoms: molecule.atoms.slice(), bonds: inferBonds(molecule.atoms) };
}
