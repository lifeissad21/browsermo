const BOHR_TO_ANGSTROM = 0.529177210903;

// Precomputed 10^k table covering the entire Float32 normal + subnormal range (-45..+45)
// so parseCubeFile avoids calling Math.pow / ** on every grid point.
const POW10_OFFSET = 45;
const POW10 = new Float64Array(91);
for (let k = -POW10_OFFSET; k <= POW10_OFFSET; k++) {
  POW10[k + POW10_OFFSET] = 10 ** k;
}

export interface VolumetricCube {
  comment1: string;
  comment2: string;
  origin: [number, number, number];
  dims: [number, number, number];
  axes: [[number, number, number], [number, number, number], [number, number, number]];
  values: Float32Array;
  minVal: number;
  maxVal: number;
}

/**
 * Zero-split streaming volumetric cube parser.
 * Avoids creating millions of temporary JS strings on large 3D orbital grids.
 */
export function parseCubeFile(text: string): VolumetricCube {
  const len = text.length;
  let pos = 0;

  const readLine = (): string => {
    const start = pos;
    while (pos < len && text.charCodeAt(pos) !== 10) pos++;
    const end = pos > start && text.charCodeAt(pos - 1) === 13 ? pos - 1 : pos;
    if (pos < len) pos++; // skip \n
    return text.slice(start, end);
  };

  const comment1 = readLine();
  const comment2 = readLine();
  const headerLine = readLine();
  const headerParts = headerLine.trim().split(/\s+/);
  if (headerParts.length < 4) throw new Error('Invalid Gaussian/PSI4 cube header.');

  const rawNAtoms = Number.parseInt(headerParts[0], 10);
  const nAtoms = Math.abs(rawNAtoms);
  const origin: [number, number, number] = [
    Number(headerParts[1]) * BOHR_TO_ANGSTROM,
    Number(headerParts[2]) * BOHR_TO_ANGSTROM,
    Number(headerParts[3]) * BOHR_TO_ANGSTROM,
  ];

  const dims: [number, number, number] = [0, 0, 0];
  const axes: [[number, number, number], [number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];

  for (let a = 0; a < 3; a++) {
    const p = readLine().trim().split(/\s+/);
    const n = Number.parseInt(p[0], 10);
    const scale = n < 0 ? 1.0 : BOHR_TO_ANGSTROM;
    dims[a] = Math.abs(n);
    axes[a] = [Number(p[1]) * scale, Number(p[2]) * scale, Number(p[3]) * scale];
  }

  // Skip atom lines (+ optional extra MO index header line if rawNAtoms < 0)
  const skipLines = nAtoms + (rawNAtoms < 0 ? 1 : 0);
  for (let i = 0; i < skipLines; i++) readLine();

  const totalPoints = dims[0] * dims[1] * dims[2];
  const values = new Float32Array(totalPoints);
  let idx = 0;
  let minVal = Infinity;
  let maxVal = -Infinity;

  // Fast char-code float parser: zero substring/regex/array allocation!
  while (pos < len && idx < totalPoints) {
    // Skip whitespace
    while (pos < len && text.charCodeAt(pos) <= 32) pos++;
    if (pos >= len) break;

    let sign = 1;
    let c = text.charCodeAt(pos);
    if (c === 45) {
      sign = -1;
      pos++;
    } else if (c === 43) {
      pos++;
    }

    let num = 0;
    let fracDigits = 0;
    while (pos < len) {
      c = text.charCodeAt(pos);
      if (c >= 48 && c <= 57) {
        if (num < 1e15) num = num * 10 + (c - 48);
        else fracDigits--; // extra integer digits beyond 15 sig figs increase scale by 10
        pos++;
      } else break;
    }

    if (pos < len && text.charCodeAt(pos) === 46) {
      pos++;
      while (pos < len) {
        c = text.charCodeAt(pos);
        if (c >= 48 && c <= 57) {
          if (num < 1e15) {
            num = num * 10 + (c - 48);
            fracDigits++;
          }
          pos++;
        } else break;
      }
    }

    let totalExp = -fracDigits;
    if (pos < len) {
      c = text.charCodeAt(pos);
      if (c === 101 || c === 69 || c === 100 || c === 68) {
        pos++;
        let expSign = 1;
        if (pos < len) {
          const sc = text.charCodeAt(pos);
          if (sc === 45) {
            expSign = -1;
            pos++;
          } else if (sc === 43) {
            pos++;
          }
        }
        let exp = 0;
        while (pos < len) {
          c = text.charCodeAt(pos);
          if (c >= 48 && c <= 57) {
            exp = exp * 10 + (c - 48);
            pos++;
          } else break;
        }
        totalExp += expSign * exp;
      }
    }

    if (totalExp !== 0 && num !== 0) {
      const idx10 = totalExp + POW10_OFFSET;
      num *= idx10 >= 0 && idx10 < POW10.length ? POW10[idx10] : 10 ** totalExp;
    }

    // Consume any trailing non-whitespace garbage if malformed
    while (pos < len && text.charCodeAt(pos) > 32) pos++;

    const v = sign * num;
    values[idx++] = v;
    if (v < minVal) minVal = v;
    if (v > maxVal) maxVal = v;
  }

  return { comment1, comment2, origin, dims, axes, values, minVal, maxVal };
}

/**
 * Decodes a binary `.f32cache` cube produced by the bridge:
 * 4-byte LE uint32 header length + UTF-8 JSON header (padded to 4 bytes) + raw Float32 voxels.
 */
export function decodeCubeF32Binary(buffer: ArrayBuffer): VolumetricCube {
  if (buffer.byteLength < 8) throw new Error('Invalid binary cube payload.');
  const view = new DataView(buffer);
  const headerLen = view.getUint32(0, true);
  const dataOffset = 4 + headerLen;
  if (dataOffset > buffer.byteLength) throw new Error('Corrupt binary cube header length.');
  const headerText = new TextDecoder('utf-8').decode(new Uint8Array(buffer, 4, headerLen));
  const meta = JSON.parse(headerText) as Omit<VolumetricCube, 'values'>;
  const values =
    (dataOffset & 3) === 0
      ? new Float32Array(buffer, dataOffset)
      : new Float32Array(buffer.slice(dataOffset));
  return { ...meta, values };
}

const TET_FLAT = new Uint8Array([
  0, 5, 1, 6,
  0, 1, 2, 6,
  0, 2, 3, 6,
  0, 3, 7, 6,
  0, 7, 4, 6,
  0, 4, 5, 6,
]);

/**
 * Zero-GC Marching Tetrahedra isosurface extractor using pre-allocated scratch buffers
 * and a geometrically-grown Float32Array vertex buffer.
 */
export function extractIsosurface(cube: VolumetricCube, isoValue: number, stride = 1): Float32Array {
  if (isoValue < cube.minVal || isoValue > cube.maxVal) return new Float32Array(0);
  const [nx, ny, nz] = cube.dims;
  const vals = cube.values;
  const step = Math.max(1, stride | 0);
  if (nx <= step || ny <= step || nz <= step) return new Float32Array(0);

  const ox = cube.origin[0], oy = cube.origin[1], oz = cube.origin[2];
  const ax0 = cube.axes[0][0], ax1 = cube.axes[0][1], ax2 = cube.axes[0][2];
  const ay0 = cube.axes[1][0], ay1 = cube.axes[1][1], ay2 = cube.axes[1][2];
  const az0 = cube.axes[2][0], az1 = cube.axes[2][1], az2 = cube.axes[2][2];

  // Reusable per-voxel scratch buffers (zero heap allocations inside loops)
  const cv = new Float32Array(8);
  const cx = new Float32Array(8);
  const cy = new Float32Array(8);
  const cz = new Float32Array(8);
  const inside = new Uint8Array(4);
  const outside = new Uint8Array(4);

  let cap = 16384 * 3;
  let out = new Float32Array(cap);
  let outLen = 0;

  const ensureCap = (extra: number) => {
    if (outLen + extra <= cap) return;
    while (cap < outLen + extra) cap *= 2;
    const grown = new Float32Array(cap);
    grown.set(out.subarray(0, outLen));
    out = grown;
  };

  const emitInterp = (a: number, b: number) => {
    const v1 = cv[a];
    const denom = cv[b] - v1;
    const t = Math.abs(denom) < 1e-12 ? 0.5 : (isoValue - v1) / denom;
    out[outLen++] = cx[a] + t * (cx[b] - cx[a]);
    out[outLen++] = cy[a] + t * (cy[b] - cy[a]);
    out[outLen++] = cz[a] + t * (cz[b] - cz[a]);
  };

  const yStride = nz;
  const xStride = ny * nz;
  const sx = step * ax0, sy = step * ax1, sz = step * ax2;
  const tx = step * ay0, ty = step * ay1, tz = step * ay2;
  const ux = step * az0, uy = step * az1, uz = step * az2;
  const xEnd = nx - step;
  const yEnd = ny - step;
  const zEnd = nz - step;

  for (let ix = 0; ix < xEnd; ix += step) {
    const baseX0 = ox + ix * ax0;
    const baseY0 = oy + ix * ax1;
    const baseZ0 = oz + ix * ax2;
    const xOff0 = ix * xStride;
    const xOff1 = (ix + step) * xStride;

    for (let iy = 0; iy < yEnd; iy += step) {
      const baseX1 = baseX0 + iy * ay0;
      const baseY1 = baseY0 + iy * ay1;
      const baseZ1 = baseZ0 + iy * ay2;
      const yOff0 = iy * yStride;
      const yOff1 = (iy + step) * yStride;
      const o00 = xOff0 + yOff0;
      const o10 = xOff1 + yOff0;
      const o11 = xOff1 + yOff1;
      const o01 = xOff0 + yOff1;

      // Slide the front 4 corners into the back 4 corners across iz: 4 loads per voxel instead of 8.
      let v0 = vals[o00];
      let v1 = vals[o10];
      let v2 = vals[o11];
      let v3 = vals[o01];
      let mBack =
        (v0 >= isoValue ? 1 : 0) |
        (v1 >= isoValue ? 2 : 0) |
        (v2 >= isoValue ? 4 : 0) |
        (v3 >= isoValue ? 8 : 0);

      for (let iz = 0; iz < zEnd; iz += step) {
        const iz1 = iz + step;
        const v4 = vals[o00 + iz1];
        const v5 = vals[o10 + iz1];
        const v6 = vals[o11 + iz1];
        const v7 = vals[o01 + iz1];
        const mFront =
          (v4 >= isoValue ? 1 : 0) |
          (v5 >= isoValue ? 2 : 0) |
          (v6 >= isoValue ? 4 : 0) |
          (v7 >= isoValue ? 8 : 0);

        const mask = mBack | (mFront << 4);
        if (mask !== 0 && mask !== 255) {
          cv[0] = v0; cv[1] = v1; cv[2] = v2; cv[3] = v3;
          cv[4] = v4; cv[5] = v5; cv[6] = v6; cv[7] = v7;

          const p0x = baseX1 + iz * az0;
          const p0y = baseY1 + iz * az1;
          const p0z = baseZ1 + iz * az2;

          cx[0] = p0x;            cy[0] = p0y;            cz[0] = p0z;
          cx[1] = p0x + sx;       cy[1] = p0y + sy;       cz[1] = p0z + sz;
          cx[2] = p0x + sx + tx;  cy[2] = p0y + sy + ty;  cz[2] = p0z + sz + tz;
          cx[3] = p0x + tx;       cy[3] = p0y + ty;       cz[3] = p0z + tz;
          cx[4] = p0x + ux;       cy[4] = p0y + uy;       cz[4] = p0z + uz;
          cx[5] = cx[1] + ux;     cy[5] = cy[1] + uy;     cz[5] = cz[1] + uz;
          cx[6] = cx[2] + ux;     cy[6] = cy[2] + uy;     cz[6] = cz[2] + uz;
          cx[7] = cx[3] + ux;     cy[7] = cy[3] + uy;     cz[7] = cz[3] + uz;

          ensureCap(108); // max 6 tets * 2 tris * 9 floats

          for (let t = 0; t < 24; t += 4) {
            let nIn = 0;
            let nOut = 0;
            for (let k = 0; k < 4; k++) {
              const vi = TET_FLAT[t + k];
              if (cv[vi] >= isoValue) inside[nIn++] = vi;
              else outside[nOut++] = vi;
            }
            if (nIn === 0 || nIn === 4) continue;

            if (nIn === 1) {
              const i0 = inside[0];
              emitInterp(i0, outside[0]);
              emitInterp(i0, outside[1]);
              emitInterp(i0, outside[2]);
            } else if (nIn === 3) {
              const o0 = outside[0];
              emitInterp(o0, inside[0]);
              emitInterp(o0, inside[2]);
              emitInterp(o0, inside[1]);
            } else {
              const i0 = inside[0], i1 = inside[1];
              const o0 = outside[0], o1 = outside[1];
              emitInterp(i0, o0);
              emitInterp(i0, o1);
              emitInterp(i1, o1);
              emitInterp(i0, o0);
              emitInterp(i1, o1);
              emitInterp(i1, o0);
            }
          }
        }

        v0 = v4;
        v1 = v5;
        v2 = v6;
        v3 = v7;
        mBack = mFront;
      }
    }
  }

  return out.subarray(0, outLen);
}

// Local corner grid offsets (dx, dy, dz) in {0, 1}^3 for corners 0..7
const CORNER_DX = new Uint8Array([0, 1, 1, 0, 0, 1, 1, 0]);
const CORNER_DY = new Uint8Array([0, 0, 1, 1, 0, 0, 1, 1]);
const CORNER_DZ = new Uint8Array([0, 0, 0, 0, 1, 1, 1, 1]);

/**
 * Indexed Marching Tetrahedra extractor that welds vertices shared across adjacent cells
 * and tetrahedra via canonical grid-edge keys `(lowerCornerVoxelIndex * 7) + edgeId`.
 * Reduces vertex count, normal/ESP work, worker transfer, and GPU memory by ~5-6x.
 */
export function extractIndexedIsosurface(
  cube: VolumetricCube,
  isoValue: number,
  stride = 1,
): { positions: Float32Array; indices: Uint32Array } {
  if (isoValue < cube.minVal || isoValue > cube.maxVal) {
    return { positions: new Float32Array(0), indices: new Uint32Array(0) };
  }
  const [nx, ny, nz] = cube.dims;
  const vals = cube.values;
  const step = Math.max(1, stride | 0);
  if (nx <= step || ny <= step || nz <= step) {
    return { positions: new Float32Array(0), indices: new Uint32Array(0) };
  }

  const ox = cube.origin[0], oy = cube.origin[1], oz = cube.origin[2];
  const ax0 = cube.axes[0][0], ax1 = cube.axes[0][1], ax2 = cube.axes[0][2];
  const ay0 = cube.axes[1][0], ay1 = cube.axes[1][1], ay2 = cube.axes[1][2];
  const az0 = cube.axes[2][0], az1 = cube.axes[2][1], az2 = cube.axes[2][2];

  const cv = new Float32Array(8);
  const cx = new Float32Array(8);
  const cy = new Float32Array(8);
  const cz = new Float32Array(8);
  const cVoxel = new Int32Array(8);
  const inside = new Uint8Array(4);
  const outside = new Uint8Array(4);

  let posCap = 8192 * 3;
  let posOut = new Float32Array(posCap);
  let vertCount = 0;

  let idxCap = 32768;
  let idxOut = new Uint32Array(idxCap);
  let idxLen = 0;

  // Open-addressed hash table: edgeKey -> vertex index (empty key = -1)
  let htCap = 16384;
  let htMask = htCap - 1;
  let htKeys = new Int32Array(htCap);
  let htVals = new Int32Array(htCap);
  htKeys.fill(-1);
  let htSize = 0;

  const rehash = () => {
    const oldKeys = htKeys;
    const oldVals = htVals;
    htCap <<= 1;
    htMask = htCap - 1;
    htKeys = new Int32Array(htCap);
    htVals = new Int32Array(htCap);
    htKeys.fill(-1);
    for (let i = 0; i < oldKeys.length; i++) {
      const k = oldKeys[i];
      if (k === -1) continue;
      let slot = Math.imul(k, 2654435761) & htMask;
      while (htKeys[slot] !== -1) slot = (slot + 1) & htMask;
      htKeys[slot] = k;
      htVals[slot] = oldVals[i];
    }
  };

  const ensurePosCap = () => {
    if ((vertCount + 1) * 3 <= posCap) return;
    posCap *= 2;
    const grown = new Float32Array(posCap);
    grown.set(posOut.subarray(0, vertCount * 3));
    posOut = grown;
  };

  const ensureIdxCap = (extra: number) => {
    if (idxLen + extra <= idxCap) return;
    while (idxCap < idxLen + extra) idxCap *= 2;
    const grown = new Uint32Array(idxCap);
    grown.set(idxOut.subarray(0, idxLen));
    idxOut = grown;
  };

  const getOrCreateVertex = (a: number, b: number): number => {
    // Every Kuhn tetrahedron edge satisfies corner lo <= hi on all 3 axes.
    let lo = a;
    let hi = b;
    if (cVoxel[a] > cVoxel[b]) {
      lo = b;
      hi = a;
    }
    const edgeId =
      ((CORNER_DX[hi] - CORNER_DX[lo]) |
        ((CORNER_DY[hi] - CORNER_DY[lo]) << 1) |
        ((CORNER_DZ[hi] - CORNER_DZ[lo]) << 2)) -
      1;
    const key = cVoxel[lo] * 7 + edgeId;

    let slot = Math.imul(key, 2654435761) & htMask;
    while (true) {
      const k = htKeys[slot];
      if (k === key) return htVals[slot];
      if (k === -1) break;
      slot = (slot + 1) & htMask;
    }

    if (htSize * 2 >= htCap) {
      rehash();
      slot = Math.imul(key, 2654435761) & htMask;
      while (htKeys[slot] !== -1) slot = (slot + 1) & htMask;
    }

    const vIdx = vertCount++;
    ensurePosCap();
    const v1 = cv[lo];
    const denom = cv[hi] - v1;
    const t = Math.abs(denom) < 1e-12 ? 0.5 : (isoValue - v1) / denom;
    const off = vIdx * 3;
    posOut[off] = cx[lo] + t * (cx[hi] - cx[lo]);
    posOut[off + 1] = cy[lo] + t * (cy[hi] - cy[lo]);
    posOut[off + 2] = cz[lo] + t * (cz[hi] - cz[lo]);

    htKeys[slot] = key;
    htVals[slot] = vIdx;
    htSize++;
    return vIdx;
  };

  const yStride = nz;
  const xStride = ny * nz;
  const sx = step * ax0, sy = step * ax1, sz = step * ax2;
  const tx = step * ay0, ty = step * ay1, tz = step * ay2;
  const ux = step * az0, uy = step * az1, uz = step * az2;
  const xEnd = nx - step;
  const yEnd = ny - step;
  const zEnd = nz - step;

  for (let ix = 0; ix < xEnd; ix += step) {
    const baseX0 = ox + ix * ax0;
    const baseY0 = oy + ix * ax1;
    const baseZ0 = oz + ix * ax2;
    const xOff0 = ix * xStride;
    const xOff1 = (ix + step) * xStride;

    for (let iy = 0; iy < yEnd; iy += step) {
      const baseX1 = baseX0 + iy * ay0;
      const baseY1 = baseY0 + iy * ay1;
      const baseZ1 = baseZ0 + iy * ay2;
      const yOff0 = iy * yStride;
      const yOff1 = (iy + step) * yStride;
      const o00 = xOff0 + yOff0;
      const o10 = xOff1 + yOff0;
      const o11 = xOff1 + yOff1;
      const o01 = xOff0 + yOff1;

      let v0 = vals[o00];
      let v1 = vals[o10];
      let v2 = vals[o11];
      let v3 = vals[o01];
      let mBack =
        (v0 >= isoValue ? 1 : 0) |
        (v1 >= isoValue ? 2 : 0) |
        (v2 >= isoValue ? 4 : 0) |
        (v3 >= isoValue ? 8 : 0);

      for (let iz = 0; iz < zEnd; iz += step) {
        const iz1 = iz + step;
        const v4 = vals[o00 + iz1];
        const v5 = vals[o10 + iz1];
        const v6 = vals[o11 + iz1];
        const v7 = vals[o01 + iz1];
        const mFront =
          (v4 >= isoValue ? 1 : 0) |
          (v5 >= isoValue ? 2 : 0) |
          (v6 >= isoValue ? 4 : 0) |
          (v7 >= isoValue ? 8 : 0);

        const mask = mBack | (mFront << 4);
        if (mask !== 0 && mask !== 255) {
          cv[0] = v0; cv[1] = v1; cv[2] = v2; cv[3] = v3;
          cv[4] = v4; cv[5] = v5; cv[6] = v6; cv[7] = v7;
          cVoxel[0] = o00 + iz;  cVoxel[1] = o10 + iz;  cVoxel[2] = o11 + iz;  cVoxel[3] = o01 + iz;
          cVoxel[4] = o00 + iz1; cVoxel[5] = o10 + iz1; cVoxel[6] = o11 + iz1; cVoxel[7] = o01 + iz1;

          const p0x = baseX1 + iz * az0;
          const p0y = baseY1 + iz * az1;
          const p0z = baseZ1 + iz * az2;

          cx[0] = p0x;            cy[0] = p0y;            cz[0] = p0z;
          cx[1] = p0x + sx;       cy[1] = p0y + sy;       cz[1] = p0z + sz;
          cx[2] = p0x + sx + tx;  cy[2] = p0y + sy + ty;  cz[2] = p0z + sz + tz;
          cx[3] = p0x + tx;       cy[3] = p0y + ty;       cz[3] = p0z + tz;
          cx[4] = p0x + ux;       cy[4] = p0y + uy;       cz[4] = p0z + uz;
          cx[5] = cx[1] + ux;     cy[5] = cy[1] + uy;     cz[5] = cz[1] + uz;
          cx[6] = cx[2] + ux;     cy[6] = cy[2] + uy;     cz[6] = cz[2] + uz;
          cx[7] = cx[3] + ux;     cy[7] = cy[3] + uy;     cz[7] = cz[3] + uz;

          ensureIdxCap(36); // max 6 tets * 2 tris * 3 indices

          for (let t = 0; t < 24; t += 4) {
            let nIn = 0;
            let nOut = 0;
            for (let k = 0; k < 4; k++) {
              const vi = TET_FLAT[t + k];
              if (cv[vi] >= isoValue) inside[nIn++] = vi;
              else outside[nOut++] = vi;
            }
            if (nIn === 0 || nIn === 4) continue;

            if (nIn === 1) {
              const i0 = inside[0];
              idxOut[idxLen++] = getOrCreateVertex(i0, outside[0]);
              idxOut[idxLen++] = getOrCreateVertex(i0, outside[1]);
              idxOut[idxLen++] = getOrCreateVertex(i0, outside[2]);
            } else if (nIn === 3) {
              const o0 = outside[0];
              idxOut[idxLen++] = getOrCreateVertex(o0, inside[0]);
              idxOut[idxLen++] = getOrCreateVertex(o0, inside[2]);
              idxOut[idxLen++] = getOrCreateVertex(o0, inside[1]);
            } else {
              const i0 = inside[0], i1 = inside[1];
              const o0 = outside[0], o1 = outside[1];
              const a0 = getOrCreateVertex(i0, o0);
              const a1 = getOrCreateVertex(i0, o1);
              const a2 = getOrCreateVertex(i1, o1);
              const a3 = getOrCreateVertex(i1, o0);
              idxOut[idxLen++] = a0;
              idxOut[idxLen++] = a1;
              idxOut[idxLen++] = a2;
              idxOut[idxLen++] = a0;
              idxOut[idxLen++] = a2;
              idxOut[idxLen++] = a3;
            }
          }
        }

        v0 = v4;
        v1 = v5;
        v2 = v6;
        v3 = v7;
        mBack = mFront;
      }
    }
  }

  return {
    positions: posOut.slice(0, vertCount * 3),
    indices: idxOut.slice(0, idxLen),
  };
}

// ---------------------------------------------------------------------------------------------
// Smooth-shaded and property-mapped isosurfaces
// ---------------------------------------------------------------------------------------------

export interface IsosurfaceMesh {
  positions: Float32Array;
  /** Unit normals from the field gradient (smooth shading instead of faceted triangles). */
  normals: Float32Array;
  /** Per-vertex RGB (0..1) when a colour cube (e.g. ESP) was mapped onto the surface. */
  colors?: Float32Array;
  /** Triangle indices sharing welded grid-edge vertices (~5-6x fewer vertices than unindexed). */
  indices?: Uint32Array;
}

/** World (Å) → fractional grid index transform for a cube, inverting its axis matrix. */
function gridInverse(cube: VolumetricCube): number[] {
  const [a, b, c] = cube.axes;
  // Columns are the axis vectors: p = origin + i*a + j*b + k*c
  const m = [a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]];
  const det =
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const inv = 1 / det;
  return [
    (m[4] * m[8] - m[5] * m[7]) * inv,
    (m[2] * m[7] - m[1] * m[8]) * inv,
    (m[1] * m[5] - m[2] * m[4]) * inv,
    (m[5] * m[6] - m[3] * m[8]) * inv,
    (m[0] * m[8] - m[2] * m[6]) * inv,
    (m[2] * m[3] - m[0] * m[5]) * inv,
    (m[3] * m[7] - m[4] * m[6]) * inv,
    (m[1] * m[6] - m[0] * m[7]) * inv,
    (m[0] * m[4] - m[1] * m[3]) * inv,
  ];
}

/** Fast trilinear sample in fractional grid coordinates (zero allocations). */
function sampleGrid(
  vals: Float32Array,
  nyz: number,
  nz: number,
  maxI: number,
  maxJ: number,
  maxK: number,
  fi: number,
  fj: number,
  fk: number,
): number {
  const ci = fi < 0 ? 0 : fi > maxI ? maxI : fi;
  const cj = fj < 0 ? 0 : fj > maxJ ? maxJ : fj;
  const ck = fk < 0 ? 0 : fk > maxK ? maxK : fk;
  const i = ci | 0;
  const j = cj | 0;
  const k = ck | 0;
  const ti = ci - i;
  const tj = cj - j;
  const tk = ck - k;
  const omti = 1 - ti;
  const b00 = i * nyz + j * nz + k;
  const b10 = b00 + nyz;
  const b01 = b00 + nz;
  const b11 = b10 + nz;
  const c00 = vals[b00] * omti + vals[b10] * ti;
  const c10 = vals[b01] * omti + vals[b11] * ti;
  const c01 = vals[b00 + 1] * omti + vals[b10 + 1] * ti;
  const c11 = vals[b01 + 1] * omti + vals[b11 + 1] * ti;
  const c0 = c00 + (c10 - c00) * tj;
  const c1 = c01 + (c11 - c01) * tj;
  return c0 + (c1 - c0) * tk;
}

/** Trilinear sample of a cube at a world position (Å); clamps to the grid edge. */
export function makeCubeSampler(cube: VolumetricCube): (x: number, y: number, z: number) => number {
  const inv = gridInverse(cube);
  const [nx, ny, nz] = cube.dims;
  const nyz = ny * nz;
  const maxI = nx - 1.0001;
  const maxJ = ny - 1.0001;
  const maxK = nz - 1.0001;
  const vals = cube.values;
  const ox = cube.origin[0], oy = cube.origin[1], oz = cube.origin[2];
  const i0 = inv[0], i1 = inv[1], i2 = inv[2];
  const i3 = inv[3], i4 = inv[4], i5 = inv[5];
  const i6 = inv[6], i7 = inv[7], i8 = inv[8];
  return (x, y, z) => {
    const dx = x - ox, dy = y - oy, dz = z - oz;
    return sampleGrid(
      vals,
      nyz,
      nz,
      maxI,
      maxJ,
      maxK,
      i0 * dx + i1 * dy + i2 * dz,
      i3 * dx + i4 * dy + i5 * dz,
      i6 * dx + i7 * dy + i8 * dz,
    );
  };
}

/** Red (negative) → white → blue (positive), the usual ESP colouring. */
export function divergingColor(t: number, out: Float32Array, offset: number) {
  const v = t < -1 ? -1 : t > 1 ? 1 : t;
  if (v < 0) {
    const w = 1 + v;
    out[offset] = 0.86 + 0.14 * w;
    out[offset + 1] = 0.15 + 0.85 * w;
    out[offset + 2] = 0.15 + 0.85 * w;
  } else {
    out[offset] = 1 - 0.85 * v;
    out[offset + 1] = 1 - 0.65 * v;
    out[offset + 2] = 1 - 0.1 * v;
  }
}

/**
 * Isosurface with analytic-gradient normals, plus optional mapping of a second cube onto it
 * (ESP onto total density). `colorRange` sets the ±value mapped to full red/blue; by default it
 * is chosen from the 5th–95th percentile of the mapped values.
 */
export function extractIsosurfaceMesh(
  cube: VolumetricCube,
  isoValue: number,
  stride = 1,
  colorCube?: VolumetricCube,
  colorRange?: number,
): IsosurfaceMesh & { colorRange?: number } {
  const { positions, indices } = extractIndexedIsosurface(cube, isoValue, stride);
  const nVerts = positions.length / 3;
  const normals = new Float32Array(positions.length);
  if (nVerts === 0) return { positions, normals, indices };

  // Compute central-difference gradient directly in fractional grid space, then transform
  // to world space via J^-T (1 world->grid transform per vertex instead of 6).
  const inv = gridInverse(cube);
  const [nx, ny, nz] = cube.dims;
  const nyz = ny * nz;
  const maxI = nx - 1.0001;
  const maxJ = ny - 1.0001;
  const maxK = nz - 1.0001;
  const vals = cube.values;
  const ox = cube.origin[0], oy = cube.origin[1], oz = cube.origin[2];
  const m0 = inv[0], m1 = inv[1], m2 = inv[2];
  const m3 = inv[3], m4 = inv[4], m5 = inv[5];
  const m6 = inv[6], m7 = inv[7], m8 = inv[8];
  const hGrid = 0.5 * Math.max(1, stride | 0);
  const outward = isoValue >= 0 ? -1 : 1;

  for (let v = 0; v < nVerts; v++) {
    const off = v * 3;
    const dx = positions[off] - ox;
    const dy = positions[off + 1] - oy;
    const dz = positions[off + 2] - oz;
    const fi = m0 * dx + m1 * dy + m2 * dz;
    const fj = m3 * dx + m4 * dy + m5 * dz;
    const fk = m6 * dx + m7 * dy + m8 * dz;

    const gi =
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi + hGrid, fj, fk) -
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi - hGrid, fj, fk);
    const gj =
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi, fj + hGrid, fk) -
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi, fj - hGrid, fk);
    const gk =
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi, fj, fk + hGrid) -
      sampleGrid(vals, nyz, nz, maxI, maxJ, maxK, fi, fj, fk - hGrid);

    // World gradient = inv^T * [gi, gj, gk]
    const gx = m0 * gi + m3 * gj + m6 * gk;
    const gy = m1 * gi + m4 * gj + m7 * gk;
    const gz = m2 * gi + m5 * gj + m8 * gk;
    const len2 = gx * gx + gy * gy + gz * gz;
    if (len2 > 1e-40) {
      const s = outward / Math.sqrt(len2);
      normals[off] = gx * s;
      normals[off + 1] = gy * s;
      normals[off + 2] = gz * s;
    } else {
      normals[off] = 0;
      normals[off + 1] = 0;
      normals[off + 2] = 1;
    }
  }
  if (!colorCube) return { positions, normals, indices };

  const cInv = gridInverse(colorCube);
  const [cnx, cny, cnz] = colorCube.dims;
  const cnyz = cny * cnz;
  const cMaxI = cnx - 1.0001;
  const cMaxJ = cny - 1.0001;
  const cMaxK = cnz - 1.0001;
  const cVals = colorCube.values;
  const cox = colorCube.origin[0], coy = colorCube.origin[1], coz = colorCube.origin[2];
  const cm0 = cInv[0], cm1 = cInv[1], cm2 = cInv[2];
  const cm3 = cInv[3], cm4 = cInv[4], cm5 = cInv[5];
  const cm6 = cInv[6], cm7 = cInv[7], cm8 = cInv[8];

  const mapped = new Float32Array(nVerts);
  for (let v = 0; v < nVerts; v++) {
    const off = v * 3;
    const dx = positions[off] - cox;
    const dy = positions[off + 1] - coy;
    const dz = positions[off + 2] - coz;
    mapped[v] = sampleGrid(
      cVals,
      cnyz,
      cnz,
      cMaxI,
      cMaxJ,
      cMaxK,
      cm0 * dx + cm1 * dy + cm2 * dz,
      cm3 * dx + cm4 * dy + cm5 * dz,
      cm6 * dx + cm7 * dy + cm8 * dz,
    );
  }
  let range = colorRange;
  if (!(range && range > 0)) {
    // Subsample up to 4096 evenly-spaced vertices for O(1) percentile estimation on huge meshes
    const sampleCount = Math.min(nVerts, 4096);
    const sampleBuf = new Float32Array(sampleCount);
    const step = nVerts / sampleCount;
    for (let i = 0; i < sampleCount; i++) sampleBuf[i] = mapped[Math.floor(i * step)];
    sampleBuf.sort();
    const lo = Math.abs(sampleBuf[Math.floor(sampleCount * 0.05)] ?? 0);
    const hi = Math.abs(sampleBuf[Math.floor(sampleCount * 0.95)] ?? 0);
    range = Math.max(lo, hi, 1e-6);
  }
  const invRange = 1 / range;
  const colors = new Float32Array(positions.length);
  for (let v = 0; v < nVerts; v++) divergingColor(mapped[v] * invRange, colors, v * 3);
  return { positions, normals, colors, indices, colorRange: range };
}
