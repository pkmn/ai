import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as stream from 'stream';
import * as zlib from 'zlib';

export type CompressionPreset = 'fast' | 'rolling' | 'solid';

const TAR_BLOCK = 512;
const TAR_EOF = Buffer.alloc(TAR_BLOCK * 2);
// 128 MiB windowLog matches `zstd --long` default (`ZSTD_WINDOWLOG_LIMIT_DEFAULT = 27`), so every
// standard decoder (`tar -xf`, `zstdcat`, Python `zstandard`, Node `zlib`) reads it without flags.
const ZSTD_LONG_WINDOW_LOG = 27;

export function zstdParams(preset: CompressionPreset): Record<number, number> {
  const c = zlib.constants;
  if (preset === 'fast') {
    return {
      [c.ZSTD_c_compressionLevel]: 1,
      [c.ZSTD_c_checksumFlag]: 1,
    };
  }
  const workers = Math.max(1, Math.min(4, os.availableParallelism()));
  return {
    [c.ZSTD_c_compressionLevel]: preset === 'solid' ? 19 : 12,
    [c.ZSTD_c_enableLongDistanceMatching]: 1,
    [c.ZSTD_c_windowLog]: ZSTD_LONG_WINDOW_LOG,
    [c.ZSTD_c_checksumFlag]: 1,
    [c.ZSTD_c_nbWorkers]: workers,
  };
}

function splitUstarPath(entryPath: string): {name: string; prefix: string} {
  const normalized = entryPath.replace(/^\/+/, '');
  if (!normalized) throw new Error('Tar entry path must not be empty');
  if (Buffer.byteLength(normalized, 'utf8') <= 100) {
    return {name: normalized, prefix: ''};
  }
  let split = normalized.lastIndexOf('/');
  while (split > 0) {
    const prefix = normalized.slice(0, split);
    const name = normalized.slice(split + 1);
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') > 0 &&
      Buffer.byteLength(name, 'utf8') <= 100
    ) {
      return {name, prefix};
    }
    split = normalized.lastIndexOf('/', split - 1);
  }
  throw new Error(`Tar entry path exceeds POSIX USTAR length limit: ${entryPath}`);
}

export function encodeTarHeader(entryPath: string, size: number, mtimeSeconds: number): Buffer {
  if (!Number.isSafeInteger(size) || size < 0 || size > 0o77777777777) {
    throw new Error(`Unsupported tar entry size (${size}) for ${entryPath}`);
  }
  const {name, prefix} = splitUstarPath(entryPath);
  const hdr = Buffer.alloc(TAR_BLOCK);
  hdr.write(name, 0, 100, 'utf8');
  hdr.write('0000644\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  const safeMtime = Math.max(0, Math.floor(mtimeSeconds));
  hdr.write(`${safeMtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr[156] = 0x30; // '0' regular file
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  if (prefix) hdr.write(prefix, 345, 155, 'utf8');

  let sum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) sum += hdr[i];
  hdr.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return hdr;
}

function isZeroBlock(block: Buffer): boolean {
  for (let i = 0; i < TAR_BLOCK; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

function readCString(buf: Buffer, start: number, end: number): string {
  let i = start;
  while (i < end && buf[i] !== 0) i++;
  return buf.subarray(start, i).toString('utf8');
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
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

function verifyHeaderChecksum(block: Buffer): void {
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

function parsePaxHeaders(payload: Buffer): {size?: number; path?: string} {
  let offset = 0;
  let size: number | undefined;
  let paxPath: string | undefined;
  while (offset < payload.length) {
    const sp = payload.indexOf(0x20, offset);
    if (sp < 0) break;
    const len = parseInt(payload.subarray(offset, sp).toString('utf8'), 10);
    if (!Number.isFinite(len) || len <= sp - offset + 1 || offset + len > payload.length) {
      throw new Error('Corrupt PAX extended header record');
    }
    const end = payload[offset + len - 1] === 0x0a ? offset + len - 1 : offset + len;
    const body = payload.subarray(sp + 1, end);
    const eq = body.indexOf(0x3d);
    if (eq > 0) {
      const key = body.subarray(0, eq).toString('utf8');
      const val = body.subarray(eq + 1).toString('utf8');
      if (key === 'size') {
        const parsed = parseInt(val, 10);
        if (Number.isFinite(parsed) && parsed >= 0) size = parsed;
      } else if (key === 'path') {
        paxPath = val;
      }
    }
    offset += len;
  }
  return {size, path: paxPath};
}

function readTarEntryName(hdr: Buffer, paxPath?: string): string {
  if (paxPath !== undefined) return paxPath;
  const rawName = readCString(hdr, 0, 100);
  const magic = readCString(hdr, 257, 263);
  const prefix = magic.startsWith('ustar') ? readCString(hdr, 345, 500) : '';
  return prefix ? `${prefix}/${rawName}` : rawName;
}

class ChunkReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private done = false;
  private readonly iter: AsyncIterator<Buffer>;

  constructor(source: AsyncIterable<Buffer>) {
    this.iter = source[Symbol.asyncIterator]();
  }

  private async pull(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.iter.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const buf = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    if (buf.length > 0) {
      this.chunks.push(buf);
      this.buffered += buf.length;
    }
    return true;
  }

  private take(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    if (this.chunks.length === 1) {
      const only = this.chunks[0];
      if (only.length === n) {
        this.chunks.length = 0;
        this.buffered = 0;
        return only;
      }
      const slice = only.subarray(0, n);
      this.chunks[0] = only.subarray(n);
      this.buffered -= n;
      return slice;
    }
    const merged = Buffer.concat(this.chunks, this.buffered);
    this.chunks.length = 0;
    if (merged.length === n) {
      this.buffered = 0;
      return merged;
    }
    const slice = merged.subarray(0, n);
    this.chunks.push(merged.subarray(n));
    this.buffered = merged.length - n;
    return slice;
  }

  async readExact(n: number): Promise<Buffer | undefined> {
    while (this.buffered < n) {
      const got = await this.pull();
      if (!got) {
        if (this.buffered === 0) return undefined;
        throw new Error(`Truncated tar stream (expected ${n} bytes, got ${this.buffered})`);
      }
    }
    return this.take(n);
  }

  async pipeExact(n: number, write: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = n;
    while (remaining > 0) {
      if (this.buffered === 0) {
        const got = await this.pull();
        if (!got) {
          throw new Error(`Truncated tar entry payload (${remaining} bytes remaining)`);
        }
        continue;
      }
      const step = Math.min(remaining, this.chunks[0].length);
      const piece = this.chunks[0].length === step
        ? this.chunks.shift()!
        : (() => {
          const head = this.chunks[0];
          const slice = head.subarray(0, step);
          this.chunks[0] = head.subarray(step);
          return slice;
        })();
      this.buffered -= step;
      remaining -= step;
      await write(piece);
    }
  }

  async drain(): Promise<void> {
    this.chunks.length = 0;
    this.buffered = 0;
    while (await this.pull()) {
      this.chunks.length = 0;
      this.buffered = 0;
    }
  }
}

function openZstdStream(filePath: string): zlib.ZstdDecompress {
  const src = fs.createReadStream(filePath);
  const dec = zlib.createZstdDecompress();
  src.on('error', err => dec.destroy(err));
  dec.on('close', () => src.destroy());
  src.pipe(dec);
  return dec;
}

export async function verifyTarZst(archivePath: string): Promise<void> {
  const input = openZstdStream(archivePath);
  let bytes = 0;
  for await (const chunk of input) {
    // Reading through EOF validates the zstd frame checksum and truncation boundaries.
    bytes += (chunk as Buffer).length;
  }
  if (bytes === 0) throw new Error(`Empty tar.zst archive: ${archivePath}`);
}

const DISCARD_CHUNK = async () => {};

interface TarWalkHandlers {
  onPax?: (
    hdr: Buffer,
    paxBuf: Buffer,
    pax: {size?: number; path?: string}
  ) => void | Promise<void>;
  onHeader?: (
    hdr: Buffer,
    typeFlag: string,
    size: number,
    paxPath?: string
  ) => void | Promise<void>;
  onPayloadChunk: (chunk: Buffer) => Promise<void>;
  onEntryEnd?: () => void | Promise<void>;
}

async function walkTarZst(archivePath: string, handlers: TarWalkHandlers): Promise<void> {
  const dec = openZstdStream(archivePath);
  try {
    const reader = new ChunkReader(dec);
    let nextPaxSize: number | undefined;
    let nextPaxPath: string | undefined;
    for (;;) {
      const hdr = await reader.readExact(TAR_BLOCK);
      if (!hdr) break;
      if (isZeroBlock(hdr)) {
        await reader.drain();
        break;
      }
      verifyHeaderChecksum(hdr);
      const typeFlag = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
      let size = parseTarNumber(hdr, 124, 12);
      const paxPath = typeFlag !== 'x' && typeFlag !== 'g' ? nextPaxPath : undefined;
      if (nextPaxSize !== undefined && typeFlag !== 'x' && typeFlag !== 'g') {
        size = nextPaxSize;
      }
      const paddedSize = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
      if (typeFlag === 'x') {
        const paxBuf = await reader.readExact(paddedSize);
        if (!paxBuf) throw new Error(`Truncated PAX header in ${archivePath}`);
        const pax = parsePaxHeaders(paxBuf.subarray(0, size));
        nextPaxSize = pax.size ?? nextPaxSize;
        nextPaxPath = pax.path ?? nextPaxPath;
        if (handlers.onPax) await handlers.onPax(hdr, paxBuf, pax);
        continue;
      }
      if (typeFlag !== 'g') {
        nextPaxSize = undefined;
        nextPaxPath = undefined;
      }
      if (handlers.onHeader) await handlers.onHeader(hdr, typeFlag, size, paxPath);
      if (paddedSize > 0) await reader.pipeExact(paddedSize, handlers.onPayloadChunk);
      if (handlers.onEntryEnd) await handlers.onEntryEnd();
    }
  } finally {
    dec.destroy();
  }
}

export async function verifyTarZstEntries(
  archivePath: string
): Promise<{entries: number; logEntries: number; uncompressedBytes: number}> {
  let entries = 0;
  let logEntries = 0;
  let uncompressedBytes = 0;
  await walkTarZst(archivePath, {
    onHeader: (hdr, typeFlag, size, paxPath) => {
      if (typeFlag !== '0') return;
      const name = readTarEntryName(hdr, paxPath);
      entries++;
      uncompressedBytes += size;
      if (name.endsWith('.log.json')) logEntries++;
    },
    onPayloadChunk: DISCARD_CHUNK,
  });
  if (entries === 0) {
    throw new Error(`Archive contains no file entries: ${archivePath}`);
  }
  return {entries, logEntries, uncompressedBytes};
}

export interface TarEntryInput {
  name: string;
  data: Buffer;
  mtimeSeconds: number;
}

export function packTarEntries(
  entries: readonly TarEntryInput[],
  destArchive: string,
  opts: {preset?: CompressionPreset} = {}
): number {
  if (entries.length === 0) return 0;
  const parts: Buffer[] = [];
  for (const entry of entries) {
    parts.push(encodeTarHeader(entry.name, entry.data.length, entry.mtimeSeconds));
    if (entry.data.length > 0) parts.push(entry.data);
    const rem = entry.data.length % TAR_BLOCK;
    if (rem !== 0) parts.push(Buffer.alloc(TAR_BLOCK - rem));
  }
  parts.push(TAR_EOF);

  const compressed = zlib.zstdCompressSync(Buffer.concat(parts), {
    params: zstdParams(opts.preset ?? 'solid'),
  });

  fs.mkdirSync(path.dirname(destArchive), {recursive: true});
  const tmpPath = `${destArchive}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpPath, compressed);
    // Re-read and verify checksum on the written archive before atomically publishing it.
    zlib.zstdDecompressSync(fs.readFileSync(tmpPath));
    fs.renameSync(tmpPath, destArchive);
  } catch (err) {
    fs.rmSync(tmpPath, {force: true});
    throw err;
  }
  return entries.length;
}

export function packDirectoryLogs(
  srcDir: string,
  destArchive: string,
  opts: {prefix?: string; preset?: CompressionPreset} = {}
): number {
  const logFiles = fs.readdirSync(srcDir).filter(f => f.endsWith('.log.json')).sort();
  if (logFiles.length === 0) return 0;

  const prefix = opts.prefix ? opts.prefix.replace(/^\/+|\/+$/g, '') : '';
  const entries: TarEntryInput[] = logFiles.map(file => {
    const full = path.join(srcDir, file);
    const stat = fs.statSync(full);
    return {
      name: prefix ? `${prefix}/${file}` : file,
      data: fs.readFileSync(full),
      mtimeSeconds: Math.floor(stat.mtimeMs / 1000),
    };
  });
  return packTarEntries(entries, destArchive, {preset: opts.preset});
}

export async function mergeTarZst(
  inputPaths: readonly string[],
  destArchive: string,
  opts: {preset?: CompressionPreset} = {}
): Promise<number> {
  if (inputPaths.length === 0) return 0;

  fs.mkdirSync(path.dirname(destArchive), {recursive: true});
  const tmpPath = `${destArchive}.tmp.${process.pid}.${Date.now()}`;
  const compressor = zlib.createZstdCompress({params: zstdParams(opts.preset ?? 'solid')});
  const outStream = fs.createWriteStream(tmpPath);
  let pipelineErr: Error | undefined;
  const donePromise = stream.promises.pipeline(compressor, outStream).catch(err => {
    pipelineErr = err instanceof Error ? err : new Error(String(err));
  });

  const writeOut = async (chunk: Buffer): Promise<void> => {
    if (chunk.length === 0) return;
    if (pipelineErr !== undefined) throw pipelineErr;
    if (compressor.destroyed) throw new Error(`Archive output stream closed: ${destArchive}`);
    if (!compressor.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(pipelineErr ?? new Error(`Archive output stream closed: ${destArchive}`));
        };
        const cleanup = () => {
          compressor.off('drain', onDrain);
          compressor.off('error', onError);
          compressor.off('close', onClose);
        };
        compressor.once('drain', onDrain);
        compressor.once('error', onError);
        compressor.once('close', onClose);
      });
    }
  };

  let fileCount = 0;
  try {
    for (const inputPath of inputPaths) {
      await walkTarZst(inputPath, {
        onPax: async (hdr, paxBuf) => {
          await writeOut(hdr);
          await writeOut(paxBuf);
        },
        onHeader: async (hdr, typeFlag) => {
          await writeOut(hdr);
          if (typeFlag === '0') fileCount++;
        },
        onPayloadChunk: writeOut,
      });
    }

    await writeOut(TAR_EOF);
    compressor.end();
    await donePromise;
    if (pipelineErr !== undefined) throw pipelineErr;
    await verifyTarZst(tmpPath);
    fs.renameSync(tmpPath, destArchive);
    return fileCount;
  } catch (err) {
    compressor.destroy();
    await donePromise;
    fs.rmSync(tmpPath, {force: true});
    throw err;
  }
}

export async function transformTarZst(
  archivePath: string,
  transform: (entry: TarEntryInput) => TarEntryInput | undefined,
  opts: {preset?: CompressionPreset; dryRun?: boolean} = {}
): Promise<boolean> {
  const dryRun = Boolean(opts.dryRun);
  let tmpPath: string | undefined;
  let compressor: zlib.ZstdCompress | undefined;
  let donePromise: Promise<void> | undefined;
  let pipelineErr: Error | undefined;

  const ensureWriter = () => {
    if (dryRun || compressor) return;
    fs.mkdirSync(path.dirname(archivePath), {recursive: true});
    tmpPath = `${archivePath}.tmp.${process.pid}.${Date.now()}`;
    compressor = zlib.createZstdCompress({params: zstdParams(opts.preset ?? 'solid')});
    const outStream = fs.createWriteStream(tmpPath);
    donePromise = stream.promises.pipeline(compressor, outStream).catch(err => {
      pipelineErr = err instanceof Error ? err : new Error(String(err));
    });
  };

  const writeOut = async (chunk: Buffer): Promise<void> => {
    if (dryRun || chunk.length === 0) return;
    ensureWriter();
    if (pipelineErr !== undefined) throw pipelineErr;
    const comp = compressor!;
    if (comp.destroyed) throw new Error(`Archive output stream closed: ${archivePath}`);
    if (!comp.write(chunk)) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: Error) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(pipelineErr ?? new Error(`Archive output stream closed: ${archivePath}`));
        };
        const cleanup = () => {
          comp.off('drain', onDrain);
          comp.off('error', onError);
          comp.off('close', onClose);
        };
        comp.once('drain', onDrain);
        comp.once('error', onError);
        comp.once('close', onClose);
      });
    }
  };

  let changed = false;
  let pendingPax: Array<{hdr: Buffer; paxBuf: Buffer}> = [];
  let curFile: {
    hdr: Buffer;
    name: string;
    size: number;
    mtimeSeconds: number;
    chunks: Buffer[];
    pax: Array<{hdr: Buffer; paxBuf: Buffer}>;
  } | undefined;

  try {
    await walkTarZst(archivePath, {
      onPax: (hdr, paxBuf) => {
        pendingPax.push({hdr, paxBuf});
      },
      onHeader: async (hdr, typeFlag, size, paxPath) => {
        const pax = pendingPax;
        pendingPax = [];
        if (typeFlag === '0') {
          curFile = {
            hdr,
            name: readTarEntryName(hdr, paxPath),
            size,
            mtimeSeconds: parseTarNumber(hdr, 136, 12),
            chunks: [],
            pax,
          };
          return;
        }
        curFile = undefined;
        for (const p of pax) {
          await writeOut(p.hdr);
          await writeOut(p.paxBuf);
        }
        await writeOut(hdr);
      },
      onPayloadChunk: async chunk => {
        if (curFile) {
          curFile.chunks.push(chunk);
        } else {
          await writeOut(chunk);
        }
      },
      onEntryEnd: async () => {
        if (!curFile) return;
        const file = curFile;
        curFile = undefined;
        const raw = file.chunks.length === 1
          ? file.chunks[0]
          : Buffer.concat(file.chunks);
        const data = raw.subarray(0, file.size);
        const next = transform({
          name: file.name,
          data,
          mtimeSeconds: file.mtimeSeconds,
        });
        if (next) {
          changed = true;
          if (!dryRun) {
            await writeOut(encodeTarHeader(next.name, next.data.length, next.mtimeSeconds));
            if (next.data.length > 0) await writeOut(next.data);
            const rem = next.data.length % TAR_BLOCK;
            if (rem !== 0) await writeOut(Buffer.alloc(TAR_BLOCK - rem));
          }
        } else if (!dryRun) {
          for (const p of file.pax) {
            await writeOut(p.hdr);
            await writeOut(p.paxBuf);
          }
          await writeOut(file.hdr);
          if (raw.length > 0) await writeOut(raw);
        }
      },
    });

    if (dryRun || !changed) {
      if (compressor) {
        compressor.destroy();
        await donePromise;
      }
      if (tmpPath) fs.rmSync(tmpPath, {force: true});
      return changed;
    }

    await writeOut(TAR_EOF);
    compressor!.end();
    await donePromise;
    if (pipelineErr !== undefined) throw pipelineErr;
    await verifyTarZst(tmpPath!);
    fs.renameSync(tmpPath!, archivePath);
    return true;
  } catch (err) {
    if (compressor) {
      compressor.destroy();
      await donePromise;
    }
    if (tmpPath) fs.rmSync(tmpPath, {force: true});
    throw err;
  }
}

export function listTarZstEntries(
  archivePath: string
): Array<{name: string; data: Buffer; mtimeSeconds: number}> {
  const tarBuf = zlib.zstdDecompressSync(fs.readFileSync(archivePath));
  const entries: Array<{name: string; data: Buffer; mtimeSeconds: number}> = [];
  let offset = 0;
  while (offset + TAR_BLOCK <= tarBuf.length) {
    const hdr = tarBuf.subarray(offset, offset + TAR_BLOCK);
    offset += TAR_BLOCK;
    if (isZeroBlock(hdr)) break;
    verifyHeaderChecksum(hdr);
    const size = parseTarNumber(hdr, 124, 12);
    const mtimeSeconds = parseTarNumber(hdr, 136, 12);
    const typeFlag = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
    const rawName = readCString(hdr, 0, 100);
    const magic = readCString(hdr, 257, 263);
    const prefix = magic.startsWith('ustar') ? readCString(hdr, 345, 500) : '';
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const padded = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    const data = tarBuf.subarray(offset, offset + size);
    offset += padded;
    if (typeFlag === '0') entries.push({name, data, mtimeSeconds});
  }
  return entries;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  let preset: CompressionPreset = 'solid';
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--preset=')) {
      const val = a.slice('--preset='.length);
      if (val !== 'fast' && val !== 'rolling' && val !== 'solid') {
        throw new Error(`Invalid --preset value: ${val}`);
      }
      preset = val;
    } else {
      positional.push(a);
    }
  }
  if (cmd === 'merge' && positional.length >= 2) {
    const [dest, ...inputs] = positional;
    void mergeTarZst(inputs, dest, {preset}).catch(err => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
  } else {
    console.error(
      'Usage: archive merge [--preset=solid|rolling|fast] <dest.tar.zst> <in1.tar.zst> [...]'
    );
    process.exit(2);
  }
}
