import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEngineOutput } from '../../bridge/engines/registry.js';
import type { Molecule } from '../../shared/types.js';

const WATER: Molecule = {
  title: 'Water',
  charge: 0,
  multiplicity: 1,
  atoms: [
    { element: 'O', x: 0, y: 0, z: 0 },
    { element: 'H', x: 0.757, y: 0.586, z: 0 },
    { element: 'H', x: -0.757, y: 0.586, z: 0 },
  ],
};

const sample = fs.readFileSync(path.resolve(import.meta.dir, '../../tests/fixtures/gaussian_sample.log'), 'utf8');
const repeats = Math.ceil((50 * 1024 * 1024) / sample.length);
const bigLog = sample.repeat(repeats);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-item2-'));
const outPath = path.join(tmpDir, 'gaussian.log');
fs.writeFileSync(outPath, bigLog, 'utf8');

try {
  // Measure max event-loop stall (equivalent to /api/health latency) during inline sync parse
  let maxLag = 0;
  let lastTick = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = now - lastTick - 10;
    if (lag > maxLag) maxLag = lag;
    lastTick = now;
  }, 10);

  await new Promise((r) => setTimeout(r, 30));
  const t0 = performance.now();
  const raw = fs.readFileSync(outPath, 'utf8');
  const inlineRes = parseEngineOutput('gaussian', raw, WATER, tmpDir);
  const inlineMs = performance.now() - t0;
  await new Promise((r) => setTimeout(r, 30));
  clearInterval(timer);

  console.log(`Inline 50 MB parse: ${inlineMs.toFixed(1)} ms | max event-loop stall: ${maxLag.toFixed(1)} ms | modes: ${inlineRes.normalModes?.length ?? 0}`);

  // If bridge/parseWorker.ts exists, also benchmark worker parse + deep-equality
  const workerFile = path.resolve(import.meta.dir, '../../bridge/parseWorker.ts');
  if (fs.existsSync(workerFile)) {
    const { parseOutputInWorker } = await import('../../bridge/parseWorkerClient.js');
    let maxWorkerLag = 0;
    let lastW = performance.now();
    const wTimer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastW - 10;
      if (lag > maxWorkerLag) maxWorkerLag = lag;
      lastW = now;
    }, 10);

    await new Promise((r) => setTimeout(r, 30));
    const tw0 = performance.now();
    const workerRes = await parseOutputInWorker({
      engine: 'gaussian',
      outputPath: outPath,
      inputMolecule: WATER,
      workDir: tmpDir,
    });
    const workerMs = performance.now() - tw0;
    await new Promise((r) => setTimeout(r, 30));
    clearInterval(wTimer);

    const equal = JSON.stringify(workerRes) === JSON.stringify(inlineRes);
    console.log(`Worker 50 MB parse: ${workerMs.toFixed(1)} ms | max event-loop stall: ${maxWorkerLag.toFixed(1)} ms | deepEqual: ${equal}`);
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
process.exit(0);
