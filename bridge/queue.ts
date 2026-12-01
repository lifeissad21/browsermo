import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import os from 'node:os';
import path from 'node:path';
import type {
  BridgeConfig,
  CalculationTask,
  CubeMetadata,
  EngineId,
  JobProgressEvent,
  JobRecord,
  JobRequest,
  JobResultCounts,
  Molecule,
  ParsedResults,
} from '../shared/types.js';
import { computeFormula } from '../src/chemistry/formats.js';
import { getEngineExecutable, getEngineExecutableAsync, type CustomEnginePaths } from './discovery.js';
import { generateEngineInput, parseEngineOutput, prepareEngineRun } from './engines/registry.js';
import { parseOutputInWorker } from './parseWorkerClient.js';
import { computeCondensedFukui, labelCubeFilename, subtractCubeFiles } from './fukui.js';
import { createZip, readZip, type ZipEntry } from './zip.js';

export type QueueEvent = { type: 'job'; job: JobRecord } | JobProgressEvent;
type JobEventListener = (event: QueueEvent) => void;

const DISK_RESCAN_INTERVAL_MS = 10 * 60_000;

const RX_PSI4_OPT = /Optimization step\s+(\d+)/gi;
const RX_PSI4_SCF = /@(?:DF-)?[RU]?[KH][SF]\s+iter\s+(\d+):\s+([-0-9.]+)/g;
const RX_XTB_CYCLE = /cycle\s+(\d+)(?:[^\n]*?([-0-9]+\.[0-9]+))?/gi;
const RX_ORCA_OPT = /GEOMETRY OPTIMIZATION CYCLE\s+(\d+)/gi;
const RX_GAUSS_STEP = /Step number\s+(\d+)\s+out of\s+(?:a maximum of\s+)?(\d+)/gi;

function lastMatch(rx: RegExp, text: string): RegExpExecArray | null {
  rx.lastIndex = 0;
  let last: RegExpExecArray | null = null;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(text)) !== null) last = m;
  return last;
}

/** Extracts a concise live progress line from the tail (~8 KB) of a running job's log. */
export function extractLiveProgress(engine: EngineId, logTail: string, prevProgress?: string): string | undefined {
  if (!logTail) return prevProgress;
  const tail = logTail.length > 8192 ? logTail.slice(-8192) : logTail;

  if (engine === 'psi4') {
    const lastOpt = lastMatch(RX_PSI4_OPT, tail);
    const lastScf = lastMatch(RX_PSI4_SCF, tail);
    if (lastOpt && (!lastScf || lastOpt.index > lastScf.index)) {
      return `Optimization step ${lastOpt[1]}`;
    }
    if (lastScf) {
      const prefix = lastOpt ? `Opt step ${lastOpt[1]} · ` : '';
      return `${prefix}SCF iter ${lastScf[1]}: E = ${lastScf[2]} Eh`;
    }
  } else if (engine === 'xtb') {
    const lastCycle = lastMatch(RX_XTB_CYCLE, tail);
    if (lastCycle) {
      return lastCycle[2] ? `Cycle ${lastCycle[1]}: E = ${lastCycle[2]}` : `Cycle ${lastCycle[1]}`;
    }
  } else if (engine === 'orca') {
    const lastOpt = lastMatch(RX_ORCA_OPT, tail);
    if (lastOpt) return `Geometry optimization cycle ${lastOpt[1]}`;
  } else if (engine === 'gaussian') {
    const lastStep = lastMatch(RX_GAUSS_STEP, tail);
    if (lastStep) return `Step ${lastStep[1]} of ${lastStep[2]}`;
  }

  if (prevProgress) return prevProgress;

  // Backward newline scan: zero array allocation compared to tail.split(/\r?\n/)
  let end = tail.length;
  while (end > 0) {
    const nl = tail.lastIndexOf('\n', end - 1);
    const line = tail.slice(nl + 1, end).trim();
    if (line) return line.slice(0, 120);
    if (nl === -1) break;
    end = nl;
  }
  return undefined;
}

async function sumDirectoryBytesAsync(dir: string): Promise<number> {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += await sumDirectoryBytesAsync(full);
      else if (entry.isFile()) total += (await fs.promises.stat(full)).size;
    } catch {
      // Ignore files removed concurrently
    }
  }
  return total;
}

/** Reads only the final `maxBytes` of a file so multi-MB outputs are never loaded into RAM on close. */
async function readFileTail(filePath: string, maxBytes: number): Promise<string> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return '';
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, st.size - len);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await fh.close();
  }
}

function inferImportedTask(results: ParsedResults): CalculationTask {
  if (results.md && results.md.frames.length > 0) return 'md';
  if (results.ircPath && results.ircPath.length > 0) return 'irc';
  if (results.scan && results.scan.points.length > 0) return 'scan';
  if (results.excitedStates && results.excitedStates.length > 0) return 'excited';
  if (results.nmrShieldings && results.nmrShieldings.length > 0) return 'nmr';
  if (results.normalModes && results.normalModes.length > 0) {
    return results.trajectory && results.trajectory.length > 1 ? 'opt_freq' : 'frequencies';
  }
  if (results.trajectory && results.trajectory.length > 1) return 'optimize';
  return 'energy';
}

export class NativeJobQueue {
  private readonly jobsRoot: string;
  private readonly configPath: string;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly queue: string[] = [];
  private readonly activeProcesses = new Map<string, ChildProcess>();
  private readonly listeners = new Set<JobEventListener>();
  /** Byte size of each job's raw.log on disk, so list/SSE payloads don't stat files per job. */
  private readonly rawLogBytes = new Map<string, number>();
  /** Per-job serialized async write chain so persistJob writes never land out of order. */
  private readonly persistChains = new Map<string, Promise<void>>();
  /** Last scanned log offset per running job for incremental live progress extraction. */
  private readonly progressOffsets = new Map<string, number>();
  private runningCount = 0;
  private maxConcurrent = 1;
  private allowedOrigins: string[] = [];
  private jobsDiskBytes = 0;
  private configFileBytes = 0;
  public customPaths: CustomEnginePaths = {};
  public readonly ready: Promise<void>;

  constructor(jobsRoot: string, opts?: { asyncLoad?: boolean }) {
    this.jobsRoot = jobsRoot;
    this.configPath = path.join(this.jobsRoot, 'bridge-config.json');
    fs.mkdirSync(this.jobsRoot, { recursive: true });
    this.loadConfig();
    if (opts?.asyncLoad) {
      this.ready = this.loadPersistedJobsAsync(16).then(() => this.refreshDiskBytesAsync());
    } else {
      this.loadPersistedJobs();
      this.ready = this.refreshDiskBytesAsync();
    }
    // Periodic async rescan every 10 minutes to correct any incremental disk-usage drift
    setInterval(() => {
      void this.refreshDiskBytesAsync();
    }, DISK_RESCAN_INTERVAL_MS).unref();
  }

  private async refreshDiskBytesAsync(): Promise<void> {
    this.jobsDiskBytes = await sumDirectoryBytesAsync(this.jobsRoot);
  }

  private loadConfig() {
    try {
      if (!fs.existsSync(this.configPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as Partial<BridgeConfig>;
      if (typeof raw.maxConcurrent === 'number' && Number.isInteger(raw.maxConcurrent) && raw.maxConcurrent >= 1 && raw.maxConcurrent <= 8) {
        this.maxConcurrent = raw.maxConcurrent;
      }
      if (raw.customPaths && typeof raw.customPaths === 'object') {
        this.customPaths = { ...(raw.customPaths as CustomEnginePaths) };
      }
      if (Array.isArray(raw.allowedOrigins)) {
        this.allowedOrigins = raw.allowedOrigins.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
      }
    } catch {
      // Fall back to defaults on corrupt config file
    }
  }

  private saveConfig() {
    try {
      const payload = {
        maxConcurrent: this.maxConcurrent,
        customPaths: this.customPaths,
        allowedOrigins: this.allowedOrigins,
      };
      const text = JSON.stringify(payload, null, 2);
      fs.writeFileSync(this.configPath, text, 'utf8');
      const nextBytes = Buffer.byteLength(text, 'utf8');
      this.jobsDiskBytes = Math.max(0, this.jobsDiskBytes - this.configFileBytes + nextBytes);
      this.configFileBytes = nextBytes;
    } catch {
      // Ignore write failures
    }
  }

  getAllowedOrigins(): string[] {
    return this.allowedOrigins;
  }

  getJobsDiskBytes(): number {
    return this.jobsDiskBytes;
  }

  getConfig(): BridgeConfig {
    return {
      maxConcurrent: this.maxConcurrent,
      customPaths: { ...this.customPaths },
      allowedOrigins: [...this.allowedOrigins],
      jobsDiskBytes: this.getJobsDiskBytes(),
    };
  }

  updateConfig(
    patch: Partial<Pick<BridgeConfig, 'maxConcurrent' | 'customPaths' | 'allowedOrigins'>>,
  ): BridgeConfig {
    if (patch.maxConcurrent !== undefined) {
      if (!Number.isInteger(patch.maxConcurrent) || patch.maxConcurrent < 1 || patch.maxConcurrent > 8) {
        throw new Error('maxConcurrent must be an integer between 1 and 8.');
      }
      this.maxConcurrent = patch.maxConcurrent;
    }
    if (patch.customPaths !== undefined) {
      this.customPaths = { ...this.customPaths, ...(patch.customPaths as CustomEnginePaths) };
    }
    if (patch.allowedOrigins !== undefined) {
      if (!Array.isArray(patch.allowedOrigins)) {
        throw new Error('allowedOrigins must be an array of origin strings.');
      }
      this.allowedOrigins = patch.allowedOrigins
        .map((s) => (typeof s === 'string' ? s.trim() : ''))
        .filter(Boolean);
    }
    this.saveConfig();
    this.pump();
    return this.getConfig();
  }

  subscribe(listener: JobEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private ensureFormula(job: JobRecord): string {
    if (job.formula) return job.formula;
    const atoms =
      job.results?.finalMolecule?.atoms.length ? job.results.finalMolecule.atoms : job.inputMolecule?.atoms;
    const f = atoms && atoms.length > 0 ? computeFormula(atoms) : '';
    if (f) job.formula = f;
    return f;
  }

  private toSummary(job: JobRecord): JobRecord {
    const formula = this.ensureFormula(job);
    let summaryResults: ParsedResults | undefined;
    let resultCounts: JobResultCounts | undefined = job.resultCounts;
    if (job.results) {
      const r = job.results;
      summaryResults = {
        normalTermination: r.normalTermination,
        ...(r.engineVersion !== undefined ? { engineVersion: r.engineVersion } : {}),
        ...(r.method !== undefined ? { method: r.method } : {}),
        ...(r.basis !== undefined ? { basis: r.basis } : {}),
        ...(r.pointGroup !== undefined ? { pointGroup: r.pointGroup } : {}),
        ...(r.cpuTimeSec !== undefined ? { cpuTimeSec: r.cpuTimeSec } : {}),
        ...(r.wallTimeSec !== undefined ? { wallTimeSec: r.wallTimeSec } : {}),
        energies: r.energies,
        ...(r.dipoleDebye !== undefined ? { dipoleDebye: r.dipoleDebye } : {}),
        ...(r.imaginaryCount !== undefined ? { imaginaryCount: r.imaginaryCount } : {}),
        ...(r.thermochemistry !== undefined ? { thermochemistry: r.thermochemistry } : {}),
        ...(r.rotationalConstantsGHz !== undefined ? { rotationalConstantsGHz: r.rotationalConstantsGHz } : {}),
        ...(r.cubes !== undefined ? { cubes: r.cubes } : {}),
        ...(r.errorMessage !== undefined ? { errorMessage: r.errorMessage } : {}),
      };
      resultCounts = {
        ...(r.normalModes?.length ? { modes: r.normalModes.length } : {}),
        ...(r.trajectory?.length ? { trajectory: r.trajectory.length } : {}),
        ...(r.excitedStates?.length ? { excited: r.excitedStates.length } : {}),
        ...(r.nmrShieldings?.length ? { nmr: r.nmrShieldings.length } : {}),
        ...(r.scan?.points?.length ? { scan: r.scan.points.length } : {}),
        ...(r.ircPath?.length ? { irc: r.ircPath.length } : {}),
      };
    }
    const { logSource: _ls, ...rest } = job;
    const outputLog =
      job.status === 'running'
        ? job.outputLog.length > 2048
          ? job.outputLog.slice(-2048)
          : job.outputLog
        : '';
    return {
      ...rest,
      summary: true,
      formula,
      inputText: '',
      outputLog,
      inputMolecule: {
        title: job.inputMolecule?.title ?? job.name,
        charge: job.inputMolecule?.charge ?? 0,
        multiplicity: job.inputMolecule?.multiplicity ?? 1,
        atoms: [],
      },
      results: summaryResults,
      resultCounts,
    };
  }

  private emit(job: JobRecord, persist = true, writeLog = true) {
    if (job.status === 'running') {
      const prevOff = this.progressOffsets.get(job.id) ?? 0;
      const logLen = job.outputLog.length;
      const sliceStart = logLen >= prevOff ? Math.max(0, prevOff - 512) : 0;
      const chunk = sliceStart > 0 ? job.outputLog.slice(sliceStart) : job.outputLog;
      job.progressText = extractLiveProgress(job.engine, chunk, job.progressText);
      this.progressOffsets.set(job.id, logLen);
    } else {
      job.progressText = undefined;
      this.progressOffsets.delete(job.id);
    }
    if (!persist) {
      const logTail = job.outputLog.length > 4096 ? job.outputLog.slice(-4096) : job.outputLog;
      const ev: JobProgressEvent = {
        type: 'progress',
        id: job.id,
        status: job.status,
        progressText: job.progressText,
        logTail,
      };
      for (const listener of this.listeners) listener(ev);
      return;
    }
    this.ensureFormula(job);
    this.persistJob(job, writeLog);
    const ev: QueueEvent = { type: 'job', job: this.toSummary(job) };
    for (const listener of this.listeners) listener(ev);
  }

  private async loadPersistedJobsAsync(concurrency = 16): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.jobsRoot);
    } catch {
      return;
    }
    let cursor = 0;
    const worker = async () => {
      while (cursor < entries.length) {
        const entry = entries[cursor++];
        const dir = path.join(this.jobsRoot, entry);
        const metaPath = path.join(dir, 'job.json');
        try {
          const text = await fs.promises.readFile(metaPath, 'utf8');
          const parsed = JSON.parse(text) as JobRecord;
          if (parsed.status === 'running' || parsed.status === 'queued') {
            parsed.status = 'cancelled';
            parsed.finishedAt = new Date().toISOString();
          }
          if (parsed.outputLog && parsed.outputLog.length > 8192) {
            const rawLogPath = path.join(dir, 'raw.log');
            try {
              await fs.promises.access(rawLogPath);
            } catch {
              await fs.promises.writeFile(rawLogPath, parsed.outputLog, 'utf8');
            }
            parsed.outputLog = parsed.outputLog.slice(-8192);
          }
          try {
            const st = await fs.promises.stat(path.join(dir, 'raw.log'));
            this.rawLogBytes.set(parsed.id, st.size);
          } catch {
            // No raw.log for this job
          }
          this.jobs.set(parsed.id, parsed);
        } catch {
          // Skip non-job entries or corrupt records
        }
      }
    };
    const count = Math.min(concurrency, Math.max(1, entries.length));
    await Promise.all(Array.from({ length: count }, () => worker()));
  }

  private loadPersistedJobs() {
    try {
      for (const entry of fs.readdirSync(this.jobsRoot)) {
        const metaPath = path.join(this.jobsRoot, entry, 'job.json');
        if (!fs.existsSync(metaPath)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as JobRecord;
          if (parsed.status === 'running' || parsed.status === 'queued') {
            parsed.status = 'cancelled';
            parsed.finishedAt = new Date().toISOString();
          }
          // Evict large logs from RAM on load (kept in raw.log on disk)
          if (parsed.outputLog && parsed.outputLog.length > 8192) {
            const rawLogPath = path.join(this.jobsRoot, entry, 'raw.log');
            if (!fs.existsSync(rawLogPath)) {
              fs.writeFileSync(rawLogPath, parsed.outputLog, 'utf8');
            }
            parsed.outputLog = parsed.outputLog.slice(-8192);
          }
          try {
            this.rawLogBytes.set(parsed.id, fs.statSync(path.join(this.jobsRoot, entry, 'raw.log')).size);
          } catch {
            // No raw.log for this job
          }
          this.jobs.set(parsed.id, parsed);
        } catch {
          // Skip corrupt record
        }
      }
    } catch {
      // Ignore
    }
  }

  private persistJob(job: JobRecord, writeLog = true, extraRawLog?: string) {
    if (!job.workDir) return;
    const workDir = job.workDir;
    const jobId = job.id;
    // Snapshot strings immediately so subsequent RAM trimming never races with async writes
    const rawLogToWrite =
      extraRawLog !== undefined
        ? extraRawLog
        : writeLog && !job.logSource && job.outputLog
          ? job.outputLog
          : undefined;
    const compact: JobRecord = {
      ...job,
      outputLog: job.outputLog.length > 8192 ? job.outputLog.slice(-8192) : job.outputLog,
    };
    const metaJson = JSON.stringify(compact);
    if (rawLogToWrite !== undefined) {
      const prevRaw = this.rawLogBytes.get(jobId) ?? 0;
      const nextRaw = Buffer.byteLength(rawLogToWrite, 'utf8');
      this.rawLogBytes.set(jobId, nextRaw);
      this.jobsDiskBytes = Math.max(0, this.jobsDiskBytes - prevRaw + nextRaw);
    }

    const prevChain = this.persistChains.get(jobId) ?? Promise.resolve();
    const nextChain = prevChain
      .then(async () => {
        if (rawLogToWrite !== undefined) {
          await fs.promises.writeFile(path.join(workDir, 'raw.log'), rawLogToWrite, 'utf8');
        }
        await fs.promises.writeFile(path.join(workDir, 'job.json'), metaJson, 'utf8');
      })
      .catch(() => {
        // Ignore write failures (e.g. job deleted concurrently)
      });
    this.persistChains.set(jobId, nextChain);
  }

  /** True if a job for this engine is queued or running. */
  hasActiveJobFor(engine: EngineId): boolean {
    for (const job of this.jobs.values()) {
      if (job.engine === engine && (job.status === 'running' || job.status === 'queued')) return true;
    }
    return false;
  }

  listJobs(): JobRecord[] {
    return [...this.jobs.values()]
      // ISO-8601 timestamps sort lexicographically
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map((j) => this.toSummary(j));
  }

  /** Full job record including the complete log, read from disk without blocking the event loop. */
  async getJob(id: string): Promise<JobRecord | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    const pendingWrite = this.persistChains.get(id);
    if (pendingWrite) await pendingWrite;
    const formula = this.ensureFormula(job);
    const { logSource, ...clean } = job;
    if (job.workDir && logSource) {
      try {
        const mainText = await fs.promises.readFile(path.join(job.workDir, logSource.file), 'utf8');
        if (logSource.extra) {
          try {
            const extraText = await fs.promises.readFile(path.join(job.workDir, logSource.extra), 'utf8');
            const outputLog = extraText.trim()
              ? `${mainText}\n\n--- Process Output ---\n${extraText}`
              : mainText;
            return { ...clean, formula, summary: false, outputLog };
          } catch {
            // Extra file absent; return main output file
          }
        }
        return { ...clean, formula, summary: false, outputLog: mainText };
      } catch {
        // Fall through to raw.log / in-memory tail
      }
    }
    if (job.workDir && this.rawLogBytes.has(id)) {
      try {
        return {
          ...clean,
          formula,
          summary: false,
          outputLog: await fs.promises.readFile(path.join(job.workDir, 'raw.log'), 'utf8'),
        };
      } catch {
        // fall back to the in-memory tail
      }
    }
    return { ...clean, formula, summary: false };
  }

  updateJobMeta(id: string, patch: { name?: string; notes?: string; folder?: string }): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (patch.name !== undefined) job.name = patch.name;
    if (patch.notes !== undefined) job.notes = patch.notes;
    if (patch.folder !== undefined) job.folder = patch.folder;
    this.emit(job, true, false);
    return job;
  }

  listJobFiles(jobId: string): string[] {
    const job = this.jobs.get(jobId);
    if (!job?.workDir) return [];
    try {
      return fs
        .readdirSync(job.workDir, { withFileTypes: true })
        .filter((d) => d.isFile() && !d.name.endsWith('.f32cache'))
        .map((d) => d.name);
    } catch {
      return [];
    }
  }

  /** Absolute path of a file in a job's work dir (basename only, so no path traversal), if it exists. */
  getJobFilePath(jobId: string, filename: string): string | undefined {
    const job = this.jobs.get(jobId);
    if (!job?.workDir) return undefined;
    const full = path.join(job.workDir, path.basename(filename));
    try {
      return fs.statSync(full).isFile() ? full : undefined;
    } catch {
      return undefined;
    }
  }


  importOutputFile(engine: EngineId, name: string, outputText: string): JobRecord {
    const id = `imp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const workDir = path.join(this.jobsRoot, id);
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(path.join(workDir, 'imported.out'), outputText, 'utf8');

    const dummyMol: Molecule = { title: name, atoms: [], charge: 0, multiplicity: 1 };
    const results = parseEngineOutput(engine, outputText, dummyMol, workDir);
    const now = new Date().toISOString();

    const record: JobRecord = {
      id,
      name: name || `Imported ${engine.toUpperCase()} Output`,
      engine,
      runtime: 'native-bridge',
      task: inferImportedTask(results),
      status: results.normalTermination ? 'completed' : 'failed',
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      inputMolecule: results.finalMolecule ?? dummyMol,
      inputText: '(Imported raw output file)',
      outputLog: outputText,
      results,
      workDir,
      files: ['imported.out'],
      configSummary: `Imported ${engine.toUpperCase()} output`,
    };
    this.jobs.set(id, record);
    // Sync helper (used by unit tests); HTTP server uses importOutputFileAsync instead
    fs.writeFileSync(path.join(workDir, 'raw.log'), outputText, 'utf8');
    this.rawLogBytes.set(id, Buffer.byteLength(outputText, 'utf8'));
    fs.writeFileSync(
      path.join(workDir, 'job.json'),
      JSON.stringify({ ...record, outputLog: outputText.length > 8192 ? outputText.slice(-8192) : outputText }),
      'utf8',
    );
    this.ensureFormula(record);
    const ev: QueueEvent = { type: 'job', job: this.toSummary(record) };
    for (const listener of this.listeners) listener(ev);
    return record;
  }

  async importOutputFileAsync(engine: EngineId, name: string, outputText: string): Promise<JobRecord> {
    const id = `imp-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;
    const workDir = path.join(this.jobsRoot, id);
    await fs.promises.mkdir(workDir, { recursive: true });
    const outPath = path.join(workDir, 'imported.out');
    await fs.promises.writeFile(outPath, outputText, 'utf8');
    this.jobsDiskBytes += Buffer.byteLength(outputText, 'utf8');

    const dummyMol: Molecule = { title: name, atoms: [], charge: 0, multiplicity: 1 };
    const results = await parseOutputInWorker({
      engine,
      outputPath: outPath,
      inputMolecule: dummyMol,
      workDir,
    });
    const now = new Date().toISOString();

    const record: JobRecord = {
      id,
      name: name || `Imported ${engine.toUpperCase()} Output`,
      engine,
      runtime: 'native-bridge',
      task: inferImportedTask(results),
      status: results.normalTermination ? 'completed' : 'failed',
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      inputMolecule: results.finalMolecule ?? dummyMol,
      inputText: '(Imported raw output file)',
      outputLog: outputText.length > 8192 ? outputText.slice(-8192) : outputText,
      logSource: { file: 'imported.out' },
      results,
      workDir,
      files: ['imported.out'],
      configSummary: `Imported ${engine.toUpperCase()} output`,
    };
    this.jobs.set(id, record);
    this.emit(record, true, false);
    return { ...record, outputLog: outputText, summary: false };
  }

  /** Packages every file in the job's work directory plus a complete `job.json` into a ZIP buffer. */
  async exportJob(id: string): Promise<Buffer> {
    const full = await this.getJob(id);
    if (!full) throw new Error('Job not found');
    const entries: ZipEntry[] = [];
    const seen = new Set<string>(['job.json']);
    if (full.workDir && fs.existsSync(full.workDir)) {
      for (const dirent of fs.readdirSync(full.workDir, { withFileTypes: true })) {
        const name = dirent.name;
        if (!dirent.isFile() || seen.has(name) || name.endsWith('.f32cache')) continue;
        const fullPath = path.join(full.workDir, name);
        try {
          entries.push({ name, data: await fs.promises.readFile(fullPath) });
          seen.add(name);
        } catch {
          // Skip unreadable files
        }
      }
    }
    const { summary: _s, ...exportable } = full;
    entries.unshift({
      name: 'job.json',
      data: Buffer.from(JSON.stringify(exportable, null, 2), 'utf8'),
    });
    return createZip(entries);
  }

  /** Imports a previously exported `.zip` job archive into a fresh job id and work directory. */
  importJobArchive(buf: Buffer): JobRecord {
    const entries = readZip(buf);
    const id = `imp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const workDir = path.join(this.jobsRoot, id);
    fs.mkdirSync(workDir, { recursive: true });

    let jobJsonText: string | undefined;
    try {
      for (const entry of entries) {
        const base = path.basename(entry.name);
        if (!base || base === '.' || base === '..') continue;
        if (base === 'job.json') {
          jobJsonText = entry.data.toString('utf8');
        } else {
          fs.writeFileSync(path.join(workDir, base), entry.data);
        }
      }

      if (!jobJsonText) {
        throw new Error('Job archive is missing job.json.');
      }

      const parsed = JSON.parse(jobJsonText) as Partial<JobRecord>;
      const now = new Date().toISOString();
      const status = parsed.status === 'completed' ? 'completed' : 'failed';
      const cubes = this.discoverCubeFiles(workDir);
      const existingResults: ParsedResults | undefined = parsed.results
        ? {
            ...parsed.results,
            cubes: cubes.length > 0 ? cubes : parsed.results.cubes,
          }
        : undefined;

      // Ensure raw.log is available on disk if outputLog was embedded in job.json
      const rawLogPath = path.join(workDir, 'raw.log');
      let fullLog = typeof parsed.outputLog === 'string' ? parsed.outputLog : '';
      if (!fs.existsSync(rawLogPath) && fullLog) {
        fs.writeFileSync(rawLogPath, fullLog, 'utf8');
      } else if (fs.existsSync(rawLogPath) && !fullLog) {
        fullLog = fs.readFileSync(rawLogPath, 'utf8');
      }
      if (fs.existsSync(rawLogPath)) {
        this.rawLogBytes.set(id, fs.statSync(rawLogPath).size);
      }

      const record: JobRecord = {
        id,
        name: parsed.name || `Imported job (${id})`,
        engine: parsed.engine ?? 'psi4',
        runtime: 'native-bridge',
        task: parsed.task ?? (existingResults ? inferImportedTask(existingResults) : 'energy'),
        status,
        folder: parsed.folder,
        notes: parsed.notes ?? '',
        createdAt: parsed.createdAt || now,
        startedAt: parsed.startedAt || now,
        finishedAt: parsed.finishedAt || now,
        inputMolecule: parsed.inputMolecule ?? { title: parsed.name || 'Imported', atoms: [], charge: 0, multiplicity: 1 },
        inputText: parsed.inputText ?? '',
        outputLog: fullLog,
        results: existingResults,
        workDir,
        files: this.listJobFiles(id),
        configSummary: parsed.configSummary || `Imported ${(parsed.engine ?? 'job').toUpperCase()} archive`,
        request: parsed.request,
      };

      this.jobs.set(id, record);
      this.emit(record, true, !fs.existsSync(rawLogPath) && Boolean(fullLog));
      if (record.outputLog.length > 8192) {
        record.outputLog = record.outputLog.slice(-8192);
      }
      return record;
    } catch (err) {
      fs.rmSync(workDir, { recursive: true, force: true });
      throw err;
    }
  }

  previewInput(req: JobRequest): string {
    return generateEngineInput(req);
  }

  private summarizeConfig(req: JobRequest): string {
    if (req.engine === 'psi4' && req.psi4) {
      const theory = req.psi4.method === 'dft' ? req.psi4.functional.toUpperCase() : req.psi4.method.toUpperCase();
      const basisLabel = req.psi4.customBasis?.trim()
        ? req.psi4.basisSet.trim() && !/^custom$/i.test(req.psi4.basisSet.trim())
          ? `${req.psi4.basisSet.trim()} (custom)`
          : 'custom'
        : req.psi4.basisSet.trim() || '6-31G(d)';
      return `${theory}/${basisLabel} · ${req.task}`;
    }
    if (req.engine === 'xtb') {
      const lvl = req.xtb?.gfnLevel === 'ff' ? 'GFN-FF' : `GFN${req.xtb?.gfnLevel ?? '2'}-xTB`;
      return `${lvl} · ${req.task}`;
    }
    if (req.engine === 'obabel') return `${req.forceField?.forceField ?? 'MMFF94'} · optimize`;
    if (req.engine === 'mopac') return `${req.mopac?.hamiltonian ?? 'PM7'} · ${req.task}`;
    if (req.quantum) {
      const basisLabel = req.quantum.customBasis?.trim()
        ? req.quantum.basisSet.trim() && !/^(custom|gen|genecp)$/i.test(req.quantum.basisSet.trim())
          ? `${req.quantum.basisSet.trim()} (custom)`
          : 'Gen'
        : req.quantum.basisSet.trim() || '6-31G(d)';
      return `${req.quantum.method}/${basisLabel} · ${req.task}`;
    }
    return `${req.engine.toUpperCase()} · ${req.task}`;
  }

  submit(req: JobRequest): JobRecord {
    const executable = getEngineExecutable(req.engine, this.customPaths);
    if (!executable) {
      throw new Error(
        `Engine "${req.engine}" is not installed on this server. Open Engines & Server to install it or configure its path.`,
      );
    }

    const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const workDir = path.join(this.jobsRoot, id);
    fs.mkdirSync(workDir, { recursive: true });

    const inputText = req.customInput?.trim() ? req.customInput : this.previewInput(req);

    const { molecule: _mol, customInput: _ci, ...compactRequest } = req;

    const record: JobRecord = {
      id,
      name: req.name || req.molecule.title || `${req.engine} job`,
      engine: req.engine,
      runtime: 'native-bridge',
      task: req.task,
      folder: req.folder,
      notes: req.notes ?? '',
      status: 'queued',
      createdAt: new Date().toISOString(),
      inputMolecule: req.molecule,
      inputText,
      outputLog: '',
      workDir,
      configSummary: this.summarizeConfig(req),
      request: compactRequest,
    };

    fs.writeFileSync(path.join(workDir, 'request.json'), JSON.stringify(req, null, 2), 'utf8');
    this.jobs.set(id, record);
    this.queue.push(id);
    this.emit(record);
    this.pump();
    return record;
  }

  /** Re-submits an existing job using its persisted `request.json`. */
  resubmit(id: string): JobRecord | undefined {
    const job = this.jobs.get(id);
    if (!job?.workDir) return undefined;
    const reqPath = path.join(job.workDir, 'request.json');
    if (!fs.existsSync(reqPath)) {
      throw new Error('Original request.json not found for this job.');
    }
    const req = JSON.parse(fs.readFileSync(reqPath, 'utf8')) as JobRequest;
    return this.submit(req);
  }

  cancel(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;

    const qIdx = this.queue.indexOf(id);
    if (qIdx !== -1) {
      this.queue.splice(qIdx, 1);
      job.status = 'cancelled';
      job.finishedAt = new Date().toISOString();
      job.outputLog += '\n[BrowserMO] Cancelled while queued.\n';
      this.emit(job);
      return true;
    }

    const proc = this.activeProcesses.get(id);
    if (proc) {
      job.status = 'cancelled';
      try {
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (!proc.killed) proc.kill('SIGKILL');
        }, 2500);
      } catch {
        // Ignore
      }
      this.emit(job);
      return true;
    }
    return false;
  }

  deleteJob(id: string): boolean {
    this.cancel(id);
    const job = this.jobs.get(id);
    if (!job) return false;
    this.jobs.delete(id);
    this.rawLogBytes.delete(id);
    this.progressOffsets.delete(id);
    const workDir = job.workDir;
    const pending = this.persistChains.get(id) ?? Promise.resolve();
    this.persistChains.delete(id);
    if (workDir) {
      void pending.then(async () => {
        const bytes = await sumDirectoryBytesAsync(workDir);
        await fs.promises.rm(workDir, { recursive: true, force: true }).catch(() => {});
        this.jobsDiskBytes = Math.max(0, this.jobsDiskBytes - bytes);
      });
    }
    return true;
  }

  private pump() {
    while (this.runningCount < this.maxConcurrent && this.queue.length > 0) {
      const nextId = this.queue.shift()!;
      const job = this.jobs.get(nextId);
      if (!job || job.status !== 'queued') continue;
      this.runJob(job);
    }
  }

  private async runJob(job: JobRecord) {
    this.runningCount++;
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    this.emit(job);

    const workDir = job.workDir!;
    const req = JSON.parse(await fs.promises.readFile(path.join(workDir, 'request.json'), 'utf8')) as JobRequest;
    const executable = await getEngineExecutableAsync(job.engine, this.customPaths);
    if (!executable) {
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.outputLog = `Engine executable for ${job.engine} not found.`;
      this.runningCount--;
      this.emit(job, true);
      if (job.outputLog.length > 8192) {
        job.outputLog = job.outputLog.slice(-8192);
      }
      this.pump();
      return;
    }

    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `browsermo-${job.id}-`));
    if ((req.chain === 'fukui' || req.analysis?.fukui) && job.engine === 'psi4') {
      void this.runFukuiChain(job, req, executable, workDir, scratchDir);
      return;
    }
    const plan = prepareEngineRun(req, job.inputText, workDir, scratchDir);
    const binDir = path.dirname(executable);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      PSI_SCRATCH: scratchDir,
      OMP_NUM_THREADS: String(req.psi4?.threads ?? req.xtb?.threads ?? req.quantum?.threads ?? 4),
      ...(plan.extraEnv ?? {}),
    };

    const stdinFd = plan.stdinFile ? fs.openSync(plan.stdinFile, 'r') : 'ignore';
    const child = spawn(plan.command ?? executable, plan.args, {
      cwd: workDir,
      env: baseEnv,
      stdio: [stdinFd, 'pipe', 'pipe'],
    });
    if (typeof stdinFd === 'number') fs.closeSync(stdinFd);
    this.activeProcesses.set(job.id, child);

    let stdioBuffer = plan.initialLog ? `${plan.initialLog}\n` : '';
    if (stdioBuffer) {
      job.outputLog = stdioBuffer;
      this.emit(job, false);
    }
    let lastEmitMs = 0;
    const appendOutput = (chunk: Buffer) => {
      stdioBuffer += chunk.toString('utf8');
      // Trim amortized: only slice when past 4 MB back down to 2 MB
      if (stdioBuffer.length > 4_000_000) stdioBuffer = stdioBuffer.slice(-2_000_000);
      if (!plan.outputFile) {
        job.outputLog = stdioBuffer;
        const now = Date.now();
        if (now - lastEmitMs >= 750) {
          lastEmitMs = now;
          this.emit(job, false); // Stream tail without thrashing disk
        }
      }
    };

    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);

    let filePoll: NodeJS.Timeout | undefined;
    if (plan.outputFile) {
      // Tail the engine's output file incrementally: only bytes appended since the
      // last poll are read, and keep only a rolling 64 KB window in RAM.
      const outputFile = plan.outputFile;
      let fileText = '';
      let fileOffset = 0;
      let decoder = new StringDecoder('utf8');
      let lastStdioLen = 0;
      filePoll = setInterval(() => {
        let fd: number | undefined;
        try {
          let size: number;
          try {
            size = fs.statSync(outputFile).size;
          } catch {
            return; // Engine hasn't created the file yet
          }
          if (size < fileOffset) {
            // File was truncated or rewritten; start over
            fileText = '';
            fileOffset = 0;
            decoder = new StringDecoder('utf8');
          }
          let changed = stdioBuffer.length !== lastStdioLen;
          if (size > fileOffset) {
            fd = fs.openSync(outputFile, 'r');
            const chunk = Buffer.allocUnsafe(size - fileOffset);
            const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, fileOffset);
            fileOffset += bytesRead;
            fileText += decoder.write(chunk.subarray(0, bytesRead));
            if (fileText.length > 96_000) fileText = fileText.slice(-65_536);
            changed = changed || bytesRead > 0;
          }
          if (changed) {
            lastStdioLen = stdioBuffer.length;
            job.outputLog = stdioBuffer ? `${fileText}\n--- stderr/stdout ---\n${stdioBuffer}` : fileText;
            this.emit(job, false); // Stream tail without rewriting job.json every poll
          }
        } catch {
          // Ignore
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }, 900);
    }

    child.on('error', (err) => {
      if (filePoll) clearInterval(filePoll);
      this.activeProcesses.delete(job.id);
      void fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.outputLog += `\n[BrowserMO] Failed to execute ${executable}: ${err.message}\n`;
      this.runningCount--;
      this.emit(job, true);
      if (job.outputLog.length > 8192) {
        job.outputLog = job.outputLog.slice(-8192);
      }
      this.pump();
    });

    child.on('close', async (code) => {
      if (filePoll) clearInterval(filePoll);
      this.activeProcesses.delete(job.id);
      void fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});

      try {
        const hasOutputFile = Boolean(plan.outputFile && fs.existsSync(plan.outputFile));
        const hasExtraStdio = stdioBuffer.trim().length > 0;
        let extraToWrite: string | undefined;

        if (hasOutputFile && plan.outputFile) {
          const outStat = await fs.promises.stat(plan.outputFile).catch(() => null);
          if (outStat) this.jobsDiskBytes += outStat.size;
          const tail = await readFileTail(plan.outputFile, 8192).catch(() => '');
          job.outputLog = hasExtraStdio ? `${tail}\n\n--- Process Output ---\n${stdioBuffer}` : tail;
          if (job.status === 'cancelled') {
            stdioBuffer += '\n[BrowserMO] Job cancelled by user.\n';
            job.outputLog += '\n[BrowserMO] Job cancelled by user.\n';
          }
          if (stdioBuffer.trim().length > 0) {
            job.logSource = { file: path.basename(plan.outputFile), extra: 'raw.log' };
            extraToWrite = stdioBuffer;
          } else {
            job.logSource = { file: path.basename(plan.outputFile) };
          }
        } else {
          job.outputLog = stdioBuffer;
          if (job.status === 'cancelled') {
            job.outputLog += '\n[BrowserMO] Job cancelled by user.\n';
          }
        }

        job.finishedAt = new Date().toISOString();

        if (job.status !== 'cancelled') {
          if (code === 0 && plan.postRun && plan.postRun.length > 0) {
            for (const step of plan.postRun) {
              await this.runPostStep(step, workDir, baseEnv);
            }
          }
          const cubes = this.discoverCubeFiles(workDir);
          job.results = await parseOutputInWorker({
            engine: job.engine,
            outputPath: hasOutputFile ? plan.outputFile : undefined,
            outputText: hasOutputFile ? undefined : job.outputLog,
            extraText: hasOutputFile && stdioBuffer.trim() ? stdioBuffer : undefined,
            inputMolecule: req.molecule,
            workDir,
            cubes,
          });
          job.status = code === 0 && job.results.normalTermination ? 'completed' : 'failed';
        }

        job.files = this.listJobFiles(job.id);
        this.ensureFormula(job);
        if (extraToWrite !== undefined) {
          this.persistJob(job, false, extraToWrite);
          const ev: QueueEvent = { type: 'job', job: this.toSummary(job) };
          for (const listener of this.listeners) listener(ev);
        } else {
          this.emit(job, true, !hasOutputFile);
        }
        // Keep only compact tail in RAM after persisting
        if (job.outputLog.length > 8192) {
          job.outputLog = job.outputLog.slice(-8192);
        }
      } catch (err) {
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.results = {
          normalTermination: false,
          energies: {},
          errorMessage: err instanceof Error ? err.message : 'Failed to parse job output.',
        };
        this.emit(job, true, false);
      } finally {
        this.runningCount--;
        this.pump();
      }
    });
  }

  private runPostStep(
    step: { exe: string; args: string[]; stdin?: string },
    workDir: string,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    return new Promise((resolve) => {
      try {
        const proc = spawn(step.exe, step.args, { cwd: workDir, env, stdio: ['pipe', 'ignore', 'ignore'] });
        if (step.stdin) proc.stdin?.write(step.stdin);
        proc.stdin?.end();
        proc.on('error', () => resolve());
        proc.on('close', () => resolve());
      } catch {
        resolve();
      }
    });
  }

  /**
   * Runs the 3-state Fukui density chain (N, N+1, N-1 electrons at fixed geometry) in sequence
   * inside one job's workDir, then subtracts the density cubes and computes condensed Fukui indices.
   */
  private async runFukuiChain(
    job: JobRecord,
    req: JobRequest,
    executable: string,
    workDir: string,
    scratchDir: string,
  ): Promise<void> {
    const binDir = path.dirname(executable);
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      PSI_SCRATCH: scratchDir,
      OMP_NUM_THREADS: String(req.psi4?.threads ?? 4),
    };
    const q0 = req.molecule.charge;
    const m0 = req.molecule.multiplicity;
    const mAlt = m0 > 1 ? m0 - 1 : m0 + 1;
    const states: { key: 'neutral' | 'anion' | 'cation'; charge: number; mult: number }[] = [
      { key: 'neutral', charge: q0, mult: m0 },
      { key: 'anion', charge: q0 - 1, mult: mAlt },
      { key: 'cation', charge: q0 + 1, mult: mAlt },
    ];

    const subResults: Record<string, ParsedResults> = {};
    const dtCubes: Record<string, string> = {};
    let combinedLog = '';

    try {
      for (const st of states) {
        if (job.status === 'cancelled') break;
        const subDir = path.join(workDir, `fukui_${st.key}`);
        fs.mkdirSync(subDir, { recursive: true });
        const subReq: JobRequest = {
          ...req,
          task: 'energy',
          molecule: { ...req.molecule, charge: st.charge, multiplicity: st.mult },
          analysis: { ...req.analysis, fukui: true },
        };
        const subInp = generateEngineInput(subReq);
        const plan = prepareEngineRun(subReq, subInp, subDir, scratchDir);
        combinedLog += `\n=== Fukui step: ${st.key} (charge=${st.charge}, mult=${st.mult}) ===\n`;
        job.outputLog = combinedLog;
        this.emit(job, false);

        const code = await new Promise<number>((resolve, reject) => {
          const child = spawn(executable, plan.args, { cwd: subDir, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] });
          this.activeProcesses.set(job.id, child);
          child.on('error', reject);
          child.on('close', (c) => resolve(c ?? 1));
        });
        this.activeProcesses.delete(job.id);
        const outPath = plan.outputFile && fs.existsSync(plan.outputFile) ? plan.outputFile : undefined;
        const outText = outPath ? fs.readFileSync(outPath, 'utf8') : '';
        combinedLog += outText + '\n';
        subResults[st.key] = parseEngineOutput('psi4', outText, subReq.molecule, subDir);
        const dtPath = path.join(subDir, 'Dt.cube');
        if (fs.existsSync(dtPath)) {
          dtCubes[st.key] = fs.readFileSync(dtPath, 'utf8');
        }
        if (code !== 0 || !subResults[st.key].normalTermination) {
          throw new Error(`Fukui sub-calculation (${st.key}) failed.`);
        }
      }

      if (job.status !== 'cancelled') {
        if (dtCubes.anion && dtCubes.neutral) {
          fs.writeFileSync(
            path.join(workDir, 'fukui_plus.cube'),
            subtractCubeFiles(dtCubes.anion, dtCubes.neutral, 'Fukui f+ = rho(N+1) - rho(N)'),
            'utf8',
          );
        }
        if (dtCubes.neutral && dtCubes.cation) {
          fs.writeFileSync(
            path.join(workDir, 'fukui_minus.cube'),
            subtractCubeFiles(dtCubes.neutral, dtCubes.cation, 'Fukui f- = rho(N) - rho(N-1)'),
            'utf8',
          );
        }
        const fukuiIndices =
          subResults.neutral?.mullikenCharges &&
          subResults.anion?.mullikenCharges &&
          subResults.cation?.mullikenCharges
            ? computeCondensedFukui(
                subResults.neutral.mullikenCharges,
                subResults.anion.mullikenCharges,
                subResults.cation.mullikenCharges,
              )
            : undefined;
        const cubes = this.discoverCubeFiles(workDir);
        job.results = {
          ...(subResults.neutral ?? { normalTermination: true, energies: {} }),
          fukuiIndices,
          cubes,
        };
        job.status = 'completed';
      }
      job.outputLog = combinedLog;
      job.finishedAt = new Date().toISOString();
      job.files = this.listJobFiles(job.id);
      this.emit(job, true, true);
      if (job.outputLog.length > 8192) job.outputLog = job.outputLog.slice(-8192);
    } catch (err) {
      job.status = 'failed';
      job.outputLog = combinedLog + `\n[BrowserMO] ${err instanceof Error ? err.message : String(err)}\n`;
      job.finishedAt = new Date().toISOString();
      job.results = {
        normalTermination: false,
        energies: subResults.neutral?.energies ?? {},
        errorMessage: err instanceof Error ? err.message : 'Fukui calculation failed.',
      };
      this.emit(job, true, true);
    } finally {
      this.activeProcesses.delete(job.id);
      void fs.promises.rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      this.runningCount--;
      this.pump();
    }
  }

  private discoverCubeFiles(workDir: string): CubeMetadata[] {
    try {
      return fs
        .readdirSync(workDir)
        .filter((f) => f.toLowerCase().endsWith('.cube'))
        .map((filename) => ({
          name: filename.replace(/\.cube$/i, ''),
          label: labelCubeFilename(filename),
          filename,
        }));
    } catch {
      return [];
    }
  }
}
