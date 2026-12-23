// The Docker volumes failover keeps the same on both servers
// (failover/files.ts): the persistent folders of an app, the files of a
// service. The guard reads and writes them where Docker keeps them.

import path from 'node:path';
import { runOk } from '../lib/exec.ts';
import { appFolders, folderId, folderVolume } from '../apps/folders.ts';
import type { Folder } from './store.ts';

const HELPER_IMAGE = 'alpine:3';

/** Where Docker keeps all of them. */
export const volumesDir = async () =>
  path.join((await runOk('docker', ['info', '-f', '{{.DockerRootDir}}'], { timeoutMs: 20_000 })).trim(), 'volumes');

export const volumePath = async (volume: string) =>
  (await runOk('docker', ['volume', 'inspect', '-f', '{{.Mountpoint}}', volume], { timeoutMs: 20_000 })).trim();

/** The persistent folders of an app that are in force here. */
export const foldersOfApp = async (slug: string): Promise<Folder[]> =>
  Promise.all(
    (await appFolders(slug)).map(async (f) => ({ id: folderId(f), path: await volumePath(folderVolume(slug, f)) })),
  );

export async function volumesBytes(volumes: string[]) {
  if (!volumes.length) return 0;
  const mounts = volumes.flatMap((v, i) => ['--mount', `type=volume,source=${v},target=/v/${i},readonly`]);
  const args = ['run', '--rm', '--network', 'none', ...mounts, HELPER_IMAGE, 'du', '-sk', '/v'];
  return Number((await runOk('docker', args, { timeoutMs: 5 * 60_000 })).split(/\s/)[0]) * 1024;
}
