import React, { useDeferredValue, useEffect, useMemo, useState } from 'react';
import type { CubeMetadata, JobRecord, NormalMode } from '../../shared/types';
import {
  convertEnergy,
  ENERGY_UNITS,
  formatEnergy,
  jobMethodAndBasis,
  PRIMARY_ENERGY_ORDER,
  type EnergyUnit,
} from '../chemistry/freqScaling';
import { fetchJobFile } from '../services/bridgeClient';
import { LogViewer } from './LogViewer';
import { DosChart, IrSpectrumChart, NmrChart, ScanChart, TrajectoryChart, UvVisChart } from './SpectrumChart';

function primaryEnergyKey(energies: Record<string, { value: number; unit: string }>): string | undefined {
  for (const key of PRIMARY_ENERGY_ORDER) {
    if (key in energies) return key;
  }
  return Object.keys(energies)[0];
}

interface JobResultsPanelProps {
  job: JobRecord;
  onNewJobFromThis: () => void;
  onCancelJob: (jobId: string) => void;
  onSaveNotes: (jobId: string, notes: string) => Promise<void>;
  onUpdateMeta: (jobId: string, patch: { name?: string; folder?: string }) => Promise<void>;
  onResubmit?: (jobId: string) => void;
  onExportJob?: (job: JobRecord) => void;
  onLoadEspMapped?: () => void;
  espMappedActive?: boolean;
  energyUnit: EnergyUnit;
  onChangeEnergyUnit: (unit: EnergyUnit) => void;
  onSelectAtom?: (idx: number) => void;
  onSelectAtoms?: (indices: number[]) => void;
  chargeSource?: 'mulliken' | 'npa' | 'fukui_plus' | 'fukui_minus';
  onChangeChargeSource?: (src: 'mulliken' | 'npa' | 'fukui_plus' | 'fukui_minus') => void;
  activeMode: NormalMode | null;
  animateMode: boolean;
  onSelectMode: (mode: NormalMode | null) => void;
  onToggleAnimateMode: () => void;
  showChargeColors: boolean;
  onToggleChargeColors: () => void;
  showDipole: boolean;
  onToggleDipole: () => void;
  activeTrajectoryStep: number;
  onSelectTrajectoryStep: (stepIdx: number) => void;
  activeScanIndex: number | null;
  onSelectScanPoint: (idx: number) => void;
  onLoadCube: (cube: CubeMetadata | null) => void;
  activeCubeFilename: string | null;
  cubeIsoValue: number;
  onChangeCubeIso: (val: number) => void;
  loadingCube: boolean;
}

type ResultTab = 'summary' | 'raw' | 'modes' | 'trajectory' | 'uvvis' | 'nmr' | 'scan' | 'irc' | 'md' | 'dos' | 'nbo' | 'fukui' | 'orbitals' | 'files';

const JobResultsPanelImpl: React.FC<JobResultsPanelProps> = ({
  job,
  onNewJobFromThis,
  onCancelJob,
  onSaveNotes,
  onUpdateMeta,
  onResubmit,
  onExportJob,
  onLoadEspMapped,
  espMappedActive = false,
  energyUnit,
  onChangeEnergyUnit,
  onSelectAtom,
  onSelectAtoms,
  chargeSource = 'mulliken',
  onChangeChargeSource,
  activeMode,
  animateMode,
  onSelectMode,
  onToggleAnimateMode,
  showChargeColors,
  onToggleChargeColors,
  showDipole,
  onToggleDipole,
  activeTrajectoryStep,
  onSelectTrajectoryStep,
  activeScanIndex,
  onSelectScanPoint,
  onLoadCube,
  activeCubeFilename,
  cubeIsoValue,
  onChangeCubeIso,
  loadingCube,
}) => {
  const [tab, setTab] = useState<ResultTab>('summary');
  const [logFilter, setLogFilter] = useState('');
  const [autoScroll, setAutoScroll] = useState(job.status === 'running');
  const [notesDraft, setNotesDraft] = useState(job.notes ?? '');
  const [notesSaved, setNotesSaved] = useState(false);
  const [copied, setCopied] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(job.name);
  const [folderDraft, setFolderDraft] = useState(job.folder ?? '');
  const [irScaleFactor, setIrScaleFactor] = useState(1.0);
  const [nboSort, setNboSort] = useState<'index' | 'occupancy' | 'energy'>('index');
  const [e2SortDesc, setE2SortDesc] = useState(true);
  const res = job.results;

  const methodBasis = useMemo(() => jobMethodAndBasis(job), [job]);
  const primaryKey = useMemo(() => (res ? primaryEnergyKey(res.energies) : undefined), [res]);
  const hasEspPair = useMemo(() => {
    const names = new Set((res?.cubes ?? []).map((c) => c.filename.toLowerCase()));
    return names.has('dt.cube') && names.has('esp.cube');
  }, [res?.cubes]);

  useEffect(() => {
    setNotesDraft(job.notes ?? '');
    setNotesSaved(false);
    setTitleDraft(job.name);
    setFolderDraft(job.folder ?? '');
    setEditingTitle(false);
    setAutoScroll(job.status === 'running');
    setIrScaleFactor(1.0);
  }, [job.id]);

  useEffect(() => {
    setTitleDraft(job.name);
    setFolderDraft(job.folder ?? '');
  }, [job.name, job.folder]);

  useEffect(() => {
    setTab((cur) => {
      if (cur === 'modes' && !(job.results?.normalModes && job.results.normalModes.length > 0)) return 'summary';
      if (cur === 'trajectory' && !(job.results?.trajectory && job.results.trajectory.length > 1)) return 'summary';
      if (cur === 'uvvis' && !(job.results?.excitedStates && job.results.excitedStates.length > 0)) return 'summary';
      if (cur === 'nmr' && !(job.results?.nmrShieldings && job.results.nmrShieldings.length > 0)) return 'summary';
      if (cur === 'scan' && !(job.results?.scan && job.results.scan.points.length > 0)) return 'summary';
      if (cur === 'irc' && !(job.results?.ircPath && job.results.ircPath.length > 1)) return 'summary';
      if (cur === 'orbitals' && !(job.results?.cubes && job.results.cubes.length > 0)) return 'summary';
      return cur;
    });
  }, [
    job.id,
    job.results?.normalModes?.length,
    job.results?.trajectory?.length,
    job.results?.excitedStates?.length,
    job.results?.nmrShieldings?.length,
    job.results?.scan?.points.length,
    job.results?.ircPath?.length,
    job.results?.cubes?.length,
  ]);

  // Split once per outputLog update; filtering reuses the array and passes lines directly to LogViewer
  const deferredFilter = useDeferredValue(logFilter);
  const rawLogLines = useMemo(
    () => (job.outputLog || '(waiting for engine output…)').split('\n'),
    [job.outputLog],
  );
  const filteredLogLines = useMemo(() => {
    const q = deferredFilter.trim().toLowerCase();
    if (!q) return rawLogLines;
    const matched = rawLogLines.filter((line) => line.toLowerCase().includes(q));
    return matched.length > 0 ? matched : ['(no matching lines)'];
  }, [rawLogLines, deferredFilter]);

  const downloadText = (content: string, filename: string) => {
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const [fileErr, setFileErr] = useState<string | null>(null);

  const handleDownloadJobFile = async (filename: string) => {
    setFileErr(null);
    try {
      const content = await fetchJobFile(job.id, filename);
      downloadText(content, filename);
    } catch (e: unknown) {
      setFileErr(e instanceof Error ? e.message : `Could not download ${filename}`);
    }
  };

  const commitTitle = () => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== job.name) {
      void onUpdateMeta(job.id, { name: trimmed });
    } else {
      setTitleDraft(job.name);
    }
  };

  const commitFolder = () => {
    const trimmed = folderDraft.trim();
    if (trimmed !== (job.folder ?? '')) {
      void onUpdateMeta(job.id, { folder: trimmed });
    }
  };

  const atomsForBonds = res?.finalMolecule?.atoms ?? job.inputMolecule.atoms;
  const energyUnitLabel = ENERGY_UNITS.find((u) => u.id === energyUnit)?.label ?? energyUnit;

  return (
    <div className="results-panel">
      <div className="results-header">
        <div className="row-between">
          {editingTitle ? (
            <input
              className="input-xs results-title-input"
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitTitle();
                if (e.key === 'Escape') {
                  setTitleDraft(job.name);
                  setEditingTitle(false);
                }
              }}
            />
          ) : (
            <div
              className="results-title results-title-editable"
              title="Click to rename job"
              onClick={() => setEditingTitle(true)}
            >
              {job.name}
            </div>
          )}
          <span className={`status-tag status-${job.status}`}>{job.status}</span>
        </div>
        <div className="row-between results-meta-row">
          <div className="muted-note">
            {job.configSummary} · {job.runtime === 'browser-wasm' ? 'Browser WASM' : 'Bridge'}
          </div>
          <input
            className="input-xs folder-input-inline"
            value={folderDraft}
            placeholder="Folder"
            title="Job folder (Enter or blur to save)"
            onChange={(e) => setFolderDraft(e.target.value)}
            onBlur={commitFolder}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            }}
          />
        </div>
        <div className="results-actions">
          {(job.status === 'running' || job.status === 'queued') && (
            <button className="btn btn-danger btn-sm" onClick={() => onCancelJob(job.id)}>
              Stop Job
            </button>
          )}
          {(job.status === 'failed' || job.status === 'cancelled') && onResubmit && job.runtime === 'native-bridge' && (
            <button
              className="btn btn-primary btn-sm"
              title="Re-run this job using its original request settings"
              onClick={() => onResubmit(job.id)}
            >
              Resubmit
            </button>
          )}
          <button className="btn btn-ghost btn-sm" onClick={() => setTab('raw')}>
            Raw Output
          </button>
          {onExportJob && (
            <button
              className="btn btn-ghost btn-sm"
              title="Download this entire job (inputs, outputs, cubes, notes and results) as a .zip archive"
              onClick={() => onExportJob(job)}
            >
              Export job (.zip)
            </button>
          )}
          {res?.dipoleDebye && (
            <button
              className={`btn btn-sm ${showDipole ? 'btn-primary' : 'btn-ghost'}`}
              onClick={onToggleDipole}
            >
              {showDipole ? 'Hide Dipole' : `Dipole (${res.dipoleDebye.total.toFixed(2)} D)`}
            </button>
          )}
          <button
            className="btn btn-primary btn-sm"
            title="Copy this job's geometry and settings into a new job. This job stays unchanged."
            onClick={onNewJobFromThis}
          >
            New job from this
          </button>
        </div>
      </div>

      <div className="tabs-row">
        <button className={tab === 'summary' ? 'tab active' : 'tab'} onClick={() => setTab('summary')}>
          Quantities
        </button>
        <button className={tab === 'raw' ? 'tab active' : 'tab'} onClick={() => setTab('raw')}>
          Raw Output
        </button>
        {res?.normalModes && res.normalModes.length > 0 && (
          <button className={tab === 'modes' ? 'tab active' : 'tab'} onClick={() => setTab('modes')}>
            IR ({res.normalModes.length})
          </button>
        )}
        {res?.trajectory && res.trajectory.length > 1 && (
          <button className={tab === 'trajectory' ? 'tab active' : 'tab'} onClick={() => setTab('trajectory')}>
            Steps ({res.trajectory.length})
          </button>
        )}
        {res?.excitedStates && res.excitedStates.length > 0 && (
          <button className={tab === 'uvvis' ? 'tab active' : 'tab'} onClick={() => setTab('uvvis')}>
            UV-Vis ({res.excitedStates.length})
          </button>
        )}
        {res?.nmrShieldings && res.nmrShieldings.length > 0 && (
          <button className={tab === 'nmr' ? 'tab active' : 'tab'} onClick={() => setTab('nmr')}>
            NMR ({res.nmrShieldings.length})
          </button>
        )}
        {res?.scan && res.scan.points.length > 0 && (
          <button className={tab === 'scan' ? 'tab active' : 'tab'} onClick={() => setTab('scan')}>
            Scan ({res.scan.points.length})
          </button>
        )}
        {res?.ircPath && res.ircPath.length > 1 && (
          <button className={tab === 'irc' ? 'tab active' : 'tab'} onClick={() => setTab('irc')}>
            IRC ({res.ircPath.length})
          </button>
        )}
        {res?.md && res.md.frames.length > 0 && (
          <button className={tab === 'md' ? 'tab active' : 'tab'} onClick={() => setTab('md')}>
            MD ({res.md.frames.length})
          </button>
        )}
        {res?.dos && res.dos.energiesEv.length > 0 && (
          <button className={tab === 'dos' ? 'tab active' : 'tab'} onClick={() => setTab('dos')}>
            DOS
          </button>
        )}
        {(res?.naturalCharges?.length || res?.nbos?.length || res?.nboInteractions?.length) ? (
          <button className={tab === 'nbo' ? 'tab active' : 'tab'} onClick={() => setTab('nbo')}>
            NBO
          </button>
        ) : null}
        {res?.fukuiIndices && res.fukuiIndices.length > 0 && (
          <button className={tab === 'fukui' ? 'tab active' : 'tab'} onClick={() => setTab('fukui')}>
            Fukui
          </button>
        )}
        {res?.cubes && res.cubes.length > 0 && (
          <button className={tab === 'orbitals' ? 'tab active' : 'tab'} onClick={() => setTab('orbitals')}>
            Orbitals ({res.cubes.length})
          </button>
        )}
        <button className={tab === 'files' ? 'tab active' : 'tab'} onClick={() => setTab('files')}>
          Files &amp; Notes
        </button>
      </div>

      <div className="results-body">
        {tab === 'summary' && (
          <div className="stack-md">
            {res?.errorMessage && <div className="error-banner">{res.errorMessage}</div>}
            {(job.status === 'running' || job.status === 'queued') && (
              <div className="info-banner">
                <div>{job.status === 'running' ? 'Running…' : 'Queued…'} Live output is under Raw Output.</div>
                {job.progressText && <div className="mono progress-line">{job.progressText}</div>}
              </div>
            )}

            {res && (
              <>
                <div className="row-between">
                  <span className="section-label">Summary</span>
                  <label className="chart-ctrl">
                    <span>Units</span>
                    <select
                      className="input-num-xs"
                      value={energyUnit}
                      onChange={(e) => onChangeEnergyUnit(e.target.value as EnergyUnit)}
                    >
                      {ENERGY_UNITS.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Calculated Quantity</th>
                      <th className="num">Value</th>
                    </tr>
                  </thead>
                  <tbody>
                    {res.engineVersion && (
                      <tr>
                        <td>Engine Version</td>
                        <td className="num">{res.engineVersion}</td>
                      </tr>
                    )}
                    {res.basis && (
                      <tr>
                        <td>Basis Set</td>
                        <td className="num">{res.basis}</td>
                      </tr>
                    )}
                    {res.pointGroup && (
                      <tr>
                        <td>Symmetry (Point Group)</td>
                        <td className="num">{res.pointGroup}</td>
                      </tr>
                    )}
                    {Object.entries(res.energies).map(([k, v]) => {
                      const converted = convertEnergy(v.value, v.unit, energyUnit);
                      const isPrimary = k === primaryKey;
                      const formatted =
                        converted !== null ? formatEnergy(converted, energyUnit) : v.value.toFixed(8);
                      const unitShown = converted !== null ? energyUnitLabel : v.unit;
                      return (
                        <tr key={k}>
                          <td>{isPrimary ? <strong>{k}</strong> : k}</td>
                          <td className="num" title={`Original: ${v.value} ${v.unit}`}>
                            {isPrimary ? <strong>{formatted}</strong> : formatted} {unitShown}
                          </td>
                        </tr>
                      );
                    })}
                    {res.rotationalConstantsGHz && (
                      <tr>
                        <td>Rotational Constants (GHz)</td>
                        <td className="num mono">
                          {res.rotationalConstantsGHz.map((c) => c.toFixed(3)).join(', ')}
                        </td>
                      </tr>
                    )}
                    {(res.wallTimeSec !== undefined || res.cpuTimeSec !== undefined) && (
                      <tr>
                        <td>Time (Wall / CPU)</td>
                        <td className="num">
                          {res.wallTimeSec !== undefined ? `${res.wallTimeSec.toFixed(2)} s` : '—'}
                          {' / '}
                          {res.cpuTimeSec !== undefined ? `${res.cpuTimeSec.toFixed(2)} s` : '—'}
                        </td>
                      </tr>
                    )}
                    {res.thermochemistry &&
                      Object.entries(res.thermochemistry).map(([k, v]) => (
                        <tr key={k}>
                          <td>{k}</td>
                          <td className="num">{v}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>

                {/* Dedicated Dipole Moment card */}
                {res.dipoleDebye && (
                  <div className="sub-card">
                    <div className="row-between mb-xs">
                      <strong>Dipole Moment (Debye)</strong>
                      <button
                        className={`btn btn-xs ${showDipole ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={onToggleDipole}
                      >
                        {showDipole ? '3D Vector Shown' : 'Show 3D Vector'}
                      </button>
                    </div>
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>μ<sub>x</sub></th>
                          <th>μ<sub>y</sub></th>
                          <th>μ<sub>z</sub></th>
                          <th className="num">Total |μ|</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td className="mono">{res.dipoleDebye.x.toFixed(4)}</td>
                          <td className="mono">{res.dipoleDebye.y.toFixed(4)}</td>
                          <td className="mono">{res.dipoleDebye.z.toFixed(4)}</td>
                          <td className="num">
                            <strong>{res.dipoleDebye.total.toFixed(4)} D</strong>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                )}

                {(res.mullikenCharges?.length || res.naturalCharges?.length) ? (
                  <div className="sub-card">
                    <div className="row-between mb-xs">
                      <strong>
                        {chargeSource === 'npa' && res.naturalCharges?.length
                          ? 'Natural (NPA) Partial Charges'
                          : 'Mulliken Partial Charges'}
                      </strong>
                      <div className="row-gap">
                        {onChangeChargeSource &&
                          ((res.mullikenCharges?.length ? 1 : 0) +
                            (res.naturalCharges?.length ? 1 : 0) +
                            (res.fukuiIndices?.length ? 1 : 0) >
                            1) && (
                            <select
                              className="input-num-xs"
                              value={chargeSource}
                              onChange={(e) =>
                                onChangeChargeSource(
                                  e.target.value as 'mulliken' | 'npa' | 'fukui_plus' | 'fukui_minus',
                                )
                              }
                            >
                              {res.mullikenCharges?.length ? <option value="mulliken">Mulliken</option> : null}
                              {res.naturalCharges?.length ? <option value="npa">NPA</option> : null}
                              {res.fukuiIndices?.length ? <option value="fukui_plus">Fukui f⁺</option> : null}
                              {res.fukuiIndices?.length ? <option value="fukui_minus">Fukui f⁻</option> : null}
                            </select>
                          )}
                        <button
                          className={`btn btn-xs ${showChargeColors ? 'btn-primary' : 'btn-ghost'}`}
                          onClick={onToggleChargeColors}
                        >
                          {showChargeColors ? 'Atom Colors ON' : 'Color by Charge'}
                        </button>
                      </div>
                    </div>
                    <div className="charges-grid">
                      {(chargeSource === 'npa' && res.naturalCharges?.length
                        ? res.naturalCharges
                        : res.mullikenCharges ?? res.naturalCharges ?? []
                      ).map((c) => (
                        <div
                          key={c.atomIndex}
                          className="charge-chip"
                          style={{ cursor: onSelectAtom ? 'pointer' : undefined }}
                          onClick={() => onSelectAtom?.(c.atomIndex)}
                        >
                          <span className="muted">#{c.atomIndex + 1}</span>
                          <strong>{c.element}</strong>
                          <span className={c.charge < 0 ? 'text-neg' : 'text-pos'}>
                            {c.charge >= 0 ? '+' : ''}
                            {c.charge.toFixed(3)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {res.bondOrders && res.bondOrders.length > 0 && (
                  <details className="sub-card">
                    <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                      Bond Orders ({res.bondOrders.length})
                    </summary>
                    <table className="data-table mt-xs">
                      <thead>
                        <tr>
                          <th>Pair</th>
                          <th className="num">Order</th>
                        </tr>
                      </thead>
                      <tbody>
                        {res.bondOrders
                          .slice()
                          .sort((a, b) => b.order - a.order)
                          .map((bo, idx) => (
                            <tr key={idx}>
                              <td>
                                {atomsForBonds[bo.a]?.element ?? 'X'}#{bo.a + 1} – {atomsForBonds[bo.b]?.element ?? 'X'}#
                                {bo.b + 1}
                              </td>
                              <td className="num mono">{bo.order.toFixed(3)}</td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </details>
                )}
              </>
            )}
          </div>
        )}

        {tab === 'raw' && (
          <div className="stack-md">
            <div className="row-gap">
              <input
                className="input-xs"
                value={logFilter}
                onChange={(e) => setLogFilter(e.target.value)}
                placeholder="Filter lines"
              />
              <label className="chart-ctrl" title="Keep scrolled to the latest output">
                <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} />
                <span>Auto-scroll</span>
              </label>
              <button
                className="btn btn-ghost btn-xs"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(job.outputLog || '');
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  } catch {
                    downloadText(job.outputLog || '', `${job.id}.out`);
                  }
                }}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
              <button
                className="btn btn-ghost btn-xs"
                onClick={() => downloadText(job.outputLog || '', `${job.id}.out`)}
              >
                Save .out
              </button>
            </div>
            <LogViewer lines={filteredLogLines} autoScroll={autoScroll} />
          </div>
        )}

        {tab === 'modes' && res?.normalModes && (
          <div className="stack-md">
            <IrSpectrumChart
              modes={res.normalModes}
              activeModeIndex={activeMode?.index ?? null}
              onSelectMode={(m) => onSelectMode(m)}
              scaleFactor={irScaleFactor}
              onChangeScaleFactor={setIrScaleFactor}
              methodBasis={methodBasis}
              imaginaryCount={res.imaginaryCount}
              task={job.task}
            />
            <div className="row-between">
              <span className="muted-note">
                {activeMode
                  ? `Mode #${activeMode.index}: ${(activeMode.frequencyCm1 * irScaleFactor).toFixed(1)} cm⁻¹`
                  : 'Select a mode to animate'}
              </span>
              {activeMode && (
                <div className="row-gap">
                  <button className="btn btn-xs btn-primary" onClick={onToggleAnimateMode}>
                    {animateMode ? 'Pause' : 'Animate'}
                  </button>
                  <button className="btn btn-xs btn-ghost" onClick={() => onSelectMode(null)}>
                    Clear
                  </button>
                </div>
              )}
            </div>
            {(() => {
              const showRaman = res.normalModes.some((m) => m.ramanActivity !== undefined);
              const showVcd = res.normalModes.some((m) => m.vcdRotationalStrength !== undefined);
              return (
                <table className="data-table clickable">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Sym</th>
                      <th className="num">Freq (cm⁻¹)</th>
                      <th className="num">IR (km/mol)</th>
                      {showRaman && <th className="num">Raman (Å⁴/amu)</th>}
                      {showVcd && <th className="num">VCD R</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {res.normalModes.map((m) => {
                      const scaled = m.frequencyCm1 * irScaleFactor;
                      return (
                        <tr
                          key={m.index}
                          className={activeMode?.index === m.index ? 'selected-row' : ''}
                          onClick={() => onSelectMode(m)}
                        >
                          <td>{m.index}</td>
                          <td>{m.symmetry ?? '-'}</td>
                          <td
                            className={`num ${m.frequencyCm1 < 0 ? 'text-neg' : ''}`}
                            title={`Unscaled: ${m.frequencyCm1.toFixed(2)} cm⁻¹`}
                          >
                            {scaled < 0 ? `${Math.abs(scaled).toFixed(1)} i` : scaled.toFixed(1)}
                          </td>
                          <td className="num">{m.irIntensity !== undefined ? m.irIntensity.toFixed(2) : '—'}</td>
                          {showRaman && (
                            <td className="num">{m.ramanActivity !== undefined ? m.ramanActivity.toFixed(2) : '—'}</td>
                          )}
                          {showVcd && (
                            <td className="num">
                              {m.vcdRotationalStrength !== undefined ? m.vcdRotationalStrength.toFixed(2) : '—'}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              );
            })()}
          </div>
        )}

        {tab === 'trajectory' && res?.trajectory && (
          <div className="stack-md">
            <TrajectoryChart
              frames={res.trajectory}
              activeStep={activeTrajectoryStep}
              onSelectStep={onSelectTrajectoryStep}
            />
            <div className="slider-row">
              <label>
                Step {activeTrajectoryStep + 1} / {res.trajectory.length} — E ={' '}
                {res.trajectory[activeTrajectoryStep]?.energyHartree.toFixed(8)} Eh
              </label>
              <input
                type="range"
                min={0}
                max={res.trajectory.length - 1}
                value={activeTrajectoryStep}
                onChange={(e) => onSelectTrajectoryStep(Number(e.target.value))}
              />
            </div>
          </div>
        )}

        {tab === 'md' && res?.md && (
          <div className="stack-md">
            <TrajectoryChart
              title="Molecular Dynamics"
              frames={res.md.frames}
              timeFs={res.md.timeFs}
              temperatureK={res.md.temperatureK}
              activeStep={Math.min(activeTrajectoryStep, res.md.frames.length - 1)}
              onSelectStep={onSelectTrajectoryStep}
            />
            <div className="slider-row">
              <label>
                Frame {Math.min(activeTrajectoryStep, res.md.frames.length - 1) + 1} / {res.md.frames.length}
                {res.md.timeFs[activeTrajectoryStep] !== undefined
                  ? ` — t = ${(res.md.timeFs[activeTrajectoryStep] / 1000).toFixed(3)} ps`
                  : ''}
                {res.md.temperatureK?.[activeTrajectoryStep] !== undefined
                  ? ` — T = ${res.md.temperatureK[activeTrajectoryStep].toFixed(1)} K`
                  : ''}
              </label>
              <input
                type="range"
                min={0}
                max={Math.max(0, res.md.frames.length - 1)}
                value={Math.min(activeTrajectoryStep, Math.max(0, res.md.frames.length - 1))}
                onChange={(e) => onSelectTrajectoryStep(Number(e.target.value))}
              />
            </div>
          </div>
        )}

        {tab === 'uvvis' && res?.excitedStates && <UvVisChart states={res.excitedStates} />}

        {tab === 'dos' && res?.dos && <DosChart dos={res.dos} />}

        {tab === 'nbo' && res && (
          <div className="stack-md">
            {res.naturalCharges && res.naturalCharges.length > 0 && (
              <div>
                <div className="row-between mb-xs">
                  <span className="section-label">Natural Population Analysis (NPA Charges)</span>
                  {onChangeChargeSource && (
                    <button
                      className={`btn btn-xs ${showChargeColors && chargeSource === 'npa' ? 'btn-primary' : 'btn-ghost'}`}
                      onClick={() => {
                        onChangeChargeSource('npa');
                        if (!showChargeColors) onToggleChargeColors();
                      }}
                    >
                      Colour atoms by NPA
                    </button>
                  )}
                </div>
                <table className="data-table clickable">
                  <thead>
                    <tr>
                      <th>Atom</th>
                      <th className="num">Natural Charge (e)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {res.naturalCharges.map((c) => (
                      <tr key={c.atomIndex} onClick={() => onSelectAtoms?.([c.atomIndex]) ?? onSelectAtom?.(c.atomIndex)}>
                        <td>
                          {c.element}#{c.atomIndex + 1}
                        </td>
                        <td className={`num mono ${c.charge < 0 ? 'text-neg' : 'text-pos'}`}>
                          {c.charge >= 0 ? '+' : ''}
                          {c.charge.toFixed(4)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {res.nbos && res.nbos.length > 0 && (
              <div>
                <div className="row-between mb-xs">
                  <span className="section-label">Natural Bond Orbitals ({res.nbos.length})</span>
                  <select
                    className="input-num-xs"
                    value={nboSort}
                    onChange={(e) => setNboSort(e.target.value as 'index' | 'occupancy' | 'energy')}
                  >
                    <option value="index">Sort: #</option>
                    <option value="occupancy">Sort: Occ</option>
                    <option value="energy">Sort: Energy</option>
                  </select>
                </div>
                <table className="data-table clickable">
                  <thead>
                    <tr>
                      <th>#</th>
                      <th>Type</th>
                      <th>Atoms</th>
                      <th className="num">Occ</th>
                      <th className="num">E (Eh)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...res.nbos]
                      .sort((a, b) =>
                        nboSort === 'occupancy'
                          ? b.occupancy - a.occupancy
                          : nboSort === 'energy'
                            ? a.energyHartree - b.energyHartree
                            : a.index - b.index,
                      )
                      .map((o) => (
                        <tr key={o.index} onClick={() => o.atoms.length > 0 && onSelectAtoms?.(o.atoms)}>
                          <td>{o.index}</td>
                          <td className="mono">{o.type}</td>
                          <td>{o.atoms.map((idx) => `#${idx + 1}`).join(' – ') || '—'}</td>
                          <td className="num mono">{o.occupancy.toFixed(4)}</td>
                          <td className="num mono">{o.energyHartree.toFixed(4)}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}

            {res.nboInteractions && res.nboInteractions.length > 0 && (
              <div>
                <div className="row-between mb-xs">
                  <span className="section-label">Second-Order Perturbation E(2) ({res.nboInteractions.length})</span>
                  <button className="btn btn-ghost btn-xs" onClick={() => setE2SortDesc((d) => !d)}>
                    E(2) {e2SortDesc ? '↓' : '↑'}
                  </button>
                </div>
                <table className="data-table clickable">
                  <thead>
                    <tr>
                      <th>Donor</th>
                      <th>Acceptor</th>
                      <th className="num">E(2) (kcal/mol)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...res.nboInteractions]
                      .sort((a, b) => (e2SortDesc ? b.energyKcal - a.energyKcal : a.energyKcal - b.energyKcal))
                      .map((inter, idx) => (
                        <tr
                          key={idx}
                          onClick={() => {
                            const atoms = [...new Set([...(inter.donorAtoms ?? []), ...(inter.acceptorAtoms ?? [])])];
                            if (atoms.length > 0) onSelectAtoms?.(atoms);
                          }}
                        >
                          <td className="mono">{inter.donor}</td>
                          <td className="mono">{inter.acceptor}</td>
                          <td className="num mono">{inter.energyKcal.toFixed(2)}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'fukui' && res?.fukuiIndices && (
          <div className="stack-md">
            <div className="row-between">
              <span className="section-label">Condensed Fukui Reactivity Indices</span>
              {onChangeChargeSource && (
                <div className="row-gap">
                  <button
                    className={`btn btn-xs ${showChargeColors && chargeSource === 'fukui_plus' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => {
                      onChangeChargeSource('fukui_plus');
                      if (!showChargeColors) onToggleChargeColors();
                    }}
                  >
                    Colour f⁺
                  </button>
                  <button
                    className={`btn btn-xs ${showChargeColors && chargeSource === 'fukui_minus' ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => {
                      onChangeChargeSource('fukui_minus');
                      if (!showChargeColors) onToggleChargeColors();
                    }}
                  >
                    Colour f⁻
                  </button>
                </div>
              )}
            </div>
            <table className="data-table clickable">
              <thead>
                <tr>
                  <th>Atom</th>
                  <th className="num">f⁺ (nuc.)</th>
                  <th className="num">f⁻ (elec.)</th>
                  <th className="num">Δf (f⁺ − f⁻)</th>
                </tr>
              </thead>
              <tbody>
                {res.fukuiIndices.map((f) => (
                  <tr key={f.atomIndex} onClick={() => onSelectAtoms?.([f.atomIndex]) ?? onSelectAtom?.(f.atomIndex)}>
                    <td>
                      {f.element}#{f.atomIndex + 1}
                    </td>
                    <td className="num mono">{f.fPlus.toFixed(4)}</td>
                    <td className="num mono">{f.fMinus.toFixed(4)}</td>
                    <td className={`num mono ${f.fDual < 0 ? 'text-neg' : 'text-pos'}`}>
                      {f.fDual >= 0 ? '+' : ''}
                      {f.fDual.toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {tab === 'nmr' && res?.nmrShieldings && (
          <NmrChart
            shieldings={res.nmrShieldings}
            method={methodBasis.method}
            basis={methodBasis.basis}
            onSelectAtom={onSelectAtom}
          />
        )}

        {tab === 'scan' && res?.scan && (
          <ScanChart
            scan={res.scan}
            activeIndex={activeScanIndex}
            onSelect={onSelectScanPoint}
          />
        )}

        {tab === 'irc' && res?.ircPath && (
          <div className="stack-md">
            <TrajectoryChart
              frames={res.ircPath}
              activeStep={activeTrajectoryStep}
              onSelectStep={onSelectTrajectoryStep}
              title="IRC Reaction Path"
            />
            <div className="slider-row">
              <label>
                Point {activeTrajectoryStep + 1} / {res.ircPath.length} — E ={' '}
                {res.ircPath[activeTrajectoryStep]?.energyHartree.toFixed(8)} Eh
              </label>
              <input
                type="range"
                min={0}
                max={res.ircPath.length - 1}
                value={activeTrajectoryStep}
                onChange={(e) => onSelectTrajectoryStep(Number(e.target.value))}
              />
            </div>
          </div>
        )}

        {tab === 'orbitals' && res?.cubes && (
          <div className="stack-md">
            {res.orbitalEnergiesEv && res.orbitalEnergiesEv.length > 0 && (() => {
              const levels = res.orbitalEnergiesEv!;
              const homo = res.homoIndex ?? -1;
              // Show up to 16 frontier orbitals centred on HOMO/LUMO so levels stay clickable and legible
              const startIdx = Math.max(0, homo >= 0 ? homo - 7 : 0);
              const endIdx = Math.min(levels.length, startIdx + 16);
              const shown = levels.slice(startIdx, endIdx);
              const eVals = shown.map((l) => l.energyEv);
              const eMin = Math.min(...eVals) - 1.5;
              const eMax = Math.max(...eVals) + 1.5;
              const span = Math.max(1, eMax - eMin);
              const svgW = 340;
              const svgH = 190;
              const padT = 14;
              const padB = 14;
              const plotH = svgH - padT - padB;
              const yOf = (e: number) => padT + plotH - ((e - eMin) / span) * plotH;

              return (
                <div className="chart-box">
                  <div className="chart-title">Orbital Energy Levels (eV) — click a level to render</div>
                  <svg viewBox={`0 0 ${svgW} ${svgH}`} className="spectrum-svg">
                    <line x1={48} y1={padT} x2={48} y2={svgH - padB} stroke="var(--border)" />
                    <text x={44} y={padT + 6} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                      {eMax.toFixed(1)}
                    </text>
                    <text x={44} y={svgH - padB} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                      {eMin.toFixed(1)}
                    </text>
                    {shown.map((lvl) => {
                      const y = yOf(lvl.energyEv);
                      const isOcc = lvl.occupancy > 0;
                      const isHomo = lvl.index === homo;
                      const isLumo = lvl.index === homo + 1;
                      const matchingCube = res.cubes?.find((c) => c.orbitalIndex === lvl.index);
                      const isActive = matchingCube && matchingCube.filename === activeCubeFilename;
                      return (
                        <g
                          key={lvl.index}
                          style={{ cursor: matchingCube ? 'pointer' : 'default' }}
                          onClick={() => {
                            if (matchingCube) onLoadCube(matchingCube);
                          }}
                        >
                          <line
                            x1={76}
                            y1={y}
                            x2={200}
                            y2={y}
                            stroke={isActive ? '#eab308' : isOcc ? 'var(--accent)' : 'var(--muted)'}
                            strokeWidth={isActive ? 3.2 : isHomo || isLumo ? 2.4 : 1.6}
                            strokeDasharray={isOcc ? undefined : '4 3'}
                          />
                          {isOcc && (
                            <>
                              <circle cx={126} cy={y} r={3} fill={isActive ? '#eab308' : 'var(--accent)'} />
                              {lvl.occupancy >= 2 && (
                                <circle cx={146} cy={y} r={3} fill={isActive ? '#eab308' : 'var(--accent)'} />
                              )}
                            </>
                          )}
                          {(isHomo || isLumo || isActive) && (
                            <text
                              x={208}
                              y={y + 3}
                              fontSize={9}
                              fontWeight={isHomo || isLumo ? 600 : 400}
                              fill={isActive ? '#eab308' : 'var(--text)'}
                            >
                              {isHomo ? 'HOMO' : isLumo ? 'LUMO' : `MO ${lvl.index + 1}`} ({lvl.energyEv.toFixed(2)} eV)
                            </text>
                          )}
                          <title>{`MO ${lvl.index + 1}${isHomo ? ' (HOMO)' : isLumo ? ' (LUMO)' : ''}: ${lvl.energyEv.toFixed(3)} eV (occ: ${lvl.occupancy})`}</title>
                        </g>
                      );
                    })}
                  </svg>
                </div>
              );
            })()}
            <div className="slider-row">
              <label>Isosurface Contour: ±{cubeIsoValue.toFixed(3)}</label>
              <input
                type="range"
                min={0.005}
                max={0.12}
                step={0.005}
                value={cubeIsoValue}
                onChange={(e) => onChangeCubeIso(Number(e.target.value))}
              />
            </div>
            {hasEspPair && onLoadEspMapped && (
              <button
                className={`cube-btn ${espMappedActive ? 'active' : ''}`}
                disabled={loadingCube}
                onClick={onLoadEspMapped}
              >
                <span>ESP Mapped on Electron Density (Dt + ESP)</span>
                <span className="muted">{espMappedActive ? 'Shown' : 'Render'}</span>
              </button>
            )}
            <div className="cube-list">
              {res.cubes.map((c) => {
                const active = activeCubeFilename === c.filename && !espMappedActive;
                return (
                  <button
                    key={c.filename}
                    className={`cube-btn ${active ? 'active' : ''}`}
                    disabled={loadingCube}
                    onClick={() => onLoadCube(active ? null : c)}
                  >
                    <span>{c.label}</span>
                    <span className="muted">{active ? 'Shown' : 'Render'}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {tab === 'files' && (
          <div className="stack-md">
            <div>
              <div className="row-between mb-xs">
                <span className="section-label">Input</span>
                <button className="btn btn-ghost btn-xs" onClick={() => downloadText(job.inputText, `${job.id}.inp`)}>
                  Download Input
                </button>
              </div>
              <pre className="code-block small">{job.inputText}</pre>
            </div>

            {fileErr && <div className="error-banner">{fileErr}</div>}

            {job.files && job.files.length > 0 && (
              <div>
                <div className="section-label">Files</div>
                <div className="cube-list">
                  {job.files.map((fname) => (
                    <button key={fname} className="cube-btn" onClick={() => handleDownloadJobFile(fname)}>
                      <span className="mono">{fname}</span>
                      <span className="muted">Download</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <div className="row-between mb-xs">
                <span className="section-label">Notes</span>
                <button
                  className="btn btn-primary btn-xs"
                  onClick={async () => {
                    await onSaveNotes(job.id, notesDraft);
                    setNotesSaved(true);
                    setTimeout(() => setNotesSaved(false), 1500);
                  }}
                >
                  {notesSaved ? 'Saved' : 'Save Notes'}
                </button>
              </div>
              <textarea
                rows={4}
                value={notesDraft}
                onChange={(e) => setNotesDraft(e.target.value)}
                placeholder="Notes"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const JobResultsPanel = React.memo(JobResultsPanelImpl);
