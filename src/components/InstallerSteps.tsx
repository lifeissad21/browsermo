import React, { useState } from 'react';
import { getInstallerDownloadUrl, getInstallerRunCommand } from '../services/bridgeClient';

/** Restarts a bridge set up by the installer (it writes this launcher). */
export const START_BRIDGE_CMD = 'bash ~/.browsermo/start-bridge.sh';

export const FREE_ENGINES = 'PSI4, xTB, MOPAC, NWChem, Quantum ESPRESSO, ASE and Open Babel';

const IS_MAC = (() => {
  if (typeof navigator === 'undefined') return false;
  const uaPlatform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform;
  return /mac/i.test(uaPlatform || navigator.platform || navigator.userAgent);
})();

/** A terminal command with a Copy button. */
export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copy-cmd">
      <code className="inline-cmd">{command}</code>
      <button
        className="btn btn-ghost btn-xs"
        onClick={() => {
          navigator.clipboard?.writeText(command).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => {},
          );
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

/**
 * Download → run → (already installed? start it). Shared by the first-visit popup and
 * Settings so the instructions never drift apart.
 */
export function InstallerSteps() {
  return (
    <div className="installer-steps">
      <div>
        <a className="btn btn-primary btn-sm" href={getInstallerDownloadUrl()} download="install-browsermo.sh">
          Download installer
        </a>
      </div>
      <div className="setting-desc">
        {IS_MAC
          ? 'On macOS, double-clicking the file opens it in a text editor (often Xcode) instead of running it. Run it from Terminal:'
          : 'Then run it from a terminal:'}
        <CopyCommand command={getInstallerRunCommand()} />
      </div>
      <div className="setting-desc">
        <strong>Already installed?</strong> Start the engines again with:
        <CopyCommand command={START_BRIDGE_CMD} />
      </div>
    </div>
  );
}
