import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildCubeF32CacheSync } from '../../bridge/cubeCache.js';
import { decodeCubeF32Binary, parseCubeFile } from '../../src/chemistry/cubeParser.js';

// Generate a ~40 MB ASCII cube (~150^3 = 3,375,000 points)
const N = 150;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-item5-'));
const cubePath = path.join(tmpDir, 'homo.cube');
const cachePath = `${cubePath}.f32cache`;

try {
  const header = `HOMO\nSynthetic 150^3\n1 0.0 0.0 0.0\n${N} 0.1 0.0 0.0\n${N} 0.0 0.1 0.0\n${N} 0.0 0.0 0.1\n6 6.0 0.0 0.0 0.0\n`;
  const lines: string[] = [header];
  const row = new Array<string>(6);
  let r = 0;
  const total = N * N * N;
  for (let i = 0; i < total; i++) {
    row[r++] = (((i % 1000) - 500) * 1.2345e-4).toExponential(5);
    if (r === 6) {
      lines.push(row.join(' ') + '\n');
      r = 0;
    }
  }
  if (r > 0) lines.push(row.slice(0, r).join(' ') + '\n');
  const asciiText = lines.join('');
  fs.writeFileSync(cubePath, asciiText, 'utf8');

  // Baseline: read ASCII text + parse
  const tAscii0 = performance.now();
  const textRead = fs.readFileSync(cubePath, 'utf8');
  const asciiCube = parseCubeFile(textRead);
  const asciiMs = performance.now() - tAscii0;
  const asciiBytes = Buffer.byteLength(asciiText, 'utf8');
  const asciiGz = zlib.gzipSync(asciiText, { level: 1 }).length;

  // Cold .f32cache: build cache + read + decode
  const tCold0 = performance.now();
  buildCubeF32CacheSync(cubePath, cachePath);
  const coldBuf = fs.readFileSync(cachePath);
  const coldCube = decodeCubeF32Binary(coldBuf.buffer.slice(coldBuf.byteOffset, coldBuf.byteOffset + coldBuf.byteLength));
  const coldMs = performance.now() - tCold0;

  // Warm .f32cache: read + zero-copy decode
  const tWarm0 = performance.now();
  const warmBuf = fs.readFileSync(cachePath);
  const warmCube = decodeCubeF32Binary(warmBuf.buffer.slice(warmBuf.byteOffset, warmBuf.byteOffset + warmBuf.byteLength));
  const warmMs = performance.now() - tWarm0;
  const f32Bytes = warmBuf.byteLength;
  const f32Gz = zlib.gzipSync(warmBuf, { level: 1 }).length;

  const exactMatch =
    warmCube.values.length === asciiCube.values.length &&
    warmCube.values[0] === asciiCube.values[0] &&
    warmCube.values[total - 1] === asciiCube.values[total - 1] &&
    coldCube.minVal === asciiCube.minVal;

  console.log(`ASCII 150^3 cube: ${(asciiBytes / 1024 / 1024).toFixed(2)} MB raw (${(asciiGz / 1024 / 1024).toFixed(2)} MB gz) | parse: ${asciiMs.toFixed(1)} ms`);
  console.log(`F32 cache cold:   ${(f32Bytes / 1024 / 1024).toFixed(2)} MB raw (${(f32Gz / 1024 / 1024).toFixed(2)} MB gz) | build+decode: ${coldMs.toFixed(1)} ms`);
  console.log(`F32 cache warm:   ${(f32Bytes / 1024 / 1024).toFixed(2)} MB raw (${(f32Gz / 1024 / 1024).toFixed(2)} MB gz) | decode: ${warmMs.toFixed(1)} ms | match: ${exactMatch}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
