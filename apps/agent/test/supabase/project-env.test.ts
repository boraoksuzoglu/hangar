import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatValue, generateEnv, parseEnv, patchEnv } from '../../src/supabase/project-env.ts';

const template = `COMPOSE_FILE=docker-compose.yml
POSTGRES_PASSWORD=your-super-secret
JWT_SECRET=x
SITE_URL=http://localhost:3000
STUDIO_DEFAULT_ORGANIZATION=Default Organization
MAILER_URLPATHS_CONFIRMATION="/auth/v1/verify"
`;

test('generateEnv fills secrets and keeps unrelated lines', () => {
  const out = generateEnv(template, { slug: 'demo', gwPort: 54101, publicUrl: 'https://api.example.com/' });
  const env = parseEnv(out);
  assert.equal(env.get('COMPOSE_FILE'), 'docker-compose.yml:hangar.override.yml');
  assert.equal(env.get('POSTGRES_PASSWORD')!.length, 32);
  assert.notEqual(env.get('JWT_SECRET'), 'x');
  assert.equal(env.get('SUPABASE_PUBLIC_URL'), 'https://api.example.com');
  assert.equal(env.get('API_EXTERNAL_URL'), 'https://api.example.com/auth/v1');
  assert.equal(env.get('SITE_URL'), 'https://api.example.com');
  assert.equal(env.get('COMPOSE_PROJECT_NAME'), 'hangar-demo');
  assert.equal(env.get('MAILER_URLPATHS_CONFIRMATION'), '/auth/v1/verify');
  assert.match(env.get('SUPABASE_PUBLISHABLE_KEY')!, /^sb_publishable_[A-Za-z0-9_-]{22}_[A-Za-z0-9_-]{8}$/);
  assert.equal(JSON.parse(env.get('JWT_JWKS')!).keys.length, 2);
  assert.equal(JSON.parse(env.get('JWT_KEYS')!)[0].d !== undefined, true);
  assert.equal(JSON.parse(env.get('JWT_JWKS')!).keys[0].d, undefined, 'public JWKS must not contain the private key');
});

test('two projects never share secrets', () => {
  const a = parseEnv(generateEnv(template, { slug: 'aaa', gwPort: 54101, publicUrl: 'https://a.example.com' }));
  const b = parseEnv(generateEnv(template, { slug: 'bbb', gwPort: 54102, publicUrl: 'https://b.example.com' }));
  for (const k of ['POSTGRES_PASSWORD', 'JWT_SECRET', 'ANON_KEY', 'SUPABASE_SECRET_KEY'])
    assert.notEqual(a.get(k), b.get(k));
});

test('formatValue quotes only when needed and rejects unsafe values', () => {
  assert.equal(formatValue('abc/+='), 'abc/+=');
  assert.equal(formatValue('[{"a":1}]'), '[{"a":1}]');
  assert.equal(formatValue('My App'), "'My App'");
  assert.equal(formatValue('pa$$#word'), "'pa$$#word'");
  assert.throws(() => formatValue("it's"));
  assert.throws(() => formatValue('a\nb'));
});

test('patchEnv replaces and appends, parseEnv round-trips', () => {
  const out = patchEnv('A=1\nB=2\n', { B: 'two words', C: '3' });
  const env = parseEnv(out);
  assert.equal(env.get('A'), '1');
  assert.equal(env.get('B'), 'two words');
  assert.equal(env.get('C'), '3');
});

test('invalid slug is rejected', () => {
  assert.throws(() => generateEnv(template, { slug: 'Bad_Slug', gwPort: 1, publicUrl: 'https://x.io' }));
});

test('cryptoJsEncrypt output decrypts with the OpenSSL/crypto-js scheme', async () => {
  const { cryptoJsEncrypt } = await import('../../src/supabase/sql.ts');
  const crypto = await import('node:crypto');
  const out = Buffer.from(cryptoJsEncrypt('postgresql://u:p@db:5432/postgres', 'k3y'), 'base64');
  assert.equal(out.subarray(0, 8).toString(), 'Salted__');
  const salt = out.subarray(8, 16);
  let d = Buffer.alloc(0);
  let prev = Buffer.alloc(0);
  while (d.length < 48) {
    prev = crypto
      .createHash('md5')
      .update(Buffer.concat([prev, Buffer.from('k3y'), salt]))
      .digest();
    d = Buffer.concat([d, prev]);
  }
  const dec = crypto.createDecipheriv('aes-256-cbc', d.subarray(0, 32), d.subarray(32, 48));
  assert.equal(
    Buffer.concat([dec.update(out.subarray(16)), dec.final()]).toString(),
    'postgresql://u:p@db:5432/postgres',
  );
});
