export interface Atom {
  element: string;
  x: number;
  y: number;
  z: number;
  charge?: number;
  formalCharge?: number;
  /** ONIOM / QM-MM layer assignment: High (QM), Medium, or Low (MM / xTB). */
  layer?: 'H' | 'M' | 'L';
}

export interface Bond {
  a: number;
  b: number;
  order: 1 | 2 | 3;
}

export interface Lattice {
  a: [number, number, number];
  b: [number, number, number];
  c: [number, number, number];
  pbc: [boolean, boolean, boolean];
}

export interface Molecule {
  title: string;
  atoms: Atom[];
  bonds?: Bond[];
  charge: number;
  multiplicity: number;
  lattice?: Lattice;
}

export type EngineId =
  | 'rdkit-wasm'
  | 'huckel'
  | 'psi4'
  | 'xtb'
  | 'mopac'
  | 'obabel'
  | 'nwchem'
  | 'ase'
  | 'pwscf'
  | 'tinker'
  | 'orca'
  | 'gaussian'
  | 'gamess'
  | 'qchem'
  | 'molpro'
  | 'vasp'
  | 'terachem'
  | 'pqs';

export type EngineRuntime = 'browser-wasm' | 'native-bridge';

export interface EngineInfo {
  id: EngineId;
  name: string;
  category: 'wasm' | 'open-source' | 'commercial';
  runtime: EngineRuntime;
  available: boolean;
  installable: boolean;
  /** True when the engine's package lives in BrowserMO's own conda env, so the app can uninstall it. */
  removable?: boolean;
  condaPackage?: string;
  version?: string;
  executablePath?: string;
  description: string;
  installHint?: string;
  supportedTasks: CalculationTask[];
}

export type CalculationTask =
  | 'energy'
  | 'optimize'
  | 'frequencies'
  | 'opt_freq'
  | 'ts'
  | 'orbitals'
  | 'interaction'
  | 'excited'
  | 'nmr'
  | 'scan'
  | 'irc'
  | 'md'
  | 'composite'
  | 'vc_relax'
  | 'dos';

/** Internal coordinate stepped by a coordinate scan: 2 atoms = bond, 3 = angle, 4 = dihedral (0-based indices). */
export interface ScanOptions {
  atoms: number[];
  start: number;
  end: number;
  steps: number;
  /** Relaxed scans optimise all other coordinates at each point; rigid scans don't. */
  relaxed: boolean;
}

export interface ExcitedStateOptions {
  nStates: number;
  /** TD-DFT (default) or the Tamm-Dancoff approximation. */
  tda?: boolean;
  triplets?: boolean;
}

export interface IrcOptions {
  direction: 'both' | 'forward' | 'reverse';
  maxPoints: number;
}

export interface MdOptions {
  ensemble: 'nve' | 'nvt';
  temperatureK: number;
  timeStepFs: number;
  totalTimePs: number;
  dumpEveryFs: number;
}

export interface Psi4Options {
  method: 'scf' | 'dft' | 'mp2' | 'mp4' | 'ccsd' | 'ccsd(t)';
  functional:
    | 'b3lyp'
    | 'b3lyp-d3bj'
    | 'pbe'
    | 'pbe0'
    | 'wb97x-d'
    | 'bp86'
    | 'm06-2x'
    | 'blyp'
    | 'cam-b3lyp'
    | 'b97-d'
    | 'm05-2x'
    | 'tpss';
  basisSet: string;
  /** Optional custom basis-set definition block (mixed per-element assignments or Basis Set Exchange .gbs). */
  customBasis?: string;
  reference: 'rhf' | 'uhf' | 'rohf';
  memoryMb: number;
  threads: number;
  densityFitting: boolean;
  directScf: boolean;
  enableSymmetry: boolean;
  generateCubes: boolean;
  interactionApproach?: 'counterpoise' | 'sapt0' | 'sapt2';
  fragmentSplitIndex?: number;
  fragmentCharges?: [number, number];
  fragmentMultiplicities?: [number, number];
  additionalKeywords?: string;
}

export interface QuantumGenericOptions {
  method: string;
  basisSet: string;
  /** Optional custom basis-set definition block (Gaussian Gen/GenECP, ORCA %basis, NWChem basis, Q-Chem $basis). */
  customBasis?: string;
  memoryMb: number;
  threads: number;
  solvent?: string;
  compositeMethod?: 'CBS-QB3' | 'G3' | 'G4' | 'W1BD' | 'G3(MP2)' | 'G4(MP2)';
  additionalKeywords?: string;
}

export interface ForceFieldOptions {
  forceField: 'MMFF94' | 'UFF' | 'GAFF';
  steps: number;
}

export interface XtbOptions {
  gfnLevel: '2' | '1' | '0' | 'ff';
  solvent?: string;
  threads: number;
}

export interface MopacOptions {
  hamiltonian: 'PM7' | 'PM6-D3H4' | 'PM6' | 'AM1' | 'PM3';
}

export interface JobRequest {
  name: string;
  engine: EngineId;
  task: CalculationTask;
  molecule: Molecule;
  folder?: string;
  notes?: string;
  customInput?: string;
  psi4?: Psi4Options;
  quantum?: QuantumGenericOptions;
  forceField?: ForceFieldOptions;
  xtb?: XtbOptions;
  mopac?: MopacOptions;
  scan?: ScanOptions;
  excited?: ExcitedStateOptions;
  irc?: IrcOptions;
  md?: MdOptions;
  frequencyOptions?: { raman?: boolean; vcd?: boolean };
  /** Internal coordinates to freeze during optimization: each entry is 2 (bond), 3 (angle), or 4 (dihedral) 0-based atom indices. */
  frozen?: number[][];
  periodic?: {
    kpoints: [number, number, number];
    ecutwfc?: number;
  };
  analysis?: {
    nbo?: boolean;
    nto?: boolean;
    fukui?: boolean;
  };
  chain?: 'fukui';
  oniom?: {
    high: string;
    medium?: string;
    low: string;
    /** Charge and multiplicity pairs `[charge, mult]` for high (QM) and low (total/real) layers. */
    charges?: { high: [number, number]; low: [number, number] };
  };
}

export interface ExcitedState {
  state: number;
  energyEv: number;
  wavelengthNm: number;
  oscillatorStrength: number;
  symmetry?: string;
  /** e.g. "HOMO -> LUMO (0.97)" */
  transitions?: string;
}

export interface NmrShielding {
  atomIndex: number;
  element: string;
  isotropicPpm: number;
  anisotropyPpm?: number;
}

export interface ScanPoint {
  coordinate: number;
  energyHartree: number;
  atoms?: Atom[];
}

export interface NormalMode {
  index: number;
  frequencyCm1: number;
  irIntensity?: number;
  ramanActivity?: number;
  vcdRotationalStrength?: number;
  symmetry?: string;
  displacements: [number, number, number][];
}

export interface TrajectoryFrame {
  step: number;
  energyHartree: number;
  atoms: Atom[];
}

export interface CubeMetadata {
  name: string;
  label: string;
  filename: string;
  /** True for in-memory cubes (e.g. Extended Hückel) that are resolved locally rather than fetched via HTTP. */
  inline?: boolean;
  orbitalIndex?: number;
}

export interface ParsedResults {
  normalTermination: boolean;
  engineVersion?: string;
  method?: string;
  basis?: string;
  pointGroup?: string;
  cpuTimeSec?: number;
  wallTimeSec?: number;
  energies: Record<string, { value: number; unit: string }>;
  dipoleDebye?: { x: number; y: number; z: number; total: number };
  mullikenCharges?: { atomIndex: number; element: string; charge: number }[];
  naturalCharges?: { atomIndex: number; element: string; charge: number }[];
  nbos?: { index: number; type: string; atoms: number[]; occupancy: number; energyHartree: number }[];
  nboInteractions?: {
    donor: string;
    acceptor: string;
    energyKcal: number;
    donorAtoms?: number[];
    acceptorAtoms?: number[];
  }[];
  fukuiIndices?: { atomIndex: number; element: string; fPlus: number; fMinus: number; fDual: number }[];
  finalMolecule?: Molecule;
  trajectory?: TrajectoryFrame[];
  normalModes?: NormalMode[];
  imaginaryCount?: number;
  thermochemistry?: Record<string, string>;
  excitedStates?: ExcitedState[];
  nmrShieldings?: NmrShielding[];
  scan?: { label: string; unit: 'Å' | '°'; points: ScanPoint[] };
  ircPath?: TrajectoryFrame[];
  md?: {
    frames: TrajectoryFrame[];
    timeFs: number[];
    temperatureK?: number[];
    kineticHartree?: number[];
  };
  rotationalConstantsGHz?: [number, number, number];
  bondOrders?: { a: number; b: number; order: number }[];
  orbitalEnergiesEv?: { index: number; energyEv: number; occupancy: number; label?: string }[];
  homoIndex?: number;
  dos?: {
    energiesEv: number[];
    total: number[];
    fermiEv?: number;
    projected?: Record<string, number[]>;
  };
  finalLattice?: Lattice;
  cubes?: CubeMetadata[];
  errorMessage?: string;
}

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface JobResultCounts {
  modes?: number;
  trajectory?: number;
  excited?: number;
  nmr?: number;
  scan?: number;
  irc?: number;
}

export interface JobProgressEvent {
  type: 'progress';
  id: string;
  status: JobStatus;
  progressText?: string;
  logTail: string;
}

export interface JobRecord {
  id: string;
  name: string;
  engine: EngineId;
  runtime: EngineRuntime;
  task: CalculationTask;
  status: JobStatus;
  folder?: string;
  notes?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  inputMolecule: Molecule;
  inputText: string;
  outputLog: string;
  results?: ParsedResults;
  /** Compact array counts populated on list/SSE summary records. */
  resultCounts?: JobResultCounts;
  /** Precomputed chemical formula so list filtering doesn't need atom arrays. */
  formula?: string;
  /** True on list/SSE summary records; client fetches full details via GET /api/jobs/:id. */
  summary?: boolean;
  /** Bridge-internal pointer to the engine output file so raw.log doesn't duplicate it on disk. */
  logSource?: { file: string; extra?: string };
  workDir?: string;
  files?: string[];
  configSummary: string;
  progressText?: string;
  request?: Partial<JobRequest>;
}

export interface BridgeConfig {
  maxConcurrent: number;
  customPaths: Record<string, string | undefined>;
  jobsDiskBytes?: number;
  /** Extra browser origins allowed to call the bridge (besides localhost). */
  allowedOrigins?: string[];
}

export interface InstallStatus {
  installing: boolean;
  /** Which operation the status describes (defaults to install). */
  action?: 'install' | 'uninstall';
  engineId?: EngineId;
  log: string;
  success?: boolean;
  error?: string;
}
