import { extractIsosurfaceMesh, type VolumetricCube } from '../../src/chemistry/cubeParser.js';

const N = 80;
const values = new Float32Array(N * N * N);
const espValues = new Float32Array(N * N * N);
const half = N / 2;
for (let ix = 0; ix < N; ix++) {
  const x = (ix - half) * 0.12;
  for (let iy = 0; iy < N; iy++) {
    const y = (iy - half) * 0.12;
    for (let iz = 0; iz < N; iz++) {
      const z = (iz - half) * 0.12;
      const r2 = x * x + y * y + z * z;
      const idx = (ix * N + iy) * N + iz;
      // p-orbital-like two-lobe function
      values[idx] = z * Math.exp(-0.35 * r2);
      espValues[idx] = (x - 0.5 * y) / (1 + r2);
    }
  }
}

const cube: VolumetricCube = {
  comment1: 'HOMO',
  comment2: 'synthetic',
  origin: [-half * 0.12, -half * 0.12, -half * 0.12],
  dims: [N, N, N],
  axes: [
    [0.12, 0, 0],
    [0, 0.12, 0],
    [0, 0, 0.12],
  ],
  values,
  minVal: -1,
  maxVal: 1,
};

const espCube: VolumetricCube = { ...cube, values: espValues };

// Warmup
extractIsosurfaceMesh(cube, 0.03, 1, espCube);

const t0 = performance.now();
const mesh = extractIsosurfaceMesh(cube, 0.03, 1, espCube);
const ms = performance.now() - t0;

const vertCount = mesh.positions.length / 3;
const indexBytes = 'indices' in mesh && mesh.indices ? (mesh.indices as Uint32Array).byteLength : 0;
const transferBytes = mesh.positions.byteLength + mesh.normals.byteLength + (mesh.colors?.byteLength ?? 0) + indexBytes;

console.log(`extractIsosurfaceMesh (80^3 HOMO + ESP): ${ms.toFixed(2)} ms`);
console.log(`vertices: ${vertCount}, indices: ${indexBytes / 4}, transfer: ${(transferBytes / 1024).toFixed(1)} KB`);
