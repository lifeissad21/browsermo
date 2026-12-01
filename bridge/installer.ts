import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { EngineId, InstallStatus } from '../shared/types.js';
import { ENGINE_SPECS, getPreferredChemEnvPath, isPackageInManagedEnv } from './discovery.js';

type InstallListener = (status: InstallStatus) => void;

function findPackageManager(): { cmd: string; kind: 'micromamba' | 'mamba' | 'conda' } | undefined {
  const candidates: [string, 'micromamba' | 'mamba' | 'conda'][] = [
    ['/opt/homebrew/bin/micromamba', 'micromamba'],
    ['/usr/local/bin/micromamba', 'micromamba'],
    ['/opt/homebrew/bin/mamba', 'mamba'],
    ['/opt/homebrew/bin/conda', 'conda'],
    ['micromamba', 'micromamba'],
    ['mamba', 'mamba'],
    ['conda', 'conda'],
  ];
  const envDirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);

  for (const [cmd, kind] of candidates) {
    if (cmd.includes(path.sep)) {
      if (fs.existsSync(cmd)) return { cmd, kind };
    } else {
      for (const dir of envDirs) {
        const full = path.join(dir, cmd);
        if (fs.existsSync(full)) return { cmd: full, kind };
      }
    }
  }
  return undefined;
}

export class EngineInstaller {
  private status: InstallStatus = { installing: false, log: '' };
  private readonly listeners = new Set<InstallListener>();

  getStatus(): InstallStatus {
    return this.status;
  }

  subscribe(listener: InstallListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit() {
    for (const l of this.listeners) l(this.status);
  }

  startInstall(engineId: EngineId): InstallStatus {
    if (this.status.installing) {
      throw new Error(`Already installing ${this.status.engineId}. Wait for it to finish.`);
    }

    const spec = ENGINE_SPECS.find((s) => s.id === engineId);
    if (!spec || !spec.installable || !spec.condaPackage) {
      throw new Error(`Engine "${engineId}" cannot be auto-installed (commercial/manual install).`);
    }

    const pm = findPackageManager();
    if (!pm) {
      throw new Error(
        'No micromamba, mamba, or conda found on this machine. Run `scripts/install-local.sh` to bootstrap micromamba + engines.',
      );
    }

    const envPath = getPreferredChemEnvPath();
    const envExists = fs.existsSync(path.join(envPath, 'conda-meta'));
    const packages = envExists ? [spec.condaPackage] : ['python=3.12', spec.condaPackage];
    // --override-channels: ignore channels from the user's ~/.condarc (often Anaconda's
    // commercially licensed defaults); every engine we install comes from conda-forge.
    const args = [
      envExists ? 'install' : 'create',
      '-y',
      '-p',
      envPath,
      '--override-channels',
      '-c',
      'conda-forge',
      ...packages,
    ];

    return this.run(engineId, 'install', pm.cmd, args);
  }

  /**
   * Remove an engine that BrowserMO installed. Only touches BrowserMO's own conda env,
   * never a copy of the engine the user installed some other way.
   */
  startUninstall(engineId: EngineId): InstallStatus {
    if (this.status.installing) {
      throw new Error(`Busy with ${this.status.engineId}. Wait for it to finish.`);
    }
    const spec = ENGINE_SPECS.find((s) => s.id === engineId);
    if (!spec || !spec.condaPackage) {
      throw new Error(`Engine "${engineId}" was not installed by BrowserMO, so it can't be removed here.`);
    }
    if (!isPackageInManagedEnv(spec.condaPackage)) {
      throw new Error(`${spec.name} isn't in BrowserMO's engine environment. Remove it with the tool you installed it with.`);
    }
    const pm = findPackageManager();
    if (!pm) throw new Error('No micromamba, mamba, or conda found on this machine.');
    const envPath = getPreferredChemEnvPath();
    return this.run(engineId, 'uninstall', pm.cmd, ['remove', '-y', '-p', envPath, spec.condaPackage]);
  }

  private run(engineId: EngineId, action: 'install' | 'uninstall', cmd: string, args: string[]): InstallStatus {
    this.status = {
      installing: true,
      action,
      engineId,
      log: `$ ${cmd} ${args.join(' ')}\n`,
      success: undefined,
      error: undefined,
    };
    this.emit();

    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });

    // Package managers print a lot; push log updates at most ~4x/second instead of per chunk
    let emitTimer: NodeJS.Timeout | undefined;
    const flushLog = () => {
      emitTimer = undefined;
      this.emit();
    };
    const onData = (chunk: Buffer) => {
      this.status = {
        ...this.status,
        log: (this.status.log + chunk.toString('utf8')).slice(-60_000),
      };
      if (!emitTimer) emitTimer = setTimeout(flushLog, 250);
    };
    const stopLogTimer = () => {
      if (emitTimer) clearTimeout(emitTimer);
      emitTimer = undefined;
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    child.on('error', (err) => {
      stopLogTimer();
      this.status = {
        installing: false,
        action,
        engineId,
        log: `${this.status.log}\nError: ${err.message}\n`,
        success: false,
        error: err.message,
      };
      this.emit();
    });

    child.on('close', (code) => {
      stopLogTimer();
      const ok = code === 0;
      this.status = {
        installing: false,
        action,
        engineId,
        log: `${this.status.log}\n${ok ? (action === 'uninstall' ? 'Removal complete.' : 'Installation complete.') : `Package manager exited with code ${code}.`}\n`,
        success: ok,
        error: ok ? undefined : `Package manager exited with code ${code}`,
      };
      this.emit();
    });

    return this.status;
  }
}
