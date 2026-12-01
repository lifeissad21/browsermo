import React, { useEffect } from 'react';
import { FREE_ENGINES, InstallerSteps } from './InstallerSteps';

const SEEN_KEY = 'browsermo_engine_setup_seen_v1';

/** Whether the first-visit engine setup popup has already been shown in this browser. */
export function engineSetupSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return true; // storage blocked: don't nag on every load
  }
}

export function markEngineSetupSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    // ignore
  }
}

/**
 * Explains how to get the native engines: shown on the first visit when no bridge is
 * running, and whenever the user reaches for an engine while offline.
 */
export function EngineSetupModal({
  bridgeOnline,
  onClose,
  onSkip,
}: {
  bridgeOnline: boolean;
  onClose: () => void;
  /** Carry on with the in-browser RDKit engine only. */
  onSkip: () => void;
}) {
  // The page polls for the bridge; once it answers there's nothing left to do here.
  useEffect(() => {
    if (!bridgeOnline) return;
    const t = window.setTimeout(onClose, 1500);
    return () => window.clearTimeout(t);
  }, [bridgeOnline, onClose]);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card engine-setup"
        role="dialog"
        aria-labelledby="engine-setup-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="engine-setup-title">Set up calculation engines</h2>
        <p className="muted-note">
          Building molecules and RDKit force fields work right here in your browser. To run quantum chemistry, install
          the free engines ({FREE_ENGINES}) on this computer once.
        </p>
        <InstallerSteps />
        <p className={bridgeOnline ? 'engine-setup-status text-ok' : 'engine-setup-status'}>
          {bridgeOnline
            ? '✓ Connected to your engines.'
            : 'Waiting for the engines to start… this page connects by itself once they do.'}
        </p>
        <div className="row-gap modal-actions">
          {bridgeOnline ? (
            <button className="btn btn-primary btn-sm" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <span className="engine-setup-skip-note">
                You can set this up later from <strong>Set up engines…</strong> under the Engine picker.
              </span>
              <button className="btn btn-ghost btn-sm" onClick={onSkip}>
                Skip, use RDKit only
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
