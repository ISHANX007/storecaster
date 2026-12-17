// Builds real-format APK and AAB files for tests, from scratch, with no Android tools:
// ZIP archives, binary XML (AXML) manifests, aapt2 protobuf manifests, a self-signed X.509
// certificate, an APK Signature Scheme v2 block and a PKCS#7 (v1 / bundle) signature file.

import { createHash, createSign, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

// ---------- ZIP ---------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * @param {{name:string, data:Buffer|string, store?:boolean}[]} entries
 * @param {{ beforeCd?: Buffer }} o  bytes placed between the last entry and the central directory
 */
export function makeZip(entries, { beforeCd } = {}) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
    const name = Buffer.from(e.name);
    const method = e.store ? 0 : 8;
    const body = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + body.length;
  }
  const extra = beforeCd || Buffer.alloc(0);
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset + extra.length, 16);
  return Buffer.concat([...locals, extra, cdBuf, eocd]);
}

// ---------- AXML (binary XML in APKs) ---------------------------------------------

const IDS = {
  name: 0x01010003,
  label: 0x01010001,
  debuggable: 0x0101000c,
  versionCode: 0x0101021b,
  versionName: 0x0101021c,
  minSdkVersion: 0x0101020c,
  targetSdkVersion: 0x01010270,
};
const T_STRING = 0x03;
const T_DEC = 0x10;
const T_BOOL = 0x12;

function stringPool(strings, utf8) {
  const datas = strings.map((s) => {
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8');
      const len = (n) => (n < 0x80 ? Buffer.from([n]) : Buffer.from([0x80 | (n >> 8), n & 0xff]));
      return Buffer.concat([len([...s].length), len(bytes.length), bytes, Buffer.from([0])]);
    }
    const chars = Buffer.from(s, 'utf16le');
    const head = Buffer.alloc(2);
    head.writeUInt16LE(s.length);
    return Buffer.concat([head, chars, Buffer.alloc(2)]);
  });
  const offsets = Buffer.alloc(4 * strings.length);
  let o = 0;
  datas.forEach((d, i) => {
    offsets.writeUInt32LE(o, i * 4);
    o += d.length;
  });
  let body = Buffer.concat(datas);
  if (body.length % 4) body = Buffer.concat([body, Buffer.alloc(4 - (body.length % 4))]);
  const header = Buffer.alloc(28);
  header.writeUInt16LE(0x0001, 0);
  header.writeUInt16LE(28, 2);
  header.writeUInt32LE(28 + offsets.length + body.length, 4);
  header.writeUInt32LE(strings.length, 8);
  header.writeUInt32LE(0, 12);
  header.writeUInt32LE(utf8 ? 1 << 8 : 0, 16);
  header.writeUInt32LE(28 + offsets.length, 20);
  header.writeUInt32LE(0, 24);
  return Buffer.concat([header, offsets, body]);
}

/** Encode a manifest tree as Android binary XML. */
export function encodeAxml(m, { utf8 = false, stripNames = false } = {}) {
  const idNames = Object.keys(IDS);
  const strings = idNames.map((n) => (stripNames ? '' : n));
  const idx = (s) => {
    let i = strings.indexOf(s, idNames.length);
    if (i < 0) {
      strings.push(s);
      i = strings.length - 1;
    }
    return i;
  };
  const attrIdx = (n) => (IDS[n] ? idNames.indexOf(n) : idx(n));
  const ANDROID = 'http://schemas.android.com/apk/res/android';
  const nsUri = idx(ANDROID);
  const nsPrefix = idx('android');
  const chunks = [];
  const startEl = (name, attrs) => {
    const list = Object.entries(attrs).filter(([, v]) => v !== undefined);
    const buf = Buffer.alloc(36 + 20 * list.length);
    buf.writeUInt16LE(0x0102, 0);
    buf.writeUInt16LE(16, 2);
    buf.writeUInt32LE(buf.length, 4);
    buf.writeUInt32LE(1, 8);
    buf.writeInt32LE(-1, 12);
    buf.writeInt32LE(-1, 16); // ns
    buf.writeUInt32LE(idx(name), 20);
    buf.writeUInt16LE(20, 24);
    buf.writeUInt16LE(20, 26);
    buf.writeUInt16LE(list.length, 28);
    list.forEach(([k, v], i) => {
      const a = 36 + i * 20;
      buf.writeInt32LE(IDS[k] ? nsUri : -1, a);
      buf.writeUInt32LE(attrIdx(k), a + 4);
      buf.writeUInt16LE(8, a + 12);
      if (typeof v === 'string') {
        const s = idx(v);
        buf.writeInt32LE(s, a + 8);
        buf[a + 15] = T_STRING;
        buf.writeUInt32LE(s, a + 16);
      } else if (typeof v === 'boolean') {
        buf.writeInt32LE(-1, a + 8);
        buf[a + 15] = T_BOOL;
        buf.writeUInt32LE(v ? 0xffffffff : 0, a + 16);
      } else {
        buf.writeInt32LE(-1, a + 8);
        buf[a + 15] = T_DEC;
        buf.writeInt32LE(v, a + 16);
      }
    });
    chunks.push(buf);
  };
  const endEl = (name) => {
    const buf = Buffer.alloc(24);
    buf.writeUInt16LE(0x0103, 0);
    buf.writeUInt16LE(16, 2);
    buf.writeUInt32LE(24, 4);
    buf.writeInt32LE(-1, 12);
    buf.writeInt32LE(-1, 16);
    buf.writeUInt32LE(idx(name), 20);
    chunks.push(buf);
  };
  const ns = (type) => {
    const buf = Buffer.alloc(24);
    buf.writeUInt16LE(type, 0);
    buf.writeUInt16LE(16, 2);
    buf.writeUInt32LE(24, 4);
    buf.writeInt32LE(-1, 12);
    buf.writeUInt32LE(nsPrefix, 16);
    buf.writeUInt32LE(nsUri, 20);
    chunks.push(buf);
  };
  const walk = (node) => {
    startEl(node.name, node.attrs || {});
    for (const c of node.children || []) walk(c);
    endEl(node.name);
  };
  ns(0x0100);
  walk(m);
  ns(0x0101);
  const pool = stringPool(strings, utf8);
  const resMap = Buffer.alloc(8 + 4 * idNames.length);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(resMap.length, 4);
  idNames.forEach((n, i) => resMap.writeUInt32LE(IDS[n], 8 + i * 4));
  const body = Buffer.concat([pool, resMap, ...chunks]);
  const head = Buffer.alloc(8);
  head.writeUInt16LE(0x0003, 0);
  head.writeUInt16LE(8, 2);
  head.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([head, body]);
}

// ---------- protobuf manifest (inside AAB) --------------------------------------

function varint(n) {
  let v = BigInt(n);
  if (v < 0n) v += 1n << 64n;
  const out = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}
const key = (field, wire) => varint((field << 3) | wire);
const pbBytes = (field, buf) => Buffer.concat([key(field, 2), varint(buf.length), buf]);
const pbStr = (field, s) => pbBytes(field, Buffer.from(s, 'utf8'));
const pbVar = (field, n) => Buffer.concat([key(field, 0), varint(n)]);

export function encodeProtoXml(node) {
  const attrs = Object.entries(node.attrs || {})
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => {
      const parts = [];
      if (IDS[k]) parts.push(pbStr(1, 'http://schemas.android.com/apk/res/android'));
      parts.push(pbStr(2, k));
      if (typeof v === 'string') parts.push(pbStr(3, v));
      else {
        parts.push(pbStr(3, String(v)));
        const prim = typeof v === 'boolean' ? pbVar(8, v ? 1 : 0) : pbVar(6, v);
        parts.push(pbBytes(6, pbBytes(7, prim)));
      }
      if (IDS[k]) parts.push(pbVar(5, IDS[k]));
      return pbBytes(4, Buffer.concat(parts));
    });
  const children = (node.children || []).map((c) => pbBytes(5, encodeProtoXml(c)));
  const element = Buffer.concat([pbStr(3, node.name), ...attrs, ...children]);
  return pbBytes(1, element);
}

// ---------- manifest tree ---------------------------------------------------------

export function manifestTree({
  packageName = 'com.example.hello',
  versionCode = 42,
  versionName = '1.4.0',
  minSdk = 24,
  targetSdk = 35,
  debuggable,
  label = 'Hello',
  permissions = ['android.permission.INTERNET'],
} = {}) {
  return {
    name: 'manifest',
    attrs: { versionCode, versionName, package: packageName },
    children: [
      { name: 'uses-sdk', attrs: { minSdkVersion: minSdk, targetSdkVersion: targetSdk } },
      ...permissions.map((p) => ({ name: 'uses-permission', attrs: { name: p } })),
      { name: 'application', attrs: { label, debuggable } },
    ],
  };
}

// ---------- certificates and signatures --------------------------------------------

function der(tag, ...content) {
  const body = Buffer.concat(content.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c))));
  const n = body.length;
  let len;
  if (n < 0x80) len = Buffer.from([n]);
  else if (n < 0x100) len = Buffer.from([0x81, n]);
  else if (n < 0x10000) len = Buffer.from([0x82, n >> 8, n & 0xff]);
  else len = Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...c) => der(0x30, ...c);
const set = (...c) => der(0x31, ...c);
const oid = (hex) => der(0x06, Buffer.from(hex, 'hex'));
const utf8 = (s) => der(0x0c, Buffer.from(s, 'utf8'));
const printable = (s) => der(0x13, Buffer.from(s));
const SHA256_RSA = seq(oid('2a864886f70d01010b'), der(0x05));

let cachedKeys;
function keys() {
  cachedKeys ||= generateKeyPairSync('rsa', { modulusLength: 2048 });
  return cachedKeys;
}

/** A real self-signed X.509 certificate (DER) with the given subject. */
export function makeCert({ cn = 'Hello Release', o = 'Example', c = 'IN', serial = 7 } = {}) {
  const { publicKey, privateKey } = keys();
  const name = seq(set(seq(oid('550406'), printable(c))), set(seq(oid('55040a'), utf8(o))), set(seq(oid('550403'), utf8(cn))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([serial])),
    SHA256_RSA,
    name,
    seq(der(0x17, Buffer.from('250101000000Z')), der(0x17, Buffer.from('491231000000Z'))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
  );
  const signer = createSign('sha256');
  signer.update(tbs);
  const sig = signer.sign(privateKey);
  const cert = seq(tbs, SHA256_RSA, der(0x03, Buffer.concat([Buffer.from([0]), sig])));
  new X509Certificate(cert); // throws if we built it wrong
  return cert;
}

export const certSha256 = (cert) => createHash('sha256').update(cert).digest('hex').toUpperCase().match(/../g).join(':');

const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const lp = (buf) => Buffer.concat([u32(buf.length), buf]);

/** An APK Signing Block holding a v2 (and optionally v3) signer with this certificate. */
export function signingBlock(cert, { schemes = [0x7109871a] } = {}) {
  const signedData = Buffer.concat([lp(lp(Buffer.alloc(40))), lp(lp(cert)), lp(Buffer.alloc(0))]);
  const signer = Buffer.concat([lp(signedData), lp(Buffer.alloc(8)), lp(Buffer.alloc(16))]);
  const value = lp(lp(signer));
  const pairs = Buffer.concat(
    schemes.map((id) => {
      const head = Buffer.alloc(12);
      head.writeBigUInt64LE(BigInt(4 + value.length), 0);
      head.writeUInt32LE(id, 8);
      return Buffer.concat([head, value]);
    }),
  );
  const size = BigInt(pairs.length + 8 + 16);
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeBigUInt64LE(size);
  return Buffer.concat([sizeBuf, pairs, sizeBuf, Buffer.from('APK Sig Block 42')]);
}

/** A PKCS#7 SignedData file like META-INF/CERT.RSA (only the parts readers look at). */
export function pkcs7(cert) {
  const signedData = seq(der(0x02, Buffer.from([1])), set(), seq(oid('2a864886f70d010701')), der(0xa0, cert), set());
  return seq(oid('2a864886f70d010702'), der(0xa0, signedData));
}

// ---------- whole files -------------------------------------------------------------

export function tmpDir(prefix = 'storecaster-test-') {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Write an APK.
 * @param {string} file
 * @param {object} o manifest options + { cert, signed: true, v1: false, abis: [], utf8, stripNames, size }
 */
export function writeApk(file, o = {}) {
  const cert = o.cert || makeCert(o.debugKey ? { cn: 'Android Debug', o: 'Android', c: 'US' } : {});
  const entries = [
    { name: 'AndroidManifest.xml', data: encodeAxml(manifestTree(o), o) },
    { name: 'classes.dex', data: Buffer.alloc(o.size || 2048, 7), store: Boolean(o.size) },
    { name: 'resources.arsc', data: Buffer.alloc(64), store: true },
    ...(o.abis || []).map((abi) => ({ name: `lib/${abi}/libhello.so`, data: Buffer.alloc(32, 1) })),
  ];
  if (o.v1) entries.push({ name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\n' }, { name: 'META-INF/CERT.RSA', data: pkcs7(cert) });
  const signed = o.signed !== false;
  writeFileSync(file, makeZip(entries, { beforeCd: signed && !o.v1Only ? signingBlock(cert, o) : undefined }));
  return { file, cert };
}

/** Write an AAB (protobuf manifest, JAR-signed like a real release bundle). */
export function writeAab(file, o = {}) {
  const cert = o.cert || makeCert(o.debugKey ? { cn: 'Android Debug', o: 'Android', c: 'US' } : {});
  const entries = [
    { name: 'BundleConfig.pb', data: Buffer.from([0x0a, 0x00]) },
    { name: 'base/manifest/AndroidManifest.xml', data: encodeProtoXml(manifestTree(o)) },
    { name: 'base/dex/classes.dex', data: Buffer.alloc(o.size || 4096, 3), store: Boolean(o.size) },
    ...(o.abis || []).map((abi) => ({ name: `base/lib/${abi}/libhello.so`, data: Buffer.alloc(32, 1) })),
    ...(o.modules || []).map((m) => ({ name: `${m}/manifest/AndroidManifest.xml`, data: encodeProtoXml({ name: 'manifest', attrs: { package: o.packageName || 'com.example.hello' } }) })),
  ];
  if (o.signed !== false) entries.push({ name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\r\n' }, { name: 'META-INF/UPLOAD.RSA', data: pkcs7(cert) });
  writeFileSync(file, makeZip(entries));
  return { file, cert };
}
