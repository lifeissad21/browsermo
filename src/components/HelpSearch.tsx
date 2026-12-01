import React, { useRef, useState } from 'react';
import { SETTINGS_INDEX, type SettingsSearchEntry } from '../services/settingsIndex';

/** A menu entry to open and highlight: its top-level menu, any submenus, then its label. */
export interface MenuTarget {
  menu: string;
  path: string[];
  label: string;
}

type Result =
  | { kind: 'menu'; label: string; where: string; disabled: boolean; target: MenuTarget }
  | { kind: 'setting'; label: string; where: string; entry: SettingsSearchEntry };

const MAX_RESULTS = 12;
const HIGHLIGHT_MS = 2600;

/** Direct children of `el` with this class (avoids `:scope >`, unsupported in some DOMs). */
function childrenWith(el: Element, className: string): Element[] {
  return Array.from(el.children).filter((c) => c.classList.contains(className));
}

function labelOf(button: Element | undefined): string {
  return (button ? childrenWith(button, 'menu-label')[0]?.textContent ?? '' : '').trim();
}

/** The button that opens a `.menu-sub` flyout. */
function subTrigger(sub: Element): Element | undefined {
  return Array.from(sub.children).find((c) => c.tagName === 'BUTTON');
}

/** Labels of the submenus between a menu item and its top-level menu, outermost first. */
function submenuPath(item: Element, pop: Element): string[] {
  const path: string[] = [];
  let sub = item.parentElement?.closest('.menu-sub');
  while (sub && pop.contains(sub)) {
    const trigger = subTrigger(sub);
    if (trigger && trigger !== item) path.unshift(labelOf(trigger));
    sub = sub.parentElement?.closest('.menu-sub');
  }
  return path;
}

/**
 * Reads every menu item from the menu bar. App keeps all menus mounted (hidden) while the
 * Help menu is open, so this sees the real, current items without a duplicate list.
 */
function collectMenuItems(menubar: HTMLElement, menuLabels: Record<string, string>): Result[] {
  const out: Result[] = [];
  for (const pop of menubar.querySelectorAll<HTMLElement>('.menu-pop[data-menu]')) {
    const menu = pop.dataset.menu!;
    for (const item of pop.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="menuitemcheckbox"]')) {
      if (item.closest('.help-search')) continue;
      const label = labelOf(item);
      if (!label) continue;
      const path = submenuPath(item, pop);
      out.push({
        kind: 'menu',
        label,
        where: [menuLabels[menu] ?? menu, ...path].join(' › '),
        disabled: item.disabled,
        target: { menu, path, label },
      });
    }
  }
  return out;
}

function search(query: string, menubar: HTMLElement | null, menuLabels: Record<string, string>): Result[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];
  const candidates: Result[] = [
    ...(menubar ? collectMenuItems(menubar, menuLabels) : []),
    ...SETTINGS_INDEX.map((entry): Result => ({
      kind: 'setting',
      label: entry.title,
      where: `Settings › ${entry.section}`,
      entry,
    })),
  ];
  const scored: { r: Result; score: number }[] = [];
  for (const r of candidates) {
    const label = r.label.toLowerCase();
    const extra = r.kind === 'setting' ? r.entry.keywords ?? '' : '';
    const hay = `${label} ${r.where.toLowerCase()} ${extra}`;
    if (!tokens.every((t) => hay.includes(t))) continue;
    // Label matches beat path/keyword matches; prefix matches beat substring matches.
    let score = 0;
    for (const t of tokens) {
      if (label.startsWith(t)) score += 3;
      else if (label.includes(t)) score += 2;
    }
    if (r.kind === 'menu' && r.disabled) score -= 1;
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, MAX_RESULTS).map((s) => s.r);
}

/** Search box at the top of the Help menu: finds menu items and settings. */
export function HelpSearch({
  menubarRef,
  menuLabels,
  onRevealMenu,
  onOpenSetting,
}: {
  menubarRef: React.RefObject<HTMLElement | null>;
  menuLabels: Record<string, string>;
  onRevealMenu: (target: MenuTarget) => void;
  onOpenSetting: (entry: SettingsSearchEntry) => void;
}) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Result[]>([]);
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  const choose = (r: Result | undefined) => {
    if (!r) return;
    if (r.kind === 'menu') onRevealMenu(r.target);
    else onOpenSetting(r.entry);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length === 0) return;
      const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      setActive(next);
      listRef.current?.children[next]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(results[active]);
    }
  };

  return (
    <div className="help-search" role="none">
      <input
        className="help-search-input"
        type="search"
        placeholder="Search menus and settings…"
        aria-label="Search menus and settings"
        autoFocus
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setResults(search(e.target.value, menubarRef.current, menuLabels));
          setActive(0);
        }}
        onKeyDown={onKeyDown}
      />
      {query.trim() && (
        <div className="help-search-results" ref={listRef} role="listbox" aria-label="Search results">
          {results.length === 0 && <div className="help-search-empty">No matches</div>}
          {results.map((r, i) => (
            <button
              key={`${r.kind}:${r.where}:${r.label}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'help-search-result active' : 'help-search-result'}
              onPointerEnter={() => setActive(i)}
              onClick={() => choose(r)}
            >
              <span className="help-search-text">
                <span className="help-search-label">{r.label}</span>
                <span className="help-search-where">{r.where}</span>
              </span>
              {r.kind === 'setting' && <span className="help-search-tag">View in Settings</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * Opens the submenus leading to a menu item and highlights it. Call once the target menu is
 * open; returns a cleanup that removes the highlight early.
 */
export function revealMenuItem(menubar: HTMLElement | null, target: MenuTarget): () => void {
  const pop = menubar?.querySelector<HTMLElement>(`.menu-pop[data-menu="${CSS.escape(target.menu)}"]`);
  if (!pop) return () => {};
  const forced: Element[] = [];
  let scope: Element = pop;
  for (const name of target.path) {
    const sub = childrenWith(scope, 'menu-sub').find((s) => labelOf(subTrigger(s)) === name);
    if (!sub) break;
    sub.classList.add('force-open');
    forced.push(sub);
    scope = childrenWith(sub, 'menu-pop-sub')[0] ?? sub;
  }
  // The item is a direct child button, or the trigger of a direct child submenu.
  const candidates = [
    ...Array.from(scope.children).filter((c): c is HTMLButtonElement => c.tagName === 'BUTTON'),
    ...childrenWith(scope, 'menu-sub').map((s) => subTrigger(s) as HTMLButtonElement | undefined),
  ];
  const item = candidates.find((b): b is HTMLButtonElement => !!b && labelOf(b) === target.label);
  if (item) {
    item.classList.add('menu-highlight');
    item.scrollIntoView({ block: 'nearest' });
    if (!item.disabled) item.focus({ preventScroll: true });
  }
  const clear = () => {
    item?.classList.remove('menu-highlight');
    for (const s of forced) s.classList.remove('force-open');
  };
  const timer = window.setTimeout(clear, HIGHLIGHT_MS);
  return () => {
    window.clearTimeout(timer);
    clear();
  };
}
