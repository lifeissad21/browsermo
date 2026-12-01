import { describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineId, Molecule } from '../shared/types';
import { addHydrogens } from '../src/chemistry/builder';
import { parseXyz, toXyz, parseMolBlock, toMolBlock, measureDistance, measureAngle } from '../src/chemistry/formats';
import { parseCubeFile, extractIsosurface } from '../src/chemistry/cubeParser';
import { generatePsi4Input, parsePsi4Output } from '../bridge/engines/psi4';
import { generateEngineInput, parseEngineOutput } from '../bridge/engines/registry';
import { discoverEngines } from '../bridge/discovery';

const WATER: Molecule = {
  title: 'Water',
  charge: 0,
  multiplicity: 1,
  atoms: [
    { element: 'O', x: 0.0, y: 0.0, z: 0.1173 },
    { element: 'H', x: 0.0, y: 0.7572, z: -0.4692 },
    { element: 'H', x: 0.0, y: -0.7572, z: -0.4692 },
  ],
  bonds: [
    { a: 0, b: 1, order: 1 },
    { a: 0, b: 2, order: 1 },
  ],
};

describe('Molecular drawing, formats, and geometry', () => {
  it('round-trips XYZ and measures distance/angle', () => {
    const xyz = toXyz(WATER);
    const parsed = parseXyz(xyz);
    expect(parsed.atoms).toHaveLength(3);
    expect(measureDistance(parsed.atoms[0], parsed.atoms[1])).toBeCloseTo(0.9578, 3);
    expect(measureAngle(parsed.atoms[1], parsed.atoms[0], parsed.atoms[2])).toBeCloseTo(104.5, 0);
  });

  it('adds hydrogens to saturate valence for drawn skeletons', () => {
    const cc: Molecule = {
      title: 'Ethane skeleton',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'C', x: 1.54, y: 0, z: 0 },
      ],
      bonds: [{ a: 0, b: 1, order: 1 }],
    };
    const saturated = addHydrogens(cc);
    expect(saturated.atoms).toHaveLength(8); // C2H6
    expect(saturated.atoms.filter((a) => a.element === 'H')).toHaveLength(6);

    const co: Molecule = {
      title: 'Formaldehyde skeleton',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'O', x: 1.21, y: 0, z: 0 },
      ],
      bonds: [{ a: 0, b: 1, order: 2 }],
    };
    const ch2o = addHydrogens(co);
    expect(ch2o.atoms).toHaveLength(4); // CH2O
  });

  it('round-trips V2000 MOL blocks with explicit bond orders', () => {
    const mol: Molecule = {
      title: 'CO',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'O', x: 1.21, y: 0, z: 0 },
      ],
      bonds: [{ a: 0, b: 1, order: 2 }],
    };
    const parsed = parseMolBlock(toMolBlock(mol));
    expect(parsed.bonds?.[0].order).toBe(2);
  });
});

describe('Volumetric Cube parser & Marching Tetrahedra', () => {
  it('parses a Gaussian/PSI4 cube and extracts a valid isosurface mesh', () => {
    const lines = [
      'Synthetic Cube',
      '1s orbital',
      '    1   -2.0   -2.0   -2.0',
      '    5    1.0    0.0    0.0',
      '    5    0.0    1.0    0.0',
      '    5    0.0    0.0    1.0',
      '    1    1.0    0.0    0.0    0.0',
    ];
    const vals: number[] = [];
    for (let ix = 0; ix < 5; ix++) {
      for (let iy = 0; iy < 5; iy++) {
        for (let iz = 0; iz < 5; iz++) {
          vals.push(Math.exp(-((ix - 2) ** 2 + (iy - 2) ** 2 + (iz - 2) ** 2)));
        }
      }
    }
    lines.push(vals.map((v) => v.toFixed(6)).join(' '));
    const cube = parseCubeFile(lines.join('\n'));
    const verts = extractIsosurface(cube, 0.3);
    expect(verts.length).toBeGreaterThan(0);
    expect(verts.length % 9).toBe(0);
  });
});

describe('All 15 engines input generation & output parsers', () => {
  it('generates non-empty valid input for every registered engine', () => {
    const allEngines: EngineId[] = [
      'psi4', 'xtb', 'mopac', 'nwchem', 'ase', 'pwscf', 'obabel', 'tinker',
      'orca', 'gaussian', 'gamess', 'qchem', 'molpro', 'vasp', 'terachem', 'pqs',
    ];
    for (const engine of allEngines) {
      const inp = generateEngineInput({
        name: 'Water Test',
        engine,
        task: 'energy',
        molecule: WATER,
      });
      expect(inp.length).toBeGreaterThan(20);
    }
  });

  it('parses ORCA and Gaussian dipoles and energies', () => {
    const orcaSample = `
      FINAL SINGLE POINT ENERGY     -76.345678901
      Total Dipole Moment    :     0.00000     0.00000     0.78500
      ****ORCA TERMINATED NORMALLY****
    `;
    const orcaRes = parseEngineOutput('orca', orcaSample, WATER);
    expect(orcaRes.normalTermination).toBe(true);
    expect(orcaRes.energies['Total Energy']?.value).toBeCloseTo(-76.3456789, 5);
    expect(orcaRes.dipoleDebye?.total).toBeGreaterThan(1.9);

    const gSample = `
      SCF Done:  E(RB3LYP) =  -76.4089533     A.U. after   8 cycles
      Dipole moment (field-independent basis, Debye):
         X=     0.0000    Y=     0.0000    Z=    -1.8542  Tot=     1.8542
      Normal termination of Gaussian 16
    `;
    const gRes = parseEngineOutput('gaussian', gSample, WATER);
    expect(gRes.normalTermination).toBe(true);
    expect(gRes.dipoleDebye?.total).toBeCloseTo(1.8542, 4);
  });
});

// Needs a real PSI4 install, which CI and most contributor machines don't have.
const PSI4_AVAILABLE = (await discoverEngines()).some((e) => e.id === 'psi4' && e.available);

describe('Live native PSI4 integration', () => {
  it.skipIf(!PSI4_AVAILABLE)('discovers installed engines and runs a real PSI4 HF/STO-3G Opt+Freq job with dipole', async () => {
    const engines = await discoverEngines();
    expect(engines.length).toBe(17);
    const psi4 = engines.find((e) => e.id === 'psi4');
    expect(psi4?.available).toBe(true);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-psi4-test-'));
    try {
      const inputText = generatePsi4Input({
        name: 'H2O Test',
        engine: 'psi4',
        task: 'opt_freq',
        molecule: WATER,
        psi4: {
          method: 'scf',
          functional: 'b3lyp',
          basisSet: 'sto-3g',
          reference: 'rhf',
          memoryMb: 1024,
          threads: 2,
          densityFitting: true,
          directScf: false,
          enableSymmetry: true,
          generateCubes: false,
        },
      });
      const inputPath = path.join(tmpDir, 'input.dat');
      const outputPath = path.join(tmpDir, 'output.out');
      fs.writeFileSync(inputPath, inputText, 'utf8');

      execFileSync(psi4!.executablePath!, ['-s', tmpDir, '-n', '2', inputPath, outputPath], {
        cwd: tmpDir,
        timeout: 60_000,
        env: {
          ...process.env,
          PATH: `${path.dirname(psi4!.executablePath!)}${path.delimiter}${process.env.PATH ?? ''}`,
        },
      });

      const outText = fs.readFileSync(outputPath, 'utf8');
      const parsed = parsePsi4Output(outText, WATER);

      expect(parsed.normalTermination).toBe(true);
      expect(parsed.basis?.toUpperCase()).toBe('STO-3G');
      expect(parsed.pointGroup).toBe('c2v');
      expect(parsed.energies['SCF Energy']?.value).toBeLessThan(-74.9);
      expect(parsed.dipoleDebye?.total).toBeGreaterThan(1.0);
      expect(parsed.mullikenCharges).toHaveLength(3);
      expect(parsed.normalModes?.length).toBeGreaterThanOrEqual(3);
      expect(parsed.finalMolecule?.atoms).toHaveLength(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
