#!/usr/bin/env node
// Make an age (https://age-encryption.org) X25519 key pair for Hangar backups,
// without installing age. Run it on YOUR computer, not on the server:
//
//   node tools/age-keygen.mjs <private-key-file>
//
// Writes the private key to <private-key-file> (mode 600) in age's standard
// identity format and prints ONLY the public key ("age1..."). Put the public
// key in hangar.env (HANGAR_BACKUP_AGE_RECIPIENT); keep the private key off
// the server (password manager). Restores need it.

import crypto from 'node:crypto';
import fs from 'node:fs';

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';

function polymod(values) {
  const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const v of values) {
    const b = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i];
  }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [
  ...[...hrp].map((c) => c.charCodeAt(0) >> 5),
  0,
  ...[...hrp].map((c) => c.charCodeAt(0) & 31),
];

function toWords(bytes) {
  let acc = 0;
  let bits = 0;
  const out = [];
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31);
  return out;
}

// Bech32 (BIP 173), as age uses it (no length limit).
export function bech32(hrp, bytes) {
  const data = toWords(bytes);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...checksum].map((d) => CHARSET[d]).join('')}`;
}

export function ageKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const d = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url');
  const x = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  return { identity: bech32('age-secret-key-', d).toUpperCase(), recipient: bech32('age', x) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const file = process.argv[2];
  if (!file) {
    console.error('usage: node tools/age-keygen.mjs <private-key-file>');
    process.exit(2);
  }
  if (fs.existsSync(file)) {
    console.error(`${file} already exists; not overwriting it`);
    process.exit(1);
  }
  const { identity, recipient } = ageKeyPair();
  fs.writeFileSync(file, `# created: ${new Date().toISOString()}\n# public key: ${recipient}\n${identity}\n`, {
    mode: 0o600,
  });
  console.log(`private key written to ${file} (600). Keep it safe and off the server.`);
  console.log(`public key: ${recipient}`);
}
