import { extractLiveProgress } from '../../bridge/queue.js';

const chunk = '  @DF-RKS iter   7:   -76.4089123456    -1.23e-05   2.34e-06 DIIS\n';
const log = chunk.repeat(200); // ~13 KB
const incrementalChunk = chunk.repeat(9); // ~576 bytes (512B overlap + new line)

// Warmup
for (let i = 0; i < 200; i++) {
  extractLiveProgress('psi4', log);
  extractLiveProgress('psi4', incrementalChunk, 'SCF iter 6');
}

const t0 = performance.now();
let last: string | undefined;
for (let i = 0; i < 10_000; i++) {
  last = extractLiveProgress('psi4', log);
}
const fullMs = performance.now() - t0;

const t1 = performance.now();
let lastInc: string | undefined;
for (let i = 0; i < 10_000; i++) {
  lastInc = extractLiveProgress('psi4', incrementalChunk, lastInc);
}
const incMs = performance.now() - t1;

console.log(`extractLiveProgress x10,000 (full 8 KB tail):     ${fullMs.toFixed(2)} ms | "${last}"`);
console.log(`extractLiveProgress x10,000 (incremental 576 B):  ${incMs.toFixed(2)} ms | "${lastInc}"`);
