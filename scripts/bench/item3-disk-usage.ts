import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NativeJobQueue } from '../../bridge/queue.js';

function dirBytes(dir: string): number {
  let total = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += dirBytes(full);
    else if (e.isFile()) total += fs.statSync(full).size;
  }
  return total;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-item3-'));
const fakeBin = path.join(tmpRoot, 'fake-psi4.sh');
// Fake PSI4 script writes a 20 MB output.out and exits cleanly
fs.writeFileSync(
  fakeBin,
  `#!/bin/sh
head -c 20971520 /dev/zero | tr '\\0' 'A' > output.out
printf '\\n    Total Energy = -76.00000000\\n*** Psi4 exiting successfully. Buy a developer a beer!\\n' >> output.out
`,
  { mode: 0o755 },
);

try {
  const queue = new NativeJobQueue(path.join(tmpRoot, 'jobs'));
  queue.updateConfig({ customPaths: { psi4: fakeBin } });

  const donePromise = new Promise<string>((resolve) => {
    queue.subscribe((ev) => {
      if (ev.type === 'job' && (ev.job.status === 'completed' || ev.job.status === 'failed')) {
        resolve(ev.job.id);
      }
    });
  });

  const job = queue.submit({
    name: '20MB Output Test',
    engine: 'psi4',
    task: 'energy',
    molecule: {
      title: 'Water',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'O', x: 0, y: 0, z: 0 },
        { element: 'H', x: 0.75, y: 0.58, z: 0 },
        { element: 'H', x: -0.75, y: 0.58, z: 0 },
      ],
    },
  });

  await donePromise;
  // Wait briefly for any async persist chain
  const full = await queue.getJob(job.id);
  const bytes = dirBytes(job.workDir!);
  console.log(`Job dir disk bytes (20 MB output): ${bytes} (${(bytes / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`Reassembled outputLog length: ${full?.outputLog.length ?? 0} chars | has raw.log: ${fs.existsSync(path.join(job.workDir!, 'raw.log'))}`);
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
process.exit(0);
