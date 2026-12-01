import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { SETTINGS_INDEX, settingRowId } from '../src/services/settingsIndex';

// The Help search lists settings from SETTINGS_INDEX; make sure each one still points at
// something that exists in the Settings panel.
const source = fs.readFileSync(path.join(import.meta.dir, '../src/components/SettingsModal.tsx'), 'utf8');
const rowIds = new Set(
  Array.from(source.matchAll(/<SettingRow[\s\S]*?title="([^"]+)"/g), (m) => settingRowId(m[1])),
);
const literalIds = new Set(Array.from(source.matchAll(/id="([^"]+)"/g), (m) => m[1]));
const sectionIds = new Set(Array.from(source.matchAll(/id="settings-([a-z]+)"/g), (m) => `settings-${m[1]}`));

describe('Settings search index', () => {
  it.each(SETTINGS_INDEX.map((e) => [e.title, e] as const))('"%s" points at an element in SettingsModal', (_t, entry) => {
    expect(rowIds.has(entry.target) || literalIds.has(entry.target)).toBe(true);
    expect(sectionIds.has(entry.fallback)).toBe(true);
  });

  it('slugs SettingRow titles into stable ids', () => {
    expect(settingRowId('3D quality')).toBe('setting-3d-quality');
    expect(settingRowId('Hydrogens from SMILES')).toBe('setting-hydrogens-from-smiles');
  });
});
