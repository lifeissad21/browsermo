import type { JobRecord, ParsedResults } from '../../shared/types';

export type EnergyUnit = 'hartree' | 'kcal/mol' | 'kJ/mol' | 'eV' | 'cm-1';

export const ENERGY_UNITS: { id: EnergyUnit; label: string }[] = [
  { id: 'hartree', label: 'Hartree' },
  { id: 'kcal/mol', label: 'kcal/mol' },
  { id: 'kJ/mol', label: 'kJ/mol' },
  { id: 'eV', label: 'eV' },
  { id: 'cm-1', label: 'cm⁻¹' },
];

/** How many of each unit make one Hartree. */
const PER_HARTREE: Record<EnergyUnit, number> = {
  hartree: 1,
  'kcal/mol': 627.509474,
  'kJ/mol': 2625.499639,
  eV: 27.211386246,
  'cm-1': 219474.6313705,
};

/** Maps the unit strings parsers emit ("Hartree", "kcal/mol", "eV", "Ry", …) onto EnergyUnit. */
export function parseUnit(unit: string): EnergyUnit | 'Ry' | null {
  const u = unit.trim().toLowerCase();
  if (u === 'hartree' || u === 'eh' || u === 'au' || u === 'a.u.') return 'hartree';
  if (u === 'kcal/mol') return 'kcal/mol';
  if (u === 'kj/mol') return 'kJ/mol';
  if (u === 'ev') return 'eV';
  if (u === 'cm-1' || u === 'cm^-1') return 'cm-1';
  if (u === 'ry') return 'Ry';
  return null;
}

export function convertEnergy(value: number, from: string, to: EnergyUnit): number | null {
  const f = parseUnit(from);
  if (!f) return null;
  const hartree = f === 'Ry' ? value / 2 : value / PER_HARTREE[f];
  return hartree * PER_HARTREE[to];
}

export function formatEnergy(value: number, unit: EnergyUnit): string {
  const digits = unit === 'hartree' ? 8 : unit === 'cm-1' ? 1 : unit === 'eV' ? 5 : 4;
  return value.toFixed(digits);
}

/** Labels in preference order for the single number that represents a job's total energy. */
export const PRIMARY_ENERGY_ORDER = [
  'CBS-QB3 Free Energy',
  'G4 Free Energy',
  'G3 Free Energy',
  'W1BD Free Energy',
  'G4(MP2) Free Energy',
  'G3(MP2) Free Energy',
  'Composite Free Energy',
  'CBS-QB3 Enthalpy',
  'G4 Enthalpy',
  'G3 Enthalpy',
  'W1BD Enthalpy',
  'CBS-QB3 (0 K)',
  'G4 (0 K)',
  'G3 (0 K)',
  'W1BD (0 K)',
  'G4(MP2) (0 K)',
  'G3(MP2) (0 K)',
  'Composite Energy',
  'ONIOM Energy',
  'CCSD(T) Energy',
  'CCSD Energy',
  'MP4 Energy',
  'MP2 Energy',
  'DFT Energy',
  'SCF Energy',
  'Total Energy',
  'Current Energy',
  'Potential Energy',
  'Force Field Energy',
];

/** The job's main total energy in Hartree (undefined if it only reports e.g. a heat of formation). */
export function getPrimaryEnergyHartree(results: ParsedResults | undefined): number | undefined {
  if (!results) return undefined;
  const entries = Object.entries(results.energies);
  const pick =
    PRIMARY_ENERGY_ORDER.map((k) => entries.find(([label]) => label === k)).find(Boolean) ??
    entries.find(([, v]) => parseUnit(v.unit) === 'hartree');
  if (!pick) return undefined;
  const h = convertEnergy(pick[1].value, pick[1].unit, 'hartree');
  return h ?? undefined;
}

/** Same as getPrimaryEnergyHartree but falls back to a heat of formation (kcal/mol → Hartree). */
export function getComparableEnergyHartree(job: JobRecord): number | undefined {
  const primary = getPrimaryEnergyHartree(job.results);
  if (primary !== undefined) return primary;
  const hof = job.results?.energies['Heat of Formation'];
  return hof ? (convertEnergy(hof.value, hof.unit, 'hartree') ?? undefined) : undefined;
}
