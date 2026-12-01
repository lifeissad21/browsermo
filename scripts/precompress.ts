import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DIST_ROOT = path.resolve(import.meta.dir, '../dist');
const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.wasm', '.json', '.svg']);
const MIN_BYTES = 1024;

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && COMPRESSIBLE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const t0 = performance.now();
const files = walk(DIST_ROOT);
let count = 0;
let rawTotal = 0;
let brTotal = 0;
let gzTotal = 0;

for (const file of files) {
  const raw = fs.readFileSync(file);
  if (raw.length < MIN_BYTES) continue;
  const br = zlib.brotliCompressSync(raw, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  const gz = zlib.gzipSync(raw, { level: 9 });
  fs.writeFileSync(`${file}.br`, br);
  fs.writeFileSync(`${file}.gz`, gz);
  count++;
  rawTotal += raw.length;
  brTotal += br.length;
  gzTotal += gz.length;
}

console.log(
  `[precompress] ${count} assets compressed in ${((performance.now() - t0) / 1000).toFixed(2)}s ` +
    `(raw ${(rawTotal / 1024 / 1024).toFixed(2)} MB -> br ${(brTotal / 1024 / 1024).toFixed(2)} MB, gz ${(gzTotal / 1024 / 1024).toFixed(2)} MB)`,
);
