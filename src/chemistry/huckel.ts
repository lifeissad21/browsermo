import type { Molecule } from '../../shared/types';
import type { VolumetricCube } from './cubeParser';
import { atomicNumber, getElement } from './elements';

const ANGSTROM_TO_BOHR = 1 / 0.529177210903;
const WOLFSBERG_HELMHOLZ_K = 1.75;
const MAX_BASIS_FUNCTIONS = 300;

/**
 * Single-zeta Slater exponents (bohr^-1) and valence state ionization energies Hii (eV).
 * Sources:
 * - R. Hoffmann, J. Chem. Phys. 39, 1397 (1963) (H, C)
 * - R. Hoffmann & W. N. Lipscomb / Alvarez & YAeHMOP standard EHT parameter tables (N, O, F, Si, P, S, Cl, Br, I)
 */
interface EhtElementParams {
  n: number;
  coreElectrons: number;
  zetaS: number;
  hiiS: number;
  zetaP?: number;
  hiiP?: number;
}

const EHT_PARAMS: Record<string, EhtElementParams> = {
  H: { n: 1, coreElectrons: 0, zetaS: 1.3, hiiS: -13.6 },
  C: { n: 2, coreElectrons: 2, zetaS: 1.625, hiiS: -21.4, zetaP: 1.625, hiiP: -11.4 },
  N: { n: 2, coreElectrons: 2, zetaS: 1.95, hiiS: -26.0, zetaP: 1.95, hiiP: -13.4 },
  O: { n: 2, coreElectrons: 2, zetaS: 2.275, hiiS: -32.3, zetaP: 2.275, hiiP: -14.8 },
  F: { n: 2, coreElectrons: 2, zetaS: 2.425, hiiS: -40.0, zetaP: 2.425, hiiP: -18.1 },
  Si: { n: 3, coreElectrons: 10, zetaS: 1.383, hiiS: -17.3, zetaP: 1.383, hiiP: -9.2 },
  P: { n: 3, coreElectrons: 10, zetaS: 1.6, hiiS: -18.6, zetaP: 1.6, hiiP: -14.0 },
  S: { n: 3, coreElectrons: 10, zetaS: 1.817, hiiS: -20.0, zetaP: 1.817, hiiP: -13.3 },
  Cl: { n: 3, coreElectrons: 10, zetaS: 2.033, hiiS: -30.0, zetaP: 2.033, hiiP: -15.0 },
  Br: { n: 4, coreElectrons: 28, zetaS: 2.588, hiiS: -22.07, zetaP: 2.131, hiiP: -13.1 },
  I: { n: 5, coreElectrons: 46, zetaS: 2.679, hiiS: -18.0, zetaP: 2.322, hiiP: -12.7 },
};

/**
 * Standard STO-3G expansion coefficients (Hehre, Stewart, Pople, J. Chem. Phys. 51, 2657 (1969))
 * for unit-exponent Slater orbitals; scaled by zeta^2 for arbitrary zeta.
 */
const STO3G: Record<string, { alpha: [number, number, number]; coeff: [number, number, number] }> = {
  '1s': { alpha: [0.109818, 0.405771, 2.22766], coeff: [0.444635, 0.535328, 0.154329] },
  '2s': { alpha: [0.0751386, 0.231031, 0.994203], coeff: [0.700115, 0.399513, -0.0999672] },
  '2p': { alpha: [0.0751386, 0.231031, 0.994203], coeff: [0.391957, 0.607684, 0.155916] },
  '3s': { alpha: [0.0442254, 0.107268, 0.371238], coeff: [0.761529, 0.391993, -0.21962] },
  '3p': { alpha: [0.0442254, 0.107268, 0.371238], coeff: [0.583575, 0.50636, -0.0105876] },
  '4s': { alpha: [0.0294086, 0.0641023, 0.193572], coeff: [0.752572, 0.436835, -0.289695] },
  '4p': { alpha: [0.0294086, 0.0641023, 0.193572], coeff: [0.640089, 0.478123, -0.0772508] },
};

export type AoType = 's' | 'px' | 'py' | 'pz';

export interface HuckelBasisFunction {
  atomIndex: number;
  element: string;
  n: number;
  type: AoType;
  zeta: number;
  hii: number;
  /** Center in Bohr. */
  center: [number, number, number];
  /** Primitive Gaussian exponents (bohr^-2). */
  alphas: [number, number, number];
  /** Primitive normalized contraction weights (scaled so self-overlap = 1). */
  weights: [number, number, number];
}

export interface HuckelResult {
  energiesEv: number[];
  /** MO coefficients: coefficients[mu][k] is AO mu's weight in MO k (column-major by MO). */
  coefficients: number[][];
  occupancies: number[];
  homoIndex: number;
  nElectrons: number;
  basis: HuckelBasisFunction[];
}

function normFactor(alpha: number, isP: boolean): number {
  const sNorm = Math.pow((2 * alpha) / Math.PI, 0.75);
  return isP ? sNorm * Math.sqrt(4 * alpha) : sNorm;
}

/** 1D overlap integral for Cartesian Gaussian primitives of angular momentum la, lb in {0, 1}. */
function overlap1D(a: number, b: number, alpha: number, beta: number, la: 0 | 1, lb: 0 | 1): number {
  const p = alpha + beta;
  const mu = (alpha * beta) / p;
  const diff = a - b;
  const pre = Math.sqrt(Math.PI / p) * Math.exp(-mu * diff * diff);
  if (la === 0 && lb === 0) return pre;
  const P = (alpha * a + beta * b) / p;
  if (la === 1 && lb === 0) return (P - a) * pre;
  if (la === 0 && lb === 1) return (P - b) * pre;
  return ((P - a) * (P - b) + 0.5 / p) * pre;
}

function angularTriple(type: AoType): [0 | 1, 0 | 1, 0 | 1] {
  if (type === 'px') return [1, 0, 0];
  if (type === 'py') return [0, 1, 0];
  if (type === 'pz') return [0, 0, 1];
  return [0, 0, 0];
}

/** Analytical STO-3G overlap integral between two valence s/p basis functions. */
export function contractedOverlap(a: HuckelBasisFunction, b: HuckelBasisFunction): number {
  const [lax, lay, laz] = angularTriple(a.type);
  const [lbx, lby, lbz] = angularTriple(b.type);
  let sum = 0;
  for (let i = 0; i < 3; i++) {
    const ai = a.alphas[i];
    const wi = a.weights[i];
    for (let j = 0; j < 3; j++) {
      const bj = b.alphas[j];
      const wj = b.weights[j];
      const ox = overlap1D(a.center[0], b.center[0], ai, bj, lax, lbx);
      const oy = overlap1D(a.center[1], b.center[1], ai, bj, lay, lby);
      const oz = overlap1D(a.center[2], b.center[2], ai, bj, laz, lbz);
      sum += wi * wj * ox * oy * oz;
    }
  }
  return sum;
}

function makeBasisFunction(
  atomIndex: number,
  element: string,
  n: number,
  type: AoType,
  zeta: number,
  hii: number,
  center: [number, number, number],
): HuckelBasisFunction {
  const isP = type !== 's';
  const shellKey = `${Math.min(n, 4)}${isP ? 'p' : 's'}`;
  const exp = STO3G[shellKey];
  const z2 = zeta * zeta;
  const alphas: [number, number, number] = [exp.alpha[0] * z2, exp.alpha[1] * z2, exp.alpha[2] * z2];
  const rawWeights: [number, number, number] = [
    exp.coeff[0] * normFactor(alphas[0], isP),
    exp.coeff[1] * normFactor(alphas[1], isP),
    exp.coeff[2] * normFactor(alphas[2], isP),
  ];
  const bf: HuckelBasisFunction = { atomIndex, element, n, type, zeta, hii, center, alphas, weights: rawWeights };
  const selfS = contractedOverlap(bf, bf);
  const invSqrt = selfS > 0 ? 1 / Math.sqrt(selfS) : 1;
  bf.weights = [rawWeights[0] * invSqrt, rawWeights[1] * invSqrt, rawWeights[2] * invSqrt];
  return bf;
}

/**
 * Symmetric matrix eigendecomposition via cyclic Jacobi rotations.
 * Returns eigenvalues sorted ascending and eigenvectors as columns: V[row * n + col].
 */
export function jacobiSymmetric(matrix: Float64Array, n: number): { values: number[]; vectors: Float64Array } {
  const a = new Float64Array(matrix);
  const v = new Float64Array(n * n);
  for (let i = 0; i < n; i++) v[i * n + i] = 1;

  const maxSweeps = 80;
  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOff = 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = Math.abs(a[p * n + q]);
        if (apq > maxOff) maxOff = apq;
      }
    }
    if (maxOff < 1e-11) break;

    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = a[p * n + q];
        if (Math.abs(apq) < 1e-13) continue;
        const app = a[p * n + p];
        const aqq = a[q * n + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        a[p * n + p] = app - t * apq;
        a[q * n + q] = aqq + t * apq;
        a[p * n + q] = 0;
        a[q * n + p] = 0;

        for (let r = 0; r < n; r++) {
          if (r === p || r === q) continue;
          const arp = a[r * n + p];
          const arq = a[r * n + q];
          a[r * n + p] = c * arp - s * arq;
          a[p * n + r] = a[r * n + p];
          a[r * n + q] = s * arp + c * arq;
          a[q * n + r] = a[r * n + q];
        }
        for (let r = 0; r < n; r++) {
          const vrp = v[r * n + p];
          const vrq = v[r * n + q];
          v[r * n + p] = c * vrp - s * vrq;
          v[r * n + q] = s * vrp + c * vrq;
        }
      }
    }
  }

  const order = Array.from({ length: n }, (_, i) => i).sort((i, j) => a[i * n + i] - a[j * n + j]);
  const values = order.map((i) => a[i * n + i]);
  const sortedV = new Float64Array(n * n);
  for (let col = 0; col < n; col++) {
    const src = order[col];
    for (let row = 0; row < n; row++) {
      sortedV[row * n + col] = v[row * n + src];
    }
  }
  return { values, vectors: sortedV };
}

/** Runs an Extended Hückel calculation on `molecule` in pure JS. */
export function runExtendedHuckel(molecule: Molecule): HuckelResult {
  if (molecule.atoms.length === 0) {
    throw new Error('Cannot run Extended Hückel on an empty structure.');
  }

  const basis: HuckelBasisFunction[] = [];
  let valenceElectrons = 0;

  for (let i = 0; i < molecule.atoms.length; i++) {
    const atom = molecule.atoms[i];
    const sym = getElement(atom.element).symbol;
    const params = EHT_PARAMS[sym];
    if (!params) {
      throw new Error(`Extended Hückel has no parameters for element "${sym}". Supported: ${Object.keys(EHT_PARAMS).join(', ')}.`);
    }
    const z = atomicNumber(sym);
    valenceElectrons += z - params.coreElectrons;
    const center: [number, number, number] = [
      atom.x * ANGSTROM_TO_BOHR,
      atom.y * ANGSTROM_TO_BOHR,
      atom.z * ANGSTROM_TO_BOHR,
    ];
    basis.push(makeBasisFunction(i, sym, params.n, 's', params.zetaS, params.hiiS, center));
    if (params.zetaP !== undefined && params.hiiP !== undefined) {
      basis.push(makeBasisFunction(i, sym, params.n, 'px', params.zetaP, params.hiiP, center));
      basis.push(makeBasisFunction(i, sym, params.n, 'py', params.zetaP, params.hiiP, center));
      basis.push(makeBasisFunction(i, sym, params.n, 'pz', params.zetaP, params.hiiP, center));
    }
  }

  const n = basis.length;
  if (n > MAX_BASIS_FUNCTIONS) {
    throw new Error(`Structure needs ${n} basis functions, exceeding the ${MAX_BASIS_FUNCTIONS}-function browser limit.`);
  }

  const nElectrons = valenceElectrons - molecule.charge;
  if (nElectrons < 0 || nElectrons > 2 * n) {
    throw new Error(`Invalid valence electron count (${nElectrons}) for ${n} basis functions.`);
  }

  // Overlap matrix S and Wolfsberg-Helmholz Hamiltonian H
  const S = new Float64Array(n * n);
  const H = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    S[i * n + i] = 1;
    H[i * n + i] = basis[i].hii;
    for (let j = i + 1; j < n; j++) {
      const sij = basis[i].atomIndex === basis[j].atomIndex ? 0 : contractedOverlap(basis[i], basis[j]);
      S[i * n + j] = sij;
      S[j * n + i] = sij;
      const hij = 0.5 * WOLFSBERG_HELMHOLZ_K * sij * (basis[i].hii + basis[j].hii);
      H[i * n + j] = hij;
      H[j * n + i] = hij;
    }
  }

  // Löwdin orthogonalization: X = S^(-1/2) = U diag(s^(-1/2)) U^T
  const sEig = jacobiSymmetric(S, n);
  const invSqrtS = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    if (sEig.values[k] < 1e-7) {
      throw new Error('Overlap matrix is nearly singular (check for overlapping atoms).');
    }
    invSqrtS[k] = 1 / Math.sqrt(sEig.values[k]);
  }
  const X = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) {
        sum += sEig.vectors[i * n + k] * invSqrtS[k] * sEig.vectors[j * n + k];
      }
      X[i * n + j] = sum;
      X[j * n + i] = sum;
    }
  }

  // H' = X^T H X = X H X (X is symmetric)
  const HX = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += H[i * n + k] * X[k * n + j];
      HX[i * n + j] = sum;
    }
  }
  const Hprime = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += X[i * n + k] * HX[k * n + j];
      Hprime[i * n + j] = sum;
      Hprime[j * n + i] = sum;
    }
  }

  const hEig = jacobiSymmetric(Hprime, n);

  // Back-transform C = X C'
  const coefficients: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let mu = 0; mu < n; mu++) {
    for (let mo = 0; mo < n; mo++) {
      let sum = 0;
      for (let k = 0; k < n; k++) sum += X[mu * n + k] * hEig.vectors[k * n + mo];
      coefficients[mu][mo] = sum;
    }
  }

  // Aufbau filling
  const occupancies = new Array<number>(n).fill(0);
  let rem = nElectrons;
  let homoIndex = -1;
  for (let k = 0; k < n && rem > 0; k++) {
    const occ = Math.min(2, rem);
    occupancies[k] = occ;
    rem -= occ;
    homoIndex = k;
  }

  return {
    energiesEv: hEig.values,
    coefficients,
    occupancies,
    homoIndex,
    nElectrons,
    basis,
  };
}

function evalBasisAt(bf: HuckelBasisFunction, xBohr: number, yBohr: number, zBohr: number): number {
  const dx = xBohr - bf.center[0];
  const dy = yBohr - bf.center[1];
  const dz = zBohr - bf.center[2];
  const r2 = dx * dx + dy * dy + dz * dz;
  let ang = 1;
  if (bf.type === 'px') ang = dx;
  else if (bf.type === 'py') ang = dy;
  else if (bf.type === 'pz') ang = dz;
  const rad =
    bf.weights[0] * Math.exp(-bf.alphas[0] * r2) +
    bf.weights[1] * Math.exp(-bf.alphas[1] * r2) +
    bf.weights[2] * Math.exp(-bf.alphas[2] * r2);
  return ang * rad;
}

function buildGridBox(molecule: Molecule, spacingAng: number, padAng = 3.0) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const a of molecule.atoms) {
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
    if (a.z < minZ) minZ = a.z;
    if (a.z > maxZ) maxZ = a.z;
  }
  const ox = minX - padAng;
  const oy = minY - padAng;
  const oz = minZ - padAng;
  const nx = Math.max(4, Math.ceil((maxX - minX + 2 * padAng) / spacingAng) + 1);
  const ny = Math.max(4, Math.ceil((maxY - minY + 2 * padAng) / spacingAng) + 1);
  const nz = Math.max(4, Math.ceil((maxZ - minZ + 2 * padAng) / spacingAng) + 1);
  return { origin: [ox, oy, oz] as [number, number, number], dims: [nx, ny, nz] as [number, number, number] };
}

/** Evaluates a single Extended Hückel MO on a 3D grid padded 3 Å around `molecule`. */
export function huckelOrbitalCube(
  result: HuckelResult,
  orbitalIndex: number,
  molecule: Molecule,
  spacing = 0.25,
): VolumetricCube {
  const { origin, dims } = buildGridBox(molecule, spacing, 3.0);
  const [nx, ny, nz] = dims;
  const values = new Float32Array(nx * ny * nz);
  const nBasis = result.basis.length;
  const moCoeffs = new Float64Array(nBasis);
  for (let mu = 0; mu < nBasis; mu++) moCoeffs[mu] = result.coefficients[mu][orbitalIndex] ?? 0;

  let minVal = Infinity;
  let maxVal = -Infinity;
  let idx = 0;
  for (let ix = 0; ix < nx; ix++) {
    const xb = (origin[0] + ix * spacing) * ANGSTROM_TO_BOHR;
    for (let iy = 0; iy < ny; iy++) {
      const yb = (origin[1] + iy * spacing) * ANGSTROM_TO_BOHR;
      for (let iz = 0; iz < nz; iz++) {
        const zb = (origin[2] + iz * spacing) * ANGSTROM_TO_BOHR;
        let v = 0;
        for (let mu = 0; mu < nBasis; mu++) {
          const c = moCoeffs[mu];
          if (Math.abs(c) < 1e-8) continue;
          v += c * evalBasisAt(result.basis[mu], xb, yb, zb);
        }
        values[idx++] = v;
        if (v < minVal) minVal = v;
        if (v > maxVal) maxVal = v;
      }
    }
  }

  return {
    comment1: `Extended Huckel MO #${orbitalIndex + 1}`,
    comment2: `E = ${(result.energiesEv[orbitalIndex] ?? 0).toFixed(3)} eV`,
    origin,
    dims,
    axes: [
      [spacing, 0, 0],
      [0, spacing, 0],
      [0, 0, spacing],
    ],
    values,
    minVal,
    maxVal,
  };
}

/** Evaluates the total valence electron density Σ_occ occ_k * ψ_k(r)^2 on a 3D grid. */
export function huckelDensityCube(
  result: HuckelResult,
  molecule: Molecule,
  spacing = 0.25,
): VolumetricCube {
  const { origin, dims } = buildGridBox(molecule, spacing, 3.0);
  const [nx, ny, nz] = dims;
  const values = new Float32Array(nx * ny * nz);
  const nBasis = result.basis.length;
  const occMOs: { idx: number; occ: number }[] = [];
  for (let k = 0; k < result.occupancies.length; k++) {
    if (result.occupancies[k] > 0) occMOs.push({ idx: k, occ: result.occupancies[k] });
  }
  const aoVals = new Float64Array(nBasis);

  let minVal = Infinity;
  let maxVal = -Infinity;
  let idx = 0;
  for (let ix = 0; ix < nx; ix++) {
    const xb = (origin[0] + ix * spacing) * ANGSTROM_TO_BOHR;
    for (let iy = 0; iy < ny; iy++) {
      const yb = (origin[1] + iy * spacing) * ANGSTROM_TO_BOHR;
      for (let iz = 0; iz < nz; iz++) {
        const zb = (origin[2] + iz * spacing) * ANGSTROM_TO_BOHR;
        for (let mu = 0; mu < nBasis; mu++) aoVals[mu] = evalBasisAt(result.basis[mu], xb, yb, zb);
        let rho = 0;
        for (const { idx: mo, occ } of occMOs) {
          let psi = 0;
          for (let mu = 0; mu < nBasis; mu++) psi += result.coefficients[mu][mo] * aoVals[mu];
          rho += occ * psi * psi;
        }
        values[idx++] = rho;
        if (rho < minVal) minVal = rho;
        if (rho > maxVal) maxVal = rho;
      }
    }
  }

  return {
    comment1: 'Extended Huckel Valence Electron Density',
    comment2: `${result.nElectrons} valence electrons`,
    origin,
    dims,
    axes: [
      [spacing, 0, 0],
      [0, spacing, 0],
      [0, 0, spacing],
    ],
    values,
    minVal,
    maxVal,
  };
}

/** In-memory registry of browser-computed Hückel jobs & inline cubes so the Orbitals tab can render them without HTTP. */
export const inlineHuckelStore = new Map<string, { result: HuckelResult; molecule: Molecule }>();
export const inlineCubeStore = new Map<string, VolumetricCube>();
