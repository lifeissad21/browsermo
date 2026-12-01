import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import type { EngineId, EngineInfo } from '../shared/types.js';

export type CustomEnginePaths = Partial<Record<EngineId, string>>;

interface EngineSpec {
  id: EngineId;
  name: string;
  category: 'wasm' | 'open-source' | 'commercial';
  runtime: 'browser-wasm' | 'native-bridge';
  binaries: string[];
  versionArgs: string[];
  versionRegex: RegExp;
  installable: boolean;
  condaPackage?: string;
  installHint?: string;
  description: string;
  supportedTasks: EngineInfo['supportedTasks'];
}

export const ENGINE_SPECS: EngineSpec[] = [
  {
    id: 'rdkit-wasm',
    name: 'RDKit.js (In-Browser WASM)',
    category: 'wasm',
    runtime: 'browser-wasm',
    binaries: [],
    versionArgs: [],
    versionRegex: /(.*)/,
    installable: false,
    description: 'Structure cleanup, SMILES conversion and descriptors.',
    supportedTasks: ['energy', 'optimize'],
  },
  {
    id: 'psi4',
    name: 'PSI4',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['psi4'],
    versionArgs: ['--version'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: true,
    condaPackage: 'psi4',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge psi4',
    description: 'Ab initio quantum chemistry: HF, DFT, MP2, MP4, CCSD(T), IR frequencies, transition states, SAPT/Counterpoise, and 3D MO cubes.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'orbitals', 'interaction', 'excited', 'scan', 'irc'],
  },
  {
    id: 'xtb',
    name: 'xTB',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['xtb'],
    versionArgs: ['--version'],
    versionRegex: /xtb version\s+([0-9]+\.[0-9]+[^\s]*)/i,
    installable: true,
    condaPackage: 'xtb',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge xtb',
    description: 'Grimme extended tight-binding (GFN2-xTB, GFN1-xTB, GFN-FF) with fast optimization, Hessians, MD, dipoles, and ALPB solvation.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'scan', 'md'],
  },
  {
    id: 'mopac',
    name: 'OpenMOPAC',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['mopac', 'openmopac'],
    versionArgs: ['--version'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: true,
    condaPackage: 'mopac',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge mopac',
    description: 'Semi-empirical quantum chemistry (PM7, PM6-D3H4, AM1, PM3) for heats of formation, dipoles, optimizations, and IR frequencies.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq'],
  },
  {
    id: 'nwchem',
    name: 'NWChem',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['nwchem'],
    versionArgs: ['--version'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: true,
    condaPackage: 'nwchem',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge nwchem',
    description: 'Open-source ab initio & DFT suite supporting HF, DFT, MP2, CCSD, frequencies, dipoles, and Mulliken charges.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'excited', 'nmr'],
  },
  {
    id: 'ase',
    name: 'ASE (Python)',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['python', 'python3'],
    versionArgs: ['-c', 'import ase; print(ase.__version__)'],
    versionRegex: /^([0-9]+\.[0-9]+[^\s]*)/m,
    installable: true,
    condaPackage: 'ase',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge ase',
    description: 'Atomic Simulation Environment Python driver for EMT/ML interatomic potentials, BFGS optimization, and numerical vibrations.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq'],
  },
  {
    id: 'pwscf',
    name: 'Quantum ESPRESSO (pw.x)',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['pw.x'],
    versionArgs: ['-h'],
    versionRegex: /Program PWSCF\s+v\.([0-9.]+)/i,
    installable: true,
    condaPackage: 'qe',
    installHint: 'micromamba install -y -n browsermo-chem -c conda-forge qe',
    description: 'Plane-wave periodic DFT engine (`pw.x`) for solid-state and supercell single-point, relaxation, vc-relax and DOS jobs.',
    supportedTasks: ['energy', 'optimize', 'vc_relax', 'dos'],
  },
  {
    id: 'obabel',
    name: 'Open Babel',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['obabel'],
    versionArgs: ['-V'],
    versionRegex: /Open Babel\s+([0-9]+\.[0-9]+[^\s]*)/i,
    installable: true,
    condaPackage: 'openbabel',
    installHint: 'brew install open-babel  (or micromamba install -c conda-forge openbabel)',
    description: 'Fast classical molecular mechanics minimization (MMFF94, UFF, GAFF).',
    supportedTasks: ['optimize'],
  },
  {
    id: 'tinker',
    name: 'Tinker',
    category: 'open-source',
    runtime: 'native-bridge',
    binaries: ['minimize', 'analyze'],
    versionArgs: [],
    versionRegex: /Tinker\s+([0-9.]+)/i,
    installable: false,
    installHint: 'Download from dasher.wustl.edu/tinker and set path below.',
    description: 'Molecular mechanics (MM2, MM3, AMBER, AMOEBA) energy, minimization, and normal mode analysis.',
    supportedTasks: ['energy', 'optimize', 'frequencies'],
  },
  {
    id: 'orca',
    name: 'ORCA',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['orca'],
    versionArgs: ['--version'],
    versionRegex: /Program Version\s+([0-9.]+)/i,
    installable: false,
    installHint: 'Free for academics at orcaforum.kofo.mpg.de — install locally and set path. For NBO analysis, set the NBOEXE environment variable to your NBO binary.',
    description: 'Ab initio, DFT (RIJCOSX), coupled-cluster, IR/Raman, NMR, TD-DFT, MD, and dipoles.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'excited', 'nmr', 'scan', 'irc', 'md', 'composite'],
  },
  {
    id: 'gaussian',
    name: 'Gaussian',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['g16', 'g09', 'g03'],
    versionArgs: [],
    versionRegex: /(g\d+)/i,
    installable: false,
    installHint: 'Commercial software (gaussian.com) — point to your local g16/g09 binary.',
    description: 'Gaussian 16/09/03 ab initio, DFT, MP2, CCSD(T), composite methods, frequencies, TS, dipoles, and charges.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'excited', 'nmr', 'scan', 'irc', 'composite'],
  },
  {
    id: 'gamess',
    name: 'GAMESS (US)',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['rungms'],
    versionArgs: [],
    versionRegex: /(.*)/,
    installable: false,
    installHint: 'Obtain from msg.chem.iastate.edu/gamess and set path to rungms.',
    description: 'Ab initio, DFT, CIS/TD-DFT, and semi-empirical calculations via `rungms`.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts'],
  },
  {
    id: 'qchem',
    name: 'Q-Chem',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['qchem'],
    versionArgs: ['-v'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: false,
    installHint: 'Commercial software (q-chem.com) — set path to local qchem executable.',
    description: 'Ab initio, DFT, EOM-CC, frequencies, NMR, dipoles, and Mulliken charges.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'excited', 'nmr'],
  },
  {
    id: 'molpro',
    name: 'Molpro',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['molpro'],
    versionArgs: ['--version'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: false,
    installHint: 'Commercial software (molpro.net) — set path to local molpro executable.',
    description: 'High-accuracy correlated ab initio calculations (CCSD(T), MRCI, CASPT2, DFT).',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq'],
  },
  {
    id: 'vasp',
    name: 'VASP',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['vasp_std', 'vasp'],
    versionArgs: [],
    versionRegex: /(.*)/,
    installable: false,
    installHint: 'Commercial software (vasp.at) — set path to local vasp_std binary.',
    description: 'Periodic plane-wave DFT and projector-augmented-wave calculations (relax, vc-relax, DOS).',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'vc_relax', 'dos'],
  },
  {
    id: 'terachem',
    name: 'TeraChem',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['terachem'],
    versionArgs: ['--version'],
    versionRegex: /([0-9]+\.[0-9]+[^\s]*)/,
    installable: false,
    installHint: 'Commercial CUDA GPU software (petachem.com) — set path on a CUDA Linux host.',
    description: 'GPU-accelerated ab initio HF and DFT calculations.',
    supportedTasks: ['energy', 'optimize', 'frequencies'],
  },
  {
    id: 'pqs',
    name: 'PQS',
    category: 'commercial',
    runtime: 'native-bridge',
    binaries: ['pqs', 'pqs.x'],
    versionArgs: [],
    versionRegex: /(.*)/,
    installable: false,
    installHint: 'Commercial software (pqs-chem.com) — set path to local pqs executable.',
    description: 'Parallel Quantum Solutions ab initio, semi-empirical, and mechanics.',
    supportedTasks: ['energy', 'optimize', 'frequencies'],
  },
];

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function getPreferredChemEnvPath(): string {
  const candidates = [
    process.env.BROWSERMO_CONDA_ENV,
    '/opt/homebrew/Caskroom/miniconda/base/envs/browsermo-chem',
    path.join(os.homedir(), 'miniforge3', 'envs', 'browsermo-chem'),
    path.join(os.homedir(), 'miniconda3', 'envs', 'browsermo-chem'),
    path.join(os.homedir(), '.browsermo', 'conda-env'),
  ].filter(Boolean) as string[];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  if (fs.existsSync('/opt/homebrew/Caskroom/miniconda/base')) {
    return '/opt/homebrew/Caskroom/miniconda/base/envs/browsermo-chem';
  }
  return path.join(os.homedir(), '.browsermo', 'conda-env');
}

/** Whether a conda package is installed in BrowserMO's managed env (conda-meta/<name>-<ver>-<build>.json). */
export function isPackageInManagedEnv(pkg: string): boolean {
  const metaDir = path.join(getPreferredChemEnvPath(), 'conda-meta');
  try {
    const prefix = `${pkg}-`;
    return fs.readdirSync(metaDir).some((f) => {
      if (!f.startsWith(prefix) || !f.endsWith('.json')) return false;
      // Next char must start the version, so "qe" doesn't match "qe-tools-1.0"
      return /^\d/.test(f.slice(prefix.length));
    });
  } catch {
    return false;
  }
}

function condaBinDirs(): string[] {
  const home = os.homedir();
  const roots = [
    '/opt/homebrew/Caskroom/miniconda/base',
    '/opt/homebrew/Caskroom/miniforge/base',
    '/opt/homebrew/anaconda3',
    '/opt/homebrew/miniconda3',
    path.join(home, 'miniforge3'),
    path.join(home, 'mambaforge'),
    path.join(home, 'miniconda3'),
    path.join(home, 'anaconda3'),
    path.join(home, 'micromamba'),
    path.join(home, '.conda'),
  ];

  const dirs: string[] = [];
  const preferredEnvBin = path.join(getPreferredChemEnvPath(), 'bin');
  if (fs.existsSync(preferredEnvBin)) dirs.push(preferredEnvBin);

  for (const root of roots) {
    const envsDir = path.join(root, 'envs');
    if (fs.existsSync(envsDir)) {
      try {
        for (const entry of fs.readdirSync(envsDir)) {
          const envBin = path.join(envsDir, entry, 'bin');
          if (fs.existsSync(envBin)) {
            if (/browsermo|psi4|chem/i.test(entry)) dirs.unshift(envBin);
            else dirs.push(envBin);
          }
        }
      } catch {
        // ignore
      }
    }
    const baseBin = path.join(root, 'bin');
    if (fs.existsSync(baseBin)) dirs.push(baseBin);
  }
  return dirs;
}

function engineSearchDirs(): string[] {
  const envPaths = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return [...new Set([...condaBinDirs(), '/opt/homebrew/bin', '/usr/local/bin', ...envPaths])];
}

function findBinary(
  names: string[],
  customPath?: string,
  requireImportCheck?: { args: string[] },
  searchDirs: string[] = engineSearchDirs(),
): string | undefined {
  if (customPath && isExecutable(customPath)) {
    return customPath;
  }

  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!isExecutable(candidate)) continue;
      if (requireImportCheck) {
        try {
          execFileSync(candidate, requireImportCheck.args, {
            timeout: 3000,
            stdio: 'ignore',
          });
          return candidate;
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return undefined;
}


// ---------------------------------------------------------------------------
// Discovery is async: version probes (which start Python, etc.) run in parallel off the
// event loop, and results are cached per binary + mtime, so a re-scan after the first one
// only does cheap filesystem checks.
// ---------------------------------------------------------------------------

type ExecResult = { stdout: string; stderr: string; failed: boolean };
function run(file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', env }, (err, stdout, stderr) => {
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), failed: Boolean(err) });
    });
  });
}

function mtimeOf(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}

const versionCache = new Map<string, { mtimeMs: number; version?: string }>();
async function probeVersionAsync(executable: string, args: string[], pattern: RegExp): Promise<string | undefined> {
  if (args.length === 0) return path.basename(executable);
  const mtimeMs = mtimeOf(executable);
  const key = `${executable}\0${args.join(' ')}`;
  const hit = versionCache.get(key);
  if (hit && hit.mtimeMs === mtimeMs) return hit.version;
  const out = await run(executable, args, 5000, {
    ...process.env,
    PATH: `${path.dirname(executable)}${path.delimiter}${process.env.PATH ?? ''}`,
  });
  const combined = out.failed ? `${out.stdout}\n${out.stderr}` : out.stdout;
  const match = combined.match(pattern);
  const version = match
    ? match[1].trim()
    : out.failed
      ? undefined
      : out.stdout.trim().split('\n')[0]?.slice(0, 48);
  versionCache.set(key, { mtimeMs, version });
  return version;
}

const importCheckCache = new Map<string, { mtimeMs: number; ok: boolean }>();
async function findBinaryAsync(
  names: string[],
  customPath: string | undefined,
  importCheck: { args: string[] } | undefined,
  searchDirs: string[],
): Promise<string | undefined> {
  if (customPath && isExecutable(customPath)) return customPath;
  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (!isExecutable(candidate)) continue;
      if (!importCheck) return candidate;
      const mtimeMs = mtimeOf(candidate);
      const key = `${candidate}\0${importCheck.args.join(' ')}`;
      let hit = importCheckCache.get(key);
      if (!hit || hit.mtimeMs !== mtimeMs) {
        hit = { mtimeMs, ok: !(await run(candidate, importCheck.args, 3000)).failed };
        importCheckCache.set(key, hit);
      }
      if (hit.ok) return candidate;
    }
  }
  return undefined;
}

function stablePathsKey(customPaths: CustomEnginePaths): string {
  const keys = Object.keys(customPaths)
    .filter((k) => customPaths[k as EngineId] !== undefined)
    .sort();
  return JSON.stringify(keys.map((k) => [k, customPaths[k as EngineId]]));
}

let discoveryCache: { key: string; engines: EngineInfo[] } | null = null;
let discoveryInFlight: { key: string; promise: Promise<EngineInfo[]> } | null = null;

export function invalidateDiscoveryCache(): void {
  discoveryCache = null;
}

/** Last discovery result, if any (no probing). */
export function getCachedEngines(): EngineInfo[] | undefined {
  return discoveryCache?.engines;
}

export async function discoverEngines(customPaths: CustomEnginePaths = {}, forceRefresh = false): Promise<EngineInfo[]> {
  const key = stablePathsKey(customPaths);
  if (!forceRefresh && discoveryCache && discoveryCache.key === key) return discoveryCache.engines;
  // Concurrent callers (several tabs, install finishing) share one scan
  if (discoveryInFlight && discoveryInFlight.key === key) return discoveryInFlight.promise;

  const promise = (async () => {
    const searchDirs = engineSearchDirs();
    const engines = await Promise.all(
      ENGINE_SPECS.map(async (spec): Promise<EngineInfo> => {
        if (spec.runtime === 'browser-wasm') {
          return {
            id: spec.id,
            name: spec.name,
            category: spec.category,
            runtime: spec.runtime,
            available: true,
            installable: false,
            version: 'WASM',
            description: spec.description,
            supportedTasks: spec.supportedTasks,
          };
        }
        const importCheck = spec.id === 'ase' ? { args: ['-c', 'import ase'] } : undefined;
        const bin = await findBinaryAsync(spec.binaries, customPaths[spec.id], importCheck, searchDirs);
        return {
          id: spec.id,
          name: spec.name,
          category: spec.category,
          runtime: spec.runtime,
          available: Boolean(bin),
          installable: spec.installable,
          removable: Boolean(spec.installable && spec.condaPackage && isPackageInManagedEnv(spec.condaPackage)),
          condaPackage: spec.condaPackage,
          version: bin ? await probeVersionAsync(bin, spec.versionArgs, spec.versionRegex) : undefined,
          executablePath: bin,
          description: spec.description,
          installHint: spec.installHint,
          supportedTasks: spec.supportedTasks,
        };
      }),
    );
    discoveryCache = { key, engines };
    return engines;
  })();
  discoveryInFlight = { key, promise };
  try {
    return await promise;
  } finally {
    if (discoveryInFlight?.promise === promise) discoveryInFlight = null;
  }
}

/**
 * Executable for an engine: from the last scan when available, else a cheap filesystem lookup
 * (never runs synchronous Python import probes; triggers an async background scan instead).
 */
export function getEngineExecutable(id: EngineId, customPaths: CustomEnginePaths = {}): string | undefined {
  const key = stablePathsKey(customPaths);
  if (discoveryCache && discoveryCache.key === key) {
    return discoveryCache.engines.find((e) => e.id === id)?.executablePath;
  }
  const spec = ENGINE_SPECS.find((s) => s.id === id);
  if (!spec || spec.runtime === 'browser-wasm') return undefined;
  if (spec.id === 'ase') {
    // Trigger full async probe in the background without blocking the event loop
    void discoverEngines(customPaths);
  }
  return findBinary(spec.binaries, customPaths[spec.id]);
}

/** Async version of getEngineExecutable that runs import checks off the event loop when uncached. */
export async function getEngineExecutableAsync(id: EngineId, customPaths: CustomEnginePaths = {}): Promise<string | undefined> {
  const key = stablePathsKey(customPaths);
  if (discoveryCache && discoveryCache.key === key) {
    return discoveryCache.engines.find((e) => e.id === id)?.executablePath;
  }
  const spec = ENGINE_SPECS.find((s) => s.id === id);
  if (!spec || spec.runtime === 'browser-wasm') return undefined;
  const importCheck = spec.id === 'ase' ? { args: ['-c', 'import ase'] } : undefined;
  return findBinaryAsync(spec.binaries, customPaths[spec.id], importCheck, engineSearchDirs());
}
