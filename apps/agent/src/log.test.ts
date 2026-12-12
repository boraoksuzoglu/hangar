import test from 'node:test';
import assert from 'node:assert/strict';
import { configureLog, log, redact } from './log.ts';

function capture(fn: () => void): string {
  const out: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
  process.stderr.write = ((s: string) => (out.push(s), true)) as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stdout.write = o;
    process.stderr.write = e;
  }
  return out.join('');
}

test('token-like strings are redacted', () => {
  const cases: [string, RegExp][] = [
    ['token hgr_abcdefgh12345678 used', /hgr_\[redacted\]/],
    ['Authorization: Bearer abcdefghijklmnop', /Bearer \[redacted\]/],
    ['key AGE-SECRET-KEY-1QQQQQQQQQQQQQQQ', /AGE-SECRET-KEY-1\[redacted\]/],
    ['https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/send', /123456789:\[redacted\]/],
    ['git clone https://x-access-token:ghs_secret123@github.com/a/b', /x-access-token:\[redacted\]@/],
    ['GET /hook?token=abc123&x=1', /token=\[redacted\]&x=1/],
    ['ghp_0123456789abcdef and sbp_0123456789abcdef', /ghp_\[redacted\] and sbp_\[redacted\]/],
  ];
  for (const [input, want] of cases) assert.match(redact(input), want, input);
  assert.equal(redact('nothing secret here: 12:30'), 'nothing secret here: 12:30');
});

test('text and JSON lines, levels, redacted fields', () => {
  configureLog({ level: 'info', format: 'text' });
  assert.equal(
    capture(() => log.info('deploy', 'web is live', 3)),
    'INFO  deploy: web is live 3\n',
  );
  assert.equal(
    capture(() => log.debug('deploy', 'hidden')),
    '',
  );
  configureLog({ format: 'json' });
  const line = JSON.parse(
    capture(() => log.error('pitr', 'failed', { token: 'hgr_x', n: 1 }, new Error('boom hgn_abcdefgh1234'))),
  );
  assert.equal(line.level, 'error');
  assert.equal(line.scope, 'pitr');
  assert.equal(line.msg, 'failed {"token":"[redacted]","n":1} boom hgn_[redacted]');
  assert.match(line.stack, /boom hgn_\[redacted\]/);
  assert.ok(Date.parse(line.time));
  configureLog({ level: 'warn', format: 'text' });
  assert.equal(
    capture(() => log.info('x', 'quiet')),
    '',
  );
  configureLog({ level: 'info' });
});
