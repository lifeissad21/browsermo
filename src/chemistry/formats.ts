import type { Atom, Bond, Lattice, Molecule } from '../../shared/types';
import { getElement } from './elements';

export function parseXyz(text: string): Molecule {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const trimmedFirst = lines[0]?.trim() ?? '';
  const count = Number.parseInt(trimmedFirst, 10);
  if (!Number.isInteger(count) || count <= 0 || count > 50_000 || lines.length < count + 2) {
    throw new Error('Invalid XYZ format: expected atom count, comment line, and coordinate rows.');
  }
  const title = lines[1]?.trim() || 'Imported XYZ';
  const atoms: Atom[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const parts = (lines[i + 2] ?? '').trim().split(/\s+/);
    if (parts.length < 4) {
      throw new Error(`Invalid XYZ coordinate on line ${i + 3}.`);
    }
    const elem = getElement(parts[0]).symbol;
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    const z = Number(parts[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new Error(`Non-numeric coordinate on line ${i + 3}.`);
    }
    atoms[i] = { element: elem, x, y, z };
  }
  return { title, atoms, charge: 0, multiplicity: 1 };
}

export function toXyz(molecule: Molecule): string {
  const comment = (molecule.title || 'BrowserMO').replace(/[\r\n]+/g, ' ');
  const parts: string[] = [`${molecule.atoms.length}\n${comment}`];
  for (let i = 0; i < molecule.atoms.length; i++) {
    const a = molecule.atoms[i];
    parts.push(`${a.element.padEnd(2)} ${a.x.toFixed(6).padStart(12)} ${a.y.toFixed(6).padStart(12)} ${a.z.toFixed(6).padStart(12)}`);
  }
  return parts.join('\n') + '\n';
}

export function parseMolBlock(molText: string): Molecule {
  const lines = molText.replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 5) throw new Error('Invalid MOL/SDF block.');
  const title = lines[0]?.trim() || 'Imported MOL';
  const countsLine = lines[3] ?? '';
  const atomCount = Number.parseInt(countsLine.slice(0, 3).trim(), 10);
  const bondCount = Number.parseInt(countsLine.slice(3, 6).trim(), 10);
  if (!Number.isInteger(atomCount) || atomCount <= 0) {
    throw new Error('Could not parse atom count from MOL block (V2000).');
  }
  const atoms: Atom[] = new Array(atomCount);
  for (let i = 0; i < atomCount; i++) {
    const line = lines[4 + i] ?? '';
    const x = Number.parseFloat(line.slice(0, 10));
    const y = Number.parseFloat(line.slice(10, 20));
    const z = Number.parseFloat(line.slice(20, 30));
    const elem = line.slice(31, 34).trim();
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !elem) {
      throw new Error(`Malformed atom line ${i + 1} in MOL block.`);
    }
    atoms[i] = { element: getElement(elem).symbol, x, y, z };
  }

  const bonds: Bond[] = [];
  if (Number.isInteger(bondCount) && bondCount > 0) {
    for (let i = 0; i < bondCount; i++) {
      const line = lines[4 + atomCount + i] ?? '';
      const a = Number.parseInt(line.slice(0, 3).trim(), 10) - 1;
      const b = Number.parseInt(line.slice(3, 6).trim(), 10) - 1;
      const rawOrder = Number.parseInt(line.slice(6, 9).trim(), 10);
      const order: 1 | 2 | 3 = rawOrder === 2 ? 2 : rawOrder === 3 ? 3 : 1;
      if (a >= 0 && b >= 0 && a < atoms.length && b < atoms.length) {
        bonds.push({ a, b, order });
      }
    }
  }

  // Formal charges: "M  CHG  n  aaa vvv ..." property lines (V2000), which override the
  // older per-atom charge column.
  let chargeFromProps = false;
  for (let i = 4 + atomCount + (Number.isInteger(bondCount) ? bondCount : 0); i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('M  END')) break;
    if (!line.startsWith('M  CHG')) continue;
    const parts = line.slice(6).trim().split(/\s+/).map(Number);
    const count = parts[0];
    if (!chargeFromProps) {
      for (const a of atoms) delete a.formalCharge;
      chargeFromProps = true;
    }
    for (let k = 0; k < count; k++) {
      const idx = parts[1 + k * 2] - 1;
      const q = parts[2 + k * 2];
      if (atoms[idx] && Number.isFinite(q) && q !== 0) atoms[idx].formalCharge = q;
    }
  }
  if (!chargeFromProps) {
    // Atom-block charge column: 1=+3, 2=+2, 3=+1, 5=-1, 6=-2, 7=-3
    const CHG_CODE: Record<number, number> = { 1: 3, 2: 2, 3: 1, 5: -1, 6: -2, 7: -3 };
    for (let i = 0; i < atomCount; i++) {
      const code = Number.parseInt((lines[4 + i] ?? '').slice(36, 39).trim(), 10);
      if (CHG_CODE[code]) atoms[i].formalCharge = CHG_CODE[code];
    }
  }
  const totalCharge = atoms.reduce((sum, a) => sum + (a.formalCharge ?? 0), 0);

  return { title, atoms, bonds: bonds.length > 0 ? bonds : undefined, charge: totalCharge, multiplicity: 1 };
}

export function toMolBlock(molecule: Molecule): string {
  const bonds = molecule.bonds !== undefined ? molecule.bonds : inferBonds(molecule.atoms);
  const title = (molecule.title || 'BrowserMO').slice(0, 80);
  const lines: string[] = [
    title,
    '  BrowserMO3D',
    '',
    `${String(molecule.atoms.length).padStart(3)}${String(bonds.length).padStart(3)}  0  0  0  0  0  0  0  0999 V2000`,
  ];

  for (const a of molecule.atoms) {
    lines.push(
      `${a.x.toFixed(4).padStart(10)}${a.y.toFixed(4).padStart(10)}${a.z.toFixed(4).padStart(10)} ${a.element.padEnd(3)} 0  0  0  0  0  0  0  0  0  0  0  0`,
    );
  }
  for (const b of bonds) {
    lines.push(`${String(b.a + 1).padStart(3)}${String(b.b + 1).padStart(3)}${String(b.order).padStart(3)}  0  0  0  0`);
  }
  const charged = molecule.atoms
    .map((a, i) => ({ i, q: a.formalCharge ?? 0 }))
    .filter((c) => c.q !== 0);
  // At most 8 entries per M  CHG line
  for (let k = 0; k < charged.length; k += 8) {
    const chunk = charged.slice(k, k + 8);
    lines.push(
      `M  CHG${String(chunk.length).padStart(3)}${chunk.map((c) => `${String(c.i + 1).padStart(4)}${String(c.q).padStart(4)}`).join('')}`,
    );
  }
  lines.push('M  END');
  return lines.join('\n') + '\n';
}

/**
 * O(N) Spatial Hash Grid bond perception.
 * Uses integer-packed 3D cell keys and squared distance comparisons (zero sqrt in hot loop).
 */
/** Converts lattice vectors (Å) to crystallographic parameters (a, b, c in Å; alpha, beta, gamma in degrees). */
export function latticeParametersFromVectors(lat: Lattice): {
  a: number;
  b: number;
  c: number;
  alpha: number;
  beta: number;
  gamma: number;
} {
  const len = (v: [number, number, number]) => Math.hypot(v[0], v[1], v[2]);
  const dot3 = (u: [number, number, number], v: [number, number, number]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  const a = len(lat.a);
  const b = len(lat.b);
  const c = len(lat.c);
  const ang = (u: [number, number, number], v: [number, number, number], lu: number, lv: number) => {
    const denom = lu * lv;
    if (denom < 1e-12) return 90;
    return (Math.acos(Math.max(-1, Math.min(1, dot3(u, v) / denom))) * 180) / Math.PI;
  };
  return {
    a,
    b,
    c,
    alpha: ang(lat.b, lat.c, b, c),
    beta: ang(lat.a, lat.c, a, c),
    gamma: ang(lat.a, lat.b, a, b),
  };
}

/** Builds Cartesian lattice vectors (a along +x, b in xy plane) from cell parameters (Å, degrees). */
export function latticeVectorsFromParameters(
  a: number,
  b: number,
  c: number,
  alphaDeg: number,
  betaDeg: number,
  gammaDeg: number,
  pbc: [boolean, boolean, boolean] = [true, true, true],
): Lattice {
  const al = (alphaDeg * Math.PI) / 180;
  const be = (betaDeg * Math.PI) / 180;
  const ga = (gammaDeg * Math.PI) / 180;
  const sinGa = Math.sin(ga);
  const cx = c * Math.cos(be);
  const cy = Math.abs(sinGa) > 1e-9 ? (c * (Math.cos(al) - Math.cos(be) * Math.cos(ga))) / sinGa : 0;
  const cz = Math.sqrt(Math.max(0, c * c - cx * cx - cy * cy));
  return {
    a: [a, 0, 0],
    b: [b * Math.cos(ga), b * sinGa, 0],
    c: [cx, cy, cz],
    pbc,
  };
}

function invertLatticeMatrix(lat: Lattice): number[] | null {
  // Columns of M are a, b, c: r = u*a + v*b + w*c
  const [a0, a1, a2] = lat.a;
  const [b0, b1, b2] = lat.b;
  const [c0, c1, c2] = lat.c;
  const det =
    a0 * (b1 * c2 - b2 * c1) -
    b0 * (a1 * c2 - a2 * c1) +
    c0 * (a1 * b2 - a2 * b1);
  if (Math.abs(det) < 1e-12) return null;
  const inv = 1 / det;
  return [
    (b1 * c2 - b2 * c1) * inv,
    (c0 * b2 - b0 * c2) * inv,
    (b0 * c1 - c0 * b1) * inv,
    (c1 * a2 - a1 * c2) * inv,
    (a0 * c2 - c0 * a2) * inv,
    (c0 * a1 - a0 * c1) * inv,
    (a1 * b2 - b1 * a2) * inv,
    (b0 * a2 - a0 * b2) * inv,
    (a0 * b1 - b0 * a1) * inv,
  ];
}

export function cartesianToFractional(pos: [number, number, number], lat: Lattice): [number, number, number] {
  const inv = invertLatticeMatrix(lat);
  if (!inv) return [0, 0, 0];
  return [
    inv[0] * pos[0] + inv[1] * pos[1] + inv[2] * pos[2],
    inv[3] * pos[0] + inv[4] * pos[1] + inv[5] * pos[2],
    inv[6] * pos[0] + inv[7] * pos[1] + inv[8] * pos[2],
  ];
}

export function fractionalToCartesian(frac: [number, number, number], lat: Lattice): [number, number, number] {
  const [u, v, w] = frac;
  return [
    u * lat.a[0] + v * lat.b[0] + w * lat.c[0],
    u * lat.a[1] + v * lat.b[1] + w * lat.c[1],
    u * lat.a[2] + v * lat.b[2] + w * lat.c[2],
  ];
}

/** Wraps atoms into [0, 1) fractional coordinates along every periodic axis. */
export function wrapAtomsIntoCell(molecule: Molecule): Molecule {
  if (!molecule.lattice) return molecule;
  const lat = molecule.lattice;
  const atoms = molecule.atoms.map((a) => {
    const f = cartesianToFractional([a.x, a.y, a.z], lat);
    const wrapped: [number, number, number] = [
      lat.pbc[0] ? ((f[0] % 1) + 1) % 1 : f[0],
      lat.pbc[1] ? ((f[1] % 1) + 1) % 1 : f[1],
      lat.pbc[2] ? ((f[2] % 1) + 1) % 1 : f[2],
    ];
    const [x, y, z] = fractionalToCartesian(wrapped, lat);
    return { ...a, x, y, z };
  });
  return { ...molecule, atoms, bonds: undefined };
}

/** Replicates atoms into an nx × ny × nz supercell and scales the lattice vectors accordingly. */
export function createSupercell(molecule: Molecule, nx: number, ny: number, nz: number): Molecule {
  if (!molecule.lattice) return molecule;
  const lat = molecule.lattice;
  const sx = Math.max(1, Math.round(nx));
  const sy = Math.max(1, Math.round(ny));
  const sz = Math.max(1, Math.round(nz));
  const atoms: Atom[] = [];
  for (let ix = 0; ix < sx; ix++) {
    for (let iy = 0; iy < sy; iy++) {
      for (let iz = 0; iz < sz; iz++) {
        const dx = ix * lat.a[0] + iy * lat.b[0] + iz * lat.c[0];
        const dy = ix * lat.a[1] + iy * lat.b[1] + iz * lat.c[1];
        const dz = ix * lat.a[2] + iy * lat.b[2] + iz * lat.c[2];
        for (const a of molecule.atoms) {
          atoms.push({ ...a, x: a.x + dx, y: a.y + dy, z: a.z + dz });
        }
      }
    }
  }
  const newLat: Lattice = {
    a: [lat.a[0] * sx, lat.a[1] * sx, lat.a[2] * sx],
    b: [lat.b[0] * sy, lat.b[1] * sy, lat.b[2] * sy],
    c: [lat.c[0] * sz, lat.c[1] * sz, lat.c[2] * sz],
    pbc: [...lat.pbc] as [boolean, boolean, boolean],
  };
  return { ...molecule, atoms, lattice: newLat, bonds: undefined };
}

export function inferBonds(atoms: Atom[], lattice?: Lattice): Bond[] {
  const n = atoms.length;
  if (n < 2) return [];

  // Pre-lookup covalent radii once
  const radii = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    radii[i] = getElement(atoms[i].element).radius;
  }

  // Periodic minimum-image bond detection when a lattice with at least one periodic axis is present
  if (lattice && (lattice.pbc[0] || lattice.pbc[1] || lattice.pbc[2])) {
    const inv = invertLatticeMatrix(lattice);
    if (inv) {
      const fracs = atoms.map((a) => [
        inv[0] * a.x + inv[1] * a.y + inv[2] * a.z,
        inv[3] * a.x + inv[4] * a.y + inv[5] * a.z,
        inv[6] * a.x + inv[7] * a.y + inv[8] * a.z,
      ]);
      const bonds: Bond[] = [];
      for (let i = 0; i < n; i++) {
        const fi = fracs[i];
        const ri = radii[i];
        for (let j = i + 1; j < n; j++) {
          const fj = fracs[j];
          let du = fi[0] - fj[0];
          let dv = fi[1] - fj[1];
          let dw = fi[2] - fj[2];
          if (lattice.pbc[0]) du -= Math.round(du);
          if (lattice.pbc[1]) dv -= Math.round(dv);
          if (lattice.pbc[2]) dw -= Math.round(dw);
          const dx = du * lattice.a[0] + dv * lattice.b[0] + dw * lattice.c[0];
          const dy = du * lattice.a[1] + dv * lattice.b[1] + dw * lattice.c[1];
          const dz = du * lattice.a[2] + dv * lattice.b[2] + dw * lattice.c[2];
          const d2 = dx * dx + dy * dy + dz * dz;
          const maxD = 1.25 * (ri + radii[j]);
          if (d2 > 0.0625 && d2 < maxD * maxD) {
            bonds.push({ a: i, b: j, order: 1 });
          }
        }
      }
      return bonds;
    }
  }

  // Fast path for tiny molecules (< 40 atoms): skip map overhead
  if (n < 40) {
    const bonds: Bond[] = [];
    for (let i = 0; i < n; i++) {
      const ai = atoms[i];
      const ri = radii[i];
      for (let j = i + 1; j < n; j++) {
        const aj = atoms[j];
        const dx = ai.x - aj.x;
        const dy = ai.y - aj.y;
        const dz = ai.z - aj.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        const maxD = 1.25 * (ri + radii[j]);
        if (d2 > 0.0625 && d2 < maxD * maxD) {
          bonds.push({ a: i, b: j, order: 1 });
        }
      }
    }
    return bonds;
  }

  const invCell = 1 / 4.2; // 4.2 Å exceeds max covalent bond cutoff (~3.8 Å)
  // Zero-allocation open-addressed spatial hash table (avoids Map + per-cell array GC)
  let cap = 64;
  while (cap < n * 4) cap <<= 1;
  const mask = cap - 1;
  const cellX = new Int32Array(cap);
  const cellY = new Int32Array(cap);
  const cellZ = new Int32Array(cap);
  const cellHead = new Int32Array(cap);
  cellHead.fill(-1);
  const cellNext = new Int32Array(n);

  const ax = new Float64Array(n);
  const ay = new Float64Array(n);
  const az = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = atoms[i];
    ax[i] = a.x;
    ay[i] = a.y;
    az[i] = a.z;
  }

  const bonds: Bond[] = [];

  for (let i = 0; i < n; i++) {
    const xi = ax[i];
    const yi = ay[i];
    const zi = az[i];
    const ri = radii[i];
    const cx = Math.floor(xi * invCell);
    const cy = Math.floor(yi * invCell);
    const cz = Math.floor(zi * invCell);

    for (let dx = -1; dx <= 1; dx++) {
      const nx = cx + dx;
      const hx = Math.imul(nx, 73856093);
      for (let dy = -1; dy <= 1; dy++) {
        const ny = cy + dy;
        const hxy = hx ^ Math.imul(ny, 19349663);
        for (let dz = -1; dz <= 1; dz++) {
          const nz = cz + dz;
          let slot = (hxy ^ Math.imul(nz, 83492791)) & mask;
          while (cellHead[slot] !== -1) {
            if (cellX[slot] === nx && cellY[slot] === ny && cellZ[slot] === nz) {
              for (let j = cellHead[slot]; j !== -1; j = cellNext[j]) {
                const rx = xi - ax[j];
                const ry = yi - ay[j];
                const rz = zi - az[j];
                const d2 = rx * rx + ry * ry + rz * rz;
                const maxD = 1.25 * (ri + radii[j]);
                if (d2 > 0.0625 && d2 < maxD * maxD) {
                  bonds.push({ a: j, b: i, order: 1 });
                }
              }
              break;
            }
            slot = (slot + 1) & mask;
          }
        }
      }
    }

    let slot = (Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663) ^ Math.imul(cz, 83492791)) & mask;
    while (cellHead[slot] !== -1) {
      if (cellX[slot] === cx && cellY[slot] === cy && cellZ[slot] === cz) break;
      slot = (slot + 1) & mask;
    }
    if (cellHead[slot] === -1) {
      cellX[slot] = cx;
      cellY[slot] = cy;
      cellZ[slot] = cz;
      cellNext[i] = -1;
      cellHead[slot] = i;
    } else {
      cellNext[i] = cellHead[slot];
      cellHead[slot] = i;
    }
  }

  return bonds;
}

// Atom arrays are treated as immutable once built, so derived values are cached per
// array (with a length guard). The job search box calls this for every job per keystroke.
const formulaCache = new WeakMap<Atom[], { n: number; formula: string }>();
const massCache = new WeakMap<Atom[], { n: number; mass: number }>();

export function computeFormula(atoms: Atom[]): string {
  const hit = formulaCache.get(atoms);
  if (hit && hit.n === atoms.length) return hit.formula;
  const formula = computeFormulaUncached(atoms);
  formulaCache.set(atoms, { n: atoms.length, formula });
  return formula;
}

function computeFormulaUncached(atoms: Atom[]): string {
  const counts = new Map<string, number>();
  for (let i = 0; i < atoms.length; i++) {
    const el = atoms[i].element;
    counts.set(el, (counts.get(el) ?? 0) + 1);
  }
  const parts: string[] = [];
  const pushElem = (el: string) => {
    const n = counts.get(el);
    if (n) {
      parts.push(n === 1 ? el : `${el}${n}`);
      counts.delete(el);
    }
  };
  if (counts.has('C')) {
    pushElem('C');
    pushElem('H');
  }
  for (const el of [...counts.keys()].sort()) {
    pushElem(el);
  }
  return parts.join('') || 'Empty';
}

export function computeMolecularMass(atoms: Atom[]): number {
  const hit = massCache.get(atoms);
  if (hit && hit.n === atoms.length) return hit.mass;
  let sum = 0;
  for (let i = 0; i < atoms.length; i++) {
    sum += getElement(atoms[i].element).mass;
  }
  massCache.set(atoms, { n: atoms.length, mass: sum });
  return sum;
}

export function measureDistance(a: Atom, b: Atom): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function measureAngle(a: Atom, b: Atom, c: Atom): number | null {
  const ux = a.x - b.x, uy = a.y - b.y, uz = a.z - b.z;
  const vx = c.x - b.x, vy = c.y - b.y, vz = c.z - b.z;
  const lu = Math.hypot(ux, uy, uz);
  const lv = Math.hypot(vx, vy, vz);
  if (lu < 1e-12 || lv < 1e-12) return null;
  const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy + uz * vz) / (lu * lv)));
  return (Math.acos(cos) * 180) / Math.PI;
}

export function measureDihedral(a: Atom, b: Atom, c: Atom, d: Atom): number | null {
  const b1x = b.x - a.x, b1y = b.y - a.y, b1z = b.z - a.z;
  const b2x = c.x - b.x, b2y = c.y - b.y, b2z = c.z - b.z;
  const b3x = d.x - c.x, b3y = d.y - c.y, b3z = d.z - c.z;

  const n1x = b1y * b2z - b1z * b2y;
  const n1y = b1z * b2x - b1x * b2z;
  const n1z = b1x * b2y - b1y * b2x;

  const n2x = b2y * b3z - b2z * b3y;
  const n2y = b2z * b3x - b2x * b3z;
  const n2z = b2x * b3y - b2y * b3x;

  const b2len = Math.hypot(b2x, b2y, b2z);
  if (b2len < 1e-12) return null;
  const inv = 1 / b2len;
  const u2x = b2x * inv, u2y = b2y * inv, u2z = b2z * inv;

  const m1x = n1y * u2z - n1z * u2y;
  const m1y = n1z * u2x - n1x * u2z;
  const m1z = n1x * u2y - n1y * u2x;

  const x = n1x * n2x + n1y * n2y + n1z * n2z;
  const y = m1x * n2x + m1y * n2y + m1z * n2z;
  return (Math.atan2(y, x) * 180) / Math.PI;
}

// ---------------------------------------------------------------------------------------------
// PDB and CIF
// ---------------------------------------------------------------------------------------------

/** Reads ATOM/HETATM records (first model only) and CONECT bonds from a PDB file. */
export function parsePdb(text: string): Molecule {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const atoms: Atom[] = [];
  const serialToIndex = new Map<number, number>();
  let title = '';
  const bondCounts = new Map<string, { a: number; b: number; n: number }>();
  for (const line of lines) {
    const rec = line.slice(0, 6).trim();
    if (rec === 'ENDMDL' && atoms.length > 0) break;
    if ((rec === 'HEADER' || rec === 'COMPND' || rec === 'TITLE') && !title) {
      title = line.slice(10).trim();
    } else if (rec === 'ATOM' || rec === 'HETATM') {
      const serial = Number.parseInt(line.slice(6, 11), 10);
      const x = Number.parseFloat(line.slice(30, 38));
      const y = Number.parseFloat(line.slice(38, 46));
      const z = Number.parseFloat(line.slice(46, 54));
      let sym = line.slice(76, 78).trim();
      if (!sym) {
        // Fall back to the atom name: strip digits, first letter (two for e.g. "FE", "CL" when right-justified)
        const name = line.slice(12, 16);
        sym = name.trim().replace(/[^A-Za-z]/g, '');
        sym = name[0] !== ' ' && sym.length > 1 ? sym.slice(0, 2) : sym.slice(0, 1);
      }
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const chg = line.slice(78, 80).trim();
      const atom: Atom = { element: getElement(sym).symbol, x, y, z };
      const bFactor = Number.parseFloat(line.slice(60, 66));
      if (Math.abs(bFactor - 1) < 0.05) atom.layer = 'H';
      else if (Math.abs(bFactor - 2) < 0.05) atom.layer = 'M';
      else if (Math.abs(bFactor - 3) < 0.05) atom.layer = 'L';
      const m = chg.match(/^(\d)([+-])$/);
      if (m) atom.formalCharge = Number(m[1]) * (m[2] === '-' ? -1 : 1);
      if (Number.isInteger(serial)) serialToIndex.set(serial, atoms.length);
      atoms.push(atom);
    } else if (rec === 'CONECT') {
      const from = serialToIndex.get(Number.parseInt(line.slice(6, 11), 10));
      if (from === undefined) continue;
      for (let c = 11; c + 5 <= Math.max(line.length, 31); c += 5) {
        const to = serialToIndex.get(Number.parseInt(line.slice(c, c + 5), 10));
        if (to === undefined || to === from) continue;
        const key = from < to ? `${from}-${to}` : `${to}-${from}`;
        // PDB writes a double bond by listing the partner twice (from each end)
        const prev = bondCounts.get(key);
        if (prev) prev.n++;
        else bondCounts.set(key, { a: Math.min(from, to), b: Math.max(from, to), n: 1 });
      }
    }
  }
  if (atoms.length === 0) throw new Error('No ATOM/HETATM records found in the PDB file.');
  // Bonds are normally listed from both ends; halve the count unless only one end listed it.
  const bonds: Bond[] = [...bondCounts.values()].map(({ a, b, n }) => ({
    a,
    b,
    order: Math.max(1, Math.min(3, n > 1 ? Math.round(n / 2) : 1)) as 1 | 2 | 3,
  }));
  const charge = atoms.reduce((s, a) => s + (a.formalCharge ?? 0), 0);
  return { title: title || 'Imported PDB', atoms, bonds: bonds.length > 0 ? bonds : undefined, charge, multiplicity: 1 };
}

export function toPdb(molecule: Molecule): string {
  const out: string[] = [`COMPND    ${(molecule.title || 'BrowserMO').slice(0, 70)}`, 'AUTHOR    GENERATED BY BROWSERMO'];
  const counts = new Map<string, number>();
  molecule.atoms.forEach((a, i) => {
    const n = (counts.get(a.element) ?? 0) + 1;
    counts.set(a.element, n);
    const name = `${a.element}${n}`.slice(0, 4);
    const nameField = a.element.length === 1 ? ` ${name.padEnd(3)}` : name.padEnd(4);
    const q = a.formalCharge ? `${Math.abs(a.formalCharge)}${a.formalCharge > 0 ? '+' : '-'}` : '  ';
    const bFactor = a.layer === 'H' ? 1.0 : a.layer === 'M' ? 2.0 : a.layer === 'L' ? 3.0 : 0.0;
    out.push(
      `HETATM${String(i + 1).padStart(5)} ${nameField} UNL     1    ${a.x.toFixed(3).padStart(8)}${a.y.toFixed(3).padStart(8)}${a.z.toFixed(3).padStart(8)}  1.00${bFactor.toFixed(2).padStart(6)}          ${a.element.toUpperCase().padStart(2)}${q}`,
    );
  });
  const bonds = molecule.bonds ?? inferBonds(molecule.atoms);
  const partners: number[][] = molecule.atoms.map(() => []);
  for (const b of bonds) {
    for (let k = 0; k < b.order; k++) {
      partners[b.a].push(b.b + 1);
      partners[b.b].push(b.a + 1);
    }
  }
  partners.forEach((list, i) => {
    for (let k = 0; k < list.length; k += 4) {
      out.push(`CONECT${String(i + 1).padStart(5)}${list.slice(k, k + 4).map((s) => String(s).padStart(5)).join('')}`);
    }
  });
  out.push('END');
  return out.join('\n') + '\n';
}

/**
 * Writes a CIF. Uses `molecule.lattice` when present; otherwise places the molecule in a P1 box
 * with 10 Å of vacuum around it, which plane-wave codes (Quantum ESPRESSO, VASP) expect.
 */
export function toCif(molecule: Molecule, vacuum = 10): string {
  const name = (molecule.title || 'browsermo').replace(/[^A-Za-z0-9_]+/g, '_');
  const counts = new Map<string, number>();

  if (molecule.lattice) {
    const p = latticeParametersFromVectors(molecule.lattice);
    const rows = molecule.atoms.map((at) => {
      const n = (counts.get(at.element) ?? 0) + 1;
      counts.set(at.element, n);
      const [u, v, w] = cartesianToFractional([at.x, at.y, at.z], molecule.lattice!);
      return `  ${`${at.element}${n}`.padEnd(6)} ${at.element.padEnd(3)} ${u.toFixed(6)} ${v.toFixed(6)} ${w.toFixed(6)} 1.0`;
    });
    return [
      `data_${name}`,
      `_chemical_formula_sum '${computeFormula(molecule.atoms)}'`,
      `_cell_length_a ${p.a.toFixed(6)}`,
      `_cell_length_b ${p.b.toFixed(6)}`,
      `_cell_length_c ${p.c.toFixed(6)}`,
      `_cell_angle_alpha ${p.alpha.toFixed(4)}`,
      `_cell_angle_beta ${p.beta.toFixed(4)}`,
      `_cell_angle_gamma ${p.gamma.toFixed(4)}`,
      "_symmetry_space_group_name_H-M 'P 1'",
      '_symmetry_Int_Tables_number 1',
      'loop_',
      '  _atom_site_label',
      '  _atom_site_type_symbol',
      '  _atom_site_fract_x',
      '  _atom_site_fract_y',
      '  _atom_site_fract_z',
      '  _atom_site_occupancy',
      ...rows,
      '',
    ].join('\n');
  }

  const xs = molecule.atoms.map((a) => a.x);
  const ys = molecule.atoms.map((a) => a.y);
  const zs = molecule.atoms.map((a) => a.z);
  const span = (v: number[]) => (v.length ? Math.max(...v) - Math.min(...v) : 0);
  const a = span(xs) + vacuum;
  const b = span(ys) + vacuum;
  const c = span(zs) + vacuum;
  const min = (v: number[]) => (v.length ? Math.min(...v) : 0);
  const ox = min(xs) - vacuum / 2;
  const oy = min(ys) - vacuum / 2;
  const oz = min(zs) - vacuum / 2;
  const rows = molecule.atoms.map((at) => {
    const n = (counts.get(at.element) ?? 0) + 1;
    counts.set(at.element, n);
    return `  ${`${at.element}${n}`.padEnd(6)} ${at.element.padEnd(3)} ${((at.x - ox) / a).toFixed(6)} ${((at.y - oy) / b).toFixed(6)} ${((at.z - oz) / c).toFixed(6)} 1.0`;
  });
  return [
    `data_${name}`,
    `_chemical_formula_sum '${computeFormula(molecule.atoms)}'`,
    `_cell_length_a ${a.toFixed(4)}`,
    `_cell_length_b ${b.toFixed(4)}`,
    `_cell_length_c ${c.toFixed(4)}`,
    '_cell_angle_alpha 90',
    '_cell_angle_beta 90',
    '_cell_angle_gamma 90',
    "_symmetry_space_group_name_H-M 'P 1'",
    '_symmetry_Int_Tables_number 1',
    'loop_',
    '  _atom_site_label',
    '  _atom_site_type_symbol',
    '  _atom_site_fract_x',
    '  _atom_site_fract_y',
    '  _atom_site_fract_z',
    '  _atom_site_occupancy',
    ...rows,
    '',
  ].join('\n');
}

/** Reads a P1 (or symmetry-expanded) CIF: cell parameters, lattice vectors, and fractional atom sites. */
export function parseCif(text: string): Molecule {
  const num = (key: string) => {
    const m = text.match(new RegExp(`${key}\\s+([-0-9.]+)`));
    return m ? Number.parseFloat(m[1]) : NaN;
  };
  const a = num('_cell_length_a');
  const b = num('_cell_length_b');
  const c = num('_cell_length_c');
  const alDeg = num('_cell_angle_alpha') || 90;
  const beDeg = num('_cell_angle_beta') || 90;
  const gaDeg = num('_cell_angle_gamma') || 90;
  if (![a, b, c].every(Number.isFinite)) throw new Error('CIF is missing cell lengths.');
  const lattice = latticeVectorsFromParameters(a, b, c, alDeg, beDeg, gaDeg, [true, true, true]);
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const atoms: Atom[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() !== 'loop_') continue;
    const headers: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j].trim().startsWith('_')) headers.push(lines[j++].trim().split(/\s+/)[0]);
    const fx = headers.indexOf('_atom_site_fract_x');
    if (fx === -1) continue;
    const fy = headers.indexOf('_atom_site_fract_y');
    const fz = headers.indexOf('_atom_site_fract_z');
    const ts = headers.indexOf('_atom_site_type_symbol');
    const lb = headers.indexOf('_atom_site_label');
    for (; j < lines.length; j++) {
      const t = lines[j].trim();
      if (!t || t.startsWith('_') || t === 'loop_' || t.startsWith('data_')) break;
      const parts = t.split(/\s+/);
      const strip = (v: string) => Number.parseFloat(v.replace(/\(.*\)$/, ''));
      const u = strip(parts[fx]);
      const v = strip(parts[fy]);
      const w = strip(parts[fz]);
      const rawSym = ts !== -1 ? parts[ts] : (parts[lb] ?? 'X').replace(/[^A-Za-z].*$/, '');
      const sym = rawSym.replace(/[^A-Za-z]/g, '');
      if (![u, v, w].every(Number.isFinite)) continue;
      const [x, y, z] = fractionalToCartesian([u, v, w], lattice);
      atoms.push({ element: getElement(sym).symbol, x, y, z });
    }
    break;
  }
  if (atoms.length === 0) throw new Error('No atom sites found in the CIF file.');
  const dataName = text.match(/^data_(\S+)/m)?.[1];
  return { title: dataName ?? 'Imported CIF', atoms, charge: 0, multiplicity: 1, lattice };
}

/**
 * Writes a VASP 5 POSCAR file. Uses `molecule.lattice` when present, or builds a cubic vacuum box
 * around an isolated molecule so the bridge's VASP generator and UI share one implementation.
 */
export function toPoscar(molecule: Molecule, title?: string): string {
  const atoms = molecule.atoms;
  let lat: Lattice;
  let shift: [number, number, number] = [0, 0, 0];

  if (molecule.lattice) {
    lat = molecule.lattice;
  } else {
    let minX = Infinity, maxX = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    let minZ = Infinity, maxZ = -Infinity;
    for (const a of atoms) {
      if (a.x < minX) minX = a.x;
      if (a.x > maxX) maxX = a.x;
      if (a.y < minY) minY = a.y;
      if (a.y > maxY) maxY = a.y;
      if (a.z < minZ) minZ = a.z;
      if (a.z > maxZ) maxZ = a.z;
    }
    const span = atoms.length > 0 ? Math.max(maxX - minX, maxY - minY, maxZ - minZ) : 0;
    const box = Math.max(10, span + 10);
    lat = { a: [box, 0, 0], b: [0, box, 0], c: [0, 0, box], pbc: [true, true, true] };
    if (atoms.length > 0) {
      shift = [box / 2 - (minX + maxX) / 2, box / 2 - (minY + maxY) / 2, box / 2 - (minZ + maxZ) / 2];
    }
  }

  // Group atoms by element preserving first-seen order
  const groups = new Map<string, Atom[]>();
  for (const a of atoms) {
    const list = groups.get(a.element);
    if (list) list.push(a);
    else groups.set(a.element, [a]);
  }
  const elements = [...groups.keys()];
  const counts = elements.map((el) => groups.get(el)!.length);
  const coordRows: string[] = [];
  for (const el of elements) {
    for (const a of groups.get(el)!) {
      coordRows.push(
        `  ${(a.x + shift[0]).toFixed(8).padStart(14)} ${(a.y + shift[1]).toFixed(8).padStart(14)} ${(a.z + shift[2]).toFixed(8).padStart(14)}`,
      );
    }
  }
  const fmtVec = (v: [number, number, number]) =>
    `  ${v[0].toFixed(6).padStart(12)} ${v[1].toFixed(6).padStart(12)} ${v[2].toFixed(6).padStart(12)}`;

  return [
    (title || molecule.title || 'BrowserMO').replace(/[\r\n]+/g, ' '),
    '1.0',
    fmtVec(lat.a),
    fmtVec(lat.b),
    fmtVec(lat.c),
    `  ${elements.join('  ')}`,
    `  ${counts.join('  ')}`,
    'Cartesian',
    ...coordRows,
    '',
  ].join('\n');
}

/** Parses a VASP 5 POSCAR / CONTCAR file (Direct or Cartesian coordinates). */
export function parsePoscar(text: string): Molecule {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 8) throw new Error('Invalid POSCAR: file too short.');
  const title = lines[0].trim() || 'Imported POSCAR';
  const scale = Number.parseFloat(lines[1].trim());
  if (!Number.isFinite(scale) || scale === 0) throw new Error('Invalid POSCAR scale factor.');

  const readVec = (line: string): [number, number, number] => {
    const p = line.trim().split(/\s+/).map(Number);
    if (p.length < 3 || !p.slice(0, 3).every(Number.isFinite)) throw new Error('Invalid POSCAR lattice vector.');
    return [p[0], p[1], p[2]];
  };
  let a = readVec(lines[2]);
  let b = readVec(lines[3]);
  let c = readVec(lines[4]);
  let factor = scale;
  if (scale < 0) {
    // Negative scale means target cell volume
    const vol = Math.abs(
      a[0] * (b[1] * c[2] - b[2] * c[1]) -
        a[1] * (b[0] * c[2] - b[2] * c[0]) +
        a[2] * (b[0] * c[1] - b[1] * c[0]),
    );
    factor = Math.cbrt(-scale / Math.max(vol, 1e-12));
  }
  const scaleV = (v: [number, number, number]): [number, number, number] => [
    v[0] * factor,
    v[1] * factor,
    v[2] * factor,
  ];
  a = scaleV(a);
  b = scaleV(b);
  c = scaleV(c);
  const lattice: Lattice = { a, b, c, pbc: [true, true, true] };

  let lineIdx = 5;
  const tokens5 = lines[lineIdx].trim().split(/\s+/);
  let elements: string[];
  let counts: number[];
  if (tokens5.every((t) => /^\d+$/.test(t))) {
    // VASP 4 (no element names): fall back to X1, X2...
    counts = tokens5.map(Number);
    elements = counts.map((_, i) => (i === 0 ? 'C' : 'X'));
    lineIdx++;
  } else {
    elements = tokens5.map((t) => getElement(t).symbol);
    lineIdx++;
    counts = (lines[lineIdx] ?? '').trim().split(/\s+/).map(Number);
    lineIdx++;
  }
  if (counts.length !== elements.length || counts.some((k) => !Number.isInteger(k) || k < 0)) {
    throw new Error('Invalid POSCAR atom counts.');
  }

  let modeLine = (lines[lineIdx] ?? '').trim();
  if (/^s/i.test(modeLine)) {
    // Optional "Selective dynamics" line
    lineIdx++;
    modeLine = (lines[lineIdx] ?? '').trim();
  }
  const isCartesian = /^[ck]/i.test(modeLine);
  lineIdx++;

  const atoms: Atom[] = [];
  for (let ei = 0; ei < elements.length; ei++) {
    const el = elements[ei];
    for (let k = 0; k < counts[ei]; k++) {
      const parts = (lines[lineIdx++] ?? '').trim().split(/\s+/);
      if (parts.length < 3) throw new Error(`POSCAR coordinate line missing for ${el}.`);
      const u = Number(parts[0]);
      const v = Number(parts[1]);
      const w = Number(parts[2]);
      if (![u, v, w].every(Number.isFinite)) throw new Error(`Invalid POSCAR coordinates for ${el}.`);
      if (isCartesian) {
        atoms.push({ element: el, x: u * factor, y: v * factor, z: w * factor });
      } else {
        const [x, y, z] = fractionalToCartesian([u, v, w], lattice);
        atoms.push({ element: el, x, y, z });
      }
    }
  }
  if (atoms.length === 0) throw new Error('POSCAR contains no atoms.');
  return { title, atoms, charge: 0, multiplicity: 1, lattice };
}
