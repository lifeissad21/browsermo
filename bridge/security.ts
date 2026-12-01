/**
 * Origin allowlist for the local bridge HTTP/SSE server.
 * Loopback origins are always permitted; extra origins (e.g. a hosted static
 * frontend) can be added through `BROWSERMO_ALLOWED_ORIGINS` (comma-separated)
 * or persisted in `BridgeConfig.allowedOrigins`.
 */
export function isOriginAllowed(
  origin: string | undefined,
  extraAllowed: readonly string[] = [],
  envOrigins: string | undefined = process.env.BROWSERMO_ALLOWED_ORIGINS,
): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
    return true;
  }

  const normalized = parsed.origin.toLowerCase();
  const candidates = [
    ...(envOrigins ? envOrigins.split(',') : []),
    ...extraAllowed,
  ]
    .map((entry) => entry.trim().replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);

  return candidates.includes(normalized);
}
