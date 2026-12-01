/// <reference lib="webworker" />
import {
  decodeCubeF32Binary,
  extractIsosurface,
  extractIsosurfaceMesh,
  parseCubeFile,
  type VolumetricCube,
} from './cubeParser';
import { huckelDensityCube, huckelOrbitalCube, type HuckelResult } from './huckel';
import type { Molecule } from '../../shared/types';

type InMsg =
  | { type: 'cube'; id: number; cube: VolumetricCube }
  | { type: 'parse'; reqId: number; cubeId: number; text?: string; url?: string; headers?: Record<string, string> }
  | {
      type: 'huckel';
      reqId: number;
      cubeId: number;
      kind: 'orbital' | 'density';
      result: HuckelResult;
      orbitalIndex?: number;
      molecule: Molecule;
      spacing?: number;
    }
  | { type: 'extract'; reqId: number; cubeId: number; isos: number[]; stride: number }
  | { type: 'mesh'; reqId: number; cubeId: number; isos: number[]; stride: number; colorCubeId?: number; colorRange?: number };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

// A few recently used grids stay resident so switching between orbitals (HOMO <-> LUMO)
// doesn't resend voxels. If a cube was evicted, the client gets NOT_LOADED and resends it.
const MAX_CUBES = 4;
const cubes = new Map<number, VolumetricCube>();
function remember(id: number, cube: VolumetricCube) {
  cubes.delete(id);
  cubes.set(id, cube);
  while (cubes.size > MAX_CUBES) cubes.delete(cubes.keys().next().value as number);
}

async function handleParse(msg: Extract<InMsg, { type: 'parse' }>) {
  try {
    let cube: VolumetricCube | undefined;
    if (msg.text === undefined && msg.url) {
      // Try pre-parsed binary Float32 cube first (several times faster & smaller than ASCII text)
      const f32Url = `${msg.url}${msg.url.includes('?') ? '&' : '?'}format=f32`;
      try {
        const binRes = await fetch(f32Url, { headers: msg.headers });
        if (binRes.ok && binRes.headers.get('content-type')?.includes('application/octet-stream')) {
          cube = decodeCubeF32Binary(await binRes.arrayBuffer());
        }
      } catch {
        // Fall back to ASCII cube text
      }
      if (!cube) {
        const res = await fetch(msg.url, { headers: msg.headers });
        if (!res.ok) throw new Error(`Failed to fetch cube file (HTTP ${res.status})`);
        cube = parseCubeFile(await res.text());
      }
    } else if (msg.text !== undefined) {
      cube = parseCubeFile(msg.text);
    } else {
      throw new Error('No cube data');
    }
    remember(msg.cubeId, cube);
    // Keep our copy for isosurface requests; transfer a clone of the voxels to the main thread
    const values = cube.values.slice();
    ctx.postMessage({ reqId: msg.reqId, cube: { ...cube, values } }, [values.buffer]);
  } catch (err) {
    ctx.postMessage({ reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
  }
}

ctx.onmessage = (e: MessageEvent<InMsg>) => {
  const msg = e.data;
  if (msg.type === 'cube') {
    remember(msg.id, msg.cube);
    return;
  }
  if (msg.type === 'parse') {
    void handleParse(msg);
    return;
  }
  if (msg.type === 'huckel') {
    try {
      const cube =
        msg.kind === 'density'
          ? huckelDensityCube(msg.result, msg.molecule, msg.spacing ?? 0.25)
          : huckelOrbitalCube(msg.result, msg.orbitalIndex ?? 0, msg.molecule, msg.spacing ?? 0.25);
      remember(msg.cubeId, cube);
      const values = cube.values.slice();
      ctx.postMessage({ reqId: msg.reqId, cube: { ...cube, values } }, [values.buffer]);
    } catch (err) {
      ctx.postMessage({ reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  const cube = cubes.get(msg.cubeId);
  const colorCube = msg.type === 'mesh' && msg.colorCubeId !== undefined ? cubes.get(msg.colorCubeId) : undefined;
  if (!cube || (msg.type === 'mesh' && msg.colorCubeId !== undefined && !colorCube)) {
    ctx.postMessage({ reqId: msg.reqId, error: 'NOT_LOADED' });
    return;
  }
  remember(msg.cubeId, cube);
  if (msg.type === 'mesh') {
    try {
      const meshes = msg.isos.map((iso) => extractIsosurfaceMesh(cube, iso, msg.stride, colorCube, msg.colorRange));
      const transfer: ArrayBuffer[] = [];
      for (const m of meshes) {
        transfer.push(m.positions.buffer as ArrayBuffer, m.normals.buffer as ArrayBuffer);
        if (m.colors) transfer.push(m.colors.buffer as ArrayBuffer);
        if (m.indices) transfer.push(m.indices.buffer as ArrayBuffer);
      }
      ctx.postMessage({ reqId: msg.reqId, meshes }, transfer);
    } catch (err) {
      ctx.postMessage({ reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }
  try {
    const results = msg.isos.map((iso) => extractIsosurface(cube, iso, msg.stride));
    ctx.postMessage({ reqId: msg.reqId, results }, results.map((r) => r.buffer));
  } catch (err) {
    ctx.postMessage({ reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) });
  }
};
