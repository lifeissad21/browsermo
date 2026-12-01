import type { ParsedResults } from '../../shared/types.js';

export interface NboParsed {
  naturalCharges?: ParsedResults['naturalCharges'];
  nbos?: ParsedResults['nbos'];
  nboInteractions?: ParsedResults['nboInteractions'];
}

/** Extracts 0-based atom indices from NBO labels like "BD ( 1) C  1 - O  2" or "LP ( 1) O  2". */
function extractNboAtoms(label: string): number[] {
  const atoms: number[] = [];
  for (const m of label.matchAll(/[A-Za-z]{1,2}\s+(\d+)/g)) {
    const idx = Number.parseInt(m[1], 10) - 1;
    if (Number.isInteger(idx) && idx >= 0 && !atoms.includes(idx)) atoms.push(idx);
  }
  return atoms;
}

/**
 * Parses NBO 3 / NBO 7 sections shared by Gaussian (`Pop=NBO`) and ORCA (`! NBO`):
 * - Summary of Natural Population Analysis -> naturalCharges
 * - NATURAL BOND ORBITALS (Summary) -> nbos
 * - SECOND ORDER PERTURBATION THEORY ANALYSIS -> nboInteractions
 */
export function parseNboOutput(outputText: string, preSplitLines?: string[]): NboParsed {
  const lines = preSplitLines ?? outputText.split(/\r?\n/);

  // 1. Summary of Natural Population Analysis
  let naturalCharges: ParsedResults['naturalCharges'];
  const npaIdx = lines.findIndex((l) => /Summary of Natural Population Analysis/i.test(l));
  if (npaIdx !== -1) {
    const charges: { atomIndex: number; element: string; charge: number }[] = [];
    for (let i = npaIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^={5,}|^\*\s*Total/i.test(trimmed) && charges.length > 0) break;
      // "  O    1   -0.91234    1.99980    6.90123    0.01131    8.91234"
      const m = trimmed.match(/^([A-Za-z]{1,2})\s+(\d+)\s+([-0-9.]+)/);
      if (m) {
        const charge = Number(m[3]);
        if (Number.isFinite(charge)) {
          charges.push({ atomIndex: Number(m[2]) - 1, element: m[1], charge });
        }
      }
    }
    if (charges.length > 0) naturalCharges = charges;
  }

  // 2. NATURAL BOND ORBITALS (Summary)
  let nbos: ParsedResults['nbos'];
  const sumIdx = lines.findIndex((l) => /NATURAL BOND ORBITALS\s*\(Summary\)/i.test(l));
  if (sumIdx !== -1) {
    const list: NonNullable<ParsedResults['nbos']> = [];
    for (let i = sumIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^Total Lewis|^Total non-Lewis|^={5,}/i.test(trimmed) && list.length > 0) break;
      // "    1. BD ( 1) O  1 - H  2             1.99812    -0.78123"
      // "    3. LP ( 1) O  1                    1.99740    -0.84210"
      // "   10. BD*( 1) O  1 - H  2             0.00120     0.52100"
      const m = trimmed.match(
        /^(\d+)\.\s+([A-Z]{2}\*?)\s*\(\s*\d+\)\s+(.+?)\s+([-+]?\d+\.\d+)\s+([-+]?\d+\.\d+)(?:\s|$)/,
      );
      if (m) {
        const index = Number(m[1]);
        const type = m[2];
        const atomDesc = m[3].trim();
        const occupancy = Number(m[4]);
        const energyHartree = Number(m[5]);
        if (Number.isFinite(occupancy) && Number.isFinite(energyHartree)) {
          list.push({
            index,
            type,
            atoms: extractNboAtoms(atomDesc),
            occupancy,
            energyHartree,
          });
        }
      }
    }
    if (list.length > 0) nbos = list;
  }

  // 3. SECOND ORDER PERTURBATION THEORY ANALYSIS
  let nboInteractions: ParsedResults['nboInteractions'];
  const sopIdx = lines.findIndex((l) => /SECOND ORDER PERTURBATION THEORY ANALYSIS/i.test(l));
  if (sopIdx !== -1) {
    const list: NonNullable<ParsedResults['nboInteractions']> = [];
    for (let i = sopIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/NATURAL BOND ORBITALS\s*\(Summary\)|^\*{10,}/i.test(trimmed) && list.length > 0) break;
      // "    3. LP ( 2) O  1        /  10. BD*( 1) C  2 - H  3      12.45    0.82    0.091"
      // or without slash: "    3. LP ( 2) O  1          10. BD*( 1) C  2 - H  3      12.45    0.82    0.091"
      const m = trimmed.match(
        /^\d+\.\s+([A-Z]{2}\*?\s*\(\s*\d+\)[^/]+?)\s+(?:\/\s*)?\d+\.\s+([A-Z]{2}\*?\s*\(\s*\d+\).+?)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)$/,
      );
      if (m) {
        const donor = m[1].trim().replace(/\s+/g, ' ');
        const acceptor = m[2].trim().replace(/\s+/g, ' ');
        const energyKcal = Number(m[3]);
        if (Number.isFinite(energyKcal)) {
          list.push({
            donor,
            acceptor,
            energyKcal,
            donorAtoms: extractNboAtoms(donor),
            acceptorAtoms: extractNboAtoms(acceptor),
          });
        }
      }
    }
    if (list.length > 0) nboInteractions = list;
  }

  return { naturalCharges, nbos, nboInteractions };
}
