import type { JobRequest } from '../../shared/types';

export type TemplateRequest = Omit<JobRequest, 'molecule' | 'name' | 'customInput' | 'notes' | 'folder'>;

export interface CalcTemplate {
  id: string;
  name: string;
  createdAt: string;
  builtIn?: boolean;
  request: TemplateRequest;
}

const STORAGE_KEY = 'browsermo_templates_v1';

/** Read-only starter setups seeded into every session. */
export const BUILTIN_TEMPLATES: readonly CalcTemplate[] = [
  {
    id: 'builtin-xtb-gfn2-opt-freq',
    name: 'xTB GFN2 opt+freq',
    createdAt: '2026-01-01T00:00:00.000Z',
    builtIn: true,
    request: {
      engine: 'xtb',
      task: 'opt_freq',
      xtb: { gfnLevel: '2', solvent: 'none', threads: 4 },
    },
  },
  {
    id: 'builtin-psi4-b3lyp-d3bj-def2svp-opt-freq',
    name: 'PSI4 B3LYP-D3BJ/def2-SVP opt+freq',
    createdAt: '2026-01-01T00:00:00.000Z',
    builtIn: true,
    request: {
      engine: 'psi4',
      task: 'opt_freq',
      psi4: {
        method: 'dft',
        functional: 'b3lyp-d3bj',
        basisSet: 'def2-SVP',
        reference: 'rhf',
        memoryMb: 2048,
        threads: 4,
        densityFitting: true,
        directScf: true,
        enableSymmetry: true,
        generateCubes: false,
      },
    },
  },
  {
    id: 'builtin-psi4-wb97xd-def2tzvp-energy',
    name: 'PSI4 ωB97X-D/def2-TZVP energy',
    createdAt: '2026-01-01T00:00:00.000Z',
    builtIn: true,
    request: {
      engine: 'psi4',
      task: 'energy',
      psi4: {
        method: 'dft',
        functional: 'wb97x-d',
        basisSet: 'def2-TZVP',
        reference: 'rhf',
        memoryMb: 2048,
        threads: 4,
        densityFitting: true,
        directScf: true,
        enableSymmetry: true,
        generateCubes: false,
      },
    },
  },
  {
    id: 'builtin-orca-r2scan3c-opt',
    name: 'ORCA r2SCAN-3c opt',
    createdAt: '2026-01-01T00:00:00.000Z',
    builtIn: true,
    request: {
      engine: 'orca',
      task: 'optimize',
      quantum: {
        method: 'r2SCAN-3c',
        basisSet: '',
        memoryMb: 2048,
        threads: 4,
      },
    },
  },
];

const BUILTIN_IDS = new Set(BUILTIN_TEMPLATES.map((t) => t.id));

function cloneTemplate(tpl: CalcTemplate): CalcTemplate {
  return JSON.parse(JSON.stringify(tpl)) as CalcTemplate;
}

function isValidTemplate(x: unknown): x is CalcTemplate {
  if (!x || typeof x !== 'object') return false;
  const o = x as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id.trim()) return false;
  if (typeof o.name !== 'string' || !o.name.trim()) return false;
  if (!o.request || typeof o.request !== 'object') return false;
  const req = o.request as Record<string, unknown>;
  return typeof req.engine === 'string' && typeof req.task === 'string';
}

/** Loads built-in templates followed by user-saved templates from localStorage. */
export function loadTemplates(): CalcTemplate[] {
  const builtins = BUILTIN_TEMPLATES.map(cloneTemplate);
  try {
    if (typeof localStorage === 'undefined') return builtins;
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return builtins;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return builtins;
    const userTemplates = parsed
      .filter(isValidTemplate)
      .filter((t) => !BUILTIN_IDS.has(t.id))
      .map((t) => ({ ...cloneTemplate(t), builtIn: false }));
    return [...builtins, ...userTemplates];
  } catch {
    return builtins;
  }
}

/** Persists user templates (built-ins are immutable and always kept). Returns the normalized list. */
export function saveTemplates(templates: CalcTemplate[]): CalcTemplate[] {
  const userTemplates = templates
    .filter((t) => !t.builtIn && !BUILTIN_IDS.has(t.id))
    .map((t) => ({ ...cloneTemplate(t), builtIn: false }));
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userTemplates));
    }
  } catch {
    // Storage quota exceeded or unavailable; ignore
  }
  return [...BUILTIN_TEMPLATES.map(cloneTemplate), ...userTemplates];
}

/** Builds a new user template from a full JobRequest, stripping molecule/name/notes/folder/customInput. */
export function createTemplateFromRequest(name: string, req: JobRequest): CalcTemplate {
  const { molecule: _m, name: _n, customInput: _c, notes: _no, folder: _f, ...rest } = req;
  return {
    id: `tpl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: name.trim(),
    createdAt: new Date().toISOString(),
    builtIn: false,
    request: JSON.parse(JSON.stringify(rest)) as TemplateRequest,
  };
}

/** Deletes a user template by id. Built-in templates cannot be deleted. */
export function deleteTemplate(templates: CalcTemplate[], id: string): CalcTemplate[] {
  if (BUILTIN_IDS.has(id)) return saveTemplates(templates);
  return saveTemplates(templates.filter((t) => t.id !== id || t.builtIn));
}

/** Renames a user template by id. Built-in templates cannot be renamed. */
export function renameTemplate(templates: CalcTemplate[], id: string, newName: string): CalcTemplate[] {
  const trimmed = newName.trim();
  if (!trimmed || BUILTIN_IDS.has(id)) return saveTemplates(templates);
  return saveTemplates(templates.map((t) => (t.id === id && !t.builtIn ? { ...t, name: trimmed } : t)));
}

/** Serializes user templates (or all supplied templates) to formatted JSON. */
export function exportTemplatesJson(templates?: CalcTemplate[]): string {
  const list = (templates ?? loadTemplates()).filter((t) => !t.builtIn && !BUILTIN_IDS.has(t.id));
  return JSON.stringify(list, null, 2);
}

/** Parses JSON and merges user templates by id into the current template list, persisting to storage. */
export function importTemplatesJson(text: string, existing?: CalcTemplate[]): CalcTemplate[] {
  const parsed = JSON.parse(text) as unknown;
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const valid = items.filter(isValidTemplate).filter((t) => !BUILTIN_IDS.has(t.id));
  if (valid.length === 0) {
    throw new Error('No valid calculation templates found in JSON.');
  }
  const current = (existing ?? loadTemplates()).filter((t) => !t.builtIn && !BUILTIN_IDS.has(t.id));
  const byId = new Map<string, CalcTemplate>();
  for (const t of current) byId.set(t.id, cloneTemplate(t));
  for (const t of valid) {
    byId.set(t.id, {
      ...cloneTemplate(t),
      createdAt: t.createdAt || new Date().toISOString(),
      builtIn: false,
    });
  }
  return saveTemplates(Array.from(byId.values()));
}
