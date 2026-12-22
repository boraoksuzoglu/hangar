// Persistent folders: which lists are accepted, and that nothing hides the app.

import test from 'node:test';
import assert from 'node:assert/strict';
import { appAction, deployApp, runImage, whileRestoring } from './apps.ts';
import { runJob, syncWorkers } from './jobs.ts';
import { folderVolume, hidesApp, parseFolders } from './folders.ts';

test('a list of folders is checked and sorted', () => {
  assert.deepEqual(parseFolders(undefined), []);
  assert.deepEqual(parseFolders(['/data', '/app/uploads', '/data']), ['/app/uploads', '/data']);
  for (const bad of [
    'x',
    ['data'],
    ['/a/../b'],
    ['/etc'],
    ['/proc/x'],
    ['/a b'],
    ['/a,readonly'],
    [1],
    ['/data', '/data/x'],
    Array.from({ length: 11 }, (_, i) => `/d${i}`),
  ])
    assert.throws(() => parseFolders(bad), /folder/, JSON.stringify(bad));
});

test('a folder never hides the app itself', () => {
  assert.equal(hidesApp('/app', '/app'), true);
  assert.equal(hidesApp('/srv/site', '/srv/site/current/'), true);
  assert.equal(hidesApp('/app/uploads', '/app'), false);
  assert.equal(hidesApp('/application', '/app'), false);
  assert.equal(hidesApp('/data', ''), false);
});

test('while the folders are restored, nothing of the app starts', async () => {
  const busy = { code: 'APP_FOLDERS_BUSY' };
  const image = 'hangar-app/shop:1';
  const deploy = { deployId: 2, source: 'upload', repoUrl: '', branch: 'main', hostPort: 41000 } as const;
  await whileRestoring('shop', async () => {
    await assert.rejects(deployApp('shop', deploy), busy);
    await assert.rejects(runImage('shop', { deployId: 1, image, hostPort: 41000, containerPort: 3000 }), busy);
    await assert.rejects(appAction('shop', 'start', 'hangar-app-shop-1'), busy);
    await assert.rejects(runJob('shop', { image, command: 'true' }), busy);
    await assert.rejects(
      syncWorkers('shop', { image, workers: [{ name: 'queue', command: 'true', memory: '256m' }] }),
      busy,
    );
    await assert.rejects(
      whileRestoring('shop', async () => {}),
      busy,
    );
  });
  // Over: free again, also after a failure.
  await assert.rejects(
    whileRestoring('shop', async () => {
      throw new Error('broken');
    }),
    /broken/,
  );
  assert.equal(await whileRestoring('shop', async () => 1), 1);
});

test('each path has its own volume, always the same one', () => {
  assert.equal(folderVolume('shop', '/data'), folderVolume('shop', '/data'));
  assert.notEqual(folderVolume('shop', '/data'), folderVolume('shop', '/data2'));
  assert.match(folderVolume('shop', '/data'), /^hangar_app_shop_[0-9a-f]{16}$/);
});
