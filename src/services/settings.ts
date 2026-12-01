import type { EnergyUnit } from '../chemistry/units';
import type { DisplayStyle } from '../components/MoleculeCanvas';

export type UiTheme = 'dark' | 'light' | 'system';
export type ViewportBg = 'auto' | 'charcoal' | 'black' | 'white';
export type QualityPreset = 'low' | 'balanced' | 'high';
export type CubeStridePref = 'auto' | 1 | 2;
export type SmilesHydrogens = 'ask' | 'add' | 'none';
export type DipoleConvention = 'chemistry' | 'physics';

export interface AppSettings {
  theme: UiTheme;
  viewportBg: ViewportBg;
  defaultStyle: DisplayStyle;
  autoShowDipole: boolean;
  dipoleConvention: DipoleConvention;
  showAtomLabels: boolean;
  qualityPreset: QualityPreset;
  cubeStride: CubeStridePref;
  /** What to do with hydrogens when building from SMILES. */
  smilesHydrogens: SmilesHydrogens;
  /** Preferred energy display unit across results and comparison views. */
  energyUnit: EnergyUnit;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  viewportBg: 'auto',
  defaultStyle: 'ball-stick',
  autoShowDipole: true,
  dipoleConvention: 'chemistry',
  showAtomLabels: false,
  qualityPreset: 'balanced',
  cubeStride: 'auto',
  smilesHydrogens: 'ask',
  energyUnit: 'hartree',
};

const SETTINGS_KEY = 'browsermo_settings_v1';

export function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const saved = JSON.parse(raw) as Partial<AppSettings>;
    // Settings saved before 'auto' existed stored the old default (charcoal); switch those to
    // auto so the viewport follows the light theme. Detected by the newer smilesHydrogens field.
    if (saved.smilesHydrogens === undefined && saved.viewportBg === 'charcoal') saved.viewportBg = 'auto';
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // ignore
  }
}

export function resolveEffectiveTheme(theme: UiTheme): 'dark' | 'light' {
  if (theme === 'system') {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  }
  return theme;
}

export function applyThemeToDocument(theme: UiTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.setAttribute('data-theme', resolveEffectiveTheme(theme));
}
