import fs from 'node:fs';
import type { CubeMetadata, EngineId, Molecule, ParsedResults } from '../shared/types.js';
import { buildCubeF32CacheSync } from './cubeCache.js';
import { parseEngineOutput } from './engines/registry.js';
import type { ParseWorkerRequest, ParseWorkerResponse } from './parseWorker.js';

type PendingEntry = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
};

let worker: Worker | null = null;
let workerUnavailable = false;
let nextId = 1;
const pending = new Map<number, PendingEntry>();

function getWorker(): Worker | null {
  if (workerUnavailable) return null;
  if (worker) return worker;
  try {
    const w = new Worker(new URL('./parseWorker.ts', import.meta.url));
    // Never keep the Bun process alive solely for an idle background parse worker
    (w as unknown as { unref?: () => void }).unref?.();
    w.onmessage = (ev: MessageEvent<ParseWorkerResponse>) => {
      const res = ev.data;
      const entry = pending.get(res.id);
      if (!entry) return;
      pending.delete(res.id);
      if (!res.ok) {
        entry.reject(new Error(res.error));
      } else if ('results' in res) {
        entry.resolve(res.results);
      } else {
        entry.resolve(res.cachePath);
      }
    };
    w.onerror = (err) => {
      worker = null;
      workerUnavailable = true;
      const message = err instanceof ErrorEvent ? err.message : 'Parse worker crashed';
      for (const [, entry] of pending) entry.reject(new Error(message));
      pending.clear();
    };
    worker = w;
    return w;
  } catch {
    workerUnavailable = true;
    return null;
  }
}

function sendToWorker<T>(req: ParseWorkerRequest): Promise<T> {
  const w = getWorker();
  if (!w) return Promise.reject(new Error('Worker unavailable'));
  return new Promise<T>((resolve, reject) => {
    pending.set(req.id, { resolve: resolve as (v: unknown) => void, reject });
    w.postMessage(req);
  });
}

export interface ParseOutputParams {
  engine: EngineId;
  outputPath?: string;
  outputText?: string;
  extraText?: string;
  inputMolecule: Molecule;
  workDir?: string;
  cubes?: CubeMetadata[];
}

/**
 * Parses engine output in a dedicated background worker so multi-MB logs never block
 * HTTP requests or SSE ticks. Falls back to inline parsing if workers are unavailable.
 */
export async function parseOutputInWorker(params: ParseOutputParams): Promise<ParsedResults> {
  const id = nextId++;
  try {
    return await sendToWorker<ParsedResults>({ kind: 'parseOutput', id, ...params });
  } catch {
    // Inline fallback when workers cannot be created
    let fullOutput = params.outputText ?? '';
    if (params.outputPath) {
      const fileText = await fs.promises.readFile(params.outputPath, 'utf8');
      fullOutput = params.extraText?.trim()
        ? `${fileText}\n\n--- Process Output ---\n${params.extraText}`
        : fileText;
    }
    return parseEngineOutput(params.engine, fullOutput, params.inputMolecule, params.workDir, params.cubes ?? []);
  }
}

/** Builds `<file>.f32cache` off-thread in the shared parse worker (with inline fallback). */
export async function buildCubeF32CacheInWorker(cubePath: string, cachePath: string): Promise<string> {
  const id = nextId++;
  try {
    return await sendToWorker<string>({ kind: 'parseCubeF32', id, cubePath, cachePath });
  } catch {
    return buildCubeF32CacheSync(cubePath, cachePath);
  }
}
