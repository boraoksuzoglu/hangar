// A move's strict restore acceptance (agent backup.ts `strict`), driven the
// way move.ts drives it, on one server. Run by tests/ci/e2e.sh inside the
// agent container (node, rclone and age are there; $HANGAR_HOME is mounted
// at the same path), as root, never against a server you care about.
//
//   node strict-restore.mjs call <METHOD> <path> [json]  -> the agent's answer (JSON)
//   node strict-restore.mjs restore <source> <slug>      -> restore <source> into a new
//        project <slug> with the body move.ts sends (keepKeys, receipt, strict);
//        prints the answer, or "REFUSED <message>" and exits 1
//   node strict-restore.mjs tamper <source>              -> a copy of the backup whose
//        row counts say public.notes had one row more (a row lost on the way);
//        prints the copy's source
//
// restore and tamper read the backup's private key on stdin.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SOCKET = process.env.HANGAR_AGENT_SOCKET ?? '/run/hangar/agent.sock';
const TOKEN = process.env.HANGAR_AGENT_TOKEN ?? '';
const HOME = process.env.HANGAR_HOME ?? '/opt/hangar';

function agent(method, p, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        socketPath: SOCKET,
        method,
        path: p,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN}`,
          ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (data += d));
        res.on('end', () => {
          let json;
          try {
            json = data ? JSON.parse(data) : {};
          } catch {
            json = { error: data.slice(0, 2000) };
          }
          if ((res.statusCode ?? 500) >= 400) reject(new Error(String(json.error ?? `HTTP ${res.statusCode}`)));
          else resolve(json);
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

// BACKUP_S3_* from $HANGAR_HOME/config/backup.env, as rclone's environment.
function rcloneEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(HOME, 'config', 'backup.env'), 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) env[m[1]] = m[2];
  }
  return {
    PATH: process.env.PATH,
    HOME: os.tmpdir(),
    RCLONE_CONFIG_S_TYPE: 's3',
    RCLONE_CONFIG_S_PROVIDER: 'Other',
    RCLONE_CONFIG_S_ENDPOINT: env.BACKUP_S3_ENDPOINT,
    RCLONE_CONFIG_S_REGION: env.BACKUP_S3_REGION,
    RCLONE_CONFIG_S_ACCESS_KEY_ID: env.BACKUP_S3_ACCESS_KEY_ID,
    RCLONE_CONFIG_S_SECRET_ACCESS_KEY: env.BACKUP_S3_SECRET_ACCESS_KEY,
    RCLONE_CONFIG_S_NO_CHECK_BUCKET: 'true',
    bucket: env.BACKUP_S3_BUCKET,
  };
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]} failed: ${String(r.stderr).slice(-500)}`);
  return r.stdout;
}

async function tamper(source, identity) {
  const { bucket, ...env } = rcloneEnv();
  const at = (key) => `s:${bucket}/${key}`;
  const idFile = path.join(
    fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(),
    `e2e-id-${crypto.randomBytes(6).toString('hex')}`,
  );
  fs.writeFileSync(idFile, identity, { mode: 0o600 });
  try {
    const manifest = JSON.parse(sh('rclone', ['cat', at(`${source}/manifest.json`)], { env }).toString());
    const counts = JSON.parse(
      sh('age', ['-d', '-i', idFile], {
        input: sh('rclone', ['cat', at(`${source}/counts.json.age`)], { env }),
      }).toString(),
    );
    if (typeof counts['public.notes'] !== 'number') throw new Error('the backup has no count for public.notes');
    counts['public.notes'] += 1;
    // An older moment of the same day: never the newest backup of the project.
    const target = source.replace(/\d{6}Z$/, '000001Z');
    if (target === source) throw new Error('cannot name the tampered copy');
    sh('rclone', ['copy', at(source), at(target), '--exclude', 'counts.json.age'], { env });
    const sealed = sh('age', ['-r', manifest.encryption.recipient], { input: JSON.stringify(counts) });
    sh('rclone', ['rcat', at(`${target}/counts.json.age`)], { env, input: sealed });
    return target;
  } finally {
    fs.rmSync(idFile, { force: true });
  }
}

const [mode, ...args] = process.argv.slice(2);
try {
  if (mode === 'call') {
    const [method, p, body] = args;
    console.log(JSON.stringify(await agent(method, p, body ? JSON.parse(body) : undefined)));
  } else if (mode === 'restore') {
    const [source, slug] = args;
    let gwPort = 0;
    for (let p = 55800; p < 55900 && !gwPort; p++) if ((await agent('GET', `/ports/${p}`)).free) gwPort = p;
    if (!gwPort) throw new Error('no free port for the copy');
    const body = {
      source,
      identity: readStdin(),
      gwPort,
      publicUrl: `https://${slug}.ci.test`,
      keepKeys: true,
      receipt: `e2e-${crypto.randomBytes(6).toString('hex')}`,
      strict: true,
    };
    try {
      console.log(JSON.stringify(await agent('POST', `/projects/${slug}/restore`, body)));
    } catch (e) {
      console.log(`REFUSED ${e.message}`);
      process.exitCode = 1;
    }
  } else if (mode === 'tamper') {
    console.log(await tamper(args[0], readStdin()));
  } else throw new Error('mode must be call, restore or tamper');
} catch (e) {
  console.error(`strict-restore: ${e.message}`);
  process.exitCode = 1;
}
