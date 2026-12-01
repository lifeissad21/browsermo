/// <reference lib="webworker" />
import type { Atom, Molecule, ParsedResults } from '../../shared/types';
import { relax3DForceField } from './forceField';
import { detectPointGroup, type PointGroupResult } from './geometryOps';

type ChemWorkerReq =
  | { id: number; kind: 'relax'; molecule: Molecule; steps: number }
  | { id: number; kind: 'pointGroup'; atoms: Atom[]; tolerance: number };

type ChemWorkerRes =
  | { id: number; ok: true; relax: { molecule: Molecule; results: ParsedResults; log: string } }
  | { id: number; ok: true; pointGroup: PointGroupResult }
  | { id: number; ok: false; error: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (ev: MessageEvent<ChemWorkerReq>) => {
  const msg = ev.data;
  try {
    if (msg.kind === 'relax') {
      const relax = relax3DForceField(msg.molecule, msg.steps);
      ctx.postMessage({ id: msg.id, ok: true, relax } satisfies ChemWorkerRes);
    } else if (msg.kind === 'pointGroup') {
      const pointGroup = detectPointGroup(msg.atoms, msg.tolerance);
      ctx.postMessage({ id: msg.id, ok: true, pointGroup } satisfies ChemWorkerRes);
    }
  } catch (err) {
    ctx.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    } satisfies ChemWorkerRes);
  }
};
