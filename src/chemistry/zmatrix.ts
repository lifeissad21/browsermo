import type { Atom, Molecule } from '../../shared/types';
import { regenerateBonds, resolveBonds } from './builder';
import { getElement } from './elements';
import { measureAngle, measureDihedral, measureDistance } from './formats';

export type ZFlag = 'O' | 'F' | 'S';

/**
 * One row of a Z-matrix. Reference indices (`bondTo`, `angleTo`, `dihedralTo`) are 1-based
 * atom numbers (matching Gaussian/WebMO convention) and must refer to earlier rows.
 */
export interface ZRow {
  element: string;
  bondTo?: number;
  bond?: number;
  angleTo?: number;
  angle?: number;
  dihedralTo?: number;
  dihedral?: number;
  flags?: {
    bond?: ZFlag;
    angle?: ZFlag;
    dihedral?: ZFlag;
  };
}

type Vec = [number, number, number];

const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: Vec) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: Vec): Vec => {
  const l = norm(a);
  return l < 1e-12 ? [0, 0, 0] : scale(a, 1 / l);
};

function isCollinear(a: Atom, b: Atom, c: Atom): boolean {
  const u = unit([a.x - b.x, a.y - b.y, a.z - b.z]);
  const v = unit([c.x - b.x, c.y - b.y, c.z - b.z]);
  return norm(cross(u, v)) < 1e-3;
}

/**
 * Converts Cartesian coordinates to a connectivity-guided Z-matrix.
 * Each atom references its nearest earlier bonded atom, then a neighbour of that atom,
 * then a neighbour of the angle atom, falling back to non-collinear nearest earlier atoms.
 */
export function cartesianToZMatrix(molecule: Molecule): ZRow[] {
  const atoms = molecule.atoms;
  const n = atoms.length;
  if (n === 0) return [];

  const bonds = resolveBonds(molecule);
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const b of bonds) {
    if (b.a >= 0 && b.b >= 0 && b.a < n && b.b < n) {
      adj[b.a].push(b.b);
      adj[b.b].push(b.a);
    }
  }

  const dist = (i: number, j: number) => measureDistance(atoms[i], atoms[j]);
  const nearestEarlier = (i: number, candidates: number[], exclude: Set<number>): number | undefined => {
    let best: number | undefined;
    let bestD = Infinity;
    for (const c of candidates) {
      if (c >= i || c < 0 || exclude.has(c)) continue;
      const d = dist(i, c);
      if (d < bestD) {
        bestD = d;
        best = c;
      }
    }
    return best;
  };

  const rows: ZRow[] = [];
  for (let i = 0; i < n; i++) {
    const el = getElement(atoms[i].element).symbol;
    if (i === 0) {
      rows.push({ element: el });
      continue;
    }

    // 1. Bond partner: nearest earlier bonded atom, else nearest earlier atom
    const earlierAll = Array.from({ length: i }, (_, k) => k);
    const bIdx = nearestEarlier(i, adj[i], new Set()) ?? nearestEarlier(i, earlierAll, new Set())!;
    const bond = dist(i, bIdx);

    if (i === 1) {
      rows.push({ element: el, bondTo: bIdx + 1, bond });
      continue;
    }

    // 2. Angle partner: earlier neighbour of bIdx (preferring non-collinear), else nearest earlier
    const exclA = new Set([bIdx]);
    const bNeighbors = adj[bIdx].filter((c) => c < i && !exclA.has(c));
    const nonCollinearB = bNeighbors.filter((c) => !isCollinear(atoms[i], atoms[bIdx], atoms[c]));
    const nonCollinearAll = earlierAll.filter((c) => !exclA.has(c) && !isCollinear(atoms[i], atoms[bIdx], atoms[c]));
    const aIdx =
      nearestEarlier(i, nonCollinearB, exclA) ??
      nearestEarlier(i, bNeighbors, exclA) ??
      nearestEarlier(i, nonCollinearAll, exclA) ??
      nearestEarlier(i, earlierAll, exclA)!;
    const angle = measureAngle(atoms[i], atoms[bIdx], atoms[aIdx]) ?? 109.5;

    if (i === 2) {
      rows.push({ element: el, bondTo: bIdx + 1, bond, angleTo: aIdx + 1, angle });
      continue;
    }

    // 3. Dihedral partner: earlier neighbour of aIdx (or bIdx) non-collinear with (bIdx, aIdx)
    const exclD = new Set([bIdx, aIdx]);
    const preferredD = [...adj[aIdx], ...adj[bIdx]].filter((c) => c < i && !exclD.has(c));
    const goodPrefD = preferredD.filter((c) => !isCollinear(atoms[bIdx], atoms[aIdx], atoms[c]));
    const goodAllD = earlierAll.filter((c) => !exclD.has(c) && !isCollinear(atoms[bIdx], atoms[aIdx], atoms[c]));
    const dIdx =
      nearestEarlier(i, goodPrefD, exclD) ??
      nearestEarlier(i, goodAllD, exclD) ??
      nearestEarlier(i, preferredD, exclD) ??
      nearestEarlier(i, earlierAll, exclD)!;
    const dihedral = measureDihedral(atoms[i], atoms[bIdx], atoms[aIdx], atoms[dIdx]) ?? 0;

    rows.push({
      element: el,
      bondTo: bIdx + 1,
      bond,
      angleTo: aIdx + 1,
      angle,
      dihedralTo: dIdx + 1,
      dihedral,
    });
  }

  return rows;
}

/**
 * Reconstructs Cartesian coordinates from a Z-matrix using the Natural Extension Reference Frame
 * (NeRF) method: atom 1 at origin, atom 2 on +z, atom 3 in the xz-plane, subsequent atoms placed
 * from their bond, angle and dihedral partners.
 */
export function zMatrixToCartesian(
  rows: ZRow[],
  base?: { title?: string; charge?: number; multiplicity?: number },
): Molecule {
  const positions: Vec[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (i === 0) {
      positions.push([0, 0, 0]);
      continue;
    }

    const r = row.bond ?? 1.5;
    if (!(r > 0)) throw new Error(`Row ${i + 1}: bond length must be positive.`);

    if (i === 1) {
      positions.push([0, 0, r]);
      continue;
    }

    const bIdx = (row.bondTo ?? i) - 1;
    const aIdx = (row.angleTo ?? (bIdx === 0 ? 1 : 0)) - 1;
    if (bIdx < 0 || bIdx >= i) throw new Error(`Row ${i + 1}: invalid bond reference ${row.bondTo}.`);
    if (aIdx < 0 || aIdx >= i || aIdx === bIdx) throw new Error(`Row ${i + 1}: invalid angle reference ${row.angleTo}.`);

    const theta = ((row.angle ?? 109.5) * Math.PI) / 180;

    if (i === 2) {
      // Place atom 3 in the xz-plane so angle(2, bIdx, aIdx) = theta
      const pB = positions[bIdx];
      const pA = positions[aIdx];
      const dirBA = unit(sub(pA, pB));
      const p: Vec = [pB[0] + r * Math.sin(theta), pB[1], pB[2] + dirBA[2] * r * Math.cos(theta)];
      positions.push(p);
      continue;
    }

    const dIdx = (row.dihedralTo ?? 1) - 1;
    if (dIdx < 0 || dIdx >= i || dIdx === bIdx || dIdx === aIdx) {
      throw new Error(`Row ${i + 1}: invalid dihedral reference ${row.dihedralTo}.`);
    }

    const phi = ((row.dihedral ?? 0) * Math.PI) / 180;
    const pC = positions[bIdx];
    const pB = positions[aIdx];
    const pA = positions[dIdx];

    const bc = unit(sub(pC, pB));
    const ab = sub(pB, pA);
    let n = unit(cross(ab, bc));
    if (norm(n) < 1e-10) {
      const fallback: Vec = Math.abs(bc[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
      n = unit(cross(fallback, bc));
    }
    const m = cross(n, bc);

    // Matches measureDihedral(D, C, B, A) = phi in degrees
    const offset = add(
      scale(bc, -r * Math.cos(theta)),
      add(scale(m, r * Math.sin(theta) * Math.cos(phi)), scale(n, -r * Math.sin(theta) * Math.sin(phi))),
    );
    positions.push(add(pC, offset));
  }

  const atoms: Atom[] = rows.map((row, idx) => ({
    element: getElement(row.element).symbol,
    x: positions[idx][0],
    y: positions[idx][1],
    z: positions[idx][2],
  }));

  const mol: Molecule = {
    title: base?.title ?? 'Z-Matrix Structure',
    atoms,
    charge: base?.charge ?? 0,
    multiplicity: base?.multiplicity ?? 1,
  };
  return regenerateBonds(mol);
}

/** Formats a Z-matrix in Gaussian variable style (`Variables:` + optional `Constants:` for F-flagged coordinates). */
export function toGaussianZMatrixText(rows: ZRow[]): string {
  const geomLines: string[] = [];
  const vars: [string, number][] = [];
  const consts: [string, number][] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const el = getElement(row.element).symbol;
    if (i === 0) {
      geomLines.push(el);
      continue;
    }
    const rName = `r${i + 1}`;
    const rVal = row.bond ?? 1.5;
    (row.flags?.bond === 'F' ? consts : vars).push([rName, rVal]);

    if (i === 1) {
      geomLines.push(`${el.padEnd(2)} ${row.bondTo ?? 1} ${rName}`);
      continue;
    }

    const aName = `a${i + 1}`;
    const aVal = row.angle ?? 109.5;
    (row.flags?.angle === 'F' ? consts : vars).push([aName, aVal]);

    if (i === 2) {
      geomLines.push(`${el.padEnd(2)} ${row.bondTo ?? 1} ${rName} ${row.angleTo ?? 2} ${aName}`);
      continue;
    }

    const dName = `d${i + 1}`;
    const dVal = row.dihedral ?? 0;
    (row.flags?.dihedral === 'F' ? consts : vars).push([dName, dVal]);
    geomLines.push(
      `${el.padEnd(2)} ${row.bondTo ?? 1} ${rName} ${row.angleTo ?? 2} ${aName} ${row.dihedralTo ?? 3} ${dName}`,
    );
  }

  const out = [...geomLines];
  if (vars.length > 0) {
    out.push('Variables:');
    for (const [k, v] of vars) out.push(`  ${k.padEnd(6)} ${v.toFixed(6)}`);
  }
  if (consts.length > 0) {
    out.push('Constants:');
    for (const [k, v] of consts) out.push(`  ${k.padEnd(6)} ${v.toFixed(6)}`);
  }
  return out.join('\n') + '\n';
}

/**
 * Parses either inline numeric Z-matrix text or Gaussian variable-block Z-matrix text
 * (`Variables:` / `Constants:` sections, `name = value` or `name value`).
 */
export function parseZMatrixText(text: string): ZRow[] {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const geomLines: string[] = [];
  const varMap = new Map<string, { value: number; frozen: boolean }>();

  let section: 'geom' | 'vars' | 'consts' = 'geom';
  for (const raw of rawLines) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    if (/^variables\s*:?$/i.test(line)) {
      section = 'vars';
      continue;
    }
    if (/^constants\s*:?$/i.test(line)) {
      section = 'consts';
      continue;
    }
    // Variable definition lines may also follow a blank line in Gaussian format without a header
    const varDef = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[=\s]\s*([-+]?[0-9]*\.?[0-9]+(?:[eEdD][-+]?\d+)?)$/);
    if (section !== 'geom') {
      if (varDef) {
        const val = Number(varDef[2].replace(/d/i, 'e'));
        if (Number.isFinite(val)) varMap.set(varDef[1].toLowerCase(), { value: val, frozen: section === 'consts' });
      }
      continue;
    }
    if (varDef && geomLines.length >= 2) {
      const val = Number(varDef[2].replace(/d/i, 'e'));
      if (Number.isFinite(val)) {
        section = 'vars';
        varMap.set(varDef[1].toLowerCase(), { value: val, frozen: false });
        continue;
      }
    }
    geomLines.push(line);
  }

  if (geomLines.length === 0) throw new Error('Z-matrix is empty.');

  const resolveVal = (token: string, rowNum: number, field: string): { value: number; frozen: boolean } => {
    const neg = token.startsWith('-');
    const clean = neg ? token.slice(1) : token;
    const direct = Number(token.replace(/d/i, 'e'));
    if (Number.isFinite(direct)) return { value: direct, frozen: false };
    const found = varMap.get(clean.toLowerCase());
    if (!found) throw new Error(`Row ${rowNum}: undefined Z-matrix variable "${token}" for ${field}.`);
    return { value: neg ? -found.value : found.value, frozen: found.frozen };
  };

  const rows: ZRow[] = [];
  for (let i = 0; i < geomLines.length; i++) {
    const parts = geomLines[i].split(/[\s,]+/).filter(Boolean);
    const el = getElement(parts[0]).symbol;
    if (i === 0) {
      rows.push({ element: el });
      continue;
    }
    if (parts.length < 3) throw new Error(`Row ${i + 1}: expected bond reference and length.`);
    const bondTo = Number.parseInt(parts[1], 10);
    const r = resolveVal(parts[2], i + 1, 'bond');
    const flags: ZRow['flags'] = {};
    if (r.frozen) flags.bond = 'F';

    if (i === 1) {
      rows.push({ element: el, bondTo, bond: r.value, flags: Object.keys(flags).length ? flags : undefined });
      continue;
    }
    if (parts.length < 5) throw new Error(`Row ${i + 1}: expected angle reference and value.`);
    const angleTo = Number.parseInt(parts[3], 10);
    const a = resolveVal(parts[4], i + 1, 'angle');
    if (a.frozen) flags.angle = 'F';

    if (i === 2) {
      rows.push({
        element: el,
        bondTo,
        bond: r.value,
        angleTo,
        angle: a.value,
        flags: Object.keys(flags).length ? flags : undefined,
      });
      continue;
    }
    if (parts.length < 7) throw new Error(`Row ${i + 1}: expected dihedral reference and value.`);
    const dihedralTo = Number.parseInt(parts[5], 10);
    const d = resolveVal(parts[6], i + 1, 'dihedral');
    if (d.frozen) flags.dihedral = 'F';
    rows.push({
      element: el,
      bondTo,
      bond: r.value,
      angleTo,
      angle: a.value,
      dihedralTo,
      dihedral: d.value,
      flags: Object.keys(flags).length ? flags : undefined,
    });
  }

  return rows;
}

/** Extracts 0-based scan coordinate (when exactly one coordinate is flagged S) and frozen coordinates (flagged F). */
export function extractZMatrixConstraints(rows: ZRow[]): {
  scan?: { atoms: number[]; start: number };
  frozen: number[][];
} {
  const scans: { atoms: number[]; start: number }[] = [];
  const frozen: number[][] = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r.flags) continue;
    if (r.bondTo !== undefined) {
      const bondAtoms = [i, r.bondTo - 1];
      if (r.flags.bond === 'S' && r.bond !== undefined) scans.push({ atoms: bondAtoms, start: r.bond });
      if (r.flags.bond === 'F') frozen.push(bondAtoms);
    }
    if (r.bondTo !== undefined && r.angleTo !== undefined) {
      const angAtoms = [i, r.bondTo - 1, r.angleTo - 1];
      if (r.flags.angle === 'S' && r.angle !== undefined) scans.push({ atoms: angAtoms, start: r.angle });
      if (r.flags.angle === 'F') frozen.push(angAtoms);
    }
    if (r.bondTo !== undefined && r.angleTo !== undefined && r.dihedralTo !== undefined) {
      const dihAtoms = [i, r.bondTo - 1, r.angleTo - 1, r.dihedralTo - 1];
      if (r.flags.dihedral === 'S' && r.dihedral !== undefined) scans.push({ atoms: dihAtoms, start: r.dihedral });
      if (r.flags.dihedral === 'F') frozen.push(dihAtoms);
    }
  }

  return {
    scan: scans.length === 1 ? scans[0] : undefined,
    frozen,
  };
}
