export const TAR_BLOCK = 512;

export function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < TAR_BLOCK; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

export function readCString(buf: Buffer, start: number, end: number): string {
  let i = start;
  while (i < end && buf[i] !== 0) i++;
  return buf.subarray(start, i).toString('utf8');
}

export function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset];
  if ((first & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < length; i++) val = val * 256 + buf[offset + i];
    return val;
  }
  const str = readCString(buf, offset, offset + length).trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Corrupt tar numeric field "${str}"`);
  }
  return parsed;
}

export function verifyHeaderChecksum(block: Buffer): void {
  const expected = parseTarNumber(block, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    const byte = i >= 148 && i < 156 ? 0x20 : block[i];
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (unsignedSum !== expected && signedSum !== expected) {
    throw new Error('Corrupt tar header checksum');
  }
}

// PAX record lengths (`<len> <key>=<value>\n`) count UTF-8 bytes rather than UTF-16 code units,
// so slice on the raw Buffer before decoding multi-byte paths/linkpaths.
export function parsePaxRecords(data: Buffer): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx < 0) break;
    const len = parseInt(data.subarray(offset, spaceIdx).toString('utf8'), 10);
    if (!Number.isFinite(len) || len <= spaceIdx - offset + 1 || offset + len > data.length) {
      throw new Error('Corrupt PAX extended header record');
    }
    const endIdx = data[offset + len - 1] === 0x0a ? offset + len - 1 : offset + len;
    const body = data.subarray(spaceIdx + 1, endIdx);
    const eqIdx = body.indexOf(0x3d);
    if (eqIdx > 0) {
      out[body.subarray(0, eqIdx).toString('utf8')] = body.subarray(eqIdx + 1).toString('utf8');
    }
    offset += len;
  }
  return out;
}

export function readTarEntryName(hdr: Buffer, paxPath?: string): string {
  if (paxPath !== undefined) return paxPath;
  const rawName = readCString(hdr, 0, 100);
  const magic = readCString(hdr, 257, 263);
  const prefix = magic.startsWith('ustar') ? readCString(hdr, 345, 500) : '';
  return prefix ? `${prefix}/${rawName}` : rawName;
}
