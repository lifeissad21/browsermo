import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Atom, JobRecord, NormalMode, TrajectoryFrame } from '../../shared/types.js';
import { NativeJobQueue } from '../../bridge/queue.js';

function makeAtoms(n: number): Atom[] {
  return Array.from({ length: n }, (_, i) => ({
    element: i % 3 === 0 ? 'C' : i % 3 === 1 ? 'H' : 'N',
    x: (i % 10) * 1.4,
    y: Math.floor(i / 10) * 1.4,
    z: (i % 5) * 0.5,
  }));
}

function makeHeavyJob(id: string): JobRecord {
  const atoms = makeAtoms(100);
  const trajectory: TrajectoryFrame[] = Array.from({ length: 50 }, (_, step) => ({
    step,
    energyHartree: -1200.5 - step * 0.001,
    atoms,
  }));
  const disp: [number, number, number][] = Array.from({ length: 100 }, () => [0.01, -0.02, 0.03]);
  const normalModes: NormalMode[] = Array.from({ length: 294 }, (_, index) => ({
    index: index + 1,
    frequencyCm1: 100 + index * 10,
    irIntensity: 12.5,
    displacements: disp,
  }));
  const now = new Date().toISOString();
  return {
    id,
    name: `Heavy Job ${id}`,
    engine: 'psi4',
    runtime: 'native-bridge',
    task: 'opt_freq',
    status: 'completed',
    createdAt: now,
    startedAt: now,
    finishedAt: now,
    inputMolecule: { title: 'BigMol', atoms, charge: 0, multiplicity: 1 },
    inputText: 'molecule {}',
    outputLog: 'SCF iter 1\n'.repeat(1200),
    configSummary: 'B3LYP/6-31G(d) · opt_freq',
    results: {
      normalTermination: true,
      energies: { 'Total Energy': { value: -1200.55, unit: 'Hartree' } },
      dipoleDebye: { x: 0.1, y: 0.2, z: 1.5, total: 1.52 },
      finalMolecule: { title: 'BigMol', atoms, charge: 0, multiplicity: 1 },
      trajectory,
      normalModes,
      imaginaryCount: 0,
      wallTimeSec: 120.5,
    },
  };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-item1-'));
try {
  // Seed 30 heavy jobs on disk
  for (let i = 0; i < 30; i++) {
    const id = `job-${String(i).padStart(2, '0')}`;
    const dir = path.join(tmpRoot, id);
    fs.mkdirSync(dir, { recursive: true });
    const rec = makeHeavyJob(id);
    rec.workDir = dir;
    fs.writeFileSync(path.join(dir, 'raw.log'), rec.outputLog, 'utf8');
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ ...rec, outputLog: rec.outputLog.slice(-8192) }), 'utf8');
  }

  const queue = new NativeJobQueue(tmpRoot);
  if ('ready' in queue && queue.ready instanceof Promise) {
    await (queue as unknown as { ready: Promise<void> }).ready;
  }

  const listJson = JSON.stringify({ jobs: queue.listJobs() });
  const t0 = performance.now();
  JSON.parse(listJson);
  const parseMs = performance.now() - t0;

  // Measure SSE payload per progress tick for a 3,000-atom running job
  const bigAtoms = makeAtoms(3000);
  const tickSizes: number[] = [];
  queue.subscribe((ev) => {
    tickSizes.push(Buffer.byteLength(`data: ${JSON.stringify(ev)}\n\n`, 'utf8'));
  });
  // Simulate a running job record directly via internal emit if available
  const runningId = 'run-3k';
  const runDir = path.join(tmpRoot, runningId);
  fs.mkdirSync(runDir, { recursive: true });
  const runJob: JobRecord = {
    id: runningId,
    name: 'Big 3k Running',
    engine: 'psi4',
    runtime: 'native-bridge',
    task: 'energy',
    status: 'running',
    createdAt: new Date().toISOString(),
    inputMolecule: { title: '3k', atoms: bigAtoms, charge: 0, multiplicity: 1 },
    inputText: 'molecule {}',
    outputLog: '@DF-RKS iter   5:   -9000.123456\n'.repeat(400),
    workDir: runDir,
    configSummary: 'B3LYP/6-31G(d) · energy',
  };
  (queue as unknown as { jobs: Map<string, JobRecord> }).jobs.set(runningId, runJob);
  (queue as unknown as { emit: (j: JobRecord, persist?: boolean) => void }).emit(runJob, false);

  console.log(`30-job /api/jobs bytes: ${Buffer.byteLength(listJson, 'utf8')} (${(Buffer.byteLength(listJson, 'utf8') / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`30-job JSON.parse ms:   ${parseMs.toFixed(2)} ms`);
  console.log(`SSE progress tick bytes (3k atoms): ${tickSizes[0] ?? 0} bytes`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
