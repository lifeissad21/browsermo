import {
  decodeCubeF32Binary,
  extractIsosurface,
  extractIsosurfaceMesh,
  parseCubeFile,
  type IsosurfaceMesh,
  type VolumetricCube,
} from './cubeParser';
import { huckelDensityCube, huckelOrbitalCube, type HuckelResult } from './huckel';
import type { Molecule } from '../../shared/types';

/**
 * Runs marching-tetrahedra isosurface extraction off the main thread.
 * Each cube's voxel data is sent to the worker once; later requests for the
 * same cube (e.g. dragging the iso slider) only send the iso values.
 */

type WorkerReply = {
  reqId: number;
  results?: Float32Array[];
  meshes?: (IsosurfaceMesh & { colorRange?: number })[];
  cube?: VolumetricCube;
  error?: string;
};
type Pending = { resolve: (r: WorkerReply) => void; reject: (e: Error) => void };

let worker: Worker | null = null;
let workerFailed = false;
let nextReqId = 1;
let nextCubeId = 1;
const cubeIds = new WeakMap<VolumetricCube, number>();
const pending = new Map<number, Pending>();

function getWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  if (worker) return worker;
  try {
    worker = new Worker(new URL('./isosurface.worker.ts', import.meta.url), { type: 'module' });
  } catch {
    workerFailed = true;
    return null;
  }
  worker.onmessage = (e: MessageEvent<WorkerReply>) => {
    const p = pending.get(e.data.reqId);
    if (!p) return;
    pending.delete(e.data.reqId);
    if (e.data.error) p.reject(new Error(e.data.error));
    else p.resolve(e.data);
  };
  worker.onerror = () => {
    workerFailed = true;
    worker?.terminate();
    worker = null;
    for (const p of pending.values()) p.reject(new Error('isosurface worker crashed'));
    pending.clear();
  };
  return worker;
}

function extractSync(cube: VolumetricCube, isos: number[], stride: number): Float32Array[] {
  return isos.map((iso) => extractIsosurface(cube, iso, stride));
}

export async function extractIsosurfaces(
  cube: VolumetricCube,
  isos: number[],
  stride: number,
): Promise<Float32Array[]> {
  const w = getWorker();
  if (!w) return extractSync(cube, isos, stride);

  let cubeId = cubeIds.get(cube);
  if (!cubeId) {
    cubeId = nextCubeId++;
    cubeIds.set(cube, cubeId);
    w.postMessage({ type: 'cube', id: cubeId, cube });
  }

  try {
    let reply: WorkerReply;
    try {
      reply = await request(w, { type: 'extract', cubeId, isos, stride });
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'NOT_LOADED') throw err;
      // The worker evicted this grid; send it again and retry once
      w.postMessage({ type: 'cube', id: cubeId, cube });
      reply = await request(w, { type: 'extract', cubeId, isos, stride });
    }
    return reply.results ?? [];
  } catch {
    return extractSync(cube, isos, stride);
  }
}

function ensureCubeSent(w: Worker, cube: VolumetricCube): number {
  let id = cubeIds.get(cube);
  if (!id) {
    id = nextCubeId++;
    cubeIds.set(cube, id);
    w.postMessage({ type: 'cube', id, cube });
  }
  return id;
}

/**
 * Smooth-shaded isosurface meshes (gradient normals), optionally coloured by a second cube
 * mapped onto the surface (ESP on total density). Runs in the worker with a main-thread fallback.
 */
export async function extractIsosurfaceMeshes(
  cube: VolumetricCube,
  isos: number[],
  stride: number,
  colorCube?: VolumetricCube | null,
  colorRange?: number,
): Promise<(IsosurfaceMesh & { colorRange?: number })[]> {
  const sync = () => isos.map((iso) => extractIsosurfaceMesh(cube, iso, stride, colorCube ?? undefined, colorRange));
  const w = getWorker();
  if (!w) return sync();
  const send = () => {
    const cubeId = ensureCubeSent(w, cube);
    const colorCubeId = colorCube ? ensureCubeSent(w, colorCube) : undefined;
    return request(w, { type: 'mesh', cubeId, colorCubeId, isos, stride, colorRange });
  };
  try {
    let reply: WorkerReply;
    try {
      reply = await send();
    } catch (err) {
      if (!(err instanceof Error) || err.message !== 'NOT_LOADED') throw err;
      // Evicted: forget the ids so both grids are resent
      cubeIds.delete(cube);
      if (colorCube) cubeIds.delete(colorCube);
      reply = await send();
    }
    return reply.meshes ?? [];
  } catch {
    return sync();
  }
}

function request(w: Worker, msg: Record<string, unknown>): Promise<WorkerReply> {
  const reqId = nextReqId++;
  return new Promise<WorkerReply>((resolve, reject) => {
    pending.set(reqId, { resolve, reject });
    w.postMessage({ ...msg, reqId });
  });
}

/**
 * Parses a Gaussian .cube file off the main thread. The worker keeps the parsed grid,
 * so the first isosurface request for this cube doesn't need to send the voxels back.
 */
export async function parseCubeOffThread(text: string): Promise<VolumetricCube> {
  const w = getWorker();
  if (!w) return parseCubeFile(text);
  return parseInWorker(w, { text }, () => parseCubeFile(text));
}

/**
 * Downloads and parses a cube file entirely inside the worker, so the main thread never
 * holds or copies the raw text.
 */
export async function loadCubeOffThread(url: string, headers: Record<string, string>): Promise<VolumetricCube> {
  const absUrl = new URL(url, globalThis.location?.href).href;
  const w = getWorker();
  const fallback = async () => {
    const f32Url = `${absUrl}${absUrl.includes('?') ? '&' : '?'}format=f32`;
    try {
      const binRes = await fetch(f32Url, { headers });
      if (binRes.ok && binRes.headers.get('content-type')?.includes('application/octet-stream')) {
        return decodeCubeF32Binary(await binRes.arrayBuffer());
      }
    } catch {
      // Fall back to ASCII text
    }
    const res = await fetch(absUrl, { headers });
    if (!res.ok) throw new Error(`Failed to fetch cube file (HTTP ${res.status})`);
    return parseCubeFile(await res.text());
  };
  if (!w) return fallback();
  return parseInWorker(w, { url: absUrl, headers }, fallback);
}

async function parseInWorker(
  w: Worker,
  source: { text?: string; url?: string; headers?: Record<string, string> },
  fallback: () => VolumetricCube | Promise<VolumetricCube>,
): Promise<VolumetricCube> {
  const cubeId = nextCubeId++;
  try {
    const reply = await request(w, { type: 'parse', cubeId, ...source });
    if (!reply.cube) throw new Error('no cube returned');
    cubeIds.set(reply.cube, cubeId);
    return reply.cube;
  } catch (err) {
    // Fall back to the main thread if the worker died (also surfaces genuine errors)
    if (workerFailed) return fallback();
    throw err;
  }
}

/** Evaluates an Extended Hückel MO or valence density grid in the isosurface worker. */
export async function computeHuckelCubeOffThread(
  result: HuckelResult,
  kind: 'orbital' | 'density',
  molecule: Molecule,
  orbitalIndex?: number,
  spacing = 0.25,
): Promise<VolumetricCube> {
  const sync = () =>
    kind === 'density'
      ? huckelDensityCube(result, molecule, spacing)
      : huckelOrbitalCube(result, orbitalIndex ?? 0, molecule, spacing);
  const w = getWorker();
  if (!w) return sync();
  const cubeId = nextCubeId++;
  try {
    const reply = await request(w, { type: 'huckel', cubeId, kind, result, orbitalIndex, molecule, spacing });
    if (!reply.cube) throw new Error('no cube returned');
    cubeIds.set(reply.cube, cubeId);
    return reply.cube;
  } catch {
    return sync();
  }
}
