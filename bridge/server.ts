import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import type { BridgeConfig, EngineId, JobRequest } from '../shared/types.js';
import { discoverEngines, invalidateDiscoveryCache, type CustomEnginePaths } from './discovery.js';
import { EngineInstaller } from './installer.js';
import { buildCubeF32CacheInWorker } from './parseWorkerClient.js';
import { NativeJobQueue } from './queue.js';
import { isOriginAllowed } from './security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || process.env.BROWSERMO_BRIDGE_PORT || 8787);
const HOST = process.env.BROWSERMO_HOST || '127.0.0.1';
const API_TOKEN = process.env.BROWSERMO_API_TOKEN || '';
const JOBS_ROOT = path.resolve(__dirname, '../jobs');
const DIST_ROOT = path.resolve(__dirname, '../dist');
const INSTALLER_SCRIPT = path.resolve(__dirname, '../scripts/install-local.sh');

const queue = new NativeJobQueue(JOBS_ROOT, { asyncLoad: true });
const installer = new EngineInstaller();
const cubeCacheInFlight = new Map<string, Promise<string>>();

async function getOrBuildCubeF32Cache(cubePath: string): Promise<string> {
  const cachePath = `${cubePath}.f32cache`;
  try {
    const [srcStat, cacheStat] = await Promise.all([fs.promises.stat(cubePath), fs.promises.stat(cachePath)]);
    if (cacheStat.mtimeMs >= srcStat.mtimeMs && cacheStat.size > 4) {
      return cachePath;
    }
  } catch {
    // Cache missing or stale
  }
  let inFlight = cubeCacheInFlight.get(cachePath);
  if (!inFlight) {
    inFlight = buildCubeF32CacheInWorker(cubePath, cachePath).finally(() => {
      cubeCacheInFlight.delete(cachePath);
    });
    cubeCacheInFlight.set(cachePath, inFlight);
  }
  return inFlight;
}

// One shared subscription per event source: each event is serialized once and
// written to every connected client, and engine re-discovery (which spawns
// processes) runs once per install change rather than once per open tab.
const sseClients = new Set<http.ServerResponse>();
function safeSseWrite(client: http.ServerResponse, frame: string): void {
  if (client.writableEnded || client.destroyed) {
    sseClients.delete(client);
    return;
  }
  try {
    client.write(frame);
  } catch {
    sseClients.delete(client);
  }
}

function broadcast(payload: unknown): void {
  if (sseClients.size === 0) return;
  const frame = `data: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) safeSseWrite(client, frame);
}
queue.subscribe((event) => broadcast(event));
installer.subscribe((installStatus) => {
  if (installStatus.installing) {
    broadcast({ type: 'install', installStatus });
    return;
  }
  invalidateDiscoveryCache();
  void discoverEngines(queue.customPaths, true).then(
    (engines) => broadcast({ type: 'install', installStatus, engines }),
    () => broadcast({ type: 'install', installStatus }),
  );
});
setInterval(() => {
  for (const client of sseClients) safeSseWrite(client, ': keepalive\n\n');
}, 20000).unref();

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.sh': 'text/x-shellscript; charset=utf-8',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.wasm', '.json', '.svg']);

/**
 * Compressed static assets, cached in memory and keyed by file path + mtime so each
 * file (notably the ~6.7 MB RDKit WASM) is compressed once rather than on every request.
 */
const compressedCache = new Map<string, { mtimeMs: number; br?: Buffer; gzip?: Buffer; pending?: Set<string> }>();

/**
 * Returns the cached compressed copy if it's ready. Otherwise starts compressing it on
 * libuv's thread pool (brotli on the 6.7 MB WASM takes ~0.6 s, which would otherwise block
 * every other request) and returns null, so this request is served uncompressed.
 */
function getCompressed(file: string, encoding: 'br' | 'gzip'): Buffer | null {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  let entry = compressedCache.get(file);
  if (!entry || entry.mtimeMs !== mtimeMs) {
    entry = { mtimeMs };
    compressedCache.set(file, entry);
  }
  const ready = entry[encoding];
  if (ready) return ready;
  entry.pending ??= new Set();
  if (!entry.pending.has(encoding)) {
    entry.pending.add(encoding);
    const target = entry;
    fs.readFile(file, (readErr, raw) => {
      if (readErr) return void target.pending?.delete(encoding);
      const done = (err: Error | null, out: Buffer) => {
        target.pending?.delete(encoding);
        if (!err && compressedCache.get(file) === target) target[encoding] = out;
      };
      if (encoding === 'br') {
        zlib.brotliCompress(
          raw,
          {
            params: {
              [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
              [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
            },
          },
          done,
        );
      } else {
        zlib.gzip(raw, { level: 9 }, done);
      }
    });
  }
  return null;
}

/** Pre-compress the built app at startup so even the first visitor gets compressed assets. */
function warmCompressedCache(dir: string) {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) warmCompressedCache(full);
    else if (COMPRESSIBLE_EXTS.has(path.extname(e.name).toLowerCase())) {
      getCompressed(full, 'br');
      getCompressed(full, 'gzip');
    }
  }
}

// Origin header recorded per response so helpers don't need req threaded through.
const responseOrigins = new WeakMap<http.ServerResponse, string | undefined>();

function corsHeaders(origin?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Private-Network': 'true',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    Vary: 'Origin',
  };
  if (origin && isOriginAllowed(origin, queue.getAllowedOrigins())) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function corsHeadersFor(res: http.ServerResponse): Record<string, string> {
  return corsHeaders(responseOrigins.get(res));
}

// Responses whose client sent `Accept-Encoding: gzip`
const gzipClients = new WeakSet<http.ServerResponse>();
const COMPRESS_MIN_BYTES = 16 * 1024;

/**
 * Streams a file from disk (gzip-compressed on the fly when the client accepts it), so
 * multi-MB cube/log files are never fully loaded into memory or read synchronously.
 */
function streamFile(res: http.ServerResponse, filePath: string, contentType: string) {
  let size = 0;
  try {
    size = fs.statSync(filePath).size;
  } catch {
    sendJson(res, 404, { error: 'File not found' });
    return;
  }
  const headers: Record<string, string> = { 'Content-Type': contentType, ...corsHeadersFor(res) };
  const source = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
  source.on('error', () => res.destroy());
  if (size >= COMPRESS_MIN_BYTES && gzipClients.has(res)) {
    res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Origin, Accept-Encoding' });
    const gz = zlib.createGzip({ level: 1 });
    gz.on('error', () => res.destroy());
    source.pipe(gz).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': String(size) });
    source.pipe(res);
  }
  res.on('close', () => source.destroy());
}

function sendText(res: http.ServerResponse, status: number, contentType: string, body: string) {
  const headers: Record<string, string> = { 'Content-Type': contentType, ...corsHeadersFor(res) };
  if (body.length < COMPRESS_MIN_BYTES || !gzipClients.has(res)) {
    res.writeHead(status, headers);
    res.end(body);
    return;
  }
  zlib.gzip(body, { level: 1 }, (err, gz) => {
    if (err) {
      res.writeHead(status, headers);
      res.end(body);
      return;
    }
    res.writeHead(status, {
      ...headers,
      'Content-Encoding': 'gzip',
      'Content-Length': String(gz.length),
      Vary: 'Origin, Accept-Encoding',
    });
    res.end(gz);
  });
}

function sendJson(res: http.ServerResponse, status: number, data: unknown) {
  sendText(res, status, 'application/json; charset=utf-8', JSON.stringify(data));
}

function isAuthorized(req: http.IncomingMessage, url: URL): boolean {
  if (!API_TOKEN) return true;
  if (req.headers.authorization === `Bearer ${API_TOKEN}`) return true;
  if (url.searchParams.get('token') === API_TOKEN) return true;
  return false;
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 25_000_000) throw new Error('Request payload too large');
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? (JSON.parse(raw) as T) : ({} as T);
}

async function readBinaryBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Request payload too large');
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function tryServeStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string): boolean {
  if (!fs.existsSync(DIST_ROOT)) return false;
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let target = path.resolve(DIST_ROOT, rel);
  const insideDist = target === DIST_ROOT || target.startsWith(DIST_ROOT + path.sep);
  if (!insideDist || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
    target = path.join(DIST_ROOT, 'index.html');
  }
  if (!fs.existsSync(target)) return false;

  const ext = path.extname(target).toLowerCase();
  const isHashedAsset = pathname.startsWith('/assets/');
  const headers: Record<string, string> = {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cache-Control': isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
  };

  const acceptEnc = String(req.headers['accept-encoding'] ?? '');
  const encoding = !COMPRESSIBLE_EXTS.has(ext)
    ? null
    : /\bbr\b/.test(acceptEnc)
      ? 'br'
      : acceptEnc.includes('gzip')
        ? 'gzip'
        : null;

  if (encoding) {
    // Prefer build-time precompressed .br / .gz sidecar files when present
    const prePath = `${target}.${encoding === 'br' ? 'br' : 'gz'}`;
    try {
      const preStat = fs.statSync(prePath);
      if (preStat.isFile()) {
        headers['Content-Encoding'] = encoding;
        headers['Content-Length'] = String(preStat.size);
        headers['Vary'] = 'Accept-Encoding';
        res.writeHead(200, headers);
        if (req.method === 'HEAD') res.end();
        else fs.createReadStream(prePath).pipe(res);
        return true;
      }
    } catch {
      // Fall back to runtime compressed cache
    }
    const body = getCompressed(target, encoding);
    if (body) {
      headers['Content-Encoding'] = encoding;
      headers['Content-Length'] = String(body.length);
      headers['Vary'] = 'Accept-Encoding';
      res.writeHead(200, headers);
      res.end(req.method === 'HEAD' ? undefined : body);
      return true;
    }
  }
  if (encoding) headers['Vary'] = 'Accept-Encoding';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(target).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  responseOrigins.set(res, typeof req.headers.origin === 'string' ? req.headers.origin : undefined);
  if (String(req.headers['accept-encoding'] ?? '').includes('gzip')) gzipClients.add(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeadersFor(res));
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  if (!pathname.startsWith('/api')) {
    if (tryServeStatic(req, res, pathname)) return;
    sendJson(res, 404, { error: 'Frontend not built yet. Run `bun run build` or use `bun run dev`.' });
    return;
  }

  if (pathname !== '/api/health' && pathname !== '/api/download/installer' && !isAuthorized(req, url)) {
    sendJson(res, 401, { error: 'Unauthorized: invalid or missing API token.' });
    return;
  }

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      const totalMemoryMb = Math.round(os.totalmem() / (1024 * 1024));
      const cpuCores = Math.max(1, os.cpus().length);
      sendJson(res, 200, {
        ok: true,
        host: HOST,
        port: PORT,
        pid: process.pid,
        authRequired: Boolean(API_TOKEN),
        hardware: {
          totalMemoryMb,
          cpuCores,
          recommendedMemoryMb: Math.max(256, Math.min(2048, Math.floor(totalMemoryMb * 0.4))),
          recommendedThreads: Math.max(1, Math.min(4, cpuCores - 1)),
        },
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      sendJson(res, 200, queue.getConfig());
      return;
    }

    if (req.method === 'PATCH' && pathname === '/api/config') {
      const body = await readJsonBody<Partial<Pick<BridgeConfig, 'maxConcurrent' | 'allowedOrigins'>>>(req);
      if (body.maxConcurrent !== undefined) {
        if (typeof body.maxConcurrent !== 'number' || !Number.isInteger(body.maxConcurrent) || body.maxConcurrent < 1 || body.maxConcurrent > 8) {
          sendJson(res, 400, { error: 'maxConcurrent must be an integer between 1 and 8.' });
          return;
        }
      }
      if (body.allowedOrigins !== undefined && !Array.isArray(body.allowedOrigins)) {
        sendJson(res, 400, { error: 'allowedOrigins must be an array of origin strings.' });
        return;
      }
      const config = queue.updateConfig({
        ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
        ...(body.allowedOrigins !== undefined ? { allowedOrigins: body.allowedOrigins } : {}),
      });
      sendJson(res, 200, config);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/download/installer') {
      if (!fs.existsSync(INSTALLER_SCRIPT)) {
        sendJson(res, 404, { error: 'Installer script not found.' });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/x-shellscript; charset=utf-8',
        'Content-Disposition': 'attachment; filename="install-browsermo.sh"',
        ...corsHeadersFor(res),
      });
      fs.createReadStream(INSTALLER_SCRIPT).pipe(res);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/engines') {
      const force = url.searchParams.get('refresh') === '1';
      sendJson(res, 200, {
        engines: await discoverEngines(queue.customPaths, force),
        customPaths: queue.customPaths,
        installStatus: installer.getStatus(),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/engines/paths') {
      const body = await readJsonBody<CustomEnginePaths>(req);
      queue.updateConfig({ customPaths: body });
      invalidateDiscoveryCache();
      sendJson(res, 200, {
        engines: await discoverEngines(queue.customPaths, true),
        customPaths: queue.customPaths,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/engines/install') {
      const body = await readJsonBody<{ engineId: EngineId }>(req);
      const status = installer.startInstall(body.engineId);
      sendJson(res, 202, { installStatus: status });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/engines/uninstall') {
      const body = await readJsonBody<{ engineId: EngineId }>(req);
      if (queue.hasActiveJobFor(body.engineId)) {
        sendJson(res, 409, { error: 'A job using this engine is queued or running. Cancel it first.' });
        return;
      }
      const status = installer.startUninstall(body.engineId);
      sendJson(res, 202, { installStatus: status });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/engines/install/status') {
      const st = installer.getStatus();
      sendJson(res, 200, {
        installStatus: st,
        engines: await discoverEngines(queue.customPaths, !st.installing),
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/preview') {
      const body = await readJsonBody<JobRequest>(req);
      sendJson(res, 200, { inputText: queue.previewInput(body) });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/import-output') {
      const body = await readJsonBody<{ engine: EngineId; name: string; outputText: string }>(req);
      const job = await queue.importOutputFileAsync(body.engine, body.name, body.outputText);
      sendJson(res, 201, { job });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/jobs') {
      sendJson(res, 200, { jobs: queue.listJobs() });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs') {
      const body = await readJsonBody<JobRequest>(req);
      const job = queue.submit(body);
      sendJson(res, 201, { job });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        ...corsHeadersFor(res),
      });
      res.write(`data: ${JSON.stringify({ type: 'hello', jobs: queue.listJobs(), installStatus: installer.getStatus() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/jobs/import-archive') {
      const buf = await readBinaryBody(req, 200_000_000);
      const job = queue.importJobArchive(buf);
      sendJson(res, 201, { job });
      return;
    }

    const exportMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/export$/);
    if (req.method === 'GET' && exportMatch) {
      const jobId = decodeURIComponent(exportMatch[1]);
      const meta = await queue.getJob(jobId);
      if (!meta) {
        sendJson(res, 404, { error: 'Job not found' });
        return;
      }
      const zipBuf = await queue.exportJob(jobId);
      const safeName = (meta.name || jobId).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || jobId;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${safeName}.zip"`,
        'Content-Length': String(zipBuf.length),
        ...corsHeadersFor(res),
      });
      res.end(zipBuf);
      return;
    }

    const fileMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/(cubes|files)\/([^/]+)$/);
    if (req.method === 'GET' && fileMatch) {
      const filePath = queue.getJobFilePath(fileMatch[1], decodeURIComponent(fileMatch[3]));
      if (!filePath) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }
      if (fileMatch[2] === 'cubes' && url.searchParams.get('format') === 'f32') {
        const cachePath = await getOrBuildCubeF32Cache(filePath);
        streamFile(res, cachePath, 'application/octet-stream');
        return;
      }
      streamFile(res, filePath, 'text/plain; charset=utf-8');
      return;
    }

    const filesListMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/files$/);
    if (req.method === 'GET' && filesListMatch) {
      sendJson(res, 200, { files: queue.listJobFiles(filesListMatch[1]) });
      return;
    }

    const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      sendJson(res, queue.cancel(cancelMatch[1]) ? 200 : 404, { ok: true });
      return;
    }

    const resubmitMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/resubmit$/);
    if (req.method === 'POST' && resubmitMatch) {
      const newJob = queue.resubmit(resubmitMatch[1]);
      if (!newJob) sendJson(res, 404, { error: 'Job not found' });
      else sendJson(res, 201, { job: newJob });
      return;
    }

    const jobMatch = pathname.match(/^\/api\/jobs\/([^/]+)$/);
    if (jobMatch) {
      const jobId = jobMatch[1];
      if (req.method === 'GET') {
        const job = await queue.getJob(jobId);
        if (!job) sendJson(res, 404, { error: 'Job not found' });
        else sendJson(res, 200, { job });
        return;
      }
      if (req.method === 'PATCH') {
        const patch = await readJsonBody<{ name?: string; notes?: string; folder?: string }>(req);
        const job = queue.updateJobMeta(jobId, patch);
        if (!job) sendJson(res, 404, { error: 'Job not found' });
        else sendJson(res, 200, { job });
        return;
      }
      if (req.method === 'DELETE') {
        sendJson(res, queue.deleteJob(jobId) ? 200 : 404, { ok: true });
        return;
      }
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err: unknown) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : 'Internal server error' });
  }
});

// Wait for async job-store hydration before accepting HTTP connections
void queue.ready.then(() => {
  server.listen(PORT, HOST, async () => {
    // Only warm runtime cache when build-time precompressed files aren't present
    if (!fs.existsSync(path.join(DIST_ROOT, 'index.html.br'))) {
      warmCompressedCache(DIST_ROOT);
    }
    const engines = await discoverEngines(queue.customPaths, true);
    console.log(`[BrowserMO Server] Listening on http://${HOST}:${PORT}`);
    const ready = engines.filter((e) => e.runtime === 'native-bridge' && e.available);
    console.log(`  Detected native engines (${ready.length}): ${ready.map((e) => `${e.name} ${e.version ?? ''}`.trim()).join(', ') || 'none'}`);
  });
});
