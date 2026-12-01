import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_TEMPLATES,
  createTemplateFromRequest,
  deleteTemplate,
  exportTemplatesJson,
  importTemplatesJson,
  loadTemplates,
  renameTemplate,
} from '../src/services/templates';
import { parseGaussianOutput } from '../bridge/engines/gaussian';
import { parseOrcaOutput } from '../bridge/engines/orca';
import { parsePwscfDos, parsePwscfOutput } from '../bridge/engines/otherParsers';
import { generateEngineInput, prepareEngineRun } from '../bridge/engines/registry';
import { parseXtbOutput } from '../bridge/engines/xtb';
import { computeCondensedFukui, labelCubeFilename, subtractCubeFiles } from '../bridge/fukui';
import { NativeJobQueue } from '../bridge/queue';
import { createZip, readZip } from '../bridge/zip';
import { closeGroup, detectOniomLinkAtoms, detectPointGroup, symmetrize } from '../src/chemistry/geometryOps';
import { getPrimaryEnergyHartree } from '../src/chemistry/freqScaling';
import {
  inferBonds,
  latticeParametersFromVectors,
  measureDistance,
  parseCif,
  parsePdb,
  parsePoscar,
  toCif,
  toPdb,
  toPoscar,
} from '../src/chemistry/formats';
import { FRAGMENT_LIBRARY, fragmentToMolecule } from '../src/chemistry/fragments';
import {
  cartesianToZMatrix,
  parseZMatrixText,
  toGaussianZMatrixText,
  zMatrixToCartesian,
} from '../src/chemistry/zmatrix';
import {
  contractedOverlap,
  huckelDensityCube,
  huckelOrbitalCube,
  runExtendedHuckel,
} from '../src/chemistry/huckel';
import type { Atom, JobRequest, Molecule } from '../shared/types';

const WATER_MOL: Molecule = {
  title: 'Water',
  charge: 0,
  multiplicity: 1,
  atoms: [
    { element: 'O', x: 0, y: 0, z: 0.1173 },
    { element: 'H', x: 0, y: 0.7572, z: -0.4692 },
    { element: 'H', x: 0, y: -0.7572, z: -0.4692 },
  ],
};

describe('§1 Templates manager', () => {
  test('round-trips a user template through export and import and protects built-ins', () => {
    const req: JobRequest = {
      name: 'Water opt',
      engine: 'psi4',
      task: 'opt_freq',
      molecule: {
        title: 'Water',
        charge: 0,
        multiplicity: 1,
        atoms: [{ element: 'O', x: 0, y: 0, z: 0 }],
      },
      psi4: {
        method: 'dft',
        functional: 'b3lyp-d3bj',
        basisSet: 'def2-TZVP',
        reference: 'rhf',
        memoryMb: 4096,
        threads: 8,
        densityFitting: true,
        directScf: true,
        enableSymmetry: true,
        generateCubes: false,
      },
      notes: 'should be stripped',
      folder: 'my-folder',
    };

    const custom = createTemplateFromRequest('B3LYP-D3/def2-TZVP opt+freq', req);
    expect('molecule' in (custom.request as Record<string, unknown>)).toBe(false);
    expect('notes' in (custom.request as Record<string, unknown>)).toBe(false);

    const exported = exportTemplatesJson([...BUILTIN_TEMPLATES, custom]);
    const imported = importTemplatesJson(exported, [...BUILTIN_TEMPLATES]);

    const found = imported.find((t) => t.id === custom.id);
    expect(found).toBeDefined();
    expect(found?.name).toBe('B3LYP-D3/def2-TZVP opt+freq');
    expect(found?.request.psi4?.basisSet).toBe('def2-TZVP');

    // Built-in templates cannot be deleted or renamed
    const builtinId = BUILTIN_TEMPLATES[0].id;
    const afterDelete = deleteTemplate(imported, builtinId);
    expect(afterDelete.some((t) => t.id === builtinId)).toBe(true);
    const afterRename = renameTemplate(imported, builtinId, 'Hacked');
    expect(afterRename.find((t) => t.id === builtinId)?.name).toBe(BUILTIN_TEMPLATES[0].name);

    // User template can be renamed and deleted
    const renamed = renameTemplate(imported, custom.id, 'Renamed setup');
    expect(renamed.find((t) => t.id === custom.id)?.name).toBe('Renamed setup');
    const deleted = deleteTemplate(renamed, custom.id);
    expect(deleted.some((t) => t.id === custom.id)).toBe(false);
    expect(loadTemplates().length).toBeGreaterThanOrEqual(BUILTIN_TEMPLATES.length);
  });
});

describe('§2 Raman and VCD spectra', () => {
  test('parses Gaussian Freq=(Raman,VCD) fixture activities and rotational strengths', () => {
    const fixturePath = path.join(import.meta.dir, 'fixtures', 'gaussian_raman_vcd.log');
    const text = fs.readFileSync(fixturePath, 'utf8');
    const res = parseGaussianOutput(text, WATER_MOL);

    expect(res.normalTermination).toBe(true);
    expect(res.normalModes).toHaveLength(3);
    expect(res.normalModes![0].frequencyCm1).toBeCloseTo(1647.2134, 3);
    expect(res.normalModes![0].ramanActivity).toBeCloseTo(1.12, 3);
    expect(res.normalModes![0].vcdRotationalStrength).toBeCloseTo(-14.25, 3);
    expect(res.normalModes![1].ramanActivity).toBeCloseTo(94.56, 3);
    expect(res.normalModes![1].vcdRotationalStrength).toBeCloseTo(22.8, 3);
    expect(res.normalModes![2].ramanActivity).toBeCloseTo(31.78, 3);
    expect(res.normalModes![2].vcdRotationalStrength).toBeCloseTo(-8.45, 3);
  });

  test('parses ORCA RAMAN SPECTRUM table and generates Gaussian/ORCA Raman & VCD inputs', () => {
    const orcaText = `
VIBRATIONAL FREQUENCIES
-----------------------
   6:      1625.12 cm**-1
   7:      3801.40 cm**-1

RAMAN SPECTRUM
--------------
 Mode    freq (cm**-1)   Activity   Depolarization
-------------------------------------------------------------------
   6:       1625.12        2.450000     0.710000
   7:       3801.40       88.120000     0.150000

****ORCA TERMINATED NORMALLY****
`;
    const orcaRes = parseOrcaOutput(orcaText, WATER_MOL);
    expect(orcaRes.normalModes).toHaveLength(2);
    expect(orcaRes.normalModes![0].ramanActivity).toBeCloseTo(2.45, 3);
    expect(orcaRes.normalModes![1].ramanActivity).toBeCloseTo(88.12, 3);

    const gInput = generateEngineInput({
      name: 'w',
      engine: 'gaussian',
      task: 'opt_freq',
      molecule: WATER_MOL,
      frequencyOptions: { raman: true, vcd: true },
    });
    expect(gInput).toContain('Opt Freq=(Raman,VCD)');

    const oInput = generateEngineInput({
      name: 'w',
      engine: 'orca',
      task: 'frequencies',
      molecule: WATER_MOL,
      frequencyOptions: { raman: true },
    });
    expect(oInput).toContain('NumFreq');
    expect(oInput).toContain('%elprop');
    expect(oInput).toContain('Polar 1');
  });
});

describe('§3 Symmetrisation', () => {
  test('snaps water distorted by 0.03 Å back to exact C2v with equal O-H bonds', () => {
    const distortedWater: Molecule = {
      title: 'Distorted water',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'O', x: 0.01, y: -0.01, z: 0.1173 },
        { element: 'H', x: -0.02, y: 0.78, z: -0.45 },
        { element: 'H', x: 0.015, y: -0.74, z: -0.49 },
      ],
    };
    const res = symmetrize(distortedWater, 0.15);
    expect(res.pointGroup).toBe('C2v');
    const r1 = measureDistance(res.molecule.atoms[0], res.molecule.atoms[1]);
    const r2 = measureDistance(res.molecule.atoms[0], res.molecule.atoms[2]);
    expect(Math.abs(r1 - r2)).toBeLessThan(1e-6);
    expect(res.maxDisplacement).toBeGreaterThan(0);
    expect(detectPointGroup(res.molecule.atoms, 1e-5).pointGroup).toBe('C2v');
  });

  test('snaps benzene distorted by 0.05 Å back to exact D6h', () => {
    const atoms: Atom[] = [];
    const rC = 1.395;
    const rH = 2.48;
    const offsets: [number, number, number][] = [
      [0.02, -0.01, 0.03],
      [-0.03, 0.02, -0.02],
      [0.01, 0.03, 0.02],
      [-0.02, -0.02, -0.03],
      [0.03, 0.01, 0.01],
      [-0.01, -0.03, -0.01],
      [0.02, 0.02, -0.02],
      [-0.02, 0.01, 0.03],
      [0.01, -0.03, 0.01],
      [-0.03, -0.01, -0.02],
      [0.02, 0.03, -0.01],
      [-0.01, -0.02, 0.02],
    ];
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      const [dx, dy, dz] = offsets[k];
      atoms.push({ element: 'C', x: rC * Math.cos(a) + dx, y: rC * Math.sin(a) + dy, z: dz });
    }
    for (let k = 0; k < 6; k++) {
      const a = (k * Math.PI) / 3;
      const [dx, dy, dz] = offsets[k + 6];
      atoms.push({ element: 'H', x: rH * Math.cos(a) + dx, y: rH * Math.sin(a) + dy, z: dz });
    }
    const distortedBenzene: Molecule = { title: 'Benzene', charge: 0, multiplicity: 1, atoms };
    const res = symmetrize(distortedBenzene, 0.15);
    expect(res.pointGroup).toBe('D6h');
    expect(detectPointGroup(res.molecule.atoms, 1e-5).pointGroup).toBe('D6h');
    const ops = closeGroup(detectPointGroup(res.molecule.atoms, 1e-5).operations);
    expect(ops.length).toBe(24);
  });

  test('returns an asymmetric C1 molecule unchanged', () => {
    const chiral: Molecule = {
      title: 'CHFClBr',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'H', x: 0, y: 0, z: 1.09 },
        { element: 'F', x: 1.27, y: 0, z: -0.45 },
        { element: 'Cl', x: -0.83, y: 1.44, z: -0.59 },
        { element: 'Br', x: -0.91, y: -1.58, z: -0.65 },
      ],
    };
    const res = symmetrize(chiral, 0.1);
    expect(res.pointGroup).toBe('C1');
    expect(res.maxDisplacement).toBe(0);
    expect(res.molecule.atoms).toEqual(chiral.atoms);
  });
});

describe('§4 Whole-job export and import', () => {
  test('createZip and readZip round-trip including a 1 MB entry', () => {
    const big = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 17) & 0xff;
    const entries = [
      { name: 'hello.txt', data: Buffer.from('Hello BrowserMO — UTF-8 ✓', 'utf8') },
      { name: 'large.bin', data: big },
    ];
    const zipped = createZip(entries);
    const out = readZip(zipped);
    expect(out).toHaveLength(2);
    expect(out[0].name).toBe('hello.txt');
    expect(out[0].data.toString('utf8')).toBe('Hello BrowserMO — UTF-8 ✓');
    expect(out[1].name).toBe('large.bin');
    expect(out[1].data.equals(big)).toBe(true);
  });

  test('rejects path-traversal and absolute paths in zip entries', () => {
    expect(() => createZip([{ name: '../escape.txt', data: Buffer.from('x') }])).toThrow();
    expect(() => createZip([{ name: '/etc/passwd', data: Buffer.from('x') }])).toThrow();

    // Craft a valid zip and tamper entry filename in central directory to '../evil.txt'
    const valid = createZip([{ name: 'good1234567', data: Buffer.from('payload') }]);
    const tampered = Buffer.from(valid);
    const needle = Buffer.from('good1234567', 'utf8');
    const bad = Buffer.from('../evil.txt', 'utf8');
    let idx = tampered.indexOf(needle);
    while (idx !== -1) {
      bad.copy(tampered, idx);
      idx = tampered.indexOf(needle, idx + needle.length);
    }
    expect(() => readZip(tampered)).toThrow(/traversal/i);
  });

  test('exportJob and importJobArchive round-trip in a temporary jobs root', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-zip-test-'));
    try {
      const queue = new NativeJobQueue(tmpRoot);
      const fixture = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'gaussian_raman_vcd.log'), 'utf8');
      const original = queue.importOutputFile('gaussian', 'Water Raman', fixture);
      queue.updateJobMeta(original.id, { notes: 'Saved note', folder: 'Spectra' });
      // Add a cube file into the job's workDir
      fs.writeFileSync(path.join(original.workDir!, 'Dt.cube'), 'synthetic cube\n', 'utf8');

      const archive = await queue.exportJob(original.id);
      const imported = queue.importJobArchive(archive);

      expect(imported.id).not.toBe(original.id);
      expect(imported.name).toBe('Water Raman');
      expect(imported.notes).toBe('Saved note');
      expect(imported.folder).toBe('Spectra');
      expect(imported.status).toBe('completed');
      expect(imported.results?.cubes?.some((c) => c.filename === 'Dt.cube')).toBe(true);

      const fullImported = await queue.getJob(imported.id);
      expect(fullImported?.outputLog).toContain('Normal termination of Gaussian');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('§5 Ab initio molecular dynamics', () => {
  test('generates xTB xcontrol with nvt=true and parses xtb.trj with three frames and energies', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-md-test-'));
    try {
      const req: JobRequest = {
        name: 'Water MD',
        engine: 'xtb',
        task: 'md',
        molecule: WATER_MOL,
        xtb: { gfnLevel: '2', threads: 2 },
        md: { ensemble: 'nvt', temperatureK: 300, timeStepFs: 1.0, totalTimePs: 1.0, dumpEveryFs: 50 },
      };
      const inp = generateEngineInput(req);
      expect(inp).toContain('--md');
      expect(inp).toContain('nvt=true');

      const plan = prepareEngineRun(req, inp, tmpDir, tmpDir);
      expect(plan.args).toContain('--md');
      expect(plan.args).toContain('xcontrol');
      const xcontrol = fs.readFileSync(path.join(tmpDir, 'xcontrol'), 'utf8');
      expect(xcontrol).toContain('$md');
      expect(xcontrol).toContain('nvt=true');
      expect(xcontrol).toContain('temp=300');

      const trjFixture = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'xtb_md.trj'), 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'xtb.trj'), trjFixture, 'utf8');
      const stdout = `
    time (ps)     <Epot>       Ekin        T/K        Etot
   0.000         -5.0704     0.00420    295.00     -5.0662
   0.050         -5.0700     0.00435    305.50     -5.0656
   0.100         -5.0702     0.00428    300.20     -5.0659

normal termination of xtb
`;
      const res = parseXtbOutput(stdout, WATER_MOL, tmpDir);
      expect(res.normalTermination).toBe(true);
      expect(res.md).toBeDefined();
      expect(res.md!.frames).toHaveLength(3);
      expect(res.md!.frames[0].energyHartree).toBeCloseTo(-5.070412, 5);
      expect(res.md!.frames[1].energyHartree).toBeCloseTo(-5.069981, 5);
      expect(res.md!.frames[2].energyHartree).toBeCloseTo(-5.070199, 5);
      expect(res.md!.temperatureK).toEqual([295, 305.5, 300.2]);

      // ORCA MD input generation
      const orcaMd = generateEngineInput({
        name: 'Water ORCA MD',
        engine: 'orca',
        task: 'md',
        molecule: WATER_MOL,
        md: { ensemble: 'nvt', temperatureK: 300, timeStepFs: 1.0, totalTimePs: 0.5, dumpEveryFs: 10 },
      });
      expect(orcaMd).toContain('! B3LYP 6-31G(d) MD');
      expect(orcaMd).toContain('thermostat berendsen 300_K');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('§6 Composite methods', () => {
  test('generates Gaussian and ORCA composite inputs and parses CBS-QB3 fixture as primary energy', () => {
    const gInp = generateEngineInput({
      name: 'Water CBS-QB3',
      engine: 'gaussian',
      task: 'composite',
      molecule: WATER_MOL,
      quantum: { method: 'B3LYP', basisSet: '6-31G(d)', memoryMb: 2048, threads: 4, compositeMethod: 'CBS-QB3' },
    });
    expect(gInp).toContain('#P CBS-QB3');
    expect(gInp).not.toContain('6-31G(d)');

    const oInp = generateEngineInput({
      name: 'Water CBS-QB3',
      engine: 'orca',
      task: 'composite',
      molecule: WATER_MOL,
      quantum: { method: 'B3LYP', basisSet: 'def2-SVP', memoryMb: 2048, threads: 4, compositeMethod: 'CBS-QB3' },
    });
    expect(oInp).toContain('! Compound[CBS-QB3]');

    const text = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'gaussian_cbsqb3.log'), 'utf8');
    const res = parseGaussianOutput(text, WATER_MOL);
    expect(res.normalTermination).toBe(true);
    expect(res.energies['CBS-QB3 (0 K)']?.value).toBeCloseTo(-76.337512, 6);
    expect(res.energies['CBS-QB3 Energy']?.value).toBeCloseTo(-76.334675, 6);
    expect(res.energies['CBS-QB3 Enthalpy']?.value).toBeCloseTo(-76.333731, 6);
    expect(res.energies['CBS-QB3 Free Energy']?.value).toBeCloseTo(-76.355128, 6);
    expect(getPrimaryEnergyHartree(res)).toBeCloseTo(-76.355128, 6);
  });
});

describe('§7 Z-matrix editor', () => {
  const assertAllPairwiseDistancesMatch = (a: Molecule, b: Molecule, tol = 1e-6) => {
    expect(b.atoms.length).toBe(a.atoms.length);
    for (let i = 0; i < a.atoms.length; i++) {
      expect(b.atoms[i].element).toBe(a.atoms[i].element);
      for (let j = i + 1; j < a.atoms.length; j++) {
        const d1 = measureDistance(a.atoms[i], a.atoms[j]);
        const d2 = measureDistance(b.atoms[i], b.atoms[j]);
        expect(Math.abs(d1 - d2)).toBeLessThan(tol);
      }
    }
  };

  test('round-trips ethanol and cyclohexane (ring) preserving every interatomic distance to 1e-6', () => {
    const ethanol: Molecule = {
      title: 'Ethanol',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: -0.748, y: 0.015, z: 0.024 },
        { element: 'C', x: 0.752, y: -0.140, z: -0.020 },
        { element: 'O', x: 1.380, y: 1.124, z: 0.110 },
        { element: 'H', x: -1.160, y: -0.985, z: -0.120 },
        { element: 'H', x: -1.075, y: 0.675, z: -0.785 },
        { element: 'H', x: -1.115, y: 0.422, z: 0.968 },
        { element: 'H', x: 1.072, y: -0.822, z: 0.778 },
        { element: 'H', x: 1.110, y: -0.562, z: -0.965 },
        { element: 'H', x: 2.330, y: 1.015, z: 0.050 },
      ],
    };
    const zEth = cartesianToZMatrix(ethanol);
    const backEth = zMatrixToCartesian(zEth);
    assertAllPairwiseDistancesMatch(ethanol, backEth, 1e-6);

    const cycFrag = FRAGMENT_LIBRARY.find((f) => f.name.toLowerCase().includes('cyclohexane'))!;
    expect(cycFrag).toBeDefined();
    const cyclohexane = fragmentToMolecule(cycFrag);
    const zCyc = cartesianToZMatrix(cyclohexane);
    const backCyc = zMatrixToCartesian(zCyc);
    assertAllPairwiseDistancesMatch(cyclohexane, backCyc, 1e-6);
  });

  test('parses Gaussian variable Z-matrix text and emits frozen constraints for PSI4, ORCA, Gaussian, and xTB', () => {
    const ztext = `
O
H 1 rOH
H 1 rOH 2 aHOH
Variables:
  rOH 0.96
Constants:
  aHOH 104.5
`;
    const rows = parseZMatrixText(ztext);
    expect(rows).toHaveLength(3);
    expect(rows[1].bond).toBeCloseTo(0.96, 6);
    expect(rows[2].angle).toBeCloseTo(104.5, 6);
    expect(rows[2].flags?.angle).toBe('F');

    const textOut = toGaussianZMatrixText(rows);
    const reparsed = parseZMatrixText(textOut);
    expect(reparsed[2].angle).toBeCloseTo(104.5, 5);

    const frozen = [
      [0, 1],
      [1, 0, 2],
    ];
    const psi4Inp = generateEngineInput({ name: 'f', engine: 'psi4', task: 'optimize', molecule: WATER_MOL, frozen });
    expect(psi4Inp).toContain('frozen_distance');
    expect(psi4Inp).toContain('frozen_bend');

    const orcaInp = generateEngineInput({ name: 'f', engine: 'orca', task: 'optimize', molecule: WATER_MOL, frozen });
    expect(orcaInp).toContain('%geom Constraints');
    expect(orcaInp).toContain('{ B 0 1 C }');
    expect(orcaInp).toContain('{ A 1 0 2 C }');

    const gaussInp = generateEngineInput({ name: 'f', engine: 'gaussian', task: 'optimize', molecule: WATER_MOL, frozen });
    expect(gaussInp).toContain('Opt=ModRedundant');
    expect(gaussInp).toContain('B 1 2 F');
    expect(gaussInp).toContain('A 2 1 3 F');

    const xtbInp = generateEngineInput({ name: 'f', engine: 'xtb', task: 'optimize', molecule: WATER_MOL, frozen });
    expect(xtbInp).toContain('$constrain');
    expect(xtbInp).toContain('distance: 1,2,auto');
    expect(xtbInp).toContain('angle: 2,1,3,auto');
  });
});

describe('§8 Extended Hückel orbitals', () => {
  test('H2 produces bonding lower than antibonding with realistic overlap and cube dimensions', () => {
    const h2: Molecule = {
      title: 'H2',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'H', x: 0, y: 0, z: 0 },
        { element: 'H', x: 0, y: 0, z: 0.74 },
      ],
    };
    const res = runExtendedHuckel(h2);
    expect(res.basis).toHaveLength(2);
    expect(res.energiesEv).toHaveLength(2);
    expect(res.homoIndex).toBe(0);
    expect(res.energiesEv[0]).toBeLessThan(-13.6);
    expect(res.energiesEv[1]).toBeGreaterThan(-13.6);
    // Bonding MO has same sign on both H 1s; antibonding has opposite sign
    expect(Math.sign(res.coefficients[0][0])).toBe(Math.sign(res.coefficients[1][0]));
    expect(Math.sign(res.coefficients[0][1])).toBe(-Math.sign(res.coefficients[1][1]));

    const s12 = contractedOverlap(res.basis[0], res.basis[1]);
    expect(s12).toBeGreaterThan(0.55);
    expect(s12).toBeLessThan(0.8);

    const cube = huckelOrbitalCube(res, 0, h2, 0.5);
    // span: x=0 (+6 pad -> 6/0.5 + 1 = 13), y=13, z=0.74+6=6.74 (ceil(13.48)+1 = 15)
    expect(cube.dims).toEqual([13, 13, 15]);
    expect(cube.values.length).toBe(13 * 13 * 15);
    expect(cube.maxVal).toBeGreaterThan(0.1);

    const dens = huckelDensityCube(res, h2, 0.5);
    expect(dens.dims).toEqual([13, 13, 15]);
    expect(dens.minVal).toBeGreaterThanOrEqual(0);
    expect(dens.maxVal).toBeGreaterThan(0.1);
  });

  test('ethylene HOMO is pure pi (pz perpendicular to molecular xy plane)', () => {
    const ethylene: Molecule = {
      title: 'Ethylene',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: -0.6695, y: 0, z: 0 },
        { element: 'C', x: 0.6695, y: 0, z: 0 },
        { element: 'H', x: -1.234, y: 0.929, z: 0 },
        { element: 'H', x: -1.234, y: -0.929, z: 0 },
        { element: 'H', x: 1.234, y: 0.929, z: 0 },
        { element: 'H', x: 1.234, y: -0.929, z: 0 },
      ],
    };
    const res = runExtendedHuckel(ethylene);
    expect(res.nElectrons).toBe(12);
    expect(res.homoIndex).toBe(5);
    const homo = res.homoIndex;
    for (let mu = 0; mu < res.basis.length; mu++) {
      const bf = res.basis[mu];
      const coeff = Math.abs(res.coefficients[mu][homo]);
      if (bf.element === 'C' && bf.type === 'pz') {
        expect(coeff).toBeGreaterThan(0.5);
      } else {
        expect(coeff).toBeLessThan(1e-5);
      }
    }
  });

  test('computes electron count properly for charged species and rejects unparametrized elements', () => {
    const h3oPlus: Molecule = {
      title: 'H3O+',
      charge: 1,
      multiplicity: 1,
      atoms: [
        { element: 'O', x: 0, y: 0, z: 0 },
        { element: 'H', x: 0.96, y: 0, z: 0.2 },
        { element: 'H', x: -0.48, y: 0.83, z: 0.2 },
        { element: 'H', x: -0.48, y: -0.83, z: 0.2 },
      ],
    };
    const res = runExtendedHuckel(h3oPlus);
    // O(6) + 3*H(1) - charge(1) = 8 valence electrons -> 4 doubly occupied MOs (homoIndex = 3)
    expect(res.nElectrons).toBe(8);
    expect(res.homoIndex).toBe(3);

    expect(() =>
      runExtendedHuckel({ title: 'Fe', charge: 0, multiplicity: 1, atoms: [{ element: 'Fe', x: 0, y: 0, z: 0 }] }),
    ).toThrow(/no parameters/i);
  });
});

describe('§9 Periodic structures', () => {
  test('CIF -> lattice -> CIF round-trip preserves cell parameters and fractional positions', () => {
    const cifIn = `data_si_hex
_cell_length_a 3.8400
_cell_length_b 3.8400
_cell_length_c 6.2700
_cell_angle_alpha 90.0
_cell_angle_beta 90.0
_cell_angle_gamma 120.0
loop_
  _atom_site_label
  _atom_site_type_symbol
  _atom_site_fract_x
  _atom_site_fract_y
  _atom_site_fract_z
  Si1 Si 0.333333 0.666667 0.250000
  Si2 Si 0.666667 0.333333 0.750000
`;
    const mol1 = parseCif(cifIn);
    expect(mol1.lattice).toBeDefined();
    const p1 = latticeParametersFromVectors(mol1.lattice!);
    expect(p1.a).toBeCloseTo(3.84, 4);
    expect(p1.gamma).toBeCloseTo(120, 3);

    const cifOut = toCif(mol1);
    const mol2 = parseCif(cifOut);
    expect(mol2.lattice).toBeDefined();
    const p2 = latticeParametersFromVectors(mol2.lattice!);
    expect(p2.a).toBeCloseTo(p1.a, 4);
    expect(p2.b).toBeCloseTo(p1.b, 4);
    expect(p2.c).toBeCloseTo(p1.c, 4);
    expect(p2.gamma).toBeCloseTo(p1.gamma, 3);
    expect(mol2.atoms).toHaveLength(2);
    expect(Math.hypot(mol2.atoms[0].x - mol1.atoms[0].x, mol2.atoms[0].y - mol1.atoms[0].y, mol2.atoms[0].z - mol1.atoms[0].z)).toBeLessThan(1e-4);
  });

  test('POSCAR round-trip preserves lattice and atoms', () => {
    const siCell: Molecule = {
      title: 'Si diamond',
      charge: 0,
      multiplicity: 1,
      lattice: { a: [5.43, 0, 0], b: [0, 5.43, 0], c: [0, 0, 5.43], pbc: [true, true, true] },
      atoms: [
        { element: 'Si', x: 0, y: 0, z: 0 },
        { element: 'Si', x: 1.3575, y: 1.3575, z: 1.3575 },
      ],
    };
    const poscar = toPoscar(siCell);
    const back = parsePoscar(poscar);
    expect(back.lattice?.a[0]).toBeCloseTo(5.43, 4);
    expect(back.atoms).toHaveLength(2);
    expect(back.atoms[1].x).toBeCloseTo(1.3575, 4);
  });

  test('infers minimum-image bonds across periodic cell boundaries', () => {
    const lat = { a: [5.0, 0, 0] as [number, number, number], b: [0, 5.0, 0] as [number, number, number], c: [0, 0, 5.0] as [number, number, number], pbc: [true, true, true] as [boolean, boolean, boolean] };
    const atoms: Atom[] = [
      { element: 'C', x: 0.2, y: 2.5, z: 2.5 },
      { element: 'C', x: 4.7, y: 2.5, z: 2.5 }, // 4.5 Å raw, 0.5 Å? wait: 5.0 - 4.5 = 0.5; use 3.7 -> 5.0 - 3.5 = 1.5 Å
    ];
    atoms[1].x = 3.7;
    // Direct distance is 3.5 Å (no bond), minimum-image distance across x boundary is 1.5 Å (C-C bond!)
    expect(inferBonds(atoms)).toHaveLength(0);
    const pbcBonds = inferBonds(atoms, lat);
    expect(pbcBonds).toHaveLength(1);
    expect(pbcBonds[0]).toEqual({ a: 0, b: 1, order: 1 });
  });

  test('parses PWscf .dos fixture and vc-relax final coordinates', () => {
    const dosText = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'pwscf_sample.dos'), 'utf8');
    const dos = parsePwscfDos(dosText);
    expect(dos).toBeDefined();
    expect(dos!.fermiEv).toBeCloseTo(6.425, 3);
    expect(dos!.energiesEv).toHaveLength(6);
    expect(dos!.total[2]).toBeCloseTo(1.15, 3);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-pwscf-'));
    try {
      fs.writeFileSync(path.join(tmpDir, 'pwscf.dos'), dosText, 'utf8');
      const pwOut = `
!    total energy              =     -15.84215000 Ry
     the Fermi energy is     6.4250 ev
Begin final coordinates
CELL_PARAMETERS (angstrom)
   5.410000   0.000000   0.000000
   0.000000   5.410000   0.000000
   0.000000   0.000000   5.410000
ATOMIC_POSITIONS (angstrom)
Si   0.000000   0.000000   0.000000
Si   1.352500   1.352500   1.352500
End final coordinates
   JOB DONE.
`;
      const res = parsePwscfOutput(pwOut, WATER_MOL, tmpDir);
      expect(res.normalTermination).toBe(true);
      expect(res.energies['Total Energy']?.value).toBeCloseTo(-15.84215, 4);
      expect(res.finalLattice?.a[0]).toBeCloseTo(5.41, 4);
      expect(res.finalMolecule?.atoms).toHaveLength(2);
      expect(res.dos?.fermiEv).toBeCloseTo(6.425, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('§10 NBO, NTO and Fukui densities', () => {
  test('parses Gaussian NBO summary fixture (NPA charges, NBOs, and E(2) interactions)', () => {
    const text = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'gaussian_nbo.log'), 'utf8');
    const res = parseGaussianOutput(text, WATER_MOL);
    expect(res.normalTermination).toBe(true);
    expect(res.naturalCharges).toHaveLength(3);
    expect(res.naturalCharges![0].charge).toBeCloseTo(-0.92412, 4);
    expect(res.nbos).toHaveLength(6);
    expect(res.nbos![0].type).toBe('BD');
    expect(res.nbos![0].atoms).toEqual([0, 1]);
    expect(res.nbos![3].type).toBe('LP');
    expect(res.nboInteractions).toHaveLength(2);
    expect(res.nboInteractions![0].energyKcal).toBeCloseTo(4.25, 2);

    const gNbo = generateEngineInput({
      name: 'nbo',
      engine: 'gaussian',
      task: 'energy',
      molecule: WATER_MOL,
      analysis: { nbo: true },
    });
    expect(gNbo).toContain('Pop=NBO');
  });

  test('ORCA NTO input generation, postRun hook, and NTO cube labelling', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsermo-nto-'));
    try {
      const req: JobRequest = {
        name: 'nto',
        engine: 'orca',
        task: 'excited',
        molecule: WATER_MOL,
        excited: { nStates: 2 },
        analysis: { nto: true },
      };
      const inp = generateEngineInput(req);
      expect(inp).toContain('donto true');
      const plan = prepareEngineRun(req, inp, tmpDir, tmpDir);
      expect(plan.postRun).toHaveLength(2);
      expect(plan.postRun![0].exe).toBe('orca_plot');
      expect(labelCubeFilename('input.s1.nto.hole.cube')).toBe('State 1 hole');
      expect(labelCubeFilename('input.s2.nto.particle.cube')).toBe('State 2 particle');
      expect(labelCubeFilename('fukui_plus.cube')).toContain('Fukui f⁺');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Fukui cube grid subtraction and condensed Fukui indices', () => {
    const makeCube = (vals: number[]) =>
      [
        'Comment 1',
        'Comment 2',
        '   1    0.000000    0.000000    0.000000',
        '   2    0.500000    0.000000    0.000000',
        '   2    0.000000    0.500000    0.000000',
        '   2    0.000000    0.000000    0.500000',
        '   8    8.000000    0.000000    0.000000    0.000000',
        vals.map((v) => v.toFixed(6)).join(' '),
      ].join('\n');

    const cubeAnion = makeCube([1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0]);
    const cubeNeutral = makeCube([0.4, 1.5, 2.0, 3.5, 4.0, 5.5, 6.0, 7.5]);
    const diff = subtractCubeFiles(cubeAnion, cubeNeutral, 'Fukui f+');
    const lines = diff.trim().split('\n');
    const nums = lines.slice(7).join(' ').trim().split(/\s+/).map(Number);
    expect(nums).toHaveLength(8);
    expect(nums[0]).toBeCloseTo(0.6, 4);
    expect(nums[1]).toBeCloseTo(0.5, 4);
    expect(nums[2]).toBeCloseTo(1.0, 4);

    const qN = [
      { atomIndex: 0, element: 'O', charge: -0.6 },
      { atomIndex: 1, element: 'H', charge: 0.3 },
      { atomIndex: 2, element: 'H', charge: 0.3 },
    ];
    const qAnion = [
      { atomIndex: 0, element: 'O', charge: -1.1 },
      { atomIndex: 1, element: 'H', charge: 0.05 },
      { atomIndex: 2, element: 'H', charge: 0.05 },
    ];
    const qCation = [
      { atomIndex: 0, element: 'O', charge: 0.1 },
      { atomIndex: 1, element: 'H', charge: 0.45 },
      { atomIndex: 2, element: 'H', charge: 0.45 },
    ];
    const indices = computeCondensedFukui(qN, qAnion, qCation);
    expect(indices).toHaveLength(3);
    // f+ = q(N) - q(N+1) = -0.6 - (-1.1) = +0.5
    expect(indices[0].fPlus).toBeCloseTo(0.5, 6);
    // f- = q(N-1) - q(N) = 0.1 - (-0.6) = +0.7
    expect(indices[0].fMinus).toBeCloseTo(0.7, 6);
    expect(indices[0].fDual).toBeCloseTo(-0.2, 6);
  });
});

describe('§11 ONIOM / QM-MM layers', () => {
  const ethaneLayered: Molecule = {
    title: 'Layered Ethane',
    charge: 0,
    multiplicity: 1,
    atoms: [
      { element: 'C', x: 0, y: 0, z: 0, layer: 'H' },
      { element: 'C', x: 1.54, y: 0, z: 0, layer: 'L' },
      { element: 'H', x: -0.36, y: 1.03, z: 0, layer: 'H' },
      { element: 'H', x: -0.36, y: -0.51, z: 0.89, layer: 'H' },
      { element: 'H', x: -0.36, y: -0.51, z: -0.89, layer: 'H' },
      { element: 'H', x: 1.90, y: -1.03, z: 0, layer: 'L' },
      { element: 'H', x: 1.90, y: 0.51, z: 0.89, layer: 'L' },
      { element: 'H', x: 1.90, y: 0.51, z: -0.89, layer: 'L' },
    ],
  };

  test('detects link atom across high-low bond and generates Gaussian ONIOM & ORCA QM/XTB inputs', () => {
    const links = detectOniomLinkAtoms(ethaneLayered);
    expect(links).toHaveLength(1);
    expect(links[0]).toEqual({ lowAtom: 1, highPartner: 0, linkElement: 'H' });

    const gInp = generateEngineInput({
      name: 'Ethane ONIOM',
      engine: 'gaussian',
      task: 'energy',
      molecule: ethaneLayered,
      oniom: {
        high: 'B3LYP/6-31G(d)',
        low: 'UFF',
        charges: { high: [0, 1], low: [0, 1] },
      },
    });
    expect(gInp).toContain('#P ONIOM(B3LYP/6-31G(d):UFF)');
    expect(gInp).toContain('0 1 0 1 0 1');
    // Low atom 2 (C at 1.54) has link atom H bonded to high atom 1
    expect(gInp).toMatch(/C\s+0\s+1\.54000000\s+0\.00000000\s+0\.00000000\s+L\s+H\s+1/);

    const oInp = generateEngineInput({
      name: 'Ethane QM/XTB',
      engine: 'orca',
      task: 'energy',
      molecule: ethaneLayered,
      oniom: {
        high: 'B3LYP/def2-SVP',
        low: 'XTB',
        charges: { high: [0, 1], low: [0, 1] },
      },
    });
    expect(oInp).toContain('! QM/XTB B3LYP def2-SVP');
    expect(oInp).toContain('QMAtoms {0 2 3 4} end');
    expect(oInp).toContain('Charge_Total 0');
  });

  test('parses Gaussian ONIOM extrapolated energy as primary energy and round-trips PDB layers', () => {
    const text = fs.readFileSync(path.join(import.meta.dir, 'fixtures', 'gaussian_oniom.log'), 'utf8');
    const res = parseGaussianOutput(text, ethaneLayered);
    expect(res.normalTermination).toBe(true);
    expect(res.energies['ONIOM Energy']?.value).toBeCloseTo(-40.5156222, 6);
    expect(res.energies['ONIOM Gridpoint 2 (high/model)']?.value).toBeCloseTo(-40.5183892, 6);
    expect(getPrimaryEnergyHartree(res)).toBeCloseTo(-40.5156222, 6);

    const mixed: Molecule = {
      ...ethaneLayered,
      atoms: ethaneLayered.atoms.map((a, idx) => (idx === 5 ? { ...a, layer: 'M' } : a)),
    };
    const pdb = toPdb(mixed);
    const reparsed = parsePdb(pdb);
    expect(reparsed.atoms[0].layer).toBe('H');
    expect(reparsed.atoms[1].layer).toBe('L');
    expect(reparsed.atoms[5].layer).toBe('M');
  });
});
