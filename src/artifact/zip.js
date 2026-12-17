// Read-only ZIP reader (APK, AAB and APKS files are ZIP archives).
// Reads only the central directory and the entries asked for, so large bundles stay on disk.
// Supports stored and deflated entries and ZIP64 archives.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export class ZipError extends Error {}

function readAt(fd, position, length) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done);
    if (n === 0) break;
    done += n;
  }
  return done === length ? buf : buf.subarray(0, done);
}

export class ZipFile {
  /** @param {string} file */
  constructor(file) {
    this.file = file;
    this.fd = openSync(file, 'r');
    this.size = fstatSync(this.fd).size;
    try {
      this.#readDirectory();
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #readDirectory() {
    if (this.size < 22) throw new ZipError('not a ZIP file (too small)');
    const tailLen = Math.min(this.size, 65_535 + 22);
    const tail = readAt(this.fd, this.size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new ZipError('not a ZIP file (no end of central directory)');
    this.eocdOffset = this.size - tailLen + eocd;
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locPos = this.eocdOffset - 20;
      const loc = readAt(this.fd, locPos, 20);
      if (loc.readUInt32LE(0) !== ZIP64_LOCATOR_SIG) throw new ZipError('broken ZIP64 archive');
      const z64Pos = Number(loc.readBigUInt64LE(8));
      const z64 = readAt(this.fd, z64Pos, 56);
      if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new ZipError('broken ZIP64 end record');
      count = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOffset = Number(z64.readBigUInt64LE(48));
    }
    this.cdOffset = cdOffset;
    this.cdSize = cdSize;
    const cd = readAt(this.fd, cdOffset, cdSize);
    this.entries = new Map();
    let p = 0;
    for (let i = 0; i < count; i += 1) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CDH_SIG) throw new ZipError('broken central directory');
      const method = cd.readUInt16LE(p + 10);
      let compressedSize = cd.readUInt32LE(p + 20);
      let uncompressedSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localOffset = cd.readUInt32LE(p + 42);
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      // ZIP64 extra field (0x0001) holds the real sizes / offset when the 32-bit ones are maxed out.
      let e = p + 46 + nameLen;
      const extraEnd = e + extraLen;
      while (e + 4 <= extraEnd) {
        const id = cd.readUInt16LE(e);
        const len = cd.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let q = e + 4;
          if (uncompressedSize === 0xffffffff) { uncompressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (compressedSize === 0xffffffff) { compressedSize = Number(cd.readBigUInt64LE(q)); q += 8; }
          if (localOffset === 0xffffffff) { localOffset = Number(cd.readBigUInt64LE(q)); }
        }
        e += 4 + len;
      }
      this.entries.set(name, { name, method, compressedSize, uncompressedSize, localOffset });
      p = extraEnd + commentLen;
    }
  }

  names() {
    return [...this.entries.keys()];
  }

  has(name) {
    return this.entries.has(name);
  }

  /** Read and decompress one entry. */
  read(name, { maxBytes = 64 * 1024 * 1024 } = {}) {
    const entry = this.entries.get(name);
    if (!entry) throw new ZipError(`${name} is not in the archive`);
    if (entry.uncompressedSize > maxBytes) throw new ZipError(`${name} is too large to read (${entry.uncompressedSize} bytes)`);
    const lfh = readAt(this.fd, entry.localOffset, 30);
    if (lfh.readUInt32LE(0) !== LFH_SIG) throw new ZipError(`broken local header for ${name}`);
    const dataStart = entry.localOffset + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28);
    const raw = readAt(this.fd, dataStart, entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return inflateRawSync(raw);
    throw new ZipError(`${name} uses unsupported compression method ${entry.method}`);
  }

  /** Raw bytes between two offsets (used to find the APK Signing Block). */
  readRange(start, length) {
    return readAt(this.fd, start, length);
  }

  close() {
    if (this.fd !== undefined) {
      closeSync(this.fd);
      this.fd = undefined;
    }
  }
}

export function withZip(file, fn) {
  const zip = new ZipFile(file);
  try {
    return fn(zip);
  } finally {
    zip.close();
  }
}
