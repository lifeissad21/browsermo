import type {
  Atom,
  ExcitedState,
  Molecule,
  NmrShielding,
  NormalMode,
  ParsedResults,
  ScanPoint,
  TrajectoryFrame,
} from '../../shared/types.js';
import { getElement } from '../../src/chemistry/elements.js';
import { parseNboOutput } from './nbo.js';

const EV_NM_FACTOR = 1239.841984;

/**
 * Parses Gaussian harmonic frequency sections (`Frequencies --`, `IR Inten --`, and
 * `Atom  AN      X      Y      Z` displacement tables). Also reused by xTB for `g98.out`.
 */
export function parseGaussianFrequencies(text: string, preSplitLines?: string[]): NormalMode[] {
  const lines = preSplitLines ?? text.split(/\r?\n/);
  const normalModes: NormalMode[] = [];

  for (let i = 0; i < lines.length; i++) {
    const freqLine = lines[i].match(/^\s*Frequencies\s*--\s*(.+)$/);
    if (!freqLine) continue;

    const freqs = freqLine[1]
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((v) => Number.isFinite(v));
    if (freqs.length === 0) continue;

    const count = freqs.length;
    let irInts: (number | undefined)[] = Array(count).fill(undefined);
    let ramanActs: (number | undefined)[] = Array(count).fill(undefined);
    let vcdRots: (number | undefined)[] = Array(count).fill(undefined);
    let syms: (string | undefined)[] = Array(count).fill(undefined);

    // Symmetry labels typically appear one line above Frequencies --
    if (i > 0) {
      const prevTokens = lines[i - 1].trim().split(/\s+/);
      if (prevTokens.length === count && prevTokens.every((t) => /^[A-Za-z][A-Za-z0-9'"]*$/.test(t))) {
        syms = prevTokens;
      }
    }

    const displacements: [number, number, number][][] = Array.from({ length: count }, () => []);

    let j = i + 1;
    while (j < lines.length && j < i + 35) {
      const irMatch = lines[j].match(/^\s*IR Inten\s*--\s*(.+)$/);
      if (irMatch) {
        const vals = irMatch[1].trim().split(/\s+/).map(Number);
        irInts = Array.from({ length: count }, (_, k) => (Number.isFinite(vals[k]) ? vals[k] : undefined));
      }
      const ramanMatch = lines[j].match(/^\s*Raman Activ\s*--\s*(.+)$/);
      if (ramanMatch) {
        const vals = ramanMatch[1].trim().split(/\s+/).map(Number);
        ramanActs = Array.from({ length: count }, (_, k) => (Number.isFinite(vals[k]) ? vals[k] : undefined));
      }
      const vcdMatch = lines[j].match(/^\s*Rot\.\s*str\.\s*--\s*(.+)$/);
      if (vcdMatch) {
        const vals = vcdMatch[1].trim().split(/\s+/).map(Number);
        vcdRots = Array.from({ length: count }, (_, k) => (Number.isFinite(vals[k]) ? vals[k] : undefined));
      }
      if (/^\s*Atom\s+AN\s+X\s+Y\s+Z/i.test(lines[j])) {
        j++;
        while (j < lines.length) {
          const parts = lines[j].trim().split(/\s+/);
          if (parts.length < 5 || !/^\d+$/.test(parts[0]) || !/^\d+$/.test(parts[1])) break;
          const nums = parts.slice(2).map(Number);
          for (let k = 0; k < count; k++) {
            displacements[k].push([
              nums[k * 3] ?? 0,
              nums[k * 3 + 1] ?? 0,
              nums[k * 3 + 2] ?? 0,
            ]);
          }
          j++;
        }
        break;
      }
      j++;
    }

    for (let k = 0; k < count; k++) {
      normalModes.push({
        index: normalModes.length + 1,
        frequencyCm1: freqs[k],
        irIntensity: irInts[k],
        ramanActivity: ramanActs[k],
        vcdRotationalStrength: vcdRots[k],
        symmetry: syms[k],
        displacements: displacements[k],
      });
    }
    i = j - 1;
  }

  return normalModes;
}

function parseOrientationBlock(lines: string[], headerIdx: number): Atom[] {
  // Header is followed by 4 lines: "----", "Center Atomic Atomic Coordinates...", "Number Number Type X Y Z", "----"
  let i = headerIdx + 1;
  let dashes = 0;
  while (i < lines.length && dashes < 2) {
    if (/^\s*-{5,}/.test(lines[i])) dashes++;
    i++;
  }
  const atoms: Atom[] = [];
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^-{5,}/.test(trimmed)) break;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 6) break;
    const z = Number(parts[1]);
    const x = Number(parts[3]);
    const y = Number(parts[4]);
    const zCoord = Number(parts[5]);
    if (!Number.isInteger(z) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zCoord)) break;
    atoms.push({ element: getElement(z).symbol, x, y, z: zCoord });
    i++;
  }
  return atoms;
}

export function parseGaussianOutput(
  outputText: string,
  inputMolecule: Molecule,
  preSplitLines?: string[],
): ParsedResults {
  const lines = preSplitLines ?? outputText.split(/\r?\n/);
  const normalTermination = /Normal termination of Gaussian/i.test(outputText);

  const energies: ParsedResults['energies'] = {};
  const scfMatches = [...outputText.matchAll(/SCF Done:\s*E\([^)]+\)\s*=\s*([-0-9.]+)/g)];
  if (scfMatches.length > 0) {
    energies['SCF Energy'] = { value: Number(scfMatches[scfMatches.length - 1][1]), unit: 'Hartree' };
  }
  const mp2Matches = [...outputText.matchAll(/EUMP2\s*=\s*([-0-9.D+]+)/g)];
  if (mp2Matches.length > 0) {
    const val = Number(mp2Matches[mp2Matches.length - 1][1].replace(/D/gi, 'E'));
    if (Number.isFinite(val)) energies['MP2 Energy'] = { value: val, unit: 'Hartree' };
  }

  // ONIOM extrapolated energy and per-layer gridpoint energies
  const oniomMatches = [...outputText.matchAll(/ONIOM:\s*extrapolated energy\s*=\s*([-0-9.]+)/gi)];
  if (oniomMatches.length > 0) {
    const val = Number(oniomMatches[oniomMatches.length - 1][1]);
    if (Number.isFinite(val)) energies['ONIOM Energy'] = { value: val, unit: 'Hartree' };
  }
  const gridMatches = [
    ...outputText.matchAll(/ONIOM:\s*gridpoint\s+(\d+)\s+method:\s*(\S+)\s+system:\s*(\S+)\s+energy:\s*([-0-9.]+)/gi),
  ];
  for (const gm of gridMatches) {
    const val = Number(gm[4]);
    if (Number.isFinite(val)) {
      energies[`ONIOM Gridpoint ${gm[1]} (${gm[2]}/${gm[3]})`] = { value: val, unit: 'Hartree' };
    }
  }

  // Composite methods: CBS-QB3, G3, G4, G3MP2/G3(MP2), G4MP2/G4(MP2), W1BD
  const compPatterns: { prefix: string; label: string }[] = [
    { prefix: 'CBS-QB3', label: 'CBS-QB3' },
    { prefix: 'G4MP2', label: 'G4(MP2)' },
    { prefix: 'G4\\(MP2\\)', label: 'G4(MP2)' },
    { prefix: 'G4', label: 'G4' },
    { prefix: 'G3MP2', label: 'G3(MP2)' },
    { prefix: 'G3\\(MP2\\)', label: 'G3(MP2)' },
    { prefix: 'G3', label: 'G3' },
    { prefix: 'W1BD', label: 'W1BD' },
  ];
  for (const { prefix, label } of compPatterns) {
    const zeroK = outputText.match(new RegExp(`\\b${prefix}\\s*\\(0 K\\)\\s*=\\s*([-0-9.]+)`));
    if (zeroK) energies[`${label} (0 K)`] = { value: Number(zeroK[1]), unit: 'Hartree' };
    const compE = outputText.match(new RegExp(`\\b${prefix}\\s+Energy\\s*=\\s*([-0-9.]+)`));
    if (compE) energies[`${label} Energy`] = { value: Number(compE[1]), unit: 'Hartree' };
    const compH = outputText.match(new RegExp(`\\b${prefix}\\s+Enthalpy\\s*=\\s*([-0-9.]+)`));
    if (compH) energies[`${label} Enthalpy`] = { value: Number(compH[1]), unit: 'Hartree' };
    const compG = outputText.match(new RegExp(`\\b${prefix}\\s+Free Energy\\s*=\\s*([-0-9.]+)`));
    if (compG) energies[`${label} Free Energy`] = { value: Number(compG[1]), unit: 'Hartree' };
  }

  // Point group
  let pointGroup: string | undefined;
  const pgMatches = [...outputText.matchAll(/Full point group\s+(\S+)/g)];
  if (pgMatches.length > 0) pointGroup = pgMatches[pgMatches.length - 1][1];

  // Dipole moment
  let dipoleDebye: ParsedResults['dipoleDebye'];
  const dm = [
    ...outputText.matchAll(
      /Dipole moment \(field-independent basis, Debye\):\s*\n\s*X=\s*([-0-9.]+)\s+Y=\s*([-0-9.]+)\s+Z=\s*([-0-9.]+)\s+Tot=\s*([-0-9.]+)/g,
    ),
  ];
  if (dm.length > 0) {
    const last = dm[dm.length - 1];
    dipoleDebye = { x: Number(last[1]), y: Number(last[2]), z: Number(last[3]), total: Number(last[4]) };
  }

  // Geometries & optimization trajectory
  let lastAtoms: Atom[] | undefined;
  const trajectory: TrajectoryFrame[] = [];
  let pendingAtoms: Atom[] | undefined;
  for (let i = 0; i < lines.length; i++) {
    if (/Standard orientation:|Input orientation:/.test(lines[i])) {
      const atoms = parseOrientationBlock(lines, i);
      if (atoms.length > 0) {
        lastAtoms = atoms;
        if (/Standard orientation:/.test(lines[i]) || !pendingAtoms) {
          pendingAtoms = atoms;
        }
      }
      continue;
    }
    const scf = lines[i].match(/SCF Done:\s*E\([^)]+\)\s*=\s*([-0-9.]+)/);
    if (scf && pendingAtoms) {
      const e = Number(scf[1]);
      if (Number.isFinite(e)) {
        trajectory.push({ step: trajectory.length + 1, energyHartree: e, atoms: pendingAtoms });
        pendingAtoms = undefined;
      }
    }
  }

  // Normal modes
  const normalModes = parseGaussianFrequencies(outputText, lines);

  // Mulliken charges
  let mullikenCharges: ParsedResults['mullikenCharges'];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/Mulliken(?: atomic)? charges:/i.test(lines[i])) {
      const charges: { atomIndex: number; element: string; charge: number }[] = [];
      for (let j = i + 2; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (!trimmed || /^Sum of Mulliken/i.test(trimmed)) break;
        const parts = trimmed.split(/\s+/);
        if (parts.length < 3 || !/^\d+$/.test(parts[0])) break;
        const idx = Number(parts[0]) - 1;
        const charge = Number(parts[2]);
        if (Number.isFinite(charge)) {
          charges.push({ atomIndex: idx, element: parts[1], charge });
        }
      }
      if (charges.length > 0) {
        mullikenCharges = charges;
        break;
      }
    }
  }

  // Excited states (TD-DFT / CIS)
  const excitedStates: ExcitedState[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(
      /^\s*Excited State\s+(\d+):\s+(\S+)\s+([-0-9.]+)\s*eV\s+([-0-9.]+)\s*nm\s+f=([-0-9.]+)/,
    );
    if (!m) continue;
    const transitions: string[] = [];
    for (let j = i + 1; j < Math.min(lines.length, i + 20); j++) {
      const tm = lines[j].match(/^\s*(\d+[AB]?\s*(?:->|<-)\s*\d+[AB]?)\s+([-0-9.]+)/);
      if (tm) {
        transitions.push(`${tm[1].replace(/\s+/g, ' ')} (${tm[2]})`);
      } else if (/^\s*Excited State|\s*SavETr|^\s*$/.test(lines[j])) {
        break;
      }
    }
    const energyEv = Number(m[3]);
    const wavelengthNm = Number(m[4]);
    excitedStates.push({
      state: Number(m[1]),
      symmetry: m[2],
      energyEv,
      wavelengthNm: Number.isFinite(wavelengthNm) && wavelengthNm > 0 ? wavelengthNm : EV_NM_FACTOR / Math.max(energyEv, 1e-6),
      oscillatorStrength: Number(m[5]),
      transitions: transitions.length > 0 ? transitions.slice(0, 3).join('; ') : undefined,
    });
  }

  // NMR shieldings (SCF GIAO Magnetic shielding tensor)
  const nmrShieldings: NmrShielding[] = [];
  const nmrStart = lines.findIndex((l) => /SCF GIAO Magnetic shielding tensor/i.test(l));
  if (nmrStart !== -1) {
    for (let i = nmrStart + 1; i < lines.length; i++) {
      const m = lines[i].match(
        /^\s*(\d+)\s+([A-Za-z]{1,2})\s+Isotropic\s*=\s*([-0-9.]+)(?:\s+Anisotropy\s*=\s*([-0-9.]+))?/,
      );
      if (m) {
        nmrShieldings.push({
          atomIndex: Number(m[1]) - 1,
          element: m[2],
          isotropicPpm: Number(m[3]),
          anisotropyPpm: m[4] !== undefined ? Number(m[4]) : undefined,
        });
      } else if (nmrShieldings.length > 0 && /End of|Leave Link|Normal termination/i.test(lines[i])) {
        break;
      }
    }
  }

  // Summary of Optimized Potential Surface Scan
  let scan: ParsedResults['scan'];
  const scanIdx = lines.findIndex((l) => /Summary of Optimized Potential Surface Scan/i.test(l));
  if (scanIdx !== -1) {
    const coords: number[] = [];
    const energiesList: number[] = [];
    let label = 'Scan coordinate';
    let unit: 'Å' | '°' = 'Å';
    for (let i = scanIdx + 1; i < Math.min(lines.length, scanIdx + 200); i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^-{5,}$/.test(trimmed)) {
        if (energiesList.length > 0 && coords.length > 0) break;
        continue;
      }
      if (/^Eigenvalues\s*--/i.test(trimmed)) {
        const vals = trimmed
          .replace(/^Eigenvalues\s*--/i, '')
          .trim()
          .split(/\s+/)
          .map(Number)
          .filter((v) => Number.isFinite(v));
        energiesList.push(...vals);
      } else if (/^[RAD]\d+/i.test(trimmed) && coords.length < energiesList.length) {
        const parts = trimmed.split(/\s+/);
        if (coords.length === 0) {
          label = parts[0];
          unit = /^[AD]/i.test(parts[0]) ? '°' : 'Å';
        }
        const vals = parts.slice(1).map(Number).filter((v) => Number.isFinite(v));
        coords.push(...vals);
      }
    }
    const count = Math.min(coords.length, energiesList.length);
    if (count > 0) {
      const points: ScanPoint[] = Array.from({ length: count }, (_, idx) => ({
        coordinate: coords[idx],
        energyHartree: energiesList[idx],
      }));
      scan = { label, unit, points };
    }
  }

  // IRC path summary
  let ircPath: TrajectoryFrame[] | undefined;
  const ircIdx = lines.findIndex((l) => /Summary of reaction path following/i.test(l));
  if (ircIdx !== -1) {
    const pts: TrajectoryFrame[] = [];
    for (let i = ircIdx + 1; i < Math.min(lines.length, ircIdx + 300); i++) {
      const m = lines[i].match(/^\s*(\d+)\s+([-0-9.]+)\s+([-0-9.]+)/);
      if (m) {
        const step = Number(m[1]);
        const energyHartree = Number(m[2]);
        const trajAtoms = trajectory[pts.length]?.atoms ?? lastAtoms ?? inputMolecule.atoms;
        pts.push({ step, energyHartree, atoms: trajAtoms });
      } else if (pts.length > 0 && /^-{5,}|^\s*$/.test(lines[i])) {
        break;
      }
    }
    if (pts.length > 0) ircPath = pts;
  }

  // Thermochemistry
  const thermochemistry: Record<string, string> = {};
  const zpe = outputText.match(/Zero-point correction=\s*([-0-9.]+)/);
  if (zpe) thermochemistry['Zero-Point Energy (ZPE)'] = `${zpe[1]} Hartree`;
  const enth = outputText.match(/Sum of electronic and thermal Enthalpies=\s*([-0-9.]+)/);
  if (enth) thermochemistry['Thermal Enthalpy (H)'] = `${enth[1]} Hartree`;
  const gibbs = outputText.match(/Sum of electronic and thermal Free Energies=\s*([-0-9.]+)/);
  if (gibbs) thermochemistry['Gibbs Free Energy (G)'] = `${gibbs[1]} Hartree`;

  // Rotational constants (GHz)
  let rotationalConstantsGHz: [number, number, number] | undefined;
  const rotMatches = [
    ...outputText.matchAll(/Rotational constants \(GHZ\):\s*([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/g),
  ];
  if (rotMatches.length > 0) {
    const m = rotMatches[rotMatches.length - 1];
    rotationalConstantsGHz = [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  const finalMolecule: Molecule | undefined = lastAtoms
    ? {
        ...inputMolecule,
        bonds: lastAtoms.length === inputMolecule.atoms.length ? inputMolecule.bonds : undefined,
        atoms: lastAtoms.map((a, idx) => ({
          ...a,
          charge: mullikenCharges?.find((c) => c.atomIndex === idx)?.charge,
        })),
      }
    : undefined;

  const nbo = parseNboOutput(outputText, lines);

  return {
    normalTermination,
    pointGroup,
    energies,
    dipoleDebye,
    mullikenCharges,
    ...nbo,
    finalMolecule,
    trajectory: !ircPath && trajectory.length > 1 ? trajectory : undefined,
    normalModes: normalModes.length > 0 ? normalModes : undefined,
    thermochemistry: Object.keys(thermochemistry).length > 0 ? thermochemistry : undefined,
    excitedStates: excitedStates.length > 0 ? excitedStates : undefined,
    nmrShieldings: nmrShieldings.length > 0 ? nmrShieldings : undefined,
    scan,
    ircPath,
    rotationalConstantsGHz,
    errorMessage: normalTermination ? undefined : 'Gaussian did not terminate normally.',
  };
}
