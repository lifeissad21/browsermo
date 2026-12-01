import type { JobRecord } from '../../shared/types';
import FREQ_SCALING from './data/frequency_scaling.json';
import NMR_TMS from './data/nmr_tms_shifts.json';

export {
  convertEnergy,
  ENERGY_UNITS,
  formatEnergy,
  getComparableEnergyHartree,
  getPrimaryEnergyHartree,
  parseUnit,
  PRIMARY_ENERGY_ORDER,
  type EnergyUnit,
} from './units';

// Scale factors are the NIST CCCBDB harmonic-frequency values, and the TMS shieldings are the
// reference set used by WebMO.

/** Normalises a basis-set name to the CCCBDB spelling: 6-31G(d) → 6-31G*, def2-TZVP → DEF2TZVP. */
export function normalizeBasis(basis: string): string {
  let b = basis.trim().toUpperCase().replace(/\s+/g, '');
  b = b.replace(/\(D,P\)$/, '**').replace(/\(D\)$/, '*');
  b = b.replace(/^DEF2-/, 'DEF2');
  return b;
}

/** Normalises method names: B3LYP-D3BJ → B3LYP, "DFT" isn't useful on its own. */
function normalizeMethod(method: string): string {
  return method
    .trim()
    .toUpperCase()
    .replace(/-D3\(?BJ\)?$|-D3$|-D$/, '')
    .replace(/^SCF$|^RHF$|^UHF$/, 'HF');
}

const FREQ_TABLE = FREQ_SCALING as Record<string, number>;
const NMR_TABLE = NMR_TMS as Record<string, { H: number; C: number }>;

/**
 * Suggested harmonic-frequency scale factor for a method/basis pair. Falls back to the same
 * method with any basis, then 1.0 (no scaling).
 */
export function suggestFrequencyScaleFactor(method?: string, basis?: string): { factor: number; source: string } {
  if (!method) return { factor: 1, source: 'none' };
  const m = normalizeMethod(method);
  if (FREQ_TABLE[m] !== undefined) return { factor: FREQ_TABLE[m], source: m };
  if (basis) {
    const key = `${m}/${normalizeBasis(basis)}`;
    if (FREQ_TABLE[key] !== undefined) return { factor: FREQ_TABLE[key], source: key };
  }
  const sameMethod = Object.keys(FREQ_TABLE).filter((k) => k.startsWith(`${m}/`));
  // Prefer a mid-sized basis as the fallback
  const pref = ['6-31G*', 'CC-PVDZ', '6-311G**', 'TZVP'];
  for (const p of pref) {
    const k = `${m}/${p}`;
    if (FREQ_TABLE[k] !== undefined) return { factor: FREQ_TABLE[k], source: `${k} (closest)` };
  }
  if (sameMethod.length > 0) return { factor: FREQ_TABLE[sameMethod[0]], source: `${sameMethod[0]} (closest)` };
  return { factor: 1, source: 'none' };
}

/** Pulls the method and basis out of a job (its request, or the "METHOD/basis · task" summary). */
export function jobMethodAndBasis(job: JobRecord): { method?: string; basis?: string } {
  const req = job.request;
  if (req?.psi4) {
    return { method: req.psi4.method === 'dft' ? req.psi4.functional : req.psi4.method, basis: req.psi4.basisSet };
  }
  if (req?.quantum) return { method: req.quantum.method, basis: req.quantum.basisSet };
  if (req?.mopac) return { method: req.mopac.hamiltonian };
  const m = job.configSummary.match(/^([^/·]+)\/([^·\s]+)/);
  if (m) return { method: m[1].trim(), basis: m[2].trim() };
  return { method: job.results?.method, basis: job.results?.basis };
}

/** TMS isotropic shielding (ppm) for ¹H and ¹³C at this level of theory, if tabulated. */
export function tmsReference(method?: string, basis?: string): { H?: number; C?: number; source: string } {
  if (method && basis) {
    const key = `${normalizeMethod(method)}/${normalizeBasis(basis)}`;
    const hit = NMR_TABLE[key];
    if (hit) return { ...hit, source: key };
  }
  // Generic B3LYP/6-31G* values are a reasonable default
  return { ...NMR_TABLE['B3LYP/6-31G*'], source: 'B3LYP/6-31G* (default)' };
}
