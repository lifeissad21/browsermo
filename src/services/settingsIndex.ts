/**
 * Searchable index of the Settings panel, used by the Help menu search.
 *
 * Settings live in a lazily loaded modal, so they can't be read from the DOM the way menu
 * items are; this list stands in for them. `target` is the element id to scroll to and
 * highlight. Rows rendered with <SettingRow> get `setting-<slug of title>` automatically;
 * `fallback` (the section) is used when the row isn't on screen, e.g. bridge-only rows
 * while offline. tests/settingsIndex.test.ts checks every target exists in SettingsModal.
 */

export type SettingsSectionId = 'appearance' | 'viewport' | 'graphics' | 'machine' | 'server' | 'engines';

export interface SettingsSearchEntry {
  title: string;
  section: string;
  target: string;
  fallback: string;
  keywords?: string;
}

/** Element id for a <SettingRow> with this title. */
export function settingRowId(title: string): string {
  return `setting-${title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')}`;
}

const SECTION_LABELS: Record<SettingsSectionId, string> = {
  appearance: 'Appearance',
  viewport: 'Viewport',
  graphics: 'Graphics',
  machine: 'This machine',
  server: 'Server',
  engines: 'Engines',
};

function row(section: SettingsSectionId, title: string, keywords?: string, target = settingRowId(title)): SettingsSearchEntry {
  return { title, section: SECTION_LABELS[section], target, fallback: `settings-${section}`, keywords };
}

export const SETTINGS_INDEX: SettingsSearchEntry[] = [
  row('appearance', 'Color theme', 'dark light mode appearance'),
  row('viewport', 'Background', 'white black colour color export image'),
  row('viewport', 'Default representation', 'ball stick wireframe spacefill style display'),
  row('viewport', 'Hydrogens from SMILES', 'add h hydrogen'),
  row('viewport', 'Show dipole automatically', 'dipole moment arrow vector'),
  row('viewport', 'Dipole arrow points', 'dipole convention chemistry physics direction'),
  row('viewport', 'Show atom labels', 'labels numbers element symbols'),
  row('graphics', '3D quality', 'performance antialiasing resolution graphics speed'),
  row('graphics', 'Orbital grid resolution', 'cube isosurface grid points orbitals mo density'),
  row('machine', 'This machine', 'ram memory cpu cores hardware threads', 'settings-machine'),
  row('server', 'Server URL', 'bridge connect address host remote', 'setting-server-url'),
  row('server', 'Server token', 'api token password auth bearer', 'setting-server-token'),
  row('server', 'Max concurrent jobs', 'parallel queue simultaneous'),
  row('server', 'Jobs disk usage', 'storage space size'),
  row('server', 'Allowed CORS origins', 'cors origin domain website allow', 'setting-allowed-origins'),
  row('server', 'Download installer', 'install engines script setup local bridge', 'setting-installer'),
  row(
    'engines',
    'Engines',
    'install uninstall path binary rdkit psi4 xtb mopac nwchem quantum espresso qe pwscf ase open babel ' +
      'orca gaussian gamess q-chem qchem molpro vasp terachem pqs tinker',
    'settings-engines',
  ),
];
