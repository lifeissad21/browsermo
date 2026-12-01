import React, { useCallback, useDeferredValue, useMemo, useState } from 'react';
import type { JobRecord } from '../../shared/types';
import { computeFormula } from '../chemistry/formats';
import { useAllJobs, useHasCompletedJob } from '../services/jobStore';

function formatShortTime(iso: string): string {
  try {
    const d = new Date(iso);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    return sameDay
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

interface JobRowProps {
  job: JobRecord;
  active: boolean;
  onSelect: (id: string) => void;
  onDragStart: (id: string) => void;
  onDragEnd: () => void;
  onMoveFolder: (job: JobRecord) => void;
  onDelete: (job: JobRecord) => void;
}

/** Memoised row: during a running job only the active running row re-renders on progress ticks. */
export const JobRow = React.memo<JobRowProps>(function JobRow({
  job: j,
  active,
  onSelect,
  onDragStart,
  onDragEnd,
  onMoveFolder,
  onDelete,
}) {
  return (
    <div
      draggable
      onDragStart={(e) => {
        onDragStart(j.id);
        e.dataTransfer.setData('text/plain', j.id);
      }}
      onDragEnd={onDragEnd}
      className={`job-row ${active ? 'active' : ''}`}
      title={`${j.name}\n${j.configSummary} · ${j.status}`}
      onClick={() => onSelect(j.id)}
    >
      <div className="job-row-top">
        <span className={`status-dot status-dot-${j.status}`} title={j.status} />
        <span className="job-row-title">{j.name}</span>
        <span className="job-row-time">{formatShortTime(j.createdAt)}</span>
        <button
          type="button"
          className="job-del-btn"
          title="Move to folder…"
          aria-label={`Move ${j.name} to folder`}
          onClick={(e) => {
            e.stopPropagation();
            onMoveFolder(j);
          }}
        >
          📁
        </button>
        <button
          type="button"
          className="job-del-btn"
          title="Delete job"
          aria-label={`Delete ${j.name}`}
          onClick={(e) => {
            e.stopPropagation();
            onDelete(j);
          }}
        >
          ×
        </button>
      </div>
      <div className="job-row-sub">
        <span className="job-row-cfg">
          {j.status === 'running' && j.progressText ? j.progressText : j.configSummary}
        </span>
        <span className="job-row-metric">
          {j.results?.dipoleDebye ? `μ ${j.results.dipoleDebye.total.toFixed(2)}D` : j.engine.toUpperCase()}
        </span>
      </div>
    </div>
  );
});

export interface JobListPaneProps {
  activeJobId: string | null;
  bridgeOnline: boolean;
  onSelectJob: (id: string) => void;
  onDeleteJob: (job: JobRecord) => void;
  onUpdateJobMeta: (jobId: string, patch: { name?: string; notes?: string; folder?: string }) => void | Promise<void>;
  onOpenCompare: () => void;
  onOpenImportOutput: () => void;
}

export const JobListPane = React.memo<JobListPaneProps>(function JobListPane({
  activeJobId,
  bridgeOnline,
  onSelectJob,
  onDeleteJob,
  onUpdateJobMeta,
  onOpenCompare,
  onOpenImportOutput,
}) {
  const allJobs = useAllJobs();
  const hasCompletedJob = useHasCompletedJob();
  const [jobSearch, setJobSearch] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [dragJobId, setDragJobId] = useState<string | null>(null);

  const deferredJobSearch = useDeferredValue(jobSearch);
  const filteredJobs = useMemo(() => {
    const q = deferredJobSearch.trim().toLowerCase();
    if (!q) return allJobs;
    return allJobs.filter((j) => {
      const formulaStr = (
        j.formula ?? (j.inputMolecule?.atoms?.length ? computeFormula(j.inputMolecule.atoms) : '')
      ).toLowerCase();
      return (
        j.name.toLowerCase().includes(q) ||
        j.engine.toLowerCase().includes(q) ||
        j.task.toLowerCase().includes(q) ||
        j.status.toLowerCase().includes(q) ||
        j.configSummary.toLowerCase().includes(q) ||
        j.id.toLowerCase().includes(q) ||
        formulaStr.includes(q) ||
        (j.notes ?? '').toLowerCase().includes(q)
      );
    });
  }, [allJobs, deferredJobSearch]);

  const groupedJobs = useMemo(() => {
    const map = new Map<string, JobRecord[]>();
    for (const j of filteredJobs) {
      const key = (j.folder ?? '').trim();
      const arr = map.get(key);
      if (arr) arr.push(j);
      else map.set(key, [j]);
    }
    const named = [...map.entries()]
      .filter(([k]) => k !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    const unfiled = map.get('') ?? [];
    const groups: { folder: string; label: string; jobs: JobRecord[] }[] = [];
    for (const [f, list] of named) groups.push({ folder: f, label: f, jobs: list });
    if (unfiled.length > 0 || groups.length > 0) {
      groups.push({ folder: '', label: 'Unfiled', jobs: unfiled });
    }
    return groups;
  }, [filteredJobs]);

  const handleDragStart = useCallback((id: string) => setDragJobId(id), []);
  const handleDragEnd = useCallback(() => setDragJobId(null), []);
  const handleMoveFolder = useCallback(
    (j: JobRecord) => {
      const nextFolder = window.prompt('Move job to folder (blank for Unfiled):', j.folder ?? '');
      if (nextFolder !== null) {
        void onUpdateJobMeta(j.id, { folder: nextFolder.trim() });
      }
    },
    [onUpdateJobMeta],
  );

  return (
    <div className="pane-jobs-wrap">
      <div className="job-search-bar">
        <div className="job-search-wrap">
          <svg className="job-search-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path
              fill="currentColor"
              d="M11.742 10.344a6.5 6.5 0 1 0-1.397 1.398h-.001l3.85 3.85a1 1 0 0 0 1.415-1.414l-3.85-3.85zm-5.242.656a5 5 0 1 1 0-10 5 5 0 0 1 0 10z"
            />
          </svg>
          <input
            className="job-search-input"
            type="search"
            value={jobSearch}
            onChange={(e) => setJobSearch(e.target.value)}
            placeholder="Filter jobs"
            aria-label="Filter jobs"
          />
          {jobSearch && (
            <button
              type="button"
              className="job-search-clear"
              title="Clear search"
              onClick={() => setJobSearch('')}
            >
              ×
            </button>
          )}
        </div>
        <button
          className="btn btn-ghost btn-xs"
          title="Compare completed jobs and calculate reaction energies"
          disabled={!hasCompletedJob}
          onClick={onOpenCompare}
        >
          Compare…
        </button>
        {bridgeOnline && (
          <button
            className="btn btn-ghost btn-xs"
            title="Import engine output file"
            onClick={onOpenImportOutput}
          >
            Import
          </button>
        )}
      </div>

      {jobSearch.trim() && (
        <div className="job-search-meta">
          Showing {filteredJobs.length} of {allJobs.length} jobs
        </div>
      )}

      <div className="pane-scroll pane-scroll-tight">
        {allJobs.length === 0 ? (
          <div className="empty-state">No jobs yet.</div>
        ) : filteredJobs.length === 0 ? (
          <div className="empty-state">No jobs match “{jobSearch}”.</div>
        ) : (
          <div className="job-list">
            {groupedJobs.map((group) => {
              const showHeader = groupedJobs.length > 1 || group.folder !== '';
              const isCollapsed = Boolean(collapsedFolders[group.folder]);
              return (
                <div key={group.folder || '__unfiled__'} className="job-folder-group">
                  {showHeader && (
                    <div
                      className="job-folder-header"
                      onClick={() =>
                        setCollapsedFolders((prev) => ({ ...prev, [group.folder]: !prev[group.folder] }))
                      }
                      onDragOver={(e) => {
                        if (!dragJobId) return;
                        e.preventDefault();
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const jid = e.dataTransfer.getData('text/plain') || dragJobId;
                        setDragJobId(null);
                        if (jid) void onUpdateJobMeta(jid, { folder: group.folder });
                      }}
                    >
                      <span>{isCollapsed ? '▸' : '▾'} {group.label}</span>
                      <span className="muted">{group.jobs.length}</span>
                    </div>
                  )}
                  {!isCollapsed &&
                    group.jobs.map((j) => (
                      <JobRow
                        key={j.id}
                        job={j}
                        active={activeJobId === j.id}
                        onSelect={onSelectJob}
                        onDragStart={handleDragStart}
                        onDragEnd={handleDragEnd}
                        onMoveFolder={handleMoveFolder}
                        onDelete={onDeleteJob}
                      />
                    ))}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
