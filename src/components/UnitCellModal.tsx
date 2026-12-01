import React, { useState } from 'react';
import type { Lattice, Molecule } from '../../shared/types';
import {
  createSupercell,
  latticeParametersFromVectors,
  latticeVectorsFromParameters,
  wrapAtomsIntoCell,
} from '../chemistry/formats';

interface UnitCellModalProps {
  molecule: Molecule;
  onApply: (mol: Molecule) => void;
  onClose: () => void;
}

const DEFAULT_LATTICE: Lattice = {
  a: [10, 0, 0],
  b: [0, 10, 0],
  c: [0, 0, 10],
  pbc: [true, true, true],
};

export const UnitCellModal: React.FC<UnitCellModalProps> = ({ molecule, onApply, onClose }) => {
  const initialLat = molecule.lattice ?? DEFAULT_LATTICE;
  const initParams = latticeParametersFromVectors(initialLat);

  const [mode, setMode] = useState<'params' | 'vectors'>('params');
  const [aLen, setALen] = useState(initParams.a);
  const [bLen, setBLen] = useState(initParams.b);
  const [cLen, setCLen] = useState(initParams.c);
  const [alpha, setAlpha] = useState(initParams.alpha);
  const [beta, setBeta] = useState(initParams.beta);
  const [gamma, setGamma] = useState(initParams.gamma);
  const [vecA, setVecA] = useState<[number, number, number]>([...initialLat.a]);
  const [vecB, setVecB] = useState<[number, number, number]>([...initialLat.b]);
  const [vecC, setVecC] = useState<[number, number, number]>([...initialLat.c]);
  const [pbc, setPbc] = useState<[boolean, boolean, boolean]>([...initialLat.pbc]);
  const [supercell, setSupercell] = useState<[number, number, number]>([2, 2, 2]);

  const currentLattice = (): Lattice => {
    if (mode === 'params') {
      return latticeVectorsFromParameters(
        Math.max(0.5, aLen),
        Math.max(0.5, bLen),
        Math.max(0.5, cLen),
        Math.max(10, Math.min(170, alpha)),
        Math.max(10, Math.min(170, beta)),
        Math.max(10, Math.min(170, gamma)),
        pbc,
      );
    }
    return { a: [...vecA], b: [...vecB], c: [...vecC], pbc: [...pbc] };
  };

  const switchMode = (next: 'params' | 'vectors') => {
    if (next === mode) return;
    const lat = currentLattice();
    if (next === 'vectors') {
      setVecA([...lat.a]);
      setVecB([...lat.b]);
      setVecC([...lat.c]);
    } else {
      const p = latticeParametersFromVectors(lat);
      setALen(Number(p.a.toFixed(4)));
      setBLen(Number(p.b.toFixed(4)));
      setCLen(Number(p.c.toFixed(4)));
      setAlpha(Number(p.alpha.toFixed(2)));
      setBeta(Number(p.beta.toFixed(2)));
      setGamma(Number(p.gamma.toFixed(2)));
    }
    setMode(next);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" role="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Unit Cell (Periodic Structure)</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="tabs-row">
          <button className={mode === 'params' ? 'tab active' : 'tab'} onClick={() => switchMode('params')}>
            Parameters (a, b, c, α, β, γ)
          </button>
          <button className={mode === 'vectors' ? 'tab active' : 'tab'} onClick={() => switchMode('vectors')}>
            Lattice Vectors (Å)
          </button>
        </div>

        {mode === 'params' ? (
          <div className="stack-xs mt-xs">
            <div className="grid-3">
              <label className="field">
                <span>a (Å)</span>
                <input type="number" step={0.1} min={0.5} value={aLen} onChange={(e) => setALen(Number(e.target.value))} />
              </label>
              <label className="field">
                <span>b (Å)</span>
                <input type="number" step={0.1} min={0.5} value={bLen} onChange={(e) => setBLen(Number(e.target.value))} />
              </label>
              <label className="field">
                <span>c (Å)</span>
                <input type="number" step={0.1} min={0.5} value={cLen} onChange={(e) => setCLen(Number(e.target.value))} />
              </label>
            </div>
            <div className="grid-3">
              <label className="field">
                <span>α (°)</span>
                <input type="number" step={1} min={10} max={170} value={alpha} onChange={(e) => setAlpha(Number(e.target.value))} />
              </label>
              <label className="field">
                <span>β (°)</span>
                <input type="number" step={1} min={10} max={170} value={beta} onChange={(e) => setBeta(Number(e.target.value))} />
              </label>
              <label className="field">
                <span>γ (°)</span>
                <input type="number" step={1} min={10} max={170} value={gamma} onChange={(e) => setGamma(Number(e.target.value))} />
              </label>
            </div>
          </div>
        ) : (
          <div className="stack-xs mt-xs">
            {(
              [
                ['a', vecA, setVecA],
                ['b', vecB, setVecB],
                ['c', vecC, setVecC],
              ] as const
            ).map(([label, vec, setter]) => (
              <div key={label} className="grid-3">
                {(['x', 'y', 'z'] as const).map((axis, k) => (
                  <label key={axis} className="field">
                    <span>
                      {label}_{axis} (Å)
                    </span>
                    <input
                      type="number"
                      step={0.1}
                      value={vec[k]}
                      onChange={(e) => {
                        const next: [number, number, number] = [...vec];
                        next[k] = Number(e.target.value);
                        setter(next);
                      }}
                    />
                  </label>
                ))}
              </div>
            ))}
          </div>
        )}

        <div className="panel-box mt-xs">
          <div className="section-label">Periodicity (PBC)</div>
          <div className="checkbox-grid">
            {(['a (X)', 'b (Y)', 'c (Z)'] as const).map((lbl, idx) => (
              <label key={lbl}>
                <input
                  type="checkbox"
                  checked={pbc[idx]}
                  onChange={(e) => {
                    const next: [boolean, boolean, boolean] = [...pbc];
                    next[idx] = e.target.checked;
                    setPbc(next);
                  }}
                />
                Periodic along {lbl}
              </label>
            ))}
          </div>
        </div>

        <div className="panel-box mt-xs">
          <div className="section-label">Cell Operations</div>
          <div className="row-gap">
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                onApply(wrapAtomsIntoCell({ ...molecule, lattice: currentLattice() }));
                onClose();
              }}
            >
              Wrap atoms into cell
            </button>
            <button
              className="btn btn-danger btn-sm"
              disabled={!molecule.lattice}
              onClick={() => {
                const { lattice: _l, ...rest } = molecule;
                onApply({ ...rest, bonds: undefined });
                onClose();
              }}
            >
              Remove cell
            </button>
          </div>
          <div className="row-gap mt-xs" style={{ alignItems: 'flex-end' }}>
            {(['n', 'm', 'k'] as const).map((lbl, idx) => (
              <label key={lbl} className="field" style={{ width: 64 }}>
                <span>{lbl}</span>
                <input
                  type="number"
                  min={1}
                  max={6}
                  value={supercell[idx]}
                  onChange={(e) => {
                    const next: [number, number, number] = [...supercell];
                    next[idx] = Math.max(1, Math.min(6, Number(e.target.value) || 1));
                    setSupercell(next);
                  }}
                />
              </label>
            ))}
            <button
              className="btn btn-ghost btn-sm"
              onClick={() => {
                onApply(
                  createSupercell(
                    { ...molecule, lattice: currentLattice() },
                    supercell[0],
                    supercell[1],
                    supercell[2],
                  ),
                );
                onClose();
              }}
            >
              Create supercell {supercell.join('×')}
            </button>
          </div>
        </div>

        <div className="modal-footer">
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={() => {
              onApply({ ...molecule, lattice: currentLattice(), bonds: undefined });
              onClose();
            }}
          >
            Apply cell
          </button>
        </div>
      </div>
    </div>
  );
};
