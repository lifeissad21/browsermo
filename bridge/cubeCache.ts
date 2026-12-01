import fs from 'node:fs';
import { parseCubeFile } from '../src/chemistry/cubeParser.js';

/** Writes `<cube>.f32cache` atomically: 4-byte LE JSON header length + JSON header + raw Float32 bytes. */
export function buildCubeF32CacheSync(cubePath: string, cachePath: string): string {
  const text = fs.readFileSync(cubePath, 'utf8');
  const cube = parseCubeFile(text);
  const headerJson = JSON.stringify({
    comment1: cube.comment1,
    comment2: cube.comment2,
    origin: cube.origin,
    dims: cube.dims,
    axes: cube.axes,
    minVal: cube.minVal,
    maxVal: cube.maxVal,
  });
  const headerBytes = Buffer.from(headerJson, 'utf8');
  // Pad header to 4-byte alignment so Float32Array can be constructed as a zero-copy view
  const pad = (4 - (headerBytes.length & 3)) & 3;
  const paddedHeaderLen = headerBytes.length + pad;
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32LE(paddedHeaderLen, 0);
  const padBuf = pad > 0 ? Buffer.alloc(pad, 0x20) : Buffer.alloc(0);
  const valBytes = Buffer.from(cube.values.buffer, cube.values.byteOffset, cube.values.byteLength);

  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, lenBuf);
    fs.writeSync(fd, headerBytes);
    if (pad > 0) fs.writeSync(fd, padBuf);
    fs.writeSync(fd, valBytes);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, cachePath);
  return cachePath;
}
