// Two real servers for the E2E tests: Docker-in-Docker containers on a network
// of their own, one installed with ./install.sh, the other joined with the
// panel's join command, and an S3-compatible store for backups. Nothing
// outside those containers is touched. The committed state (HEAD) is tested.

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SRC = path.resolve(import.meta.dirname, '../..');

const DOCKERD = 'dockerd --host=unix:///var/run/docker.sock';
const ownDisk = (size) =>
  [
    'mkdir -p /disk /opt/hangar /var/lib/docker',
    `if [ ! -f /disk.img ]; then apk --wait 60 add --no-cache e2fsprogs >/dev/null && truncate -s ${size} /disk.img && mkfs.ext4 -qm 0 /disk.img; fi`,
    'at=$(losetup -f) && { [ -b $at ] || mknod $at b 7 ${at#/dev/loop}; } && mount -o loop /disk.img /disk',
    'mkdir -p /disk/hangar /disk/docker && mount --bind /disk/hangar /opt/hangar && mount --bind /disk/docker /var/lib/docker',
  ].join(' && ');

/** `name`: of the test (its containers, network and host names carry it). */
export function twoServers(name) {
  const P = `hangar-e2e-${name}`;
  const [NET, S3, MAIN, SECOND] = [`${P}-net`, `${P}-s3`, `${P}-main`, `${P}-second`];
  const PANEL = `panel.${name}.test:8000`;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), `${P}-`));

  let passed = 0;
  let failed = 0;
  const step = (s) => console.log(`\n=== ${s}`);
  const check = (name, ok, detail = '') => {
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok || !detail ? '' : `: ${detail}`}`);
    if (ok) passed++;
    else failed++;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const docker = (...args) =>
    execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const on = (server, ...cmd) => docker('exec', server, ...cmd);
  const tryOn = (server, ...cmd) => {
    try {
      return on(server, ...cmd);
    } catch (e) {
      return `error: ${String(e.stderr || e.message).trim()}`;
    }
  };
  /** A long command on a server: its output goes to a file, shown if it fails. */
  const long = (server, name, cmd) =>
    new Promise((resolve, reject) => {
      const file = path.join(work, `${name}.log`);
      const out = fs.openSync(file, 'w');
      spawn('docker', ['exec', server, 'sh', '-c', cmd], { stdio: ['ignore', out, out] }).on('close', (code) => {
        if (code === 0) return resolve();
        reject(new Error(`${name} failed (${code}):\n${fs.readFileSync(file, 'utf8').slice(-4000)}`));
      });
    });
  async function until(what, seconds, fn) {
    for (const end = Date.now() + seconds * 1000; ;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timed out: ${what}`);
      await sleep(2000);
    }
  }
  const removeAll = () => {
    for (const c of [S3, MAIN, SECOND]) {
      try {
        docker('rm', '-f', '-v', c);
      } catch {}
    }
    try {
      docker('network', 'rm', NET);
    } catch {}
  };

  // ---- the panel's API, as an admin ----
  let port = 0;
  const jar = new Map();
  function api(method, url, body, raw) {
    const data = raw ?? (body === undefined ? '' : JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: `/api${url}`,
          headers: {
            host: PANEL,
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
  const s3 = { user: 'hangare2e', pass: crypto.randomBytes(16).toString('hex') };
  /** Makes a bucket in the backup store. */
  const makeBucket = (bucket) =>
    on(
      MAIN,
      ...['docker', 'exec', '-e', 'RCLONE_CONFIG_S_TYPE=s3', '-e', 'RCLONE_CONFIG_S_PROVIDER=Other'],
      ...['-e', `RCLONE_CONFIG_S_ENDPOINT=http://${S3}:9000`, '-e', 'RCLONE_CONFIG_S_REGION=us-east-1'],
      ...['-e', `RCLONE_CONFIG_S_ACCESS_KEY_ID=${s3.user}`, '-e', `RCLONE_CONFIG_S_SECRET_ACCESS_KEY=${s3.pass}`],
      ...['hangar-agent-1', 'rclone', 'mkdir', `s:${bucket}`],
    );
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
    await until('a new code', 40, () => slot() > used);
    used = slot();
    await send(totp());
  }

  /** The panel is reached through this; again after its server was restarted, and where failover has moved it. */
  const openPanel = (server = MAIN) => {
    // Over plain http inside this private network: no public certificate exists
    // for it, and the second server would not trust a local one.
    docker('exec', '-d', server, 'socat', 'TCP-LISTEN:8000,fork,reuseaddr', 'TCP:127.0.0.1:54000');
    port = Number(docker('port', server, '8000').split(':').pop());
  };

  /**
   * Installs both; returns the backup key and the second server's id. `ref`:
   * another version than HEAD. `disk`: the second server gets one of this
   * size at /disk, with everything of Docker and Hangar on it, that can be filled.
   */
  async function setUp({ ref, disk } = {}) {
    step('two empty servers and a backup store');
    removeAll();
    docker('network', 'create', NET);
    docker(
      'run',
      '-d',
      '--name',
      S3,
      '--network',
      NET,
      '-e',
      `RUSTFS_ACCESS_KEY=${s3.user}`,
      '-e',
      `RUSTFS_SECRET_KEY=${s3.pass}`,
      'rustfs/rustfs:1.0.6',
    );
    const server = (name, alias, ...more) =>
      docker(
        'run',
        '-d',
        '--privileged',
        '--name',
        name,
        '--hostname',
        alias.split('.')[0],
        '--network',
        NET,
        '--network-alias',
        alias,
        '-e',
        'DOCKER_TLS_CERTDIR=',
        ...more,
        'docker:29-dind',
        ...(disk && name === SECOND
          ? ['sh', '-c', `${ownDisk(disk)} && exec dockerd-entrypoint.sh ${DOCKERD}`]
          : DOCKERD.split(' ')),
      );
    server(MAIN, `panel.${name}.test`, '-p', '127.0.0.1::8000', '-v', `${SRC}:/checkout:ro`);
    server(SECOND, `second.${name}.test`, '-p', '127.0.0.1::8000');
    await Promise.all(
      [MAIN, SECOND].map(async (s) => {
        await long(s, `tools-${s}`, 'apk --wait 60 add --no-cache bash git openssl curl tar iproute2 socat >/dev/null');
        await until(`Docker on ${s}`, 60, () => !tryOn(s, 'docker', 'info').startsWith('error'));
      }),
    );
    await until(
      'the backup store',
      60,
      () => !tryOn(MAIN, 'curl', '-fs', `http://${S3}:9000/health`).startsWith('error'),
    );

    step('main server: ./install.sh');
    const keyFile = path.join(work, 'backup.agekey');
    const recipient = /public key: (\S+)/.exec(
      execFileSync('node', [path.join(SRC, 'tools/age-keygen.mjs'), keyFile], { encoding: 'utf8' }),
    )[1];
    const key = fs.readFileSync(keyFile, 'utf8');
    const env = path.join(work, 'backup.env');
    fs.writeFileSync(
      env,
      `BACKUP_S3_ENDPOINT=http://${S3}:9000\nBACKUP_S3_REGION=us-east-1\nBACKUP_S3_BUCKET=hangar-e2e\nBACKUP_S3_ACCESS_KEY_ID=${s3.user}\nBACKUP_S3_SECRET_ACCESS_KEY=${s3.pass}\n`,
    );
    on(MAIN, 'mkdir', '-p', '/opt/hangar/config');
    docker('cp', env, `${MAIN}:/opt/hangar/config/backup.env`);
    on(MAIN, 'chmod', '600', '/opt/hangar/config/backup.env');
    openPanel();
    const pulls = long(
      SECOND,
      'pulls',
      'for i in node:24-alpine docker:29-cli caddy:2.11.9-alpine; do docker pull -q $i & done; wait',
    ).catch(() => {});
    await long(
      MAIN,
      'install',
      `git config --global --add safe.directory '*' && git clone -q /checkout /opt/hangar/src &&
     ${ref ? `git -C /opt/hangar/src checkout -q ${ref} &&` : ''}
     HANGAR_PANEL_URL=http://${PANEL} HANGAR_ALLOW_INSECURE_PANEL=1 HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true \
     HANGAR_BACKUP_AGE_RECIPIENT=${recipient} HANGAR_YES=1 HANGAR_QUIET=1 /opt/hangar/src/install.sh`,
    );
    makeBucket('hangar-e2e');
    const token = on(MAIN, 'cat', '/opt/hangar/data/setup-url.txt').split('#token=')[1].trim();
    await must('POST', '/setup', {
      token,
      email: `admin@${name}.test`,
      password: crypto.randomBytes(16).toString('hex'),
    });
    totpSecret = (await must('POST', '/me/2fa/totp/start', {})).secret;
    await sendCode((code) => must('POST', '/me/2fa/totp/confirm', { code }));
    await sendCode((code) => must('POST', '/me/reauth', { method: 'totp', code }));
    check('the panel runs', (await api('GET', '/apps')).status === 200);

    step('second server: the join command');
    await freshCode();
    const joined = await must('POST', '/servers', { name: 'second' });
    await pulls;
    await long(
      SECOND,
      'join',
      `export HANGAR_YES=1 HANGAR_ALLOW_INSECURE_PANEL=1 HANGAR_PROXY_MODE=caddy HANGAR_CADDY_LOCAL_CERTS=true; ${joined.command.replace('sudo ', '')}`,
    );
    const second = joined.id;
    const online = async () => JSON.stringify(await must('GET', '/servers')).includes('"online":true');
    check('it is connected', await until('the second server', 60, online));
    return { key, second };
  }

  /** Runs the test, shows the logs if it failed, removes everything and ends the process. */
  async function run(main, { logs = [], keep = process.argv.includes('--keep') } = {}) {
    let error = null;
    try {
      await main();
    } catch (e) {
      error = e;
      console.log(`\nFAIL ${e.message}`);
    }
    if (error || failed)
      for (const [s, c] of [[MAIN, 'hangar-core-1'], [MAIN, 'hangar-agent-1'], [SECOND, 'hangar-agent-1'], ...logs]) {
        console.log(`---- ${s} ${c}`);
        try {
          console.log(
            execFileSync('sh', ['-c', `docker exec ${s} docker logs --tail 60 ${c} 2>&1`], { encoding: 'utf8' }),
          );
        } catch {}
      }
    if (!keep) removeAll();
    fs.rmSync(work, { recursive: true, force: true });
    console.log(`\nPASSED ${passed}, FAILED ${failed + (error ? 1 : 0)}`);
    process.exit(error || failed ? 1 : 0);
  }

  return {
    SRC,
    NET,
    S3,
    MAIN,
    SECOND,
    work,
    step,
    check,
    sleep,
    docker,
    on,
    tryOn,
    long,
    until,
    api,
    must,
    freshCode,
    s3,
    makeBucket,
    openPanel,
    setUp,
    run,
  };
}
