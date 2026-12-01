import fs from 'node:fs';
import path from 'node:path';
import type {
  Atom,
  ExcitedState,
  Lattice,
  Molecule,
  NmrShielding,
  NormalMode,
  ParsedResults,
  TrajectoryFrame,
} from '../../shared/types.js';
import { parsePoscar } from '../../src/chemistry/formats.js';
import { parseMultiFrameXyz } from './xtb.js';

const EV_NM_FACTOR = 1239.841984;

export function parseNwchemOutput(
  outputText: string,
  inputMolecule: Molecule,
  preSplitLines?: string[],
): ParsedResults {
  const lines = preSplitLines ?? outputText.split(/\r?\n/);
  const normalTermination = /Total times\s+cpu:/i.test(outputText);
  const energies: ParsedResults['energies'] = {};
  const dftM = [...outputText.matchAll(/Total DFT energy\s*=\s*([-0-9.]+)/g)];
  const scfM = [...outputText.matchAll(/Total SCF energy\s*=\s*([-0-9.]+)/g)];
  if (dftM.length > 0) energies['DFT Energy'] = { value: Number(dftM[dftM.length - 1][1]), unit: 'Hartree' };
  else if (scfM.length > 0) energies['SCF Energy'] = { value: Number(scfM[scfM.length - 1][1]), unit: 'Hartree' };

  let dipoleDebye: ParsedResults['dipoleDebye'];
  const dm = outputText.match(
    /DMX\s+[-0-9.]+\s+([-0-9.]+)[\s\S]*?DMY\s+[-0-9.]+\s+([-0-9.]+)[\s\S]*?DMZ\s+[-0-9.]+\s+([-0-9.]+)/,
  );
  if (dm) {
    const x = Number(dm[1]);
    const y = Number(dm[2]);
    const z = Number(dm[3]);
    dipoleDebye = { x, y, z, total: Math.hypot(x, y, z) };
  }

  // Final geometry from last "Output coordinates in angstroms" block
  let finalAtoms: Atom[] | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/Output coordinates in angstroms/i.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !/^\s*-{5,}/.test(lines[j])) j++;
      j++; // skip dashed line
      const atoms: Atom[] = [];
      while (j < lines.length) {
        const trimmed = lines[j].trim();
        if (!trimmed || /^-{5,}/.test(trimmed)) break;
        const parts = trimmed.split(/\s+/);
        // No. Tag Charge X Y Z
        if (parts.length < 6 || !/^\d+$/.test(parts[0])) break;
        const elem = parts[1].replace(/\d+$/, '');
        const x = Number(parts[3]);
        const y = Number(parts[4]);
        const z = Number(parts[5]);
        if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
          atoms.push({ element: elem, x, y, z });
        }
        j++;
      }
      if (atoms.length > 0) {
        finalAtoms = atoms;
        break;
      }
    }
  }

  // Normal modes: frequencies + IR intensities from "Normal Eigenvalue || Projected Infra Red Intensities"
  const normalModes: NormalMode[] = [];
  const nAtoms = finalAtoms?.length ?? inputMolecule.atoms.length;
  const nCoords = nAtoms * 3;

  // First parse displacements from NORMAL MODE EIGENVECTORS IN CARTESIAN COORDINATES
  const eigenCols = new Map<number, number[]>();
  const eigIdx = lines.findIndex((l) => /NORMAL MODE EIGENVECTORS IN CARTESIAN COORDINATES/i.test(l));
  if (eigIdx !== -1 && nCoords > 0) {
    let i = eigIdx + 1;
    while (i < lines.length) {
      if (/Normal Eigenvalue|Projected Infra Red|THERMOCHEMISTRY/i.test(lines[i])) break;
      const headerMatch = lines[i].match(/^\s*(\d+(?:\s+\d+)*)\s*$/);
      if (headerMatch) {
        const colNums = headerMatch[1].trim().split(/\s+/).map(Number);
        for (const c of colNums) {
          if (!eigenCols.has(c)) eigenCols.set(c, new Array(nCoords).fill(0));
        }
        i++;
        // Skip P.Frequency line and blank lines
        while (i < lines.length && !/^\s*1\s+[-0-9.]/.test(lines[i])) {
          if (/^\s*\d+(\s+\d+)*\s*$/.test(lines[i]) && !lines[i].includes('.')) break;
          i++;
        }
        while (i < lines.length) {
          const parts = lines[i].trim().split(/\s+/);
          if (parts.length < 2 || !/^\d+$/.test(parts[0])) break;
          const row = Number(parts[0]) - 1;
          if (row < 0 || row >= nCoords) break;
          for (let k = 0; k < colNums.length && k + 1 < parts.length; k++) {
            const v = Number(parts[k + 1]);
            if (Number.isFinite(v)) eigenCols.get(colNums[k])![row] = v;
          }
          i++;
        }
        continue;
      }
      i++;
    }
  }

  const irIdx = lines.findIndex((l) => /Normal Eigenvalue\s*\|\|\s*Projected Infra Red Intensities/i.test(l));
  if (irIdx !== -1) {
    let i = irIdx + 1;
    while (i < lines.length && !/^\s*-{5,}/.test(lines[i])) i++;
    i++;
    while (i < lines.length) {
      const trimmed = lines[i].trim();
      if (!trimmed || /^-{5,}/.test(trimmed)) break;
      // Mode  cm**-1 ||  (debye/angs)**2   (KM/mol)  ...
      const m = trimmed.match(/^(\d+)\s+([-0-9.]+)\s*\|\|\s*[-0-9.]+\s+([-0-9.]+)/);
      if (m) {
        const modeNum = Number(m[1]);
        const freq = Number(m[2]);
        const irInt = Number(m[3]);
        if (Math.abs(freq) > 1e-3) {
          const col = eigenCols.get(modeNum);
          const displacements: [number, number, number][] = [];
          if (col && nAtoms > 0) {
            for (let a = 0; a < nAtoms; a++) {
              displacements.push([col[a * 3] ?? 0, col[a * 3 + 1] ?? 0, col[a * 3 + 2] ?? 0]);
            }
          }
          normalModes.push({
            index: normalModes.length + 1,
            frequencyCm1: freq,
            irIntensity: Number.isFinite(irInt) ? irInt : undefined,
            displacements,
          });
        }
      }
      i++;
    }
  }

  // NMR shieldings ("Atom:   1  C" ... "isotropic =   182.1234")
  const nmrShieldings: NmrShielding[] = [];
  let curAtomIdx = -1;
  let curElem = '';
  for (let i = 0; i < lines.length; i++) {
    const atomM = lines[i].match(/Atom:\s*(\d+)\s+([A-Za-z]{1,2})/);
    if (atomM) {
      curAtomIdx = Number(atomM[1]) - 1;
      curElem = atomM[2];
      continue;
    }
    const isoM = lines[i].match(/isotropic\s*=\s*([-0-9.]+)/i);
    if (isoM && curAtomIdx >= 0) {
      const anisoM = lines[i + 1]?.match(/anisotropy\s*=\s*([-0-9.]+)/i);
      nmrShieldings.push({
        atomIndex: curAtomIdx,
        element: curElem,
        isotropicPpm: Number(isoM[1]),
        anisotropyPpm: anisoM ? Number(anisoM[1]) : undefined,
      });
      curAtomIdx = -1;
    }
  }

  // Excited states: "Root   1 singlet a   0.16620 a.u.   4.5225 eV" + "Oscillator Strength  0.0421"
  const excitedStates: ExcitedState[] = [];
  for (let i = 0; i < lines.length; i++) {
    const rm = lines[i].match(/Root\s+(\d+)\s+\S+\s+(\S+)\s+[-0-9.]+\s+a\.u\.\s+([-0-9.]+)\s+eV/i);
    if (!rm) continue;
    const state = Number(rm[1]);
    const symmetry = rm[2];
    const energyEv = Number(rm[3]);
    let f = 0;
    for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
      const fm = lines[j].match(/Oscillator Strength\s+([-0-9.]+)/i);
      if (fm) {
        f = Number(fm[1]);
        break;
      }
      if (/Root\s+\d+/i.test(lines[j])) break;
    }
    excitedStates.push({
      state,
      symmetry,
      energyEv,
      wavelengthNm: EV_NM_FACTOR / Math.max(energyEv, 1e-6),
      oscillatorStrength: f,
    });
  }

  const finalMolecule: Molecule | undefined = finalAtoms
    ? {
        ...inputMolecule,
        bonds: finalAtoms.length === inputMolecule.atoms.length ? inputMolecule.bonds : undefined,
        atoms: finalAtoms,
      }
    : undefined;

  return {
    normalTermination,
    energies,
    dipoleDebye,
    finalMolecule,
    normalModes: normalModes.length > 0 ? normalModes : undefined,
    nmrShieldings: nmrShieldings.length > 0 ? nmrShieldings : undefined,
    excitedStates: excitedStates.length > 0 ? excitedStates : undefined,
    errorMessage: normalTermination ? undefined : 'NWChem did not terminate normally.',
  };
}

function parseMopacArcGeometry(arcText: string): Atom[] | undefined {
  const lines = arcText.split(/\r?\n/);
  const idx = lines.findIndex((l) => /FINAL GEOMETRY OBTAINED/i.test(l));
  if (idx === -1) return undefined;
  // Skip keywords, title, comment (3 lines after FINAL GEOMETRY OBTAINED)
  const atoms: Atom[] = [];
  for (let i = idx + 4; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (atoms.length > 0) break;
      continue;
    }
    const parts = trimmed.split(/\s+/);
    // "C  0.7717 +1  0.5385 +1  -0.0556 +1"
    if (parts.length >= 6 && /^[A-Za-z]{1,2}$/.test(parts[0])) {
      const x = Number(parts[1]);
      const y = Number(parts[3]);
      const z = Number(parts[5]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
        atoms.push({ element: parts[0], x, y, z });
      }
    }
  }
  return atoms.length > 0 ? atoms : undefined;
}

export function parseMopacOutput(
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
  preSplitLines?: string[],
): ParsedResults {
  const lines = preSplitLines ?? outputText.split(/\r?\n/);
  const normalTermination = /== MOPAC DONE ==|JOB ENDED NORMALLY/i.test(outputText);
  const energies: ParsedResults['energies'] = {};
  const hof = outputText.match(/FINAL HEAT OF FORMATION\s*=\s*([-0-9.]+)\s*KCAL\/MOL/i);
  if (hof) energies['Heat of Formation'] = { value: Number(hof[1]), unit: 'kcal/mol' };
  const tot = outputText.match(/TOTAL ENERGY\s*=\s*([-0-9.]+)\s*EV/i);
  if (tot) energies['Total Energy'] = { value: Number(tot[1]), unit: 'eV' };

  let dipoleDebye: ParsedResults['dipoleDebye'];
  const dip = outputText.match(/SUM\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/);
  if (dip && /DIPOLE/i.test(outputText)) {
    dipoleDebye = { x: Number(dip[1]), y: Number(dip[2]), z: Number(dip[3]), total: Number(dip[4]) };
  }

  // Final geometry: prefer input.arc, fall back to last CARTESIAN COORDINATES block
  let finalAtoms: Atom[] | undefined;
  if (workDir) {
    const arcPath = path.join(workDir, 'input.arc');
    if (fs.existsSync(arcPath)) {
      finalAtoms = parseMopacArcGeometry(fs.readFileSync(arcPath, 'utf8'));
    }
  }
  if (!finalAtoms) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (/CARTESIAN COORDINATES/i.test(lines[i])) {
        const atoms: Atom[] = [];
        for (let j = i + 2; j < lines.length; j++) {
          const trimmed = lines[j].trim();
          if (!trimmed) {
            if (atoms.length > 0) break;
            continue;
          }
          const parts = trimmed.split(/\s+/);
          if (parts.length >= 5 && /^\d+$/.test(parts[0]) && /^[A-Za-z]{1,2}$/.test(parts[1])) {
            const x = Number(parts[2]);
            const y = Number(parts[3]);
            const z = Number(parts[4]);
            if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
              atoms.push({ element: parts[1], x, y, z });
            }
          } else if (atoms.length > 0) {
            break;
          }
        }
        if (atoms.length > 0) {
          finalAtoms = atoms;
          break;
        }
      }
    }
  }

  // Net atomic charges
  let mullikenCharges: ParsedResults['mullikenCharges'];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/NET ATOMIC CHARGES/i.test(lines[i])) {
      const charges: { atomIndex: number; element: string; charge: number }[] = [];
      for (let j = i + 2; j < lines.length; j++) {
        const trimmed = lines[j].trim();
        if (!trimmed || /^DIPOLE/i.test(trimmed)) {
          if (charges.length > 0) break;
          continue;
        }
        const parts = trimmed.split(/\s+/);
        if (parts.length >= 3 && /^\d+$/.test(parts[0]) && /^[A-Za-z]{1,2}$/.test(parts[1])) {
          const q = Number(parts[2]);
          if (Number.isFinite(q)) {
            charges.push({ atomIndex: Number(parts[0]) - 1, element: parts[1], charge: q });
          }
        } else if (charges.length > 0) {
          break;
        }
      }
      if (charges.length > 0) {
        mullikenCharges = charges;
        break;
      }
    }
  }

  // Vibrational frequencies from VIBRATION blocks + NORMAL COORDINATE ANALYSIS displacements
  const nAtoms = finalAtoms?.length ?? inputMolecule.atoms.length;
  const nCoords = nAtoms * 3;
  const normCols = new Map<number, number[]>();
  const ncaIdx = lines.findIndex((l) => /NORMAL COORDINATE ANALYSIS/i.test(l));
  if (ncaIdx !== -1 && nCoords > 0) {
    let i = ncaIdx + 1;
    while (i < lines.length) {
      if (/DESCRIPTION OF VIBRATIONS|MASS-WEIGHTED/i.test(lines[i])) break;
      const rootM = lines[i].match(/^\s*ROOT NO\.\s+(.+)$/i);
      if (rootM) {
        const rootNums = rootM[1].trim().split(/\s+/).map(Number).filter((v) => Number.isInteger(v));
        for (const r of rootNums) if (!normCols.has(r)) normCols.set(r, new Array(nCoords).fill(0));
        i++;
        // Advance to coordinate rows ("  1  0.0123  -0.0456 ...")
        while (i < lines.length && !/^\s*1\s+[-0-9.]/.test(lines[i])) {
          if (/ROOT NO\./i.test(lines[i])) break;
          i++;
        }
        while (i < lines.length) {
          const parts = lines[i].trim().split(/\s+/);
          if (parts.length < 2 || !/^\d+$/.test(parts[0])) break;
          const row = Number(parts[0]) - 1;
          if (row < 0 || row >= nCoords) break;
          for (let k = 0; k < rootNums.length && k + 1 < parts.length; k++) {
            const v = Number(parts[k + 1]);
            if (Number.isFinite(v)) normCols.get(rootNums[k])![row] = v;
          }
          i++;
        }
        continue;
      }
      i++;
    }
  }

  const normalModes: NormalMode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const vm = lines[i].match(/^\s*VIBRATION\s+(\d+)/i);
    if (!vm) continue;
    const modeNum = Number(vm[1]);
    let freq: number | undefined;
    let tDipole: number | undefined;
    for (let j = i; j < Math.min(lines.length, i + 8); j++) {
      const fm = lines[j].match(/FREQ\.\s+([-0-9.]+)/i);
      if (fm) freq = Number(fm[1]);
      const dm2 = lines[j].match(/T-DIPOLE\s+([-0-9.]+)/i);
      if (dm2) tDipole = Number(dm2[1]);
    }
    if (freq !== undefined && Number.isFinite(freq)) {
      const col = normCols.get(modeNum);
      const displacements: [number, number, number][] = [];
      if (col && nAtoms > 0) {
        for (let a = 0; a < nAtoms; a++) {
          displacements.push([col[a * 3] ?? 0, col[a * 3 + 1] ?? 0, col[a * 3 + 2] ?? 0]);
        }
      }
      normalModes.push({
        index: normalModes.length + 1,
        frequencyCm1: freq,
        irIntensity: tDipole !== undefined ? tDipole * tDipole : undefined,
        displacements,
      });
    }
  }

  const finalMolecule: Molecule | undefined = finalAtoms
    ? {
        ...inputMolecule,
        bonds: finalAtoms.length === inputMolecule.atoms.length ? inputMolecule.bonds : undefined,
        atoms: finalAtoms.map((a, idx) => ({
          ...a,
          charge: mullikenCharges?.find((c) => c.atomIndex === idx)?.charge,
        })),
      }
    : undefined;

  return {
    normalTermination,
    energies,
    dipoleDebye,
    mullikenCharges,
    finalMolecule,
    normalModes: normalModes.length > 0 ? normalModes : undefined,
    errorMessage: normalTermination ? undefined : 'MOPAC did not terminate normally.',
  };
}

export function parseAseOutput(
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
): ParsedResults {
  const normalTermination = /ASE TERMINATED NORMALLY/i.test(outputText);
  const energies: ParsedResults['energies'] = {};
  const em = outputText.match(/Total energy:\s*([-0-9.]+)\s*eV/i);
  if (em) energies['Potential Energy'] = { value: Number(em[1]), unit: 'eV' };

  const idx = outputText.indexOf('Final coordinates:');
  let finalAtoms: Atom[] | undefined;
  if (idx !== -1) {
    const frames = parseMultiFrameXyz(outputText.slice(idx + 'Final coordinates:'.length).trim());
    if (frames.length > 0) finalAtoms = frames[0].atoms;
  }

  // Trajectory from opt.xyz written by ASE script (if present)
  let trajectory: TrajectoryFrame[] | undefined;
  if (workDir) {
    const trajXyzPath = path.join(workDir, 'opt.xyz');
    if (fs.existsSync(trajXyzPath)) {
      const frames = parseMultiFrameXyz(fs.readFileSync(trajXyzPath, 'utf8'));
      if (frames.length > 1) {
        trajectory = frames.map((f, i) => ({
          step: i + 1,
          // ASE writes energies in eV -> convert to Hartree for TrajectoryFrame
          energyHartree: f.energyHartree / 27.211386245988,
          atoms: f.atoms,
        }));
      }
    }
  }

  // Frequencies ("Mode n: f")
  const normalModes: NormalMode[] = [];
  const nAtoms = finalAtoms?.length ?? inputMolecule.atoms.length;
  for (const m of outputText.matchAll(/^\s*Mode\s+(\d+):\s*([-0-9.]+)/gm)) {
    const freq = Number(m[2]);
    if (!Number.isFinite(freq)) continue;
    normalModes.push({
      index: Number(m[1]),
      frequencyCm1: freq,
      displacements: Array.from({ length: nAtoms }, () => [0, 0, 0] as [number, number, number]),
    });
  }

  return {
    normalTermination,
    energies,
    finalMolecule:
      finalAtoms && finalAtoms.length === inputMolecule.atoms.length
        ? { ...inputMolecule, atoms: finalAtoms }
        : undefined,
    trajectory,
    normalModes: normalModes.length > 0 ? normalModes : undefined,
    errorMessage: normalTermination ? undefined : 'ASE did not terminate normally.',
  };
}

/** Parses a Quantum ESPRESSO `dos.x` output file (`#  E (eV)   dos(E)     Int dos(E) EFermi = ...`). */
export function parsePwscfDos(text: string): NonNullable<ParsedResults['dos']> | undefined {
  const lines = text.split(/\r?\n/);
  let fermiEv: number | undefined;
  const energiesEv: number[] = [];
  const total: number[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      const fm = trimmed.match(/EFermi\s*=\s*([-0-9.eE+]+)/i);
      if (fm) {
        const val = Number(fm[1]);
        if (Number.isFinite(val)) fermiEv = val;
      }
      continue;
    }
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2) {
      const e = Number(parts[0]);
      const d = Number(parts[1]);
      if (Number.isFinite(e) && Number.isFinite(d)) {
        energiesEv.push(e);
        total.push(d);
      }
    }
  }
  return energiesEv.length > 0 ? { energiesEv, total, fermiEv } : undefined;
}

/** Parses Quantum ESPRESSO (`pw.x`) output, including vc-relax final cell/positions and `.dos` sidecar files. */
export function parsePwscfOutput(
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
): ParsedResults {
  const lines = outputText.split(/\r?\n/);
  const energies: ParsedResults['energies'] = {};
  const totMatches = [...outputText.matchAll(/!\s+total energy\s*=\s*([-0-9.]+)\s*Ry/g)];
  if (totMatches.length > 0) {
    energies['Total Energy'] = { value: Number(totMatches[totMatches.length - 1][1]), unit: 'Ry' };
  }

  let fermiEv: number | undefined;
  const fermiM = [...outputText.matchAll(/the Fermi energy is\s+([-0-9.]+)\s*ev/gi)];
  if (fermiM.length > 0) {
    fermiEv = Number(fermiM[fermiM.length - 1][1]);
  } else {
    const hoM = outputText.match(/highest occupied(?:,\s*lowest unoccupied)?\s+level\s*\(ev\):\s*([-0-9.]+)/i);
    if (hoM) fermiEv = Number(hoM[1]);
  }

  // Final cell and coordinates after "Begin final coordinates"
  let finalLattice: Lattice | undefined = inputMolecule.lattice;
  let finalAtoms: Atom[] | undefined;
  const beginIdx = lines.findIndex((l) => /Begin final coordinates/i.test(l));
  if (beginIdx !== -1) {
    for (let i = beginIdx + 1; i < lines.length; i++) {
      if (/End final coordinates/i.test(lines[i])) break;
      if (/^\s*CELL_PARAMETERS/i.test(lines[i])) {
        const vecs: [number, number, number][] = [];
        for (let k = 1; k <= 3 && i + k < lines.length; k++) {
          const p = lines[i + k].trim().split(/\s+/).map(Number);
          if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite)) {
            vecs.push([p[0], p[1], p[2]]);
          }
        }
        if (vecs.length === 3) {
          finalLattice = {
            a: vecs[0],
            b: vecs[1],
            c: vecs[2],
            pbc: inputMolecule.lattice?.pbc ?? [true, true, true],
          };
        }
        i += 3;
        continue;
      }
      if (/^\s*ATOMIC_POSITIONS/i.test(lines[i])) {
        const isCrystal = /crystal/i.test(lines[i]);
        const atoms: Atom[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const trimmed = lines[j].trim();
          if (!trimmed || /End final coordinates/i.test(trimmed)) break;
          const parts = trimmed.split(/\s+/);
          if (parts.length < 4 || !/^[A-Za-z]{1,2}\d*$/.test(parts[0])) break;
          const el = parts[0].replace(/\d+$/, '');
          const u = Number(parts[1]);
          const v = Number(parts[2]);
          const w = Number(parts[3]);
          if (Number.isFinite(u) && Number.isFinite(v) && Number.isFinite(w)) {
            if (isCrystal && finalLattice) {
              atoms.push({
                element: el,
                x: u * finalLattice.a[0] + v * finalLattice.b[0] + w * finalLattice.c[0],
                y: u * finalLattice.a[1] + v * finalLattice.b[1] + w * finalLattice.c[1],
                z: u * finalLattice.a[2] + v * finalLattice.b[2] + w * finalLattice.c[2],
              });
            } else {
              atoms.push({ element: el, x: u, y: v, z: w });
            }
          }
          j++;
        }
        if (atoms.length > 0) finalAtoms = atoms;
        i = j - 1;
      }
    }
  }

  let dos: ParsedResults['dos'];
  if (workDir && fs.existsSync(workDir)) {
    const dosFile = fs.readdirSync(workDir).find((f) => f.toLowerCase().endsWith('.dos'));
    if (dosFile) {
      try {
        dos = parsePwscfDos(fs.readFileSync(path.join(workDir, dosFile), 'utf8'));
        if (dos && dos.fermiEv === undefined && fermiEv !== undefined) {
          dos.fermiEv = fermiEv;
        }
      } catch {
        // ignore unreadable dos file
      }
    }
  }

  const normalTermination = /JOB DONE/i.test(outputText) || Object.keys(energies).length > 0 || Boolean(dos);
  const finalMolecule: Molecule | undefined = finalAtoms
    ? { ...inputMolecule, atoms: finalAtoms, lattice: finalLattice, bonds: undefined }
    : undefined;

  return {
    normalTermination,
    energies,
    finalMolecule,
    finalLattice,
    dos,
    errorMessage: normalTermination ? undefined : 'Quantum ESPRESSO did not finish normally.',
  };
}

/** Parses VASP DOSCAR total DOS block (header line 6: Emax Emin NEDOS Efermi weight). */
export function parseVaspDoscar(text: string): NonNullable<ParsedResults['dos']> | undefined {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.length < 7) return undefined;
  const hdr = lines[5].trim().split(/\s+/).map(Number);
  if (hdr.length < 4 || !Number.isFinite(hdr[2])) return undefined;
  const nedos = Math.round(hdr[2]);
  const fermiEv = Number.isFinite(hdr[3]) ? hdr[3] : undefined;
  const energiesEv: number[] = [];
  const total: number[] = [];
  for (let i = 0; i < nedos && 6 + i < lines.length; i++) {
    const parts = lines[6 + i].trim().split(/\s+/).map(Number);
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      energiesEv.push(parts[0]);
      // Spin-polarized DOSCAR has (E, dos_up, dos_down, ...); sum up + down when 5 columns
      total.push(parts.length >= 5 && Number.isFinite(parts[2]) ? parts[1] + parts[2] : parts[1]);
    }
  }
  return energiesEv.length > 0 ? { energiesEv, total, fermiEv } : undefined;
}

export function parseVaspOutput(
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
): ParsedResults {
  const energies: ParsedResults['energies'] = {};
  let sourceText = outputText;

  if (workDir) {
    const outcarPath = path.join(workDir, 'OUTCAR');
    if (fs.existsSync(outcarPath)) {
      try {
        sourceText = fs.readFileSync(outcarPath, 'utf8');
      } catch {
        // fallback to stdout
      }
    }
  }

  const totenMatches = [...sourceText.matchAll(/free\s+energy\s+TOTEN\s*=\s*([-0-9.]+)\s*eV/gi)];
  if (totenMatches.length > 0) {
    energies['Free Energy (TOTEN)'] = {
      value: Number(totenMatches[totenMatches.length - 1][1]),
      unit: 'eV',
    };
  } else if (workDir) {
    const xmlPath = path.join(workDir, 'vasprun.xml');
    if (fs.existsSync(xmlPath)) {
      try {
        const xml = fs.readFileSync(xmlPath, 'utf8');
        const xm = [...xml.matchAll(/<i name="e_fr_energy">\s*([-0-9.]+)\s*<\/i>/g)];
        if (xm.length > 0) {
          energies['Free Energy (TOTEN)'] = { value: Number(xm[xm.length - 1][1]), unit: 'eV' };
        }
      } catch {
        // ignore
      }
    }
  }

  let finalMolecule: Molecule | undefined;
  let finalLattice: Lattice | undefined;
  let dos: ParsedResults['dos'];
  if (workDir) {
    const contcarPath = path.join(workDir, 'CONTCAR');
    if (fs.existsSync(contcarPath)) {
      try {
        const parsed = parsePoscar(fs.readFileSync(contcarPath, 'utf8'));
        finalMolecule = { ...inputMolecule, atoms: parsed.atoms, lattice: parsed.lattice, bonds: undefined };
        finalLattice = parsed.lattice;
      } catch {
        // ignore empty/corrupt CONTCAR
      }
    }
    const doscarPath = path.join(workDir, 'DOSCAR');
    if (fs.existsSync(doscarPath)) {
      try {
        dos = parseVaspDoscar(fs.readFileSync(doscarPath, 'utf8'));
      } catch {
        // ignore
      }
    }
  }

  const normalTermination =
    /General timing and accounting informations|reached required accuracy|Voluntary context switches/i.test(sourceText) ||
    Object.keys(energies).length > 0 ||
    Boolean(dos);

  return {
    normalTermination,
    energies,
    finalMolecule,
    finalLattice,
    dos,
    errorMessage: normalTermination ? undefined : 'VASP did not produce a valid energy (check that POTCAR is present).',
  };
}
