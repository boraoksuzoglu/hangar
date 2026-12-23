// The API error contract: {code, message, params?, error}, codes from the
// catalog, English messages, nothing internal leaked for unexpected errors.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ERROR_MESSAGES,
  HttpError,
  QuotaError,
  errorBody,
  formatMessage,
  isErrorCode,
  toErrorResponse,
} from '../../src/lib/errors.ts';
import { AgentRequestError } from '../../src/lib/agent.ts';

const LOCALES = path.join(import.meta.dirname, '../../src/locales');
const placeholders = (s: string) => [...s.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]).sort();

test('HttpError answers {code, message, params, error}', () => {
  const r = toErrorResponse(new HttpError(404, 'PROJECT_NOT_FOUND'));
  assert.equal(r.status, 404);
  assert.equal(r.internal, false);
  assert.deepEqual(r.body, {
    code: 'PROJECT_NOT_FOUND',
    message: 'Project not found.',
    error: 'Project not found.',
  });
  const p = toErrorResponse(new HttpError(400, 'AGENT_UNREACHABLE', { detail: 'ECONNREFUSED' }));
  assert.deepEqual(p.body.params, { detail: 'ECONNREFUSED' });
  assert.equal(p.body.message, p.body.error);
  assert.match(p.body.message, /ECONNREFUSED/);
});

test('QuotaError is a 403 HttpError', () => {
  const e = new QuotaError('QUOTA_PROJECTS_LIMIT', { owner: 'a@example.com', limit: 2 });
  assert.ok(e instanceof HttpError);
  assert.equal(toErrorResponse(e).status, 403);
  assert.equal(toErrorResponse(e).body.code, 'QUOTA_PROJECTS_LIMIT');
});

test('agent errors pass through as AGENT_ERROR, or their own catalog code', () => {
  const plain = AgentRequestError.fromBody(500, { error: 'docker compose failed' });
  assert.equal(plain.code, 'AGENT_ERROR');
  assert.equal(plain.message, 'docker compose failed');
  const coded = AgentRequestError.fromBody(404, { error: 'x', code: 'PROJECT_NOT_FOUND' });
  assert.equal(coded.code, 'PROJECT_NOT_FOUND');
  assert.equal(coded.status, 404);
  // A code the core does not know is not forwarded.
  assert.equal(AgentRequestError.fromBody(400, { error: 'x', code: 'NO_SUCH_CODE' }).code, 'AGENT_ERROR');
});

test('unexpected errors answer INTERNAL_ERROR without their message', () => {
  const secret = 'SQLITE_ERROR near "x": token=hgr_abcdef at /opt/hangar/data/hangar.db';
  for (const err of [new Error(secret), Object.assign(new Error(secret), { status: 400 }), secret, null]) {
    const r = toErrorResponse(err);
    assert.equal(r.status, 500);
    assert.equal(r.internal, true);
    assert.equal(r.body.code, 'INTERNAL_ERROR');
    assert.equal(r.body.message, 'An unexpected error occurred.');
    assert.ok(!JSON.stringify(r.body).includes('hgr_'));
  }
});

test('formatMessage fills placeholders, unknown ones become empty', () => {
  assert.equal(formatMessage('{{a}} and {{ b }}', { a: 1, b: 'x' }), '1 and x');
  assert.equal(formatMessage('[{{missing}}]', {}), '[]');
  assert.deepEqual(errorBody('NOT_FOUND'), { code: 'NOT_FOUND', message: 'Not found.', error: 'Not found.' });
  assert.ok(isErrorCode('NOT_FOUND'));
  assert.ok(!isErrorCode('toString'));
});

test('catalog: UPPER_SNAKE codes, English text, every locale has the same codes and placeholders', () => {
  const en = JSON.parse(fs.readFileSync(path.join(LOCALES, 'en/errors.json'), 'utf8')) as Record<string, string>;
  assert.deepEqual(en, ERROR_MESSAGES);
  for (const [code, msg] of Object.entries(en)) {
    assert.match(code, /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/, code);
    assert.ok(msg.trim(), code);
    assert.doesNotMatch(msg, /[ğüşıöçĞÜŞİÖÇ]/, `${code} is not English`);
  }
  for (const locale of fs.readdirSync(LOCALES)) {
    if (locale === 'en') continue;
    const file = path.join(LOCALES, locale, 'errors.json');
    if (!fs.existsSync(file)) continue;
    const other = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
    for (const code of Object.keys(other)) assert.ok(code in en, `${locale}: unknown code ${code}`);
    for (const [code, msg] of Object.entries(en))
      if (code in other) assert.deepEqual(placeholders(other[code]), placeholders(msg), `${locale}: ${code}`);
  }
});

test('every code in the catalog is used by the server (or sent by the agent)', () => {
  const src = (dir: string): string[] =>
    fs
      .readdirSync(dir, { withFileTypes: true })
      .flatMap((d) =>
        d.isDirectory()
          ? src(path.join(dir, d.name))
          : d.name.endsWith('.ts')
            ? [fs.readFileSync(path.join(dir, d.name), 'utf8')]
            : [],
      );
  // The agent sends some codes itself (AgentError's code), the core passes them on.
  const all = [
    ...src(path.join(import.meta.dirname, '../../src')),
    ...src(path.join(import.meta.dirname, '../../../agent/src')),
  ].join('\n');
  const unused = Object.keys(ERROR_MESSAGES).filter((c) => !all.includes(`'${c}'`));
  assert.deepEqual(unused, []);
});

test('agent errors reach the API, status messages and notifications without diagnostics or secrets', () => {
  const e = AgentRequestError.fromBody(500, {
    error:
      'database restore failed: auth error (POSTGRES_PASSWORD=SYNTHETIC-SECRET-1)\n--- db log ---\nSYNTHETIC-SECRET-2 in a log line',
  });
  assert.equal(e.code, 'AGENT_ERROR');
  assert.doesNotMatch(e.message, /SYNTHETIC-SECRET|db log/);
  assert.doesNotMatch(JSON.stringify(toErrorResponse(e).body), /SYNTHETIC-SECRET/);
  assert.match(e.message, /POSTGRES_PASSWORD=\[redacted\]/);
  // A coded error's text parameters are cleaned the same way.
  const coded = AgentRequestError.fromBody(409, {
    error: 'x',
    code: 'AGENT_UNREACHABLE',
    params: { detail: 'token hgr_SYNTHETICSECRET123 refused\n--- log ---\nmore', n: 3 },
  });
  assert.deepEqual(coded.params, { detail: 'token hgr_[redacted] refused', n: 3 });
});
