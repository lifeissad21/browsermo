import React, { useEffect, useMemo, useState } from 'react';
import type { JobRecord } from '../../shared/types';
import { computeFormula } from '../chemistry/formats';
import {
  convertEnergy,
  ENERGY_UNITS,
  formatEnergy,
  getComparableEnergyHartree,
  type EnergyUnit,
} from '../chemistry/units';
import { broadenSpectrum, downloadBlob, niceTicks, toCsv } from '../chemistry/spectra';
import { fetchJobDetail } from '../services/bridgeClient';

const OVERLAY_COLORS = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#a855f7', '#06b6d4', '#ec4899'];

interface JobCompareModalProps {
  jobs: JobRecord[];
  onClose: () => void;
  initialUnit?: EnergyUnit;
}

export const JobCompareModal: React.FC<JobCompareModalProps> = ({
  jobs,
  onClose,
  initialUnit = 'kcal/mol',
}) => {
  const completedJobs = useMemo(() => jobs.filter((j) => j.status === 'completed'), [jobs]);
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    completedJobs.slice(0, Math.min(4, completedJobs.length)).map((j) => j.id),
  );
  const [refId, setRefId] = useState<string>(() => completedJobs[0]?.id ?? '');
  const [unit, setUnit] = useState<EnergyUnit>(initialUnit);
  const [coeffs, setCoeffs] = useState<Record<string, number>>({});
  const [hydratedById, setHydratedById] = useState<Record<string, JobRecord>>({});
  const [loadingDetails, setLoadingDetails] = useState(false);

  const selectedJobs = useMemo(
    () =>
      completedJobs
        .filter((j) => selectedIds.includes(j.id))
        .map((j) => (j.summary && hydratedById[j.id] ? hydratedById[j.id] : j)),
    [completedJobs, selectedIds, hydratedById],
  );

  // Hydrate summary jobs on demand so stoichiometry balance and IR overlays have full data
  useEffect(() => {
    const missing = selectedJobs.filter((j) => j.summary && j.runtime === 'native-bridge' && !hydratedById[j.id]);
    if (missing.length === 0) return;
    let cancelled = false;
    setLoadingDetails(true);
    Promise.all(missing.map((j) => fetchJobDetail(j.id).catch(() => null)))
      .then((results) => {
        if (cancelled) return;
        setHydratedById((prev) => {
          const next = { ...prev };
          for (const full of results) {
            if (full) next[full.id] = full;
          }
          return next;
        });
      })
      .finally(() => {
        if (!cancelled) setLoadingDetails(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedJobs, hydratedById]);

  const effectiveRefId = selectedIds.includes(refId) ? refId : (selectedJobs[0]?.id ?? '');
  const refEnergyHa = useMemo(() => {
    const j = selectedJobs.find((x) => x.id === effectiveRefId);
    return j ? getComparableEnergyHartree(j) : undefined;
  }, [selectedJobs, effectiveRefId]);

  const unitLabel = ENERGY_UNITS.find((u) => u.id === unit)?.label ?? unit;

  const toggleJob = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  // Reaction energy & stoichiometry balance check
  const reactionSummary = useMemo(() => {
    const active = selectedJobs
      .map((j) => ({ job: j, c: coeffs[j.id] ?? 0, e: getComparableEnergyHartree(j) }))
      .filter((x) => x.c !== 0);
    if (active.length === 0) return null;

    let sumHa = 0;
    let missingEnergy = false;
    const atomBalance = new Map<string, number>();

    for (const { job, c, e } of active) {
      if (e === undefined) missingEnergy = true;
      else sumHa += c * e;
      const atoms = job.results?.finalMolecule?.atoms ?? job.inputMolecule.atoms;
      for (const a of atoms) {
        atomBalance.set(a.element, (atomBalance.get(a.element) ?? 0) + c);
      }
    }

    const unbalanced = [...atomBalance.entries()]
      .filter(([, count]) => Math.abs(count) > 1e-6)
      .map(([el, count]) => `${el}: ${count > 0 ? '+' : ''}${count}`);

    const converted = missingEnergy ? null : convertEnergy(sumHa, 'hartree', unit);
    return { sumHa, converted, missingEnergy, unbalanced };
  }, [selectedJobs, coeffs, unit]);

  // Overlaid IR curves for selected jobs that have normal modes
  const irJobs = useMemo(
    () => selectedJobs.filter((j) => j.results?.normalModes && j.results.normalModes.some((m) => m.frequencyCm1 > 50)),
    [selectedJobs],
  );

  const irOverlay = useMemo(() => {
    if (irJobs.length === 0) return null;
    const w = 640;
    const h = 190;
    const padL = 36;
    const padR = 14;
    const padT = 14;
    const padB = 28;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const minX = 0;
    const maxX = Math.max(
      4000,
      ...irJobs.flatMap((j) => (j.results?.normalModes ?? []).map((m) => Math.ceil((m.frequencyCm1 + 300) / 500) * 500)),
    );
    const curves = irJobs.map((j, idx) => {
      const lines = (j.results?.normalModes ?? [])
        .filter((m) => m.frequencyCm1 > 50)
        .map((m) => ({ x: m.frequencyCm1, intensity: m.irIntensity ?? 20 }));
      const { x, y } = broadenSpectrum(lines, minX, maxX, 24, 500, 'lorentzian');
      const maxY = Math.max(1e-6, ...y);
      const d = x
        .map((f, i) => {
          const px = padL + ((maxX - f) / (maxX - minX)) * plotW;
          const py = padT + (1 - y[i] / maxY) * plotH;
          return `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`;
        })
        .join(' ');
      return { id: j.id, name: j.name, color: OVERLAY_COLORS[idx % OVERLAY_COLORS.length], d };
    });
    return { w, h, padL, padR, padT, padB, plotW, plotH, minX, maxX, curves };
  }, [irJobs]);

  const handleExportCsv = () => {
    const rows = selectedJobs.map((j) => {
      const atoms = j.results?.finalMolecule?.atoms ?? j.inputMolecule.atoms;
      const eHa = getComparableEnergyHartree(j);
      const eUnit = eHa !== undefined ? convertEnergy(eHa, 'hartree', unit) : null;
      const dE = eHa !== undefined && refEnergyHa !== undefined ? convertEnergy(eHa - refEnergyHa, 'hartree', unit) : null;
      const imag = j.results?.imaginaryCount ?? j.results?.normalModes?.filter((m) => m.frequencyCm1 < 0).length;
      return [
        j.name,
        j.configSummary,
        j.formula || computeFormula(atoms),
        eHa !== undefined ? Number(eHa.toFixed(8)) : '',
        eUnit !== null ? Number(formatEnergy(eUnit, unit)) : '',
        dE !== null ? Number(formatEnergy(dE, unit)) : '',
        j.results?.dipoleDebye ? Number(j.results.dipoleDebye.total.toFixed(4)) : '',
        imag !== undefined ? imag : '',
        j.results?.wallTimeSec !== undefined ? Number(j.results.wallTimeSec.toFixed(2)) : '',
        coeffs[j.id] ?? 0,
      ];
    });
    downloadBlob(
      toCsv(
        [
          'name',
          'engine_config',
          'formula',
          'energy_hartree',
          `energy_${unit}`,
          `delta_E_${unit}`,
          'dipole_debye',
          'imaginary_freqs',
          'wall_time_s',
          'rxn_coeff',
        ],
        rows,
      ),
      'job-comparison.csv',
      'text/csv;charset=utf-8',
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <strong>
            Compare Jobs{loadingDetails ? <span className="muted" style={{ fontWeight: 400, marginLeft: 8 }}>Loading full details…</span> : null}
          </strong>
          <div className="row-gap">
            <label className="chart-ctrl">
              <span>Units</span>
              <select className="input-num-xs" value={unit} onChange={(e) => setUnit(e.target.value as EnergyUnit)}>
                {ENERGY_UNITS.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn btn-ghost btn-xs" disabled={selectedJobs.length === 0} onClick={handleExportCsv}>
              Export CSV
            </button>
            <button className="btn btn-ghost btn-xs" onClick={onClose}>
              Close
            </button>
          </div>
        </div>

        <div className="modal-body stack-md">
          {completedJobs.length === 0 ? (
            <div className="muted-note">No completed jobs yet.</div>
          ) : (
            <>
              <div>
                <div className="section-label">Select completed jobs</div>
                <div className="compare-picker">
                  {completedJobs.map((j) => (
                    <label key={j.id} className="compare-chip">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(j.id)}
                        onChange={() => toggleJob(j.id)}
                      />
                      <span>{j.name}</span>
                      <span className="muted">({j.engine})</span>
                    </label>
                  ))}
                </div>
              </div>

              {selectedJobs.length > 0 && (
                <div className="compare-table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th title="Reference job for ΔE">Ref</th>
                        <th>Name</th>
                        <th>Config</th>
                        <th>Formula</th>
                        <th className="num">Energy ({unitLabel})</th>
                        <th className="num">ΔE ({unitLabel})</th>
                        <th className="num">Dipole (D)</th>
                        <th className="num">Imag.</th>
                        <th className="num">Wall (s)</th>
                        <th className="num" title="Stoichiometric coefficient (− reactant, + product)">
                          Coeff
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedJobs.map((j) => {
                        const atoms = j.results?.finalMolecule?.atoms ?? j.inputMolecule.atoms;
                        const eHa = getComparableEnergyHartree(j);
                        const eConv = eHa !== undefined ? convertEnergy(eHa, 'hartree', unit) : null;
                        const dE =
                          eHa !== undefined && refEnergyHa !== undefined
                            ? convertEnergy(eHa - refEnergyHa, 'hartree', unit)
                            : null;
                        const imag =
                          j.results?.imaginaryCount ??
                          (j.results?.normalModes
                            ? j.results.normalModes.filter((m) => m.frequencyCm1 < 0).length
                            : undefined);
                        return (
                          <tr key={j.id}>
                            <td>
                              <input
                                type="radio"
                                name="compare-ref"
                                checked={j.id === effectiveRefId}
                                onChange={() => setRefId(j.id)}
                              />
                            </td>
                            <td>
                              <strong>{j.name}</strong>
                            </td>
                            <td className="muted">{j.configSummary}</td>
                            <td className="mono">{j.formula || computeFormula(atoms)}</td>
                            <td className="num mono">
                              {eConv !== null ? formatEnergy(eConv, unit) : '—'}
                            </td>
                            <td className="num mono">
                              {dE !== null ? `${dE >= 0 ? '+' : ''}${formatEnergy(dE, unit)}` : '—'}
                            </td>
                            <td className="num mono">
                              {j.results?.dipoleDebye ? j.results.dipoleDebye.total.toFixed(3) : '—'}
                            </td>
                            <td className={`num ${imag && imag > 0 ? 'text-neg' : ''}`}>
                              {imag !== undefined ? imag : '—'}
                            </td>
                            <td className="num">
                              {j.results?.wallTimeSec !== undefined ? j.results.wallTimeSec.toFixed(1) : '—'}
                            </td>
                            <td className="num">
                              <input
                                type="number"
                                className="input-num-xs"
                                style={{ width: 54 }}
                                step={1}
                                value={coeffs[j.id] ?? 0}
                                onChange={(e) =>
                                  setCoeffs((prev) => ({
                                    ...prev,
                                    [j.id]: Number.isFinite(Number(e.target.value)) ? Number(e.target.value) : 0,
                                  }))
                                }
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {reactionSummary && (
                <div className="sub-card">
                  <div className="row-between">
                    <strong>Reaction Energy (ΔE_rxn = Σ cᵢ · Eᵢ)</strong>
                    <span className="mono">
                      {reactionSummary.missingEnergy || reactionSummary.converted === null
                        ? 'Missing energy on a selected species'
                        : `${reactionSummary.converted >= 0 ? '+' : ''}${formatEnergy(reactionSummary.converted, unit)} ${unitLabel}`}
                    </span>
                  </div>
                  {reactionSummary.unbalanced.length > 0 && (
                    <div className="warning-banner mt-xs">
                      Atom counts do not balance ({reactionSummary.unbalanced.join(', ')}). Check your coefficients.
                    </div>
                  )}
                </div>
              )}

              {irOverlay && (
                <div className="chart-box">
                  <div className="chart-title">Overlaid IR Spectra (normalized absorbance)</div>
                  <div className="compare-legend">
                    {irOverlay.curves.map((c) => (
                      <span key={c.id} className="compare-legend-item">
                        <span className="compare-swatch" style={{ background: c.color }} />
                        {c.name}
                      </span>
                    ))}
                  </div>
                  <svg viewBox={`0 0 ${irOverlay.w} ${irOverlay.h}`} className="spectrum-svg">
                    <line
                      x1={irOverlay.padL}
                      y1={irOverlay.padT + irOverlay.plotH}
                      x2={irOverlay.w - irOverlay.padR}
                      y2={irOverlay.padT + irOverlay.plotH}
                      stroke="var(--border)"
                    />
                    {irOverlay.curves.map((c) => (
                      <path key={c.id} d={c.d} fill="none" stroke={c.color} strokeWidth={1.6} strokeOpacity={0.9} />
                    ))}
                    {niceTicks(irOverlay.minX, irOverlay.maxX, 8).map((tick) => {
                      const x =
                        irOverlay.padL +
                        ((irOverlay.maxX - tick) / (irOverlay.maxX - irOverlay.minX)) * irOverlay.plotW;
                      return (
                        <g key={tick}>
                          <line
                            x1={x}
                            y1={irOverlay.padT + irOverlay.plotH}
                            x2={x}
                            y2={irOverlay.padT + irOverlay.plotH + 5}
                            stroke="var(--muted)"
                          />
                          <text x={x} y={irOverlay.h - 11} fontSize={9.5} fill="var(--muted)" textAnchor="middle">
                            {tick}
                          </text>
                        </g>
                      );
                    })}
                    <text
                      x={irOverlay.padL + irOverlay.plotW / 2}
                      y={irOverlay.h - 1}
                      fontSize={9}
                      fill="var(--muted)"
                      textAnchor="middle"
                    >
                      Wavenumber (cm⁻¹)
                    </text>
                  </svg>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
