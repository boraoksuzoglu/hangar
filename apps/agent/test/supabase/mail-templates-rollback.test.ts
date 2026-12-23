// A save that fails leaves the project as it was: the templates, .env and
// Hangar's compose layer, before the old containers are started again. A
// stand-in "docker" fails the first `up` and notes what the second one sees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-mailrb-'));
process.env.HANGAR_HOME = path.join(tmp, 'home');
process.env.HANGAR_TEMPLATES = path.join(tmp, 'templates');
const dir = path.join(tmp, 'home/projects/demo');
fs.mkdirSync(path.join(tmp, 'templates/supabase'), { recursive: true });
fs.mkdirSync(dir, { recursive: true });
fs.mkdirSync(path.join(tmp, 'bin'));
fs.writeFileSync(path.join(tmp, 'templates/supabase/hangar.override.yml'), '# the new layer\n');
fs.writeFileSync(path.join(dir, 'hangar.override.yml'), '# the old layer\n');
fs.writeFileSync(path.join(dir, '.env'), 'COMPOSE_PROFILES=auth\nGOOGLE_ENABLED=true\n');
fs.writeFileSync(
  path.join(tmp, 'bin/docker'),
  `#!/bin/sh
case " $* " in *" up "*) ;; *) exit 0 ;; esac
if [ -e "${tmp}/fail" ]; then rm "${tmp}/fail"; echo boom >&2; exit 1; fi
cat hangar.override.yml .env mail-templates/templates.json > "${tmp}/seen"
`,
  { mode: 0o755 },
);
process.env.PATH = `${path.join(tmp, 'bin')}:${process.env.PATH}`;

const { writeMailTemplates } = await import('../../src/supabase/mail-templates.ts');

test('mail templates: a failed save puts back the templates, .env and the compose layer', async () => {
  try {
    const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
    fs.writeFileSync(path.join(tmp, 'fail'), '');
    await assert.rejects(writeMailTemplates('demo', { recovery: { body: '<p>{{ .Token }}</p>' } }), /boom/);
    assert.equal(
      fs.readFileSync(path.join(tmp, 'seen'), 'utf8'),
      '# the old layer\nCOMPOSE_PROFILES=auth\nGOOGLE_ENABLED=true\n{}\n',
      'what the old containers are started with',
    );
    assert.equal(read('hangar.override.yml'), '# the old layer\n');
    assert.ok(!fs.existsSync(path.join(dir, 'mail-templates/html/recovery.html')));
    assert.equal(read('mail-templates/auth.env'), '');

    await writeMailTemplates('demo', { recovery: { body: '<p>{{ .Token }}</p>' } }).catch((e) => {
      // Listing the containers needs a real docker; the save itself is done.
      assert.doesNotMatch(String(e), /boom/);
    });
    assert.equal(read('hangar.override.yml'), '# the new layer\n');
    assert.match(read('.env'), /^COMPOSE_PROFILES=mail,auth$/m);
    assert.equal(read('mail-templates/html/recovery.html'), '<p>{{ .Token }}</p>');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
