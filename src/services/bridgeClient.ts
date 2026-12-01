import type {
  BridgeConfig,
  EngineId,
  EngineInfo,
  InstallStatus,
  JobProgressEvent,
  JobRecord,
  JobRequest,
} from '../../shared/types';
import { pubchemToSmiles } from './lookup';

export interface EnginesResponse {
  engines: EngineInfo[];
  customPaths: Record<string, string | undefined>;
  installStatus?: InstallStatus;
}

const SERVER_URL_KEY = 'browsermo_bridge_url_v1';
const SERVER_TOKEN_KEY = 'browsermo_bridge_token_v1';

export function getSavedBridgeUrl(): string {
  try {
    return localStorage.getItem(SERVER_URL_KEY) ?? '';
  } catch {
    return '';
  }
}

export function getSavedBridgeToken(): string {
  try {
    return localStorage.getItem(SERVER_TOKEN_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveBridgeConnection(url: string, token: string): void {
  try {
    localStorage.setItem(SERVER_URL_KEY, url.trim().replace(/\/+$/, ''));
    localStorage.setItem(SERVER_TOKEN_KEY, token.trim());
  } catch {
    // ignore
  }
}

function apiBase(): string {
  const custom = getSavedBridgeUrl();
  if (custom) return `${custom}/api`;
  // When running on localhost dev/bridge server, same-origin /api proxies directly
  const host = typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
  if (host === '127.0.0.1' || host === 'localhost') return '/api';
  // When deployed statically on the public web, try user's local companion bridge by default
  return 'http://127.0.0.1:8787/api';
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const token = getSavedBridgeToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : extra;
}

export function getEffectiveBridgeDisplayUrl(): string {
  const custom = getSavedBridgeUrl();
  if (custom) return custom;
  const host = typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
  if (host === '127.0.0.1' || host === 'localhost') return 'http://127.0.0.1:8787 (local)';
  return 'http://127.0.0.1:8787 (local bridge)';
}

/** True when the page is served by (or proxied to) a bridge on this machine. */
function isLocalPage(): boolean {
  const host = typeof window !== 'undefined' ? window.location.hostname : '127.0.0.1';
  return host === '127.0.0.1' || host === 'localhost';
}

/**
 * Hosted (static) copies can't ask the bridge for the installer, because the installer is what
 * sets the bridge up, so they serve it as a static file emitted at build time.
 */
export function getInstallerDownloadUrl(): string {
  if (isLocalPage()) return `${apiBase()}/download/installer`;
  return `${import.meta.env.BASE_URL}install-browsermo.sh`;
}

/** Terminal command that runs the downloaded installer and lets this page talk to the bridge. */
export function getInstallerRunCommand(): string {
  const base = 'bash ~/Downloads/install-browsermo.sh';
  if (isLocalPage() || typeof window === 'undefined') return base;
  return `${base} --allow-origin ${window.location.origin}`;
}

export interface HealthInfo {
  ok: boolean;
  authRequired?: boolean;
  hardware?: {
    totalMemoryMb: number;
    cpuCores: number;
    recommendedMemoryMb: number;
    recommendedThreads: number;
  };
}

export async function checkBridgeHealth(): Promise<HealthInfo> {
  try {
    const res = await fetch(`${apiBase()}/health`, {
      signal: AbortSignal.timeout(2200),
      headers: authHeaders(),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as HealthInfo;
    return { ok: Boolean(data.ok), authRequired: data.authRequired, hardware: data.hardware };
  } catch {
    return { ok: false };
  }
}

export async function fetchEngines(forceRefresh = false): Promise<EnginesResponse> {
  const qs = forceRefresh ? '?refresh=1' : '';
  const res = await fetch(`${apiBase()}/engines${qs}`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to fetch engines from bridge');
  return (await res.json()) as EnginesResponse;
}

export async function fetchJobDetail(jobId: string): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to load full job details');
  const data = (await res.json()) as { job: JobRecord };
  return data.job;
}

export async function saveEnginePaths(paths: Record<string, string | undefined>): Promise<EnginesResponse> {
  const res = await fetch(`${apiBase()}/engines/paths`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(paths),
  });
  if (!res.ok) throw new Error('Failed to update engine paths');
  return (await res.json()) as EnginesResponse;
}

export async function installMissingEngine(engineId: EngineId): Promise<InstallStatus> {
  const res = await fetch(`${apiBase()}/engines/install`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ engineId }),
  });
  const data = (await res.json()) as { installStatus?: InstallStatus; error?: string };
  if (!res.ok || !data.installStatus) throw new Error(data.error || 'Could not start engine install');
  return data.installStatus;
}

export async function uninstallEngine(engineId: EngineId): Promise<InstallStatus> {
  const res = await fetch(`${apiBase()}/engines/uninstall`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ engineId }),
  });
  const data = (await res.json()) as { installStatus?: InstallStatus; error?: string };
  if (!res.ok || !data.installStatus) throw new Error(data.error || 'Could not remove engine');
  return data.installStatus;
}

export async function fetchInputPreview(req: JobRequest): Promise<string> {
  const res = await fetch(`${apiBase()}/preview`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new Error('Failed to generate input preview');
  const data = (await res.json()) as { inputText: string };
  return data.inputText;
}

export async function fetchNativeJobs(): Promise<JobRecord[]> {
  const res = await fetch(`${apiBase()}/jobs`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to list jobs');
  const data = (await res.json()) as { jobs: JobRecord[] };
  return data.jobs;
}

export async function submitNativeJob(req: JobRequest): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/jobs`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(req),
  });
  const data = (await res.json()) as { job?: JobRecord; error?: string };
  if (!res.ok || !data.job) throw new Error(data.error || 'Failed to submit job');
  return data.job;
}

export async function updateNativeJobMeta(
  jobId: string,
  patch: { name?: string; notes?: string; folder?: string },
): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  const data = (await res.json()) as { job?: JobRecord; error?: string };
  if (!res.ok || !data.job) throw new Error(data.error || 'Failed to update job');
  return data.job;
}

export async function importRawOutput(engine: EngineId, name: string, outputText: string): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/import-output`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ engine, name, outputText }),
  });
  const data = (await res.json()) as { job?: JobRecord; error?: string };
  if (!res.ok || !data.job) throw new Error(data.error || 'Failed to parse imported output');
  return data.job;
}

export async function exportJobArchive(jobId: string): Promise<Blob> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}/export`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to export job archive');
  return res.blob();
}

export async function importJobArchive(file: Blob): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/jobs/import-archive`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/zip' }),
    body: file,
  });
  const data = (await res.json()) as { job?: JobRecord; error?: string };
  if (!res.ok || !data.job) throw new Error(data.error || 'Failed to import job archive');
  return data.job;
}

export async function cancelNativeJob(jobId: string): Promise<void> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: 'POST',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to cancel job');
}

export async function deleteNativeJob(jobId: string): Promise<void> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to delete job');
}

export async function resubmitNativeJob(jobId: string): Promise<JobRecord> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}/resubmit`, {
    method: 'POST',
    headers: authHeaders(),
  });
  const data = (await res.json()) as { job?: JobRecord; error?: string };
  if (!res.ok || !data.job) throw new Error(data.error || 'Failed to resubmit job');
  return data.job;
}

export async function fetchBridgeConfig(): Promise<BridgeConfig> {
  const res = await fetch(`${apiBase()}/config`, { headers: authHeaders() });
  if (!res.ok) throw new Error('Failed to fetch bridge config');
  return (await res.json()) as BridgeConfig;
}

export async function updateBridgeConfig(
  patch: Partial<Pick<BridgeConfig, 'maxConcurrent' | 'allowedOrigins'>>,
): Promise<BridgeConfig> {
  const res = await fetch(`${apiBase()}/config`, {
    method: 'PATCH',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(patch),
  });
  const data = (await res.json()) as BridgeConfig & { error?: string };
  if (!res.ok) throw new Error(data.error || 'Failed to update bridge config');
  return data;
}

export function lookupNameToSmiles(name: string): Promise<{ smiles: string; title: string }> {
  return pubchemToSmiles('name', name);
}

/** URL and auth headers for a job's cube file, for code that fetches it itself (the cube worker). */
export function cubeFileRequest(jobId: string, filename: string): { url: string; headers: Record<string, string> } {
  return {
    url: `${apiBase()}/jobs/${encodeURIComponent(jobId)}/cubes/${encodeURIComponent(filename)}`,
    headers: authHeaders(),
  };
}

export async function fetchCubeFile(jobId: string, filename: string): Promise<string> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}/cubes/${encodeURIComponent(filename)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch cube file');
  return res.text();
}

export async function fetchJobFile(jobId: string, filename: string): Promise<string> {
  const res = await fetch(`${apiBase()}/jobs/${encodeURIComponent(jobId)}/files/${encodeURIComponent(filename)}`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error('Failed to fetch job file');
  return res.text();
}

export function subscribeToBridgeEvents(
  onSnapshot: (jobs: JobRecord[], installStatus?: InstallStatus) => void,
  onJobUpdate: (job: JobRecord) => void,
  onInstallUpdate: (status: InstallStatus, engines?: EngineInfo[]) => void,
  onError?: () => void,
  onJobProgress?: (event: JobProgressEvent) => void,
): () => void {
  const token = getSavedBridgeToken();
  const qs = token ? `?token=${encodeURIComponent(token)}` : '';
  const es = new EventSource(`${apiBase()}/events${qs}`);
  es.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data) as {
        type: string;
        jobs?: JobRecord[];
        job?: JobRecord;
        installStatus?: InstallStatus;
        engines?: EngineInfo[];
      } & Omit<Partial<JobProgressEvent>, 'type'>;
      if (payload.type === 'hello' && payload.jobs) onSnapshot(payload.jobs, payload.installStatus);
      else if (payload.type === 'job' && payload.job) onJobUpdate(payload.job);
      else if (payload.type === 'progress' && payload.id && payload.status) {
        onJobProgress?.({
          type: 'progress',
          id: payload.id,
          status: payload.status,
          progressText: payload.progressText,
          logTail: payload.logTail ?? '',
        });
      } else if (payload.type === 'install' && payload.installStatus) {
        onInstallUpdate(payload.installStatus, payload.engines);
      }
    } catch {
      // ignore
    }
  };
  es.onerror = () => onError?.();
  return () => es.close();
}
