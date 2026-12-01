import React, { useState } from 'react';
import type { Molecule } from '../../shared/types';
import {
  cartesianToZMatrix,
  extractZMatrixConstraints,
  parseZMatrixText,
  toGaussianZMatrixText,
  zMatrixToCartesian,
  type ZFlag,
  type ZRow,
} from '../chemistry/zmatrix';

interface ZMatrixModalProps {
  molecule: Molecule;
  onApply: (mol: Molecule, constraints: { scan?: { atoms: number[]; start: number }; frozen: number[][] }) => void;
  onClose: () => void;
}

export const ZMatrixModal: React.FC<ZMatrixModalProps> = ({ molecule, onApply, onClose }) => {
  const [rows, setRows] = useState<ZRow[]>(() => cartesianToZMatrix(molecule));
  const [tab, setTab] = useState<'table' | 'text'>('table');
  const [textDraft, setTextDraft] = useState(() => toGaussianZMatrixText(cartesianToZMatrix(molecule)));
  const [error, setError] = useState<string | null>(null);

  const switchTab = (next: 'table' | 'text') => {
    setError(null);
    if (next === 'text') {
      setTextDraft(toGaussianZMatrixText(rows));
      setTab('text');
    } else {
      try {
        setRows(parseZMatrixText(textDraft));
        setTab('table');
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Invalid Z-matrix text');
      }
    }
  };

  const updateRow = (idx: number, patch: Partial<ZRow>) => {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const updateFlag = (idx: number, key: 'bond' | 'angle' | 'dihedral', flag: ZFlag) => {
    setRows((prev) =>
      prev.map((r, i) => (i === idx ? { ...r, flags: { ...(r.flags ?? {}), [key]: flag } } : r)),
    );
  };

  const handleAddRow = () => {
    setRows((prev) => {
      const n = prev.length;
      if (n === 0) return [{ element: 'C' }];
      if (n === 1) return [...prev, { element: 'H', bondTo: 1, bond: 1.09 }];
      if (n === 2) return [...prev, { element: 'H', bondTo: 1, bond: 1.09, angleTo: 2, angle: 109.5 }];
      return [
        ...prev,
        { element: 'H', bondTo: 1, bond: 1.09, angleTo: 2, angle: 109.5, dihedralTo: 3, dihedral: 120.0 },
      ];
    });
  };

  const handleApply = () => {
    try {
      const effectiveRows = tab === 'text' ? parseZMatrixText(textDraft) : rows;
      const built = zMatrixToCartesian(effectiveRows, {
        title: molecule.title,
        charge: molecule.charge,
        multiplicity: molecule.multiplicity,
      });
      const constraints = extractZMatrixConstraints(effectiveRows);
      onApply(built, constraints);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to build Cartesian coordinates from Z-matrix');
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" role="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2>Z-Matrix Editor</h2>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="tabs-row">
          <button className={tab === 'table' ? 'tab active' : 'tab'} onClick={() => switchTab('table')}>
            Table ({rows.length} atoms)
          </button>
          <button className={tab === 'text' ? 'tab active' : 'tab'} onClick={() => switchTab('text')}>
            Gaussian Text
          </button>
        </div>

        {error && <div className="warning-banner warning-danger mt-xs">{error}</div>}

        {tab === 'table' ? (
          <div className="mt-xs" style={{ maxHeight: 380, overflow: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>El</th>
                  <th>B-ref</th>
                  <th>Bond (Å)</th>
                  <th>Flag</th>
                  <th>A-ref</th>
                  <th>Angle (°)</th>
                  <th>Flag</th>
                  <th>D-ref</th>
                  <th>Dihed (°)</th>
                  <th>Flag</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    <td>{i + 1}</td>
                    <td>
                      <input
                        className="input-num-xs"
                        style={{ width: 42 }}
                        value={r.element}
                        onChange={(e) => updateRow(i, { element: e.target.value })}
                      />
                    </td>
                    <td>
                      {i >= 1 && (
                        <input
                          type="number"
                          className="input-num-xs"
                          style={{ width: 44 }}
                          min={1}
                          max={i}
                          value={r.bondTo ?? 1}
                          onChange={(e) => updateRow(i, { bondTo: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 1 && (
                        <input
                          type="number"
                          step={0.01}
                          className="input-num-xs"
                          style={{ width: 68 }}
                          value={r.bond !== undefined ? Number(r.bond.toFixed(4)) : 1.5}
                          onChange={(e) => updateRow(i, { bond: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 1 && (
                        <select
                          className="input-num-xs"
                          value={r.flags?.bond ?? 'O'}
                          onChange={(e) => updateFlag(i, 'bond', e.target.value as ZFlag)}
                        >
                          <option value="O">O</option>
                          <option value="F">F</option>
                          <option value="S">S</option>
                        </select>
                      )}
                    </td>
                    <td>
                      {i >= 2 && (
                        <input
                          type="number"
                          className="input-num-xs"
                          style={{ width: 44 }}
                          min={1}
                          max={i}
                          value={r.angleTo ?? 2}
                          onChange={(e) => updateRow(i, { angleTo: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 2 && (
                        <input
                          type="number"
                          step={0.5}
                          className="input-num-xs"
                          style={{ width: 68 }}
                          value={r.angle !== undefined ? Number(r.angle.toFixed(3)) : 109.5}
                          onChange={(e) => updateRow(i, { angle: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 2 && (
                        <select
                          className="input-num-xs"
                          value={r.flags?.angle ?? 'O'}
                          onChange={(e) => updateFlag(i, 'angle', e.target.value as ZFlag)}
                        >
                          <option value="O">O</option>
                          <option value="F">F</option>
                          <option value="S">S</option>
                        </select>
                      )}
                    </td>
                    <td>
                      {i >= 3 && (
                        <input
                          type="number"
                          className="input-num-xs"
                          style={{ width: 44 }}
                          min={1}
                          max={i}
                          value={r.dihedralTo ?? 3}
                          onChange={(e) => updateRow(i, { dihedralTo: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 3 && (
                        <input
                          type="number"
                          step={1}
                          className="input-num-xs"
                          style={{ width: 68 }}
                          value={r.dihedral !== undefined ? Number(r.dihedral.toFixed(3)) : 0}
                          onChange={(e) => updateRow(i, { dihedral: Number(e.target.value) })}
                        />
                      )}
                    </td>
                    <td>
                      {i >= 3 && (
                        <select
                          className="input-num-xs"
                          value={r.flags?.dihedral ?? 'O'}
                          onChange={(e) => updateFlag(i, 'dihedral', e.target.value as ZFlag)}
                        >
                          <option value="O">O</option>
                          <option value="F">F</option>
                          <option value="S">S</option>
                        </select>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="row-gap mt-xs">
              <button className="btn btn-ghost btn-xs" onClick={handleAddRow}>
                + Add atom
              </button>
              {rows.length > 1 && (
                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => setRows((prev) => prev.slice(0, -1))}
                >
                  Remove last
                </button>
              )}
              <span className="muted-note" style={{ marginLeft: 'auto' }}>
                Flags: O = optimize, F = freeze, S = scan
              </span>
            </div>
          </div>
        ) : (
          <textarea
            className="code-editor mt-xs"
            rows={16}
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            placeholder={'C\nH 1 r1\n...\nVariables:\n  r1 1.090000'}
          />
        )}

        <div className="modal-footer">
          <button className="btn btn-ghost btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary btn-sm" onClick={handleApply}>
            Apply
          </button>
        </div>
      </div>
    </div>
  );
};
