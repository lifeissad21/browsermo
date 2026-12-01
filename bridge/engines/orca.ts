import fs from 'node:fs';
import path from 'node:path';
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
import { parseMultiFrameXyz } from './xtb.js';
import { parseNboOutput } from './nbo.js';

const AU_TO_DEBYE = 2.5417464519;
const EV_NM_FACTOR = 1239.841984;
const CM1_TO_EV = 1 / 8065.54429;

function parseOrcaCoordsAt(lines: string[], headerIdx: number): Atom[] {
  const atoms: Atom[] = [];
  let i = headerIdx + 1;
  while (i < lines.length && (/^\s*-{3,}/.test(lines[i]) || !lines[i].trim())) i++;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^-{3,}/.test(trimmed)) break;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) break;
    const elem = parts[0];
    const x = Number(parts[1]);
    const y = Number(parts[2]);
    const z = Number(parts[3]);
    if (!/^[A-Za-z]{1,2}$/.test(elem) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) break;
    atoms.push({ element: elem, x, y, z });
    i++;
  }
  return atoms;
}

export function parseOrcaOutput(
  outputText: string,
  inputMolecule: Molecule,
  preSplitLines?: string[],
  workDir?: string,
): ParsedResults {
  const lines = preSplitLines ?? outputText.split(/\r?\n/);
  const normalTermination = /ORCA TERMINATED NORMALLY/i.test(outputText);

  const energies: ParsedResults['energies'] = {};
  const eMatches = [...outputText.matchAll(/FINAL SINGLE POINT ENERGY\s+([-0-9.]+)/g)];
  if (eMatches.length > 0) {
    energies['Total Energy'] = { value: Number(eMatches[eMatches.length - 1][1]), unit: 'Hartree' };
  }
  // ORCA 5+ Compound jobs print a summary block at the end with lines such as
  // "CBS-QB3 Energy = -76.345..." or "FINAL COMPOUND ENERGY ... -76.345..." or "Compound energy: -76.345..."
  const compG = outputText.match(/(?:CBS-QB3|G3|G4|W1BD)\s+Free Energy\s*[:=]\s*([-0-9.]+)/i);
  if (compG) energies['Composite Free Energy'] = { value: Number(compG[1]), unit: 'Hartree' };
  const compE = outputText.match(/(?:FINAL COMPOUND ENERGY|Compound\s+[Ee]nergy|(?:CBS-QB3|G3|G4|W1BD)\s+Energy)\s*[:=]?\s*([-0-9.]+)/);
  if (compE) energies['Composite Energy'] = { value: Number(compE[1]), unit: 'Hartree' };

  // ORCA QM/MM energy breakdown if present
  const qmmmTot = [...outputText.matchAll(/QM\/(?:MM|XTB)\s+Total\s+Energy\s*[:=]\s*([-0-9.]+)/gi)];
  if (qmmmTot.length > 0) {
    energies['ONIOM Energy'] = { value: Number(qmmmTot[qmmmTot.length - 1][1]), unit: 'Hartree' };
  }
  const qmPart = [...outputText.matchAll(/QM\s+(?:Region\s+)?Energy\s*[:=]\s*([-0-9.]+)/gi)];
  if (qmPart.length > 0) {
    energies['QM Layer Energy'] = { value: Number(qmPart[qmPart.length - 1][1]), unit: 'Hartree' };
  }
  const mmPart = [...outputText.matchAll(/(?:MM|XTB)\s+(?:Region\s+)?Energy\s*[:=]\s*([-0-9.]+)/gi)];
  if (mmPart.length > 0) {
    energies['Low Layer Energy'] = { value: Number(mmPart[mmPart.length - 1][1]), unit: 'Hartree' };
  }

  // Dipole moment (ORCA reports a.u.)
  let dipoleDebye: ParsedResults['dipoleDebye'];
  const dm = outputText.match(/Total Dipole Moment\s*:\s*([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/);
  if (dm) {
    const x = Number(dm[1]) * AU_TO_DEBYE;
    const y = Number(dm[2]) * AU_TO_DEBYE;
    const z = Number(dm[3]) * AU_TO_DEBYE;
    dipoleDebye = { x, y, z, total: Math.hypot(x, y, z) };
  }

  // Geometries and optimization trajectory
  let lastAtoms: Atom[] | undefined;
  let pendingAtoms: Atom[] | undefined;
  const trajectory: TrajectoryFrame[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/CARTESIAN COORDINATES \(ANGSTROEM\)/i.test(lines[i])) {
      const atoms = parseOrcaCoordsAt(lines, i);
      if (atoms.length > 0) {
        lastAtoms = atoms;
        pendingAtoms = atoms;
      }
      continue;
    }
    const em = lines[i].match(/FINAL SINGLE POINT ENERGY\s+([-0-9.]+)/);
    if (em && pendingAtoms) {
      const e = Number(em[1]);
      if (Number.isFinite(e)) {
        trajectory.push({ step: trajectory.length + 1, energyHartree: e, atoms: pendingAtoms });
        pendingAtoms = undefined;
      }
    }
  }

  // Mulliken charges
  let mullikenCharges: ParsedResults['mullikenCharges'];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/MULLIKEN ATOMIC CHARGES/i.test(lines[i])) {
      const charges: { atomIndex: number; element: string; charge: number }[] = [];
      for (let j = i + 2; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (!trimmed || /^Sum of atomic charges/i.test(trimmed)) break;
        const m = trimmed.match(/^(\d+)\s+([A-Za-z]{1,2})\s*:\s*([-0-9.]+)/);
        if (!m) break;
        charges.push({ atomIndex: Number(m[1]), element: m[2], charge: Number(m[3]) });
      }
      if (charges.length > 0) {
        mullikenCharges = charges;
        break;
      }
    }
  }

  // Vibrational frequencies, normal modes, and IR spectrum
  const freqMap = new Map<number, number>();
  const vibIdx = lines.findIndex((l) => /^\s*VIBRATIONAL FREQUENCIES\s*$/i.test(l));
  if (vibIdx !== -1) {
    for (let i = vibIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (freqMap.size > 0 && !trimmed) break;
      const m = trimmed.match(/^(\d+):\s+([-0-9.]+)\s+cm\*\*-1/);
      if (m) {
        freqMap.set(Number(m[1]), Number(m[2]));
      }
    }
  }

  const irMap = new Map<number, number>();
  const irIdx = lines.findIndex((l) => /^\s*IR SPECTRUM\s*$/i.test(l));
  if (irIdx !== -1) {
    let kmCol = -1;
    let t2Col = -1;
    for (let i = irIdx + 1; i < Math.min(lines.length, irIdx + 12); i++) {
      if (/km\/mol/i.test(lines[i]) || /T\*\*2/i.test(lines[i])) {
        const cols = lines[i].trim().split(/\s+/);
        // Header after "Mode freq" columns; locate index relative to numeric tokens after "idx:"
        // Standard ORCA 5: "Mode   freq   eps   Int   T**2   TX   TY   TZ" -> Int (km/mol) is token 3, T**2 is token 4
        // Standard ORCA 4: "Mode   freq   T**2   TX   TY   TZ" -> T**2 is token 2
        if (/Int/i.test(lines[i]) || /km\/mol/i.test(lines[i])) {
          kmCol = cols.findIndex((c) => /Int|km\/mol/i.test(c));
        }
        t2Col = cols.findIndex((c) => /T\*\*2/i.test(c));
      }
    }
    for (let i = irIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (irMap.size > 0 && (!trimmed || /^The first frequency/i.test(trimmed))) break;
      const m = trimmed.match(/^(\d+):\s+(.+)$/);
      if (!m) continue;
      const modeIdx = Number(m[1]);
      const nums = m[2]
        .replace(/[()]/g, ' ')
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((v) => Number.isFinite(v));
      // nums[0] = freq; ORCA 5 has [freq, eps, Int(km/mol), T**2, TX, TY, TZ]; ORCA 4 has [freq, T**2, TX, TY, TZ]
      let intensity: number | undefined;
      if (nums.length >= 6) {
        // ORCA 5+: prefer km/mol (index 2), fall back to T**2 (index 3)
        intensity = kmCol >= 0 && kmCol - 1 < nums.length ? nums[2] : nums[2];
      } else if (nums.length >= 2) {
        intensity = t2Col >= 0 && nums.length > 1 ? nums[1] : nums[1];
      }
      if (intensity !== undefined && Number.isFinite(intensity)) {
        irMap.set(modeIdx, intensity);
      }
    }
  }

  // Normal modes (6-column blocks, 3*N rows x 3*N columns)
  const nAtoms = lastAtoms?.length ?? inputMolecule.atoms.length;
  const nCoords = nAtoms * 3;
  const modeCols = new Map<number, number[]>();
  const nmIdx = lines.findIndex((l) => /^\s*NORMAL MODES\s*$/i.test(l));
  if (nmIdx !== -1 && nCoords > 0) {
    let i = nmIdx + 1;
    // Advance past intro lines until first column header line (integers only)
    while (i < lines.length && i < nmIdx + 20) {
      if (/^\s*\d+(\s+\d+)*\s*$/.test(lines[i])) break;
      i++;
    }
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        if (modeCols.size > 0) break;
        i++;
        continue;
      }
      if (/^\d+(\s+\d+)*$/.test(trimmed)) {
        const colIndices = trimmed.split(/\s+/).map(Number);
        for (const c of colIndices) {
          if (!modeCols.has(c)) modeCols.set(c, new Array(nCoords).fill(0));
        }
        i++;
        while (i < lines.length) {
          const rowParts = lines[i].trim().split(/\s+/);
          if (rowParts.length < 2 || !/^\d+$/.test(rowParts[0])) break;
          // If the second token is an integer with no decimal point, it's the next block header
          if (/^\d+$/.test(rowParts[1]) && !rowParts[1].includes('.')) break;
          const rowIdx = Number(rowParts[0]);
          if (rowIdx < nCoords) {
            for (let k = 0; k < colIndices.length && k + 1 < rowParts.length; k++) {
              const val = Number(rowParts[k + 1]);
              if (Number.isFinite(val)) modeCols.get(colIndices[k])![rowIdx] = val;
            }
          }
          i++;
        }
        continue;
      }
      break;
    }
  }

  // RAMAN SPECTRUM table: "  6:    1625.12   12.345678   0.123456" (Mode  freq  Activity  Depolarization)
  const ramanMap = new Map<number, number>();
  const ramanIdx = lines.findIndex((l) => /^\s*RAMAN SPECTRUM\s*$/i.test(l));
  if (ramanIdx !== -1) {
    for (let i = ramanIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed && ramanMap.size > 0) break;
      if (/^\s*The first frequency|^\s*Notes:/i.test(lines[i])) break;
      const m = trimmed.match(/^(\d+):\s+([-0-9.]+)\s+([-0-9.]+)/);
      if (m) {
        const modeIdx = Number(m[1]);
        const activity = Number(m[3]);
        if (Number.isFinite(activity)) ramanMap.set(modeIdx, activity);
      }
    }
  }

  const normalModes: NormalMode[] = [];
  for (const [modeIdx, freq] of [...freqMap.entries()].sort((a, b) => a[0] - b[0])) {
    // Skip exact-zero translational/rotational modes
    if (Math.abs(freq) < 1e-3 && !irMap.has(modeIdx) && !ramanMap.has(modeIdx)) continue;
    const col = modeCols.get(modeIdx);
    const displacements: [number, number, number][] = [];
    if (col && nAtoms > 0) {
      for (let a = 0; a < nAtoms; a++) {
        displacements.push([col[a * 3] ?? 0, col[a * 3 + 1] ?? 0, col[a * 3 + 2] ?? 0]);
      }
    }
    normalModes.push({
      index: normalModes.length + 1,
      frequencyCm1: freq,
      irIntensity: irMap.get(modeIdx),
      ramanActivity: ramanMap.get(modeIdx),
      displacements,
    });
  }

  // Excited states: ABSORPTION SPECTRUM VIA TRANSITION ELECTRIC DIPOLE MOMENTS
  const excitedStates: ExcitedState[] = [];
  const absIdx = lines.findIndex((l) => /ABSORPTION SPECTRUM VIA TRANSITION ELECTRIC DIPOLE MOMENTS/i.test(l));
  if (absIdx !== -1) {
    let i = absIdx + 1;
    // Skip header lines until dashed separator
    let dashes = 0;
    while (i < lines.length && i < absIdx + 12) {
      if (/^\s*-{5,}/.test(lines[i])) {
        dashes++;
        if (dashes >= 2) {
          i++;
          break;
        }
      }
      i++;
    }
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^-{5,}/.test(trimmed)) break;
      // ORCA 5: "  1   36480.2    274.1   0.042100000   0.01234  ..."
      // ORCA 6: "  0-1A  ->  1-1A   4.523  36480.2  274.1  0.042100000  ..."
      const orca6 = trimmed.match(
        /^\S+\s*->\s*(\d+)-?(\S*)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/,
      );
      if (orca6) {
        const energyEv = Number(orca6[3]);
        const wavelengthNm = Number(orca6[5]);
        excitedStates.push({
          state: Number(orca6[1]),
          symmetry: orca6[2] || undefined,
          energyEv,
          wavelengthNm: Number.isFinite(wavelengthNm) && wavelengthNm > 0 ? wavelengthNm : EV_NM_FACTOR / Math.max(energyEv, 1e-6),
          oscillatorStrength: Number(orca6[6]),
        });
        i++;
        continue;
      }
      const parts = trimmed.split(/\s+/);
      if (parts.length >= 4 && /^\d+$/.test(parts[0])) {
        const state = Number(parts[0]);
        const col1 = Number(parts[1]); // cm^-1 in ORCA 5, or eV if small
        const wavelengthNm = Number(parts[2]);
        const f = Number(parts[3]);
        if (Number.isFinite(col1) && Number.isFinite(wavelengthNm) && Number.isFinite(f)) {
          const energyEv = col1 > 50 ? col1 * CM1_TO_EV : col1;
          excitedStates.push({
            state,
            energyEv,
            wavelengthNm,
            oscillatorStrength: f,
          });
        }
      }
      i++;
    }
  }

  // NMR shieldings: CHEMICAL SHIELDING SUMMARY (ppm)
  const nmrShieldings: NmrShielding[] = [];
  const nmrIdx = lines.findIndex((l) => /CHEMICAL SHIELDING SUMMARY \(ppm\)/i.test(l));
  if (nmrIdx !== -1) {
    for (let i = nmrIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (nmrShieldings.length > 0 && (!trimmed || /^-{5,}/.test(trimmed))) break;
      const m = trimmed.match(/^(\d+)\s+([A-Za-z]{1,2})\s+([-0-9.]+)(?:\s+([-0-9.]+))?/);
      if (m) {
        nmrShieldings.push({
          atomIndex: Number(m[1]),
          element: m[2],
          isotropicPpm: Number(m[3]),
          anisotropyPpm: m[4] !== undefined ? Number(m[4]) : undefined,
        });
      }
    }
  }

  // Surface scan: The Calculated Surface using the 'Actual Energy'
  let scan: ParsedResults['scan'];
  const scanIdx = lines.findIndex((l) => /The Calculated Surface using the 'Actual Energy'/i.test(l));
  if (scanIdx !== -1) {
    const points: ScanPoint[] = [];
    for (let i = scanIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) {
        if (points.length > 0) break;
        continue;
      }
      const m = trimmed.match(/^([-0-9.]+)\s+([-0-9.]+)$/);
      if (m) {
        points.push({ coordinate: Number(m[1]), energyHartree: Number(m[2]) });
      } else if (points.length > 0) {
        break;
      }
    }
    if (points.length > 0) {
      const isAngle = points.some((p) => Math.abs(p.coordinate) > 10);
      scan = { label: 'Scan coordinate', unit: isAngle ? '°' : 'Å', points };
    }
  }

  // IRC PATH SUMMARY
  let ircPath: TrajectoryFrame[] | undefined;
  const ircIdx = lines.findIndex((l) => /IRC PATH SUMMARY/i.test(l));
  if (ircIdx !== -1) {
    const pts: TrajectoryFrame[] = [];
    for (let i = ircIdx + 1; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (pts.length > 0 && (!trimmed || /^-{5,}/.test(trimmed))) break;
      const m = trimmed.match(/^(\d+)\s+([-0-9.]+)\s+([-0-9.]+)/);
      if (m) {
        const step = Number(m[1]);
        const energyHartree = Number(m[2]);
        const atoms = trajectory[pts.length]?.atoms ?? lastAtoms ?? inputMolecule.atoms;
        pts.push({ step, energyHartree, atoms });
      }
    }
    if (pts.length > 0) ircPath = pts;
  }

  // Thermochemistry
  const thermochemistry: Record<string, string> = {};
  const zpe = outputText.match(/Zero point energy\s*\.\.\.\s*([-0-9.]+)\s*Eh/i);
  if (zpe) thermochemistry['Zero-Point Energy (ZPE)'] = `${zpe[1]} Hartree`;
  const enth = outputText.match(/Total enthalpy\s*\.\.\.\s*([-0-9.]+)\s*Eh/i);
  if (enth) thermochemistry['Thermal Enthalpy (H)'] = `${enth[1]} Hartree`;
  const gibbs = outputText.match(/Final Gibbs free energy\s*\.\.\.\s*([-0-9.]+)\s*Eh/i);
  if (gibbs) thermochemistry['Gibbs Free Energy (G)'] = `${gibbs[1]} Hartree`;

  // Rotational constants in MHz -> GHz
  let rotationalConstantsGHz: [number, number, number] | undefined;
  const rotMatches = [
    ...outputText.matchAll(/Rotational constants in MHz\s*:\s*([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/gi),
  ];
  if (rotMatches.length > 0) {
    const m = rotMatches[rotMatches.length - 1];
    rotationalConstantsGHz = [Number(m[1]) / 1000, Number(m[2]) / 1000, Number(m[3]) / 1000];
  }

  // MD trajectory from trajectory.xyz when present
  let md: ParsedResults['md'];
  if (workDir) {
    const trjPath = path.join(workDir, 'trajectory.xyz');
    if (fs.existsSync(trjPath)) {
      const framesRaw = parseMultiFrameXyz(fs.readFileSync(trjPath, 'utf8'));
      if (framesRaw.length > 0) {
        const frames: TrajectoryFrame[] = framesRaw.map((f, idx) => ({
          step: idx + 1,
          energyHartree: f.energyHartree,
          atoms: f.atoms,
        }));
        const timeFs = framesRaw.map((f, idx) => {
          const tm = f.comment.match(/t\s*=\s*([0-9.]+)\s*fs/i);
          return tm ? Number(tm[1]) : idx;
        });
        md = { frames, timeFs };
        if (!lastAtoms) lastAtoms = framesRaw[framesRaw.length - 1].atoms;
      }
    }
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
    energies,
    dipoleDebye,
    mullikenCharges,
    ...nbo,
    finalMolecule,
    trajectory: !ircPath && !md && trajectory.length > 1 ? trajectory : undefined,
    normalModes: normalModes.length > 0 ? normalModes : undefined,
    thermochemistry: Object.keys(thermochemistry).length > 0 ? thermochemistry : undefined,
    excitedStates: excitedStates.length > 0 ? excitedStates : undefined,
    nmrShieldings: nmrShieldings.length > 0 ? nmrShieldings : undefined,
    scan,
    ircPath,
    md,
    rotationalConstantsGHz,
    errorMessage: normalTermination ? undefined : 'ORCA did not terminate normally.',
  };
}
