import { describe, expect, it } from 'bun:test';
import type { Molecule } from '../shared/types';
import { extractIsosurfaceMesh, parseCubeFile } from '../src/chemistry/cubeParser';
import {
  measureAngle,
  measureDihedral,
  measureDistance,
  parseCif,
  parseMolBlock,
  parsePdb,
  toCif,
  toMolBlock,
  toPdb,
} from '../src/chemistry/formats';
import { FRAGMENT_LIBRARY, fragmentToMolecule } from '../src/chemistry/fragments';
import { suggestFrequencyScaleFactor } from '../src/chemistry/freqScaling';
import {
  deleteAtomsPreservingBonds,
  detectPointGroup,
  setBondAngle,
  setBondDistance,
  setDihedralAngle,
  validateSpinMultiplicity,
} from '../src/chemistry/geometryOps';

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

// Staggered ethane (D3d): C0 at (0,0,-0.77), C1 at (0,0,+0.77)
function makeStaggeredEthane(): Molecule {
  const rCC = 1.54;
  const rCH = 1.09;
  const tet = (109.47122 * Math.PI) / 180;
  const sinT = Math.sin(Math.PI - tet);
  const cosT = Math.cos(Math.PI - tet);
  const atoms = [
    { element: 'C', x: 0, y: 0, z: -rCC / 2 },
    { element: 'C', x: 0, y: 0, z: rCC / 2 },
  ];
  for (let k = 0; k < 3; k++) {
    const phi = (k * 2 * Math.PI) / 3;
    atoms.push({
      element: 'H',
      x: rCH * sinT * Math.cos(phi),
      y: rCH * sinT * Math.sin(phi),
      z: -rCC / 2 - rCH * cosT,
    });
  }
  for (let k = 0; k < 3; k++) {
    const phi = (k * 2 * Math.PI) / 3 + Math.PI / 3;
    atoms.push({
      element: 'H',
      x: rCH * sinT * Math.cos(phi),
      y: rCH * sinT * Math.sin(phi),
      z: rCC / 2 + rCH * cosT,
    });
  }
  return {
    title: 'Ethane',
    charge: 0,
    multiplicity: 1,
    atoms,
    bonds: [
      { a: 0, b: 1, order: 1 },
      { a: 0, b: 2, order: 1 },
      { a: 0, b: 3, order: 1 },
      { a: 0, b: 4, order: 1 },
      { a: 1, b: 5, order: 1 },
      { a: 1, b: 6, order: 1 },
      { a: 1, b: 7, order: 1 },
    ],
  };
}

describe('Geometry internal coordinate setters', () => {
  it('sets distance, angle, and dihedral to within 1e-6 and moves attached fragments', () => {
    const stretchedWater = setBondDistance(WATER, 0, 1, 1.25);
    expect(Math.abs(measureDistance(stretchedWater.atoms[0], stretchedWater.atoms[1]) - 1.25)).toBeLessThan(1e-6);

    const bentWater = setBondAngle(WATER, 1, 0, 2, 120.0);
    expect(Math.abs((measureAngle(bentWater.atoms[1], bentWater.atoms[0], bentWater.atoms[2]) ?? 0) - 120.0)).toBeLessThan(1e-6);

    const ethane = makeStaggeredEthane();
    const origCH = measureDistance(ethane.atoms[1], ethane.atoms[5]);
    const stretchedEthane = setBondDistance(ethane, 0, 1, 2.1);
    expect(Math.abs(measureDistance(stretchedEthane.atoms[0], stretchedEthane.atoms[1]) - 2.1)).toBeLessThan(1e-6);
    // C1–H5 must move along with C1 so its length is unchanged
    expect(Math.abs(measureDistance(stretchedEthane.atoms[1], stretchedEthane.atoms[5]) - origCH)).toBeLessThan(1e-6);

    // Twist dihedral H2–C0–C1–H5 from 60° to 0° (eclipsed)
    const twisted = setDihedralAngle(ethane, 2, 0, 1, 5, 0.0);
    const dih = measureDihedral(twisted.atoms[2], twisted.atoms[0], twisted.atoms[1], twisted.atoms[5]);
    expect(Math.abs(dih ?? 999)).toBeLessThan(1e-6);
    // H6 and H7 attached to C1 should have rotated with H5, preserving H5–H6 distance
    const origHH = measureDistance(ethane.atoms[5], ethane.atoms[6]);
    expect(Math.abs(measureDistance(twisted.atoms[5], twisted.atoms[6]) - origHH)).toBeLessThan(1e-6);
  });

  it('falls back to moving a single atom when stretching a bond inside a ring', () => {
    const cycFrag = FRAGMENT_LIBRARY.find((f) => f.name.toLowerCase().includes('cyclohexane'))!;
    const cyc = fragmentToMolecule(cycFrag);
    // Atoms 0 and 1 are adjacent ring carbons
    const moved = setBondDistance(cyc, 0, 1, 2.0);
    expect(Math.abs(measureDistance(moved.atoms[0], moved.atoms[1]) - 2.0)).toBeLessThan(1e-6);
    let movedCount = 0;
    for (let i = 0; i < cyc.atoms.length; i++) {
      if (measureDistance(cyc.atoms[i], moved.atoms[i]) > 1e-6) movedCount++;
    }
    expect(movedCount).toBe(1);
  });
});

describe('Spin multiplicity validation & atom deletion', () => {
  it('validates electron parity for water, OH radical, and triplet O2', () => {
    const waterDoublet: Molecule = { ...WATER, multiplicity: 2 };
    expect(validateSpinMultiplicity(waterDoublet).ok).toBe(false);

    const ohRadical: Molecule = {
      title: 'OH',
      charge: 0,
      multiplicity: 2,
      atoms: [
        { element: 'O', x: 0, y: 0, z: 0 },
        { element: 'H', x: 0.97, y: 0, z: 0 },
      ],
    };
    expect(validateSpinMultiplicity(ohRadical).ok).toBe(true);

    const o2Triplet: Molecule = {
      title: 'O2',
      charge: 0,
      multiplicity: 3,
      atoms: [
        { element: 'O', x: 0, y: 0, z: 0 },
        { element: 'O', x: 1.21, y: 0, z: 0 },
      ],
    };
    expect(validateSpinMultiplicity(o2Triplet).ok).toBe(true);
  });

  it('remaps bond indices cleanly in deleteAtomsPreservingBonds', () => {
    const chain: Molecule = {
      title: 'Chain',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'C', x: 1.5, y: 0, z: 0 },
        { element: 'N', x: 3.0, y: 0, z: 0 },
        { element: 'O', x: 4.2, y: 0, z: 0 },
      ],
      bonds: [
        { a: 0, b: 1, order: 1 },
        { a: 1, b: 2, order: 1 },
        { a: 2, b: 3, order: 2 },
      ],
    };
    const pruned = deleteAtomsPreservingBonds(chain, [0, 1]);
    expect(pruned.atoms.map((a) => a.element)).toEqual(['N', 'O']);
    expect(pruned.bonds).toEqual([{ a: 0, b: 1, order: 2 }]);
  });
});

describe('Point group detection', () => {
  it('identifies standard symmetric molecules', () => {
    // Water -> C2v
    expect(detectPointGroup(WATER.atoms).pointGroup).toBe('C2v');

    // NH3 -> C3v
    const nh3 = [
      { element: 'N', x: 0, y: 0, z: 0.38 },
      { element: 'H', x: 0.94, y: 0, z: 0 },
      { element: 'H', x: -0.47, y: 0.814, z: 0 },
      { element: 'H', x: -0.47, y: -0.814, z: 0 },
    ];
    expect(detectPointGroup(nh3).pointGroup).toBe('C3v');

    // CH4 -> Td
    const ch4 = [
      { element: 'C', x: 0, y: 0, z: 0 },
      { element: 'H', x: 0.63, y: 0.63, z: 0.63 },
      { element: 'H', x: 0.63, y: -0.63, z: -0.63 },
      { element: 'H', x: -0.63, y: 0.63, z: -0.63 },
      { element: 'H', x: -0.63, y: -0.63, z: 0.63 },
    ];
    expect(detectPointGroup(ch4).pointGroup).toBe('Td');

    // Benzene -> D6h
    const benzene = [];
    for (let k = 0; k < 6; k++) {
      const th = (k * Math.PI) / 3;
      benzene.push({ element: 'C', x: 1.39 * Math.cos(th), y: 1.39 * Math.sin(th), z: 0 });
      benzene.push({ element: 'H', x: 2.48 * Math.cos(th), y: 2.48 * Math.sin(th), z: 0 });
    }
    expect(detectPointGroup(benzene).pointGroup).toBe('D6h');

    // CO2 -> D∞h
    const co2 = [
      { element: 'C', x: 0, y: 0, z: 0 },
      { element: 'O', x: 0, y: 0, z: 1.16 },
      { element: 'O', x: 0, y: 0, z: -1.16 },
    ];
    expect(detectPointGroup(co2).pointGroup).toBe('D∞h');

    // SF6 -> Oh
    const sf6 = [
      { element: 'S', x: 0, y: 0, z: 0 },
      { element: 'F', x: 1.56, y: 0, z: 0 },
      { element: 'F', x: -1.56, y: 0, z: 0 },
      { element: 'F', x: 0, y: 1.56, z: 0 },
      { element: 'F', x: 0, y: -1.56, z: 0 },
      { element: 'F', x: 0, y: 0, z: 1.56 },
      { element: 'F', x: 0, y: 0, z: -1.56 },
    ];
    expect(detectPointGroup(sf6).pointGroup).toBe('Oh');

    // Staggered ethane -> D3d
    expect(detectPointGroup(makeStaggeredEthane().atoms).pointGroup).toBe('D3d');
  });
});

describe('Structure formats (MOL M CHG, PDB, CIF)', () => {
  it('round-trips MOL formal charges via M  CHG', () => {
    const nh4: Molecule = {
      title: 'Ammonium',
      charge: 1,
      multiplicity: 1,
      atoms: [
        { element: 'N', x: 0, y: 0, z: 0, formalCharge: 1 },
        { element: 'H', x: 0.6, y: 0.6, z: 0.6 },
        { element: 'H', x: 0.6, y: -0.6, z: -0.6 },
        { element: 'H', x: -0.6, y: 0.6, z: -0.6 },
        { element: 'H', x: -0.6, y: -0.6, z: 0.6 },
      ],
      bonds: [
        { a: 0, b: 1, order: 1 },
        { a: 0, b: 2, order: 1 },
        { a: 0, b: 3, order: 1 },
        { a: 0, b: 4, order: 1 },
      ],
    };
    const molText = toMolBlock(nh4);
    expect(molText).toContain('M  CHG');
    const parsed = parseMolBlock(molText);
    expect(parsed.charge).toBe(1);
    expect(parsed.atoms[0].formalCharge).toBe(1);
  });

  it('round-trips PDB atoms and bond orders', () => {
    const formaldehyde: Molecule = {
      title: 'Formaldehyde',
      charge: 0,
      multiplicity: 1,
      atoms: [
        { element: 'C', x: 0, y: 0, z: 0 },
        { element: 'O', x: 1.21, y: 0, z: 0 },
        { element: 'H', x: -0.55, y: 0.94, z: 0 },
        { element: 'H', x: -0.55, y: -0.94, z: 0 },
      ],
      bonds: [
        { a: 0, b: 1, order: 2 },
        { a: 0, b: 2, order: 1 },
        { a: 0, b: 3, order: 1 },
      ],
    };
    const pdb = toPdb(formaldehyde);
    const parsed = parsePdb(pdb);
    expect(parsed.atoms).toHaveLength(4);
    expect(parsed.atoms.map((a) => a.element)).toEqual(['C', 'O', 'H', 'H']);
    const coBond = parsed.bonds?.find((b) => (b.a === 0 && b.b === 1) || (b.a === 1 && b.b === 0));
    expect(coBond?.order).toBe(2);
  });

  it('round-trips CIF coordinates up to a uniform translation', () => {
    const cif = toCif(WATER);
    const parsed = parseCif(cif);
    expect(parsed.atoms).toHaveLength(3);
    const dx = parsed.atoms[0].x - WATER.atoms[0].x;
    const dy = parsed.atoms[0].y - WATER.atoms[0].y;
    const dz = parsed.atoms[0].z - WATER.atoms[0].z;
    for (let i = 0; i < WATER.atoms.length; i++) {
      expect(parsed.atoms[i].element).toBe(WATER.atoms[i].element);
      expect(parsed.atoms[i].x - WATER.atoms[i].x).toBeCloseTo(dx, 3);
      expect(parsed.atoms[i].y - WATER.atoms[i].y).toBeCloseTo(dy, 3);
      expect(parsed.atoms[i].z - WATER.atoms[i].z).toBeCloseTo(dz, 3);
    }
  });
});

describe('Isosurface mesh & frequency scaling', () => {
  it('computes outward gradient normals and vertex colors for a synthetic spherical cube', () => {
    const makeCubeText = (fn: (x: number, y: number, z: number) => number) => {
      const header = [
        'Synthetic sphere',
        'test',
        '    1   -3.0   -3.0   -3.0',
        '    7    1.0    0.0    0.0',
        '    7    0.0    1.0    0.0',
        '    7    0.0    0.0    1.0',
        '    1    1.0    0.0    0.0    0.0',
      ];
      const vals: number[] = [];
      for (let ix = 0; ix < 7; ix++) {
        for (let iy = 0; iy < 7; iy++) {
          for (let iz = 0; iz < 7; iz++) {
            vals.push(fn(ix - 3, iy - 3, iz - 3));
          }
        }
      }
      return [...header, vals.map((v) => v.toFixed(6)).join(' ')].join('\n');
    };

    const densityCube = parseCubeFile(makeCubeText((x, y, z) => Math.exp(-0.4 * (x * x + y * y + z * z))));
    const espCube = parseCubeFile(makeCubeText((x) => x * 0.05));

    const mesh = extractIsosurfaceMesh(densityCube, 0.4, 1, espCube);
    expect(mesh.positions.length).toBeGreaterThan(0);
    expect(mesh.normals.length).toBe(mesh.positions.length);
    expect(mesh.colors?.length).toBe(mesh.positions.length);
    expect(mesh.indices?.length ?? 0).toBeGreaterThan(0);
    // Indexed welding shares grid-edge vertices across triangles
    expect(mesh.positions.length / 3).toBeLessThan(mesh.indices!.length);

    // For a sphere centered at origin, outward normal n · p > 0 at every vertex
    let outward = 0;
    const count = mesh.positions.length / 3;
    for (let i = 0; i < count; i++) {
      const dot =
        mesh.positions[i * 3] * mesh.normals[i * 3] +
        mesh.positions[i * 3 + 1] * mesh.normals[i * 3 + 1] +
        mesh.positions[i * 3 + 2] * mesh.normals[i * 3 + 2];
      if (dot > 0) outward++;
    }
    expect(outward / count).toBeGreaterThan(0.95);
  });

  it('returns the CCCBDB frequency scale factor for B3LYP/6-31G(d)', () => {
    const res = suggestFrequencyScaleFactor('B3LYP', '6-31G(d)');
    expect(res.factor).toBeCloseTo(0.960, 3);
    expect(res.source).toBe('B3LYP/6-31G*');
  });
});
