/** Line-shape broadening and export helpers shared by the IR, UV-Vis and NMR charts. */

export interface StickLine {
  x: number;
  intensity: number;
}

export type LineShape = 'lorentzian' | 'gaussian';

/**
 * Sums broadened peaks on an evenly spaced grid from xMin to xMax. `fwhm` is the full width at
 * half maximum in x units. Each peak's height equals its intensity, so overlapping peaks add up.
 */
export function broadenSpectrum(
  lines: StickLine[],
  xMin: number,
  xMax: number,
  fwhm: number,
  samples = 600,
  shape: LineShape = 'lorentzian',
): { x: number[]; y: number[] } {
  const xs: number[] = new Array(samples + 1);
  const ys: number[] = new Array(samples + 1).fill(0);
  const hw = Math.max(1e-9, fwhm / 2);
  const gaussK = (4 * Math.LN2) / (fwhm * fwhm);
  for (let s = 0; s <= samples; s++) xs[s] = xMin + ((xMax - xMin) * s) / samples;
  for (const line of lines) {
    // Skip samples more than ~25 widths away: negligible and saves time for big spectra
    const reach = hw * 25;
    const sStart = Math.max(0, Math.floor(((line.x - reach - xMin) / (xMax - xMin)) * samples));
    const sEnd = Math.min(samples, Math.ceil(((line.x + reach - xMin) / (xMax - xMin)) * samples));
    for (let s = sStart; s <= sEnd; s++) {
      const d = xs[s] - line.x;
      ys[s] += shape === 'lorentzian' ? (line.intensity * hw * hw) / (d * d + hw * hw) : line.intensity * Math.exp(-gaussK * d * d);
    }
  }
  return { x: xs, y: ys };
}

/** Converts absorbance-like intensities (0..max) to percent transmittance. */
export function toTransmittance(y: number[], maxY: number): number[] {
  const m = maxY > 0 ? maxY : 1;
  // Scale so the strongest band reaches ~10 % T, which reads like a measured spectrum
  return y.map((v) => 100 * Math.pow(10, -(v / m)));
}

export function toCsv(header: string[], rows: (string | number)[][]): string {
  const esc = (v: string | number) => {
    const s = typeof v === 'number' ? String(Number.isInteger(v) ? v : Number(v.toPrecision(10))) : v;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [header.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n') + '\n';
}

export function downloadBlob(content: string, filename: string, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Serialises an on-screen chart SVG into a standalone file. CSS variables don't survive outside
 * the page, so computed colours are inlined first.
 */
export function exportSvgElement(svg: SVGSVGElement, filename: string) {
  const clone = svg.cloneNode(true) as SVGSVGElement;
  const srcNodes = svg.querySelectorAll('*');
  const dstNodes = clone.querySelectorAll('*');
  srcNodes.forEach((node, i) => {
    const cs = getComputedStyle(node);
    const dst = dstNodes[i] as SVGElement;
    for (const prop of ['fill', 'stroke', 'stroke-width', 'stroke-opacity', 'opacity', 'font-size', 'font-family']) {
      const v = cs.getPropertyValue(prop);
      if (v) dst.style.setProperty(prop, v);
    }
  });
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  const bg = getComputedStyle(document.body).backgroundColor || '#ffffff';
  clone.style.background = bg;
  downloadBlob(new XMLSerializer().serializeToString(clone), filename, 'image/svg+xml');
}

/** Nice round tick values covering [min, max]. */
export function niceTicks(min: number, max: number, count = 6): number[] {
  const span = max - min;
  if (!(span > 0)) return [min];
  const raw = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) ?? 10 * mag;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max + step * 1e-9; v += step) ticks.push(Number(v.toPrecision(12)));
  return ticks;
}

/** Energy (eV) of a photon of the given wavelength (nm) and back. */
export const nmToEv = (nm: number) => 1239.841984 / nm;
export const evToNm = (ev: number) => 1239.841984 / ev;
