// Finds who signed an APK or AAB, without apksigner or Java.
// - APK Signature Scheme v2 / v3 / v3.1: the APK Signing Block just before the ZIP central directory.
// - JAR signing (v1, and how .aab files are signed): the PKCS#7 file in META-INF/.
// We report the SHA-256 of the signing certificate (the value Play Console and apksigner show)
// and flag debug certificates, which every store rejects.

import { createHash } from 'node:crypto';

const BLOCK_MAGIC = 'APK Sig Block 42';
const IDS = { 0x7109871a: 'v2', 0xf05368c0: 'v3', 0x1b93ad61: 'v3.1' };

function lenPrefixed(buf, p) {
  const len = buf.readUInt32LE(p);
  return [buf.subarray(p + 4, p + 4 + len), p + 4 + len];
}

/** Read the APK Signing Block. Returns { schemes: [...], certs: [Buffer DER] } or null. */
export function readSigningBlock(zip) {
  const cdOffset = zip.cdOffset;
  if (cdOffset < 32) return null;
  const footer = zip.readRange(cdOffset - 24, 24);
  if (footer.toString('latin1', 8, 24) !== BLOCK_MAGIC) return null;
  const blockSize = Number(footer.readBigUInt64LE(0));
  const start = cdOffset - blockSize - 8;
  if (start < 0 || blockSize > 64 * 1024 * 1024) return null;
  const block = zip.readRange(start, blockSize + 8);
  if (Number(block.readBigUInt64LE(0)) !== blockSize) return null;
  const schemes = [];
  const certs = [];
  let p = 8;
  const end = block.length - 24;
  while (p + 12 <= end) {
    const pairLen = Number(block.readBigUInt64LE(p));
    const id = block.readUInt32LE(p + 8);
    const value = block.subarray(p + 12, p + 8 + pairLen);
    p += 8 + pairLen;
    const scheme = IDS[id];
    if (!scheme) continue;
    schemes.push(scheme);
    if (certs.length) continue;
    try {
      // signers -> signer -> signed data -> (digests, certificates)
      const [signers] = lenPrefixed(value, 0);
      const [signer] = lenPrefixed(signers, 0);
      const [signedData] = lenPrefixed(signer, 0);
      const [, afterDigests] = lenPrefixed(signedData, 0);
      const [certSeq] = lenPrefixed(signedData, afterDigests);
      const [cert] = lenPrefixed(certSeq, 0);
      if (cert.length) certs.push(Buffer.from(cert));
    } catch {
      /* malformed scheme block: ignore it, other schemes may still work */
    }
  }
  return { schemes, certs };
}

// --- tiny DER reader -------------------------------------------------------

export function derRead(buf, p) {
  const tag = buf[p];
  let len = buf[p + 1];
  let head = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error('unsupported DER length');
    len = 0;
    for (let i = 0; i < n; i += 1) len = len * 256 + buf[p + 2 + i];
    head += n;
  }
  return { tag, start: p, contentStart: p + head, end: p + head + len };
}

function children(buf, node) {
  const out = [];
  let p = node.contentStart;
  while (p < node.end) {
    const c = derRead(buf, p);
    out.push(c);
    p = c.end;
  }
  return out;
}

/** Extract the certificates from a PKCS#7 SignedData file (META-INF/*.RSA|DSA|EC). */
export function certsFromPkcs7(buf) {
  const contentInfo = derRead(buf, 0);
  const [, explicit] = children(buf, contentInfo); // OID, [0]
  if (!explicit || explicit.tag !== 0xa0) return [];
  const [signedData] = children(buf, explicit);
  const parts = children(buf, signedData);
  const certSet = parts.find((n) => n.tag === 0xa0); // [0] IMPLICIT certificates
  if (!certSet) return [];
  return children(buf, certSet).map((c) => Buffer.from(buf.subarray(c.start, c.end)));
}

/** Pull the subject common name (CN) and organisation out of an X.509 certificate, best effort. */
export function certSubject(der) {
  const out = {};
  const want = { '550403': 'CN', '55040a': 'O', '550406': 'C' };
  // Subject is the 6th field of TBSCertificate (after version, serial, sigAlg, issuer, validity).
  try {
    const cert = derRead(der, 0);
    const [tbs] = children(der, cert);
    const fields = children(der, tbs);
    const offset = fields[0].tag === 0xa0 ? 1 : 0;
    const subject = fields[offset + 4];
    for (const rdn of children(der, subject)) {
      for (const atv of children(der, rdn)) {
        const [oid, val] = children(der, atv);
        const key = want[der.subarray(oid.contentStart, oid.end).toString('hex')];
        if (key) out[key] = der.toString('utf8', val.contentStart, val.end);
      }
    }
  } catch {
    /* unusual certificate layout */
  }
  return out;
}

export function describeCert(der) {
  const subject = certSubject(der);
  const sha256 = createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');
  const debug = /android debug/i.test(subject.CN || '');
  return { sha256, subject, debug };
}

/** Signing info for an open ZipFile. */
export function readSigning(zip) {
  const result = { schemes: [], certificate: null };
  const block = readSigningBlock(zip);
  let der = null;
  if (block) {
    result.schemes.push(...block.schemes);
    der = block.certs[0] || null;
  }
  const v1 = zip.names().find((n) => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(n));
  if (v1) {
    result.schemes.unshift('v1');
    if (!der) {
      try {
        der = certsFromPkcs7(zip.read(v1))[0] || null;
      } catch {
        der = null;
      }
    }
  }
  if (der) result.certificate = describeCert(der);
  return result;
}
