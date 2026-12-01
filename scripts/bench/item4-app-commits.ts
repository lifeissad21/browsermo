import { jobStore } from '../../src/services/jobStore.js';
import type { JobRecord } from '../../shared/types.js';

const baseJob = (id: string, status: JobRecord['status']): JobRecord => ({
  id,
  name: `Job ${id}`,
  engine: 'psi4',
  runtime: 'native-bridge',
  task: 'energy',
  status,
  createdAt: new Date().toISOString(),
  inputMolecule: { title: 'Water', atoms: [], charge: 0, multiplicity: 1 },
  inputText: '',
  outputLog: '',
  configSummary: 'B3LYP/6-31G(d) · energy',
});

// Seed 20 jobs, one running
const jobs = Array.from({ length: 20 }, (_, i) => baseJob(`j-${i}`, i === 0 ? 'running' : 'completed'));
jobStore.setNativeSnapshot(jobs);

let appStructuralNotifies = 0;
let appCountNotifies = 0;
let runningJobNotifies = 0;
let idleJobNotifies = 0;
let listNotifies = 0;

const u1 = jobStore.subscribeJobStructural('j-0', () => appStructuralNotifies++);
const u2 = jobStore.subscribeCount(() => appCountNotifies++);
const u3 = jobStore.subscribeJob('j-0', () => runningJobNotifies++);
const u4 = jobStore.subscribeJob('j-1', () => idleJobNotifies++);
const u5 = jobStore.subscribe(() => listNotifies++);

// Simulate 10 s of progress ticks at 750 ms interval (13 ticks)
const prevIdleRef = jobStore.getJobById('j-1');
for (let t = 1; t <= 13; t++) {
  jobStore.patchNativeProgress({
    type: 'progress',
    id: 'j-0',
    status: 'running',
    progressText: `SCF iter ${t}: E = -76.40${t}`,
    logTail: `@DF-RKS iter ${t}: -76.40${t}\n`,
  });
}
const idleRefUnchanged = jobStore.getJobById('j-1') === prevIdleRef;

u1(); u2(); u3(); u4(); u5();

console.log(`During 13 progress ticks (10 s run):`);
console.log(`  App commits (structural + count):  ${appStructuralNotifies + appCountNotifies} (was 13 before external jobStore)`);
console.log(`  Running JobRow + Results notifies: ${runningJobNotifies}`);
console.log(`  Idle JobRow notifies:              ${idleJobNotifies} (object ref unchanged: ${idleRefUnchanged})`);
console.log(`  JobListPane notifies:              ${listNotifies} (only 1 of 20 memoised JobRows changes ref)`);
