import { useCallback, useSyncExternalStore } from 'react';
import type { JobProgressEvent, JobRecord } from '../../shared/types';
import { loadBrowserJobs, loadBrowserJobsAsync, saveBrowserJobs } from './storage';

type Listener = () => void;

/**
 * Merges an incoming SSE/API job record into an existing client record without
 * overwriting hydrated heavy fields (`results`, `inputMolecule`, `outputLog`) with
 * a lightweight summary of the same job state.
 */
export function mergeJobUpdate(prev: JobRecord, next: JobRecord): JobRecord {
  const merged: JobRecord = { ...next };
  const sameRunState = prev.status === next.status && prev.finishedAt === next.finishedAt;

  if (next.summary && !prev.summary) {
    if (prev.inputMolecule?.atoms.length) {
      merged.inputMolecule = prev.inputMolecule;
    }
    if (prev.inputText && !next.inputText) {
      merged.inputText = prev.inputText;
    }
    if (sameRunState) {
      if (prev.results) merged.results = prev.results;
      if (prev.outputLog && (!next.outputLog || prev.outputLog.length >= next.outputLog.length)) {
        merged.outputLog = prev.outputLog;
      }
      if (prev.files && !next.files) merged.files = prev.files;
      merged.summary = false;
    }
    return merged;
  }

  if (
    prev.inputMolecule?.atoms.length &&
    (!next.inputMolecule?.atoms.length || prev.inputMolecule.atoms.length === next.inputMolecule.atoms.length)
  ) {
    merged.inputMolecule = prev.inputMolecule;
  }
  if (prev.results && next.results && sameRunState) {
    merged.results = prev.results;
  }
  if (
    next.outputLog.startsWith('… [truncated') &&
    !prev.outputLog.startsWith('… [truncated') &&
    prev.status === next.status &&
    prev.outputLog.length > next.outputLog.length
  ) {
    merged.outputLog = prev.outputLog;
  }
  return merged;
}

class JobStore {
  private readonly nativeMap = new Map<string, JobRecord>();
  private browserList: JobRecord[] = loadBrowserJobs();

  // Cached snapshots for useSyncExternalStore referential stability
  private allJobsSnapshot: JobRecord[] = [];
  private countSnapshot = 0;
  private hasCompletedSnapshot = false;
  // Structural snapshot per job: stays referentially identical across progress-only ticks
  private readonly structuralMap = new Map<string, JobRecord>();

  private readonly globalListeners = new Set<Listener>();
  private readonly countListeners = new Set<Listener>();
  private readonly jobListeners = new Map<string, Set<Listener>>();
  private readonly structuralListeners = new Map<string, Set<Listener>>();

  constructor() {
    for (const j of this.browserList) this.structuralMap.set(j.id, j);
    this.rebuildSnapshots();
    // Hydrate full browser jobs from IndexedDB if present (non-blocking)
    void loadBrowserJobsAsync().then((idbJobs) => {
      if (!idbJobs || idbJobs.length === 0) return;
      // Only apply if user hasn't modified browserList yet or IDB has fuller records
      const prevCount = this.countSnapshot;
      const byId = new Map(this.browserList.map((j) => [j.id, j]));
      for (const j of idbJobs) {
        if (!byId.has(j.id) || (j.results && !byId.get(j.id)?.results?.trajectory && j.results.trajectory)) {
          byId.set(j.id, j);
        }
      }
      this.browserList = [...byId.values()].sort((a, b) =>
        a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0,
      );
      for (const j of this.browserList) this.structuralMap.set(j.id, j);
      this.rebuildSnapshots();
      this.notifyGlobal(this.countSnapshot !== prevCount);
    });
  }

  private rebuildSnapshots() {
    const merged: JobRecord[] = [];
    let hasCompleted = false;
    for (const j of this.nativeMap.values()) {
      merged.push(j);
      if (j.status === 'completed') hasCompleted = true;
    }
    for (const j of this.browserList) {
      merged.push(j);
      if (j.status === 'completed') hasCompleted = true;
    }
    merged.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    this.allJobsSnapshot = merged;
    this.countSnapshot = merged.length;
    this.hasCompletedSnapshot = hasCompleted;
  }

  private notifyGlobal(countChanged: boolean) {
    for (const cb of this.globalListeners) cb();
    if (countChanged) {
      for (const cb of this.countListeners) cb();
    }
  }

  private notifyJob(id: string, structural: boolean) {
    const set = this.jobListeners.get(id);
    if (set) for (const cb of set) cb();
    if (structural) {
      const sSet = this.structuralListeners.get(id);
      if (sSet) for (const cb of sSet) cb();
    }
  }

  subscribe = (cb: Listener): (() => void) => {
    this.globalListeners.add(cb);
    return () => this.globalListeners.delete(cb);
  };

  subscribeCount = (cb: Listener): (() => void) => {
    this.countListeners.add(cb);
    return () => this.countListeners.delete(cb);
  };

  subscribeJob = (id: string, cb: Listener): (() => void) => {
    let set = this.jobListeners.get(id);
    if (!set) {
      set = new Set();
      this.jobListeners.set(id, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.jobListeners.delete(id);
    };
  };

  subscribeJobStructural = (id: string, cb: Listener): (() => void) => {
    let set = this.structuralListeners.get(id);
    if (!set) {
      set = new Set();
      this.structuralListeners.set(id, set);
    }
    set.add(cb);
    return () => {
      set!.delete(cb);
      if (set!.size === 0) this.structuralListeners.delete(id);
    };
  };

  getAllJobsSnapshot = (): JobRecord[] => this.allJobsSnapshot;
  getJobCountSnapshot = (): number => this.countSnapshot;
  getHasCompletedSnapshot = (): boolean => this.hasCompletedSnapshot;

  getJobById = (id: string): JobRecord | null => {
    const n = this.nativeMap.get(id);
    if (n) return n;
    return this.browserList.find((j) => j.id === id) ?? null;
  };

  getJobStructuralById = (id: string): JobRecord | null => {
    return this.structuralMap.get(id) ?? this.getJobById(id);
  };

  setNativeSnapshot(jobs: JobRecord[]) {
    const prevCount = this.countSnapshot;
    const prevById = new Map(this.nativeMap);
    const nextIds = new Set<string>();
    const changedIds: string[] = [];

    this.nativeMap.clear();
    for (const incoming of jobs) {
      nextIds.add(incoming.id);
      const existing = prevById.get(incoming.id);
      const merged = existing ? mergeJobUpdate(existing, incoming) : incoming;
      this.nativeMap.set(merged.id, merged);
      this.structuralMap.set(merged.id, merged);
      changedIds.push(merged.id);
    }
    for (const oldId of prevById.keys()) {
      if (!nextIds.has(oldId)) {
        this.structuralMap.delete(oldId);
        changedIds.push(oldId);
      }
    }

    this.rebuildSnapshots();
    this.notifyGlobal(this.countSnapshot !== prevCount);
    for (const id of changedIds) this.notifyJob(id, true);
  }

  /** Returns true when status or finishedAt changed (so hydration cache should invalidate). */
  upsertNativeJob(incoming: JobRecord): boolean {
    const prevCount = this.countSnapshot;
    const existing = this.nativeMap.get(incoming.id);
    const stateChanged =
      !existing || existing.status !== incoming.status || existing.finishedAt !== incoming.finishedAt;
    const merged = existing ? mergeJobUpdate(existing, incoming) : incoming;
    this.nativeMap.set(merged.id, merged);
    this.structuralMap.set(merged.id, merged);
    this.rebuildSnapshots();
    this.notifyGlobal(this.countSnapshot !== prevCount);
    this.notifyJob(merged.id, true);
    return stateChanged;
  }

  /**
   * High-frequency live tick update: patches only status/progressText/outputLog on one job.
   * Does NOT notify structural subscribers (App), so App performs 0 commits during runs.
   */
  patchNativeProgress(ev: JobProgressEvent) {
    const cur = this.nativeMap.get(ev.id);
    if (!cur) return;
    const statusChanged = cur.status !== ev.status;
    const updated: JobRecord = {
      ...cur,
      status: ev.status,
      progressText: ev.progressText,
      outputLog: ev.logTail || cur.outputLog,
    };
    this.nativeMap.set(ev.id, updated);
    if (statusChanged) {
      this.structuralMap.set(ev.id, updated);
    }
    this.rebuildSnapshots();
    this.notifyGlobal(false);
    this.notifyJob(ev.id, statusChanged);
  }

  replaceNativeJob(fullJob: JobRecord) {
    const prevCount = this.countSnapshot;
    this.nativeMap.set(fullJob.id, fullJob);
    this.structuralMap.set(fullJob.id, fullJob);
    this.rebuildSnapshots();
    this.notifyGlobal(this.countSnapshot !== prevCount);
    this.notifyJob(fullJob.id, true);
  }

  updateNativeJobFields(id: string, patch: Partial<JobRecord>) {
    const cur = this.nativeMap.get(id);
    if (!cur) return;
    const updated = { ...cur, ...patch };
    this.nativeMap.set(id, updated);
    this.structuralMap.set(id, updated);
    this.rebuildSnapshots();
    this.notifyGlobal(false);
    this.notifyJob(id, true);
  }

  removeNativeJob(id: string) {
    if (!this.nativeMap.delete(id)) return;
    this.structuralMap.delete(id);
    this.rebuildSnapshots();
    this.notifyGlobal(true);
    this.notifyJob(id, true);
  }

  addBrowserJob(job: JobRecord) {
    this.browserList = [job, ...this.browserList];
    this.structuralMap.set(job.id, job);
    saveBrowserJobs(this.browserList);
    this.rebuildSnapshots();
    this.notifyGlobal(true);
    this.notifyJob(job.id, true);
  }

  removeBrowserJob(id: string) {
    const next = this.browserList.filter((j) => j.id !== id);
    if (next.length === this.browserList.length) return;
    this.browserList = next;
    this.structuralMap.delete(id);
    saveBrowserJobs(this.browserList);
    this.rebuildSnapshots();
    this.notifyGlobal(true);
    this.notifyJob(id, true);
  }

  updateBrowserJobMeta(id: string, patch: { name?: string; notes?: string; folder?: string }) {
    let updated: JobRecord | null = null;
    this.browserList = this.browserList.map((j) => {
      if (j.id !== id) return j;
      updated = { ...j, ...patch };
      return updated;
    });
    if (!updated) return;
    this.structuralMap.set(id, updated);
    saveBrowserJobs(this.browserList);
    this.rebuildSnapshots();
    this.notifyGlobal(false);
    this.notifyJob(id, true);
  }
}

export const jobStore = new JobStore();

export function useAllJobs(): JobRecord[] {
  return useSyncExternalStore(jobStore.subscribe, jobStore.getAllJobsSnapshot);
}

export function useJobCount(): number {
  return useSyncExternalStore(jobStore.subscribeCount, jobStore.getJobCountSnapshot);
}

export function useHasCompletedJob(): boolean {
  return useSyncExternalStore(jobStore.subscribe, jobStore.getHasCompletedSnapshot);
}

/** Subscribes to a single job (including live progress ticks). */
export function useActiveJob(id: string | null): JobRecord | null {
  const subscribe = useCallback((cb: Listener) => (id ? jobStore.subscribeJob(id, cb) : () => {}), [id]);
  const getSnap = useCallback(() => (id ? jobStore.getJobById(id) : null), [id]);
  return useSyncExternalStore(subscribe, getSnap);
}

/** Subscribes to structural changes of a single job (ignores high-frequency progress ticks). */
export function useActiveJobStructural(id: string | null): JobRecord | null {
  const subscribe = useCallback((cb: Listener) => (id ? jobStore.subscribeJobStructural(id, cb) : () => {}), [id]);
  const getSnap = useCallback(() => (id ? jobStore.getJobStructuralById(id) : null), [id]);
  return useSyncExternalStore(subscribe, getSnap);
}
