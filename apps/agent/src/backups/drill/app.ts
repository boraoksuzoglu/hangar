// Checks the backup of an app for a drill.

import * as P from '../drill-plan.ts';
import { folderManifest, folderVolumeHere } from '../../apps/folders.ts';
import {
  type Active,
  type ItemResult,
  ensureSpace,
  fetchObjects,
  drunOk,
  labels,
  HELPER,
  volume,
  stop,
} from './common.ts';

// ---------------- persistent folders of apps ----------------

export async function appItem(
  a: Active,
  n: number,
  slug: string,
  source: string,
  live: boolean,
  idFile: string,
  work: string,
  res: ItemResult,
) {
  const man = await folderManifest(source);
  res.backupAt = man.createdAt ?? null;
  await ensureSpace(
    'app',
    Object.values(man.objects).reduce((x, y) => x + y, 0),
  );
  const got = await fetchObjects(
    a,
    idFile,
    source,
    man.folders.map((f) => f.object),
    work,
    res.durations,
  );
  res.bytes = got.bytes;
  const t = Date.now();
  const count = 'find /v -type f | wc -l && du -sk /v | cut -f1';
  let k = 0;
  for (const f of man.folders) {
    k++;
    const inVolume = async (vol: string, ro: boolean, script: string, input?: string) => {
      const name = P.drillName(a.id, n * 10 + k, ro ? 'live' : 'load');
      a.containers.add(name);
      const mount = `type=volume,source=${vol},target=/v${ro ? ',readonly' : ''}`;
      const out = await drunOk(
        a,
        'docker',
        [
          'run',
          '--rm',
          '-i',
          '--name',
          name,
          ...labels(a),
          '--network',
          'none',
          '--mount',
          mount,
          HELPER,
          'sh',
          '-c',
          script,
        ],
        input ? { input } : {},
      );
      const [files, kb] = out
        .trim()
        .split('\n')
        .map((x) => Number(x.trim()));
      return { files, bytes: (kb || 0) * 1024 };
    };
    try {
      const vol = P.drillName(a.id, n * 10 + k, 'vol');
      await volume(a, vol);
      const r = await inVolume(vol, false, `tar -C /v -xf - && ${count}`, got.files[f.object]);
      const real = !r.files && live ? await folderVolumeHere(slug, f.path) : null;
      const now = real ? (await inVolume(real, true, count)).files : null;
      res.checks.push(P.folderCheck(f.path, r.files, r.bytes, now));
    } catch (e) {
      stop(a);
      res.checks.push({ name: f.path, level: 'error', detail: `not restored: ${(e as Error).message.slice(0, 300)}` });
    }
  }
  res.durations.restoreMs = Date.now() - t;
}
