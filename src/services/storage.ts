import type { JobRecord } from '../../shared/types';

const STORAGE_KEY = 'browsermo_wasm_jobs_v1';
const IDB_NAME = 'browsermo_storage_v1';
const IDB_STORE = 'kv';
const IDB_KEY = 'wasm_jobs';
const SAVE_DEBOUNCE_MS = 500;

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingJobs: JobRecord[] | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function compactForLocalStorage(jobs: JobRecord[]): JobRecord[] {
  // Keep full results on the 10 most recent browser jobs; strip heavy arrays on older ones
  return jobs.slice(0, 40).map((j, idx) => {
    if (idx < 10 || !j.results) return j;
    const { trajectory: _t, normalModes: _m, ircPath: _i, md: _md, ...lightResults } = j.results;
    return { ...j, results: lightResults };
  });
}

async function persistNow(jobs: JobRecord[]): Promise<void> {
  const trimmed = jobs.slice(0, 40);
  const db = await openDb();
  if (db) {
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(trimmed, IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      // Keep a compact localStorage mirror for instant synchronous startup hydration
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(compactForLocalStorage(trimmed)));
      } catch {
        // Ignore quota exceeded when IndexedDB already succeeded
      }
      return;
    } catch {
      db.close();
    }
  }
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(compactForLocalStorage(trimmed)));
  } catch {
    // Storage quota exceeded; ignore
  }
}

export function loadBrowserJobs(): JobRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as JobRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Async IndexedDB loader so full results beyond localStorage's compact mirror hydrate cleanly. */
export async function loadBrowserJobsAsync(): Promise<JobRecord[] | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    return await new Promise<JobRecord[] | null>((resolve) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as JobRecord[]) : null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Debounced (500 ms) persistence to IndexedDB with compact localStorage fallback. */
export function saveBrowserJobs(jobs: JobRecord[]): void {
  pendingJobs = jobs;
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const batch = pendingJobs;
    pendingJobs = null;
    if (batch) void persistNow(batch);
  }, SAVE_DEBOUNCE_MS);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    if (pendingJobs) {
      const batch = pendingJobs;
      pendingJobs = null;
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(compactForLocalStorage(batch)));
      } catch {
        // ignore
      }
    }
  });
}
