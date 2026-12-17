// RS256 JSON Web Tokens with node:crypto (used by Google Play and Samsung Galaxy Store).

import { createPrivateKey, createSign } from 'node:crypto';

const b64url = (input) => Buffer.from(input).toString('base64url');

/**
 * Accept a PEM private key in the forms people paste into CI secrets:
 * real newlines, literal "\n", or the whole PEM base64-encoded once more.
 */
export function normalizePrivateKey(value) {
  if (!value) throw new Error('private key is empty');
  let text = String(value).trim();
  if (!text.includes('-----BEGIN')) {
    const decoded = Buffer.from(text, 'base64').toString('utf8');
    if (decoded.includes('-----BEGIN')) text = decoded.trim();
  }
  text = text.replace(/\\n/g, '\n');
  if (!text.includes('-----BEGIN')) {
    // A bare base64 body: wrap it as PKCS#8.
    const body = text.replace(/\s+/g, '').match(/.{1,64}/g)?.join('\n');
    text = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
  }
  try {
    createPrivateKey(text);
  } catch (error) {
    throw new Error(`the private key could not be read (${error.message.split('\n')[0]})`);
  }
  return text;
}

export function signJwt(claims, privateKey, { kid } = {}) {
  const header = { alg: 'RS256', typ: 'JWT' };
  if (kid) header.kid = kid;
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(privateKey).toString('base64url')}`;
}

export function decodeJwt(token) {
  const [h, c] = token.split('.');
  return { header: JSON.parse(Buffer.from(h, 'base64url')), claims: JSON.parse(Buffer.from(c, 'base64url')) };
}
