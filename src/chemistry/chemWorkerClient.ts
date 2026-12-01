import type { Atom, Molecule, ParsedResults } from '../../shared/types';
import { relax3DForceField } from './forceField';
import { detectPointGroup, type PointGroupResult } from './geometryOps';

const WORKER_ATOM_THRESHOLD = 500;

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
let worker: Worker | null = null;
let workerFailed = false;
let nextId = 1;
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL('./chem.worker.ts', import.meta.url), { type: 'module' });
    (w as unknown as { unref?: () => void }).unref?.();
    w.onmessage = (ev: MessageEvent<{ id: number; ok: boolean; relax?: unknown; pointGroup?: unknown; error?: string }>) => {
      const res = ev.data;
      const p = pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      if (!res.ok) p.reject(new Error(res.error ?? 'Chemistry worker error'));
      else p.resolve('relax' in res ? res.relax : res.pointGroup);
    };
    w.onerror = () => {
      workerFailed = true;
      worker?.terminate();
      worker = null;
      for (const p of pending.values()) p.reject(new Error('Chemistry worker crashed'));
      pending.clear();
    };
    worker = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

/**
 * Runs 3D force-field relaxation synchronously for small/medium structures (<= 500 atoms)
 * and off-thread in `chem.worker.ts` for large structures (> 500 atoms).
 */
export async function relax3DForceFieldAsync(
  molecule: Molecule,
  steps = 220,
): Promise<{ molecule: Molecule; results: ParsedResults; log: string }> {
  if (molecule.atoms.length <= WORKER_ATOM_THRESHOLD) {
    return relax3DForceField(molecule, steps);
  }
  const w = getWorker();
  if (!w) return relax3DForceField(molecule, steps);
  const id = nextId++;
  try {
    return await new Promise((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      w.postMessage({ id, kind: 'relax', molecule, steps });
    });
  } catch {
    return relax3DForceField(molecule, steps);
  }
}

/** Runs point-group detection off-thread above 500 atoms, synchronously below. */
export async function detectPointGroupAsync(atoms: Atom[], tolerance = 0.1): Promise<PointGroupResult> {
  if (atoms.length <= WORKER_ATOM_THRESHOLD) {
    return detectPointGroup(atoms, tolerance);
  }
  const w = getWorker();
  if (!w) return detectPointGroup(atoms, tolerance);
  const id = nextId++;
  try {
    return await new Promise((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      w.postMessage({ id, kind: 'pointGroup', atoms, tolerance });
    });
  } catch {
    return detectPointGroup(atoms, tolerance);
  }
}
