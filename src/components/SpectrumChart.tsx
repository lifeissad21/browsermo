import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CalculationTask,
  ExcitedState,
  NmrShielding,
  NormalMode,
  ParsedResults,
  TrajectoryFrame,
} from '../../shared/types';
import { suggestFrequencyScaleFactor, tmsReference } from '../chemistry/freqScaling';
import {
  broadenSpectrum,
  downloadBlob,
  exportSvgElement,
  niceTicks,
  nmToEv,
  toCsv,
  toTransmittance,
} from '../chemistry/spectra';

const HARTREE_TO_KCAL = 627.509474;

interface IrSpectrumProps {
  modes: NormalMode[];
  activeModeIndex: number | null;
  onSelectMode: (mode: NormalMode) => void;
  scaleFactor?: number;
  onChangeScaleFactor?: (val: number) => void;
  methodBasis?: { method?: string; basis?: string };
  imaginaryCount?: number;
  task?: CalculationTask;
}

export const IrSpectrumChart: React.FC<IrSpectrumProps> = ({
  modes,
  activeModeIndex,
  onSelectMode,
  scaleFactor: controlledScale,
  onChangeScaleFactor,
  methodBasis,
  imaginaryCount,
  task,
}) => {
  const [fwhm, setFwhm] = useState(20);
  const [localScale, setLocalScale] = useState(1.0);
  const [transmittance, setTransmittance] = useState(true);
  const [spectrumKind, setSpectrumKind] = useState<'ir' | 'raman' | 'vcd'>('ir');
  const svgRef = useRef<SVGSVGElement | null>(null);

  const hasRaman = useMemo(() => modes.some((m) => m.ramanActivity !== undefined), [modes]);
  const hasVcd = useMemo(() => modes.some((m) => m.vcdRotationalStrength !== undefined), [modes]);

  useEffect(() => {
    if (spectrumKind === 'raman' && !hasRaman) setSpectrumKind('ir');
    if (spectrumKind === 'vcd' && !hasVcd) setSpectrumKind('ir');
  }, [spectrumKind, hasRaman, hasVcd]);

  const scaleFactor = controlledScale ?? localScale;
  const setScale = (v: number) => {
    const clamped = Number.isFinite(v) && v > 0 ? Math.min(2, Math.max(0.5, v)) : 1.0;
    if (onChangeScaleFactor) onChangeScaleFactor(clamped);
    else setLocalScale(clamped);
  };

  const suggested = useMemo(
    () => suggestFrequencyScaleFactor(methodBasis?.method, methodBasis?.basis),
    [methodBasis?.method, methodBasis?.basis],
  );

  const imagCount = useMemo(
    () => imaginaryCount ?? modes.filter((m) => m.frequencyCm1 < 0).length,
    [imaginaryCount, modes],
  );

  const realModes = useMemo(
    () =>
      modes
        .filter((m) => m.frequencyCm1 > 50)
        .map((m) => ({ mode: m, scaledFreq: m.frequencyCm1 * scaleFactor })),
    [modes, scaleFactor],
  );

  const width = 540;
  const height = 180;
  const padL = 40;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const useTransmittance = spectrumKind === 'ir' && transmittance;

  const { pathD, curveX, curveY, maxPeak, minX, maxX } = useMemo(() => {
    const minFreq = 0;
    const maxFreq = Math.max(4000, ...realModes.map((m) => Math.ceil((m.scaledFreq + 300) / 500) * 500));
    const lines = realModes.map((m) => ({
      x: m.scaledFreq,
      intensity:
        spectrumKind === 'raman'
          ? m.mode.ramanActivity ?? 0
          : spectrumKind === 'vcd'
            ? m.mode.vcdRotationalStrength ?? 0
            : m.mode.irIntensity ?? 20,
    }));
    const { x, y } = broadenSpectrum(lines, minFreq, maxFreq, fwhm, 600, 'lorentzian');
    let maxAbs = 0;
    for (const v of y) {
      const av = Math.abs(v);
      if (av > maxAbs) maxAbs = av;
    }
    const safeMax = maxAbs > 0 ? maxAbs : 1;
    const plotted = useTransmittance ? toTransmittance(y, safeMax) : y;

    const midY = padT + plotH / 2;
    const pts = x.map((freq, idx) => {
      const px = padL + ((maxFreq - freq) / (maxFreq - minFreq)) * plotW;
      let py: number;
      if (spectrumKind === 'vcd') {
        py = midY - (plotted[idx] / safeMax) * (plotH / 2 - 4);
      } else if (useTransmittance) {
        py = padT + ((100 - plotted[idx]) / 100) * plotH;
      } else {
        py = padT + (1 - plotted[idx] / safeMax) * plotH;
      }
      return `${idx === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`;
    });

    return { pathD: pts.join(' '), curveX: x, curveY: plotted, maxPeak: safeMax, minX: minFreq, maxX: maxFreq };
  }, [realModes, fwhm, spectrumKind, useTransmittance, plotW, plotH]);

  const freqToX = (f: number) => padL + ((maxX - f) / (maxX - minX)) * plotW;

  const handleExportCsv = () => {
    const header = [
      'kind',
      'mode_index',
      'scaled_freq_cm-1',
      'unscaled_freq_cm-1',
      'ir_intensity_km_mol',
      ...(hasRaman ? ['raman_activity_A4_amu'] : []),
      ...(hasVcd ? ['vcd_rot_strength'] : []),
      'plotted_curve',
    ];
    const modeRows = realModes.map(({ mode, scaledFreq }) => [
      'mode',
      mode.index,
      Number(scaledFreq.toFixed(2)),
      Number(mode.frequencyCm1.toFixed(2)),
      Number((mode.irIntensity ?? 0).toFixed(4)),
      ...(hasRaman ? [Number((mode.ramanActivity ?? 0).toFixed(4))] : []),
      ...(hasVcd ? [Number((mode.vcdRotationalStrength ?? 0).toFixed(4))] : []),
      '',
    ]);
    const curveKind =
      spectrumKind === 'raman'
        ? 'curve_raman'
        : spectrumKind === 'vcd'
          ? 'curve_vcd'
          : useTransmittance
            ? 'curve_transmittance_%'
            : 'curve_absorbance';
    const curveRows = curveX.map((x, idx) => [
      curveKind,
      '',
      Number(x.toFixed(2)),
      '',
      '',
      ...(hasRaman ? [''] : []),
      ...(hasVcd ? [''] : []),
      Number(curveY[idx].toFixed(4)),
    ]);
    const csv = toCsv(header, [...modeRows, ...curveRows]);
    downloadBlob(csv, `${spectrumKind}-spectrum.csv`, 'text/csv;charset=utf-8');
  };

  if (realModes.length === 0 && imagCount === 0) {
    return <div className="muted-note">No real frequencies.</div>;
  }

  const zeroY = padT + plotH / 2;

  return (
    <div className="chart-box">
      {imagCount > 0 && (
        <div className="warning-banner warning-danger mb-xs">
          {imagCount === 1 && task === 'ts'
            ? '1 imaginary frequency (transition state).'
            : `${imagCount} imaginary ${imagCount === 1 ? 'frequency' : 'frequencies'}. Not a minimum.`}
        </div>
      )}

      <div className="chart-controls">
        {(hasRaman || hasVcd) && (
          <div className="row-gap" style={{ gap: 2 }}>
            <button
              className={`btn btn-xs ${spectrumKind === 'ir' ? 'btn-primary' : 'btn-ghost'}`}
              onClick={() => setSpectrumKind('ir')}
            >
              IR
            </button>
            {hasRaman && (
              <button
                className={`btn btn-xs ${spectrumKind === 'raman' ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setSpectrumKind('raman')}
              >
                Raman
              </button>
            )}
            {hasVcd && (
              <button
                className={`btn btn-xs ${spectrumKind === 'vcd' ? 'btn-primary' : 'btn-ghost'}`}
                onClick={() => setSpectrumKind('vcd')}
              >
                VCD
              </button>
            )}
          </div>
        )}
        <label className="chart-ctrl" title="Lorentzian full width at half maximum">
          <span>FWHM {fwhm}</span>
          <input
            type="range"
            min={4}
            max={100}
            step={2}
            value={fwhm}
            onChange={(e) => setFwhm(Number(e.target.value))}
          />
        </label>
        <label className="chart-ctrl" title="Harmonic frequency scale factor">
          <span>Scale</span>
          <input
            type="number"
            className="input-num-xs"
            step={0.005}
            min={0.5}
            max={1.5}
            value={scaleFactor}
            onChange={(e) => setScale(Number(e.target.value))}
          />
        </label>
        <button
          className="btn btn-ghost btn-xs"
          title={`Apply NIST CCCBDB factor ${suggested.factor} (${suggested.source})`}
          onClick={() => setScale(suggested.factor)}
        >
          Auto
        </button>
        {spectrumKind === 'ir' && (
          <button
            className="btn btn-ghost btn-xs"
            onClick={() => setTransmittance((v) => !v)}
            title="Toggle between % Transmittance (peaks down) and Absorbance (peaks up)"
          >
            {transmittance ? '%T' : 'Abs'}
          </button>
        )}
        <button
          className="btn btn-ghost btn-xs"
          onClick={() => svgRef.current && exportSvgElement(svgRef.current, `${spectrumKind}-spectrum.svg`)}
        >
          SVG
        </button>
        <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
          CSV
        </button>
      </div>

      {realModes.length > 0 && (
        <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
          <line x1={padL} y1={padT} x2={width - padR} y2={padT} stroke="var(--border)" strokeWidth={1} />
          <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" strokeWidth={1} />
          {spectrumKind === 'vcd' && (
            <line
              x1={padL}
              y1={zeroY}
              x2={width - padR}
              y2={zeroY}
              stroke="var(--muted)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          )}
          <path d={pathD} fill="none" stroke="var(--accent)" strokeWidth={1.6} />

          {realModes.map(({ mode: m, scaledFreq }) => {
            const x = freqToX(scaledFreq);
            const rawVal =
              spectrumKind === 'raman'
                ? m.ramanActivity ?? 0
                : spectrumKind === 'vcd'
                  ? m.vcdRotationalStrength ?? 0
                  : m.irIntensity ?? 20;
            let yBase: number;
            let yEnd: number;
            if (spectrumKind === 'vcd') {
              const frac = Math.max(-1, Math.min(1, rawVal / maxPeak));
              yBase = zeroY;
              yEnd = zeroY - frac * (plotH / 2 - 4);
            } else {
              const frac = Math.min(1, Math.max(0, rawVal / maxPeak));
              yBase = useTransmittance ? padT : padT + plotH;
              yEnd = useTransmittance ? padT + frac * (plotH - 6) : padT + plotH - frac * (plotH - 6);
            }
            const isSelected = m.index === activeModeIndex;
            const unitLabel =
              spectrumKind === 'raman'
                ? `Raman: ${rawVal.toFixed(1)} Å⁴/amu`
                : spectrumKind === 'vcd'
                  ? `VCD R: ${rawVal.toFixed(2)}`
                  : `IR: ${rawVal.toFixed(1)} km/mol`;
            return (
              <g key={m.index} style={{ cursor: 'pointer' }} onClick={() => onSelectMode(m)}>
                <line
                  x1={x}
                  y1={yBase}
                  x2={x}
                  y2={yEnd}
                  stroke={isSelected ? '#eab308' : 'var(--accent)'}
                  strokeOpacity={isSelected ? 1 : 0.45}
                  strokeWidth={isSelected ? 2.4 : 1.2}
                />
                <circle cx={x} cy={yEnd} r={isSelected ? 4 : 2.5} fill={isSelected ? '#eab308' : 'var(--accent)'}>
                  <title>{`Mode ${m.index}: ${scaledFreq.toFixed(1)} cm⁻¹ (unscaled ${m.frequencyCm1.toFixed(1)} cm⁻¹, ${unitLabel})`}</title>
                </circle>
              </g>
            );
          })}

          {spectrumKind === 'vcd' ? (
            <>
              <text x={padL - 5} y={padT + 8} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                +{maxPeak.toFixed(1)}
              </text>
              <text x={padL - 5} y={zeroY + 3} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                0
              </text>
              <text x={padL - 5} y={padT + plotH} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                -{maxPeak.toFixed(1)}
              </text>
            </>
          ) : (
            <>
              <text x={padL - 5} y={padT + 8} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                {useTransmittance ? '100%' : '1.0'}
              </text>
              <text x={padL - 5} y={padT + plotH} fontSize={8.5} fill="var(--muted)" textAnchor="end">
                {useTransmittance ? '0%' : '0.0'}
              </text>
            </>
          )}

          {niceTicks(minX, maxX, 8).map((tick) => {
            if (tick < minX || tick > maxX) return null;
            const x = freqToX(tick);
            return (
              <g key={tick}>
                <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 5} stroke="var(--muted)" />
                <text x={x} y={height - 11} fontSize={9.5} fill="var(--muted)" textAnchor="middle">
                  {tick}
                </text>
              </g>
            );
          })}
          <text x={padL + plotW / 2} y={height - 1} fontSize={9} fill="var(--muted)" textAnchor="middle">
            Wavenumber (cm⁻¹){scaleFactor !== 1 ? ` · ×${scaleFactor.toFixed(3)}` : ''}
          </text>
        </svg>
      )}
    </div>
  );
};

interface TrajectoryChartProps {
  frames: TrajectoryFrame[];
  activeStep: number;
  onSelectStep: (idx: number) => void;
  title?: string;
  timeFs?: number[];
  temperatureK?: number[];
}

export const TrajectoryChart: React.FC<TrajectoryChartProps> = ({
  frames,
  activeStep,
  onSelectStep,
  title = 'Optimization Convergence',
  timeFs,
  temperatureK,
}) => {
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [relativeKcal, setRelativeKcal] = useState(false);
  const stepRef = useRef(activeStep);
  stepRef.current = activeStep;

  useEffect(() => {
    setPlaying(false);
  }, [frames]);

  useEffect(() => {
    if (!playing || frames.length < 2) return;
    const ms = Math.max(40, Math.round(300 / speed));
    const timer = window.setInterval(() => {
      const next = (stepRef.current + 1) % frames.length;
      onSelectStep(next);
    }, ms);
    return () => window.clearInterval(timer);
  }, [playing, speed, frames.length, onSelectStep]);

  const hasTemp = Boolean(temperatureK && temperatureK.length === frames.length);
  const hasTime = Boolean(timeFs && timeFs.length === frames.length);
  const width = 540;
  const height = 152;
  const padL = 56;
  const padR = hasTemp ? 44 : 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (frames.length < 2) return null;

  const rawEnergies = frames.map((f) => f.energyHartree);
  const minRaw = Math.min(...rawEnergies);
  const maxRaw = Math.max(...rawEnergies);
  const displayValues = relativeKcal ? rawEnergies.map((e) => (e - minRaw) * HARTREE_TO_KCAL) : rawEnergies;
  const minY = Math.min(...displayValues);
  const maxY = Math.max(...displayValues);
  const span = Math.max(1e-7, maxY - minY);

  const pts = frames.map((f, idx) => {
    const x = padL + (idx / (frames.length - 1)) * plotW;
    const y = padT + plotH - ((displayValues[idx] - minY) / span) * plotH;
    return { x, y, idx, frame: f, val: displayValues[idx] };
  });

  const pathD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  let tempPathD = '';
  let minT = 0;
  let maxT = 0;
  if (hasTemp && temperatureK) {
    minT = Math.min(...temperatureK);
    maxT = Math.max(...temperatureK);
    const tSpan = Math.max(1e-3, maxT - minT);
    tempPathD = temperatureK
      .map((t, idx) => {
        const x = padL + (idx / (frames.length - 1)) * plotW;
        const y = padT + plotH - ((t - minT) / tSpan) * plotH;
        return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }

  const maxTimePs = hasTime && timeFs ? timeFs[timeFs.length - 1] / 1000 : 0;

  const handleExportCsv = () => {
    const header = [
      'step',
      ...(hasTime ? ['time_ps'] : []),
      'energy_hartree',
      'relative_kcal_mol',
      ...(hasTemp ? ['temperature_K'] : []),
    ];
    const csv = toCsv(
      header,
      frames.map((f, idx) => [
        f.step,
        ...(hasTime && timeFs ? [Number((timeFs[idx] / 1000).toFixed(5))] : []),
        f.energyHartree,
        Number(((f.energyHartree - minRaw) * HARTREE_TO_KCAL).toFixed(4)),
        ...(hasTemp && temperatureK ? [Number(temperatureK[idx].toFixed(2))] : []),
      ]),
    );
    downloadBlob(csv, hasTime ? 'md-trajectory.csv' : 'trajectory.csv', 'text/csv;charset=utf-8');
  };

  return (
    <div className="chart-box">
      <div className="row-between mb-xs">
        <div className="chart-title" style={{ marginBottom: 0 }}>
          {title} (ΔE = {((maxRaw - minRaw) * HARTREE_TO_KCAL).toFixed(3)} kcal/mol)
        </div>
      </div>

      <div className="chart-controls">
        <button className={`btn btn-xs ${playing ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setPlaying((p) => !p)}>
          {playing ? 'Pause' : 'Play'}
        </button>
        <select
          className="input-num-xs"
          aria-label="Playback speed"
          value={speed}
          onChange={(e) => setSpeed(Number(e.target.value))}
        >
          <option value={0.5}>0.5×</option>
          <option value={1}>1×</option>
          <option value={2}>2×</option>
          <option value={4}>4×</option>
        </select>
        <label className="chart-ctrl">
          <input
            type="checkbox"
            checked={relativeKcal}
            onChange={(e) => setRelativeKcal(e.target.checked)}
          />
          <span>Rel. kcal/mol</span>
        </label>
        <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
          CSV
        </button>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" />
        {hasTemp && tempPathD && (
          <path d={tempPathD} fill="none" stroke="var(--accent)" strokeWidth={1.3} strokeDasharray="3 2" opacity={0.85} />
        )}
        <path d={pathD} fill="none" stroke="var(--ok)" strokeWidth={1.8} />
        {pts.length <= 200 &&
          pts.map((p) => (
            <circle
              key={p.idx}
              cx={p.x}
              cy={p.y}
              r={p.idx === activeStep ? 4.5 : 3}
              fill={p.idx === activeStep ? '#eab308' : 'var(--ok)'}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelectStep(p.idx)}
            >
              <title>
                {hasTime && timeFs ? `t = ${(timeFs[p.idx] / 1000).toFixed(3)} ps · ` : `Step ${p.frame.step}: `}
                {relativeKcal
                  ? `+${p.val.toFixed(3)} kcal/mol (${p.frame.energyHartree.toFixed(8)} Eh)`
                  : `${p.frame.energyHartree.toFixed(8)} Eh`}
                {hasTemp && temperatureK ? ` · T = ${temperatureK[p.idx].toFixed(1)} K` : ''}
              </title>
            </circle>
          ))}
        {pts.length > 200 && pts[activeStep] && (
          <circle cx={pts[activeStep].x} cy={pts[activeStep].y} r={4.5} fill="#eab308" />
        )}
        <text x={padL - 4} y={padT + 7} fontSize={9} fill="var(--muted)" textAnchor="end">
          {relativeKcal ? `${maxY.toFixed(2)}` : maxY.toFixed(4)}
        </text>
        <text x={padL - 4} y={padT + plotH} fontSize={9} fill="var(--muted)" textAnchor="end">
          {relativeKcal ? '0.00' : minY.toFixed(4)}
        </text>
        {hasTemp && (
          <>
            <text x={width - padR + 4} y={padT + 7} fontSize={8.5} fill="var(--accent)" textAnchor="start">
              {maxT.toFixed(0)} K
            </text>
            <text x={width - padR + 4} y={padT + plotH} fontSize={8.5} fill="var(--accent)" textAnchor="start">
              {minT.toFixed(0)} K
            </text>
          </>
        )}
        <text x={padL + plotW / 2} y={height - 6} fontSize={9} fill="var(--muted)" textAnchor="middle">
          {hasTime
            ? `Time (0 – ${maxTimePs.toFixed(2)} ps)`
            : `Step (1 – ${frames.length})`}{' '}
          {relativeKcal ? '· ΔE (kcal/mol)' : '· Energy (Eh)'}
          {hasTemp ? ' · Dashed: T (K)' : ''}
        </text>
      </svg>
    </div>
  );
};

interface UvVisChartProps {
  states: ExcitedState[];
}

export const UvVisChart: React.FC<UvVisChartProps> = ({ states }) => {
  const [fwhmEv, setFwhmEv] = useState(0.33);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const width = 540;
  const height = 180;
  const padL = 42;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const { minNm, maxNm, pathD, curveNm, curveY, maxY, maxF } = useMemo(() => {
    const valid = states.filter((s) => s.wavelengthNm > 0 && s.energyEv > 0);
    const lo = 150;
    const hi = Math.max(450, Math.ceil((Math.max(250, ...valid.map((s) => s.wavelengthNm)) + 100) / 50) * 50);
    const samples = 500;
    const gaussK = (4 * Math.LN2) / (fwhmEv * fwhmEv);
    const xs: number[] = [];
    const ys: number[] = [];
    let peakY = 0;
    for (let s = 0; s <= samples; s++) {
      const nm = lo + ((hi - lo) * s) / samples;
      const ev = nmToEv(nm);
      let y = 0;
      for (const st of valid) {
        const d = ev - st.energyEv;
        y += st.oscillatorStrength * Math.exp(-gaussK * d * d);
      }
      xs.push(nm);
      ys.push(y);
      if (y > peakY) peakY = y;
    }
    const safeMaxY = peakY > 0 ? peakY : 1;
    const safeMaxF = Math.max(0.01, ...valid.map((s) => s.oscillatorStrength));
    const pts = xs.map((nm, i) => {
      const px = padL + ((nm - lo) / (hi - lo)) * plotW;
      const py = padT + (1 - ys[i] / safeMaxY) * plotH;
      return `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`;
    });
    return {
      minNm: lo,
      maxNm: hi,
      pathD: pts.join(' '),
      curveNm: xs,
      curveY: ys,
      maxY: safeMaxY,
      maxF: safeMaxF,
    };
  }, [states, fwhmEv, plotW, plotH]);

  if (states.length === 0) return <div className="muted-note">No excited states parsed.</div>;

  const nmToX = (nm: number) => padL + ((nm - minNm) / (maxNm - minNm)) * plotW;

  const handleExportCsv = () => {
    const stateRows = states.map((s) => [
      'state',
      s.state,
      Number(s.energyEv.toFixed(4)),
      Number(s.wavelengthNm.toFixed(2)),
      Number(s.oscillatorStrength.toFixed(5)),
      s.symmetry ?? '',
      s.transitions ?? '',
    ]);
    const curveRows = curveNm.map((nm, i) => [
      'curve',
      '',
      Number(nmToEv(nm).toFixed(4)),
      Number(nm.toFixed(2)),
      Number(curveY[i].toFixed(5)),
      '',
      '',
    ]);
    downloadBlob(
      toCsv(['kind', 'state', 'energy_eV', 'wavelength_nm', 'oscillator_strength', 'symmetry', 'transitions'], [
        ...stateRows,
        ...curveRows,
      ]),
      'uv-vis-spectrum.csv',
      'text/csv;charset=utf-8',
    );
  };

  return (
    <div className="stack-md">
      <div className="chart-box">
        <div className="chart-controls">
          <label className="chart-ctrl" title="Gaussian broadening FWHM in eV">
            <span>FWHM {fwhmEv.toFixed(2)} eV</span>
            <input
              type="range"
              min={0.1}
              max={1.0}
              step={0.05}
              value={fwhmEv}
              onChange={(e) => setFwhmEv(Number(e.target.value))}
            />
          </label>
          <button
            className="btn btn-ghost btn-xs"
            onClick={() => svgRef.current && exportSvgElement(svgRef.current, 'uv-vis-spectrum.svg')}
          >
            SVG
          </button>
          <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
            CSV
          </button>
        </div>

        <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
          <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" />
          <path d={pathD} fill="none" stroke="var(--accent)" strokeWidth={1.7} />

          {states.map((s) => {
            if (s.wavelengthNm < minNm || s.wavelengthNm > maxNm) return null;
            const x = nmToX(s.wavelengthNm);
            const h = (s.oscillatorStrength / Math.max(maxY, maxF)) * (plotH - 6);
            const yTop = padT + plotH - h;
            return (
              <g key={s.state}>
                <line x1={x} y1={padT + plotH} x2={x} y2={yTop} stroke="var(--ok)" strokeOpacity={0.75} strokeWidth={1.5} />
                <circle cx={x} cy={yTop} r={2.5} fill="var(--ok)">
                  <title>{`S${s.state}: ${s.energyEv.toFixed(3)} eV (${s.wavelengthNm.toFixed(1)} nm), f = ${s.oscillatorStrength.toFixed(4)}`}</title>
                </circle>
              </g>
            );
          })}

          {niceTicks(minNm, maxNm, 7).map((tick) => {
            if (tick < minNm || tick > maxNm) return null;
            const x = nmToX(tick);
            return (
              <g key={tick}>
                <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 5} stroke="var(--muted)" />
                <text x={x} y={height - 11} fontSize={9.5} fill="var(--muted)" textAnchor="middle">
                  {tick}
                </text>
              </g>
            );
          })}
          <text x={padL + plotW / 2} y={height - 1} fontSize={9} fill="var(--muted)" textAnchor="middle">
            Wavelength (nm)
          </text>
        </svg>
      </div>

      <table className="data-table">
        <thead>
          <tr>
            <th>State</th>
            <th>Sym</th>
            <th className="num">E (eV)</th>
            <th className="num">λ (nm)</th>
            <th className="num">f</th>
            <th>Transitions</th>
          </tr>
        </thead>
        <tbody>
          {states.map((s) => (
            <tr key={s.state}>
              <td>{s.state}</td>
              <td>{s.symmetry ?? '—'}</td>
              <td className="num">{s.energyEv.toFixed(3)}</td>
              <td className="num">{s.wavelengthNm.toFixed(1)}</td>
              <td className="num">{s.oscillatorStrength.toFixed(4)}</td>
              <td className="muted">{s.transitions ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

interface NmrChartProps {
  shieldings: NmrShielding[];
  method?: string;
  basis?: string;
  onSelectAtom?: (atomIndex: number) => void;
}

export const NmrChart: React.FC<NmrChartProps> = ({ shieldings, method, basis, onSelectAtom }) => {
  const hasH = shieldings.some((s) => s.element.toUpperCase() === 'H');
  const hasC = shieldings.some((s) => s.element.toUpperCase() === 'C');
  const [nucleus, setNucleus] = useState<'H' | 'C'>(hasH ? 'H' : 'C');
  const [mergeEquiv, setMergeEquiv] = useState(true);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    if (nucleus === 'H' && !hasH && hasC) setNucleus('C');
    else if (nucleus === 'C' && !hasC && hasH) setNucleus('H');
  }, [hasH, hasC, nucleus]);

  const ref = useMemo(() => tmsReference(method, basis), [method, basis]);
  const tmsShift = nucleus === 'H' ? (ref.H ?? 31.88) : (ref.C ?? 182.47);

  const rows = useMemo(
    () =>
      shieldings
        .filter((s) => s.element.toUpperCase() === nucleus)
        .map((s) => ({ ...s, deltaPpm: tmsShift - s.isotropicPpm }))
        .sort((a, b) => b.deltaPpm - a.deltaPpm),
    [shieldings, nucleus, tmsShift],
  );

  const peaks = useMemo(() => {
    if (!mergeEquiv) return rows.map((r) => ({ delta: r.deltaPpm, intensity: 1, atoms: [r.atomIndex] }));
    const groups: { delta: number; sumDelta: number; intensity: number; atoms: number[] }[] = [];
    for (const r of rows) {
      const hit = groups.find((g) => Math.abs(g.delta - r.deltaPpm) <= 0.05);
      if (hit) {
        hit.sumDelta += r.deltaPpm;
        hit.intensity += 1;
        hit.delta = hit.sumDelta / hit.intensity;
        hit.atoms.push(r.atomIndex);
      } else {
        groups.push({ delta: r.deltaPpm, sumDelta: r.deltaPpm, intensity: 1, atoms: [r.atomIndex] });
      }
    }
    return groups;
  }, [rows, mergeEquiv]);

  const width = 540;
  const height = 175;
  const padL = 36;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const { minPpm, maxPpm, pathD, maxPeak } = useMemo(() => {
    const defMax = nucleus === 'H' ? 12 : 220;
    const minVal = Math.min(0, ...peaks.map((p) => Math.floor(p.delta - 1)));
    const maxVal = Math.max(defMax, ...peaks.map((p) => Math.ceil(p.delta + (nucleus === 'H' ? 1 : 10))));
    const fwhm = nucleus === 'H' ? 0.08 : 1.0;
    const { x, y } = broadenSpectrum(
      peaks.map((p) => ({ x: p.delta, intensity: p.intensity })),
      minVal,
      maxVal,
      fwhm,
      600,
      'lorentzian',
    );
    const peakMax = Math.max(1, ...y);
    const pts = x.map((ppm, idx) => {
      // Reversed axis: maxPpm on the left, minPpm on the right
      const px = padL + ((maxVal - ppm) / (maxVal - minVal)) * plotW;
      const py = padT + (1 - y[idx] / peakMax) * plotH;
      return `${idx === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)}`;
    });
    return { minPpm: minVal, maxPpm: maxVal, pathD: pts.join(' '), maxPeak: peakMax };
  }, [peaks, nucleus, plotW, plotH]);

  const ppmToX = (ppm: number) => padL + ((maxPpm - ppm) / (maxPpm - minPpm)) * plotW;

  const handleExportCsv = () => {
    downloadBlob(
      toCsv(
        ['atom_index', 'element', 'isotropic_sigma_ppm', 'chemical_shift_delta_ppm', 'tms_reference'],
        rows.map((r) => [r.atomIndex + 1, r.element, Number(r.isotropicPpm.toFixed(3)), Number(r.deltaPpm.toFixed(3)), ref.source]),
      ),
      `nmr-${nucleus}.csv`,
      'text/csv;charset=utf-8',
    );
  };

  return (
    <div className="stack-md">
      <div className="chart-box">
        <div className="chart-controls">
          <div className="row-gap">
            <button
              className={`btn btn-xs ${nucleus === 'H' ? 'btn-primary' : 'btn-ghost'}`}
              disabled={!hasH}
              onClick={() => setNucleus('H')}
            >
              ¹H
            </button>
            <button
              className={`btn btn-xs ${nucleus === 'C' ? 'btn-primary' : 'btn-ghost'}`}
              disabled={!hasC}
              onClick={() => setNucleus('C')}
            >
              ¹³C
            </button>
          </div>
          <label className="chart-ctrl">
            <input type="checkbox" checked={mergeEquiv} onChange={(e) => setMergeEquiv(e.target.checked)} />
            <span>Merge ≤0.05 ppm</span>
          </label>
          <button
            className="btn btn-ghost btn-xs"
            onClick={() => svgRef.current && exportSvgElement(svgRef.current, `nmr-${nucleus}.svg`)}
          >
            SVG
          </button>
          <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
            CSV
          </button>
        </div>

        <div className="muted-note mb-xs">
          TMS ref ({ref.source}): σ<sub>TMS</sub>({nucleus === 'H' ? '¹H' : '¹³C'}) = {tmsShift.toFixed(2)} ppm
        </div>

        {rows.length === 0 ? (
          <div className="muted-note">No {nucleus} atoms in shielding table.</div>
        ) : (
          <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
            <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" />
            <path d={pathD} fill="none" stroke="var(--accent)" strokeWidth={1.5} />

            {peaks.map((p, idx) => {
              const x = ppmToX(p.delta);
              const yTop = padT + (1 - p.intensity / maxPeak) * (plotH - 6);
              return (
                <g
                  key={idx}
                  style={{ cursor: onSelectAtom ? 'pointer' : 'default' }}
                  onClick={() => onSelectAtom?.(p.atoms[0])}
                >
                  <line x1={x} y1={padT + plotH} x2={x} y2={yTop} stroke="var(--accent)" strokeOpacity={0.65} strokeWidth={1.4} />
                  <circle cx={x} cy={yTop} r={2.5} fill="var(--accent)">
                    <title>{`δ = ${p.delta.toFixed(2)} ppm (rel. area ${p.intensity}, atoms ${p.atoms.map((a) => `#${a + 1}`).join(', ')})`}</title>
                  </circle>
                </g>
              );
            })}

            {niceTicks(minPpm, maxPpm, 7).map((tick) => {
              if (tick < minPpm || tick > maxPpm) return null;
              const x = ppmToX(tick);
              return (
                <g key={tick}>
                  <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 5} stroke="var(--muted)" />
                  <text x={x} y={height - 11} fontSize={9.5} fill="var(--muted)" textAnchor="middle">
                    {tick}
                  </text>
                </g>
              );
            })}
            <text x={padL + plotW / 2} y={height - 1} fontSize={9} fill="var(--muted)" textAnchor="middle">
              Chemical Shift δ (ppm)
            </text>
          </svg>
        )}
      </div>

      {rows.length > 0 && (
        <table className="data-table clickable">
          <thead>
            <tr>
              <th>Atom</th>
              <th>El</th>
              <th className="num">σ (ppm)</th>
              <th className="num">δ (ppm)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.atomIndex} onClick={() => onSelectAtom?.(r.atomIndex)}>
                <td>#{r.atomIndex + 1}</td>
                <td>{r.element}</td>
                <td className="num">{r.isotropicPpm.toFixed(2)}</td>
                <td className="num">
                  <strong>{r.deltaPpm.toFixed(2)}</strong>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};

interface ScanChartProps {
  scan: NonNullable<ParsedResults['scan']>;
  activeIndex: number | null;
  onSelect: (idx: number) => void;
}

export const ScanChart: React.FC<ScanChartProps> = ({ scan, activeIndex, onSelect }) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const points = scan.points;
  if (points.length === 0) return <div className="muted-note">No scan points.</div>;

  const width = 540;
  const height = 175;
  const padL = 52;
  const padR = 14;
  const padT = 14;
  const padB = 28;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const minE = Math.min(...points.map((p) => p.energyHartree));
  const relVals = points.map((p) => (p.energyHartree - minE) * HARTREE_TO_KCAL);
  const maxRel = Math.max(1e-4, ...relVals);
  const coords = points.map((p) => p.coordinate);
  const minX = Math.min(...coords);
  const maxX = Math.max(...coords);
  const spanX = Math.max(1e-6, maxX - minX);

  const pts = points.map((p, idx) => {
    const x = padL + ((p.coordinate - minX) / spanX) * plotW;
    const y = padT + plotH - (relVals[idx] / maxRel) * plotH;
    return { x, y, idx, point: p, rel: relVals[idx] };
  });

  const pathD = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');

  const handleExportCsv = () => {
    downloadBlob(
      toCsv(
        [`coordinate_${scan.unit}`, 'energy_hartree', 'relative_kcal_mol'],
        points.map((p, i) => [p.coordinate, p.energyHartree, Number(relVals[i].toFixed(4))]),
      ),
      'coordinate-scan.csv',
      'text/csv;charset=utf-8',
    );
  };

  return (
    <div className="stack-md">
      <div className="chart-box">
        <div className="chart-controls">
          <span className="chart-title" style={{ marginBottom: 0 }}>
            {scan.label} ({scan.unit}) · Barrier {maxRel.toFixed(2)} kcal/mol
          </span>
          <div className="row-gap">
            <button
              className="btn btn-ghost btn-xs"
              onClick={() => svgRef.current && exportSvgElement(svgRef.current, 'scan.svg')}
            >
              SVG
            </button>
            <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
              CSV
            </button>
          </div>
        </div>

        <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
          <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" />
          <path d={pathD} fill="none" stroke="var(--accent)" strokeWidth={1.8} />
          {pts.map((p) => (
            <circle
              key={p.idx}
              cx={p.x}
              cy={p.y}
              r={p.idx === activeIndex ? 4.8 : 3.2}
              fill={p.idx === activeIndex ? '#eab308' : 'var(--accent)'}
              style={{ cursor: 'pointer' }}
              onClick={() => onSelect(p.idx)}
            >
              <title>{`${p.point.coordinate.toFixed(3)} ${scan.unit}: +${p.rel.toFixed(3)} kcal/mol (${p.point.energyHartree.toFixed(8)} Eh)`}</title>
            </circle>
          ))}
          <text x={padL - 4} y={padT + 8} fontSize={9} fill="var(--muted)" textAnchor="end">
            {maxRel.toFixed(1)}
          </text>
          <text x={padL - 4} y={padT + plotH} fontSize={9} fill="var(--muted)" textAnchor="end">
            0.0
          </text>
          {niceTicks(minX, maxX, 6).map((tick) => {
            if (tick < minX - 1e-6 || tick > maxX + 1e-6) return null;
            const x = padL + ((tick - minX) / spanX) * plotW;
            return (
              <g key={tick}>
                <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 5} stroke="var(--muted)" />
                <text x={x} y={height - 11} fontSize={9.5} fill="var(--muted)" textAnchor="middle">
                  {tick}
                </text>
              </g>
            );
          })}
          <text x={padL + plotW / 2} y={height - 1} fontSize={9} fill="var(--muted)" textAnchor="middle">
            {scan.label} ({scan.unit}) · ΔE (kcal/mol)
          </text>
        </svg>
      </div>

      <table className="data-table clickable">
        <thead>
          <tr>
            <th>#</th>
            <th className="num">{scan.label} ({scan.unit})</th>
            <th className="num">Energy (Eh)</th>
            <th className="num">ΔE (kcal/mol)</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p, idx) => (
            <tr
              key={idx}
              className={idx === activeIndex ? 'selected-row' : ''}
              onClick={() => onSelect(idx)}
            >
              <td>{idx + 1}</td>
              <td className="num">{p.coordinate.toFixed(3)}</td>
              <td className="num">{p.energyHartree.toFixed(8)}</td>
              <td className="num">{relVals[idx].toFixed(3)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

interface DosChartProps {
  dos: NonNullable<ParsedResults['dos']>;
}

const PDOS_COLORS = ['#ef4444', '#22c55e', '#f59e0b', '#a855f7', '#06b6d4', '#ec4899'];

export const DosChart: React.FC<DosChartProps> = ({ dos }) => {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const { energiesEv, total, fermiEv, projected } = dos;
  if (energiesEv.length < 2) return <div className="muted-note">No DOS data points.</div>;

  const width = 540;
  const height = 190;
  const padL = 44;
  const padR = 14;
  const padT = 16;
  const padB = 30;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const minE = Math.min(...energiesEv);
  const maxE = Math.max(...energiesEv);
  const spanE = Math.max(1e-6, maxE - minE);
  const maxDos = Math.max(1e-6, ...total);

  const eToX = (e: number) => padL + ((e - minE) / spanE) * plotW;
  const dToY = (d: number) => padT + plotH - (d / maxDos) * plotH;

  const totalPath = energiesEv
    .map((e, i) => `${i === 0 ? 'M' : 'L'}${eToX(e).toFixed(1)},${dToY(total[i]).toFixed(1)}`)
    .join(' ');
  const projEntries = projected ? Object.entries(projected) : [];

  const handleExportCsv = () => {
    const header = ['energy_eV', 'total_dos', ...projEntries.map(([k]) => `pdos_${k}`)];
    const rows = energiesEv.map((e, i) => [
      Number(e.toFixed(4)),
      Number((total[i] ?? 0).toFixed(5)),
      ...projEntries.map(([, vals]) => Number((vals[i] ?? 0).toFixed(5))),
    ]);
    downloadBlob(toCsv(header, rows), 'dos.csv', 'text/csv;charset=utf-8');
  };

  return (
    <div className="chart-box">
      <div className="row-between mb-xs">
        <div className="chart-title" style={{ marginBottom: 0 }}>
          Density of States{fermiEv !== undefined ? ` (E_F = ${fermiEv.toFixed(3)} eV)` : ''}
        </div>
        <div className="row-gap">
          <button
            className="btn btn-ghost btn-xs"
            onClick={() => svgRef.current && exportSvgElement(svgRef.current, 'dos.svg')}
          >
            SVG
          </button>
          <button className="btn btn-ghost btn-xs" onClick={handleExportCsv}>
            CSV
          </button>
        </div>
      </div>

      {projEntries.length > 0 && (
        <div className="compare-legend">
          <span className="compare-legend-item">
            <span className="compare-swatch" style={{ background: 'var(--accent)' }} />
            Total DOS
          </span>
          {projEntries.map(([label], idx) => (
            <span key={label} className="compare-legend-item">
              <span className="compare-swatch" style={{ background: PDOS_COLORS[idx % PDOS_COLORS.length] }} />
              {label}
            </span>
          ))}
        </div>
      )}

      <svg ref={svgRef} viewBox={`0 0 ${width} ${height}`} className="spectrum-svg">
        <line x1={padL} y1={padT + plotH} x2={width - padR} y2={padT + plotH} stroke="var(--border)" />
        <line x1={padL} y1={padT} x2={padL} y2={padT + plotH} stroke="var(--border)" />
        {projEntries.map(([label, vals], idx) => {
          const d = energiesEv
            .map((e, i) => `${i === 0 ? 'M' : 'L'}${eToX(e).toFixed(1)},${dToY(vals[i] ?? 0).toFixed(1)}`)
            .join(' ');
          return (
            <path
              key={label}
              d={d}
              fill="none"
              stroke={PDOS_COLORS[idx % PDOS_COLORS.length]}
              strokeWidth={1.2}
              opacity={0.85}
            />
          );
        })}
        <path d={totalPath} fill="none" stroke="var(--accent)" strokeWidth={1.7} />
        {fermiEv !== undefined && fermiEv >= minE && fermiEv <= maxE && (
          <g>
            <line
              x1={eToX(fermiEv)}
              y1={padT}
              x2={eToX(fermiEv)}
              y2={padT + plotH}
              stroke="#eab308"
              strokeDasharray="4 3"
              strokeWidth={1.3}
            />
            <text x={eToX(fermiEv) + 4} y={padT + 10} fontSize={8.5} fill="#eab308">
              E_F
            </text>
          </g>
        )}
        <text x={padL - 4} y={padT + 8} fontSize={8.5} fill="var(--muted)" textAnchor="end">
          {maxDos.toFixed(1)}
        </text>
        <text x={padL - 4} y={padT + plotH} fontSize={8.5} fill="var(--muted)" textAnchor="end">
          0
        </text>
        {niceTicks(minE, maxE, 7).map((tick) => {
          if (tick < minE - 1e-6 || tick > maxE + 1e-6) return null;
          const x = eToX(tick);
          return (
            <g key={tick}>
              <line x1={x} y1={padT + plotH} x2={x} y2={padT + plotH + 5} stroke="var(--muted)" />
              <text x={x} y={height - 12} fontSize={9} fill="var(--muted)" textAnchor="middle">
                {tick}
              </text>
            </g>
          );
        })}
        <text x={padL + plotW / 2} y={height - 1} fontSize={9} fill="var(--muted)" textAnchor="middle">
          Energy (eV) · States / eV
        </text>
      </svg>
    </div>
  );
};
