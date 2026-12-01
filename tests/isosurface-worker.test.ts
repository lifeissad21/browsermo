import { describe, expect, test } from 'bun:test';
import { extractIsosurface, parseCubeFile } from '../src/chemistry/cubeParser';
import { extractIsosurfaces, parseCubeOffThread } from '../src/chemistry/isosurfaceClient';
import { inferBonds } from '../src/chemistry/formats';
import { resolveBonds } from '../src/chemistry/builder';

function makeCube(n = 24): string {
  const lines = ['test', 'gaussian blob', '    1  0.0 0.0 0.0'];
  lines.push(`${String(n).padStart(5)}  0.3 0.0 0.0`, `${String(n).padStart(5)}  0.0 0.3 0.0`, `${String(n).padStart(5)}  0.0 0.0 0.3`);
  lines.push('    8  8.0 3.6 3.6 3.6');
  const vals: string[] = [];
  for (let i = 0; i < n; i++)
    for (let j = 0; j < n; j++)
      for (let k = 0; k < n; k++) {
        const r2 = ((i - n / 2) ** 2 + (j - n / 2) ** 2 + (k - n / 2) ** 2) * 0.09;
        const sign = i < n / 2 ? 1 : -1;
        vals.push((sign * Math.exp(-r2 / 2)).toExponential(5));
      }
  for (let i = 0; i < vals.length; i += 6) lines.push(vals.slice(i, i + 6).join(' '));
  return lines.join('\n');
}

describe('off-thread cube parsing and isosurfaces', () => {
  test('worker results match main-thread results', async () => {
    const text = makeCube();
    const expected = parseCubeFile(text);
    const cube = await parseCubeOffThread(text);
    expect(cube.dims).toEqual(expected.dims);
    expect(cube.values.length).toBe(expected.values.length);
    expect(cube.minVal).toBeCloseTo(expected.minVal);

    const [pos, neg] = await extractIsosurfaces(cube, [0.05, -0.05], 1);
    expect(pos.length).toBeGreaterThan(0);
    expect(pos.length).toBe(extractIsosurface(expected, 0.05, 1).length);
    expect(neg.length).toBe(extractIsosurface(expected, -0.05, 1).length);

    // Second request for the same cube reuses the worker's copy
    const [again] = await extractIsosurfaces(cube, [0.1], 2);
    expect(again.length).toBe(extractIsosurface(expected, 0.1, 2).length);
  });
});

describe('resolveBonds cache', () => {
  test('returns the same array for the same structure and recomputes for new atoms', () => {
    const atoms = [
      { element: 'O', x: 0, y: 0, z: 0.117 },
      { element: 'H', x: 0, y: 0.757, z: -0.469 },
      { element: 'H', x: 0, y: -0.757, z: -0.469 },
    ];
    const mol = { title: '', atoms, charge: 0, multiplicity: 1 };
    const a = resolveBonds(mol);
    expect(resolveBonds({ ...mol })).toBe(a);
    expect(a).toEqual(inferBonds(atoms));
    const moved = { ...mol, atoms: atoms.map((at, i) => (i === 1 ? { ...at, y: 5 } : at)) };
    expect(resolveBonds(moved).length).toBe(1);
  });
});
