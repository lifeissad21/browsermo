import React, { useEffect, useMemo, useRef, useState } from 'react';

const LINE_HEIGHT = 16;
const OVERSCAN = 30;

interface LogViewerProps {
  text?: string;
  /** Pre-split lines to avoid splitting and re-joining multi-MB logs twice. */
  lines?: string[];
  className?: string;
  /** Max viewport height in px */
  height?: number;
  /** When true, pins scroll position to the bottom whenever text updates. */
  autoScroll?: boolean;
}

/**
 * Windowed text viewer: only the lines in view (plus overscan) are in the DOM,
 * so multi-megabyte engine logs scroll smoothly instead of laying out one huge <pre>.
 */
export const LogViewer: React.FC<LogViewerProps> = ({
  text = '',
  lines: preSplitLines,
  className,
  height = 520,
  autoScroll = false,
}) => {
  const lines = useMemo(() => preSplitLines ?? text.split('\n'), [preSplitLines, text]);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const rafRef = useRef(0);

  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  const total = lines.length * LINE_HEIGHT;
  const viewport = Math.min(height, total + 2);

  useEffect(() => {
    if (!autoScroll || !scrollRef.current) return;
    const maxTop = Math.max(0, total - viewport);
    scrollRef.current.scrollTop = maxTop;
    setScrollTop(maxTop);
  }, [autoScroll, total, viewport, lines]);
  const first = Math.max(0, Math.floor(scrollTop / LINE_HEIGHT) - OVERSCAN);
  const last = Math.min(lines.length, Math.ceil((scrollTop + viewport) / LINE_HEIGHT) + OVERSCAN);

  return (
    <div
      ref={scrollRef}
      className={`log-viewer ${className ?? ''}`}
      style={{ height: viewport }}
      onScroll={(e) => {
        const top = e.currentTarget.scrollTop;
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(() => setScrollTop(top));
      }}
    >
      <div style={{ height: total, position: 'relative' }}>
        <pre className="log-viewer-lines" style={{ top: first * LINE_HEIGHT, lineHeight: `${LINE_HEIGHT}px` }}>
          {lines.slice(first, last).join('\n')}
        </pre>
      </div>
    </div>
  );
};
