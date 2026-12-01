import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HelpSearch, revealMenuItem, type MenuTarget } from './components/HelpSearch';
import { EngineSetupModal, engineSetupSeen, markEngineSetupSeen } from './components/EngineSetupModal';
import type { SettingsSearchEntry } from './services/settingsIndex';
import type {
  CalculationTask,
  CubeMetadata,
  EngineId,
  EngineInfo,
  ExcitedStateOptions,
  InstallStatus,
  IrcOptions,
  JobRecord,
  JobRequest,
  MdOptions,
  Molecule,
  NormalMode,
  Psi4Options,
  QuantumGenericOptions,
} from '../shared/types';
import { addHydrogens, centerMolecule, regenerateBonds, removeHydrogens, resolveBonds } from './chemistry/builder';
import { COMMON_BUILD_ELEMENTS } from './chemistry/elements';
import {
  computeFormula,
  computeMolecularMass,
  parseCif,
  parseMolBlock,
  parsePdb,
  parsePoscar,
  parseXyz,
  toCif,
  toMolBlock,
  toPdb,
  toPoscar,
  toXyz,
} from './chemistry/formats';
import { FRAGMENT_CATEGORIES, FRAGMENT_LIBRARY, fragmentToMolecule, type Fragment } from './chemistry/fragments';
import {
  deleteAtomsPreservingBonds,
  detectPointGroup,
  measureInternal,
  scanLabel,
  setInternal,
  symmetrize,
  validateSpinMultiplicity,
} from './chemistry/geometryOps';
import type { EnergyUnit } from './chemistry/units';
import {
  get2DSvgAndDescriptors,
  getMoleculeIdentifiers,
  prefetchRDKit,
  smilesTo3DMolecule,
} from './chemistry/rdkitWasm';
import { relax3DForceFieldAsync } from './chemistry/chemWorkerClient';
import { DATABASES, databaseUrl, pubchemToSmiles, type LookupKind } from './services/lookup';
import type { VolumetricCube } from './chemistry/cubeParser';
import { inlineCubeStore, inlineHuckelStore, runExtendedHuckel } from './chemistry/huckel';
import { computeHuckelCubeOffThread, loadCubeOffThread } from './chemistry/isosurfaceClient';
import { MoleculeCanvas, type DisplayStyle, type ViewportTool } from './components/MoleculeCanvas';
const ZMatrixModal = lazy(() => import('./components/ZMatrixModal').then((m) => ({ default: m.ZMatrixModal })));
const UnitCellModal = lazy(() => import('./components/UnitCellModal').then((m) => ({ default: m.UnitCellModal })));
import {
  cancelNativeJob,
  checkBridgeHealth,
  deleteNativeJob,
  cubeFileRequest,
  exportJobArchive,
  fetchEngines,
  fetchInputPreview,
  fetchJobDetail,
  fetchNativeJobs,
  importJobArchive,
  importRawOutput,
  installMissingEngine,
  resubmitNativeJob,
  uninstallEngine,
  saveEnginePaths,
  submitNativeJob,
  subscribeToBridgeEvents,
  updateNativeJobMeta,
  type HealthInfo,
} from './services/bridgeClient';
import { BasisSetSection } from './components/BasisSetField';
import { JobListPane } from './components/JobListPane';
import {
  jobStore,
  useActiveJob,
  useActiveJobStructural,
  useAllJobs,
  useJobCount,
} from './services/jobStore';
import { createZipBlob } from './services/zipClient';
import { applyThemeToDocument, loadSettings, resolveEffectiveTheme, saveSettings, type AppSettings } from './services/settings';
import {
  createTemplateFromRequest,
  deleteTemplate,
  exportTemplatesJson,
  importTemplatesJson,
  loadTemplates,
  renameTemplate,
  saveTemplates,
  type CalcTemplate,
} from './services/templates';

// Lazy-load secondary modals so initial startup JS stays minimal on low-end hardware
// Small LRU of parsed cube grids, keyed by job id + filename
const parsedCubeCache = new Map<string, VolumetricCube>();

const MenuCloseContext = React.createContext<() => void>(() => {});

/** Menu entry: runs the action and closes the open menu. */
function MenuItem({
  children,
  onSelect,
  disabled,
  checked,
  shortcut,
}: {
  children: React.ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  checked?: boolean;
  shortcut?: string;
}) {
  const close = React.useContext(MenuCloseContext);
  return (
    <button
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => {
        close();
        onSelect();
      }}
    >
      <span className="menu-check">{checked ? '✓' : ''}</span>
      <span className="menu-label">{children}</span>
      {shortcut && <span className="menu-shortcut">{shortcut}</span>}
    </button>
  );
}

/** Menu entry that opens a flyout submenu on hover or keyboard focus. */
function MenuSub({ label, disabled, children }: { label: string; disabled?: boolean; children: React.ReactNode }) {
  return (
    <div className="menu-sub" role="none">
      <button role="menuitem" aria-haspopup="menu" disabled={disabled} tabIndex={0}>
        <span className="menu-check" />
        <span className="menu-label">{label}</span>
        <span className="menu-arrow">›</span>
      </button>
      {!disabled && (
        <div className="menu-pop menu-pop-sub" role="menu">
          {children}
        </div>
      )}
    </div>
  );
}

type MenuId = 'file' | 'edit' | 'view' | 'build' | 'cleanup' | 'calculate' | 'lookup' | 'help';
const MENUS: { id: MenuId; label: string }[] = [
  { id: 'file', label: 'File' },
  { id: 'edit', label: 'Edit' },
  { id: 'view', label: 'View' },
  { id: 'build', label: 'Build' },
  { id: 'cleanup', label: 'Cleanup' },
  { id: 'calculate', label: 'Calculate' },
  { id: 'lookup', label: 'Lookup' },
  { id: 'help', label: 'Help' },
];
const MENU_LABELS: Record<string, string> = Object.fromEntries(MENUS.map((m) => [m.id, m.label]));

const TEMPLATES: { name: string; smiles: string }[] = [
  { name: 'Water', smiles: 'O' },
  { name: 'Ammonia', smiles: 'N' },
  { name: 'Methane', smiles: 'C' },
  { name: 'Ethylene', smiles: 'C=C' },
  { name: 'Acetylene', smiles: 'C#C' },
  { name: 'Formaldehyde', smiles: 'C=O' },
  { name: 'Ethanol', smiles: 'CCO' },
  { name: 'Acetic acid', smiles: 'CC(=O)O' },
  { name: 'Glycine', smiles: 'NCC(=O)O' },
  { name: 'Cyclohexane', smiles: 'C1CCCCC1' },
  { name: 'Benzene', smiles: 'c1ccccc1' },
  { name: 'Pyridine', smiles: 'c1ccncc1' },
  { name: 'Naphthalene', smiles: 'c1ccc2ccccc2c1' },
];

const LOOKUP_LABELS: Record<LookupKind, string> = {
  name: 'Name',
  smiles: 'SMILES',
  inchi: 'InChI',
  inchikey: 'InChIKey',
};

const SHORTCUTS: [string, string][] = [
  ['B', 'Draw'],
  ['V', 'Measure'],
  ['E', 'Erase'],
  ['Delete / Backspace', 'Delete selected atoms'],
  ['⌘O', 'Open structure'],
  ['⌘Z / ⇧⌘Z / ⌘Y', 'Undo / Redo'],
  ['⌘C', 'Copy structure as XYZ'],
  ['⌘V', 'Paste XYZ, MOL, PDB, CIF, SMILES or InChI'],
  ['?', 'Keyboard & trackpad shortcuts'],
  ['Esc', 'Close open menu or modal'],
  ['Two-finger drag', 'Rotate'],
  ['Shift + two-finger drag', 'Pan'],
  ['Pinch / scroll wheel', 'Zoom'],
];

/** Guesses the format of pasted text. */
function sniffStructureText(text: string): 'mol' | 'xyz' | 'pdb' | 'cif' | 'inchi' | 'smiles' | null {
  const t = text.trim();
  if (!t) return null;
  if (/V2000|V3000/.test(t)) return 'mol';
  if (/^data_/m.test(t)) return 'cif';
  if (/^(ATOM|HETATM|COMPND|HEADER)/m.test(t)) return 'pdb';
  if (/^\d+\s*(\r?\n|$)/.test(t)) return 'xyz';
  if (t.startsWith('InChI=')) return 'inchi';
  if (!/\s/.test(t)) return 'smiles';
  return null;
}

/** Guesses which computational chemistry engine produced a raw output log. */
function guessEngineFromOutput(text: string): EngineId {
  if (/O\s+R\s+C\s+A|ORCA TERMINATED NORMALLY/i.test(text)) return 'orca';
  if (/Entering Gaussian System|Normal termination of Gaussian/i.test(text)) return 'gaussian';
  if (/x\s+T\s+B|normal termination of xtb/i.test(text)) return 'xtb';
  if (/MOPAC|== MOPAC DONE ==/i.test(text)) return 'mopac';
  if (/Northwest Computational/i.test(text)) return 'nwchem';
  if (/Psi4|PSI4 exiting successfully/i.test(text)) return 'psi4';
  return 'psi4';
}

const DEFAULT_PANE_SIZES = { left: 270, right: 375 };
const PANE_MIN = { left: 200, right: 280 };
const PANE_MAX = { left: 560, right: 720 };

const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({ default: m.SettingsModal })),
);
const Sketcher2DModal = lazy(() =>
  import('./components/Sketcher2DModal').then((m) => ({ default: m.Sketcher2DModal })),
);
const JobCompareModal = lazy(() =>
  import('./components/JobCompareModal').then((m) => ({ default: m.JobCompareModal })),
);
const JobResultsPanel = lazy(() =>
  import('./components/JobResultsPanel').then((m) => ({ default: m.JobResultsPanel })),
);

const EMPTY_MOLECULE: Molecule = {
  title: 'Untitled',
  atoms: [],
  bonds: [],
  charge: 0,
  multiplicity: 1,
};

const FALLBACK_ENGINES: EngineInfo[] = [
  {
    id: 'rdkit-wasm',
    name: 'RDKit.js (in browser)',
    category: 'wasm',
    runtime: 'browser-wasm',
    available: true,
    installable: false,
    version: 'WASM',
    description: 'Structure cleanup, SMILES conversion and descriptors.',
    supportedTasks: ['energy', 'optimize'],
  },
  {
    id: 'psi4',
    name: 'PSI4',
    category: 'open-source',
    runtime: 'native-bridge',
    available: false,
    installable: true,
    condaPackage: 'psi4',
    description: 'Needs the local or remote server.',
    supportedTasks: ['energy', 'optimize', 'frequencies', 'opt_freq', 'ts', 'orbitals', 'interaction', 'excited', 'scan', 'irc'],
  },
];

const DEFAULT_PSI4: Psi4Options = {
  method: 'dft',
  functional: 'b3lyp',
  basisSet: '6-31G(d)',
  reference: 'rhf',
  memoryMb: 2048,
  threads: 4,
  densityFitting: true,
  directScf: false,
  enableSymmetry: true,
  generateCubes: false,
  interactionApproach: 'counterpoise',
  additionalKeywords: '',
};

const DEFAULT_QUANTUM: QuantumGenericOptions = {
  method: 'B3LYP',
  basisSet: '6-31G(d)',
  memoryMb: 2048,
  threads: 4,
  additionalKeywords: '',
};

const TASK_LABELS: Record<CalculationTask, string> = {
  energy: 'Molecular Energy',
  optimize: 'Geometry Optimization',
  frequencies: 'Vibrational Frequencies (IR)',
  opt_freq: 'Optimize + Vib Frequencies',
  ts: 'Transition State Optimization',
  orbitals: 'Molecular Orbitals (3D Cubes)',
  interaction: 'Interaction Energy (CP / SAPT)',
  excited: 'Excited States / UV-Vis',
  nmr: 'NMR Shielding',
  scan: 'Coordinate Scan',
  irc: 'Intrinsic Reaction Coordinate (IRC)',
  md: 'Molecular Dynamics',
  composite: 'Composite Thermochemistry',
  vc_relax: 'Variable-Cell Relaxation',
  dos: 'Density of States (DOS)',
};

const PALETTE_ELEMENTS = ['C', 'H', 'N', 'O', 'F', 'P', 'S', 'Cl', 'Br', 'I'];

/**
 * Live updates arrive as freshly parsed JSON, so every nested object is new even when
 * nothing changed. Reuse the previous objects where content is identical, so components
 * keyed on them (notably the 3D scene) don't rebuild on every progress tick.
 */
/**
 * Subscribes only to the active job (including live progress ticks) so progress updates
 * re-render only JobResultsPanel rather than the entire App shell.
 */
function LiveJobResultsContainer({
  jobId,
  ...rest
}: { jobId: string } & Omit<React.ComponentProps<typeof JobResultsPanel>, 'job'>) {
  const liveJob = useActiveJob(jobId);
  if (!liveJob) return <div className="empty-state">No job selected.</div>;
  return (
    <Suspense fallback={<div className="empty-state">Loading results…</div>}>
      <JobResultsPanel job={liveJob} {...rest} />
    </Suspense>
  );
}

/** Subscribes to the full job list only while the Compare modal is open. */
function LiveCompareModalContainer({
  initialUnit,
  onClose,
}: {
  initialUnit: EnergyUnit;
  onClose: () => void;
}) {
  const jobs = useAllJobs();
  return (
    <Suspense fallback={null}>
      <JobCompareModal jobs={jobs} initialUnit={initialUnit} onClose={onClose} />
    </Suspense>
  );
}

/**
 * Returns a function with a stable identity that always calls the latest `fn`.
 * Lets memoised children (canvas, results panel) skip re-rendering when the
 * parent re-renders for unrelated state.
 */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

export function App() {
  // Molecule + atomic Undo/Redo history (React 19 StrictMode safe)
  const [molHistory, setMolHistory] = useState<{ past: Molecule[]; present: Molecule; future: Molecule[] }>({
    past: [],
    present: EMPTY_MOLECULE,
    future: [],
  });
  const molecule = molHistory.present;
  const undoStack = molHistory.past;
  const redoStack = molHistory.future;

  const setMoleculeMeta = useCallback((updater: (prev: Molecule) => Molecule) => {
    setMolHistory((h) => ({ ...h, present: updater(h.present) }));
  }, []);

  const updateMolecule = useCallback((next: Molecule) => {
    setMolHistory((h) => {
      const cap = next.atoms.length > 400 ? 10 : 35;
      return {
        past: [...h.past.slice(-(cap - 1)), h.present],
        present: next,
        future: [],
      };
    });
    setSvg2D(undefined);
  }, []);

  const handleUndo = useCallback(() => {
    setMolHistory((h) => {
      if (h.past.length === 0) return h;
      const last = h.past[h.past.length - 1];
      return {
        past: h.past.slice(0, -1),
        present: last,
        future: [...h.future, h.present],
      };
    });
    setSvg2D(undefined);
  }, []);

  const handleRedo = useCallback(() => {
    setMolHistory((h) => {
      if (h.future.length === 0) return h;
      const next = h.future[h.future.length - 1];
      return {
        past: [...h.past, h.present],
        present: next,
        future: h.future.slice(0, -1),
      };
    });
    setSvg2D(undefined);
  }, []);

  // App settings (dark mode default, persisted)
  const [settings, setSettingsState] = useState<AppSettings>(() => {
    const loaded = loadSettings();
    applyThemeToDocument(loaded.theme);
    return loaded;
  });

  const handleChangeSettings = useCallback((next: AppSettings) => {
    setSettingsState((prev) => {
      if (next.defaultStyle !== prev.defaultStyle) {
        setDisplayStyle(next.defaultStyle);
      }
      return next;
    });
    saveSettings(next);
    applyThemeToDocument(next.theme);
  }, []);

  // Viewport & drawing tools
  const [displayStyle, setDisplayStyle] = useState<DisplayStyle>(() => loadSettings().defaultStyle);
  const [tool, setTool] = useState<ViewportTool>('draw');
  const [activeElement, setActiveElement] = useState('C');
  const [activeBondOrder, setActiveBondOrder] = useState<1 | 2 | 3>(1);
  const [selectedAtoms, setSelectedAtoms] = useState<number[]>([]);
  const [resetSignal, setResetSignal] = useState(0);
  const capturePngRef = useRef<(() => string | null) | null>(null);

  // Modals & auxiliary builder controls
  const [sketcherOpen, setSketcherOpen] = useState(false);
  const [xyzModalOpen, setXyzModalOpen] = useState(false);
  const [xyzDraft, setXyzDraft] = useState('');
  const [importOutOpen, setImportOutOpen] = useState(false);
  const [importOutEngine, setImportOutEngine] = useState<EngineId>('psi4');
  const [smilesInput, setSmilesInput] = useState('');
  const [hydrogenPrompt, setHydrogenPrompt] = useState<{ smiles: string; title?: string; remember: boolean } | null>(
    null,
  );
  const [lookupPrompt, setLookupPrompt] = useState<{
    kind: LookupKind;
    value: string;
    busy: boolean;
    error?: string;
  } | null>(null);
  const [infoOpen, setInfoOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [symOpen, setSymOpen] = useState(false);
  const [symTolerance, setSymTolerance] = useState(0.1);
  const [zmatOpen, setZmatOpen] = useState(false);
  const [unitCellOpen, setUnitCellOpen] = useState(false);
  const [neighborCells, setNeighborCells] = useState<1 | 2 | 3>(1);
  const [periodicOpts, setPeriodicOpts] = useState<{ kpoints: [number, number, number]; ecutwfc: number }>({
    kpoints: [2, 2, 2],
    ecutwfc: 40,
  });
  const [frozenCoords, setFrozenCoords] = useState<number[][]>([]);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  } | null>(null);
  const [smilesLoading, setSmilesLoading] = useState(false);
  const [svg2D, setSvg2D] = useState<string | undefined>();

  // Bridge & Engines
  const [bridgeOnline, setBridgeOnline] = useState(false);
  const [bridgeDisconnected, setBridgeDisconnected] = useState(false);
  const [sseNonce, setSseNonce] = useState(0);
  const [hostHardware, setHostHardware] = useState<HealthInfo['hardware']>(undefined);
  const [engines, setEngines] = useState<EngineInfo[]>(FALLBACK_ENGINES);
  const [customPaths, setCustomPaths] = useState<Record<string, string | undefined>>({});
  const [installStatus, setInstallStatus] = useState<InstallStatus | undefined>();
  const [settingsModalTab, setSettingsModalTab] = useState<'appearance' | 'performance' | 'engines' | null>(null);
  // Setting to scroll to and highlight when Settings opens from the Help search
  const [settingsFocus, setSettingsFocus] = useState<SettingsSearchEntry | null>(null);
  useEffect(() => {
    if (!settingsModalTab) setSettingsFocus(null);
  }, [settingsModalTab]);
  // Engine setup popup: first visit without a bridge, or when reaching for an engine offline
  const [engineSetupOpen, setEngineSetupOpen] = useState(false);
  const closeEngineSetup = useCallback(() => {
    setEngineSetupOpen(false);
    markEngineSetupSeen();
  }, []);
  const openSettingFromSearch = useCallback((entry: SettingsSearchEntry) => {
    setOpenMenu(null);
    setSettingsFocus(entry);
    setSettingsModalTab('appearance');
  }, []);

  // Calculation Setup
  const [selectedEngine, setSelectedEngine] = useState<EngineId>('psi4');
  const [task, setTask] = useState<CalculationTask>('opt_freq');
  const [jobName, setJobName] = useState('');
  const [psi4Opts, setPsi4Opts] = useState<Psi4Options>(DEFAULT_PSI4);
  const [quantumOpts, setQuantumOpts] = useState<QuantumGenericOptions>(DEFAULT_QUANTUM);
  const [ffOption, setFfOption] = useState<'MMFF94' | 'UFF' | 'GAFF'>('MMFF94');
  const [xtbLevel, setXtbLevel] = useState<'2' | '1' | '0' | 'ff'>('2');
  const [xtbSolvent, setXtbSolvent] = useState('none');
  const [mopacHam, setMopacHam] = useState<'PM7' | 'PM6-D3H4' | 'PM6' | 'AM1' | 'PM3'>('PM7');
  const [excitedOpts, setExcitedOpts] = useState<ExcitedStateOptions>({ nStates: 10, tda: false, triplets: false });
  const [scanOpts, setScanOpts] = useState<{ start: number; end: number; steps: number; relaxed: boolean }>({
    start: 1.0,
    end: 2.0,
    steps: 10,
    relaxed: true,
  });
  const [ircOpts, setIrcOpts] = useState<IrcOptions>({ direction: 'both', maxPoints: 20 });
  const [mdOpts, setMdOpts] = useState<MdOptions>({
    ensemble: 'nvt',
    temperatureK: 300,
    timeStepFs: 1.0,
    totalTimePs: 1.0,
    dumpEveryFs: 50,
  });
  const [freqOpts, setFreqOpts] = useState<{ raman: boolean; vcd: boolean }>({ raman: false, vcd: false });
  const [analysisOpts, setAnalysisOpts] = useState<{ nbo: boolean; nto: boolean; fukui: boolean }>({
    nbo: false,
    nto: false,
    fukui: false,
  });
  const [chargeSource, setChargeSource] = useState<'mulliken' | 'npa' | 'fukui_plus' | 'fukui_minus'>('mulliken');
  const [showLayers, setShowLayers] = useState(true);
  const [oniomEnabled, setOniomEnabled] = useState(false);
  const [oniomOpts, setOniomOpts] = useState<{
    high: string;
    medium: string;
    low: string;
    highCharge: number;
    highMult: number;
    lowCharge: number;
    lowMult: number;
  }>({
    high: 'B3LYP/6-31G(d)',
    medium: '',
    low: 'UFF',
    highCharge: 0,
    highMult: 1,
    lowCharge: 0,
    lowMult: 1,
  });
  const [overrideSpinCheck, setOverrideSpinCheck] = useState(false);
  const [previewInputOpen, setPreviewInputOpen] = useState(false);
  const [customInputText, setCustomInputText] = useState('');
  const [useCustomInput, setUseCustomInput] = useState(false);
  const [templates, setTemplates] = useState<CalcTemplate[]>(() => loadTemplates());
  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [saveTemplateOpen, setSaveTemplateOpen] = useState(false);
  const [templateNameDraft, setTemplateNameDraft] = useState('');
  const [manageTemplatesOpen, setManageTemplatesOpen] = useState(false);
  const [renamingTplId, setRenamingTplId] = useState<string | null>(null);
  const [renamingTplName, setRenamingTplName] = useState('');

  // Jobs & Results (held in external jobStore so progress ticks never re-render App)
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const jobCount = useJobCount();
  const activeJob = useActiveJobStructural(activeJobId);
  const [leftTab, setLeftTab] = useState<'structure' | 'jobs'>('structure');
  const [rightTab, setRightTab] = useState<'setup' | 'results'>('setup');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cleaningUp, setCleaningUp] = useState(false);

  // Results Overlays
  const [showChargeColors, setShowChargeColors] = useState(false);
  const [showDipole, setShowDipole] = useState(false);
  const [activeMode, setActiveMode] = useState<NormalMode | null>(null);
  const [animateMode, setAnimateMode] = useState(false);
  const [activeTrajStep, setActiveTrajStep] = useState(0);
  const [activeScanIndex, setActiveScanIndex] = useState<number | null>(null);
  const [activeCube, setActiveCube] = useState<VolumetricCube | null>(null);
  const [espCube, setEspCube] = useState<VolumetricCube | null>(null);
  const [activeCubeFilename, setActiveCubeFilename] = useState<string | null>(null);
  const [cubeIsoValue, setCubeIsoValue] = useState(0.03);
  const [loadingCube, setLoadingCube] = useState(false);
  const adjustBaseMolRef = useRef<Molecule | null>(null);

  const hydratedJobIdsRef = useRef<Set<string>>(new Set());

  const symPreview = useMemo(() => {
    if (!symOpen) return null;
    if (molecule.atoms.length > 200) {
      return { error: 'Symmetrization is limited to structures with 200 atoms or fewer.' };
    }
    try {
      return { result: symmetrize(molecule, symTolerance) };
    } catch (err: unknown) {
      return { error: err instanceof Error ? err.message : 'Symmetrization failed' };
    }
  }, [symOpen, molecule, symTolerance]);

  // Compute trajectory/scan/IRC/MD bond connectivity once per job so playback frames skip bond perception
  const activeJobBaseBonds = useMemo(() => {
    if (!activeJob) return undefined;
    const base = activeJob.results?.finalMolecule ?? activeJob.inputMolecule;
    if (!base || base.atoms.length === 0) return undefined;
    return base.bonds ?? resolveBonds(base);
  }, [activeJob]);

  const displayedMolecule = useMemo<Molecule>(() => {
    if (rightTab === 'results' && activeJob) {
      const base = activeJob.results?.finalMolecule ?? activeJob.inputMolecule;
      const bondsFor = (frameAtoms: Molecule['atoms']) =>
        activeJobBaseBonds && frameAtoms.length === base.atoms.length ? activeJobBaseBonds : undefined;

      const scanPts = activeJob.results?.scan?.points;
      if (scanPts && activeScanIndex !== null && scanPts[activeScanIndex]?.atoms) {
        const frameAtoms = scanPts[activeScanIndex].atoms!;
        return { ...base, atoms: frameAtoms, bonds: bondsFor(frameAtoms) };
      }
      const irc = activeJob.results?.ircPath;
      if (irc && irc.length > 1 && irc[activeTrajStep]) {
        const frameAtoms = irc[activeTrajStep].atoms;
        return { ...base, atoms: frameAtoms, bonds: bondsFor(frameAtoms) };
      }
      const mdFrames = activeJob.results?.md?.frames;
      if (mdFrames && mdFrames.length > 0) {
        const frame = mdFrames[Math.min(activeTrajStep, mdFrames.length - 1)];
        return { ...base, atoms: frame.atoms, bonds: bondsFor(frame.atoms) };
      }
      const traj = activeJob.results?.trajectory;
      if (traj && traj.length > 1 && traj[activeTrajStep]) {
        const frameAtoms = traj[activeTrajStep].atoms;
        return { ...base, atoms: frameAtoms, bonds: bondsFor(frameAtoms) };
      }
      if (activeJob.results?.finalMolecule && activeJob.results.finalMolecule.atoms.length > 0) {
        const fin = activeJob.results.finalMolecule;
        if (showChargeColors) {
          const res = activeJob.results;
          const atoms = fin.atoms.map((a, idx) => {
            let q = a.charge;
            if (chargeSource === 'npa' && res.naturalCharges) {
              q = res.naturalCharges.find((c) => c.atomIndex === idx)?.charge ?? q;
            } else if (chargeSource === 'fukui_plus' && res.fukuiIndices) {
              q = res.fukuiIndices.find((c) => c.atomIndex === idx)?.fPlus ?? q;
            } else if (chargeSource === 'fukui_minus' && res.fukuiIndices) {
              q = res.fukuiIndices.find((c) => c.atomIndex === idx)?.fMinus ?? q;
            } else if (res.mullikenCharges) {
              q = res.mullikenCharges.find((c) => c.atomIndex === idx)?.charge ?? q;
            }
            return { ...a, charge: q };
          });
          return { ...fin, atoms };
        }
        return fin;
      }
      if (activeJob.inputMolecule && activeJob.inputMolecule.atoms.length > 0) {
        return activeJob.inputMolecule;
      }
    }
    return molecule;
  }, [rightTab, activeJob, activeJobBaseBonds, activeTrajStep, activeScanIndex, molecule, showChargeColors, chargeSource]);

  // Keep scan start/end initialized from current selection when 2-4 atoms are selected
  useEffect(() => {
    if (![2, 3, 4].includes(selectedAtoms.length)) return;
    const val = measureInternal(molecule, selectedAtoms);
    if (val === null) return;
    setScanOpts((prev) => ({
      ...prev,
      start: Number(val.toFixed(4)),
      end: Number((val + (selectedAtoms.length === 2 ? 1.0 : 180)).toFixed(4)),
    }));
    // Only re-seed when selection changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedAtoms]);

  // Spin / charge validation (reset override when structure changes)
  const spinCheck = useMemo(() => validateSpinMultiplicity(molecule), [molecule]);
  useEffect(() => {
    if (spinCheck.ok && overrideSpinCheck) setOverrideSpinCheck(false);
  }, [spinCheck.ok, overrideSpinCheck]);

  // Point group detection (memoised, skipped above 200 atoms)
  const pointGroupInfo = useMemo(() => {
    if (displayedMolecule.atoms.length === 0 || displayedMolecule.atoms.length > 200) return null;
    return detectPointGroup(displayedMolecule.atoms);
  }, [displayedMolecule.atoms]);

  const [openMenu, setOpenMenu] = useState<MenuId | null>(null);
  const menubarRef = useRef<HTMLElement | null>(null);
  const structureFileInputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (e: PointerEvent) => {
      if (!menubarRef.current?.contains(e.target as Node)) setOpenMenu(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [openMenu]);
  const closeMenu = useCallback(() => setOpenMenu(null), []);

  // Help → search: open the menu holding a result and highlight the entry
  const [menuReveal, setMenuReveal] = useState<MenuTarget | null>(null);
  useEffect(() => {
    if (!menuReveal) return;
    if (openMenu !== menuReveal.menu) {
      setMenuReveal(null);
      return;
    }
    return revealMenuItem(menubarRef.current, menuReveal);
  }, [menuReveal, openMenu]);
  const revealMenu = useCallback((target: MenuTarget) => {
    setOpenMenu(target.menu as MenuId);
    setMenuReveal(target);
  }, []);

  // Resizable side panes: widths live in CSS variables while dragging (no React re-render
  // per pointer move) and are saved when the drag ends.
  const workspaceRef = useRef<HTMLElement | null>(null);
  const [paneSizes, setPaneSizes] = useState<{ left: number; right: number }>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('browsermo.paneSizes') ?? 'null');
      if (saved && typeof saved.left === 'number' && typeof saved.right === 'number') return saved;
    } catch {
      // ignore
    }
    return DEFAULT_PANE_SIZES;
  });
  useEffect(() => {
    try {
      localStorage.setItem('browsermo.paneSizes', JSON.stringify(paneSizes));
    } catch {
      // ignore
    }
  }, [paneSizes]);
  const resetPaneSizes = () => setPaneSizes(DEFAULT_PANE_SIZES);
  const startPaneResize = (side: 'left' | 'right') => (e: React.PointerEvent<HTMLDivElement>) => {
    const ws = workspaceRef.current;
    if (!ws || e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = paneSizes[side];
    const otherW = side === 'left' ? paneSizes.right : paneSizes.left;
    const total = ws.clientWidth;
    let width = startW;
    document.body.classList.add('is-resizing');
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const wanted = side === 'left' ? startW + dx : startW - dx;
      // Keep at least 320px for the 3D viewport
      const max = Math.max(PANE_MIN[side], Math.min(PANE_MAX[side], total - otherW - 320 - 10));
      width = Math.round(Math.max(PANE_MIN[side], Math.min(max, wanted)));
      ws.style.setProperty(side === 'left' ? '--left-w' : '--right-w', `${width}px`);
    };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      document.body.classList.remove('is-resizing');
      setPaneSizes((p) => ({ ...p, [side]: width }));
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };
  const onPaneHandleKey = (side: 'left' | 'right') => (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = (e.key === 'ArrowRight' ? 16 : -16) * (side === 'left' ? 1 : -1);
    setPaneSizes((p) => ({ ...p, [side]: Math.max(PANE_MIN[side], Math.min(PANE_MAX[side], p[side] + step)) }));
  };

  const openCoordinatesEditor = () => {
    setXyzDraft(displayedMolecule.atoms.length > 0 ? toXyz(displayedMolecule) : '');
    setXyzModalOpen(true);
  };

  const deleteSelectedAtoms = useStableCallback(() => {
    if (selectedAtoms.length === 0 || (rightTab === 'results' && activeJob !== null)) return;
    updateMolecule(deleteAtomsPreservingBonds(molecule, selectedAtoms));
    setSelectedAtoms([]);
  });

  // Global keyboard shortcuts (single listener attached once via stable callback)
  const handleGlobalKeyDown = useStableCallback((e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (openMenu) { setOpenMenu(null); return; }
      if (engineSetupOpen) { closeEngineSetup(); return; }
      if (confirmDialog) { setConfirmDialog(null); return; }
      if (hydrogenPrompt) { setHydrogenPrompt(null); return; }
      if (lookupPrompt) { setLookupPrompt(null); return; }
      if (compareOpen) { setCompareOpen(false); return; }
      if (sketcherOpen) { setSketcherOpen(false); return; }
      if (previewInputOpen) { setPreviewInputOpen(false); return; }
      if (infoOpen) { setInfoOpen(false); return; }
      if (shortcutsOpen) { setShortcutsOpen(false); return; }
      if (xyzModalOpen) { setXyzModalOpen(false); return; }
      if (importOutOpen) { setImportOutOpen(false); return; }
      if (settingsModalTab) { setSettingsModalTab(null); return; }
      return;
    }

    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      structureFileInputRef.current?.click();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      handleRedo();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) handleRedo();
      else handleUndo();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (selectedAtoms.length > 0 && !(rightTab === 'results' && activeJob !== null)) {
        e.preventDefault();
        deleteSelectedAtoms();
      }
      return;
    }
    if (e.key === '?') {
      e.preventDefault();
      setShortcutsOpen(true);
      return;
    }
    if (e.key.toLowerCase() === 'b') setTool('draw');
    else if (e.key.toLowerCase() === 'v') setTool('select');
    else if (e.key.toLowerCase() === 'e') setTool('erase');
  });

  useEffect(() => {
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [handleGlobalKeyDown]);

  // Refresh bridge & engines (cached on server unless forceRefresh = true)
  const refreshBridge = useCallback(async (forceRefresh = false) => {
    const health = await checkBridgeHealth();
    setBridgeOnline(health.ok);
    if (health.ok) setBridgeDisconnected(false);
    setHostHardware(health.hardware);
    if (health.ok) {
      if (health.hardware) {
        setPsi4Opts((o) => ({
          ...o,
          memoryMb: Math.min(o.memoryMb, health.hardware!.recommendedMemoryMb),
          threads: Math.min(o.threads, health.hardware!.recommendedThreads),
        }));
        setQuantumOpts((o) => ({
          ...o,
          memoryMb: Math.min(o.memoryMb, health.hardware!.recommendedMemoryMb),
          threads: Math.min(o.threads, health.hardware!.recommendedThreads),
        }));
      }
      try {
        const res = await fetchEngines(forceRefresh);
        setEngines(res.engines);
        setCustomPaths(res.customPaths);
        if (res.installStatus) setInstallStatus(res.installStatus);
        setSelectedEngine((prev) => {
          const cur = res.engines.find((e) => e.id === prev);
          if (cur?.available) return prev;
          const pref =
            res.engines.find((e) => e.id === 'psi4' && e.available) ??
            res.engines.find((e) => e.id === 'xtb' && e.available) ??
            res.engines.find((e) => e.available);
          return pref ? pref.id : 'rdkit-wasm';
        });
        const jobs = await fetchNativeJobs();
        jobStore.setNativeSnapshot(jobs);
        return true;
      } catch {
        setBridgeOnline(false);
        return false;
      }
    }
    setEngines(FALLBACK_ENGINES);
    setSelectedEngine('rdkit-wasm');
    return false;
  }, []);

  useEffect(() => {
    void refreshBridge().then((ok) => {
      if (!ok && !engineSetupSeen()) setEngineSetupOpen(true);
    });
  }, [refreshBridge]);

  // While the setup popup is open, watch for the bridge the user is starting
  useEffect(() => {
    if (!engineSetupOpen || bridgeOnline) return;
    let alive = true;
    const timer = window.setInterval(async () => {
      const health = await checkBridgeHealth();
      if (alive && health.ok) void refreshBridge(false);
    }, 3000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [engineSetupOpen, bridgeOnline, refreshBridge]);

  useEffect(() => {
    if (!bridgeOnline) return;
    return subscribeToBridgeEvents(
      (jobs, inst) => {
        setBridgeDisconnected(false);
        jobStore.setNativeSnapshot(jobs);
        if (inst) setInstallStatus(inst);
      },
      (updatedJob) => {
        const stateChanged = jobStore.upsertNativeJob(updatedJob);
        if (stateChanged) hydratedJobIdsRef.current.delete(updatedJob.id);
      },
      (inst, updatedEngines) => {
        setInstallStatus(inst);
        if (updatedEngines) setEngines(updatedEngines);
      },
      () => {
        setBridgeDisconnected(true);
      },
      (ev) => {
        jobStore.patchNativeProgress(ev);
      },
    );
  }, [bridgeOnline, sseNonce]);

  // Poll health every 5 s while SSE is disconnected, then refresh & re-subscribe once back
  useEffect(() => {
    if (!bridgeDisconnected) return;
    let alive = true;
    const timer = window.setInterval(async () => {
      const health = await checkBridgeHealth();
      if (!alive) return;
      if (health.ok) {
        setBridgeDisconnected(false);
        setBridgeOnline(true);
        void refreshBridge(false);
        setSseNonce((n) => n + 1);
      }
    }, 5000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [bridgeDisconnected, refreshBridge]);

  // Clear 2D preview if canvas cleared; RDKit WASM only loads on explicit user request (saves ~30 MB RAM)
  useEffect(() => {
    if (molecule.atoms.length === 0) setSvg2D(undefined);
  }, [molecule.atoms.length]);

  // Fetch full job details + raw output log on demand when user selects a summary or truncated native job
  const activeNativeNeedsHydration = Boolean(
    bridgeOnline &&
      activeJob &&
      activeJob.runtime === 'native-bridge' &&
      (activeJob.summary ||
        (activeJob.status !== 'running' &&
          activeJob.status !== 'queued' &&
          (activeJob.outputLog.startsWith('… [truncated') || !hydratedJobIdsRef.current.has(activeJob.id)))),
  );
  useEffect(() => {
    if (!activeJobId || !activeNativeNeedsHydration) return;
    let cancelled = false;
    fetchJobDetail(activeJobId)
      .then((fullJob) => {
        if (cancelled) return;
        hydratedJobIdsRef.current.add(activeJobId);
        jobStore.replaceNativeJob(fullJob);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeJobId, activeNativeNeedsHydration]);

  // Auto-enable dipole vector when opening a completed job that has one
  useEffect(() => {
    setActiveMode(null);
    setAnimateMode(false);
    setActiveCube(null);
    setEspCube(null);
    setActiveCubeFilename(null);
    setShowChargeColors(false);
    setShowDipole(settings.autoShowDipole && Boolean(activeJob?.results?.dipoleDebye));
    setActiveScanIndex(null);
    const frames = activeJob?.results?.ircPath ?? activeJob?.results?.trajectory;
    setActiveTrajStep(frames && frames.length > 0 ? frames.length - 1 : 0);
  }, [
    activeJobId,
    activeJob?.results?.dipoleDebye?.total,
    activeJob?.results?.trajectory?.length,
    activeJob?.results?.ircPath?.length,
    settings.autoShowDipole,
  ]);

  const currentEngineInfo = useMemo(
    () => engines.find((e) => e.id === selectedEngine) ?? engines[0],
    [engines, selectedEngine],
  );

  useEffect(() => {
    if (currentEngineInfo && !currentEngineInfo.supportedTasks.includes(task)) {
      setTask(currentEngineInfo.supportedTasks[0] ?? 'energy');
    }
  }, [currentEngineInfo, task]);

  const buildJobRequest = useCallback((): JobRequest => {
    const formulaStr = computeFormula(molecule.atoms);
    return {
      name: jobName.trim() || `${formulaStr} (${selectedEngine})`,
      engine: selectedEngine,
      task,
      molecule,
      customInput: useCustomInput ? customInputText : undefined,
      psi4: selectedEngine === 'psi4' ? psi4Opts : undefined,
      quantum:
        !['psi4', 'xtb', 'mopac', 'obabel', 'rdkit-wasm'].includes(selectedEngine) ? quantumOpts : undefined,
      forceField:
        selectedEngine === 'obabel' || selectedEngine === 'rdkit-wasm'
          ? { forceField: ffOption, steps: 250 }
          : undefined,
      xtb: selectedEngine === 'xtb' ? { gfnLevel: xtbLevel, solvent: xtbSolvent, threads: 4 } : undefined,
      mopac: selectedEngine === 'mopac' ? { hamiltonian: mopacHam } : undefined,
      excited: task === 'excited' ? excitedOpts : undefined,
      scan: task === 'scan' && [2, 3, 4].includes(selectedAtoms.length) ? { atoms: selectedAtoms, ...scanOpts } : undefined,
      irc: task === 'irc' ? ircOpts : undefined,
      md: task === 'md' ? mdOpts : undefined,
      frozen: frozenCoords.length > 0 ? frozenCoords : undefined,
      periodic: selectedEngine === 'pwscf' || selectedEngine === 'vasp' ? periodicOpts : undefined,
      analysis:
        (selectedEngine === 'gaussian' && analysisOpts.nbo) ||
        (selectedEngine === 'orca' && (analysisOpts.nbo || (task === 'excited' && analysisOpts.nto))) ||
        (selectedEngine === 'psi4' && (task === 'energy' || task === 'orbitals') && analysisOpts.fukui)
          ? {
              nbo: (selectedEngine === 'gaussian' || selectedEngine === 'orca') && analysisOpts.nbo ? true : undefined,
              nto: selectedEngine === 'orca' && task === 'excited' && analysisOpts.nto ? true : undefined,
              fukui: selectedEngine === 'psi4' && (task === 'energy' || task === 'orbitals') && analysisOpts.fukui ? true : undefined,
            }
          : undefined,
      chain:
        selectedEngine === 'psi4' && (task === 'energy' || task === 'orbitals') && analysisOpts.fukui
          ? 'fukui'
          : undefined,
      oniom:
        oniomEnabled &&
        (selectedEngine === 'gaussian' || selectedEngine === 'orca') &&
        molecule.atoms.some((a) => a.layer === 'H')
          ? {
              high: oniomOpts.high.trim() || 'B3LYP/6-31G(d)',
              medium: selectedEngine === 'gaussian' && oniomOpts.medium.trim() ? oniomOpts.medium.trim() : undefined,
              low: selectedEngine === 'orca' ? 'XTB' : oniomOpts.low.trim() || 'UFF',
              charges: {
                high: [oniomOpts.highCharge, oniomOpts.highMult],
                low: [oniomOpts.lowCharge, oniomOpts.lowMult],
              },
            }
          : undefined,
      frequencyOptions:
        (task === 'frequencies' || task === 'opt_freq' || task === 'ts') &&
        (selectedEngine === 'gaussian' || selectedEngine === 'orca') &&
        (freqOpts.raman || (selectedEngine === 'gaussian' && freqOpts.vcd))
          ? {
              raman: freqOpts.raman || undefined,
              vcd: selectedEngine === 'gaussian' && freqOpts.vcd ? true : undefined,
            }
          : undefined,
    };
  }, [
    jobName,
    molecule,
    selectedEngine,
    task,
    useCustomInput,
    customInputText,
    psi4Opts,
    quantumOpts,
    ffOption,
    xtbLevel,
    xtbSolvent,
    mopacHam,
    excitedOpts,
    scanOpts,
    selectedAtoms,
    ircOpts,
    mdOpts,
    frozenCoords,
    periodicOpts,
    analysisOpts,
    oniomEnabled,
    oniomOpts,
    freqOpts,
  ]);

  const handleToggleSelectAtom = useCallback((idx: number) => {
    setSelectedAtoms((prev) => (prev.includes(idx) ? prev.filter((i) => i !== idx) : [...prev.slice(-3), idx]));
  }, []);

  const handleBuildFromSmiles = (e: React.FormEvent) => {
    e.preventDefault();
    const smiles = smilesInput.trim();
    if (smiles) requestSmilesBuild(smiles);
  };

  /** Builds from SMILES, asking about hydrogens first unless the user chose a default. */
  const requestSmilesBuild = (smiles: string, title?: string) => {
    if (settings.smilesHydrogens === 'ask') {
      prefetchRDKit();
      setHydrogenPrompt({ smiles, title, remember: false });
      return;
    }
    void buildFromSmiles(smiles, settings.smilesHydrogens === 'add', title);
  };

  const answerHydrogenPrompt = (addH: boolean) => {
    const prompt = hydrogenPrompt;
    if (!prompt) return;
    setHydrogenPrompt(null);
    if (prompt.remember) handleChangeSettings({ ...settings, smilesHydrogens: addH ? 'add' : 'none' });
    void buildFromSmiles(prompt.smiles, addH, prompt.title);
  };

  const buildFromSmiles = async (smiles: string, addHydrogens: boolean, title?: string) => {
    setSmilesLoading(true);
    setErrorMsg(null);
    try {
      const { molecule: built, svg } = await smilesTo3DMolecule(smiles, title, { addHydrogens });
      updateMolecule(centerMolecule(built));
      setSvg2D(svg);
      setSelectedAtoms([]);
      setResetSignal((n) => n + 1);
      setRightTab('setup');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid SMILES');
    } finally {
      setSmilesLoading(false);
    }
  };

  const handleAddHydrogens = () => {
    if (displayedMolecule.atoms.length === 0) return;
    if (rightTab === 'results') setRightTab('setup');
    updateMolecule(addHydrogens(displayedMolecule));
  };

  const handleQuickCleanup = async () => {
    if (displayedMolecule.atoms.length === 0 || cleaningUp) return;
    if (rightTab === 'results') setRightTab('setup');
    const targetMol = displayedMolecule;
    setCleaningUp(true);
    try {
      const { molecule: relaxed } = await relax3DForceFieldAsync(targetMol, 250);
      updateMolecule(centerMolecule(relaxed));
      setResetSignal((n) => n + 1);
    } finally {
      setCleaningUp(false);
    }
  };

  const handleRemoveHydrogens = () => {
    if (displayedMolecule.atoms.length === 0) return;
    if (rightTab === 'results') setRightTab('setup');
    updateMolecule(removeHydrogens(displayedMolecule));
    setSelectedAtoms([]);
  };

  const handleGenerateBonds = () => {
    if (displayedMolecule.atoms.length === 0) return;
    if (rightTab === 'results') setRightTab('setup');
    updateMolecule(regenerateBonds(displayedMolecule));
  };

  const doClearStructure = () => {
    if (rightTab === 'results') setRightTab('setup');
    updateMolecule(EMPTY_MOLECULE);
    setSelectedAtoms([]);
    setSvg2D(undefined);
  };

  const handleNewStructure = () => {
    if (molecule.atoms.length > 0 && !(rightTab === 'results' && activeJob !== null)) {
      setConfirmDialog({
        title: 'Clear structure?',
        message: `Remove all ${molecule.atoms.length} atoms from the workspace? (You can still Undo.)`,
        confirmLabel: 'Clear',
        danger: true,
        onConfirm: () => {
          setConfirmDialog(null);
          doClearStructure();
        },
      });
      return;
    }
    doClearStructure();
  };

  const handleInsertFragment = (frag: Fragment) => {
    const fragMol = fragmentToMolecule(frag);
    if (rightTab === 'results') setRightTab('setup');
    if (molecule.atoms.length === 0) {
      updateMolecule(centerMolecule(fragMol));
    } else {
      // Append fragment offset +4 Å in x past current rightmost atom (preserving existing bonds)
      const maxX = Math.max(...molecule.atoms.map((a) => a.x));
      const minFragX = Math.min(...fragMol.atoms.map((a) => a.x));
      const shiftX = maxX - minFragX + 4.0;
      const baseIdx = molecule.atoms.length;
      const existingBonds = resolveBonds(molecule);
      const addedAtoms = fragMol.atoms.map((a) => ({ ...a, x: a.x + shiftX }));
      const addedBonds = (fragMol.bonds ?? []).map((b) => ({
        ...b,
        a: b.a + baseIdx,
        b: b.b + baseIdx,
      }));
      updateMolecule({
        ...molecule,
        atoms: [...molecule.atoms, ...addedAtoms],
        bonds: [...existingBonds, ...addedBonds],
        charge: molecule.charge + fragMol.charge,
      });
    }
    setSelectedAtoms([]);
    setResetSignal((n) => n + 1);
  };

  /** Loads a structure from pasted or typed text (XYZ, MOL, PDB, CIF, SMILES or InChI). */
  const importStructureText = async (text: string) => {
    const kind = sniffStructureText(text);
    setErrorMsg(null);
    try {
      if (kind === 'mol' || kind === 'xyz' || kind === 'pdb' || kind === 'cif') {
        const mol =
          kind === 'mol'
            ? parseMolBlock(text)
            : kind === 'pdb'
              ? parsePdb(text)
              : kind === 'cif'
                ? parseCif(text)
                : parseXyz(text);
        if (mol.atoms.length === 0) throw new Error('No atoms found in the pasted text.');
        if (rightTab === 'results') setRightTab('setup');
        updateMolecule(mol);
        setSelectedAtoms([]);
        setResetSignal((n) => n + 1);
      } else if (kind === 'inchi') {
        const hit = await pubchemToSmiles('inchi', text);
        requestSmilesBuild(hit.smiles, hit.title);
      } else if (kind === 'smiles') {
        requestSmilesBuild(text.trim());
      } else {
        throw new Error('Clipboard does not contain XYZ, MOL, PDB, CIF, SMILES or InChI.');
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not read the pasted structure.');
    }
  };

  const pasteFromClipboard = async () => {
    try {
      await importStructureText(await navigator.clipboard.readText());
    } catch {
      setErrorMsg('Clipboard access was blocked. Use ⌘V instead.');
    }
  };

  /** Copies text produced asynchronously; ClipboardItem keeps the user gesture alive in Safari. */
  const copyText = (produce: () => Promise<string> | string) => {
    const pending = Promise.resolve().then(produce);
    const fail = () => setErrorMsg('Could not copy to the clipboard.');
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      const blob = pending.then((t) => new Blob([t], { type: 'text/plain' }));
      navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).catch(fail);
    } else {
      pending.then((t) => navigator.clipboard.writeText(t)).catch(fail);
    }
  };

  const submitLookup = async () => {
    const p = lookupPrompt;
    if (!p || !p.value.trim()) return;
    if (p.kind === 'smiles') {
      setLookupPrompt(null);
      requestSmilesBuild(p.value.trim());
      return;
    }
    setLookupPrompt({ ...p, busy: true, error: undefined });
    try {
      const hit = await pubchemToSmiles(p.kind, p.value);
      setLookupPrompt(null);
      requestSmilesBuild(hit.smiles, hit.title);
    } catch (err: unknown) {
      setLookupPrompt((cur) =>
        cur ? { ...cur, busy: false, error: err instanceof Error ? err.message : 'Lookup failed.' } : cur,
      );
    }
  };

  // ⌘C / ⌘V outside text fields copy the structure as XYZ / import a pasted structure
  const onPasteText = useStableCallback(importStructureText);
  const copyRef = useRef<() => string | null>(() => null);
  copyRef.current = () => (displayedMolecule.atoms.length > 0 ? toXyz(displayedMolecule) : null);
  useEffect(() => {
    const isEditable = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      return Boolean(el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)));
    };
    const onCopy = (e: ClipboardEvent) => {
      if (isEditable(e.target) || !window.getSelection()?.isCollapsed) return;
      const xyz = copyRef.current();
      if (!xyz || !e.clipboardData) return;
      e.clipboardData.setData('text/plain', xyz);
      e.preventDefault();
    };
    const onPaste = (e: ClipboardEvent) => {
      if (isEditable(e.target)) return;
      const text = e.clipboardData?.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      void onPasteText(text);
    };
    document.addEventListener('copy', onCopy);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('paste', onPaste);
    };
  }, [onPasteText]);

  // SMILES / InChIKey of the shown structure, computed when a menu or dialog needs them
  const [molIds, setMolIds] = useState<
    | { for: Molecule; smiles?: string; inchi?: string; inchikey?: string; descriptors?: Record<string, number>; error?: string }
    | null
  >(null);
  const needIds = openMenu === 'lookup' || infoOpen;
  useEffect(() => {
    if (!needIds || displayedMolecule.atoms.length === 0 || molIds?.for === displayedMolecule) return;
    let cancelled = false;
    getMoleculeIdentifiers(displayedMolecule)
      .then((ids) => !cancelled && setMolIds({ for: displayedMolecule, ...ids }))
      .catch((err: unknown) => {
        if (!cancelled) {
          setMolIds({ for: displayedMolecule, error: err instanceof Error ? err.message : 'RDKit failed' });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [needIds, displayedMolecule, molIds]);
  const idsReady = molIds?.for === displayedMolecule ? molIds : null;

  const loadStructureFile = async (file: File) => {
    const text = await file.text();
    const lower = file.name.toLowerCase();
    try {
      const mol =
        lower.endsWith('.mol') || lower.endsWith('.sdf')
          ? parseMolBlock(text)
          : lower.endsWith('.pdb')
            ? parsePdb(text)
            : lower.endsWith('.cif')
              ? parseCif(text)
              : lower === 'poscar' || lower === 'contcar' || lower.endsWith('.vasp') || lower.endsWith('.poscar')
                ? parsePoscar(text)
                : parseXyz(text);
      if (rightTab === 'results') setRightTab('setup');
      updateMolecule(mol);
      setSelectedAtoms([]);
      setResetSignal((n) => n + 1);
      setErrorMsg(null);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import structure');
    }
  };

  const handleImportStructure = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    await loadStructureFile(file);
    e.target.value = '';
  };

  const handleImportArchiveFile = useStableCallback(async (file: File) => {
    try {
      const job = await importJobArchive(file);
      jobStore.replaceNativeJob(job);
      setActiveJobId(job.id);
      setLeftTab('jobs');
      setRightTab('results');
      setImportOutOpen(false);
      setResetSignal((n) => n + 1);
      setErrorMsg(null);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to import job archive');
    }
  });

  const handleExportJob = useStableCallback(async (job: JobRecord) => {
    try {
      const safeName = (job.name || job.id).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || job.id;
      let blob: Blob;
      if (job.runtime === 'browser-wasm') {
        blob = await createZipBlob([
          { name: 'job.json', data: JSON.stringify(job, null, 2) },
          { name: 'input.xyz', data: toXyz(job.inputMolecule) },
        ]);
      } else {
        blob = await exportJobArchive(job.id);
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${safeName}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to export job archive');
    }
  });

  const handleDropFile = useStableCallback(async (file: File) => {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      await handleImportArchiveFile(file);
      return;
    }
    if (lower.endsWith('.out') || lower.endsWith('.log')) {
      const text = await file.text();
      const guessed = guessEngineFromOutput(text);
      try {
        const job = await importRawOutput(guessed, file.name, text);
        jobStore.replaceNativeJob(job);
        setActiveJobId(job.id);
        setLeftTab('jobs');
        setRightTab('results');
        setResetSignal((n) => n + 1);
        setErrorMsg(null);
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : 'Failed to parse dropped output file');
      }
      return;
    }
    await loadStructureFile(file);
  });

  const handleImportOutputFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    try {
      const job = await importRawOutput(importOutEngine, file.name, text);
      jobStore.replaceNativeJob(job);
      setActiveJobId(job.id);
      setLeftTab('jobs');
      setRightTab('results');
      setImportOutOpen(false);
      setResetSignal((n) => n + 1);
      setErrorMsg(null);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to parse output file');
    }
    e.target.value = '';
  };

  const handleExport = (format: 'xyz' | 'mol' | 'pdb' | 'cif' | 'png') => {
    if (format === 'png') {
      const dataUrl = capturePngRef.current?.();
      if (!dataUrl) return;
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = `${(displayedMolecule.title || 'structure').replace(/[^a-z0-9_-]+/gi, '_')}.png`;
      a.click();
      return;
    }
    const content =
      format === 'xyz'
        ? toXyz(displayedMolecule)
        : format === 'mol'
          ? toMolBlock(displayedMolecule)
          : format === 'pdb'
            ? toPdb(displayedMolecule)
            : toCif(displayedMolecule);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(displayedMolecule.title || 'structure').replace(/[^a-z0-9_-]+/gi, '_')}.${format}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleOpenPreview = async () => {
    setErrorMsg(null);
    if (selectedEngine === 'rdkit-wasm') {
      setCustomInputText(toXyz(molecule));
      setPreviewInputOpen(true);
      return;
    }
    try {
      const preview = await fetchInputPreview(buildJobRequest());
      setCustomInputText(preview);
      setPreviewInputOpen(true);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not preview input');
    }
  };

  const handleSubmitJob = async () => {
    setErrorMsg(null);
    if (molecule.atoms.length === 0) {
      setErrorMsg('Add a molecule first.');
      return;
    }

    if (selectedEngine === 'rdkit-wasm') {
      setSubmitting(true);
      try {
        const now = new Date().toISOString();
        const { results, log } = await relax3DForceFieldAsync(molecule, 250);
        const record: JobRecord = {
          id: `wasm-${Date.now().toString(36)}`,
          name: jobName.trim() || `${computeFormula(molecule.atoms)} (WASM Cleanup)`,
          engine: 'rdkit-wasm',
          runtime: 'browser-wasm',
          task,
          status: 'completed',
          createdAt: now,
          startedAt: now,
          finishedAt: new Date().toISOString(),
          inputMolecule: molecule,
          inputText: toXyz(molecule),
          outputLog: log,
          results,
          configSummary: `In-Browser WASM · ${task}`,
        };
        jobStore.addBrowserJob(record);
        setActiveJobId(record.id);
        setLeftTab('jobs');
        setRightTab('results');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    try {
      const job = await submitNativeJob(buildJobRequest());
      jobStore.replaceNativeJob(job);
      setActiveJobId(job.id);
      setLeftTab('jobs');
      setRightTab('results');
      setUseCustomInput(false);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Job submission failed');
    } finally {
      setSubmitting(false);
    }
  };

  const performDeleteJob = async (job: JobRecord) => {
    try {
      if (job.runtime === 'browser-wasm') {
        jobStore.removeBrowserJob(job.id);
      } else {
        await deleteNativeJob(job.id);
        hydratedJobIdsRef.current.delete(job.id);
        jobStore.removeNativeJob(job.id);
      }
      if (activeJobId === job.id) {
        setActiveJobId(null);
        setRightTab('setup');
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete job');
    }
  };

  const handleDeleteJob = (job: JobRecord) => {
    setConfirmDialog({
      title: 'Delete job?',
      message: `Permanently delete "${job.name}" and its saved output files?`,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: () => {
        setConfirmDialog(null);
        void performDeleteJob(job);
      },
    });
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      await cancelNativeJob(jobId);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to cancel job');
    }
  };

  const handleResubmitJob = async (jobId: string) => {
    setErrorMsg(null);
    try {
      const newJob = await resubmitNativeJob(jobId);
      jobStore.replaceNativeJob(newJob);
      setActiveJobId(newJob.id);
      setLeftTab('jobs');
      setRightTab('results');
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to resubmit job');
    }
  };

  const handleUpdateJobMeta = async (jobId: string, patch: { name?: string; notes?: string; folder?: string }) => {
    const job = jobStore.getJobById(jobId);
    if (!job) return;
    try {
      if (job.runtime === 'browser-wasm') {
        jobStore.updateBrowserJobMeta(jobId, patch);
      } else {
        const updated = await updateNativeJobMeta(jobId, patch);
        jobStore.updateNativeJobFields(jobId, {
          name: updated.name,
          notes: updated.notes,
          folder: updated.folder,
        });
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to update job');
    }
  };

  const stableSelectJob = useCallback((id: string) => {
    setActiveJobId(id);
    setSelectedAtoms([]);
    setRightTab('results');
    setResetSignal((n) => n + 1);
  }, []);
  const stableDeleteJob = useStableCallback(handleDeleteJob);
  const stableOpenCompare = useCallback(() => setCompareOpen(true), []);
  const stableOpenImportOutput = useCallback(() => setImportOutOpen(true), []);

  const handleSaveNotes = (jobId: string, notes: string) => handleUpdateJobMeta(jobId, { notes });

  const loadCachedCube = async (jobId: string, filename: string): Promise<VolumetricCube> => {
    const key = `${jobId}/${filename}`;
    let cube = parsedCubeCache.get(key);
    if (cube) {
      parsedCubeCache.delete(key);
    } else {
      const { url, headers } = cubeFileRequest(jobId, filename);
      cube = await loadCubeOffThread(url, headers);
    }
    parsedCubeCache.set(key, cube);
    while (parsedCubeCache.size > 4) parsedCubeCache.delete(parsedCubeCache.keys().next().value as string);
    return cube;
  };

  const handleLoadCube = async (cubeMeta: CubeMetadata | null) => {
    setEspCube(null);
    if (!cubeMeta || !activeJob) {
      setActiveCube(null);
      setActiveCubeFilename(null);
      return;
    }
    setLoadingCube(true);
    try {
      let cube: VolumetricCube;
      if (cubeMeta.inline) {
        const inlineKey = `${activeJob.id}::${cubeMeta.filename}`;
        const cached = inlineCubeStore.get(inlineKey);
        if (cached) {
          cube = cached;
        } else {
          let entry = inlineHuckelStore.get(activeJob.id);
          if (!entry) {
            const mol = activeJob.results?.finalMolecule ?? activeJob.inputMolecule;
            entry = { result: runExtendedHuckel(mol), molecule: mol };
            inlineHuckelStore.set(activeJob.id, entry);
          }
          const isDensity = cubeMeta.filename === 'huckel_density.cube';
          cube = await computeHuckelCubeOffThread(
            entry.result,
            isDensity ? 'density' : 'orbital',
            entry.molecule,
            cubeMeta.orbitalIndex,
            0.25,
          );
          inlineCubeStore.set(inlineKey, cube);
        }
      } else {
        cube = await loadCachedCube(activeJob.id, cubeMeta.filename);
      }
      setActiveCube(cube);
      setActiveCubeFilename(cubeMeta.filename);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load cube file');
    } finally {
      setLoadingCube(false);
    }
  };

  const handleRunHuckel = useStableCallback(async () => {
    if (molecule.atoms.length === 0) return;
    setErrorMsg(null);
    try {
      const huckel = runExtendedHuckel(molecule);
      const id = `huckel-${Date.now().toString(36)}`;
      const now = new Date().toISOString();
      const snapMol: Molecule = {
        ...molecule,
        atoms: molecule.atoms.map((a) => ({ ...a })),
        bonds: molecule.bonds?.map((b) => ({ ...b })),
      };
      inlineHuckelStore.set(id, { result: huckel, molecule: snapMol });

      const homo = huckel.homoIndex;
      const lumo = homo + 1 < huckel.energiesEv.length ? homo + 1 : -1;
      const orbitalEnergiesEv = huckel.energiesEv.map((e, idx) => ({
        index: idx,
        energyEv: e,
        occupancy: huckel.occupancies[idx],
        label: idx === homo ? 'HOMO' : idx === lumo ? 'LUMO' : `MO ${idx + 1}`,
      }));

      // Build inline cube metadata for every MO plus total valence density (frontier first)
      const moCubes: CubeMetadata[] = orbitalEnergiesEv.map((lvl) => {
        const tag =
          lvl.index === homo
            ? 'HOMO'
            : lvl.index === lumo
              ? 'LUMO'
              : lvl.index < homo && homo - lvl.index <= 3
                ? `HOMO-${homo - lvl.index}`
                : lumo >= 0 && lvl.index > lumo && lvl.index - lumo <= 3
                  ? `LUMO+${lvl.index - lumo}`
                  : `MO ${lvl.index + 1}`;
        return {
          name: `mo_${lvl.index + 1}`,
          label: `${tag} (${lvl.energyEv.toFixed(2)} eV)`,
          filename: `huckel_mo_${lvl.index + 1}.cube`,
          inline: true,
          orbitalIndex: lvl.index,
        };
      });
      // Sort frontier orbitals to top of list for quick access, plus total density
      const cubes: CubeMetadata[] = [
        ...(homo >= 0 ? [moCubes[homo]] : []),
        ...(lumo >= 0 ? [moCubes[lumo]] : []),
        ...moCubes.filter((_, i) => i !== homo && i !== lumo),
        {
          name: 'density',
          label: 'Total Valence Density',
          filename: 'huckel_density.cube',
          inline: true,
        },
      ];

      let totalValenceEv = 0;
      for (let i = 0; i < huckel.energiesEv.length; i++) {
        totalValenceEv += huckel.occupancies[i] * huckel.energiesEv[i];
      }
      const energies: Record<string, { value: number; unit: string }> = {
        'Total Valence Energy': { value: totalValenceEv, unit: 'eV' },
      };
      if (homo >= 0 && lumo >= 0) {
        energies['HOMO-LUMO Gap'] = { value: huckel.energiesEv[lumo] - huckel.energiesEv[homo], unit: 'eV' };
      }

      const logLines = [
        `Extended Hückel (Hoffmann STO-3G, in-browser)`,
        `Atoms: ${snapMol.atoms.length}, Basis functions: ${huckel.basis.length}, Valence electrons: ${huckel.nElectrons}`,
        `Charge: ${snapMol.charge}, Multiplicity: ${snapMol.multiplicity}`,
        '',
        'MO   Occ    Energy (eV)   Label',
        ...orbitalEnergiesEv.map(
          (l) =>
            `${String(l.index + 1).padStart(3)}  ${String(l.occupancy).padStart(3)}   ${l.energyEv.toFixed(4).padStart(11)}   ${l.label ?? ''}`,
        ),
      ];

      const record: JobRecord = {
        id,
        name: `${computeFormula(snapMol.atoms)} — Extended Hückel`,
        engine: 'huckel',
        runtime: 'browser-wasm',
        task: 'orbitals',
        status: 'completed',
        createdAt: now,
        startedAt: now,
        finishedAt: now,
        inputMolecule: snapMol,
        inputText: toXyz(snapMol),
        outputLog: logLines.join('\n'),
        configSummary: `Extended Hückel (${huckel.basis.length} AOs) · orbitals`,
        results: {
          normalTermination: true,
          method: 'Extended Hückel',
          basis: 'STO-3G (Hoffmann)',
          energies,
          finalMolecule: snapMol,
          orbitalEnergiesEv,
          homoIndex: homo,
          cubes,
        },
      };

      jobStore.addBrowserJob(record);
      setActiveJobId(record.id);
      setLeftTab('jobs');
      setRightTab('results');

      // Pre-load HOMO isosurface right away
      if (homo >= 0) {
        const homoCube = await computeHuckelCubeOffThread(huckel, 'orbital', snapMol, homo, 0.25);
        const homoFilename = `huckel_mo_${homo + 1}.cube`;
        inlineCubeStore.set(`${id}::${homoFilename}`, homoCube);
        setActiveCube(homoCube);
        setActiveCubeFilename(homoFilename);
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Extended Hückel calculation failed');
    }
  });

  const handleLoadEspMapped = async () => {
    if (!activeJob?.results?.cubes) return;
    if (espCube) {
      setEspCube(null);
      setActiveCube(null);
      setActiveCubeFilename(null);
      return;
    }
    const dtMeta = activeJob.results.cubes.find((c) => c.filename.toLowerCase() === 'dt.cube');
    const espMeta = activeJob.results.cubes.find((c) => c.filename.toLowerCase() === 'esp.cube');
    if (!dtMeta || !espMeta) return;
    setLoadingCube(true);
    try {
      const [dt, esp] = await Promise.all([
        loadCachedCube(activeJob.id, dtMeta.filename),
        loadCachedCube(activeJob.id, espMeta.filename),
      ]);
      setActiveCube(dt);
      setEspCube(esp);
      setActiveCubeFilename(dtMeta.filename);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load ESP-mapped density cubes');
    } finally {
      setLoadingCube(false);
    }
  };

  // Stable callbacks for memoised children
  const onCanvasChangeMolecule = useCallback(
    (next: Molecule) => {
      setRightTab((t) => (t === 'results' ? 'setup' : t));
      updateMolecule(next);
    },
    [updateMolecule],
  );
  const onRegisterCapture = useCallback((fn: () => string | null) => {
    capturePngRef.current = fn;
  }, []);
  /** Restores engine, task, and every option block from a job request or saved template. */
  const applyRequestToForm = useCallback((req: Partial<JobRequest>) => {
    if (req.engine) setSelectedEngine(req.engine);
    if (req.task) setTask(req.task);
    if (req.psi4) setPsi4Opts((o) => ({ ...o, customBasis: '', ...req.psi4 }));
    if (req.quantum) setQuantumOpts((o) => ({ ...o, customBasis: '', ...req.quantum }));
    if (req.forceField?.forceField) setFfOption(req.forceField.forceField as 'MMFF94' | 'UFF' | 'GAFF');
    if (req.xtb) {
      setXtbLevel(req.xtb.gfnLevel);
      setXtbSolvent(req.xtb.solvent ?? 'none');
    }
    if (req.mopac) setMopacHam(req.mopac.hamiltonian);
    if (req.excited) {
      setExcitedOpts({
        nStates: req.excited.nStates,
        tda: Boolean(req.excited.tda),
        triplets: Boolean(req.excited.triplets),
      });
    }
    if (req.scan) {
      setScanOpts({ start: req.scan.start, end: req.scan.end, steps: req.scan.steps, relaxed: req.scan.relaxed });
    }
    if (req.irc) setIrcOpts({ direction: req.irc.direction, maxPoints: req.irc.maxPoints });
    if (req.md) setMdOpts({ ...req.md });
    if (req.periodic) setPeriodicOpts({ kpoints: [...req.periodic.kpoints], ecutwfc: req.periodic.ecutwfc ?? 40 });
    setFrozenCoords(req.frozen ? req.frozen.map((c) => [...c]) : []);
    setFreqOpts({
      raman: Boolean(req.frequencyOptions?.raman),
      vcd: Boolean(req.frequencyOptions?.vcd),
    });
    setAnalysisOpts({
      nbo: Boolean(req.analysis?.nbo),
      nto: Boolean(req.analysis?.nto),
      fukui: Boolean(req.analysis?.fukui || req.chain === 'fukui'),
    });
    if (req.oniom) {
      setOniomEnabled(true);
      setOniomOpts({
        high: req.oniom.high,
        medium: req.oniom.medium ?? '',
        low: req.oniom.low,
        highCharge: req.oniom.charges?.high?.[0] ?? 0,
        highMult: req.oniom.charges?.high?.[1] ?? 1,
        lowCharge: req.oniom.charges?.low?.[0] ?? 0,
        lowMult: req.oniom.charges?.low?.[1] ?? 1,
      });
    } else {
      setOniomEnabled(false);
    }
    setUseCustomInput(false);
  }, []);

  const applyTemplate = useStableCallback((tpl: CalcTemplate) => {
    setSelectedTemplateId(tpl.id);
    applyRequestToForm(tpl.request);
    setRightTab('setup');
  });

  const handleSaveTemplate = useStableCallback(() => {
    const trimmed = templateNameDraft.trim();
    if (!trimmed) return;
    const created = createTemplateFromRequest(trimmed, buildJobRequest());
    const next = saveTemplates([...templates, created]);
    setTemplates(next);
    setSelectedTemplateId(created.id);
    setSaveTemplateOpen(false);
    setTemplateNameDraft('');
  });

  /**
   * Starts a new job from the one being viewed: copies its geometry (final, or the trajectory
   * step on screen) and settings into the editable setup. The original job is never modified.
   */
  const newJobFromViewed = useStableCallback(() => {
    if (!activeJob) return;
    const geometry: Molecule = {
      ...displayedMolecule,
      atoms: displayedMolecule.atoms.map((a) => ({ ...a })),
      bonds: displayedMolecule.bonds?.map((b) => ({ ...b })),
    };
    const req = activeJob.request;
    applyRequestToForm({ ...req, engine: activeJob.engine, task: activeJob.task });
    setJobName(`${activeJob.name} (copy)`);
    setActiveMode(null);
    setAnimateMode(false);
    setSelectedAtoms(req?.scan?.atoms ?? []);
    updateMolecule(geometry);
    setRightTab('setup');
    setLeftTab('structure');
  });
  const onSelectMode = useCallback((m: NormalMode | null) => {
    setActiveMode(m);
    setAnimateMode(Boolean(m));
  }, []);
  const onToggleAnimateMode = useCallback(() => setAnimateMode((a) => !a), []);
  const onToggleChargeColors = useCallback(() => setShowChargeColors((c) => !c), []);
  const onToggleDipole = useCallback(() => setShowDipole((d) => !d), []);
  const stableCancelJob = useStableCallback(handleCancelJob);
  const stableSaveNotes = useStableCallback(handleSaveNotes);
  const stableUpdateJobMeta = useStableCallback(handleUpdateJobMeta);
  const stableResubmitJob = useStableCallback(handleResubmitJob);
  const stableLoadCube = useStableCallback(handleLoadCube);
  const stableLoadEspMapped = useStableCallback(handleLoadEspMapped);
  const onChangeEnergyUnit = useStableCallback((unit: EnergyUnit) => {
    handleChangeSettings({ ...settings, energyUnit: unit });
  });
  const onSelectAtomFromResults = useCallback((idx: number) => {
    setSelectedAtoms([idx]);
  }, []);

  const formula = useMemo(() => computeFormula(displayedMolecule.atoms), [displayedMolecule.atoms]);
  const mass = useMemo(() => computeMolecularMass(displayedMolecule.atoms), [displayedMolecule.atoms]);
  const noAtoms = displayedMolecule.atoms.length === 0;
  // While a job's results are shown the viewport is read-only (measuring still works);
  // edits go through "New job from this" so the job itself is never changed.
  const viewingJob = rightTab === 'results' && activeJob !== null;
  const effectiveTool: ViewportTool = viewingJob ? 'select' : tool;
  const cannotEdit = noAtoms || viewingJob;
  const effectiveViewportBg =
    settings.viewportBg === 'auto'
      ? resolveEffectiveTheme(settings.theme) === 'light'
        ? 'soft'
        : 'charcoal'
      : settings.viewportBg;
  const nativeReadyCount = engines.filter((e) => e.runtime === 'native-bridge' && e.available).length;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 2.5 20.2 7.25v9.5L12 21.5 3.8 16.75v-9.5Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinejoin="round"
              />
              <circle cx="12" cy="12" r="2.6" fill="currentColor" />
            </svg>
            <span className="brand-title">BrowserMO</span>
          </div>

          <MenuCloseContext.Provider value={closeMenu}>
          <nav className="menubar" ref={menubarRef} aria-label="Main menu">
            {MENUS.map(({ id, label }) => (
              <div key={id} className="menu">
                <button
                  className={openMenu === id ? 'menubar-btn open' : 'menubar-btn'}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === id}
                  onClick={() => setOpenMenu((m) => (m === id ? null : id))}
                  onPointerEnter={() => setOpenMenu((m) => (m && m !== id ? id : m))}
                >
                  {label}
                </button>
                {/* While Help is open every menu stays mounted (hidden) so its search can read them */}
                {(openMenu === id || openMenu === 'help') && (
                  <div className="menu-pop" role="menu" data-menu={id} hidden={openMenu !== id}>
                    {id === 'file' && (
                      <>
                        <MenuItem disabled={viewingJob} onSelect={handleNewStructure}>
                          New
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuItem shortcut="⌘O" onSelect={() => structureFileInputRef.current?.click()}>
                          Open structure…
                        </MenuItem>
                        <MenuItem onSelect={() => setImportOutOpen(true)}>Import output file…</MenuItem>
                        <MenuSub label="Export" disabled={noAtoms}>
                          <MenuItem onSelect={() => handleExport('xyz')}>XYZ</MenuItem>
                          <MenuItem onSelect={() => handleExport('mol')}>MOL</MenuItem>
                          <MenuItem onSelect={() => handleExport('pdb')}>PDB</MenuItem>
                          <MenuItem onSelect={() => handleExport('cif')}>CIF</MenuItem>
                          <MenuItem onSelect={() => handleExport('png')}>PNG image</MenuItem>
                        </MenuSub>
                        <div className="menu-sep" />
                        <MenuItem onSelect={() => setSettingsModalTab('appearance')}>Settings…</MenuItem>
                      </>
                    )}
                    {id === 'edit' && (
                      <>
                        <MenuItem disabled={undoStack.length === 0} shortcut="⌘Z" onSelect={handleUndo}>
                          Undo
                        </MenuItem>
                        <MenuItem disabled={redoStack.length === 0} shortcut="⇧⌘Z" onSelect={handleRedo}>
                          Redo
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuItem disabled={noAtoms} shortcut="⌘C" onSelect={() => copyText(() => toXyz(displayedMolecule))}>
                          Copy as XYZ
                        </MenuItem>
                        <MenuItem
                          disabled={noAtoms}
                          onSelect={() =>
                            copyText(async () => {
                              const ids = await getMoleculeIdentifiers(displayedMolecule);
                              if (!ids.smiles) throw new Error('no SMILES');
                              return ids.smiles;
                            })
                          }
                        >
                          Copy as SMILES
                        </MenuItem>
                        <MenuItem shortcut="⌘V" onSelect={() => void pasteFromClipboard()}>
                          Import from clipboard
                        </MenuItem>
                        {viewingJob && (
                          <>
                            <div className="menu-sep" />
                            <MenuItem onSelect={newJobFromViewed}>New job from this</MenuItem>
                          </>
                        )}
                        <div className="menu-sep" />
                        <MenuItem disabled={cannotEdit} onSelect={handleNewStructure}>
                          Clear structure
                        </MenuItem>
                      </>
                    )}
                    {id === 'view' && (
                      <>
                        {(['ball-stick', 'stick', 'spacefill'] as DisplayStyle[]).map((st) => (
                          <MenuItem key={st} checked={displayStyle === st} onSelect={() => setDisplayStyle(st)}>
                            {st === 'ball-stick' ? 'Ball & Stick' : st === 'stick' ? 'Stick' : 'Spacefill'}
                          </MenuItem>
                        ))}
                        <div className="menu-sep" />
                        <MenuItem
                          disabled={!activeJob?.results?.dipoleDebye}
                          checked={showDipole && Boolean(activeJob?.results?.dipoleDebye)}
                          onSelect={() => setShowDipole((d) => !d)}
                        >
                          Dipole vector
                        </MenuItem>
                        <MenuItem
                          disabled={!displayedMolecule.atoms.some((a) => a.layer !== undefined)}
                          checked={showLayers}
                          onSelect={() => setShowLayers((v) => !v)}
                        >
                          Show ONIOM layers
                        </MenuItem>
                        <MenuItem onSelect={() => setResetSignal((n) => n + 1)}>Recenter view</MenuItem>
                        {displayedMolecule.lattice && (
                          <MenuSub label="Show neighbour cells">
                            {([1, 2, 3] as const).map((n) => (
                              <MenuItem key={n} checked={neighborCells === n} onSelect={() => setNeighborCells(n)}>
                                {n}×{n}×{n}
                              </MenuItem>
                            ))}
                          </MenuSub>
                        )}
                        <MenuItem onSelect={resetPaneSizes}>Reset panel sizes</MenuItem>
                      </>
                    )}
                    {id === 'build' && (
                      <>
                        <MenuItem disabled={viewingJob} checked={effectiveTool === 'draw'} shortcut="B" onSelect={() => setTool('draw')}>
                          Draw
                        </MenuItem>
                        <MenuItem checked={effectiveTool === 'select'} shortcut="V" onSelect={() => setTool('select')}>
                          Measure
                        </MenuItem>
                        <MenuItem disabled={viewingJob} checked={effectiveTool === 'erase'} shortcut="E" onSelect={() => setTool('erase')}>
                          Erase
                        </MenuItem>
                        <div className="menu-sep" />
                        {['C', 'O', 'N', 'H'].map((el) => (
                          <MenuItem
                            key={el}
                            disabled={viewingJob}
                            checked={!viewingJob && tool === 'draw' && activeElement === el}
                            onSelect={() => {
                              setActiveElement(el);
                              setTool('draw');
                            }}
                          >
                            {el}
                          </MenuItem>
                        ))}
                        <MenuSub label="Other element" disabled={viewingJob}>
                          {COMMON_BUILD_ELEMENTS.filter((el) => !['C', 'O', 'N', 'H'].includes(el)).map((el) => (
                            <MenuItem
                              key={el}
                              checked={tool === 'draw' && activeElement === el}
                              onSelect={() => {
                                setActiveElement(el);
                                setTool('draw');
                              }}
                            >
                              {el}
                            </MenuItem>
                          ))}
                        </MenuSub>
                        <MenuSub label="Bond order" disabled={viewingJob}>
                          {([1, 2, 3] as const).map((ord) => (
                            <MenuItem
                              key={ord}
                              checked={activeBondOrder === ord}
                              onSelect={() => {
                                setActiveBondOrder(ord);
                                setTool('draw');
                              }}
                            >
                              {ord === 1 ? 'Single' : ord === 2 ? 'Double' : 'Triple'}
                            </MenuItem>
                          ))}
                        </MenuSub>
                        <div className="menu-sep" />
                        <MenuItem disabled={cannotEdit} onSelect={() => setZmatOpen(true)}>
                          Edit Z-matrix…
                        </MenuItem>
                        <MenuItem disabled={cannotEdit} onSelect={() => setUnitCellOpen(true)}>
                          Unit cell…
                        </MenuItem>
                        <MenuSub label="Layers (ONIOM)" disabled={cannotEdit || noAtoms}>
                          {(['H', 'M', 'L'] as const).map((layer) => (
                            <MenuItem
                              key={layer}
                              disabled={selectedAtoms.length === 0}
                              onSelect={() => {
                                const sel = new Set(selectedAtoms);
                                updateMolecule({
                                  ...molecule,
                                  atoms: molecule.atoms.map((a, i) => (sel.has(i) ? { ...a, layer } : a)),
                                });
                                setShowLayers(true);
                              }}
                            >
                              Set selected to {layer === 'H' ? 'High (QM)' : layer === 'M' ? 'Medium' : 'Low (MM)'}
                            </MenuItem>
                          ))}
                          <MenuItem
                            disabled={selectedAtoms.length === 0}
                            onSelect={() => {
                              const sel = new Set(selectedAtoms);
                              updateMolecule({
                                ...molecule,
                                atoms: molecule.atoms.map((a, i) => {
                                  if (!sel.has(i)) return a;
                                  const { layer: _l, ...rest } = a;
                                  return rest;
                                }),
                              });
                            }}
                          >
                            Clear layer on selected
                          </MenuItem>
                          <div className="menu-sep" />
                          {(['H', 'M', 'L'] as const).map((layer) => (
                            <MenuItem
                              key={`sel-${layer}`}
                              onSelect={() => {
                                const hits = molecule.atoms
                                  .map((a, i) => (a.layer === layer ? i : -1))
                                  .filter((i) => i >= 0);
                                setSelectedAtoms(hits);
                              }}
                            >
                              Select {layer === 'H' ? 'High' : layer === 'M' ? 'Medium' : 'Low'} layer
                            </MenuItem>
                          ))}
                        </MenuSub>
                        <div className="menu-sep" />
                        <MenuSub label="Fragments">
                          {FRAGMENT_CATEGORIES.map((cat) => (
                            <MenuSub key={cat} label={cat}>
                              {FRAGMENT_LIBRARY.filter((f) => f.category === cat).map((f) => (
                                <MenuItem key={f.name} onSelect={() => handleInsertFragment(f)}>
                                  {f.name}
                                </MenuItem>
                              ))}
                            </MenuSub>
                          ))}
                        </MenuSub>
                        <MenuSub label="Template">
                          {TEMPLATES.map((t) => (
                            <MenuItem key={t.name} onSelect={() => requestSmilesBuild(t.smiles, t.name)}>
                              {t.name}
                            </MenuItem>
                          ))}
                        </MenuSub>
                        <MenuItem onSelect={() => setSketcherOpen(true)}>2D sketch…</MenuItem>
                        <MenuItem onSelect={openCoordinatesEditor}>Edit coordinates…</MenuItem>
                      </>
                    )}
                    {id === 'cleanup' && (
                      <>
                        <MenuItem disabled={cannotEdit} onSelect={handleGenerateBonds}>
                          Generate bonds
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuItem disabled={cannotEdit} onSelect={handleAddHydrogens}>
                          Add hydrogens
                        </MenuItem>
                        <MenuItem disabled={cannotEdit} onSelect={handleRemoveHydrogens}>
                          Remove hydrogens
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuItem disabled={cannotEdit} onSelect={handleQuickCleanup}>
                          Clean up geometry
                        </MenuItem>
                        <MenuItem disabled={cannotEdit || noAtoms} onSelect={() => setSymOpen(true)}>
                          Symmetrize…
                        </MenuItem>
                      </>
                    )}
                    {id === 'calculate' && (
                      <>
                        {(currentEngineInfo?.supportedTasks ?? []).map((t) => (
                          <MenuItem
                            key={t}
                            checked={task === t}
                            onSelect={() => {
                              setTask(t);
                              setRightTab('setup');
                            }}
                          >
                            {TASK_LABELS[t]}
                          </MenuItem>
                        ))}
                        <div className="menu-sep" />
                        <MenuSub label="Templates">
                          {templates.map((tpl) => (
                            <MenuItem key={tpl.id} onSelect={() => applyTemplate(tpl)}>
                              {tpl.name}
                            </MenuItem>
                          ))}
                          <div className="menu-sep" />
                          <MenuItem onSelect={() => setManageTemplatesOpen(true)}>Manage templates…</MenuItem>
                        </MenuSub>
                        <div className="menu-sep" />
                        <MenuItem disabled={noAtoms} onSelect={() => void handleRunHuckel()}>
                          Hückel orbitals (in browser)
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuItem onSelect={() => setRightTab('setup')}>Job setup…</MenuItem>
                        <MenuItem disabled={noAtoms || viewingJob} onSelect={() => void handleSubmitJob()}>
                          Run job
                        </MenuItem>
                      </>
                    )}
                    {id === 'lookup' && (
                      <>
                        <MenuItem disabled={noAtoms} onSelect={() => setInfoOpen(true)}>
                          Molecule info…
                        </MenuItem>
                        <div className="menu-sep" />
                        <MenuSub label="Import by">
                          {(Object.keys(LOOKUP_LABELS) as LookupKind[]).map((k) => (
                            <MenuItem
                              key={k}
                              onSelect={() => {
                                if (k === 'smiles') prefetchRDKit();
                                setLookupPrompt({ kind: k, value: '', busy: false });
                              }}
                            >
                              {LOOKUP_LABELS[k]}…
                            </MenuItem>
                          ))}
                        </MenuSub>
                        <MenuSub label="Search databases" disabled={noAtoms}>
                          {DATABASES.map((db) => {
                            const url = databaseUrl(db.id, {
                              smiles: idsReady?.smiles,
                              inchikey: idsReady?.inchikey,
                              formula,
                            });
                            return (
                              <MenuItem
                                key={db.id}
                                disabled={!url}
                                onSelect={() => url && window.open(url, '_blank', 'noopener')}
                              >
                                {db.label}
                              </MenuItem>
                            );
                          })}
                        </MenuSub>
                      </>
                    )}
                    {id === 'help' && (
                      <>
                        <HelpSearch
                          menubarRef={menubarRef}
                          menuLabels={MENU_LABELS}
                          onRevealMenu={revealMenu}
                          onOpenSetting={openSettingFromSearch}
                        />
                        <div className="menu-sep" />
                        <MenuItem onSelect={() => setShortcutsOpen(true)}>Keyboard & trackpad…</MenuItem>
                        <MenuItem onSelect={() => setSettingsModalTab('engines')}>Engines & installation…</MenuItem>
                      </>
                    )}
                  </div>
                )}
              </div>
            ))}
            <input
              ref={structureFileInputRef}
              type="file"
              accept=".xyz,.mol,.sdf,.pdb,.cif"
              hidden
              onChange={handleImportStructure}
            />
          </nav>
          </MenuCloseContext.Provider>
        </div>

        <div className="topbar-controls">
          {displayedMolecule.atoms.length > 0 && (
            <span className="brand-meta">
              {`${formula} · ${displayedMolecule.atoms.length} atoms · ${mass.toFixed(2)} g/mol`}
            </span>
          )}
          <button
            className="btn btn-server btn-sm"
            onClick={() => (bridgeOnline ? setSettingsModalTab('engines') : setEngineSetupOpen(true))}
          >
            <span className={`dot ${bridgeOnline ? 'dot-on' : 'dot-off'}`} />
            {bridgeOnline ? `${nativeReadyCount} engines` : 'Offline'}
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => setSettingsModalTab('appearance')}>
            Settings
          </button>
        </div>
      </header>

      {bridgeDisconnected && (
        <div className="global-warning">
          <span>Bridge disconnected, reconnecting…</span>
          <button onClick={() => void refreshBridge(false)}>Retry now</button>
        </div>
      )}

      {errorMsg && (
        <div className="global-error">
          <span>{errorMsg}</span>
          <button onClick={() => setErrorMsg(null)}>Dismiss</button>
        </div>
      )}

      {/* Workspace */}
      <main
        className="workspace"
        ref={workspaceRef}
        style={{ '--left-w': `${paneSizes.left}px`, '--right-w': `${paneSizes.right}px` } as React.CSSProperties}
      >
        {/* LEFT PANE: Structure & Jobs */}
        <aside className="pane pane-left">
          <div className="pane-tabs">
            <button
              className={leftTab === 'structure' ? 'pane-tab active' : 'pane-tab'}
              onClick={() => setLeftTab('structure')}
            >
              Structure
            </button>
            <button
              className={leftTab === 'jobs' ? 'pane-tab active' : 'pane-tab'}
              onClick={() => setLeftTab('jobs')}
            >
              Jobs ({jobCount})
            </button>
          </div>

          {leftTab === 'structure' ? (
            <div className="pane-scroll">
              <div className="panel-box">
                <div className="section-label">SMILES</div>
                <form className="row-gap" onSubmit={handleBuildFromSmiles}>
                  <input
                    className="input-xs"
                    value={smilesInput}
                    onChange={(e) => setSmilesInput(e.target.value)}
                    onFocus={prefetchRDKit}
                    placeholder="e.g. O, CCO, c1ccccc1"
                  />
                  <button className="btn btn-primary btn-xs" type="submit" disabled={smilesLoading}>
                    {smilesLoading ? '…' : 'Build'}
                  </button>
                </form>
                {molecule.atoms.length > 0 && !svg2D && (
                  <button
                    className="btn-link mt-xs"
                    type="button"
                    onClick={async () => {
                      const info = await get2DSvgAndDescriptors(molecule);
                      setSvg2D(info.svg);
                    }}
                  >
                    Show 2D depiction
                  </button>
                )}
                {svg2D && <div className="svg2d-box" dangerouslySetInnerHTML={{ __html: svg2D }} />}
              </div>

              <div className="panel-box">
                <div className="section-label">Molecule</div>
                <label className="field mb-xs">
                  <span>Title</span>
                  <input
                    className="input-xs"
                    value={molecule.title}
                    onChange={(e) => setMoleculeMeta((m) => ({ ...m, title: e.target.value }))}
                  />
                </label>
                <div className="grid-2">
                  <label className="field">
                    <span>Charge</span>
                    <input
                      className="input-xs"
                      type="number"
                      value={molecule.charge}
                      onChange={(e) => setMoleculeMeta((m) => ({ ...m, charge: Number(e.target.value) || 0 }))}
                    />
                  </label>
                  <label className="field">
                    <span>Multiplicity</span>
                    <input
                      className="input-xs"
                      type="number"
                      min={1}
                      max={9}
                      value={molecule.multiplicity}
                      onChange={(e) =>
                        setMoleculeMeta((m) => ({ ...m, multiplicity: Math.max(1, Number(e.target.value) || 1) }))
                      }
                    />
                  </label>
                </div>
                {!spinCheck.ok && (
                  <div className="warning-banner mt-xs">
                    <div>{spinCheck.message}</div>
                    <label className="checkbox-inline mt-xs">
                      <input
                        type="checkbox"
                        checked={overrideSpinCheck}
                        onChange={(e) => setOverrideSpinCheck(e.target.checked)}
                      />
                      Allow running anyway
                    </label>
                  </div>
                )}
                {pointGroupInfo && (
                  <div className="muted-note mt-xs">
                    Point group: <strong>{pointGroupInfo.pointGroup}</strong>
                  </div>
                )}
                {displayedMolecule.atoms.some((a) => a.layer !== undefined) && (() => {
                  let h = 0, m = 0, l = 0;
                  for (const a of displayedMolecule.atoms) {
                    if (a.layer === 'H') h++;
                    else if (a.layer === 'M') m++;
                    else l++;
                  }
                  return (
                    <div className="row-between muted-note mt-xs">
                      <span>
                        Layers: <strong>H={h}</strong> · M={m} · L={l}
                      </span>
                      <button className="btn-link" type="button" onClick={() => setShowLayers((v) => !v)}>
                        {showLayers ? 'Hide' : 'Show'}
                      </button>
                    </div>
                  );
                })()}
              </div>

              {!viewingJob && [2, 3, 4].includes(selectedAtoms.length) && (() => {
                const curVal = measureInternal(molecule, selectedAtoms);
                if (curVal === null) return null;
                const meta = scanLabel(selectedAtoms);
                const isDist = selectedAtoms.length === 2;
                const isAngle = selectedAtoms.length === 3;
                const minV = isDist ? 0.5 : isAngle ? 10 : -180;
                const maxV = isDist ? 4.0 : isAngle ? 179 : 180;
                const stepV = isDist ? 0.01 : 0.5;
                const applyVal = (v: number, commit: boolean) => {
                  try {
                    const updated = setInternal(molecule, selectedAtoms, v);
                    setErrorMsg(null);
                    if (commit) updateMolecule(updated);
                    else setMoleculeMeta(() => updated);
                  } catch (err: unknown) {
                    setErrorMsg(err instanceof Error ? err.message : 'Could not adjust coordinate');
                  }
                };
                return (
                  <div className="panel-box">
                    <div className="section-label">Adjust {meta.label}</div>
                    <div className="adjuster-row">
                      <input
                        type="number"
                        className="input-xs"
                        step={stepV}
                        value={Number(curVal.toFixed(isDist ? 4 : 2))}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (Number.isFinite(v)) applyVal(v, true);
                        }}
                      />
                      <span className="muted">{meta.unit}</span>
                    </div>
                    <input
                      type="range"
                      className="mt-xs"
                      style={{ width: '100%' }}
                      min={minV}
                      max={maxV}
                      step={stepV}
                      value={Math.max(minV, Math.min(maxV, curVal))}
                      onPointerDown={() => {
                        adjustBaseMolRef.current = molecule;
                      }}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (Number.isFinite(v)) applyVal(v, false);
                      }}
                      onPointerUp={() => {
                        const base = adjustBaseMolRef.current;
                        adjustBaseMolRef.current = null;
                        if (base && base !== molecule) {
                          setMolHistory((h) => ({
                            past: [...h.past.slice(-34), base],
                            present: h.present,
                            future: [],
                          }));
                        }
                      }}
                    />
                  </div>
                );
              })()}

              <div className="panel-box">
                <div className="row-between mb-xs">
                  <div className="section-label">Atoms</div>
                  {selectedAtoms.length > 0 && !viewingJob && (
                    <button
                      className="btn btn-danger btn-xs"
                      onClick={deleteSelectedAtoms}
                    >
                      Delete ({selectedAtoms.length})
                    </button>
                  )}
                </div>
                {displayedMolecule.atoms.length === 0 ? (
                  <div className="muted-note">None</div>
                ) : (
                  <div className="atom-list">
                    {displayedMolecule.atoms.slice(0, 150).map((a, idx) => (
                      <button
                        key={idx}
                        className={`atom-row ${selectedAtoms.includes(idx) ? 'selected' : ''}`}
                        onClick={() => handleToggleSelectAtom(idx)}
                      >
                        <span className="atom-idx">{idx + 1}</span>
                        <strong>{a.element}</strong>
                        <span className="atom-coords">
                          {a.x.toFixed(3)} {a.y.toFixed(3)} {a.z.toFixed(3)}
                        </span>
                      </button>
                    ))}
                    {displayedMolecule.atoms.length > 150 && (
                      <div className="muted-note" style={{ padding: '4px 6px' }}>
                        150 of {displayedMolecule.atoms.length}.{' '}
                        <button className="btn-link" type="button" onClick={openCoordinatesEditor}>
                          Show all
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <JobListPane
              activeJobId={activeJobId}
              bridgeOnline={bridgeOnline}
              onSelectJob={stableSelectJob}
              onDeleteJob={stableDeleteJob}
              onUpdateJobMeta={stableUpdateJobMeta}
              onOpenCompare={stableOpenCompare}
              onOpenImportOutput={stableOpenImportOutput}
            />
          )}
        </aside>

        {/* CENTER PANE: Drawing Palette + 3D Viewport */}
        <div
          className="pane-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize left panel"
          tabIndex={0}
          title="Drag to resize · double-click to reset"
          onPointerDown={startPaneResize('left')}
          onDoubleClick={() => setPaneSizes((p) => ({ ...p, left: DEFAULT_PANE_SIZES.left }))}
          onKeyDown={onPaneHandleKey('left')}
        />

        <section className="pane pane-center">
          <div className="viewport-body">
            {/* Builder tool strip (replaced by a read-only notice while viewing a job) */}
            {viewingJob ? (
              <div className="draw-strip draw-strip-readonly">
                <button className="strip-btn active" title="Copy this geometry and its settings into a new job" onClick={newJobFromViewed}>
                  New job from this
                </button>
              </div>
            ) : (
            <div className="draw-strip">
              <div className="strip-group">
                <button
                  className={tool === 'draw' ? 'strip-btn active' : 'strip-btn'}
                  title="Draw atoms & bonds (B)"
                  onClick={() => setTool('draw')}
                >
                  Draw
                </button>
                <button
                  className={tool === 'select' ? 'strip-btn active' : 'strip-btn'}
                  title="Select & Measure (V)"
                  onClick={() => setTool('select')}
                >
                  Measure
                </button>
                <button
                  className={tool === 'erase' ? 'strip-btn active' : 'strip-btn'}
                  title="Erase atom (E)"
                  onClick={() => setTool('erase')}
                >
                  Erase
                </button>
              </div>

              <div className="strip-divider" />

              <div className="strip-group">
                <span className="strip-label">Bond</span>
                <div className="bond-row">
                  {([1, 2, 3] as const).map((ord) => (
                    <button
                      key={ord}
                      className={activeBondOrder === ord ? 'mini-btn active' : 'mini-btn'}
                      onClick={() => {
                        setActiveBondOrder(ord);
                        setTool('draw');
                      }}
                    >
                      {ord === 1 ? '—' : ord === 2 ? '=' : '≡'}
                    </button>
                  ))}
                </div>
              </div>

              <div className="strip-divider" />

              <div className="strip-group">
                <span className="strip-label">Element</span>
                <div className="elem-grid">
                  {PALETTE_ELEMENTS.map((el) => (
                    <button
                      key={el}
                      className={activeElement === el && tool === 'draw' ? 'mini-btn active' : 'mini-btn'}
                      onClick={() => {
                        setActiveElement(el);
                        setTool('draw');
                      }}
                    >
                      {el}
                    </button>
                  ))}
                </div>
                <select
                  className="select-mini"
                  value={activeElement}
                  onChange={(e) => {
                    setActiveElement(e.target.value);
                    setTool('draw');
                  }}
                >
                  {COMMON_BUILD_ELEMENTS.map((el) => (
                    <option key={el} value={el}>
                      {el}
                    </option>
                  ))}
                </select>
              </div>

              <div className="strip-divider" />

              <div className="strip-group">
                <button
                  className="strip-btn"
                  title="Add hydrogens"
                  disabled={displayedMolecule.atoms.length === 0}
                  onClick={handleAddHydrogens}
                >
                  Add H
                </button>
                <button
                  className="strip-btn"
                  title="Relax geometry"
                  disabled={displayedMolecule.atoms.length === 0 || cleaningUp}
                  onClick={() => void handleQuickCleanup()}
                >
                  {cleaningUp ? 'Cleaning…' : 'Clean up'}
                </button>
                <button
                  className="strip-btn"
                  title="2D sketcher"
                  onClick={() => setSketcherOpen(true)}
                >
                  2D Draw
                </button>
                <button
                  className="strip-btn danger-text"
                  title="Clear structure"
                  disabled={displayedMolecule.atoms.length === 0}
                  onClick={handleNewStructure}
                >
                  Clear
                </button>
              </div>
            </div>
            )}

            <MoleculeCanvas
              key={settings.qualityPreset === 'low' ? 'no-msaa' : 'msaa'}
              molecule={displayedMolecule}
              onChangeMolecule={onCanvasChangeMolecule}
              style={displayStyle}
              tool={effectiveTool}
              activeElement={activeElement}
              activeBondOrder={activeBondOrder}
              viewportBg={effectiveViewportBg}
              qualityPreset={settings.qualityPreset}
              cubeStride={settings.cubeStride}
              selectedIndices={selectedAtoms}
              onToggleSelect={handleToggleSelectAtom}
              showChargeColors={showChargeColors}
              showAtomLabels={settings.showAtomLabels}
              showLayers={showLayers}
              neighborCells={neighborCells}
              dipoleDebye={activeJob?.results?.dipoleDebye}
              dipoleConvention={settings.dipoleConvention}
              showDipole={showDipole}
              activeMode={activeMode}
              animateMode={animateMode}
              activeCube={activeCube}
              espCube={espCube}
              cubeIsoValue={cubeIsoValue}
              resetSignal={resetSignal}
              onRegisterCapture={onRegisterCapture}
              onDropFile={handleDropFile}
            />
          </div>
        </section>

        {/* RIGHT PANE: Calculation Setup / Results */}
        <div
          className="pane-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize right panel"
          tabIndex={0}
          title="Drag to resize · double-click to reset"
          onPointerDown={startPaneResize('right')}
          onDoubleClick={() => setPaneSizes((p) => ({ ...p, right: DEFAULT_PANE_SIZES.right }))}
          onKeyDown={onPaneHandleKey('right')}
        />

        <aside className="pane pane-right">
          <div className="pane-tabs">
            <button
              className={rightTab === 'setup' ? 'pane-tab active' : 'pane-tab'}
              onClick={() => setRightTab('setup')}
            >
              Setup
            </button>
            <button
              className={rightTab === 'results' ? 'pane-tab active' : 'pane-tab'}
              onClick={() => setRightTab('results')}
              disabled={!activeJob}
            >
              Results
            </button>
          </div>

          {rightTab === 'setup' ? (
            <div className="pane-scroll">
              <div className="form-stack">
                <div className="field">
                  <div className="row-between">
                    <span>Templates</span>
                    <button
                      className="btn-link"
                      type="button"
                      onClick={() => {
                        setTemplateNameDraft('');
                        setSaveTemplateOpen(true);
                      }}
                    >
                      Save as template…
                    </button>
                  </div>
                  <div className="row-gap">
                    <select
                      style={{ flex: 1, minWidth: 0 }}
                      value={selectedTemplateId}
                      onChange={(e) => {
                        const tpl = templates.find((t) => t.id === e.target.value);
                        if (tpl) applyTemplate(tpl);
                      }}
                    >
                      <option value="">Apply a template…</option>
                      {templates.map((tpl) => (
                        <option key={tpl.id} value={tpl.id}>
                          {tpl.name}
                          {tpl.builtIn ? ' (built-in)' : ''}
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn btn-ghost btn-sm"
                      type="button"
                      title="Manage templates"
                      onClick={() => setManageTemplatesOpen(true)}
                    >
                      Manage
                    </button>
                  </div>
                </div>

                <label className="field">
                  <span>Name</span>
                  <input
                    value={jobName}
                    onChange={(e) => setJobName(e.target.value)}
                    placeholder={
                      molecule.atoms.length > 0
                        ? `${computeFormula(molecule.atoms)} — ${selectedEngine}`
                        : 'Optional job name'
                    }
                  />
                </label>

                <label className="field">
                  <div className="row-between">
                    <span>Engine</span>
                    <button className="btn-link" type="button" onClick={() => setSettingsModalTab('engines')}>
                      Manage…
                    </button>
                  </div>
                  <select
                    value={selectedEngine}
                    onChange={(e) => {
                      setSelectedEngine(e.target.value as EngineId);
                      setUseCustomInput(false);
                    }}
                  >
                    {engines.map((eng) => (
                      <option key={eng.id} value={eng.id} disabled={!eng.available}>
                        {eng.name} {eng.available ? (eng.version ? `(${eng.version})` : '') : '(not installed)'}
                      </option>
                    ))}
                  </select>
                  {!bridgeOnline && (
                    <span className="field-hint">
                      Want PSI4, xTB and more?{' '}
                      <button className="btn-link" type="button" onClick={() => setEngineSetupOpen(true)}>
                        Set up engines…
                      </button>
                    </span>
                  )}
                </label>

                {currentEngineInfo && !currentEngineInfo.available && (
                  <div className="warning-banner">
                    {bridgeOnline ? (
                      <>
                        {currentEngineInfo.name} is not installed on this machine. You can still preview its input or
                        install it from Engine Settings.
                      </>
                    ) : (
                      <>
                        {currentEngineInfo.name} runs on your computer, not in the browser.{' '}
                        <button className="btn-link" type="button" onClick={() => setEngineSetupOpen(true)}>
                          Set up engines…
                        </button>
                      </>
                    )}
                  </div>
                )}

                <label className="field">
                  <span>Calculation</span>
                  <select value={task} onChange={(e) => setTask(e.target.value as CalculationTask)}>
                    {(currentEngineInfo?.supportedTasks ?? ['energy'])
                      .filter((t) => {
                        if (t !== 'composite') return true;
                        if (selectedEngine === 'orca') {
                          const major = Number.parseInt(currentEngineInfo?.version ?? '', 10);
                          return Number.isFinite(major) && major >= 5;
                        }
                        return true;
                      })
                      .map((t) => (
                        <option key={t} value={t}>
                          {TASK_LABELS[t]}
                        </option>
                      ))}
                  </select>
                </label>

                {selectedEngine === 'psi4' && (
                  <div className="panel-box">
                    <div className="section-label">PSI4</div>
                    <div className="grid-2">
                      <label className="field">
                        <span>Method</span>
                        <select
                          value={psi4Opts.method}
                          onChange={(e) =>
                            setPsi4Opts((o) => ({ ...o, method: e.target.value as Psi4Options['method'] }))
                          }
                        >
                          <option value="scf">Hartree-Fock (HF)</option>
                          <option value="dft">DFT</option>
                          <option value="mp2">MP2</option>
                          <option value="mp4">MP4</option>
                          <option value="ccsd">CCSD</option>
                          <option value="ccsd(t)">CCSD(T)</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>Functional</span>
                        <select
                          disabled={psi4Opts.method !== 'dft'}
                          value={psi4Opts.functional}
                          onChange={(e) =>
                            setPsi4Opts((o) => ({ ...o, functional: e.target.value as Psi4Options['functional'] }))
                          }
                        >
                          <option value="b3lyp">B3LYP</option>
                          <option value="b3lyp-d3bj">B3LYP-D3(BJ)</option>
                          <option value="pbe">PBE</option>
                          <option value="pbe0">PBE0</option>
                          <option value="wb97x-d">ωB97X-D</option>
                          <option value="bp86">BP86</option>
                          <option value="m06-2x">M06-2X</option>
                          <option value="blyp">BLYP</option>
                          <option value="cam-b3lyp">CAM-B3LYP</option>
                          <option value="b97-d">B97-D</option>
                          <option value="m05-2x">M05-2X</option>
                          <option value="tpss">TPSS</option>
                        </select>
                      </label>
                    </div>

                    <div className="mt-xs">
                      <BasisSetSection
                        engine="psi4"
                        value={psi4Opts.basisSet}
                        customBasis={psi4Opts.customBasis ?? ''}
                        onChange={(basisSet) => setPsi4Opts((o) => ({ ...o, basisSet }))}
                        onChangeCustomBasis={(customBasis) => setPsi4Opts((o) => ({ ...o, customBasis }))}
                        companionField={
                          <label className="field">
                            <span>Reference</span>
                            <select
                              value={psi4Opts.reference}
                              onChange={(e) =>
                                setPsi4Opts((o) => ({ ...o, reference: e.target.value as Psi4Options['reference'] }))
                              }
                            >
                              <option value="rhf">Restricted</option>
                              <option value="uhf">Unrestricted</option>
                              <option value="rohf">ROHF</option>
                            </select>
                          </label>
                        }
                      />
                    </div>

                    {task === 'interaction' && (
                      <div className="stack-xs mt-xs">
                        <label className="field">
                          <span>Interaction method</span>
                          <select
                            value={psi4Opts.interactionApproach}
                            onChange={(e) =>
                              setPsi4Opts((o) => ({
                                ...o,
                                interactionApproach: e.target.value as Psi4Options['interactionApproach'],
                              }))
                            }
                          >
                            <option value="counterpoise">Counterpoise (BSSE)</option>
                            <option value="sapt0">SAPT0</option>
                            <option value="sapt2">SAPT2</option>
                          </select>
                        </label>
                        <label className="field">
                          <span>Fragment split index (atoms 1..N form fragment A)</span>
                          <input
                            type="number"
                            min={1}
                            max={Math.max(1, molecule.atoms.length - 1)}
                            value={psi4Opts.fragmentSplitIndex ?? Math.max(1, Math.floor(molecule.atoms.length / 2))}
                            onChange={(e) =>
                              setPsi4Opts((o) => ({
                                ...o,
                                fragmentSplitIndex: Math.max(1, Number(e.target.value) || 1),
                              }))
                            }
                          />
                        </label>
                        <div className="grid-2">
                          <label className="field">
                            <span>Frag A Charge / Mult</span>
                            <div className="grid-2">
                              <input
                                type="number"
                                className="input-xs"
                                value={psi4Opts.fragmentCharges?.[0] ?? 0}
                                onChange={(e) =>
                                  setPsi4Opts((o) => ({
                                    ...o,
                                    fragmentCharges: [Number(e.target.value) || 0, o.fragmentCharges?.[1] ?? 0],
                                  }))
                                }
                              />
                              <input
                                type="number"
                                min={1}
                                className="input-xs"
                                value={psi4Opts.fragmentMultiplicities?.[0] ?? 1}
                                onChange={(e) =>
                                  setPsi4Opts((o) => ({
                                    ...o,
                                    fragmentMultiplicities: [
                                      Math.max(1, Number(e.target.value) || 1),
                                      o.fragmentMultiplicities?.[1] ?? 1,
                                    ],
                                  }))
                                }
                              />
                            </div>
                          </label>
                          <label className="field">
                            <span>Frag B Charge / Mult</span>
                            <div className="grid-2">
                              <input
                                type="number"
                                className="input-xs"
                                value={psi4Opts.fragmentCharges?.[1] ?? 0}
                                onChange={(e) =>
                                  setPsi4Opts((o) => ({
                                    ...o,
                                    fragmentCharges: [o.fragmentCharges?.[0] ?? 0, Number(e.target.value) || 0],
                                  }))
                                }
                              />
                              <input
                                type="number"
                                min={1}
                                className="input-xs"
                                value={psi4Opts.fragmentMultiplicities?.[1] ?? 1}
                                onChange={(e) =>
                                  setPsi4Opts((o) => ({
                                    ...o,
                                    fragmentMultiplicities: [
                                      o.fragmentMultiplicities?.[0] ?? 1,
                                      Math.max(1, Number(e.target.value) || 1),
                                    ],
                                  }))
                                }
                              />
                            </div>
                          </label>
                        </div>
                      </div>
                    )}

                    <div className="grid-2 mt-xs">
                      <label className="field">
                        <span>Memory (MB)</span>
                        <input
                          type="number"
                          min={256}
                          step={256}
                          value={psi4Opts.memoryMb}
                          onChange={(e) => setPsi4Opts((o) => ({ ...o, memoryMb: Number(e.target.value) || 2048 }))}
                        />
                      </label>
                      <label className="field">
                        <span>Threads</span>
                        <input
                          type="number"
                          min={1}
                          max={32}
                          value={psi4Opts.threads}
                          onChange={(e) => setPsi4Opts((o) => ({ ...o, threads: Number(e.target.value) || 4 }))}
                        />
                      </label>
                    </div>

                    <div className="checkbox-grid mt-xs">
                      <label>
                        <input
                          type="checkbox"
                          checked={psi4Opts.densityFitting}
                          onChange={(e) => setPsi4Opts((o) => ({ ...o, densityFitting: e.target.checked }))}
                        />
                        Density fitting
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={psi4Opts.enableSymmetry}
                          onChange={(e) => setPsi4Opts((o) => ({ ...o, enableSymmetry: e.target.checked }))}
                        />
                        Use symmetry
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={psi4Opts.generateCubes || task === 'orbitals'}
                          onChange={(e) => setPsi4Opts((o) => ({ ...o, generateCubes: e.target.checked }))}
                        />
                        Write orbital and ESP cube files
                      </label>
                    </div>

                    <label className="field mt-xs">
                      <span>Additional keywords</span>
                      <textarea
                        rows={2}
                        value={psi4Opts.additionalKeywords ?? ''}
                        onChange={(e) => setPsi4Opts((o) => ({ ...o, additionalKeywords: e.target.value }))}
                        placeholder="e.g. e_convergence 1e-8"
                      />
                    </label>
                  </div>
                )}

                {selectedEngine === 'xtb' && (
                  <div className="panel-box">
                    <div className="section-label">xTB</div>
                    <div className="grid-2">
                      <label className="field">
                        <span>Hamiltonian</span>
                        <select value={xtbLevel} onChange={(e) => setXtbLevel(e.target.value as typeof xtbLevel)}>
                          <option value="2">GFN2-xTB</option>
                          <option value="1">GFN1-xTB</option>
                          <option value="0">GFN0-xTB</option>
                          <option value="ff">GFN-FF</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>ALPB Solvent</span>
                        <select value={xtbSolvent} onChange={(e) => setXtbSolvent(e.target.value)}>
                          <option value="none">Gas Phase</option>
                          <option value="water">Water</option>
                          <option value="methanol">Methanol</option>
                          <option value="acetonitrile">Acetonitrile</option>
                          <option value="chloroform">Chloroform</option>
                          <option value="dmso">DMSO</option>
                        </select>
                      </label>
                    </div>
                  </div>
                )}

                {selectedEngine === 'obabel' && (
                  <div className="panel-box">
                    <div className="section-label">Open Babel</div>
                    <label className="field">
                      <span>Force Field</span>
                      <select value={ffOption} onChange={(e) => setFfOption(e.target.value as typeof ffOption)}>
                        <option value="MMFF94">MMFF94</option>
                        <option value="UFF">UFF</option>
                        <option value="GAFF">GAFF</option>
                      </select>
                    </label>
                  </div>
                )}

                {selectedEngine === 'mopac' && (
                  <div className="panel-box">
                    <div className="section-label">MOPAC</div>
                    <label className="field">
                      <span>Hamiltonian</span>
                      <select value={mopacHam} onChange={(e) => setMopacHam(e.target.value as typeof mopacHam)}>
                        <option value="PM7">PM7</option>
                        <option value="PM6-D3H4">PM6-D3H4</option>
                        <option value="PM6">PM6</option>
                        <option value="AM1">AM1</option>
                        <option value="PM3">PM3</option>
                      </select>
                    </label>
                  </div>
                )}

                {!['psi4', 'xtb', 'mopac', 'obabel', 'rdkit-wasm', 'ase', 'pwscf', 'vasp', 'tinker'].includes(
                  selectedEngine,
                ) && (
                  <div className="panel-box">
                    <div className="section-label">{selectedEngine.toUpperCase()}</div>
                    {task === 'composite' ? (
                      <div className="grid-2">
                        <label className="field">
                          <span>Composite method</span>
                          <select
                            value={quantumOpts.compositeMethod ?? 'CBS-QB3'}
                            onChange={(e) =>
                              setQuantumOpts((o) => ({
                                ...o,
                                compositeMethod: e.target.value as QuantumGenericOptions['compositeMethod'],
                              }))
                            }
                          >
                            <option value="CBS-QB3">CBS-QB3</option>
                            <option value="G4">G4</option>
                            <option value="G3">G3</option>
                            <option value="W1BD">W1BD</option>
                            <option value="G4(MP2)">G4(MP2)</option>
                            <option value="G3(MP2)">G3(MP2)</option>
                          </select>
                        </label>
                        <label className="field">
                          <span>Basis set</span>
                          <input value="(defined by composite)" disabled />
                        </label>
                      </div>
                    ) : (
                      <BasisSetSection
                        engine={selectedEngine}
                        value={quantumOpts.basisSet}
                        customBasis={quantumOpts.customBasis ?? ''}
                        onChange={(basisSet) => setQuantumOpts((o) => ({ ...o, basisSet }))}
                        onChangeCustomBasis={(customBasis) => setQuantumOpts((o) => ({ ...o, customBasis }))}
                        companionFirst
                        companionField={
                          <label className="field">
                            <span>Method</span>
                            <input
                              value={quantumOpts.method}
                              onChange={(e) => setQuantumOpts((o) => ({ ...o, method: e.target.value }))}
                            />
                          </label>
                        }
                      />
                    )}
                    <div className="grid-2 mt-xs">
                      <label className="field">
                        <span>Memory (MB)</span>
                        <input
                          type="number"
                          value={quantumOpts.memoryMb}
                          onChange={(e) => setQuantumOpts((o) => ({ ...o, memoryMb: Number(e.target.value) || 2048 }))}
                        />
                      </label>
                      <label className="field">
                        <span>Threads</span>
                        <input
                          type="number"
                          value={quantumOpts.threads}
                          onChange={(e) => setQuantumOpts((o) => ({ ...o, threads: Number(e.target.value) || 4 }))}
                        />
                      </label>
                    </div>
                    <label className="field mt-xs">
                      <span>Solvent (optional)</span>
                      <input
                        value={quantumOpts.solvent ?? ''}
                        onChange={(e) => setQuantumOpts((o) => ({ ...o, solvent: e.target.value }))}
                        placeholder="e.g. Water, DMSO, Acetonitrile"
                      />
                    </label>
                    <label className="field mt-xs">
                      <span>Additional keywords</span>
                      <textarea
                        rows={2}
                        value={quantumOpts.additionalKeywords ?? ''}
                        onChange={(e) => setQuantumOpts((o) => ({ ...o, additionalKeywords: e.target.value }))}
                        placeholder="Extra route or block keywords"
                      />
                    </label>
                  </div>
                )}

                {(selectedEngine === 'pwscf' || selectedEngine === 'vasp') && (
                  <div className="panel-box">
                    <div className="section-label">
                      {selectedEngine === 'pwscf' ? 'Quantum ESPRESSO (PWscf)' : 'VASP'} Periodic Settings
                    </div>
                    <div className="grid-3">
                      {(['kx', 'ky', 'kz'] as const).map((lbl, idx) => (
                        <label key={lbl} className="field">
                          <span>{lbl}</span>
                          <input
                            type="number"
                            min={1}
                            max={24}
                            value={periodicOpts.kpoints[idx]}
                            onChange={(e) => {
                              const next: [number, number, number] = [...periodicOpts.kpoints];
                              next[idx] = Math.max(1, Number(e.target.value) || 1);
                              setPeriodicOpts((o) => ({ ...o, kpoints: next }));
                            }}
                          />
                        </label>
                      ))}
                    </div>
                    <label className="field mt-xs">
                      <span>Cutoff ({selectedEngine === 'pwscf' ? 'ecutwfc, Ry' : 'ENCUT, eV'})</span>
                      <input
                        type="number"
                        min={10}
                        max={1000}
                        step={5}
                        value={periodicOpts.ecutwfc}
                        onChange={(e) =>
                          setPeriodicOpts((o) => ({ ...o, ecutwfc: Math.max(10, Number(e.target.value) || 40) }))
                        }
                      />
                    </label>
                    {!molecule.lattice && (
                      <div className="muted-note mt-xs">
                        No unit cell set; a vacuum box will be generated automatically.{' '}
                        <button className="btn-link" type="button" onClick={() => setUnitCellOpen(true)}>
                          Define unit cell…
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {task === 'excited' && (
                  <div className="panel-box">
                    <div className="section-label">Excited States / UV-Vis</div>
                    <label className="field">
                      <span>Number of states</span>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={excitedOpts.nStates}
                        onChange={(e) =>
                          setExcitedOpts((o) => ({ ...o, nStates: Math.max(1, Number(e.target.value) || 10) }))
                        }
                      />
                    </label>
                    <div className="checkbox-grid mt-xs">
                      <label>
                        <input
                          type="checkbox"
                          checked={Boolean(excitedOpts.tda)}
                          onChange={(e) => setExcitedOpts((o) => ({ ...o, tda: e.target.checked }))}
                        />
                        Tamm-Dancoff (TDA)
                      </label>
                      <label>
                        <input
                          type="checkbox"
                          checked={Boolean(excitedOpts.triplets)}
                          onChange={(e) => setExcitedOpts((o) => ({ ...o, triplets: e.target.checked }))}
                        />
                        Include triplets
                      </label>
                    </div>
                  </div>
                )}

                {task === 'scan' && (
                  <div className="panel-box">
                    <div className="section-label">Coordinate Scan</div>
                    {[2, 3, 4].includes(selectedAtoms.length) ? (
                      <>
                        <div className="muted-note mb-xs">
                          Coordinate: <strong>{scanLabel(selectedAtoms).label}</strong> ({scanLabel(selectedAtoms).unit})
                        </div>
                        <div className="grid-2">
                          <label className="field">
                            <span>Start ({scanLabel(selectedAtoms).unit})</span>
                            <input
                              type="number"
                              step={selectedAtoms.length === 2 ? 0.05 : 5}
                              value={scanOpts.start}
                              onChange={(e) => setScanOpts((o) => ({ ...o, start: Number(e.target.value) }))}
                            />
                          </label>
                          <label className="field">
                            <span>End ({scanLabel(selectedAtoms).unit})</span>
                            <input
                              type="number"
                              step={selectedAtoms.length === 2 ? 0.05 : 5}
                              value={scanOpts.end}
                              onChange={(e) => setScanOpts((o) => ({ ...o, end: Number(e.target.value) }))}
                            />
                          </label>
                        </div>
                        <div className="grid-2 mt-xs">
                          <label className="field">
                            <span>Steps</span>
                            <input
                              type="number"
                              min={2}
                              max={100}
                              value={scanOpts.steps}
                              onChange={(e) =>
                                setScanOpts((o) => ({ ...o, steps: Math.max(2, Number(e.target.value) || 10) }))
                              }
                            />
                          </label>
                          <label className="checkbox-inline" style={{ alignSelf: 'end', paddingBottom: 6 }}>
                            <input
                              type="checkbox"
                              checked={scanOpts.relaxed}
                              onChange={(e) => setScanOpts((o) => ({ ...o, relaxed: e.target.checked }))}
                            />
                            Relaxed scan
                          </label>
                        </div>
                      </>
                    ) : (
                      <div className="warning-banner">
                        Select 2 (bond), 3 (angle), or 4 (dihedral) atoms in Measure mode (V) or the Atoms list to define the scan coordinate.
                      </div>
                    )}
                  </div>
                )}

                {(task === 'frequencies' || task === 'opt_freq' || task === 'ts') &&
                  (selectedEngine === 'gaussian' || selectedEngine === 'orca') && (
                    <div className="panel-box">
                      <div className="section-label">Vibrational Spectroscopy</div>
                      <div className="checkbox-grid">
                        <label>
                          <input
                            type="checkbox"
                            checked={freqOpts.raman}
                            onChange={(e) => setFreqOpts((o) => ({ ...o, raman: e.target.checked }))}
                          />
                          Raman activities
                        </label>
                        {selectedEngine === 'gaussian' && (
                          <label>
                            <input
                              type="checkbox"
                              checked={freqOpts.vcd}
                              onChange={(e) => setFreqOpts((o) => ({ ...o, vcd: e.target.checked }))}
                            />
                            VCD (rotational strengths)
                          </label>
                        )}
                      </div>
                    </div>
                  )}

                {task === 'md' && (() => {
                  const frameCount = Math.floor((mdOpts.totalTimePs * 1000) / Math.max(0.1, mdOpts.dumpEveryFs));
                  return (
                    <div className="panel-box">
                      <div className="section-label">Molecular Dynamics</div>
                      <div className="grid-2">
                        <label className="field">
                          <span>Ensemble</span>
                          <select
                            value={mdOpts.ensemble}
                            onChange={(e) => setMdOpts((o) => ({ ...o, ensemble: e.target.value as 'nve' | 'nvt' }))}
                          >
                            <option value="nvt">NVT (constant T)</option>
                            <option value="nve">NVE (constant E)</option>
                          </select>
                        </label>
                        <label className="field">
                          <span>Temperature (K)</span>
                          <input
                            type="number"
                            min={1}
                            max={5000}
                            value={mdOpts.temperatureK}
                            onChange={(e) => setMdOpts((o) => ({ ...o, temperatureK: Math.max(1, Number(e.target.value) || 300) }))}
                          />
                        </label>
                      </div>
                      <div className="grid-2 mt-xs">
                        <label className="field">
                          <span>Time step (fs)</span>
                          <input
                            type="number"
                            step={0.5}
                            min={0.1}
                            max={10}
                            value={mdOpts.timeStepFs}
                            onChange={(e) => setMdOpts((o) => ({ ...o, timeStepFs: Math.max(0.1, Number(e.target.value) || 1) }))}
                          />
                        </label>
                        <label className="field">
                          <span>Total time (ps)</span>
                          <input
                            type="number"
                            step={0.5}
                            min={0.05}
                            max={1000}
                            value={mdOpts.totalTimePs}
                            onChange={(e) => setMdOpts((o) => ({ ...o, totalTimePs: Math.max(0.05, Number(e.target.value) || 1) }))}
                          />
                        </label>
                      </div>
                      <div className="grid-2 mt-xs">
                        <label className="field">
                          <span>Dump every (fs)</span>
                          <input
                            type="number"
                            min={1}
                            max={10000}
                            value={mdOpts.dumpEveryFs}
                            onChange={(e) => setMdOpts((o) => ({ ...o, dumpEveryFs: Math.max(1, Number(e.target.value) || 50) }))}
                          />
                        </label>
                        <div className="field" style={{ justifyContent: 'flex-end' }}>
                          <span className="muted-note">Estimated frames</span>
                          <strong className="mono">{frameCount.toLocaleString()}</strong>
                        </div>
                      </div>
                      {frameCount > 5000 && (
                        <div className="warning-banner mt-xs">
                          {frameCount.toLocaleString()} frames will produce a large trajectory file. Consider increasing the dump interval.
                        </div>
                      )}
                    </div>
                  );
                })()}

                {((selectedEngine === 'gaussian' || selectedEngine === 'orca') ||
                  (selectedEngine === 'psi4' && (task === 'energy' || task === 'orbitals'))) && (
                  <div className="panel-box">
                    <div className="section-label">Electronic Structure Analysis</div>
                    <div className="checkbox-grid">
                      {(selectedEngine === 'gaussian' || selectedEngine === 'orca') && (
                        <label title={selectedEngine === 'orca' ? 'Requires NBOEXE environment variable' : 'Pop=NBO'}>
                          <input
                            type="checkbox"
                            checked={analysisOpts.nbo}
                            onChange={(e) => setAnalysisOpts((o) => ({ ...o, nbo: e.target.checked }))}
                          />
                          NBO analysis
                        </label>
                      )}
                      {selectedEngine === 'orca' && task === 'excited' && (
                        <label title="Compute Natural Transition Orbitals (donto true + orca_plot)">
                          <input
                            type="checkbox"
                            checked={analysisOpts.nto}
                            onChange={(e) => setAnalysisOpts((o) => ({ ...o, nto: e.target.checked }))}
                          />
                          NTO cubes
                        </label>
                      )}
                      {selectedEngine === 'psi4' && (task === 'energy' || task === 'orbitals') && (
                        <label title="Run N, N+1, N-1 single-point calculations to compute Fukui f+ and f- densities & indices">
                          <input
                            type="checkbox"
                            checked={analysisOpts.fukui}
                            onChange={(e) => setAnalysisOpts((o) => ({ ...o, fukui: e.target.checked }))}
                          />
                          Fukui densities (N, N+1, N−1)
                        </label>
                      )}
                    </div>
                  </div>
                )}

                {(selectedEngine === 'gaussian' || selectedEngine === 'orca') &&
                  molecule.atoms.some((a) => a.layer === 'H') && (
                    <div className="panel-box">
                      <div className="row-between">
                        <div className="section-label" style={{ marginBottom: 0 }}>
                          ONIOM / QM-MM
                        </div>
                        <label className="checkbox-inline">
                          <input
                            type="checkbox"
                            checked={oniomEnabled}
                            onChange={(e) => setOniomEnabled(e.target.checked)}
                          />
                          Enable
                        </label>
                      </div>
                      {oniomEnabled && (
                        <div className="stack-xs mt-xs">
                          <div className="grid-2">
                            <label className="field">
                              <span>High (QM) level</span>
                              <input
                                value={oniomOpts.high}
                                onChange={(e) => setOniomOpts((o) => ({ ...o, high: e.target.value }))}
                                placeholder="B3LYP/6-31G(d)"
                              />
                            </label>
                            <label className="field">
                              <span>Low level</span>
                              <input
                                value={selectedEngine === 'orca' ? 'XTB' : oniomOpts.low}
                                disabled={selectedEngine === 'orca'}
                                onChange={(e) => setOniomOpts((o) => ({ ...o, low: e.target.value }))}
                                placeholder="UFF or PM6"
                              />
                            </label>
                          </div>
                          {selectedEngine === 'gaussian' && (
                            <label className="field">
                              <span>Medium level (optional)</span>
                              <input
                                value={oniomOpts.medium}
                                onChange={(e) => setOniomOpts((o) => ({ ...o, medium: e.target.value }))}
                                placeholder="e.g. PM6"
                              />
                            </label>
                          )}
                          <div className="grid-2">
                            <label className="field">
                              <span>High (Q / Mult)</span>
                              <div className="row-gap">
                                <input
                                  type="number"
                                  value={oniomOpts.highCharge}
                                  onChange={(e) => setOniomOpts((o) => ({ ...o, highCharge: Number(e.target.value) || 0 }))}
                                />
                                <input
                                  type="number"
                                  min={1}
                                  value={oniomOpts.highMult}
                                  onChange={(e) =>
                                    setOniomOpts((o) => ({ ...o, highMult: Math.max(1, Number(e.target.value) || 1) }))
                                  }
                                />
                              </div>
                            </label>
                            <label className="field">
                              <span>Total / Low (Q / Mult)</span>
                              <div className="row-gap">
                                <input
                                  type="number"
                                  value={oniomOpts.lowCharge}
                                  onChange={(e) => setOniomOpts((o) => ({ ...o, lowCharge: Number(e.target.value) || 0 }))}
                                />
                                <input
                                  type="number"
                                  min={1}
                                  value={oniomOpts.lowMult}
                                  onChange={(e) =>
                                    setOniomOpts((o) => ({ ...o, lowMult: Math.max(1, Number(e.target.value) || 1) }))
                                  }
                                />
                              </div>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                {task === 'irc' && (
                  <div className="panel-box">
                    <div className="section-label">Intrinsic Reaction Coordinate (IRC)</div>
                    <div className="grid-2">
                      <label className="field">
                        <span>Direction</span>
                        <select
                          value={ircOpts.direction}
                          onChange={(e) =>
                            setIrcOpts((o) => ({ ...o, direction: e.target.value as IrcOptions['direction'] }))
                          }
                        >
                          <option value="both">Both</option>
                          <option value="forward">Forward</option>
                          <option value="reverse">Reverse</option>
                        </select>
                      </label>
                      <label className="field">
                        <span>Max points</span>
                        <input
                          type="number"
                          min={2}
                          max={200}
                          value={ircOpts.maxPoints}
                          onChange={(e) =>
                            setIrcOpts((o) => ({ ...o, maxPoints: Math.max(2, Number(e.target.value) || 20) }))
                          }
                        />
                      </label>
                    </div>
                  </div>
                )}

                {frozenCoords.length > 0 && (
                  <div className="info-banner row-between">
                    <span>{frozenCoords.length} frozen internal coordinate{frozenCoords.length === 1 ? '' : 's'} active</span>
                    <button className="btn-link" onClick={() => setFrozenCoords([])}>
                      Clear
                    </button>
                  </div>
                )}

                <div className="row-gap mt-xs">
                  <button className="btn btn-ghost" style={{ flex: 1 }} onClick={handleOpenPreview}>
                    Preview Input
                  </button>
                  <button
                    className="btn btn-primary"
                    style={{ flex: 1.4 }}
                    disabled={
                      submitting ||
                      !currentEngineInfo?.available ||
                      (!spinCheck.ok && !overrideSpinCheck) ||
                      (task === 'scan' && ![2, 3, 4].includes(selectedAtoms.length))
                    }
                    title={
                      !spinCheck.ok && !overrideSpinCheck
                        ? spinCheck.message
                        : task === 'scan' && ![2, 3, 4].includes(selectedAtoms.length)
                          ? 'Select 2–4 atoms for the coordinate scan'
                          : undefined
                    }
                    onClick={handleSubmitJob}
                  >
                    {submitting ? 'Submitting…' : 'Run'}
                  </button>
                </div>

                {useCustomInput && (
                  <div className="info-banner">
                    Running with hand-edited input.{' '}
                    <button className="btn-link" onClick={() => setUseCustomInput(false)}>
                      Revert
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : activeJobId && activeJob ? (
            <LiveJobResultsContainer
              jobId={activeJobId}
              onNewJobFromThis={newJobFromViewed}
              onCancelJob={stableCancelJob}
              onSaveNotes={stableSaveNotes}
              onUpdateMeta={stableUpdateJobMeta}
              onResubmit={stableResubmitJob}
              onExportJob={handleExportJob}
              onLoadEspMapped={stableLoadEspMapped}
              espMappedActive={Boolean(espCube)}
              energyUnit={settings.energyUnit}
              onChangeEnergyUnit={onChangeEnergyUnit}
              onSelectAtom={onSelectAtomFromResults}
              onSelectAtoms={setSelectedAtoms}
              chargeSource={chargeSource}
              onChangeChargeSource={setChargeSource}
              activeMode={activeMode}
              animateMode={animateMode}
              onSelectMode={onSelectMode}
              onToggleAnimateMode={onToggleAnimateMode}
              showChargeColors={showChargeColors}
              onToggleChargeColors={onToggleChargeColors}
              showDipole={showDipole}
              onToggleDipole={onToggleDipole}
              activeTrajectoryStep={activeTrajStep}
              onSelectTrajectoryStep={setActiveTrajStep}
              activeScanIndex={activeScanIndex}
              onSelectScanPoint={setActiveScanIndex}
              onLoadCube={stableLoadCube}
              activeCubeFilename={activeCubeFilename}
              cubeIsoValue={cubeIsoValue}
              onChangeCubeIso={setCubeIsoValue}
              loadingCube={loadingCube}
            />
          ) : (
            <div className="empty-state">No job selected.</div>
          )}
        </aside>
      </main>

      {/* 2D Skeletal Sketcher (lazy-loaded) */}
      {sketcherOpen && (
        <Suspense fallback={null}>
          <Sketcher2DModal
            initialMolecule={displayedMolecule}
            onApply={(mol) => {
              updateMolecule(mol);
              setSelectedAtoms([]);
              setResetSignal((n) => n + 1);
              setRightTab('setup');
            }}
            onClose={() => setSketcherOpen(false)}
          />
        </Suspense>
      )}

      {/* Input File Preview / Edit */}
      {previewInputOpen && (
        <div className="modal-backdrop" onClick={() => setPreviewInputOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{selectedEngine.toUpperCase()} input</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setPreviewInputOpen(false)}>
                Close
              </button>
            </div>
            <textarea
              className="code-editor"
              rows={18}
              value={customInputText}
              onChange={(e) => setCustomInputText(e.target.value)}
            />
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setPreviewInputOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  setUseCustomInput(true);
                  setPreviewInputOpen(false);
                }}
              >
                Use this input
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Cartesian XYZ Editor */}
      {hydrogenPrompt && (
        <div className="modal-backdrop" onClick={() => setHydrogenPrompt(null)}>
          <div
            className="modal-card modal-narrow"
            role="dialog"
            aria-labelledby="h-prompt-title"
            onClick={(e) => e.stopPropagation()}
          >
            <h2 id="h-prompt-title">Add hydrogens?</h2>
            <p className="muted-note">
              {hydrogenPrompt.title && <>{hydrogenPrompt.title} · </>}
              <code>{hydrogenPrompt.smiles}</code>
            </p>
            <label className="checkbox-inline">
              <input
                type="checkbox"
                checked={hydrogenPrompt.remember}
                onChange={(e) => setHydrogenPrompt((p) => (p ? { ...p, remember: e.target.checked } : p))}
              />
              Don't ask again
            </label>
            <div className="row-gap modal-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setHydrogenPrompt(null)}>
                Cancel
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => answerHydrogenPrompt(false)}>
                Without hydrogens
              </button>
              <button className="btn btn-primary btn-sm" autoFocus onClick={() => answerHydrogenPrompt(true)}>
                Add hydrogens
              </button>
            </div>
          </div>
        </div>
      )}

      {lookupPrompt && (
        <div className="modal-backdrop" onClick={() => setLookupPrompt(null)}>
          <form
            className="modal-card modal-narrow"
            role="dialog"
            aria-labelledby="lookup-title"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              void submitLookup();
            }}
          >
            <h2 id="lookup-title">Import by {LOOKUP_LABELS[lookupPrompt.kind]}</h2>
            <input
              className="input-xs"
              autoFocus
              value={lookupPrompt.value}
              disabled={lookupPrompt.busy}
              onChange={(e) => setLookupPrompt((p) => (p ? { ...p, value: e.target.value, error: undefined } : p))}
              placeholder={
                lookupPrompt.kind === 'name'
                  ? 'caffeine'
                  : lookupPrompt.kind === 'smiles'
                    ? 'CCO'
                    : lookupPrompt.kind === 'inchi'
                      ? 'InChI=1S/H2O/h1H2'
                      : 'XLYOFNOQVPJJNP-UHFFFAOYSA-N'
              }
            />
            {lookupPrompt.kind !== 'smiles' && <p className="muted-note">Looked up on PubChem.</p>}
            {lookupPrompt.error && <p className="error-note">{lookupPrompt.error}</p>}
            <div className="row-gap modal-actions">
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLookupPrompt(null)}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={lookupPrompt.busy || !lookupPrompt.value.trim()}
              >
                {lookupPrompt.busy ? 'Searching…' : 'Import'}
              </button>
            </div>
          </form>
        </div>
      )}

      {infoOpen && (
        <div className="modal-backdrop" onClick={() => setInfoOpen(false)}>
          <div
            className="modal-card"
            role="dialog"
            aria-labelledby="info-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="info-title">Molecule info</h2>
              <button className="btn btn-ghost btn-sm" autoFocus onClick={() => setInfoOpen(false)}>
                Close
              </button>
            </div>
            <dl className="info-list">
              <dt>Formula</dt>
              <dd>{formula}</dd>
              <dt>Mass</dt>
              <dd>{mass.toFixed(3)} g/mol</dd>
              <dt>Atoms</dt>
              <dd>{displayedMolecule.atoms.length}</dd>
              <dt>Charge / mult.</dt>
              <dd>
                {displayedMolecule.charge} / {displayedMolecule.multiplicity}
              </dd>
              {pointGroupInfo && (
                <>
                  <dt>Point group</dt>
                  <dd>{pointGroupInfo.pointGroup}</dd>
                </>
              )}
              {idsReady?.error && (
                <>
                  <dt>RDKit</dt>
                  <dd>{idsReady.error}</dd>
                </>
              )}
              {!idsReady && (
                <>
                  <dt>SMILES</dt>
                  <dd className="muted-note">…</dd>
                </>
              )}
              {idsReady?.smiles && (
                <>
                  <dt>SMILES</dt>
                  <dd className="mono">{idsReady.smiles}</dd>
                </>
              )}
              {idsReady?.inchi && (
                <>
                  <dt>InChI</dt>
                  <dd className="mono">{idsReady.inchi}</dd>
                </>
              )}
              {idsReady?.inchikey && (
                <>
                  <dt>InChIKey</dt>
                  <dd className="mono">{idsReady.inchikey}</dd>
                </>
              )}
              {idsReady?.descriptors &&
                (
                  [
                    ['tpsa', 'TPSA (Å²)'],
                    ['CrippenClogP', 'cLogP'],
                    ['NumHBD', 'H-bond donors'],
                    ['NumHBA', 'H-bond acceptors'],
                    ['NumRotatableBonds', 'Rotatable bonds'],
                    ['NumRings', 'Rings'],
                    ['NumAromaticRings', 'Aromatic rings'],
                  ] as const
                )
                  .filter(([k]) => typeof idsReady.descriptors?.[k] === 'number')
                  .map(([k, lbl]) => (
                    <React.Fragment key={k}>
                      <dt>{lbl}</dt>
                      <dd>{Number.isInteger(idsReady.descriptors![k]) ? idsReady.descriptors![k] : idsReady.descriptors![k].toFixed(2)}</dd>
                    </React.Fragment>
                  ))}
            </dl>
          </div>
        </div>
      )}

      {shortcutsOpen && (
        <div className="modal-backdrop" onClick={() => setShortcutsOpen(false)}>
          <div
            className="modal-card modal-narrow"
            role="dialog"
            aria-labelledby="keys-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2 id="keys-title">Keyboard & trackpad</h2>
              <button className="btn btn-ghost btn-sm" autoFocus onClick={() => setShortcutsOpen(false)}>
                Close
              </button>
            </div>
            <dl className="info-list">
              {SHORTCUTS.map(([k, v]) => (
                <React.Fragment key={k}>
                  <dt>{k}</dt>
                  <dd>{v}</dd>
                </React.Fragment>
              ))}
            </dl>
          </div>
        </div>
      )}

      {xyzModalOpen && (
        <div className="modal-backdrop" onClick={() => setXyzModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Cartesian coordinates (Å)</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setXyzModalOpen(false)}>
                Close
              </button>
            </div>
            <textarea
              className="code-editor"
              rows={16}
              value={xyzDraft}
              onChange={(e) => setXyzDraft(e.target.value)}
              placeholder={'3\nWater\nO 0.0000 0.0000 0.1173\nH 0.0000 0.7572 -0.4692\nH 0.0000 -0.7572 -0.4692'}
            />
            <div className="modal-footer">
              <button className="btn btn-ghost" onClick={() => setXyzModalOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                onClick={() => {
                  try {
                    const parsed = parseXyz(xyzDraft);
                    updateMolecule({ ...parsed, charge: molecule.charge, multiplicity: molecule.multiplicity });
                    setSelectedAtoms([]);
                    setXyzModalOpen(false);
                    setRightTab('setup');
                    setResetSignal((n) => n + 1);
                    setErrorMsg(null);
                  } catch (err: unknown) {
                    setErrorMsg(err instanceof Error ? err.message : 'Invalid XYZ');
                  }
                }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Import Raw Engine Output / Job Archive Modal */}
      {importOutOpen && (
        <div className="modal-backdrop" onClick={() => setImportOutOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Import job</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setImportOutOpen(false)}>
                Close
              </button>
            </div>
            <div className="panel-box">
              <div className="section-label">Job archive (.zip)</div>
              <p className="muted-note mb-xs">
                Restore a previously exported BrowserMO job archive with all inputs, outputs, cubes and notes.
              </p>
              <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer', width: 'fit-content' }}>
                Choose .zip archive…
                <input
                  type="file"
                  accept=".zip,application/zip"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void handleImportArchiveFile(f);
                  }}
                />
              </label>
            </div>
            <div className="panel-box">
              <div className="section-label">Engine output file (.out / .log)</div>
              <label className="field mb-xs">
                <span>Engine</span>
                <select value={importOutEngine} onChange={(e) => setImportOutEngine(e.target.value as EngineId)}>
                  {engines
                    .filter((e) => e.runtime === 'native-bridge')
                    .map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}
                      </option>
                    ))}
                </select>
              </label>
              <label className="btn btn-ghost btn-sm" style={{ cursor: 'pointer', width: 'fit-content' }}>
                Choose output file…
                <input type="file" accept=".out,.log,.txt" hidden onChange={handleImportOutputFile} />
              </label>
            </div>
          </div>
        </div>
      )}

      {/* Unit Cell Modal */}
      {unitCellOpen && (
        <Suspense fallback={null}>
          <UnitCellModal
            molecule={molecule}
            onApply={(nextMol) => {
              updateMolecule(nextMol);
              setResetSignal((n) => n + 1);
            }}
            onClose={() => setUnitCellOpen(false)}
          />
        </Suspense>
      )}

      {/* Z-Matrix Modal */}
      {zmatOpen && (
        <Suspense fallback={null}>
          <ZMatrixModal
            molecule={molecule}
            onApply={(built, constraints) => {
              updateMolecule(built);
              setFrozenCoords(constraints.frozen);
              if (constraints.scan) {
                setSelectedAtoms(constraints.scan.atoms);
                const startVal = Number(constraints.scan.start.toFixed(4));
                const delta = constraints.scan.atoms.length === 2 ? 0.5 : 30;
                setScanOpts((o) => ({ ...o, start: startVal, end: Number((startVal + delta).toFixed(4)) }));
              }
              setResetSignal((n) => n + 1);
            }}
            onClose={() => setZmatOpen(false)}
          />
        </Suspense>
      )}

      {/* Symmetrize Modal */}
      {symOpen && (
        <div className="modal-backdrop" onClick={() => setSymOpen(false)}>
          <div className="modal-card modal-narrow" role="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Symmetrize structure</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setSymOpen(false)}>
                Close
              </button>
            </div>
            <label className="field">
              <div className="row-between">
                <span>Tolerance</span>
                <span className="mono">{symTolerance.toFixed(2)} Å</span>
              </div>
              <input
                type="range"
                min={0.01}
                max={0.5}
                step={0.01}
                value={symTolerance}
                onChange={(e) => setSymTolerance(Number(e.target.value))}
              />
            </label>
            {symPreview && 'result' in symPreview && symPreview.result ? (
              <div className="panel-box">
                <div className="row-between">
                  <span className="muted-note">Detected point group</span>
                  <strong className="mono">{symPreview.result.pointGroup}</strong>
                </div>
                <div className="row-between mt-xs">
                  <span className="muted-note">Max atom displacement</span>
                  <span className="mono">{symPreview.result.maxDisplacement.toFixed(4)} Å</span>
                </div>
              </div>
            ) : symPreview && 'error' in symPreview ? (
              <div className="warning-banner">{symPreview.error}</div>
            ) : null}
            <div className="modal-footer">
              <button className="btn btn-ghost btn-sm" onClick={() => setSymOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={!symPreview || !('result' in symPreview) || !symPreview.result}
                onClick={() => {
                  if (symPreview && 'result' in symPreview && symPreview.result) {
                    updateMolecule(symPreview.result.molecule);
                    setSymOpen(false);
                  }
                }}
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Save Template Modal */}
      {saveTemplateOpen && (
        <div className="modal-backdrop" onClick={() => setSaveTemplateOpen(false)}>
          <div className="modal-card modal-narrow" role="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Save calculation template</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setSaveTemplateOpen(false)}>
                Close
              </button>
            </div>
            <label className="field">
              <span>Template name</span>
              <input
                autoFocus
                value={templateNameDraft}
                onChange={(e) => setTemplateNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && templateNameDraft.trim()) handleSaveTemplate();
                }}
                placeholder="e.g. B3LYP-D3/def2-TZVP opt+freq, water"
              />
            </label>
            <div className="modal-footer">
              <button className="btn btn-ghost btn-sm" onClick={() => setSaveTemplateOpen(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary btn-sm"
                disabled={!templateNameDraft.trim()}
                onClick={handleSaveTemplate}
              >
                Save template
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manage Templates Modal */}
      {manageTemplatesOpen && (
        <div className="modal-backdrop" onClick={() => setManageTemplatesOpen(false)}>
          <div className="modal-card" role="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>Manage calculation templates</h2>
              <button className="btn btn-ghost btn-sm" onClick={() => setManageTemplatesOpen(false)}>
                Close
              </button>
            </div>
            <div className="stack-xs" style={{ maxHeight: 340, overflowY: 'auto' }}>
              {templates.map((tpl) => (
                <div key={tpl.id} className="template-row">
                  <div style={{ flex: 1, minWidth: 0 }}>
                    {renamingTplId === tpl.id ? (
                      <div className="row-gap">
                        <input
                          value={renamingTplName}
                          autoFocus
                          onChange={(e) => setRenamingTplName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && renamingTplName.trim()) {
                              setTemplates((prev) => renameTemplate(prev, tpl.id, renamingTplName));
                              setRenamingTplId(null);
                            } else if (e.key === 'Escape') {
                              setRenamingTplId(null);
                            }
                          }}
                        />
                        <button
                          className="btn btn-primary btn-sm"
                          onClick={() => {
                            if (renamingTplName.trim()) {
                              setTemplates((prev) => renameTemplate(prev, tpl.id, renamingTplName));
                            }
                            setRenamingTplId(null);
                          }}
                        >
                          Save
                        </button>
                      </div>
                    ) : (
                      <>
                        <div className="template-name">
                          {tpl.name}{' '}
                          {tpl.builtIn && <span className="pill">built-in</span>}
                        </div>
                        <div className="muted-note">
                          {tpl.request.engine} · {TASK_LABELS[tpl.request.task] ?? tpl.request.task}
                        </div>
                      </>
                    )}
                  </div>
                  <div className="row-gap">
                    <button
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        applyTemplate(tpl);
                        setManageTemplatesOpen(false);
                      }}
                    >
                      Apply
                    </button>
                    {!tpl.builtIn && (
                      <>
                        <button
                          className="btn btn-ghost btn-sm"
                          onClick={() => {
                            setRenamingTplId(tpl.id);
                            setRenamingTplName(tpl.name);
                          }}
                        >
                          Rename
                        </button>
                        <button
                          className="btn btn-danger btn-sm"
                          onClick={() => {
                            setTemplates((prev) => deleteTemplate(prev, tpl.id));
                            if (selectedTemplateId === tpl.id) setSelectedTemplateId('');
                          }}
                        >
                          Delete
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <div className="row-gap">
                <button
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    const blob = new Blob([exportTemplatesJson(templates)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = 'browsermo-templates.json';
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  Export JSON
                </button>
                <label className="btn btn-ghost btn-sm" style={{ cursor: 'pointer' }}>
                  Import JSON…
                  <input
                    type="file"
                    accept=".json,application/json"
                    hidden
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = '';
                      if (!file) return;
                      try {
                        const text = await file.text();
                        const next = importTemplatesJson(text, templates);
                        setTemplates(next);
                        setErrorMsg(null);
                      } catch (err: unknown) {
                        setErrorMsg(err instanceof Error ? err.message : 'Invalid templates JSON');
                      }
                    }}
                  />
                </label>
              </div>
              <button className="btn btn-primary btn-sm" onClick={() => setManageTemplatesOpen(false)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compare Jobs Modal */}
      {compareOpen && (
        <LiveCompareModalContainer
          initialUnit={settings.energyUnit}
          onClose={() => setCompareOpen(false)}
        />
      )}

      {/* Confirmation Dialog */}
      {confirmDialog && (
        <div className="modal-backdrop" onClick={() => setConfirmDialog(null)}>
          <div className="modal-card modal-narrow" role="dialog" onClick={(e) => e.stopPropagation()}>
            <h2>{confirmDialog.title}</h2>
            <p className="muted-note">{confirmDialog.message}</p>
            <div className="row-gap modal-actions">
              <button className="btn btn-ghost btn-sm" onClick={() => setConfirmDialog(null)}>
                Cancel
              </button>
              <button
                className={`btn btn-sm ${confirmDialog.danger ? 'btn-danger' : 'btn-primary'}`}
                autoFocus
                onClick={confirmDialog.onConfirm}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Settings */}
      {engineSetupOpen && (
        <EngineSetupModal
          bridgeOnline={bridgeOnline}
          onClose={closeEngineSetup}
          onSkip={() => {
            closeEngineSetup();
            setSelectedEngine('rdkit-wasm');
          }}
        />
      )}

      {settingsModalTab && (
        <Suspense fallback={null}>
          <SettingsModal
            initialTab={settingsModalTab}
            focusSetting={settingsFocus ?? undefined}
            settings={settings}
            onChangeSettings={handleChangeSettings}
            engines={engines}
            bridgeOnline={bridgeOnline}
            hardware={hostHardware}
            customPaths={customPaths}
            installStatus={installStatus}
            onClose={() => setSettingsModalTab(null)}
            onSavePaths={async (paths) => {
              const res = await saveEnginePaths(paths);
              setEngines(res.engines);
              setCustomPaths(res.customPaths);
            }}
            onInstallEngine={async (id) => {
              const st = await installMissingEngine(id);
              setInstallStatus(st);
            }}
            onUninstallEngine={async (id) => {
              const st = await uninstallEngine(id);
              setInstallStatus(st);
            }}
            onRefresh={async () => {
              await refreshBridge(true);
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
