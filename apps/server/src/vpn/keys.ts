// WireGuard's keys (Curve25519), made with Node's own crypto.

import crypto from 'node:crypto';

// A raw private key as PKCS #8, which is what Node reads: this, then its 32 bytes.
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const raw = (jwk: string | undefined) => Buffer.from(jwk ?? '', 'base64url').toString('base64');

export const KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

export function newKey(): { privateKey: string; publicKey: string } {
  const jwk = crypto.generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { privateKey: raw(jwk.d), publicKey: raw(jwk.x) };
}

export function publicKeyOf(privateKey: string): string {
  const der = Buffer.concat([PKCS8, Buffer.from(privateKey, 'base64')]);
  return raw(crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }).export({ format: 'jwk' }).x);
}

export const newPresharedKey = () => crypto.randomBytes(32).toString('base64');
