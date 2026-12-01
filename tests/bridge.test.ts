import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Molecule } from '../shared/types';
import { DEFAULT_PSI4_OPTIONS, generatePsi4Input, parsePsi4Output } from '../bridge/engines/psi4';
import { generateEngineInput, parseEngineOutput, prepareEngineRun } from '../bridge/engines/registry';
import { extractLiveProgress, NativeJobQueue } from '../bridge/queue';
import { buildCubeF32CacheSync } from '../bridge/cubeCache';
import { parseOutputInWorker } from '../bridge/parseWorkerClient';
import { isOriginAllowed } from '../bridge/security';
import { decodeCubeF32Binary, parseCubeFile } from '../src/chemistry/cubeParser';

const FIXTURES = path.resolve(import.meta.dir, 'fixtures');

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

describe('PSI4 input generation', () => {
  it('uses fragmentCharges and fragmentMultiplicities for interaction jobs', () => {
    const dimer: Molecule = {
      title: 'Water-Cl-',
      charge: -1,
      multiplicity: 1,
      atoms: [
        ...WATER.atoms,
        { element: 'Cl', x: 3.1, y: 0, z: 0 },
      ],
    };
    const inp = generatePsi4Input({
      name: 'Interaction',
      engine: 'psi4',
      task: 'interaction',
      molecule: dimer,
      psi4: {
        ...DEFAULT_PSI4_OPTIONS,
        fragmentSplitIndex: 3,
        fragmentCharges: [0, -1],
        fragmentMultiplicities: [1, 1],
      },
    });
    expect(inp).toContain('  0 1\n');
    expect(inp).toContain('  --\n  -1 1\n');
  });

  it('automatically switches rks to uks for a triplet', () => {
    const o2: Molecule = {
      title: 'O2',
      charge: 0,
      multiplicity: 3,
      atoms: [
        { element: 'O', x: 0, y: 0, z: 0 },
        { element: 'O', x: 1.21, y: 0, z: 0 },
      ],
    };
    const inp = generatePsi4Input({
      name: 'O2 triplet',
      engine: 'psi4',
      task: 'energy',
      molecule: o2,
      psi4: { ...DEFAULT_PSI4_OPTIONS, method: 'dft', functional: 'b3lyp', reference: 'rhf' },
    });
    expect(inp).toContain('set reference uks');
    expect(inp).toMatch(/# Switched reference to uks/i);
  });

  it('generates excited, scan (rigid & relaxed), and IRC blocks', () => {
    const exInp = generatePsi4Input({
      name: 'UV',
      engine: 'psi4',
      task: 'excited',
      molecule: WATER,
      psi4: { ...DEFAULT_PSI4_OPTIONS, method: 'dft', functional: 'cam-b3lyp' },
      excited: { nStates: 8, tda: true, triplets: true },
    });
    expect(exInp).toContain('set tdscf_states 8');
    expect(exInp).toContain('set tdscf_tda true');
    expect(exInp).toContain("energy('td-cam-b3lyp'");

    const scanInp = generatePsi4Input({
      name: 'Scan',
      engine: 'psi4',
      task: 'scan',
      molecule: WATER,
      psi4: DEFAULT_PSI4_OPTIONS,
      scan: { atoms: [0, 1], start: 0.9, end: 1.3, steps: 4, relaxed: true },
    });
    expect(scanInp).toContain('set optking frozen_distance "1 2"');
    expect(scanInp).toContain('@SCAN ');
    expect(scanInp).toContain("optimize('b3lyp'");

    const ircInp = generatePsi4Input({
      name: 'IRC',
      engine: 'psi4',
      task: 'irc',
      molecule: WATER,
      psi4: DEFAULT_PSI4_OPTIONS,
      irc: { direction: 'both', maxPoints: 15 },
    });
    expect(ircInp).toContain('set opt_type irc');
    expect(ircInp).toContain('set irc_points 15');
    expect(ircInp).toContain('mol.clone()');
  });

  it('parses PSI4 scan output, rotational constants, and excited states', () => {
    const syntheticPsi4 = `
  Rotational constants: A =     27.31985  B =     14.50224  C =      9.47344 [cm^-1]
  Rotational constants: A = 819028.38544  B = 434766.14505  C = 284006.51396 [MHz]
@SCAN_META Distance 1–2|Å
  Center              X                  Y                   Z
  ------------   -----------------  -----------------  -----------------
       O          0.00000000         0.00000000         0.11730000
       H          0.00000000         0.75720000        -0.46920000
       H          0.00000000        -0.75720000        -0.46920000
@SCAN 0.950000 -76.408000000000
@SCAN 1.150000 -76.382000000000
  Excited State   1:   B1   7.2100 eV   171.96 nm   f = 0.0542
  PSI4 exiting successfully.
    `;
    const res = parsePsi4Output(syntheticPsi4, WATER);
    expect(res.normalTermination).toBe(true);
    expect(res.rotationalConstantsGHz?.[0]).toBeCloseTo(819.028, 2);
    expect(res.scan?.label).toBe('Distance 1–2');
    expect(res.scan?.unit).toBe('Å');
    expect(res.scan?.points).toHaveLength(2);
    expect(res.scan?.points[0].atoms).toHaveLength(3);
    expect(res.excitedStates).toHaveLength(1);
    expect(res.excitedStates?.[0].oscillatorStrength).toBeCloseTo(0.0542, 4);
  });
});

describe('Engine output parsers (Gaussian, ORCA, xTB)', () => {
  it('parses Gaussian fixture including trajectory, frequencies, imaginaryCount, UV-Vis, NMR, thermo, and rot constants', () => {
    const raw = fs.readFileSync(path.join(FIXTURES, 'gaussian_sample.log'), 'utf8');
    const res = parseEngineOutput('gaussian', raw, WATER);
    expect(res.normalTermination).toBe(true);
    expect(res.energies['SCF Energy']?.value).toBeCloseTo(-76.4089533, 6);
    expect(res.trajectory).toHaveLength(2);
    expect(res.finalMolecule?.atoms).toHaveLength(3);
    expect(res.normalModes).toHaveLength(3);
    expect(res.normalModes?.[0].displacements).toHaveLength(3);
    expect(res.imaginaryCount).toBe(1);
    expect(res.mullikenCharges).toHaveLength(3);
    expect(res.excitedStates).toHaveLength(2);
    expect(res.excitedStates?.[0].transitions).toContain('5 -> 6');
    expect(res.nmrShieldings).toHaveLength(3);
    expect(res.nmrShieldings?.[1].isotropicPpm).toBeCloseTo(31.12, 2);
    expect(res.thermochemistry?.['Zero-Point Energy (ZPE)']).toContain('0.021345');
    expect(res.rotationalConstantsGHz?.[0]).toBeCloseTo(819.028, 2);
  });

  it('parses ORCA fixture including trajectory, frequencies, imaginaryCount, UV-Vis, NMR, thermo, and rot constants', () => {
    const raw = fs.readFileSync(path.join(FIXTURES, 'orca_sample.out'), 'utf8');
    const res = parseEngineOutput('orca', raw, WATER);
    expect(res.normalTermination).toBe(true);
    expect(res.energies['Total Energy']?.value).toBeCloseTo(-76.3456789, 6);
    expect(res.trajectory).toHaveLength(2);
    expect(res.finalMolecule?.atoms).toHaveLength(3);
    expect(res.normalModes).toHaveLength(3);
    expect(res.normalModes?.[0].displacements).toHaveLength(3);
    expect(res.normalModes?.[1].irIntensity).toBeCloseTo(72.4, 1);
    expect(res.imaginaryCount).toBe(1);
    expect(res.mullikenCharges).toHaveLength(3);
    expect(res.excitedStates).toHaveLength(2);
    expect(res.excitedStates?.[0].wavelengthNm).toBeCloseTo(171.9, 1);
    expect(res.nmrShieldings).toHaveLength(3);
    expect(res.thermochemistry?.['Gibbs Free Energy (G)']).toContain('-76.3418');
    expect(res.rotationalConstantsGHz?.[0]).toBeCloseTo(819.028, 2);
  });

  it('parses xTB fixture with sidecar files (xtbopt.log, g98.out, vibspectrum, charges, wbo)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-xtb-test-'));
    try {
      const raw = fs.readFileSync(path.join(FIXTURES, 'xtb_sample.out'), 'utf8');
      const g98 = fs.readFileSync(path.join(FIXTURES, 'gaussian_sample.log'), 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'g98.out'), g98, 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'charges'), '-0.620\n0.310\n0.310\n', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'wbo'), '1 2 0.961\n1 3 0.961\n', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'xtbopt.log'),
        [
          '3',
          ' energy: -5.069000 gnorm: 0.02 iter: 1',
          'O 0.0 0.0 0.12',
          'H 0.0 0.76 -0.47',
          'H 0.0 -0.76 -0.47',
          '3',
          ' energy: -5.070435 gnorm: 0.0001 iter: 2',
          'O 0.0 0.0 0.1173',
          'H 0.0 0.7572 -0.4692',
          'H 0.0 -0.7572 -0.4692',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'xtbopt.xyz'),
        '3\n energy: -5.070435\nO 0.0 0.0 0.1173\nH 0.0 0.7572 -0.4692\nH 0.0 -0.7572 -0.4692\n',
        'utf8',
      );

      const res = parseEngineOutput('xtb', raw, WATER, tmpDir);
      expect(res.normalTermination).toBe(true);
      expect(res.trajectory).toHaveLength(2);
      expect(res.normalModes).toHaveLength(3);
      expect(res.imaginaryCount).toBe(1);
      expect(res.mullikenCharges).toHaveLength(3);
      expect(res.mullikenCharges?.[0].charge).toBeCloseTo(-0.62, 3);
      expect(res.bondOrders).toHaveLength(2);
      expect(res.bondOrders?.[0]).toEqual({ a: 0, b: 1, order: 0.961 });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Execution plans (Open Babel, VASP, solvents)', () => {
  it('omits --noh from Open Babel args', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-ob-test-'));
    try {
      const plan = prepareEngineRun(
        { name: 'OB', engine: 'obabel', task: 'optimize', molecule: WATER },
        '',
        tmpDir,
        tmpDir,
      );
      expect(plan.args).not.toContain('--noh');
      expect(plan.args).toContain('--minimize');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('writes POSCAR and KPOINTS for VASP and notes missing POTCAR', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-vasp-test-'));
    try {
      const req = { name: 'VASP Water', engine: 'vasp' as const, task: 'energy' as const, molecule: WATER };
      const incar = generateEngineInput(req);
      const plan = prepareEngineRun(req, incar, tmpDir, tmpDir);
      expect(fs.existsSync(path.join(tmpDir, 'INCAR'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'POSCAR'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'KPOINTS'))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'POTCAR'))).toBe(false);
      const poscar = fs.readFileSync(path.join(tmpDir, 'POSCAR'), 'utf8');
      expect(poscar).toContain('Cartesian');
      expect(poscar).toContain('O  H');
      expect(poscar).toContain('1  2');
      expect(plan.initialLog).toContain('POTCAR');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('inserts solvent keywords for ORCA, Gaussian, and Q-Chem', () => {
    const base = {
      name: 'Solv',
      task: 'energy' as const,
      molecule: WATER,
      quantum: { method: 'B3LYP', basisSet: '6-31G(d)', memoryMb: 1024, threads: 2, solvent: 'Water' },
    };
    expect(generateEngineInput({ ...base, engine: 'orca' })).toContain('CPCM(Water)');
    expect(generateEngineInput({ ...base, engine: 'gaussian' })).toContain('SCRF=(SMD,Solvent=Water)');
    expect(generateEngineInput({ ...base, engine: 'qchem' })).toContain('SOLVENT_METHOD PCM');
  });
});

describe('Security & Queue config persistence', () => {
  it('enforces the CORS origin allowlist', () => {
    expect(isOriginAllowed('http://localhost:5173', [], '')).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:8787', [], '')).toBe(true);
    expect(isOriginAllowed('http://[::1]:5173', [], '')).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', [], '')).toBe(false);
    expect(isOriginAllowed(undefined, [], '')).toBe(false);
    expect(isOriginAllowed('https://browsermo.vercel.app', ['https://browsermo.vercel.app'], '')).toBe(true);
    expect(isOriginAllowed('https://demo.example.org', [], 'https://foo.test, https://demo.example.org/')).toBe(true);
  });

  it('persists bridge config across NativeJobQueue restarts and infers imported job tasks', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-queue-test-'));
    try {
      const q1 = new NativeJobQueue(tmpRoot);
      const updated = q1.updateConfig({
        maxConcurrent: 4,
        customPaths: { orca: '/opt/orca/orca' },
        allowedOrigins: ['https://app.example.com'],
      });
      expect(updated.maxConcurrent).toBe(4);
      expect(updated.customPaths.orca).toBe('/opt/orca/orca');
      expect(updated.allowedOrigins).toEqual(['https://app.example.com']);
      expect(updated.jobsDiskBytes).toBeGreaterThan(0);

      // Re-instantiate against the same directory
      const q2 = new NativeJobQueue(tmpRoot);
      const loaded = q2.getConfig();
      expect(loaded.maxConcurrent).toBe(4);
      expect(loaded.customPaths.orca).toBe('/opt/orca/orca');
      expect(loaded.allowedOrigins).toEqual(['https://app.example.com']);

      // Live progress helper
      expect(extractLiveProgress('psi4', '  @DF-RKS iter   5:   -76.4089123')).toContain('SCF iter 5');
      expect(extractLiveProgress('orca', 'GEOMETRY OPTIMIZATION CYCLE 7')).toContain('cycle 7');
      expect(extractLiveProgress('gaussian', 'Step number 3 out of a maximum of 20')).toContain('Step 3 of 20');

      // Import output infers task from parsed results
      const gRaw = fs.readFileSync(path.join(FIXTURES, 'gaussian_sample.log'), 'utf8');
      const imp = q2.importOutputFile('gaussian', 'g-import', gRaw);
      expect(imp.task).toBe('excited');

      // Metadata updates must not rewrite or truncate raw.log on disk after RAM trimming
      const bigLog = `${'A'.repeat(16_000)}\n${gRaw}`;
      const bigImp = q2.importOutputFile('gaussian', 'big-import', bigLog);
      const q3 = new NativeJobQueue(tmpRoot);
      const renamed = q3.updateJobMeta(bigImp.id, { name: 'Renamed Big', folder: 'Bench', notes: 'kept full log' });
      expect(renamed?.name).toBe('Renamed Big');
      const fullAfterMeta = await q3.getJob(bigImp.id);
      expect(fullAfterMeta?.outputLog.length).toBe(bigLog.length);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('parses engine output in parseWorker identically to inline parseEngineOutput', async () => {
    const gPath = path.join(FIXTURES, 'gaussian_sample.log');
    const gRaw = fs.readFileSync(gPath, 'utf8');
    const inlineRes = parseEngineOutput('gaussian', gRaw, WATER);
    const workerRes = await parseOutputInWorker({
      engine: 'gaussian',
      outputPath: gPath,
      inputMolecule: WATER,
    });
    expect(workerRes).toEqual(inlineRes);
  });

  it('round-trips volumetric cubes through binary .f32cache format', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-f32-test-'));
    try {
      const cubeText = [
        'Comment 1',
        'Comment 2',
        '  1  0.0  0.0  0.0',
        '  3  0.5  0.0  0.0',
        '  3  0.0  0.5  0.0',
        '  3  0.0  0.0  0.5',
        '  6  6.0  0.0  0.0  0.0',
        Array.from({ length: 27 }, (_, i) => ((i - 13) * 0.01).toExponential(4)).join(' '),
      ].join('\n');
      const cubePath = path.join(tmpDir, 'test.cube');
      const cachePath = `${cubePath}.f32cache`;
      fs.writeFileSync(cubePath, cubeText, 'utf8');
      buildCubeF32CacheSync(cubePath, cachePath);
      const bin = fs.readFileSync(cachePath);
      const decoded = decodeCubeF32Binary(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
      const parsed = parseCubeFile(cubeText);
      expect(decoded.dims).toEqual(parsed.dims);
      expect(decoded.origin).toEqual(parsed.origin);
      expect(decoded.axes).toEqual(parsed.axes);
      expect(decoded.minVal).toBeCloseTo(parsed.minVal, 6);
      expect(decoded.maxVal).toBeCloseTo(parsed.maxVal, 6);
      expect(Array.from(decoded.values)).toEqual(Array.from(parsed.values));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports custom basis-set names and custom/mixed basis blocks across quantum engines', () => {
    const psi4CustomName = generatePsi4Input({
      name: 'Custom Name',
      engine: 'psi4',
      task: 'energy',
      molecule: WATER,
      psi4: { ...DEFAULT_PSI4_OPTIONS, basisSet: '  ma-def2-TZVP  ' },
    });
    expect(psi4CustomName).toContain('set basis ma-def2-TZVP');

    const psi4CustomBlock = generatePsi4Input({
      name: 'Mixed Basis',
      engine: 'psi4',
      task: 'energy',
      molecule: WATER,
      psi4: {
        ...DEFAULT_PSI4_OPTIONS,
        basisSet: 'custom',
        customBasis: 'assign def2-SVP\nassign O def2-TZVP',
      },
    });
    expect(psi4CustomBlock).toContain('basis custom_basis {');
    expect(psi4CustomBlock).toContain('  assign O def2-TZVP');
    expect(psi4CustomBlock).toContain('set basis custom_basis');

    const gaussGen = generateEngineInput({
      name: 'Gauss Gen',
      engine: 'gaussian',
      task: 'energy',
      molecule: WATER,
      quantum: {
        method: 'B3LYP',
        basisSet: '6-31G(d)',
        customBasis: 'O 0\n6-311+G(d)\n****\nH 0\n6-31G(d,p)\n****',
        memoryMb: 1024,
        threads: 2,
      },
    });
    expect(gaussGen).toContain('#P B3LYP/Gen');
    expect(gaussGen).toContain('6-311+G(d)');

    const gaussGenEcp = generateEngineInput({
      name: 'Gauss GenECP',
      engine: 'gaussian',
      task: 'energy',
      molecule: WATER,
      quantum: {
        method: 'B3LYP',
        basisSet: 'GenECP',
        customBasis: 'O H 0\n6-31G(d)\n****',
        memoryMb: 1024,
        threads: 2,
      },
    });
    expect(gaussGenEcp).toContain('#P B3LYP/GenECP');

    const orcaCustom = generateEngineInput({
      name: 'ORCA Custom',
      engine: 'orca',
      task: 'energy',
      molecule: WATER,
      quantum: {
        method: 'PBE0',
        basisSet: 'def2-SVP',
        customBasis: 'NewGTO O "def2-TZVP" end',
        memoryMb: 1024,
        threads: 2,
      },
    });
    expect(orcaCustom).toContain('! PBE0 def2-SVP');
    expect(orcaCustom).toContain('%basis\n  NewGTO O "def2-TZVP" end\nend');

    const nwCustom = generateEngineInput({
      name: 'NWChem Custom',
      engine: 'nwchem',
      task: 'energy',
      molecule: WATER,
      quantum: {
        method: 'B3LYP',
        basisSet: 'custom',
        customBasis: '* library 6-31G*\nO library 6-311+G*',
        memoryMb: 1024,
        threads: 2,
      },
    });
    expect(nwCustom).toContain('basis\n  * library 6-31G*\n  O library 6-311+G*\nend');

    const qchemCustom = generateEngineInput({
      name: 'QChem Custom',
      engine: 'qchem',
      task: 'energy',
      molecule: WATER,
      quantum: {
        method: 'wB97X-D',
        basisSet: 'custom',
        customBasis: 'O 0\n6-311+G*\n****',
        memoryMb: 1024,
        threads: 2,
      },
    });
    expect(qchemCustom).toContain('  BASIS gen');
    expect(qchemCustom).toContain('$basis\nO 0\n6-311+G*\n****\n$end');
  });
});
