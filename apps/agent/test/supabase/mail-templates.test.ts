import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  authEnv,
  checkTemplate,
  copyMailTemplates,
  MAIL_TYPES,
  mailProfiles,
  mergeTemplates,
  syncMailTemplates,
} from '../../src/supabase/mail-templates.ts';
import { parseEnv } from '../../src/supabase/project-env.ts';
import type { AgentError } from '../../src/supabase/projects.ts';

const code = (c: string, params?: object) => (e: AgentError) => {
  assert.equal(e.code, c, e.message);
  if (params) assert.deepEqual({ ...e.params, ...params }, e.params);
  return true;
};

test('mail templates: the default texts pass their own check', () => {
  for (const [type, spec] of Object.entries(MAIL_TYPES)) {
    checkTemplate(type, spec.subject);
    checkTemplate(type, spec.body);
  }
});

test('mail templates: what Go templates and e-mail CSS allow passes', () => {
  for (const ok of [
    'plain text',
    '<style>@media (max-width:600px){.a{color:red}}</style>',
    '{{.Email}} {{- .Token -}} {{/* a note with }} */}}',
    '{{ if .Data.name }}Hi {{ .Data.name }}{{ else if eq .Email "a}}b" }}x{{ else }}Hi{{ end }}',
    '{{ with .Data }}{{ .anything }} {{ $.Email }}{{ end }}',
    '{{ $name := .Data.name }}{{ if $name }}Hi {{ $name }}{{ end }}',
    '{{ range $k, $v := .Data }}{{ $k }}={{ $v }}{{ end }}',
    '{{ (index .Data "team").name }} {{ printf "%s" .Email | html }}',
  ])
    checkTemplate('confirmation', ok);
});

test('mail templates: a broken template or an unknown variable is refused', () => {
  for (const bad of [
    '{{ .Email',
    '{{ .Email }',
    '{{ }}',
    '{{ ConfirmationURL }}',
    '{{ if .Email }}x',
    'x{{ end }}',
    '{{ else }}',
    '{{ shout .Email }}',
    '{{ if }}{{ .Token }}{{ end }}',
    '{{ $missing }}',
    '{{ if .Email }}a{{ else }}b{{ else }}c{{ end }}',
    '{{ if .Email }}a{{ else .Token }}b{{ end }}',
  ])
    assert.throws(() => checkTemplate('confirmation', bad), code('MAIL_TEMPLATE_BROKEN'), bad);
  assert.throws(() => checkTemplate('confirmation', '{{ ConfirmationURL }}'), /needs a dot/);
  assert.throws(
    () => checkTemplate('confirmation', '<a href="{{ .ConfirmationUrl }}">'),
    code('MAIL_TEMPLATE_UNKNOWN_VARIABLE', { template: 'confirmation', variable: '{{ .ConfirmationUrl }}' }),
  );
  // A security notice has no link.
  assert.throws(
    () => checkTemplate('password_changed', '{{ .ConfirmationURL }}'),
    code('MAIL_TEMPLATE_UNKNOWN_VARIABLE'),
  );
  assert.throws(
    () => checkTemplate('confirmation', '{{ with .Data }}{{ $.Nope }}{{ end }}'),
    code('MAIL_TEMPLATE_UNKNOWN_VARIABLE'),
  );
});

test('mail templates: merging keeps the rest, the default text is not stored', () => {
  const a = mergeTemplates({}, { confirmation: { subject: ' Hoş geldin ', body: '<b>{{ .Token }}</b>\r\n' } });
  assert.deepEqual(a, { confirmation: { subject: 'Hoş geldin', body: '<b>{{ .Token }}</b>\n' } });
  const b = mergeTemplates(a, { confirmation: { subject: null }, identity_linked: { enabled: true } });
  assert.deepEqual(b, { confirmation: { body: '<b>{{ .Token }}</b>\n' }, identity_linked: { enabled: true } });
  assert.deepEqual(
    mergeTemplates(b, {
      confirmation: { body: MAIL_TYPES.confirmation.body.trim() },
      identity_linked: { enabled: false, subject: MAIL_TYPES.identity_linked.subject },
    }),
    {},
  );
  assert.throws(() => mergeTemplates({}, { nope: {} }), code('MAIL_TEMPLATE_UNKNOWN'));
  assert.throws(() => mergeTemplates({}, { __proto__x: {} }), code('MAIL_TEMPLATE_UNKNOWN'));
  assert.throws(() => mergeTemplates({}, { recovery: { enabled: true } }), code('MAIL_TEMPLATE_NO_SWITCH'));
  // A line break in a subject would add a line to Auth's environment.
  assert.throws(
    () => mergeTemplates({}, { recovery: { subject: 'a\nGOTRUE_JWT_SECRET=x' } }),
    code('MAIL_SUBJECT_INVALID'),
  );
  assert.throws(
    () => mergeTemplates({}, { recovery: { body: 'x'.repeat(256 * 1024 + 1) } }),
    code('MAIL_BODY_INVALID'),
  );
});

test("mail templates: Auth's environment, quoted for Compose, with the body's hash in its address", () => {
  const env = (body: string) =>
    authEnv({
      recovery: { subject: `It's "$5" \\ {{ .Token }}`, body },
      identity_linked: { subject: 'Linked', enabled: true },
    });
  const one = env('one');
  assert.match(one, /^GOTRUE_MAILER_SUBJECTS_RECOVERY="It's \\"\\\$5\\" \\\\ \{\{ \.Token \}\}"$/m);
  assert.match(one, /^GOTRUE_MAILER_TEMPLATES_RECOVERY=http:\/\/mail-templates:8080\/recovery\.html\?v=[0-9a-f]{12}$/m);
  assert.match(one, /^GOTRUE_MAILER_SUBJECTS_IDENTITY_LINKED_NOTIFICATION="Linked"$/m);
  assert.match(one, /^GOTRUE_MAILER_NOTIFICATIONS_IDENTITY_LINKED_ENABLED=true$/m);
  assert.notEqual(env('two'), one);
  assert.equal(authEnv({}), '');
});

test('mail templates: the file server runs only with a body, also in a copy', async () => {
  assert.equal(mailProfiles(parseEnv('COMPOSE_PROFILES=functions,auth\n'), true), 'mail,functions,auth');
  assert.equal(mailProfiles(parseEnv('COMPOSE_PROFILES=mail,auth\n'), false), 'auth');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-mail-'));
  try {
    const [src, dst] = ['src', 'dst'].map((d) => path.join(tmp, d));
    for (const d of [src, dst]) {
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, '.env'), 'COMPOSE_PROFILES=auth,rest\n');
    }
    const profiles = () => parseEnv(fs.readFileSync(path.join(dst, '.env'), 'utf8')).get('COMPOSE_PROFILES');
    // Nothing customized: nothing is made.
    assert.equal(await copyMailTemplates(src, dst), 0);
    assert.ok(!fs.existsSync(path.join(dst, 'mail-templates')));
    assert.equal(profiles(), 'auth,rest');

    fs.mkdirSync(path.join(src, 'mail-templates'));
    const saved = (o: object) => fs.writeFileSync(path.join(src, 'mail-templates/templates.json'), JSON.stringify(o));
    saved({ recovery: { body: '<p>hi</p>' }, invite: { subject: 'Come in' } });
    assert.equal(await copyMailTemplates(src, dst), 2);
    assert.equal(profiles(), 'mail,auth,rest');
    assert.equal(fs.readFileSync(path.join(dst, 'mail-templates/html/recovery.html'), 'utf8'), '<p>hi</p>');
    assert.ok(fs.existsSync(path.join(dst, 'mail-templates/html/health.txt')));
    assert.match(fs.readFileSync(path.join(dst, 'mail-templates/auth.env'), 'utf8'), /SUBJECTS_INVITE="Come in"/);
    // The file server runs as nobody.
    assert.equal(fs.statSync(path.join(dst, 'mail-templates/html/recovery.html')).mode & 0o777, 0o644);
    assert.equal(fs.statSync(path.join(dst, 'mail-templates/auth.env')).mode & 0o777, 0o600);

    // Subjects only: no file server.
    saved({ invite: { subject: 'Come in' } });
    fs.copyFileSync(path.join(src, 'mail-templates/templates.json'), path.join(dst, 'mail-templates/templates.json'));
    assert.equal(await syncMailTemplates(dst), 1);
    assert.equal(profiles(), 'auth,rest');
    assert.ok(!fs.existsSync(path.join(dst, 'mail-templates/html/recovery.html')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
