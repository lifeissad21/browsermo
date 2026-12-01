import fs from 'node:fs';
import path from 'node:path';
import type { Atom, CubeMetadata, EngineId, JobRequest, Molecule, ParsedResults } from '../../shared/types.js';
import { parseGaussianOutput } from './gaussian.js';
import { parseOrcaOutput } from './orca.js';
import { parseAseOutput, parseMopacOutput, parseNwchemOutput, parsePwscfOutput, parseVaspOutput } from './otherParsers.js';
import { generatePsi4Input, parsePsi4Output } from './psi4.js';
import { toPoscar } from '../../src/chemistry/formats.js';
import { detectOniomLinkAtoms, setInternal } from '../../src/chemistry/geometryOps.js';
import { parseXtbOutput } from './xtb.js';

export function formatXyz(molecule: Molecule): string {
  const comment = (molecule.title || 'BrowserMO').replace(/[\r\n]+/g, ' ');
  const rows = molecule.atoms.map(
    (a) =>
      `${a.element.padEnd(2)} ${a.x.toFixed(8).padStart(14)} ${a.y.toFixed(8).padStart(14)} ${a.z.toFixed(8).padStart(14)}`,
  );
  return `${molecule.atoms.length}\n${comment}\n${rows.join('\n')}\n`;
}

export function parseXyzText(xyzText: string): Atom[] {
  const lines = xyzText.replace(/\r\n/g, '\n').trim().split('\n');
  if (lines.length < 3) return [];
  const count = Number.parseInt(lines[0].trim(), 10);
  if (!Number.isInteger(count) || count <= 0) return [];
  const atoms: Atom[] = [];
  for (let i = 0; i < count && i + 2 < lines.length; i++) {
    const parts = lines[i + 2].trim().split(/\s+/);
    if (parts.length < 4) continue;
    atoms.push({ element: parts[0], x: Number(parts[1]), y: Number(parts[2]), z: Number(parts[3]) });
  }
  return atoms;
}

function formatBareCoords(molecule: Molecule): string {
  return molecule.atoms
    .map(
      (a) =>
        `  ${a.element.padEnd(2)} ${a.x.toFixed(8).padStart(14)} ${a.y.toFixed(8).padStart(14)} ${a.z.toFixed(8).padStart(14)}`,
    )
    .join('\n');
}

function formatPwscfInput(req: JobRequest, calcOverride?: string, kpointsOverride?: [number, number, number]): string {
  const uniqueElems = [...new Set(req.molecule.atoms.map((a) => a.element))];
  const calcType =
    calcOverride ??
    (req.task === 'vc_relax' ? 'vc-relax' : req.task === 'optimize' ? 'relax' : 'scf');
  const species = uniqueElems.map((el) => `  ${el} 1.0 ${el}.UPF`).join('\n');
  const ecut = req.periodic?.ecutwfc ?? 40.0;
  const lat = req.molecule.lattice;
  const cellBlock = lat
    ? [
        `  ${lat.a[0].toFixed(6)} ${lat.a[1].toFixed(6)} ${lat.a[2].toFixed(6)}`,
        `  ${lat.b[0].toFixed(6)} ${lat.b[1].toFixed(6)} ${lat.b[2].toFixed(6)}`,
        `  ${lat.c[0].toFixed(6)} ${lat.c[1].toFixed(6)} ${lat.c[2].toFixed(6)}`,
      ].join('\n')
    : '  12.0 0.0 0.0\n  0.0 12.0 0.0\n  0.0 0.0 12.0';
  const extraBlocks =
    calcType === 'vc-relax'
      ? '&IONS\n/\n&CELL\n/\n'
      : calcType === 'relax'
        ? '&IONS\n/\n'
        : '';
  const kpts = kpointsOverride ?? req.periodic?.kpoints;
  const kpointsBlock =
    kpts && (kpts[0] > 1 || kpts[1] > 1 || kpts[2] > 1)
      ? `K_POINTS automatic\n  ${kpts[0]} ${kpts[1]} ${kpts[2]} 0 0 0`
      : 'K_POINTS gamma';
  const coords = formatBareCoords(req.molecule);
  return `&CONTROL\n  title = '${req.name || req.molecule.title}',\n  prefix = 'pwscf',\n  calculation = '${calcType}',\n  restart_mode = 'from_scratch',\n/\n&SYSTEM\n  ibrav = 0,\n  nat = ${req.molecule.atoms.length},\n  ntyp = ${uniqueElems.length},\n  ecutwfc = ${ecut.toFixed(1)},\n/\n&ELECTRONS\n/\n${extraBlocks}CELL_PARAMETERS angstrom\n${cellBlock}\nATOMIC_SPECIES\n${species}\nATOMIC_POSITIONS angstrom\n${coords}\n${kpointsBlock}\n`;
}

function formatXtbMdControl(req: JobRequest): string {
  const md = req.md ?? { ensemble: 'nvt', temperatureK: 300, timeStepFs: 1.0, totalTimePs: 1.0, dumpEveryFs: 50 };
  return [
    '$md',
    `  temp=${md.temperatureK}`,
    `  time=${md.totalTimePs}`,
    `  dump=${md.dumpEveryFs}`,
    `  step=${md.timeStepFs}`,
    '  velo=false',
    `  nvt=${md.ensemble === 'nvt' ? 'true' : 'false'}`,
    '  hmass=4',
    '  shake=2',
    '  sccacc=2.0',
    '$end',
    '',
  ].join('\n');
}

function formatXtbFrozenControl(req: JobRequest): string | undefined {
  const frozen = (req.frozen ?? []).filter((c) => [2, 3, 4].includes(c.length));
  if (frozen.length === 0) return undefined;
  const lines = ['$constrain', '  force constant=1.0'];
  for (const c of frozen) {
    const kind = c.length === 2 ? 'distance' : c.length === 3 ? 'angle' : 'dihedral';
    lines.push(`  ${kind}: ${c.map((i) => i + 1).join(',')},auto`);
  }
  lines.push('$end', '');
  return lines.join('\n');
}

function formatXtbScanControl(req: JobRequest): string | undefined {
  const scan = req.scan;
  if (!scan || ![2, 3, 4].includes(scan.atoms.length)) return undefined;
  const kind = scan.atoms.length === 2 ? 'distance' : scan.atoms.length === 3 ? 'angle' : 'dihedral';
  const oneBased = scan.atoms.map((i) => i + 1).join(',');
  // xTB's third number is the number of points; BrowserMO's "steps" counts intervals
  const points = Math.max(1, Math.round(scan.steps || 10)) + 1;
  return [
    '$constrain',
    '  force constant=1.0',
    `  ${kind}: ${oneBased},auto`,
    '$scan',
    `  1: ${scan.start.toFixed(4)},${scan.end.toFixed(4)},${points}`,
    '$end',
    '',
  ].join('\n');
}

export function generateEngineInput(rawReq: JobRequest): string {
  // Scans start from the requested start value. Gaussian's ModRedundant scan steps from the
  // geometry as given, so the structure is moved to the start value first (harmless elsewhere).
  let req = rawReq;
  if (rawReq.task === 'scan' && rawReq.scan && [2, 3, 4].includes(rawReq.scan.atoms.length) && rawReq.engine !== 'psi4') {
    try {
      req = { ...rawReq, molecule: setInternal(rawReq.molecule, rawReq.scan.atoms, rawReq.scan.start) };
    } catch {
      // Invalid atom selection: fall back to the geometry as drawn
    }
  }
  const q = req.quantum ?? { method: 'B3LYP', basisSet: '6-31G(d)', memoryMb: 2048, threads: 4 };
  const coords = formatBareCoords(req.molecule);
  const { charge, multiplicity } = req.molecule;
  const solvent = q.solvent?.trim() && q.solvent.trim().toLowerCase() !== 'none' ? q.solvent.trim() : undefined;
  const extraKw = q.additionalKeywords?.trim() ?? '';

  switch (req.engine) {
    case 'psi4':
      return generatePsi4Input(req);

    case 'xtb': {
      const opts = req.xtb ?? { gfnLevel: '2', threads: 4 };
      const xctrl =
        req.task === 'md'
          ? formatXtbMdControl(req)
          : req.task === 'scan'
            ? formatXtbScanControl(req)
            : formatXtbFrozenControl(req);
      const flags = [
        '--chrg',
        String(charge),
        '--uhf',
        String(Math.max(0, multiplicity - 1)),
        opts.gfnLevel === 'ff' ? '--gfnff' : `--gfn ${opts.gfnLevel}`,
        req.task === 'optimize' || req.task === 'scan'
          ? '--opt'
          : req.task === 'frequencies'
            ? '--hess'
            : req.task === 'opt_freq'
              ? '--ohess'
              : req.task === 'md'
                ? '--md'
                : '',
        xctrl ? '--input xcontrol' : '',
        opts.solvent && opts.solvent !== 'none' ? `--alpb ${opts.solvent}` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const xctrlNote = xctrl ? `# xcontrol:\n${xctrl.split('\n').filter(Boolean).map((l) => `# ${l}`).join('\n')}\n` : '';
      return `# xTB flags: ${flags}\n${xctrlNote}\n${formatXyz(req.molecule)}`;
    }

    case 'mopac': {
      const ham = req.mopac?.hamiltonian ?? 'PM7';
      const taskKw = req.task === 'energy' ? '1SCF' : req.task === 'frequencies' ? 'FORCE' : 'PRECISE';
      const chargeKw = charge !== 0 ? ` CHARGE=${charge}` : '';
      const multMap: Record<number, string> = { 1: '', 2: ' DOUBLET', 3: ' TRIPLET', 4: ' QUARTET' };
      const rows = req.molecule.atoms
        .map(
          (a) =>
            `${a.element.padEnd(2)} ${a.x.toFixed(6).padStart(12)} 1 ${a.y.toFixed(6).padStart(12)} 1 ${a.z.toFixed(6).padStart(12)} 1`,
        )
        .join('\n');
      const base = `${ham} ${taskKw}${chargeKw}${multMap[multiplicity] ?? ''} AUX\n${req.name || req.molecule.title}\nBrowserMO\n${rows}\n`;
      return req.task === 'opt_freq' ? `${base}\n${ham} OLDGEO FORCE${chargeKw}${multMap[multiplicity] ?? ''}\nFrequencies\n\n` : base;
    }

    case 'nwchem': {
      const isDft = !/^(hf|scf|mp2|ccsd)$/i.test(q.method);
      const taskWord =
        req.task === 'optimize' || req.task === 'opt_freq'
          ? 'optimize'
          : req.task === 'frequencies'
            ? 'freq'
            : req.task === 'ts'
              ? 'saddle'
              : 'energy';
      const theoryWord = isDft ? 'dft' : q.method.toLowerCase() === 'hf' ? 'scf' : q.method.toLowerCase();
      const theoryBlock = isDft
        ? `dft\n  xc ${q.method.toLowerCase()}\n  mult ${multiplicity}\nend`
        : `scf\n  nopen ${Math.max(0, multiplicity - 1)}\nend`;
      const cosmoBlock = solvent ? `\ncosmo\n  solvent ${solvent}\nend` : '';
      const extraBlock = extraKw ? `\n${extraKw}` : '';

      const basisTrim = q.basisSet.trim() || '6-31G(d)';
      const customBasis = q.customBasis?.trim();
      const nwBasisBlock = customBasis
        ? /^basis\b/i.test(customBasis)
          ? customBasis
          : `basis\n${customBasis
              .split(/\r?\n/)
              .map((l) => `  ${l}`)
              .join('\n')}\nend`
        : `basis\n  * library "${basisTrim}"\nend`;

      if (req.task === 'nmr') {
        return `title "${req.name || req.molecule.title}"\nmemory total ${q.memoryMb} mb\necho\ncharge ${charge}\ngeometry\n${coords}\nend\n${nwBasisBlock}\n${theoryBlock}${cosmoBlock}${extraBlock}\nproperty\n  shielding\nend\ntask ${theoryWord} property\n`;
      }
      if (req.task === 'excited') {
        const ex = req.excited ?? { nStates: 10 };
        const tddftLines = [
          'tddft',
          `  nroots ${Math.max(1, Math.round(ex.nStates || 10))}`,
          ex.tda ? '  cis' : '',
          ex.triplets ? '  triplets' : '  notriplet',
          'end',
        ]
          .filter(Boolean)
          .join('\n');
        return `title "${req.name || req.molecule.title}"\nmemory total ${q.memoryMb} mb\necho\ncharge ${charge}\ngeometry\n${coords}\nend\n${nwBasisBlock}\n${theoryBlock}${cosmoBlock}${extraBlock}\n${tddftLines}\ntask tddft energy\n`;
      }

      const extraTask = req.task === 'opt_freq' ? `\ntask ${theoryWord} freq` : '';
      return `title "${req.name || req.molecule.title}"\nmemory total ${q.memoryMb} mb\necho\ncharge ${charge}\ngeometry\n${coords}\nend\n${nwBasisBlock}\n${theoryBlock}${cosmoBlock}${extraBlock}\ntask ${theoryWord} ${taskWord}${extraTask}\nproperty\n  dipole\n  mulliken\nend\ntask ${theoryWord} property\n`;
    }

    case 'ase': {
      const xyzEscaped = formatXyz(req.molecule);
      const calcInit = `from ase.calculators.emt import EMT\ncalc = EMT()`;
      const body =
        req.task === 'optimize' || req.task === 'opt_freq'
          ? `from ase.optimize import BFGS\ndyn = BFGS(atoms, trajectory='opt.traj')\ndyn.run(fmax=0.01)\nfrom ase.io.trajectory import Trajectory\ntraj = Trajectory('opt.traj')\nwith open('opt.xyz', 'w') as fh:\n    for step_idx, frame in enumerate(traj):\n        e_step = frame.get_potential_energy()\n        fh.write(f"{len(frame)}\\nenergy: {e_step:.10f} step: {step_idx + 1}\\n")\n        for sym, pos in zip(frame.get_chemical_symbols(), frame.get_positions()):\n            fh.write(f"{sym:2s} {pos[0]:14.8f} {pos[1]:14.8f} {pos[2]:14.8f}\\n")\n`
          : '';
      const freqBlock =
        req.task === 'frequencies' || req.task === 'opt_freq'
          ? `from ase.vibrations import Vibrations\nvib = Vibrations(atoms)\nvib.run()\nprint("Vibrational Frequencies (cm^-1):")\nfor idx, f in enumerate(vib.get_frequencies()):\n    val = -abs(f) if f.imag != 0 else f.real\n    print(f"Mode {idx+1}: {val:.2f}")\n`
          : '';
      return `import io, sys\nimport ase, ase.io\n${calcInit}\nxyz_data = """${xyzEscaped}"""\natoms = ase.io.read(io.StringIO(xyz_data), format="xyz")\natoms.calc = calc\nprint(f"ASE Version: {ase.__version__}")\n${body}${freqBlock}energy = atoms.get_potential_energy()\nprint(f"Total energy: {energy:.8f} eV")\nprint("Final coordinates:")\nase.io.write(sys.stdout, atoms, format="xyz")\nprint("ASE TERMINATED NORMALLY")\n`;
    }

    case 'pwscf': {
      return formatPwscfInput(req);
    }

    case 'orca': {
      const isFreqTask = req.task === 'frequencies' || req.task === 'opt_freq' || req.task === 'ts';
      const wantsRaman = isFreqTask && Boolean(req.frequencyOptions?.raman);
      const freqWord = wantsRaman ? 'NumFreq' : 'FREQ';
      const taskKw =
        req.task === 'optimize' || req.task === 'scan'
          ? 'OPT'
          : req.task === 'frequencies'
            ? freqWord
            : req.task === 'opt_freq'
              ? `OPT ${freqWord}`
              : req.task === 'ts'
                ? `OptTS ${freqWord}`
                : req.task === 'nmr'
                  ? 'NMR'
                  : req.task === 'irc'
                    ? 'IRC'
                    : req.task === 'md'
                      ? 'MD'
                      : '';
      const solventKw = solvent ? `CPCM(${solvent})` : '';
      const nboKw = req.analysis?.nbo ? 'NBO' : '';
      const isOniom = Boolean(req.oniom && req.molecule.atoms.some((a) => a.layer === 'H'));
      const orcaBasisTrim = q.basisSet.trim();
      const orcaCustomBasis = q.customBasis?.trim();
      const orcaRouteBasis =
        orcaCustomBasis && (!orcaBasisTrim || /^(custom|gen|genecp)$/i.test(orcaBasisTrim)) ? '' : orcaBasisTrim;
      const bangParts = isOniom
        ? [
            'QM/XTB',
            req.oniom!.high.replace('/', ' '),
            taskKw,
            solventKw,
            nboKw,
            extraKw,
          ]
            .filter(Boolean)
            .join(' ')
        : req.task === 'composite'
          ? [`Compound[${q.compositeMethod ?? 'CBS-QB3'}]`, solventKw, extraKw].filter(Boolean).join(' ')
          : [q.method, orcaRouteBasis, taskKw, solventKw, nboKw, extraKw].filter(Boolean).join(' ');
      const blocks: string[] = [];
      if (q.threads > 1) blocks.push(`%pal nprocs ${q.threads} end`);
      if (orcaCustomBasis) {
        blocks.push(
          /^%basis\b/i.test(orcaCustomBasis)
            ? orcaCustomBasis
            : `%basis\n${orcaCustomBasis
                .split(/\r?\n/)
                .map((l) => `  ${l}`)
                .join('\n')}\nend`,
        );
      }
      if (wantsRaman) blocks.push('%elprop\n  Polar 1\nend');
      if (isOniom) {
        const qmAtoms = req.molecule.atoms
          .map((a, idx) => (a.layer === 'H' ? idx : -1))
          .filter((idx) => idx >= 0);
        const [totChg, totMult] = req.oniom!.charges?.low ?? [charge, multiplicity];
        blocks.push(
          [
            '%qmmm',
            `  QMAtoms {${qmAtoms.join(' ')}} end`,
            `  Charge_Total ${totChg}`,
            `  Mult_Total ${totMult}`,
            'end',
          ].join('\n'),
        );
      }
      if (req.task === 'excited') {
        const ex = req.excited ?? { nStates: 10 };
        blocks.push(
          [
            '%tddft',
            `  nroots ${Math.max(1, Math.round(ex.nStates || 10))}`,
            `  tda ${ex.tda ? 'true' : 'false'}`,
            ex.triplets ? '  triplets true' : '',
            req.analysis?.nto ? '  donto true' : '',
            'end',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      }
      if (req.task === 'scan' && req.scan && [2, 3, 4].includes(req.scan.atoms.length)) {
        const code = req.scan.atoms.length === 2 ? 'B' : req.scan.atoms.length === 3 ? 'A' : 'D';
        const zeroBased = req.scan.atoms.join(' ');
        // ORCA's third number is the number of points; BrowserMO's "steps" counts intervals
        const points = Math.max(1, Math.round(req.scan.steps || 10)) + 1;
        blocks.push(
          `%geom Scan\n  ${code} ${zeroBased} = ${req.scan.start.toFixed(4)}, ${req.scan.end.toFixed(4)}, ${points}\nend\nend`,
        );
      }
      if (req.frozen && req.frozen.length > 0) {
        const constrLines = req.frozen
          .filter((c) => [2, 3, 4].includes(c.length))
          .map((c) => {
            const code = c.length === 2 ? 'B' : c.length === 3 ? 'A' : 'D';
            return `  { ${code} ${c.join(' ')} C }`;
          });
        if (constrLines.length > 0) {
          blocks.push(`%geom Constraints\n${constrLines.join('\n')}\nend\nend`);
        }
      }
      if (req.task === 'irc') {
        const irc = req.irc ?? { direction: 'both', maxPoints: 20 };
        const dir = irc.direction === 'reverse' ? 'backward' : irc.direction;
        blocks.push(`%irc\n  Direction ${dir}\n  MaxIter ${Math.max(2, Math.round(irc.maxPoints || 20))}\nend`);
      }
      if (req.task === 'md') {
        const md = req.md ?? { ensemble: 'nvt', temperatureK: 300, timeStepFs: 1.0, totalTimePs: 1.0, dumpEveryFs: 50 };
        const steps = Math.max(1, Math.round((md.totalTimePs * 1000) / Math.max(0.1, md.timeStepFs)));
        const stride = Math.max(1, Math.round(md.dumpEveryFs / Math.max(0.1, md.timeStepFs)));
        const lines = [
          '%md',
          `  timestep ${md.timeStepFs}_fs`,
          `  initvel ${md.temperatureK}_K`,
          ...(md.ensemble === 'nvt' ? [`  thermostat berendsen ${md.temperatureK}_K timecon 10_fs`] : []),
          `  dump position stride ${stride} filename "trajectory"`,
          `  run ${steps}`,
          'end',
        ];
        blocks.push(lines.join('\n'));
      }
      const blockStr = blocks.length > 0 ? `${blocks.join('\n')}\n` : '';
      const [xyzChg, xyzMult] = isOniom && req.oniom?.charges?.high ? req.oniom.charges.high : [charge, multiplicity];
      return `# ${req.name || req.molecule.title}\n! ${bangParts}\n${blockStr}* xyz ${xyzChg} ${xyzMult}\n${coords}\n*\n`;
    }

    case 'gaussian': {
      const freqSubOpts: string[] = [];
      if (req.frequencyOptions?.raman) freqSubOpts.push('Raman');
      if (req.frequencyOptions?.vcd) freqSubOpts.push('VCD');
      const freqKw = freqSubOpts.length > 0 ? `Freq=(${freqSubOpts.join(',')})` : 'Freq';
      const validFrozen = (req.frozen ?? []).filter((c) => [2, 3, 4].includes(c.length));
      const hasModRed = validFrozen.length > 0;
      let taskKw = 'SP';
      if (req.task === 'optimize') taskKw = hasModRed ? 'Opt=ModRedundant' : 'Opt';
      else if (req.task === 'frequencies') taskKw = freqKw;
      else if (req.task === 'opt_freq') taskKw = `${hasModRed ? 'Opt=ModRedundant' : 'Opt'} ${freqKw}`;
      else if (req.task === 'ts') taskKw = `Opt=(TS,CalcFC,NoEigenTest${hasModRed ? ',ModRedundant' : ''}) ${freqKw}`;
      else if (req.task === 'nmr') taskKw = 'NMR';
      else if (req.task === 'excited') {
        const ex = req.excited ?? { nStates: 10 };
        const n = Math.max(1, Math.round(ex.nStates || 10));
        const kw = ex.tda ? 'TDA' : 'TD';
        const spin = ex.triplets ? ',50-50' : '';
        taskKw = `${kw}=(NStates=${n}${spin})`;
      } else if (req.task === 'scan') {
        taskKw = 'Opt=ModRedundant';
      } else if (req.task === 'irc') {
        const irc = req.irc ?? { direction: 'both', maxPoints: 20 };
        const dirOpt = irc.direction === 'forward' ? ',Forward' : irc.direction === 'reverse' ? ',Reverse' : '';
        taskKw = `IRC=(CalcFC,MaxPoints=${Math.max(2, Math.round(irc.maxPoints || 20))}${dirOpt})`;
      }
      const solventKw = solvent ? `SCRF=(SMD,Solvent=${solvent})` : '';
      const nboKw = req.analysis?.nbo ? 'Pop=NBO' : '';
      const isOniom = Boolean(req.oniom && req.molecule.atoms.some((a) => a.layer === 'H'));
      const oniomKw = isOniom
        ? `ONIOM(${[req.oniom!.high, req.oniom!.medium, req.oniom!.low].filter(Boolean).join(':')})`
        : '';
      const gaussBasisRaw = q.basisSet.trim() || '6-31G(d)';
      const gaussCustomBasis = q.customBasis?.trim();
      const gaussRouteBasis = gaussCustomBasis
        ? /^genecp$/i.test(gaussBasisRaw) || /\b(?:ecp|pseudo)\b/i.test(gaussCustomBasis)
          ? 'GenECP'
          : 'Gen'
        : gaussBasisRaw;
      const route = isOniom
        ? [oniomKw, taskKw, solventKw, nboKw, extraKw].filter(Boolean).join(' ')
        : req.task === 'composite'
          ? [q.compositeMethod ?? 'CBS-QB3', solventKw, nboKw, extraKw].filter(Boolean).join(' ')
          : [`${q.method}/${gaussRouteBasis}`, taskKw, solventKw, nboKw, extraKw].filter(Boolean).join(' ');

      const modRedLines: string[] = [];
      if (req.task === 'scan' && req.scan && [2, 3, 4].includes(req.scan.atoms.length)) {
        const code = req.scan.atoms.length === 2 ? 'B' : req.scan.atoms.length === 3 ? 'A' : 'D';
        const oneBased = req.scan.atoms.map((i) => i + 1).join(' ');
        const steps = Math.max(1, Math.round(req.scan.steps || 10));
        const stepSize = (req.scan.end - req.scan.start) / steps;
        modRedLines.push(`${code} ${oneBased} S ${steps} ${stepSize.toFixed(6)}`);
      }
      for (const c of validFrozen) {
        const code = c.length === 2 ? 'B' : c.length === 3 ? 'A' : 'D';
        modRedLines.push(`${code} ${c.map((i) => i + 1).join(' ')} F`);
      }
      const trailingParts: string[] = [];
      if (modRedLines.length > 0) trailingParts.push(modRedLines.join('\n'));
      if (gaussCustomBasis) trailingParts.push(gaussCustomBasis);
      const trailing = trailingParts.length > 0 ? `${trailingParts.join('\n\n')}\n\n` : '';

      if (isOniom) {
        const [lowQ, lowM] = req.oniom!.charges?.low ?? [charge, multiplicity];
        const [highQ, highM] = req.oniom!.charges?.high ?? [charge, multiplicity];
        const chargeLine = req.oniom!.medium
          ? `${lowQ} ${lowM} ${highQ} ${highM} ${highQ} ${highM} ${highQ} ${highM}`
          : `${lowQ} ${lowM} ${highQ} ${highM} ${highQ} ${highM}`;
        const links = new Map(detectOniomLinkAtoms(req.molecule).map((l) => [l.lowAtom, l]));
        const oniomCoords = req.molecule.atoms
          .map((a, idx) => {
            const layer = a.layer ?? 'L';
            const base = `  ${a.element.padEnd(2)} 0 ${a.x.toFixed(8).padStart(14)} ${a.y.toFixed(8).padStart(14)} ${a.z.toFixed(8).padStart(14)} ${layer}`;
            const link = links.get(idx);
            return link ? `${base} ${link.linkElement} ${link.highPartner + 1}` : base;
          })
          .join('\n');
        return `%NProcShared=${q.threads}\n%Mem=${q.memoryMb}MB\n#P ${route}\n\n${req.name || req.molecule.title}\n\n${chargeLine}\n${oniomCoords}\n\n${trailing}`;
      }

      return `%NProcShared=${q.threads}\n%Mem=${q.memoryMb}MB\n#P ${route}\n\n${req.name || req.molecule.title}\n\n${charge} ${multiplicity}\n${coords}\n\n${trailing}`;
    }

    case 'gamess': {
      const runtyp =
        req.task === 'optimize' || req.task === 'opt_freq'
          ? 'OPTIMIZE'
          : req.task === 'frequencies'
            ? 'HESSIAN'
            : req.task === 'ts'
              ? 'SADPOINT'
              : 'ENERGY';
      const scftyp = multiplicity > 1 ? 'UHF' : 'RHF';
      const dft = !/^(hf|scf)$/i.test(q.method) ? ` DFTTYP=${q.method.toUpperCase()}` : '';
      const hssend = req.task === 'opt_freq' ? ' $STATPT HSSEND=.T. $END\n' : '';
      return ` $CONTRL SCFTYP=${scftyp} RUNTYP=${runtyp}${dft} ICHARG=${charge} MULT=${multiplicity} COORD=UNIQUE $END\n${hssend} $BASIS GBASIS=N31 NGAUSS=6 NDFUNC=1 $END\n $DATA\n${req.name || req.molecule.title}\nC1\n${coords}\n $END\n`;
    }

    case 'qchem': {
      const jobtype =
        req.task === 'optimize'
          ? 'OPT'
          : req.task === 'frequencies'
            ? 'FREQ'
            : req.task === 'ts'
              ? 'TS'
              : req.task === 'nmr'
                ? 'NMR'
                : 'SP';
      const qchemCustomBasis = q.customBasis?.trim();
      const remLines = [
        `  JOBTYPE ${jobtype}`,
        `  METHOD ${q.method}`,
        `  BASIS ${qchemCustomBasis ? 'gen' : q.basisSet.trim() || '6-31G(d)'}`,
        `  UNRESTRICTED ${multiplicity > 1 ? 'TRUE' : 'FALSE'}`,
      ];
      if (req.task === 'excited') {
        const ex = req.excited ?? { nStates: 10 };
        remLines.push(`  CIS_N_ROOTS ${Math.max(1, Math.round(ex.nStates || 10))}`);
        remLines.push(`  RPA ${ex.tda ? 'FALSE' : 'TRUE'}`);
        if (ex.triplets) remLines.push('  CIS_TRIPLETS TRUE');
      }
      if (solvent) {
        remLines.push('  SOLVENT_METHOD PCM');
      }
      if (extraKw) {
        for (const kw of extraKw.split(/\n/).map((s) => s.trim()).filter(Boolean)) {
          remLines.push(`  ${kw}`);
        }
      }
      const basisBlock = qchemCustomBasis
        ? /^\$basis\b/i.test(qchemCustomBasis)
          ? `\n${qchemCustomBasis}\n`
          : `\n$basis\n${qchemCustomBasis}\n$end\n`
        : '';
      const solventBlock = solvent ? `\n$solvent\n  DIELECTRIC 78.39\n  ! Requested solvent: ${solvent}\n$end\n` : '';
      return `$comment\n${req.name || req.molecule.title}\n$end\n\n$molecule\n${charge} ${multiplicity}\n${coords}\n$end\n\n$rem\n${remLines.join('\n')}\n$end\n${basisBlock}${solventBlock}`;
    }

    case 'molpro': {
      const spin = Math.max(0, multiplicity - 1);
      const taskCmd =
        req.task === 'optimize'
          ? 'OPTG'
          : req.task === 'frequencies'
            ? 'FREQUENCIES'
            : req.task === 'opt_freq'
              ? 'OPTG\nFREQUENCIES'
              : '';
      return `***,${req.name || req.molecule.title}\nGEOMTYP=XYZ\nANGSTROM\ngeometry={\n${req.molecule.atoms.length}\n${req.molecule.title}\n${coords}\n}\nSET,CHARGE=${charge}\nSET,SPIN=${spin}\nBASIS=${q.basisSet}\n${/hf|scf/i.test(q.method) ? 'HF' : `KS,${q.method}`}\n${taskCmd}\n---\n`;
    }

    case 'vasp': {
      const lines = [
        `SYSTEM = ${req.name || req.molecule.title}`,
        'ISTART = 0',
        'ICHARG = 0',
        'PREC = Normal',
        'ISMEAR = 0',
      ];
      if (req.periodic?.ecutwfc) lines.push(`ENCUT = ${req.periodic.ecutwfc}`);
      if (req.task === 'vc_relax') {
        lines.push('NSW = 100', 'IBRION = 2', 'ISIF = 3');
      } else if (req.task === 'optimize') {
        lines.push('NSW = 100', 'IBRION = 2');
      } else {
        lines.push('NSW = 0');
      }
      if (req.task === 'dos') {
        lines.push('LORBIT = 11', 'NEDOS = 2000');
      }
      return lines.join('\n') + '\n';
    }

    case 'terachem': {
      const runType = req.task === 'optimize' ? 'minimize' : req.task === 'frequencies' ? 'frequencies' : 'energy';
      return `coordinates input.xyz\ncharge ${charge}\nspinmult ${multiplicity}\nmethod ${q.method.toLowerCase()}\nbasis ${q.basisSet}\nrun ${runType}\nend\n`;
    }

    case 'pqs': {
      const optKw = req.task === 'optimize' ? 'OPTI\n' : '';
      const freqKw = req.task === 'frequencies' ? 'FORCE\n' : '';
      return `TITLE "${req.name || req.molecule.title}"\nGEOM=pqs CHARGE=${charge} MULT=${multiplicity}\n${coords}\n\nBASIS=${q.basisSet}\nSCF ${!/hf|scf/i.test(q.method) ? `DFTP=${q.method}` : ''}\n${optKw}${freqKw}`;
    }

    case 'tinker':
    case 'obabel':
    case 'rdkit-wasm':
    default:
      return formatXyz(req.molecule);
  }
}

export interface ExecutionPlan {
  /** Optional command override (e.g. 'bash' for multi-step shell runners like PWscf DOS). */
  command?: string;
  args: string[];
  stdinFile?: string;
  outputFile?: string;
  extraEnv?: Record<string, string>;
  initialLog?: string;
  /** Optional follow-up commands executed sequentially after the main process succeeds (e.g. orca_plot for NTOs). */
  postRun?: { exe: string; args: string[]; stdin?: string }[];
}

export function prepareEngineRun(
  req: JobRequest,
  inputText: string,
  workDir: string,
  scratchDir: string,
): ExecutionPlan {
  switch (req.engine) {
    case 'psi4': {
      fs.writeFileSync(path.join(workDir, 'input.dat'), inputText, 'utf8');
      const threads = Math.max(1, req.psi4?.threads ?? 4);
      return {
        args: ['-s', scratchDir, '-n', String(threads), 'input.dat', 'output.out'],
        outputFile: path.join(workDir, 'output.out'),
      };
    }
    case 'xtb': {
      const xyz = inputText.replace(/^#.*\n+/gm, '').trim() ? inputText.replace(/^#.*\n+/gm, '') : formatXyz(req.molecule);
      fs.writeFileSync(path.join(workDir, 'input.xyz'), xyz, 'utf8');
      const opts = req.xtb ?? { gfnLevel: '2', threads: 4 };
      const args = [
        'input.xyz',
        '--chrg',
        String(req.molecule.charge),
        '--uhf',
        String(Math.max(0, req.molecule.multiplicity - 1)),
      ];
      if (opts.gfnLevel === 'ff') args.push('--gfnff');
      else args.push('--gfn', opts.gfnLevel);
      if (req.task === 'md') {
        const xctrl = formatXtbMdControl(req);
        fs.writeFileSync(path.join(workDir, 'xcontrol'), xctrl, 'utf8');
        args.push('--input', 'xcontrol', '--md');
      } else if (req.task === 'scan') {
        const xctrl = formatXtbScanControl(req);
        if (xctrl) {
          fs.writeFileSync(path.join(workDir, 'xcontrol'), xctrl, 'utf8');
          args.push('--input', 'xcontrol', '--opt');
        } else {
          args.push('--opt');
        }
      } else if (req.task === 'optimize') {
        const xctrl = formatXtbFrozenControl(req);
        if (xctrl) {
          fs.writeFileSync(path.join(workDir, 'xcontrol'), xctrl, 'utf8');
          args.push('--input', 'xcontrol');
        }
        args.push('--opt');
      } else if (req.task === 'frequencies') args.push('--hess');
      else if (req.task === 'opt_freq') {
        const xctrl = formatXtbFrozenControl(req);
        if (xctrl) {
          fs.writeFileSync(path.join(workDir, 'xcontrol'), xctrl, 'utf8');
          args.push('--input', 'xcontrol');
        }
        args.push('--ohess');
      }
      if (opts.solvent && opts.solvent !== 'none') args.push('--alpb', opts.solvent);
      args.push('--parallel', String(Math.max(1, opts.threads || 1)));
      return { args };
    }
    case 'mopac': {
      fs.writeFileSync(path.join(workDir, 'input.mop'), inputText, 'utf8');
      return { args: ['input.mop'], outputFile: path.join(workDir, 'input.out') };
    }
    case 'obabel': {
      fs.writeFileSync(path.join(workDir, 'input.xyz'), formatXyz(req.molecule), 'utf8');
      const ff = req.forceField?.forceField ?? 'MMFF94';
      const steps = Math.max(10, Math.min(5000, req.forceField?.steps ?? 250));
      return {
        args: ['-ixyz', 'input.xyz', '-oxyz', '-O', 'optimized.xyz', '--minimize', '--ff', ff, '--steps', String(steps), '--log'],
      };
    }
    case 'nwchem': {
      fs.writeFileSync(path.join(workDir, 'input.nw'), inputText, 'utf8');
      return { args: ['input.nw'] };
    }
    case 'ase': {
      fs.writeFileSync(path.join(workDir, 'input.py'), inputText, 'utf8');
      return { args: ['input.py'] };
    }
    case 'pwscf': {
      if (req.task === 'dos') {
        const baseK = req.periodic?.kpoints ?? [2, 2, 2];
        const denseK: [number, number, number] = [baseK[0] * 2, baseK[1] * 2, baseK[2] * 2];
        fs.writeFileSync(path.join(workDir, 'scf.in'), formatPwscfInput(req, 'scf', baseK), 'utf8');
        fs.writeFileSync(path.join(workDir, 'nscf.in'), formatPwscfInput(req, 'nscf', denseK), 'utf8');
        fs.writeFileSync(
          path.join(workDir, 'dos.in'),
          `&DOS\n  prefix = 'pwscf',\n  fildos = 'pwscf.dos',\n/\n`,
          'utf8',
        );
        fs.writeFileSync(
          path.join(workDir, 'run.sh'),
          `#!/usr/bin/env bash\nset -e\npw.x -in scf.in\npw.x -in nscf.in\ndos.x -in dos.in\n`,
          'utf8',
        );
        return { command: 'bash', args: ['run.sh'] };
      }
      fs.writeFileSync(path.join(workDir, 'input.in'), inputText, 'utf8');
      return { args: ['-in', 'input.in'] };
    }
    case 'orca': {
      fs.writeFileSync(path.join(workDir, 'input.inp'), inputText, 'utf8');
      if (req.task === 'excited' && req.analysis?.nto) {
        const nStates = Math.min(10, Math.max(1, Math.round(req.excited?.nStates ?? 5)));
        const postRun: NonNullable<ExecutionPlan['postRun']> = [];
        for (let s = 1; s <= nStates; s++) {
          // Non-interactive orca_plot sequence: select cube format (5->7), MO 0 (hole) & MO 1 (particle), plot (10), quit (11)
          postRun.push({
            exe: 'orca_plot',
            args: [`input.s${s}.nto`, '-i'],
            stdin: `5\n7\n2\n0\n10\n2\n1\n10\n11\n`,
          });
        }
        return { args: ['input.inp'], postRun };
      }
      return { args: ['input.inp'] };
    }
    case 'gaussian': {
      const inp = path.join(workDir, 'input.com');
      fs.writeFileSync(inp, inputText, 'utf8');
      return { args: [], stdinFile: inp, extraEnv: { GAUSS_SCRDIR: scratchDir } };
    }
    case 'gamess': {
      fs.writeFileSync(path.join(workDir, 'input.inp'), inputText, 'utf8');
      return { args: ['input.inp'] };
    }
    case 'qchem': {
      fs.writeFileSync(path.join(workDir, 'input.in'), inputText, 'utf8');
      return { args: ['input.in', 'output.out'], outputFile: path.join(workDir, 'output.out') };
    }
    case 'molpro': {
      fs.writeFileSync(path.join(workDir, 'input.inp'), inputText, 'utf8');
      return { args: ['-d', scratchDir, 'input.inp'], outputFile: path.join(workDir, 'input.out') };
    }
    case 'terachem': {
      fs.writeFileSync(path.join(workDir, 'input.xyz'), formatXyz(req.molecule), 'utf8');
      fs.writeFileSync(path.join(workDir, 'input.in'), inputText, 'utf8');
      return { args: ['input.in'] };
    }
    case 'vasp': {
      const kpts = req.periodic?.kpoints ?? [1, 1, 1];
      fs.writeFileSync(path.join(workDir, 'INCAR'), inputText, 'utf8');
      fs.writeFileSync(path.join(workDir, 'POSCAR'), toPoscar(req.molecule, req.name), 'utf8');
      fs.writeFileSync(
        path.join(workDir, 'KPOINTS'),
        `K-Points\n0\nGamma\n${kpts[0]} ${kpts[1]} ${kpts[2]}\n0 0 0\n`,
        'utf8',
      );
      return {
        args: [],
        initialLog:
          `[BrowserMO] Wrote INCAR, POSCAR, and KPOINTS (Gamma ${kpts.join('x')}). POTCAR is licensed and not generated automatically; supply your own POTCAR in the job directory before running VASP.`,
      };
    }
    case 'pqs': {
      fs.writeFileSync(path.join(workDir, 'input.inp'), inputText, 'utf8');
      return { args: ['input.inp'], outputFile: path.join(workDir, 'input.out') };
    }
    case 'tinker': {
      fs.writeFileSync(path.join(workDir, 'input.xyz'), inputText, 'utf8');
      return { args: ['input.xyz', '0.01'] };
    }
    default:
      return { args: [] };
  }
}

/** Ensures derived summary fields (like imaginaryCount) are populated consistently across all engines. */
function finalizeResults(results: ParsedResults): ParsedResults {
  if (results.normalModes && results.normalModes.length > 0 && results.imaginaryCount === undefined) {
    results.imaginaryCount = results.normalModes.filter((m) => m.frequencyCm1 < 0).length;
  }
  return results;
}

export function parseEngineOutput(
  engine: EngineId,
  outputText: string,
  inputMolecule: Molecule,
  workDir?: string,
  cubes: CubeMetadata[] = [],
): ParsedResults {
  // Split lines once for line-oriented parsers instead of re-splitting inside sub-parsers
  const needsLines =
    engine === 'psi4' ||
    engine === 'mopac' ||
    engine === 'nwchem' ||
    engine === 'orca' ||
    engine === 'gaussian';
  const lines = needsLines ? outputText.split(/\r?\n/) : undefined;

  if (engine === 'psi4') {
    return finalizeResults(parsePsi4Output(outputText, inputMolecule, cubes, lines));
  }

  if (engine === 'xtb') {
    return finalizeResults(parseXtbOutput(outputText, inputMolecule, workDir));
  }

  if (engine === 'mopac') {
    return finalizeResults(parseMopacOutput(outputText, inputMolecule, workDir, lines));
  }

  if (engine === 'obabel') {
    const optPath = workDir ? path.join(workDir, 'optimized.xyz') : undefined;
    const atoms = optPath && fs.existsSync(optPath) ? parseXyzText(fs.readFileSync(optPath, 'utf8')) : [];
    const energies: ParsedResults['energies'] = {};
    const m = [...outputText.matchAll(/TOTAL ENERGY\s*=\s*([-0-9.]+)\s*(\S+)/gi)];
    if (m.length > 0) {
      const last = m[m.length - 1];
      energies['Force Field Energy'] = { value: Number(last[1]), unit: last[2] || 'kJ/mol' };
    }
    const ok = atoms.length === inputMolecule.atoms.length && atoms.length > 0;
    return finalizeResults({
      normalTermination: ok,
      energies,
      finalMolecule: ok ? { ...inputMolecule, atoms } : undefined,
      errorMessage: ok ? undefined : 'Open Babel optimization did not produce valid output geometry.',
    });
  }

  if (engine === 'nwchem') {
    return finalizeResults(parseNwchemOutput(outputText, inputMolecule, lines));
  }

  if (engine === 'orca') {
    return finalizeResults(parseOrcaOutput(outputText, inputMolecule, lines, workDir));
  }

  if (engine === 'gaussian') {
    return finalizeResults(parseGaussianOutput(outputText, inputMolecule, lines));
  }

  if (engine === 'ase') {
    return finalizeResults(parseAseOutput(outputText, inputMolecule, workDir));
  }

  if (engine === 'vasp') {
    return finalizeResults(parseVaspOutput(outputText, inputMolecule, workDir));
  }

  if (engine === 'pwscf') {
    return finalizeResults(parsePwscfOutput(outputText, inputMolecule, workDir));
  }

  // Generic parser for Q-Chem, GAMESS, Molpro, Quantum ESPRESSO, TeraChem, Tinker, PQS
  const normalTermination =
    /JOB DONE|TERMINATED NORMALLY|EXITED GRACEFULLY|Have a nice day|Thank you very much for using Q-Chem|Variable memory released/i.test(
      outputText,
    );
  const energies: ParsedResults['energies'] = {};
  const genericPatterns: [string, RegExp, string][] = [
    ['Total Energy', /Total energy in the final basis set\s*=\s*([-0-9.]+)/i, 'Hartree'],
    ['Total Energy', /TOTAL ENERGY\s*=\s*([-0-9.]+)/i, 'Hartree'],
    ['Total Energy', /!\s+total energy\s*=\s*([-0-9.]+)\s*Ry/i, 'Ry'],
    ['Total Energy', /FINAL ENERGY\s*=\s*([-0-9.]+)/i, 'Hartree'],
  ];
  for (const [label, rx, unit] of genericPatterns) {
    const m = outputText.match(rx);
    if (m) {
      energies[label] = { value: Number(m[1]), unit };
      break;
    }
  }
  return finalizeResults({ normalTermination, energies });
}
