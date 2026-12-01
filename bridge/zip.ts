import zlib from 'node:zlib';

export interface ZipEntry {
  name: string;
  data: Buffer;
}

const MAX_ENTRY_BYTES = 500 * 1024 * 1024; // 500 MB
const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Rejects absolute paths, drive prefixes, NUL bytes and `..` segments. */
function assertSafeZipEntryName(name: string): void {
  if (!name || name.includes('\0')) {
    throw new Error(`Unsafe zip entry name: "${name}"`);
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
    throw new Error(`Absolute path not allowed in zip entry: "${name}"`);
  }
  const segments = name.split(/[/\\]/);
  if (segments.some((s) => s === '..')) {
    throw new Error(`Path traversal not allowed in zip entry: "${name}"`);
  }
}

/**
 * Builds a standard ZIP archive using raw DEFLATE (method 8) with UTF-8 filenames (bit 11).
 * Zero external dependencies.
 */
export function createZip(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    assertSafeZipEntryName(entry.name);
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = crc32(uncompressed);
    const compressed = zlib.deflateRawSync(uncompressed);
    const method = 8; // DEFLATE
    const flags = 0x0800; // UTF-8 filename

    // Local file header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); // signature
    lfh.writeUInt16LE(20, 4); // version needed (2.0)
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(uncompressed.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len

    localParts.push(lfh, nameBuf, compressed);

    // Central directory header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0); // signature
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12); // mod time
    cdh.writeUInt16LE(0, 14); // mod date
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(uncompressed.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42); // relative offset of local header

    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Reads a ZIP buffer, supporting Stored (0) and Deflate (8) entries.
 * Rejects path traversal and enforces 500 MB per-entry and 2 GB total uncompressed limits.
 */
export function readZip(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) throw new Error('Invalid zip archive: file too short.');

  // Scan backwards for EOCD signature (0x06054b50); comment may be up to 65535 bytes
  const minPos = Math.max(0, buf.length - 22 - 65535);
  let eocdPos = -1;
  for (let p = buf.length - 22; p >= minPos; p--) {
    if (buf.readUInt32LE(p) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(p + 20);
      if (p + 22 + commentLen === buf.length) {
        eocdPos = p;
        break;
      }
    }
  }
  if (eocdPos === -1) throw new Error('Invalid zip archive: missing end-of-central-directory record.');

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (cdOffset + cdSize > buf.length) {
    throw new Error('Invalid zip archive: central directory exceeds buffer bounds.');
  }

  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid zip archive: corrupt central directory entry.');
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    // Skip directory entries
    if (name.endsWith('/')) continue;

    assertSafeZipEntryName(name);

    if (uncompSize > MAX_ENTRY_BYTES) {
      throw new Error(`Zip entry "${name}" exceeds the 500 MB limit.`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error('Zip archive exceeds the 2 GB uncompressed size limit.');
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid zip archive: corrupt local file header for "${name}".`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) {
      throw new Error(`Invalid zip archive: entry "${name}" truncated.`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = zlib.inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      throw new Error(`Unsupported zip compression method ${method} for "${name}".`);
    }

    if (data.length > MAX_ENTRY_BYTES) {
      throw new Error(`Decompressed zip entry "${name}" exceeds the 500 MB limit.`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`Zip CRC-32 mismatch for "${name}".`);
    }

    entries.push({ name, data });
  }

  return entries;
}
