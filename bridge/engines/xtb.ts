import fs from 'node:fs';
import path from 'node:path';
import type { Atom, Molecule, NormalMode, ParsedResults, ScanPoint, TrajectoryFrame } from '../../shared/types.js';
import { measureInternal, scanLabel } from '../../src/chemistry/geometryOps.js';
import { parseGaussianFrequencies } from './gaussian.js';

/** Parses a multi-frame XYZ file (e.g. xtbopt.log, xtbscan.log) whose comment lines may contain `energy: <E>`. */
export function parseMultiFrameXyz(text: string): { energyHartree: number; atoms: Atom[]; comment: string }[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const frames: { energyHartree: number; atoms: Atom[]; comment: string }[] = [];
  let i = 0;
  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }
    const count = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(count) || count <= 0 || i + 1 + count >= lines.length) break;
    const comment = lines[i + 1] ?? '';
    const eMatch = comment.match(/energy:\s*([-0-9.eE+]+)/i) ?? comment.match(/([-0-9]+\.[0-9]+)/);
    const energyHartree = eMatch ? Number(eMatch[1]) : 0;
    const atoms: Atom[] = [];
    for (let k = 0; k < count; k++) {
      const parts = lines[i + 2 + k].trim().split(/\s+/);
      if (parts.length < 4) continue;
      atoms.push({ element: parts[0], x: Number(parts[1]), y: Number(parts[2]), z: Number(parts[3]) });
    }
    if (atoms.length === count) {
      frames.push({ energyHartree, atoms, comment });
    }
    i += 2 + count;
  }
  return frames;
}

function parseVibspectrum(text: string): { freq: number; intensity: number }[] {
  const out: { freq: number; intensity: number }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('$') || trimmed.startsWith('#')) continue;
    // Turbomole vibspectrum: "  7  a     1594.23      72.14   YES   -"
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4 || !/^\d+$/.test(parts[0])) continue;
    // Column 1 may be symmetry or wave number if symmetry is omitted
    const freqIdx = Number.isFinite(Number(parts[1])) ? 1 : 2;
    const freq = Number(parts[freqIdx]);
    const intensity = Number(parts[freqIdx + 1]);
    if (Number.isFinite(freq) && Math.abs(freq) > 1e-3 && Number.isFinite(intensity)) {
      out.push({ freq, intensity });
    }
  }
  return out;
}

function parseXcontrolScanAtoms(workDir: string): number[] | undefined {
  const xcPath = path.join(workDir, 'xcontrol');
  if (!fs.existsSync(xcPath)) return undefined;
  try {
    const txt = fs.readFileSync(xcPath, 'utf8');
    const m = txt.match(/(?:distance|angle|dihedral)\s*:\s*([0-9,\s]+),/i);
    if (!m) return undefined;
    const idx = m[1]
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10) - 1)
      .filter((v) => Number.isInteger(v) && v >= 0);
    return [2, 3, 4].includes(idx.length) ? idx : undefined;
  } catch {
    return undefined;
  }
}

function parseXcontrolDumpFs(workDir: string): number {
  const xcPath = path.join(workDir, 'xcontrol');
  if (!fs.existsSync(xcPath)) return 50;
  try {
    const txt = fs.readFileSync(xcPath, 'utf8');
    const m = txt.match(/dump\s*=\s*([0-9.]+)/i);
    if (m) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) return val;
    }
  } catch {
    // ignore
  }
  return 50;
}

/** Parses xTB's MD stdout table (columns: time(ps), Epot, Ekin, T(K), ...). */
function parseXtbMdStdout(outputText: string): { timeFs: number[]; temperatureK: number[]; kineticHartree: number[] } | undefined {
  const lines = outputText.split(/\r?\n/);
  const hdrIdx = lines.findIndex((l) => /time\s*\(ps\)/i.test(l) && /T\/K|\bT\b/i.test(l));
  if (hdrIdx === -1) return undefined;
  const timeFs: number[] = [];
  const temperatureK: number[] = [];
  const kineticHartree: number[] = [];
  for (let i = hdrIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      if (timeFs.length > 0) break;
      continue;
    }
    if (/^[-=]+$/.test(trimmed)) continue;
    // Typical xTB MD row: "   0.050     -5.0704     0.00421    298.15     -5.0662 ..."
    const m = trimmed.match(/^([0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/);
    if (m) {
      timeFs.push(Number(m[1]) * 1000);
      kineticHartree.push(Number(m[3]));
      temperatureK.push(Number(m[4]));
    } else if (timeFs.length > 0 && /average|finished|normal termination/i.test(trimmed)) {
      break;
    }
  }
  return timeFs.length > 0 ? { timeFs, temperatureK, kineticHartree } : undefined;
}

export function parseXtbOutput(
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
): ParsedResults {
  const normalTermination = /normal termination of xtb/i.test(outputText);
  const energies: ParsedResults['energies'] = {};
  const tot = outputText.match(/TOTAL ENERGY\s+([-0-9.]+)\s+Eh/);
  if (tot) energies['Total Energy'] = { value: Number(tot[1]), unit: 'Hartree' };
  const gap = outputText.match(/HOMO-LUMO GAP\s+([-0-9.]+)\s+eV/);
  if (gap) energies['HOMO-LUMO Gap'] = { value: Number(gap[1]), unit: 'eV' };

  let dipoleDebye: ParsedResults['dipoleDebye'];
  const dip = outputText.match(/molecular dipole:\s*\n.*?\n\s*full:\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)\s+([-0-9.]+)/);
  if (dip) {
    dipoleDebye = { x: Number(dip[1]), y: Number(dip[2]), z: Number(dip[3]), total: Number(dip[4]) };
  }

  // Optimized geometry
  let finalAtoms: Atom[] | undefined;
  if (workDir) {
    const optPath = path.join(workDir, 'xtbopt.xyz');
    if (fs.existsSync(optPath)) {
      const frames = parseMultiFrameXyz(fs.readFileSync(optPath, 'utf8'));
      if (frames.length > 0) finalAtoms = frames[frames.length - 1].atoms;
    }
  }

  // Optimization trajectory from xtbopt.log
  let trajectory: TrajectoryFrame[] | undefined;
  if (workDir) {
    const logPath = path.join(workDir, 'xtbopt.log');
    if (fs.existsSync(logPath)) {
      const frames = parseMultiFrameXyz(fs.readFileSync(logPath, 'utf8'));
      if (frames.length > 1) {
        trajectory = frames.map((f, idx) => ({
          step: idx + 1,
          energyHartree: f.energyHartree,
          atoms: f.atoms,
        }));
      }
    }
  }

  // Scan trajectory from xtbscan.log
  let scan: ParsedResults['scan'];
  if (workDir) {
    const scanPath = path.join(workDir, 'xtbscan.log');
    if (fs.existsSync(scanPath)) {
      const frames = parseMultiFrameXyz(fs.readFileSync(scanPath, 'utf8'));
      if (frames.length > 0) {
        const scanAtoms = parseXcontrolScanAtoms(workDir);
        const meta = scanAtoms ? scanLabel(scanAtoms) : { label: 'Scan step', unit: 'Å' as const };
        const points: ScanPoint[] = frames.map((f, idx) => {
          let coord = idx + 1;
          if (scanAtoms) {
            const measured = measureInternal({ ...inputMolecule, atoms: f.atoms }, scanAtoms);
            if (measured !== null) coord = measured;
          }
          return { coordinate: coord, energyHartree: f.energyHartree, atoms: f.atoms };
        });
        scan = { ...meta, points };
      }
    }
  }

  // Normal modes from g98.out (Gaussian format) + IR intensities from vibspectrum
  let normalModes: NormalMode[] | undefined;
  if (workDir) {
    const g98Path = path.join(workDir, 'g98.out');
    if (fs.existsSync(g98Path)) {
      const parsed = parseGaussianFrequencies(fs.readFileSync(g98Path, 'utf8'));
      if (parsed.length > 0) normalModes = parsed;
    }
    const vibPath = path.join(workDir, 'vibspectrum');
    if (fs.existsSync(vibPath)) {
      const vibs = parseVibspectrum(fs.readFileSync(vibPath, 'utf8'));
      if (normalModes && vibs.length > 0) {
        // Pair vibspectrum intensities with g98 modes by nearest frequency or order
        for (let i = 0; i < normalModes.length; i++) {
          if (normalModes[i].irIntensity === undefined && vibs[i]) {
            normalModes[i].irIntensity = vibs[i].intensity;
          }
        }
      } else if (!normalModes && vibs.length > 0) {
        normalModes = vibs.map((v, idx) => ({
          index: idx + 1,
          frequencyCm1: v.freq,
          irIntensity: v.intensity,
          displacements: [],
        }));
      }
    }
  }

  // Mulliken charges from charges file (one float per line)
  let mullikenCharges: ParsedResults['mullikenCharges'];
  if (workDir) {
    const chargesPath = path.join(workDir, 'charges');
    if (fs.existsSync(chargesPath)) {
      const refAtoms = finalAtoms ?? inputMolecule.atoms;
      const lines = fs
        .readFileSync(chargesPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const parsed: { atomIndex: number; element: string; charge: number }[] = [];
      for (let i = 0; i < lines.length; i++) {
        const q = Number(lines[i]);
        if (Number.isFinite(q)) {
          parsed.push({ atomIndex: i, element: refAtoms[i]?.element ?? 'X', charge: q });
        }
      }
      if (parsed.length > 0) mullikenCharges = parsed;
    }
  }

  // Wiberg bond orders from wbo file (1-based a b order)
  let bondOrders: ParsedResults['bondOrders'];
  if (workDir) {
    const wboPath = path.join(workDir, 'wbo');
    if (fs.existsSync(wboPath)) {
      const orders: { a: number; b: number; order: number }[] = [];
      for (const line of fs.readFileSync(wboPath, 'utf8').split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const a = Number(parts[0]) - 1;
        const b = Number(parts[1]) - 1;
        const order = Number(parts[2]);
        if (Number.isInteger(a) && Number.isInteger(b) && a >= 0 && b >= 0 && Number.isFinite(order)) {
          orders.push({ a, b, order });
        }
      }
      if (orders.length > 0) bondOrders = orders;
    }
  }

  // Molecular dynamics trajectory from xtb.trj
  let md: ParsedResults['md'];
  if (workDir) {
    const trjPath = path.join(workDir, 'xtb.trj');
    if (fs.existsSync(trjPath)) {
      const framesRaw = parseMultiFrameXyz(fs.readFileSync(trjPath, 'utf8'));
      if (framesRaw.length > 0) {
        const dumpFs = parseXcontrolDumpFs(workDir);
        const frames: TrajectoryFrame[] = framesRaw.map((f, idx) => ({
          step: idx + 1,
          energyHartree: f.energyHartree,
          atoms: f.atoms,
        }));
        const stdoutMd = parseXtbMdStdout(outputText);
        const timeFs = frames.map((_, idx) =>
          stdoutMd && stdoutMd.timeFs.length === frames.length ? stdoutMd.timeFs[idx] : idx * dumpFs,
        );
        md = {
          frames,
          timeFs,
          ...(stdoutMd && stdoutMd.temperatureK.length === frames.length ? { temperatureK: stdoutMd.temperatureK } : {}),
          ...(stdoutMd && stdoutMd.kineticHartree.length === frames.length ? { kineticHartree: stdoutMd.kineticHartree } : {}),
        };
        if (!finalAtoms) finalAtoms = framesRaw[framesRaw.length - 1].atoms;
      }
    }
  }

  const atomsForFinal = finalAtoms ?? (mullikenCharges ? inputMolecule.atoms : undefined);
  const finalMolecule: Molecule | undefined =
    atomsForFinal && atomsForFinal.length > 0
      ? {
          ...inputMolecule,
          bonds: atomsForFinal.length === inputMolecule.atoms.length ? inputMolecule.bonds : undefined,
          atoms: atomsForFinal.map((a, idx) => ({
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
    trajectory: !scan && !md ? trajectory : undefined,
    normalModes,
    scan,
    md,
    bondOrders,
    errorMessage: normalTermination ? undefined : 'xTB did not terminate normally.',
  };
}
