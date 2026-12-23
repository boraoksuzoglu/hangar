// Where backups go and the key they are encrypted for.

import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { run, tail } from '../lib/exec.ts';
import { parseEnv } from '../supabase/project-env.ts';
import { AgentError, HANGAR_HOME } from '../supabase/projects.ts';
import { agentConfig } from '../lib/config.ts';
import { REMOTE, rcloneEnv } from './bucket.ts';

export type S3 = { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string };

function readConfigFile(): Map<string, string> | null {
  for (const f of ['backup.env', 'r2-backups.env']) {
    const p = path.join(HANGAR_HOME, 'config', f);
    if (existsSync(p)) return parseEnv(readFileSync(p, 'utf8'));
  }
  return null;
}

export function backupConfig(): { s3: S3 | null; recipient: string } {
  const e = readConfigFile();
  // The panel writes BACKUP_AGE_RECIPIENT next to the storage settings; older
  // installs have it in hangar.env.
  const recipient = e?.get('BACKUP_AGE_RECIPIENT') || agentConfig().backupAgeRecipient;
  if (!e) return { s3: null, recipient };
  const pick = (...keys: string[]) => keys.map((k) => e.get(k)).find((v) => v) ?? '';
  const s3: S3 = {
    endpoint: pick('BACKUP_S3_ENDPOINT', 'R2_ENDPOINT'),
    region: pick('BACKUP_S3_REGION', 'R2_REGION') || 'auto',
    bucket: pick('BACKUP_S3_BUCKET', 'R2_BUCKET'),
    accessKeyId: pick('BACKUP_S3_ACCESS_KEY_ID', 'R2_ACCESS_KEY_ID'),
    secretAccessKey: pick('BACKUP_S3_SECRET_ACCESS_KEY', 'R2_SECRET_ACCESS_KEY'),
  };
  return { s3: s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey ? s3 : null, recipient };
}

const AGE_RE = /^age1[0-9a-z]{58}$/;

// Joined servers back up their services to the same place with the same key:
// the panel copies the main server's settings to them (over its connection).
export function backupConfigFile() {
  const { s3, recipient } = backupConfig();
  if (!s3) return { content: null };
  const lines = [
    `BACKUP_S3_ENDPOINT=${s3.endpoint}`,
    `BACKUP_S3_REGION=${s3.region}`,
    `BACKUP_S3_BUCKET=${s3.bucket}`,
    `BACKUP_S3_ACCESS_KEY_ID=${s3.accessKeyId}`,
    `BACKUP_S3_SECRET_ACCESS_KEY=${s3.secretAccessKey}`,
    ...(recipient ? [`BACKUP_AGE_RECIPIENT=${recipient}`] : []),
  ];
  return { content: lines.join('\n') + '\n' };
}

export async function writeBackupConfigFile(input: { content?: unknown }) {
  if (!agentConfig().nodeToken) throw new AgentError(409, 'only joined servers take the settings from the panel');
  const content = typeof input.content === 'string' ? input.content : '';
  if (!/^BACKUP_S3_ENDPOINT=/.test(content) || content.length > 4000)
    throw new AgentError(400, 'invalid backup settings');
  const dir = path.join(HANGAR_HOME, 'config');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'backup.env');
  await fs.writeFile(`${file}.tmp`, content, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  return { ok: true };
}

// The storage target without its secret (for the panel).
export function backupTarget() {
  const { s3, recipient } = backupConfig();
  return {
    configured: !!s3 && AGE_RE.test(recipient),
    endpoint: s3?.endpoint ?? '',
    region: s3?.region ?? '',
    bucket: s3?.bucket ?? '',
    accessKeyId: s3 ? `…${s3.accessKeyId.slice(-4)}` : '',
    hasSecret: !!s3?.secretAccessKey,
    recipient,
  };
}

type TargetInput = {
  endpoint?: string;
  region?: string;
  bucket?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  recipient?: string;
};

function targetFrom(input: TargetInput): { s3: S3; recipient: string } {
  const cur = backupConfig();
  const s3: S3 = {
    endpoint: (input.endpoint ?? cur.s3?.endpoint ?? '').trim(),
    region: (input.region ?? cur.s3?.region ?? 'auto').trim() || 'auto',
    bucket: (input.bucket ?? cur.s3?.bucket ?? '').trim(),
    // Empty or the masked value from backupTarget(): keep the saved one.
    accessKeyId:
      input.accessKeyId && !input.accessKeyId.startsWith('…') ? input.accessKeyId.trim() : (cur.s3?.accessKeyId ?? ''),
    secretAccessKey: input.secretAccessKey ? input.secretAccessKey.trim() : (cur.s3?.secretAccessKey ?? ''),
  };
  const recipient = (input.recipient ?? cur.recipient).trim();
  if (!/^(https:\/\/[^\s'"]+|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/.test(s3.endpoint))
    throw new AgentError(400, 'endpoint must be an https URL');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(s3.bucket)) throw new AgentError(400, 'invalid bucket name');
  if (!/^[A-Za-z0-9-]{1,40}$/.test(s3.region)) throw new AgentError(400, 'invalid region');
  for (const v of [s3.accessKeyId, s3.secretAccessKey])
    if (!v || /[\s'"\\]/.test(v)) throw new AgentError(400, 'access key and secret are required');
  if (!AGE_RE.test(recipient)) throw new AgentError(400, 'the public key must look like age1… (59 characters)');
  return { s3, recipient };
}

// Can we list the bucket with these settings?
export async function testBackupTarget(input: TargetInput) {
  const { s3 } = targetFrom(input);
  const r = await run('rclone', ['lsf', '--max-depth', '1', `${REMOTE}:${s3.bucket}`], {
    timeoutMs: 60_000,
    env: rcloneEnv(s3),
  });
  if (r.code !== 0) throw new AgentError(400, `the storage did not accept these settings: ${tail(r.stderr, 3)}`);
  return { ok: true, entries: r.stdout.split('\n').filter(Boolean).length };
}

export async function setBackupTarget(input: TargetInput) {
  const { s3, recipient } = targetFrom(input);
  await testBackupTarget(input);
  const dir = path.join(HANGAR_HOME, 'config');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const text = [
    `BACKUP_S3_ENDPOINT=${s3.endpoint}`,
    `BACKUP_S3_REGION=${s3.region}`,
    `BACKUP_S3_BUCKET=${s3.bucket}`,
    `BACKUP_S3_ACCESS_KEY_ID=${s3.accessKeyId}`,
    `BACKUP_S3_SECRET_ACCESS_KEY=${s3.secretAccessKey}`,
    `BACKUP_AGE_RECIPIENT=${recipient}`,
    '',
  ].join('\n');
  const file = path.join(dir, 'backup.env');
  await fs.writeFile(`${file}.tmp`, text, { mode: 0o600 });
  await fs.rename(`${file}.tmp`, file);
  // The old file name would otherwise shadow nothing but confuse people.
  await fs.rm(path.join(dir, 'r2-backups.env'), { force: true });
  return backupTarget();
}

const S3_KEYS = ['ENDPOINT', 'BUCKET', 'ACCESS_KEY_ID', 'SECRET_ACCESS_KEY'];

/**
 * Are backups set up? `state`: "unconfigured" (no settings file, or one
 * with nothing set in it), "configured", or "invalid": storage settings are
 * there but incomplete, the encryption key is missing or malformed, or the
 * settings file has values but none of the storage settings (a damaged or
 * truncated file is not a server that never had backups; `problem` says
 * what). Final backups before destructive work treat "invalid" as an
 * error, never as "backups are off".
 */
export function backupStatus() {
  const e = readConfigFile();
  const { s3, recipient } = backupConfig();
  const keyOk = AGE_RE.test(recipient);
  const set = (k: string) => !!(e?.get(`BACKUP_S3_${k}`) || e?.get(`R2_${k}`));
  let state: 'unconfigured' | 'configured' | 'invalid' = 'unconfigured';
  let problem = '';
  if (s3 && keyOk) state = 'configured';
  else if (S3_KEYS.some(set) || [...(e?.values() ?? [])].some((v) => v.trim())) {
    state = 'invalid';
    problem = s3
      ? 'the backup encryption key (BACKUP_AGE_RECIPIENT) is missing or not valid'
      : `the storage settings are incomplete (${S3_KEYS.filter((k) => !set(k))
          .map((k) => `BACKUP_S3_${k}`)
          .join(', ')} not set)`;
  }
  return {
    configured: state === 'configured',
    state,
    ...(problem ? { problem } : {}),
    bucket: s3?.bucket ?? null,
    hasRecipient: !!recipient,
  };
}

export function requireConfig() {
  const { s3, recipient } = backupConfig();
  if (!s3) throw new AgentError(400, 'backup storage is not set up (Settings → Backups)', 'BACKUPS_NOT_CONFIGURED');
  if (!/^age1[0-9a-z]{58}$/.test(recipient))
    throw new AgentError(400, 'the backup encryption key is not set up (Settings → Backups)', 'BACKUPS_NOT_CONFIGURED');
  return { s3, recipient };
}
