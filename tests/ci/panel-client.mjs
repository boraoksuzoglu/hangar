// The panel's API as an admin, for the E2E tests: signs in once, keeps the
// cookies and types the codes of the second step.

import crypto from 'node:crypto';
import http from 'node:http';

/** `host`: the panel's name, with its port. `port()`: where it is reached on this machine. */
export function panelClient(host, port) {
  const jar = new Map();
  function api(method, url, body, raw) {
    const data = raw ?? (body === undefined ? '' : JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: port(),
          method,
          path: `/api${url}`,
          headers: {
            host,
            'x-hangar': '1',
            cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
            'content-length': Buffer.byteLength(data),
            ...(raw ? {} : { 'content-type': 'application/json' }),
          },
        },
        (res) => {
          for (const c of res.headers['set-cookie'] ?? []) {
            const [, k, v] = /^([^=]+)=([^;]*)/.exec(c);
            jar.set(k, v);
          }
          let s = '';
          res.on('data', (d) => (s += d));
          res.on('end', () => {
            let json;
            try {
              json = JSON.parse(s);
            } catch {
              json = { text: s };
            }
            resolve({ status: res.statusCode, ...json });
          });
        },
      );
      req.on('error', reject);
      req.end(data);
    });
  }
  async function must(method, url, body, raw) {
    const r = await api(method, url, body, raw);
    if (r.status >= 400) throw new Error(`${method} ${url}: ${r.status} ${JSON.stringify(r)}`);
    return r;
  }
  let totpSecret = '';
  function totp() {
    const bits = [...totpSecret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0'));
    const key = Buffer.from(
      bits
        .join('')
        .match(/.{8}/g)
        .map((b) => parseInt(b, 2)),
    );
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const h = crypto.createHmac('sha1', key).update(msg).digest();
    return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
  }
  // Moves ask for a code that is at most 10 minutes old. A code works once
  // (wrong ones are counted), so wait for the next one.
  const slot = () => Math.floor(Date.now() / 30_000);
  let used = 0;
  async function freshCode() {
    if (slot() - used < 10) return;
    await sendCode((code) => must('POST', '/me/reauth', { method: 'totp', code }));
  }
  async function sendCode(send) {
    while (slot() <= used) await new Promise((r) => setTimeout(r, 1000));
    used = slot();
    await send(totp());
  }

  /** The first admin, from the one-time setup link, with the second step on. */
  async function firstAdmin(token, email) {
    await must('POST', '/setup', { token, email, password: crypto.randomBytes(16).toString('hex') });
    totpSecret = (await must('POST', '/me/2fa/totp/start', {})).secret;
    await sendCode((code) => must('POST', '/me/2fa/totp/confirm', { code }));
    await sendCode((code) => must('POST', '/me/reauth', { method: 'totp', code }));
  }

  return { api, must, freshCode, firstAdmin };
}
