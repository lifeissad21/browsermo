import type { Atom, Bond, Molecule, ScanOptions } from '../../shared/types';
import { resolveBonds } from './builder';
import { atomicNumber, getElement } from './elements';
import { measureAngle, measureDihedral, measureDistance } from './formats';

/*
 * Geometry editing used by the inline bond/angle/dihedral adjuster and by coordinate scans.
 *
 * Every operation is "fragment-aware": changing the a–b distance moves the whole part of the
 * molecule attached to b (found by walking bonds without crossing a–b), so substituents follow
 * the atom being moved. When a and b are in the same ring the fragment would include a, so
 * only the last atom moves.
 */

type Vec = [number, number, number];

const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec): Vec => {
  const l = norm(a);
  return l < 1e-12 ? [0, 0, 0] : scale(a, 1 / l);
};
const pos = (a: Atom): Vec => [a.x, a.y, a.z];

/** Rodrigues rotation of point p about the axis through `origin` along unit vector k. */
function rotateAbout(p: Vec, origin: Vec, k: Vec, angleRad: number): Vec {
  const v = sub(p, origin);
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const kv = cross(k, v);
  const kdv = dot(k, v);
  return add(origin, [
    v[0] * c + kv[0] * s + k[0] * kdv * (1 - c),
    v[1] * c + kv[1] * s + k[1] * kdv * (1 - c),
    v[2] * c + kv[2] * s + k[2] * kdv * (1 - c),
  ]);
}

function bondsOf(molecule: Molecule): Bond[] {
  return resolveBonds(molecule);
}

function adjacency(n: number, bonds: Bond[]): number[][] {
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const b of bonds) {
    if (b.a < 0 || b.b < 0 || b.a >= n || b.b >= n) continue;
    adj[b.a].push(b.b);
    adj[b.b].push(b.a);
  }
  return adj;
}

/**
 * Atoms reachable from `start` without stepping onto `blocked`. Returns null when the walk
 * reaches `blocked` some other way (a ring), so callers can fall back to moving one atom.
 */
export function fragmentFrom(molecule: Molecule, start: number, blocked: number): Set<number> | null {
  const adj = adjacency(molecule.atoms.length, bondsOf(molecule));
  const seen = new Set<number>([start]);
  const stack = [start];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const nb of adj[cur]) {
      if (cur === start && nb === blocked) continue;
      if (nb === blocked) return null;
      if (!seen.has(nb)) {
        seen.add(nb);
        stack.push(nb);
      }
    }
  }
  return seen;
}

function movingSet(molecule: Molecule, start: number, blocked: number): Set<number> {
  return fragmentFrom(molecule, start, blocked) ?? new Set([start]);
}

function withPositions(molecule: Molecule, moved: Map<number, Vec>): Molecule {
  return {
    ...molecule,
    atoms: molecule.atoms.map((a, i) => {
      const p = moved.get(i);
      return p ? { ...a, x: p[0], y: p[1], z: p[2] } : a;
    }),
  };
}

function checkIndices(molecule: Molecule, idx: number[]) {
  const n = molecule.atoms.length;
  if (new Set(idx).size !== idx.length || idx.some((i) => !Number.isInteger(i) || i < 0 || i >= n)) {
    throw new Error('Select distinct atoms that exist in the structure.');
  }
}

/** Sets the a–b distance (Å), moving b and everything attached to it along the bond. */
export function setBondDistance(molecule: Molecule, a: number, b: number, distance: number): Molecule {
  checkIndices(molecule, [a, b]);
  if (!(distance > 0.05)) throw new Error('Distance must be positive.');
  const pa = pos(molecule.atoms[a]);
  const dir = unit(sub(pos(molecule.atoms[b]), pa));
  const d: Vec = norm(dir) < 1e-9 ? [1, 0, 0] : dir;
  const current = measureDistance(molecule.atoms[a], molecule.atoms[b]);
  const shift = scale(d, distance - current);
  const moved = new Map<number, Vec>();
  for (const i of movingSet(molecule, b, a)) moved.set(i, add(pos(molecule.atoms[i]), shift));
  return withPositions(molecule, moved);
}

/** Sets the a–b–c angle (degrees), rotating c's side about an axis through b. */
export function setBondAngle(molecule: Molecule, a: number, b: number, c: number, angleDeg: number): Molecule {
  checkIndices(molecule, [a, b, c]);
  const current = measureAngle(molecule.atoms[a], molecule.atoms[b], molecule.atoms[c]);
  if (current === null) throw new Error('Angle is undefined for overlapping atoms.');
  const pb = pos(molecule.atoms[b]);
  const ba = sub(pos(molecule.atoms[a]), pb);
  const bc = sub(pos(molecule.atoms[c]), pb);
  let axis = unit(cross(ba, bc));
  if (norm(axis) < 1e-9) {
    // Linear: any perpendicular axis works
    axis = unit(cross(ba, Math.abs(ba[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
  }
  const delta = ((angleDeg - current) * Math.PI) / 180;
  const moved = new Map<number, Vec>();
  for (const i of movingSet(molecule, c, b)) {
    if (i === a || i === b) continue;
    moved.set(i, rotateAbout(pos(molecule.atoms[i]), pb, axis, delta));
  }
  return withPositions(molecule, moved);
}

/** Sets the a–b–c–d dihedral (degrees), twisting the c side about the b–c bond. */
export function setDihedralAngle(
  molecule: Molecule,
  a: number,
  b: number,
  c: number,
  d: number,
  angleDeg: number,
): Molecule {
  checkIndices(molecule, [a, b, c, d]);
  const current = measureDihedral(molecule.atoms[a], molecule.atoms[b], molecule.atoms[c], molecule.atoms[d]);
  if (current === null) throw new Error('Dihedral is undefined for these atoms.');
  const pb = pos(molecule.atoms[b]);
  const axis = unit(sub(pos(molecule.atoms[c]), pb));
  if (norm(axis) < 1e-9) throw new Error('Atoms b and c overlap.');
  // A right-handed rotation about b→c decreases the IUPAC dihedral, hence the minus sign
  const delta = (-(angleDeg - current) * Math.PI) / 180;
  // Prefer twisting everything on c's side; inside a ring only d (and what hangs off it) moves.
  let set = fragmentFrom(molecule, c, b);
  if (!set || set.has(a)) set = movingSet(molecule, d, c);
  const moved = new Map<number, Vec>();
  for (const i of set) {
    if (i === a || i === b || i === c) continue;
    moved.set(i, rotateAbout(pos(molecule.atoms[i]), pb, axis, delta));
  }
  return withPositions(molecule, moved);
}

/** Current value of the internal coordinate defined by 2, 3 or 4 atoms (Å or degrees). */
export function measureInternal(molecule: Molecule, idx: number[]): number | null {
  const at = idx.map((i) => molecule.atoms[i]);
  if (at.some((a) => !a)) return null;
  if (idx.length === 2) return measureDistance(at[0], at[1]);
  if (idx.length === 3) return measureAngle(at[0], at[1], at[2]);
  if (idx.length === 4) return measureDihedral(at[0], at[1], at[2], at[3]);
  return null;
}

/** Sets the internal coordinate defined by 2, 3 or 4 atoms. */
export function setInternal(molecule: Molecule, idx: number[], value: number): Molecule {
  if (idx.length === 2) return setBondDistance(molecule, idx[0], idx[1], value);
  if (idx.length === 3) return setBondAngle(molecule, idx[0], idx[1], idx[2], value);
  if (idx.length === 4) return setDihedralAngle(molecule, idx[0], idx[1], idx[2], idx[3], value);
  throw new Error('Select 2, 3 or 4 atoms.');
}

export function scanLabel(atoms: number[]): { label: string; unit: 'Å' | '°' } {
  const ids = atoms.map((i) => i + 1).join('–');
  if (atoms.length === 2) return { label: `Distance ${ids}`, unit: 'Å' };
  if (atoms.length === 3) return { label: `Angle ${ids}`, unit: '°' };
  return { label: `Dihedral ${ids}`, unit: '°' };
}

/** Coordinate values visited by a scan (inclusive of both ends). */
export function scanValues(scan: ScanOptions): number[] {
  const steps = Math.max(1, Math.min(200, Math.round(scan.steps)));
  return Array.from({ length: steps + 1 }, (_, i) => scan.start + ((scan.end - scan.start) * i) / steps);
}

/** Starting geometry for every point of a scan. */
export function generateScanGeometries(molecule: Molecule, scan: ScanOptions): { value: number; atoms: Atom[] }[] {
  if (![2, 3, 4].includes(scan.atoms.length)) throw new Error('A scan needs 2, 3 or 4 atoms.');
  return scanValues(scan).map((value) => ({ value, atoms: setInternal(molecule, scan.atoms, value).atoms }));
}

export interface SpinCheck {
  ok: boolean;
  electrons: number;
  message?: string;
}

/** Checks that charge and multiplicity are compatible with the electron count. */
export function validateSpinMultiplicity(molecule: Molecule): SpinCheck {
  let z = 0;
  for (const a of molecule.atoms) z += atomicNumber(a.element);
  const electrons = z - molecule.charge;
  if (molecule.atoms.length === 0) return { ok: true, electrons: 0 };
  if (electrons < 0) return { ok: false, electrons, message: `Charge ${molecule.charge} leaves a negative electron count.` };
  const unpaired = molecule.multiplicity - 1;
  if (unpaired < 0) return { ok: false, electrons, message: 'Multiplicity must be at least 1.' };
  if (unpaired > electrons) {
    return { ok: false, electrons, message: `Multiplicity ${molecule.multiplicity} needs more unpaired electrons than the ${electrons} available.` };
  }
  if (electrons % 2 !== unpaired % 2) {
    const suggestion = electrons % 2 === 0 ? 'singlet (1) or triplet (3)' : 'doublet (2) or quartet (4)';
    return {
      ok: false,
      electrons,
      message: `${electrons} electrons can't have multiplicity ${molecule.multiplicity}. Use a ${suggestion}, or change the charge.`,
    };
  }
  return { ok: true, electrons };
}

/** Removes atoms and renumbers the remaining bonds, keeping every bond between surviving atoms. */
export function deleteAtomsPreservingBonds(molecule: Molecule, indices: Iterable<number>): Molecule {
  const rem = new Set(indices);
  const indexMap = new Map<number, number>();
  const atoms: Atom[] = [];
  molecule.atoms.forEach((a, i) => {
    if (!rem.has(i)) {
      indexMap.set(i, atoms.length);
      atoms.push(a);
    }
  });
  const bonds = bondsOf(molecule)
    .filter((b) => indexMap.has(b.a) && indexMap.has(b.b))
    .map((b) => ({ ...b, a: indexMap.get(b.a)!, b: indexMap.get(b.b)! }));
  return { ...molecule, atoms, bonds };
}

// ---------------------------------------------------------------------------------------------
// Point-group detection
// ---------------------------------------------------------------------------------------------

type Mat = number[]; // row-major 3x3

function rotationMatrix(k: Vec, angle: number): Mat {
  const [x, y, z] = k;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y, t * x * y + s * z, t * y * y + c, t * y * z - s * x, t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}

function reflectionMatrix(n: Vec): Mat {
  const [x, y, z] = n;
  return [1 - 2 * x * x, -2 * x * y, -2 * x * z, -2 * x * y, 1 - 2 * y * y, -2 * y * z, -2 * x * z, -2 * y * z, 1 - 2 * z * z];
}

function mul(a: Mat, b: Mat): Mat {
  const r = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) r[i * 3 + j] += a[i * 3 + k] * b[k * 3 + j];
  return r;
}

/** Symmetric 3x3 eigenvectors by Jacobi rotation (enough for an inertia tensor). */
function eigenvectors3(a: Mat): Vec[] {
  const m = a.slice();
  let v: Mat = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = Math.abs(m[1]) + Math.abs(m[2]) + Math.abs(m[5]);
    if (off < 1e-12) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]] as const) {
      const apq = m[p * 3 + q];
      if (Math.abs(apq) < 1e-14) continue;
      const theta = (m[q * 3 + q] - m[p * 3 + p]) / (2 * apq);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1);
      const s = t * c;
      const j: Mat = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      j[p * 3 + p] = c;
      j[q * 3 + q] = c;
      j[p * 3 + q] = s;
      j[q * 3 + p] = -s;
      const jt: Mat = [j[0], j[3], j[6], j[1], j[4], j[7], j[2], j[5], j[8]];
      const next = mul(jt, mul(m, j));
      for (let i = 0; i < 9; i++) m[i] = next[i];
      v = mul(v, j);
      off = Math.abs(m[1]) + Math.abs(m[2]) + Math.abs(m[5]);
    }
  }
  return [
    [v[0], v[3], v[6]],
    [v[1], v[4], v[7]],
    [v[2], v[5], v[8]],
  ];
}

export interface PointGroupResult {
  pointGroup: string;
  /** Highest proper rotation order found (1 if none). */
  principalOrder: number;
  hasInversion: boolean;
  mirrorPlanes: number;
  /** Count of proper rotation axes of order ≥ 2, by order. */
  axes: Record<number, number>;
  /** Symmetry generator/group 3×3 matrices (row-major 9-element arrays) about the centre of mass. */
  operations: number[][];
}

const IDENTITY_MAT: Mat = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const INVERSION_MAT: Mat = [-1, 0, 0, 0, -1, 0, 0, 0, -1];

function matEqual(a: Mat, b: Mat, eps = 1e-6): boolean {
  for (let i = 0; i < 9; i++) {
    if (Math.abs(a[i] - b[i]) >= eps) return false;
  }
  return true;
}

function transpose3(m: Mat): Mat {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

function applyMat(m: Mat, v: Vec): Vec {
  return [
    m[0] * v[0] + m[1] * v[1] + m[2] * v[2],
    m[3] * v[0] + m[4] * v[1] + m[5] * v[2],
    m[6] * v[0] + m[7] * v[1] + m[8] * v[2],
  ];
}

/**
 * Generates the full finite point group by repeatedly multiplying 3×3 operations until closure.
 * Always includes the identity and caps the group at 120 operations (the order of Ih).
 */
export function closeGroup(ops: number[][]): number[][] {
  const group: number[][] = [IDENTITY_MAT.slice()];
  const addUnique = (m: number[]): boolean => {
    if (group.length >= 120) return false;
    for (let i = 0; i < group.length; i++) {
      if (matEqual(group[i], m, 1e-6)) return false;
    }
    group.push(m);
    return true;
  };
  for (const op of ops) {
    if (op.length === 9) addUnique(op.slice());
  }
  let idx = 0;
  while (idx < group.length && group.length < 120) {
    const a = group[idx];
    const limit = group.length;
    for (let j = 0; j < limit && group.length < 120; j++) {
      addUnique(mul(a, group[j]));
      addUnique(mul(group[j], a));
    }
    idx++;
  }
  return group;
}

/**
 * Detects the point group of a structure to within `tolerance` Å (default 0.1, the same loose
 * tolerance molecular editors use for nearly-symmetric hand-built structures).
 *
 * Atoms are sorted by (rarest element first, radial distance from COM) so orthogonal symmetry
 * tests check only the narrow same-element radial shell [shellStart, shellEnd) and fail on the
 * rarest element in O(1) without heap allocations.
 */
export function detectPointGroup(atoms: Atom[], tolerance = 0.1): PointGroupResult {
  const none = (pg: string, operations: number[][] = [IDENTITY_MAT.slice()]): PointGroupResult => ({
    pointGroup: pg,
    principalOrder: 1,
    hasInversion: false,
    mirrorPlanes: 0,
    axes: {},
    operations,
  });
  const n = atoms.length;
  if (n === 0) return none('C1');
  if (n === 1) return { ...none('Kh', [IDENTITY_MAT.slice(), INVERSION_MAT.slice()]), hasInversion: true };

  const masses = new Float64Array(n);
  let totalMass = 0;
  let comX = 0;
  let comY = 0;
  let comZ = 0;
  for (let i = 0; i < n; i++) {
    const a = atoms[i];
    const m = getElement(a.element).mass || 1;
    masses[i] = m;
    totalMass += m;
    comX += a.x * m;
    comY += a.y * m;
    comZ += a.z * m;
  }
  const invMass = 1 / totalMass;
  comX *= invMass;
  comY *= invMass;
  comZ *= invMass;

  // Map element symbols to integer IDs and count occurrences for rarest-first ordering
  const elemIdMap = new Map<string, number>();
  const elemCounts: number[] = [];
  const rawElId = new Int32Array(n);
  const rawX = new Float64Array(n);
  const rawY = new Float64Array(n);
  const rawZ = new Float64Array(n);
  const rawR = new Float64Array(n);

  let farIdx = 0;
  let farR = -1;
  for (let i = 0; i < n; i++) {
    const a = atoms[i];
    const x = a.x - comX;
    const y = a.y - comY;
    const z = a.z - comZ;
    const r = Math.sqrt(x * x + y * y + z * z);
    rawX[i] = x;
    rawY[i] = y;
    rawZ[i] = z;
    rawR[i] = r;
    if (r > farR) {
      farR = r;
      farIdx = i;
    }
    let eid = elemIdMap.get(a.element);
    if (eid === undefined) {
      eid = elemCounts.length;
      elemIdMap.set(a.element, eid);
      elemCounts.push(0);
    }
    rawElId[i] = eid;
    elemCounts[eid]++;
  }

  // Sort atom indices by (element frequency ascending, element id, radius ascending)
  const orderIdx = Array.from({ length: n }, (_, i) => i);
  orderIdx.sort((a, b) => {
    const ea = rawElId[a];
    const eb = rawElId[b];
    if (ea !== eb) {
      const dc = elemCounts[ea] - elemCounts[eb];
      return dc !== 0 ? dc : ea - eb;
    }
    return rawR[a] - rawR[b];
  });

  const sx = new Float64Array(n);
  const sy = new Float64Array(n);
  const sz = new Float64Array(n);
  const sr = new Float64Array(n);
  const sel = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const src = orderIdx[i];
    sx[i] = rawX[src];
    sy[i] = rawY[src];
    sz[i] = rawZ[src];
    sr[i] = rawR[src];
    sel[i] = rawElId[src];
  }

  // Precompute per-atom same-element radial shell bounds [shellStart[i], shellEnd[i]).
  // Any orthogonal symmetry operation preserves |p|, so |r_j - r_i| <= |p_j - q|_2 < sqrt(3)*tol < 2*tol.
  const shellTol = 2 * tolerance;
  const shellStart = new Int32Array(n);
  const shellEnd = new Int32Array(n);
  let gStart = 0;
  while (gStart < n) {
    const eid = sel[gStart];
    let gEnd = gStart + 1;
    while (gEnd < n && sel[gEnd] === eid) gEnd++;
    let lo = gStart;
    let hi = gStart;
    for (let i = gStart; i < gEnd; i++) {
      const ri = sr[i];
      while (lo < gEnd && ri - sr[lo] > shellTol) lo++;
      while (hi < gEnd && sr[hi] - ri <= shellTol) hi++;
      shellStart[i] = lo;
      shellEnd[i] = hi;
    }
    gStart = gEnd;
  }

  // Zero-allocation orthogonal symmetry test using the sorted radial shells
  const isSymmetry9 = (
    m0: number, m1: number, m2: number,
    m3: number, m4: number, m5: number,
    m6: number, m7: number, m8: number,
  ): boolean => {
    for (let i = 0; i < n; i++) {
      const x = sx[i];
      const y = sy[i];
      const z = sz[i];
      const qx = m0 * x + m1 * y + m2 * z;
      const qy = m3 * x + m4 * y + m5 * z;
      const qz = m6 * x + m7 * y + m8 * z;
      const lo = shellStart[i];
      const hi = shellEnd[i];
      let found = false;
      for (let j = lo; j < hi; j++) {
        if (
          Math.abs(sx[j] - qx) < tolerance &&
          Math.abs(sy[j] - qy) < tolerance &&
          Math.abs(sz[j] - qz) < tolerance
        ) {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  };

  const isRotation = (kx: number, ky: number, kz: number, angle: number): boolean => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const t = 1 - c;
    return isSymmetry9(
      t * kx * kx + c, t * kx * ky - s * kz, t * kx * kz + s * ky,
      t * kx * ky + s * kz, t * ky * ky + c, t * ky * kz - s * kx,
      t * kx * kz - s * ky, t * ky * kz + s * kx, t * kz * kz + c,
    );
  };

  const isReflection = (nx: number, ny: number, nz: number): boolean =>
    isSymmetry9(
      1 - 2 * nx * nx, -2 * nx * ny, -2 * nx * nz,
      -2 * nx * ny, 1 - 2 * ny * ny, -2 * ny * nz,
      -2 * nx * nz, -2 * ny * nz, 1 - 2 * nz * nz,
    );

  const hasInversion = isSymmetry9(-1, 0, 0, 0, -1, 0, 0, 0, -1);

  // Linear molecules: every atom on one line through the centre of mass
  if (farR > 1e-6) {
    const invFar = 1 / farR;
    const axX = rawX[farIdx] * invFar;
    const axY = rawY[farIdx] * invFar;
    const axZ = rawZ[farIdx] * invFar;
    const tolSq = tolerance * tolerance;
    let linear = true;
    for (let i = 0; i < n; i++) {
      const cx = sx[i] * axZ - sz[i] * axX;
      const cy = sy[i] * axX - sx[i] * axY;
      const cz = sz[i] * axY - sy[i] * axZ;
      if (cx * cx + cy * cy + cz * cz >= tolSq) {
        linear = false;
        break;
      }
    }
    if (linear) {
      const k: Vec = [axX, axY, axZ];
      const ref: Vec = Math.abs(axX) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      const u = unit(cross(k, ref));
      const v = unit(cross(k, u));
      const ops: number[][] = [IDENTITY_MAT.slice(), reflectionMatrix(u), reflectionMatrix(v)];
      if (hasInversion) ops.push(INVERSION_MAT.slice());
      return { ...none(hasInversion ? 'D∞h' : 'C∞v', ops), hasInversion, principalOrder: Infinity };
    }
  }

  // Candidate directions stored in flat upper-hemisphere arrays for fast deduplication
  const candX: number[] = [];
  const candY: number[] = [];
  const candZ: number[] = [];
  const addCand = (vx: number, vy: number, vz: number) => {
    const lenSq = vx * vx + vy * vy + vz * vz;
    if (lenSq < 1e-24) return;
    const inv = 1 / Math.sqrt(lenSq);
    let ux = vx * inv;
    let uy = vy * inv;
    let uz = vz * inv;
    // Canonicalize direction sign to upper hemisphere
    if (ux < -1e-9 || (ux <= 1e-9 && (uy < -1e-9 || (uy <= 1e-9 && uz < 0)))) {
      ux = -ux;
      uy = -uy;
      uz = -uz;
    }
    for (let k = 0; k < candX.length; k++) {
      const d = candX[k] * ux + candY[k] * uy + candZ[k] * uz;
      if (d > 0.9995 || d < -0.9995) return;
    }
    candX.push(ux);
    candY.push(uy);
    candZ.push(uz);
  };

  // Inertia tensor principal axes
  const inertia: Mat = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < n; i++) {
    const m = masses[i];
    const x = rawX[i];
    const y = rawY[i];
    const z = rawZ[i];
    inertia[0] += m * (y * y + z * z);
    inertia[4] += m * (x * x + z * z);
    inertia[8] += m * (x * x + y * y);
    inertia[1] -= m * x * y;
    inertia[2] -= m * x * z;
    inertia[5] -= m * y * z;
  }
  inertia[3] = inertia[1];
  inertia[6] = inertia[2];
  inertia[7] = inertia[5];
  for (const e of eigenvectors3(inertia)) addCand(e[0], e[1], e[2]);

  // Pair candidates (outer shells first for lower angular noise) then individual atom vectors
  const pairLimit = n <= 80 ? n : 80;
  for (let i = pairLimit - 1; i >= 0; i--) {
    const xi = sx[i];
    const yi = sy[i];
    const zi = sz[i];
    const hi = Math.min(shellEnd[i], pairLimit);
    for (let j = i + 1; j < hi; j++) {
      const xj = sx[j];
      const yj = sy[j];
      const zj = sz[j];
      addCand(xi + xj, yi + yj, zi + zj);
      addCand(xi - xj, yi - yj, zi - zj);
      if (n <= 30) {
        addCand(yi * zj - zi * yj, zi * xj - xi * zj, xi * yj - yi * xj);
      }
    }
  }
  for (let i = n - 1; i >= 0; i--) addCand(sx[i], sy[i], sz[i]);

  const axes: Record<number, number> = {};
  const axisOrder: { axis: Vec; order: number }[] = [];
  const planes: Vec[] = [];
  const TWO_PI = 2 * Math.PI;
  for (let c = 0; c < candX.length; c++) {
    const axX = candX[c];
    const axY = candY[c];
    const axZ = candZ[c];
    let best = 1;
    for (let ord = 8; ord >= 2; ord--) {
      if (isRotation(axX, axY, axZ, TWO_PI / ord)) {
        best = ord;
        break;
      }
    }
    if (best > 1) {
      const vec: Vec = [axX, axY, axZ];
      const existing = axisOrder.find((a) => Math.abs(dot(a.axis, vec)) > 0.95);
      if (existing) {
        if (best > existing.order) {
          existing.axis = vec;
          existing.order = best;
        }
      } else {
        axisOrder.push({ axis: vec, order: best });
      }
    }
    if (isReflection(axX, axY, axZ)) {
      const nVec: Vec = [axX, axY, axZ];
      if (!planes.some((p) => Math.abs(dot(p, nVec)) > 0.95)) {
        planes.push(nVec);
      }
    }
  }
  for (const a of axisOrder) {
    for (let o = 2; o <= a.order; o++) if (a.order % o === 0) axes[o] = (axes[o] ?? 0) + 1;
  }

  /** Orthogonalizes vector `v` against unit vector `k` so generators close without angle drift. */
  const orthoTo = (v: Vec, kVec: Vec): Vec => unit(sub(v, scale(kVec, dot(v, kVec))));

  const result = (pg: string, principalOrder: number, operations: number[][]): PointGroupResult => ({
    pointGroup: pg,
    principalOrder,
    hasInversion,
    mirrorPlanes: planes.length,
    axes,
    operations,
  });

  const highAxes = axisOrder.filter((a) => a.order >= 3);
  if (highAxes.length >= 2) {
    if (axisOrder.some((a) => a.order === 5)) {
      const c5s = axisOrder.filter((a) => a.order === 5);
      const ops: number[][] = [IDENTITY_MAT.slice()];
      if (c5s.length >= 1) ops.push(rotationMatrix(c5s[0].axis, TWO_PI / 5));
      if (c5s.length >= 2) ops.push(rotationMatrix(c5s[1].axis, TWO_PI / 5));
      if (hasInversion) ops.push(INVERSION_MAT.slice());
      return result(hasInversion ? 'Ih' : 'I', 5, ops);
    }
    if (axisOrder.some((a) => a.order === 4)) {
      const c4s = axisOrder.filter((a) => a.order === 4);
      const e1 = c4s[0].axis;
      const e2Raw = c4s.find((a) => Math.abs(dot(a.axis, e1)) < 0.2)?.axis;
      const ops: number[][] = [IDENTITY_MAT.slice(), rotationMatrix(e1, Math.PI / 2)];
      if (e2Raw) ops.push(rotationMatrix(orthoTo(e2Raw, e1), Math.PI / 2));
      if (hasInversion) ops.push(INVERSION_MAT.slice());
      return result(hasInversion ? 'Oh' : 'O', 4, ops);
    }
    // Tetrahedral (T, Td, Th): build exact orthonormal C2 frame {e1, e2, e3}
    const c2s = axisOrder.filter((a) => a.order % 2 === 0);
    const ops: number[][] = [IDENTITY_MAT.slice()];
    if (c2s.length >= 2) {
      const e1 = c2s[0].axis;
      const e2Cand = c2s.find((a) => Math.abs(dot(a.axis, e1)) < 0.2)?.axis;
      if (e2Cand) {
        const e2 = orthoTo(e2Cand, e1);
        const e3 = unit(cross(e1, e2));
        // Cyclic permutation (e1 -> e2 -> e3 -> e1) is an exact C3 along (e1+e2+e3)
        const c3Axis = unit(add(add(e1, e2), e3));
        ops.push(rotationMatrix(e1, Math.PI), rotationMatrix(e2, Math.PI), rotationMatrix(c3Axis, TWO_PI / 3));
        if (hasInversion) {
          ops.push(INVERSION_MAT.slice());
        } else if (planes.length > 0) {
          // Exact Td dihedral mirror plane normal: (e1 - e2) / sqrt(2) or (e1 + e2) / sqrt(2)
          const n1 = unit(sub(e1, e2));
          const n2 = unit(add(e1, e2));
          ops.push(isReflection(n1[0], n1[1], n1[2]) ? reflectionMatrix(n1) : reflectionMatrix(n2));
        }
      }
    }
    if (ops.length === 1) {
      ops.push(rotationMatrix(highAxes[0].axis, TWO_PI / 3), rotationMatrix(highAxes[1].axis, TWO_PI / 3));
      if (hasInversion) ops.push(INVERSION_MAT.slice());
      else if (planes.length > 0) ops.push(reflectionMatrix(planes[0]));
    }
    if (hasInversion) return result('Th', 3, ops);
    return result(planes.length > 0 ? 'Td' : 'T', 3, ops);
  }

  if (axisOrder.length === 0) {
    if (planes.length > 0) return result('Cs', 1, [IDENTITY_MAT.slice(), reflectionMatrix(planes[0])]);
    if (hasInversion) return result('Ci', 1, [IDENTITY_MAT.slice(), INVERSION_MAT.slice()]);
    return result('C1', 1, [IDENTITY_MAT.slice()]);
  }

  const principal = axisOrder.reduce((b, a) => (a.order > b.order ? a : b));
  // With several C2 axes (D2 family), prefer one that has perpendicular C2s, which they all do.
  const nOrd = principal.order;
  const k = principal.axis;
  const perpC2 = axisOrder.filter((a) => a !== principal && a.order % 2 === 0 && Math.abs(dot(a.axis, k)) < 0.06);
  const sigmaH = planes.some((p) => Math.abs(Math.abs(dot(p, k)) - 1) < 0.06);
  const sigmaV = planes.filter((p) => Math.abs(dot(p, k)) < 0.06);

  const cnOp = rotationMatrix(k, TWO_PI / nOrd);
  if (perpC2.length > 0) {
    const u = orthoTo(perpC2[0].axis, k);
    const c2PerpOp = rotationMatrix(u, Math.PI);
    if (sigmaH) {
      return result(`D${nOrd}h`, nOrd, [IDENTITY_MAT.slice(), cnOp, c2PerpOp, reflectionMatrix(k)]);
    }
    if (sigmaV.length > 0) {
      // Exact dihedral mirror bisects adjacent C2 axes: rotate u by pi/(2n) around k
      const v = unit(cross(k, u));
      const ang = Math.PI / (2 * nOrd);
      const nDihed = unit(add(scale(u, Math.cos(ang)), scale(v, Math.sin(ang))));
      const nDihedAlt = unit(add(scale(u, Math.cos(-ang)), scale(v, Math.sin(-ang))));
      const dRefl = isReflection(nDihed[0], nDihed[1], nDihed[2])
        ? reflectionMatrix(nDihed)
        : isReflection(nDihedAlt[0], nDihedAlt[1], nDihedAlt[2])
          ? reflectionMatrix(nDihedAlt)
          : reflectionMatrix(orthoTo(sigmaV[0], k));
      return result(`D${nOrd}d`, nOrd, [IDENTITY_MAT.slice(), cnOp, c2PerpOp, dRefl]);
    }
    return result(`D${nOrd}`, nOrd, [IDENTITY_MAT.slice(), cnOp, c2PerpOp]);
  }
  if (sigmaH) {
    return result(`C${nOrd}h`, nOrd, [IDENTITY_MAT.slice(), cnOp, reflectionMatrix(k)]);
  }
  if (sigmaV.length > 0) {
    const nPlane = orthoTo(sigmaV[0], k);
    return result(`C${nOrd}v`, nOrd, [IDENTITY_MAT.slice(), cnOp, reflectionMatrix(nPlane)]);
  }
  const s2n = mul(reflectionMatrix(k), rotationMatrix(k, Math.PI / nOrd));
  if (isSymmetry9(s2n[0], s2n[1], s2n[2], s2n[3], s2n[4], s2n[5], s2n[6], s2n[7], s2n[8])) {
    return result(`S${2 * nOrd}`, nOrd, [IDENTITY_MAT.slice(), s2n]);
  }
  return result(`C${nOrd}`, nOrd, [IDENTITY_MAT.slice(), cnOp]);
}

export interface SymmetrizeResult {
  molecule: Molecule;
  pointGroup: string;
  maxDisplacement: number;
}

/**
 * Snaps a molecule onto the exact point group detected within `tolerance` Å.
 * Runs two symmetrisation passes so the second pass absorbs any rounding error.
 */
export function symmetrize(molecule: Molecule, tolerance = 0.1): SymmetrizeResult {
  const n = molecule.atoms.length;
  if (n <= 1) {
    const pg = detectPointGroup(molecule.atoms, tolerance).pointGroup;
    return {
      molecule: { ...molecule, atoms: molecule.atoms.map((a) => ({ ...a })) },
      pointGroup: pg,
      maxDisplacement: 0,
    };
  }

  const origPositions: Vec[] = molecule.atoms.map((a) => [a.x, a.y, a.z]);

  const runPass = (atoms: Atom[], tol: number): { atoms: Atom[]; pointGroup: string } => {
    const pg = detectPointGroup(atoms, tol);
    if (pg.pointGroup === 'C1' || pg.operations.length <= 1) {
      return { atoms: atoms.map((a) => ({ ...a })), pointGroup: pg.pointGroup };
    }
    const group = closeGroup(pg.operations);

    // Centre of mass
    let totalMass = 0;
    let comX = 0;
    let comY = 0;
    let comZ = 0;
    for (let i = 0; i < n; i++) {
      const m = getElement(atoms[i].element).mass || 1;
      totalMass += m;
      comX += atoms[i].x * m;
      comY += atoms[i].y * m;
      comZ += atoms[i].z * m;
    }
    comX /= totalMass;
    comY /= totalMass;
    comZ /= totalMass;

    const rel: Vec[] = atoms.map((a) => [a.x - comX, a.y - comY, a.z - comZ]);
    const accum: Vec[] = Array.from({ length: n }, () => [0, 0, 0]);
    const maxMatchDist = Math.max(tol * 3.5, 0.5);

    for (const g of group) {
      const gInv = transpose3(g);
      const used = new Uint8Array(n);
      const perm = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const mapped = applyMat(g, rel[i]);
        let bestJ = -1;
        let bestDist = Infinity;
        for (let j = 0; j < n; j++) {
          if (atoms[j].element !== atoms[i].element) continue;
          const d = norm(sub(rel[j], mapped));
          if (d < bestDist) {
            bestDist = d;
            bestJ = j;
          }
        }
        if (bestJ === -1 || bestDist > maxMatchDist || used[bestJ]) {
          throw new Error(
            `Symmetrization failed: atom ${i + 1} (${atoms[i].element}) could not be matched uniquely under ${pg.pointGroup}.`,
          );
        }
        used[bestJ] = 1;
        perm[i] = bestJ;
      }

      for (let i = 0; i < n; i++) {
        const pulled = applyMat(gInv, rel[perm[i]]);
        accum[i][0] += pulled[0];
        accum[i][1] += pulled[1];
        accum[i][2] += pulled[2];
      }
    }

    const invG = 1 / group.length;
    const nextAtoms = atoms.map((a, i) => ({
      ...a,
      x: comX + accum[i][0] * invG,
      y: comY + accum[i][1] * invG,
      z: comZ + accum[i][2] * invG,
    }));
    return { atoms: nextAtoms, pointGroup: pg.pointGroup };
  };

  const pass1 = runPass(molecule.atoms, tolerance);
  const pass2 = pass1.pointGroup === 'C1' ? pass1 : runPass(pass1.atoms, Math.max(tolerance, 0.05));

  let maxDisplacement = 0;
  for (let i = 0; i < n; i++) {
    const d = norm(sub([pass2.atoms[i].x, pass2.atoms[i].y, pass2.atoms[i].z], origPositions[i]));
    if (d > maxDisplacement) maxDisplacement = d;
  }

  return {
    molecule: { ...molecule, atoms: pass2.atoms },
    pointGroup: pass2.pointGroup,
    maxDisplacement,
  };
}

export interface OniomLinkAtom {
  /** 0-based index of the low/medium-layer atom carrying the link atom. */
  lowAtom: number;
  /** 0-based index of the bonded high-layer partner atom. */
  highPartner: number;
  /** Element used to cap the dangling valence (default H). */
  linkElement: string;
}

/**
 * Finds bonds crossing the ONIOM / QM-MM boundary between a high-layer (`H`) atom and a
 * non-high-layer (`L`, `M`, or unassigned) atom, returning the link-atom assignments needed by Gaussian.
 */
export function detectOniomLinkAtoms(molecule: Molecule): OniomLinkAtom[] {
  const atoms = molecule.atoms;
  const hasHigh = atoms.some((a) => a.layer === 'H');
  if (!hasHigh) return [];
  const bonds = resolveBonds(molecule);
  const seenLow = new Set<number>();
  const links: OniomLinkAtom[] = [];
  for (const b of bonds) {
    const la = atoms[b.a]?.layer ?? 'L';
    const lb = atoms[b.b]?.layer ?? 'L';
    if (la === 'H' && lb !== 'H' && !seenLow.has(b.b)) {
      seenLow.add(b.b);
      links.push({ lowAtom: b.b, highPartner: b.a, linkElement: 'H' });
    } else if (lb === 'H' && la !== 'H' && !seenLow.has(b.a)) {
      seenLow.add(b.a);
      links.push({ lowAtom: b.a, highPartner: b.b, linkElement: 'H' });
    }
  }
  return links;
}
