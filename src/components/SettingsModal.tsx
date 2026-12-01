import React, { useEffect, useRef, useState } from 'react';
import { settingRowId, type SettingsSearchEntry } from '../services/settingsIndex';
import type { BridgeConfig, EngineId, EngineInfo, InstallStatus } from '../../shared/types';
import type { DisplayStyle } from './MoleculeCanvas';
import type {
  AppSettings,
  CubeStridePref,
  DipoleConvention,
  QualityPreset,
  SmilesHydrogens,
  UiTheme,
  ViewportBg,
} from '../services/settings';
import {
  fetchBridgeConfig,
  getInstallerDownloadUrl,
  getInstallerRunCommand,
  getSavedBridgeToken,
  getSavedBridgeUrl,
  saveBridgeConnection,
  updateBridgeConfig,
  type HealthInfo,
} from '../services/bridgeClient';

function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

interface SettingsModalProps {
  initialTab?: 'appearance' | 'performance' | 'engines';
  /** Scroll to and highlight this setting on open (from the Help menu search). */
  focusSetting?: SettingsSearchEntry;
  settings: AppSettings;
  onChangeSettings: (next: AppSettings) => void;
  engines: EngineInfo[];
  bridgeOnline: boolean;
  hardware?: HealthInfo['hardware'];
  customPaths: Record<string, string | undefined>;
  installStatus?: InstallStatus;
  onClose: () => void;
  onSavePaths: (paths: Record<string, string | undefined>) => Promise<void>;
  onInstallEngine: (engineId: EngineId) => Promise<void>;
  onUninstallEngine: (engineId: EngineId) => Promise<void>;
  onRefresh: () => Promise<void>;
}

const RUN_CMD = getInstallerRunCommand();
const REPO_URL = 'https://github.com/lifeissad21/browsermo';
const IS_MAC = (() => {
  if (typeof navigator === 'undefined') return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  return /mac/i.test(uaPlatform || navigator.platform || navigator.userAgent);
})();

type SectionId = 'appearance' | 'viewport' | 'graphics' | 'machine' | 'server' | 'engines';

const NAV: Array<{ heading: string; items: Array<{ id: SectionId; label: string }> }> = [
  {
    heading: 'General',
    items: [
      { id: 'appearance', label: 'Appearance' },
      { id: 'viewport', label: 'Viewport' },
    ],
  },
  {
    heading: 'Performance',
    items: [
      { id: 'graphics', label: 'Graphics' },
      { id: 'machine', label: 'This machine' },
    ],
  },
  {
    heading: 'Computation',
    items: [
      { id: 'server', label: 'Server' },
      { id: 'engines', label: 'Engines' },
    ],
  },
];

const INITIAL_SECTION: Record<NonNullable<SettingsModalProps['initialTab']>, SectionId> = {
  appearance: 'appearance',
  performance: 'graphics',
  engines: 'engines',
};

/** One setting: title and description on the left, control on the right. */
const SettingRow: React.FC<{ title: string; description?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  description,
  children,
}) => (
  <div className="setting-row" id={settingRowId(title)}>
    <div className="setting-text">
      <div className="setting-title">{title}</div>
      {description && <div className="setting-desc">{description}</div>}
    </div>
    <div className="setting-control">{children}</div>
  </div>
);

export const SettingsModal: React.FC<SettingsModalProps> = ({
  initialTab = 'appearance',
  focusSetting,
  settings,
  onChangeSettings,
  engines,
  bridgeOnline,
  hardware,
  customPaths,
  installStatus,
  onClose,
  onSavePaths,
  onInstallEngine,
  onUninstallEngine,
  onRefresh,
}) => {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [activeSection, setActiveSection] = useState<SectionId>(INITIAL_SECTION[initialTab]);
  const [serverUrl, setServerUrl] = useState(getSavedBridgeUrl());
  const [serverToken, setServerToken] = useState(getSavedBridgeToken());
  const [paths, setPaths] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const e of engines) {
      if (e.runtime === 'native-bridge') init[e.id] = customPaths[e.id] ?? '';
    }
    return init;
  });
  const [saving, setSaving] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [bridgeConfig, setBridgeConfig] = useState<BridgeConfig | null>(null);
  const [maxConcurrent, setMaxConcurrent] = useState(1);
  const [allowedOriginsText, setAllowedOriginsText] = useState('');
  const [savingConfig, setSavingConfig] = useState(false);

  useEffect(() => {
    if (!bridgeOnline) return;
    let alive = true;
    fetchBridgeConfig()
      .then((cfg) => {
        if (!alive) return;
        setBridgeConfig(cfg);
        setMaxConcurrent(cfg.maxConcurrent);
        setAllowedOriginsText((cfg.allowedOrigins ?? []).join('\n'));
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridgeOnline]);

  const handleSaveBridgeConfig = async (nextMax?: number, nextOriginsText?: string) => {
    setSavingConfig(true);
    setErr(null);
    try {
      const m = nextMax ?? maxConcurrent;
      const originsStr = nextOriginsText ?? allowedOriginsText;
      const allowedOrigins = originsStr
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const updated = await updateBridgeConfig({ maxConcurrent: m, allowedOrigins });
      setBridgeConfig(updated);
      setMaxConcurrent(updated.maxConcurrent);
      setAllowedOriginsText((updated.allowedOrigins ?? []).join('\n'));
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to update server config');
    } finally {
      setSavingConfig(false);
    }
  };

  useEffect(() => {
    setPaths((prev) => {
      const next: Record<string, string> = { ...prev };
      for (const e of engines) {
        if (e.runtime === 'native-bridge' && next[e.id] === undefined) {
          next[e.id] = customPaths[e.id] ?? '';
        }
      }
      for (const [k, v] of Object.entries(customPaths)) {
        if (v !== undefined) next[k] = v;
      }
      return next;
    });
  }, [engines, customPaths]);

  const updateSetting = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    onChangeSettings({ ...settings, [key]: value });
  };

  const handleSaveServer = async () => {
    saveBridgeConnection(serverUrl, serverToken);
    await onRefresh();
  };

  const handleSavePaths = async () => {
    setSaving(true);
    setErr(null);
    try {
      const cleaned: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(paths)) cleaned[k] = v.trim() || undefined;
      await onSavePaths(cleaned);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to save paths');
    } finally {
      setSaving(false);
    }
  };

  const handleInstall = async (id: EngineId) => {
    setErr(null);
    try {
      await onInstallEngine(id);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to start engine installation');
    }
  };

  const handleUninstall = async (id: EngineId, name: string) => {
    if (!window.confirm(`Remove ${name}? Its package is deleted from BrowserMO's engine environment. Past job results are kept.`)) {
      return;
    }
    setErr(null);
    try {
      await onUninstallEngine(id);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : 'Failed to remove engine');
    }
  };

  const busyVerb = installStatus?.action === 'uninstall' ? 'Removing' : 'Installing';
  const wasmEngines = engines.filter((e) => e.category === 'wasm');
  const openEngines = engines.filter((e) => e.category === 'open-source');
  const commercialEngines = engines.filter((e) => e.category === 'commercial');

  // Open at the requested section (Escape is handled globally by App.tsx)
  useEffect(() => {
    const scroller = scrollRef.current;
    if (focusSetting) {
      // Bridge-only rows aren't rendered while offline; fall back to their section.
      const target =
        document.getElementById(focusSetting.target) ?? document.getElementById(focusSetting.fallback);
      if (target && scroller) {
        target.scrollIntoView({ block: 'center' });
        target.classList.add('setting-highlight');
        const timer = window.setTimeout(() => target.classList.remove('setting-highlight'), 2600);
        return () => {
          window.clearTimeout(timer);
          target.classList.remove('setting-highlight');
        };
      }
    }
    const el = document.getElementById(`settings-${INITIAL_SECTION[initialTab]}`);
    if (el && scroller) scroller.scrollTop = el.offsetTop - scroller.offsetTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Highlight the sidebar entry for the section currently at the top of the list
  const scrollRaf = useRef(0);
  const onScroll = () => {
    if (scrollRaf.current) return;
    scrollRaf.current = requestAnimationFrame(() => {
      scrollRaf.current = 0;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const top = scroller.scrollTop + scroller.offsetTop + 32;
      let current: SectionId = NAV[0].items[0].id;
      for (const group of NAV) {
        for (const item of group.items) {
          const el = document.getElementById(`settings-${item.id}`);
          if (el && el.offsetTop <= top) current = item.id;
        }
      }
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
        current = NAV[NAV.length - 1].items[NAV[NAV.length - 1].items.length - 1].id;
      }
      setActiveSection(current);
    });
  };
  useEffect(() => () => cancelAnimationFrame(scrollRaf.current), []);

  const jumpTo = (id: SectionId) => {
    const el = document.getElementById(`settings-${id}`);
    const scroller = scrollRef.current;
    if (!el || !scroller) return;
    scroller.scrollTo({ top: el.offsetTop - scroller.offsetTop, behavior: 'smooth' });
    setActiveSection(id);
  };

  const readyCount = engines.filter((e) => e.available).length;

  return (
    <div className="settings-backdrop" onClick={onClose}>
      <div className="settings-sheet" role="dialog" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <nav className="settings-nav" aria-label="Settings sections">
          <div className="settings-nav-title">Settings</div>
          {NAV.map((group) => (
            <div key={group.heading} className="settings-nav-group">
              <div className="settings-nav-heading">{group.heading}</div>
              {group.items.map((item) => (
                <button
                  key={item.id}
                  className={activeSection === item.id ? 'settings-nav-item active' : 'settings-nav-item'}
                  onClick={() => jumpTo(item.id)}
                >
                  {item.label}
                  {item.id === 'engines' && <span className="settings-nav-count">{readyCount}/{engines.length}</span>}
                </button>
              ))}
            </div>
          ))}
          <div className="settings-nav-footer">
            <a className="settings-credit" href={REPO_URL} target="_blank" rel="noopener noreferrer" title="BrowserMO on GitHub">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="currentColor">
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
              </svg>
              <span>BrowserMO</span>
            </a>
            <span className="settings-version">v{__APP_VERSION__}</span>
          </div>
        </nav>

        <div className="settings-main">
          <div className="settings-main-header">
            <span />
            <button className="btn btn-ghost btn-sm" onClick={onClose}>
              Close
            </button>
          </div>

          {err && <div className="error-banner">{err}</div>}

          <div className="settings-scroll" ref={scrollRef} onScroll={onScroll}>
            <h2 className="settings-group-title">General</h2>

            <section id="settings-appearance" className="settings-section">
              <h3>Appearance</h3>
              <SettingRow title="Color theme">
                <select value={settings.theme} onChange={(e) => updateSetting('theme', e.target.value as UiTheme)}>
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                  <option value="system">Match system</option>
                </select>
              </SettingRow>
            </section>

            <section id="settings-viewport" className="settings-section">
              <h3>Viewport</h3>
              <SettingRow title="Background" description="White works best for exported images.">
                <select
                  value={settings.viewportBg}
                  onChange={(e) => updateSetting('viewportBg', e.target.value as ViewportBg)}
                >
                  <option value="auto">Match theme</option>
                  <option value="charcoal">Charcoal</option>
                  <option value="black">Black</option>
                  <option value="white">White</option>
                </select>
              </SettingRow>
              <SettingRow title="Default representation">
                <select
                  value={settings.defaultStyle}
                  onChange={(e) => updateSetting('defaultStyle', e.target.value as DisplayStyle)}
                >
                  <option value="ball-stick">Ball &amp; Stick</option>
                  <option value="stick">Stick</option>
                  <option value="spacefill">Spacefill (vdW)</option>
                </select>
              </SettingRow>
              <SettingRow title="Hydrogens from SMILES">
                <select
                  value={settings.smilesHydrogens}
                  onChange={(e) => updateSetting('smilesHydrogens', e.target.value as SmilesHydrogens)}
                >
                  <option value="ask">Ask each time</option>
                  <option value="add">Always add</option>
                  <option value="none">Never add</option>
                </select>
              </SettingRow>
              <SettingRow title="Show dipole automatically">
                <input
                  type="checkbox"
                  checked={settings.autoShowDipole}
                  onChange={(e) => updateSetting('autoShowDipole', e.target.checked)}
                />
              </SettingRow>
              <SettingRow
                title="Dipole arrow points"
                description="Chemistry points toward the negative end (+ → −); physics points − → +."
              >
                <div className="row-gap">
                  <label className="chart-ctrl">
                    <input
                      type="radio"
                      name="dipole-convention"
                      value="chemistry"
                      checked={settings.dipoleConvention === 'chemistry'}
                      onChange={() => updateSetting('dipoleConvention', 'chemistry' as DipoleConvention)}
                    />
                    <span>+ → − (Chemistry)</span>
                  </label>
                  <label className="chart-ctrl">
                    <input
                      type="radio"
                      name="dipole-convention"
                      value="physics"
                      checked={settings.dipoleConvention === 'physics'}
                      onChange={() => updateSetting('dipoleConvention', 'physics' as DipoleConvention)}
                    />
                    <span>− → + (Physics)</span>
                  </label>
                </div>
              </SettingRow>
              <SettingRow
                title="Show atom labels"
                description="Overlay element symbol and 1-based index on atoms (up to 300 atoms)."
              >
                <input
                  type="checkbox"
                  checked={settings.showAtomLabels}
                  onChange={(e) => updateSetting('showAtomLabels', e.target.checked)}
                />
              </SettingRow>
            </section>

            <h2 className="settings-group-title">Performance</h2>

            <section id="settings-graphics" className="settings-section">
              <h3>Graphics</h3>
              <SettingRow
                title="3D quality"
                description="Use Low (no MSAA) on older GPUs."
              >
                <select
                  value={settings.qualityPreset}
                  onChange={(e) => updateSetting('qualityPreset', e.target.value as QualityPreset)}
                >
                  <option value="low">Low (no MSAA)</option>
                  <option value="balanced">Balanced</option>
                  <option value="high">High</option>
                </select>
              </SettingRow>
              <SettingRow
                title="Orbital grid resolution"
                description="Used for orbital and density surfaces."
              >
                <select
                  value={String(settings.cubeStride)}
                  onChange={(e) => {
                    const v = e.target.value;
                    updateSetting('cubeStride', v === 'auto' ? 'auto' : (Number(v) as CubeStridePref));
                  }}
                >
                  <option value="auto">Auto</option>
                  <option value="1">Full</option>
                  <option value="2">Half (faster)</option>
                </select>
              </SettingRow>
            </section>

            <section id="settings-machine" className="settings-section">
              <h3>This machine</h3>
            {hardware ? (
              <table className="data-table">
                <tbody>
                  <tr>
                    <td>Host Physical RAM</td>
                    <td className="num">{(hardware.totalMemoryMb / 1024).toFixed(1)} GB ({hardware.totalMemoryMb} MB)</td>
                  </tr>
                  <tr>
                    <td>CPU Cores</td>
                    <td className="num">{hardware.cpuCores}</td>
                  </tr>
                  <tr>
                    <td>Safe Default Engine Budget</td>
                    <td className="num">
                      {hardware.recommendedMemoryMb} MB RAM · {hardware.recommendedThreads} threads
                    </td>
                  </tr>
                </tbody>
              </table>
            ) : (
              <p className="muted-note">
                Connect to a server to see hardware details.
              </p>
            )}
            </section>

            <h2 className="settings-group-title">Computation</h2>

            <section id="settings-server" className="settings-section">
              <h3>
                Server{' '}
                <span className={bridgeOnline ? 'settings-status text-ok' : 'settings-status text-warn'}>
                  {bridgeOnline ? 'Connected' : 'Not connected'}
                </span>
              </h3>
            <div className="server-grid">
              <label className="field" id="setting-server-url">
                <span>Server URL</span>
                <input
                  value={serverUrl}
                  onChange={(e) => setServerUrl(e.target.value)}
                  placeholder="http://127.0.0.1:8787"
                />
              </label>
              <label className="field" id="setting-server-token">
                <span>Token (optional)</span>
                <input
                  type="password"
                  value={serverToken}
                  onChange={(e) => setServerToken(e.target.value)}
                  placeholder="Bearer token"
                />
              </label>
              <button className="btn btn-primary btn-sm" style={{ alignSelf: 'end' }} onClick={handleSaveServer}>
                Connect
              </button>
            </div>

            {bridgeOnline && (
              <div className="stack-sm mt-sm">
                <SettingRow
                  title="Max concurrent jobs"
                  description="Number of native jobs the bridge runs in parallel (1–8)."
                >
                  <select
                    value={maxConcurrent}
                    disabled={savingConfig}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      setMaxConcurrent(val);
                      void handleSaveBridgeConfig(val);
                    }}
                  >
                    {[1, 2, 3, 4, 5, 6, 7, 8].map((n) => (
                      <option key={n} value={n}>
                        {n}
                      </option>
                    ))}
                  </select>
                </SettingRow>
                <SettingRow
                  title="Jobs disk usage"
                  description="Total storage used by saved job directories on the bridge."
                >
                  <span className="mono">{formatBytes(bridgeConfig?.jobsDiskBytes)}</span>
                </SettingRow>
                <div className="field" id="setting-allowed-origins">
                  <div className="row-between">
                    <span>Allowed CORS origins (one per line)</span>
                    <button
                      className="btn btn-ghost btn-xs"
                      disabled={savingConfig}
                      onClick={() => void handleSaveBridgeConfig()}
                    >
                      {savingConfig ? 'Saving…' : 'Save origins'}
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={allowedOriginsText}
                    onChange={(e) => setAllowedOriginsText(e.target.value)}
                    placeholder="https://your-app.vercel.app"
                  />
                </div>
              </div>
            )}

            <div className="download-box" id="setting-installer">
              <div>
                Install the free engines (PSI4, xTB, MOPAC, NWChem, Quantum ESPRESSO, ASE and Open Babel) on this
                computer:
              </div>
              <div className="row-gap mt-xs">
                <a className="btn btn-ghost btn-sm" href={getInstallerDownloadUrl()} download="install-browsermo.sh">
                  Download installer
                </a>
              </div>
              <div className="setting-desc mt-xs">
                {IS_MAC
                  ? 'On macOS, double-clicking the file opens it in a text editor (often Xcode) instead of running it. Run it from Terminal:'
                  : 'Run it from a terminal:'}
                <div className="row-gap mt-xs">
                  <code className="inline-cmd">{RUN_CMD}</code>
                  <button
                    className="btn btn-ghost btn-xs"
                    onClick={() => {
                      navigator.clipboard?.writeText(RUN_CMD).then(
                        () => {
                          setCopiedCmd(true);
                          setTimeout(() => setCopiedCmd(false), 1500);
                        },
                        () => {},
                      );
                    }}
                  >
                    {copiedCmd ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            </div>
            </section>

            <section id="settings-engines" className="settings-section">
              <h3>Engines</h3>
          {installStatus && (installStatus.installing || installStatus.log) && (
            <div className="panel-box">
              <div className="section-label">
                {installStatus.action === 'uninstall' ? 'Engine removal' : 'Engine installer'}{' '}
                {installStatus.engineId ? `(${installStatus.engineId})` : ''}{' '}
                {installStatus.installing ? `— ${busyVerb}…` : installStatus.success ? '— Complete' : '— Failed'}
              </div>
              <pre className="code-block small">{installStatus.log}</pre>
            </div>
          )}

          <div>
            <div className="section-label">In-browser</div>
            <div className="engine-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Engine</th>
                    <th>Status</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {wasmEngines.map((e) => (
                    <tr key={e.id}>
                      <td><strong>{e.name}</strong></td>
                      <td className="text-ok">Ready ({e.version})</td>
                      <td className="muted-cell">{e.description}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <div className="section-label">Open-source engines</div>
            <div className="engine-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Engine</th>
                    <th>Status</th>
                    <th>Executable Override</th>
                    <th className="num">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {openEngines.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <strong>{e.name}</strong>
                        <div className="muted-note">{e.supportedTasks.join(', ')}</div>
                      </td>
                      <td>
                        {e.available ? (
                          <span className="text-ok">Ready {e.version ? `(${e.version})` : ''}</span>
                        ) : (
                          <span className="muted">Not installed</span>
                        )}
                      </td>
                      <td>
                        {bridgeOnline ? (
                          <input
                            className="input-xs"
                            value={paths[e.id] ?? ''}
                            placeholder={e.executablePath ?? 'Auto-detect'}
                            onChange={(ev) => setPaths((p) => ({ ...p, [e.id]: ev.target.value }))}
                          />
                        ) : (
                          <span className="muted-note">Connect bridge</span>
                        )}
                      </td>
                      <td className="num">
                        {bridgeOnline && !e.available && e.installable && (
                          <button
                            className="btn btn-primary btn-xs"
                            disabled={installStatus?.installing}
                            onClick={() => handleInstall(e.id)}
                          >
                            {installStatus?.installing && installStatus.action !== 'uninstall' && installStatus.engineId === e.id
                              ? 'Installing…'
                              : 'Install'}
                          </button>
                        )}
                        {e.available && !(bridgeOnline && e.removable) && <span className="muted-note">Active</span>}
                        {bridgeOnline && e.available && e.removable && (
                          <button
                            className="btn btn-ghost btn-xs danger-text"
                            title="Uninstall this engine from BrowserMO's environment"
                            disabled={installStatus?.installing}
                            onClick={() => handleUninstall(e.id, e.name)}
                          >
                            {installStatus?.installing && installStatus.action === 'uninstall' && installStatus.engineId === e.id
                              ? 'Removing…'
                              : 'Remove'}
                          </button>
                        )}
                        {!e.installable && !e.available && <span className="muted-note">Manual</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div>
            <div className="section-label">Licensed engines</div>
            <div className="engine-table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Engine</th>
                    <th>Status</th>
                    <th>Executable Path</th>
                  </tr>
                </thead>
                <tbody>
                  {commercialEngines.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <strong>{e.name}</strong>
                        <div className="muted-note">{e.installHint}</div>
                      </td>
                      <td>
                        {e.available ? (
                          <span className="text-ok">Detected {e.version ? `(${e.version})` : ''}</span>
                        ) : (
                          <span className="muted">Not configured</span>
                        )}
                      </td>
                      <td>
                        {bridgeOnline ? (
                          <input
                            className="input-xs"
                            value={paths[e.id] ?? ''}
                            placeholder={e.executablePath ?? `Path to ${e.id}`}
                            onChange={(ev) => setPaths((p) => ({ ...p, [e.id]: ev.target.value }))}
                          />
                        ) : (
                          <span className="muted-note">Bridge offline</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
            </section>
          </div>

          <div className="settings-footer">
            <button className="btn btn-ghost btn-sm" onClick={onRefresh}>
              Re-scan engines
            </button>
            {bridgeOnline && (
              <button className="btn btn-ghost btn-sm" disabled={saving} onClick={handleSavePaths}>
                {saving ? 'Saving…' : 'Save engine paths'}
              </button>
            )}
            <button className="btn btn-primary btn-sm" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
