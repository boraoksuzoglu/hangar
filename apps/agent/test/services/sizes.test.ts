import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SIZE_IDS, type SizePreset, memMb, renderSize, sizeForMemory, sizingOf } from '../../src/services/sizes.ts';
import { fill, listTemplates } from '../../src/services/services.ts';

const TPL = path.resolve(import.meta.dirname, '../../../../templates/services');
const mb = (v: string) => Number(/^(\d+)(MB|mb)$/.exec(v)?.[1] ?? NaN);

// compose service -> its lines (top-level services, 2-space indent).
function composeServices(text: string) {
  const out: Record<string, string> = {};
  let cur = '';
  let inServices = false;
  for (const line of text.split('\n')) {
    if (/^\S/.test(line)) {
      inServices = /^services:/.test(line);
      cur = '';
      continue;
    }
    const s = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (inServices && s) cur = s[1];
    else if (cur) out[cur] = (out[cur] ?? '') + line + '\n';
  }
  return out;
}

test('sizes: every template has three growing presets whose limits reach its containers', async () => {
  for (const t of await listTemplates()) {
    const s = sizingOf(t.id)!;
    assert.ok(s, `${t.id} has sizes`);
    assert.deepEqual(
      s.sizes.map((p) => p.id),
      SIZE_IDS,
    );
    assert.ok(s.sizes.some((p) => p.id === s.defaultSize));
    const compose = fs.readFileSync(path.join(TPL, t.id, 'compose.yml'), 'utf8');
    const services = composeServices(compose);
    const sizes = s.sizes.filter((p) => p.id !== 'unlimited');
    for (let i = 0; i < sizes.length; i++) {
      const p: SizePreset = sizes[i];
      assert.deepEqual(
        Object.keys(p.containers).sort(),
        Object.keys(services).sort(),
        `${t.id}: a limit per container`,
      );
      if (i > 0) assert.ok(p.mb > sizes[i - 1].mb, `${t.id}: ${p.id} is bigger`);
      const r = renderSize(t.id, p.id, { fresh: true });
      const env = new Map(
        Object.entries({
          ...t.defaults,
          ...r.env,
          HANGAR_SLUG: 'x',
          HANGAR_PORT: '5000',
          HANGAR_BIND: '127.0.0.1',
          HANGAR_URL: 'https://x.example.com',
        }),
      );
      assert.equal(r.env.HANGAR_SIZE, p.id);
      assert.equal(r.env.HANGAR_MEM, `${p.containers[t.main]}m`, `${t.id}: main container`);
      // Each container's mem_limit resolves to its preset limit.
      for (const [name, body] of Object.entries(services)) {
        const lim = /mem_limit: (\S+)/.exec(body)?.[1] ?? '';
        assert.equal(fill(lim, env), `${p.containers[name]}m`, `${t.id}/${name} at ${p.id}`);
      }
      // Every ${VAR} without a default is set (secrets are generated).
      for (const m of compose.matchAll(/(?<!\$)\$\{([A-Z0-9_]+)(:-[^}]*)?\}/g))
        if (!m[2]) assert.ok(env.has(m[1]) || m[1] in t.secrets, `${t.id}: \${${m[1]}} at ${p.id}`);
    }
  }
});

test('sizes: Postgres fits its limit (buffers, connections, maintenance)', () => {
  const cases: [string, string][] = [
    ['postgres', 'postgres'],
    ['umami', 'db'],
    ['plausible', 'plausible_db'],
  ];
  for (const [tpl, container] of cases) {
    for (const p of sizingOf(tpl)!.sizes.filter((p) => p.id !== 'unlimited')) {
      const e = renderSize(tpl, p.id).env;
      const limit = p.containers[container];
      const sb = mb(e.PG_SHARED_BUFFERS);
      assert.ok(sb <= limit * 0.3, `${tpl} ${p.id}: shared_buffers ${sb} of ${limit}`);
      assert.ok(mb(e.PG_EFFECTIVE_CACHE_SIZE) < limit);
      // Buffers + ~2.5 MB per idle connection + autovacuum workers' maintenance memory.
      const worst =
        sb + Number(e.PG_MAX_CONNECTIONS) * 2.5 + Number(e.PG_AUTOVACUUM_WORKERS) * mb(e.PG_MAINTENANCE_WORK_MEM) * 0.5;
      assert.ok(worst <= limit, `${tpl} ${p.id}: ${worst} MB > ${limit} MB`);
      if (p.id !== 'large') assert.equal(e.PG_JIT, 'off');
    }
  }
  const small = renderSize('postgres', 'small').env;
  assert.equal(small.PG_PARALLEL_WORKERS, '0');
  // "medium" is Postgres' stock setup in the old default limit.
  assert.deepEqual(
    [
      renderSize('postgres', 'medium').env.PG_SHARED_BUFFERS,
      renderSize('postgres', 'medium').env.PG_MAX_CONNECTIONS,
      renderSize('postgres', 'medium').env.HANGAR_MEM,
    ],
    ['128MB', '100', '512m'],
  );
});

test('sizes: MongoDB cache leaves room for mongod, the health check and backups', () => {
  for (const p of sizingOf('mongodb')!.sizes) {
    const e = renderSize('mongodb', p.id).env;
    const cache = Number(e.MONGO_CACHE_GB) * 1024;
    assert.ok(cache >= 256, 'MongoDB accepts 0.25 GB at least');
    assert.ok(cache + 150 + 100 <= p.containers.mongodb, `${p.id}: cache ${cache} MB in ${p.containers.mongodb} MB`);
    assert.ok(Number(e.MONGO_MAX_CONNS) > 0);
  }
  const compose = fs.readFileSync(path.join(TPL, 'mongodb', 'compose.yml'), 'utf8');
  assert.match(compose, /diagnosticDataCollectionEnabled=false/);
  assert.match(fs.readFileSync(path.join(TPL, 'mongodb', 'mongosh.conf'), 'utf8'), /forceDisableTelemetry: true/);
});

test('sizes: MariaDB and WordPress fit their limits', () => {
  for (const [tpl, container] of [
    ['mariadb', 'mariadb'],
    ['wordpress', 'db'],
  ])
    for (const p of sizingOf(tpl)!.sizes.filter((x) => x.id !== 'unlimited')) {
      const e = renderSize(tpl, p.id).env;
      const need = parseInt(e.MARIADB_BUFFER_POOL) + Number(e.MARIADB_MAX_CONNECTIONS) + 100;
      assert.ok(need <= p.containers[container], `${tpl} ${p.id}: ${need} MB in ${p.containers[container]} MB`);
    }
  for (const p of sizingOf('wordpress')!.sizes.filter((x) => x.id !== 'unlimited')) {
    const e = renderSize('wordpress', p.id).env;
    assert.ok(Number(e.APACHE_WORKERS) * 60 <= p.containers.wordpress, `${p.id}: PHP processes`);
    assert.ok(Number(e.MARIADB_MAX_CONNECTIONS) >= Number(e.APACHE_WORKERS) + 10, `${p.id}: connections`);
  }
});

test('sizes: Redis keeps room for saving; the mode decides eviction and AOF', () => {
  for (const p of sizingOf('redis')!.sizes.filter((x) => x.id !== 'unlimited')) {
    const e = renderSize('redis', p.id).env;
    assert.ok(mb(e.REDIS_MAXMEMORY) <= p.containers.redis * 0.65, `${p.id}: maxmemory ${e.REDIS_MAXMEMORY}`);
  }
  const data = renderSize('redis', 'small').env;
  assert.deepEqual(
    [data.HANGAR_MODE, data.REDIS_POLICY, data.HANGAR_REDIS_AOF],
    ['data', 'noeviction', 'yes'],
    'default: no key is ever dropped',
  );
  const cache = renderSize('redis', 'medium', { mode: 'cache' }).env;
  assert.deepEqual([cache.HANGAR_MODE, cache.REDIS_POLICY, cache.HANGAR_REDIS_AOF], ['cache', 'allkeys-lru', 'no']);
  assert.throws(() => renderSize('redis', 'small', { mode: 'volatile' }));
  assert.throws(() => renderSize('redis', 'huge' as never));
});

test('sizes: Node heap caps stay under the container limit', () => {
  for (const [tpl, container] of [
    ['umami', 'umami'],
    ['uptime-kuma', 'kuma'],
  ]) {
    for (const p of sizingOf(tpl)!.sizes.filter((p) => p.id !== 'unlimited')) {
      const heap = Number(renderSize(tpl, p.id).env.NODE_HEAP_MB);
      assert.ok(
        heap >= 128 && heap + 96 <= p.containers[container],
        `${tpl} ${p.id}: heap ${heap} in ${p.containers[container]}`,
      );
    }
  }
  // Kuma: sqlite only for new services (the variable overrides an older one's MariaDB choice).
  assert.equal(renderSize('uptime-kuma', 'small', { fresh: true }).env.KUMA_DB_TYPE, 'sqlite');
  assert.equal(renderSize('uptime-kuma', 'large').env.KUMA_DB_TYPE, undefined);
});

test('sizes: ClickHouse config caps memory below the limit and keeps merges valid', () => {
  for (const p of sizingOf('plausible')!.sizes.filter((x) => x.id !== 'unlimited')) {
    const r = renderSize('plausible', p.id);
    const xml = r.files['clickhouse/hangar-size.xml'];
    const num = (tag: string) => Number(new RegExp(`<${tag}>(\\d+)</${tag}>`).exec(xml)?.[1]);
    const limit = p.containers.plausible_events_db * 1024 * 1024;
    assert.ok(num('max_server_memory_usage') > 0 && num('max_server_memory_usage') <= limit * 0.8, p.id);
    assert.ok(
      num('mark_cache_size') +
        num('index_mark_cache_size') +
        num('uncompressed_cache_size') +
        num('compiled_expression_cache_size') <=
        limit * 0.4,
      `${p.id}: caches`,
    );
    // ClickHouse refuses MergeTree tables when these reach pool × ratio.
    const slots = num('background_pool_size') * num('background_merges_mutations_concurrency_ratio');
    for (const k of [
      'number_of_free_entries_in_pool_to_lower_max_size_of_merge',
      'number_of_free_entries_in_pool_to_execute_mutation',
      'number_of_free_entries_in_pool_to_execute_optimize_entire_partition',
    ])
      assert.ok(num(k) < slots, `${p.id}: ${k}`);
    assert.match(r.files['clickhouse/hangar-size-users.xml'], /<max_bytes_before_external_group_by>\d+</);
  }
  // The template ships the default size's files (a bind mount needs them to exist).
  const def = renderSize('plausible', sizingOf('plausible')!.defaultSize);
  for (const [name, text] of Object.entries(def.files))
    assert.equal(fs.readFileSync(path.join(TPL, 'plausible', name), 'utf8'), text, name);
  // System log tables off; the compose mounts what Hangar writes.
  const logs = fs.readFileSync(path.join(TPL, 'plausible', 'clickhouse', 'logs.xml'), 'utf8');
  for (const t of [
    'query_log',
    'trace_log',
    'metric_log',
    'asynchronous_metric_log',
    'part_log',
    'text_log',
    'processors_profile_log',
    'query_metric_log',
  ])
    assert.match(logs, new RegExp(`<${t} remove="remove" />`), t);
  const compose = fs.readFileSync(path.join(TPL, 'plausible', 'compose.yml'), 'utf8');
  for (const name of Object.keys(def.files)) assert.ok(compose.includes(`./${name}:`), name);
});

test('sizes: services made before sizes map to the preset that fits their memory', () => {
  // The old defaults all land on "medium" (never less memory than they had).
  for (const [tpl, mem, main] of [
    ['postgres', '512m', 'postgres'],
    ['mongodb', '768m', 'mongodb'],
    ['redis', '256m', 'redis'],
    ['umami', '512m', 'umami'],
    ['plausible', '768m', 'plausible'],
    ['uptime-kuma', '384m', 'kuma'],
  ])
    assert.equal(sizeForMemory(tpl, mem, main), 'medium', tpl);
  assert.equal(sizeForMemory('postgres', '100m', 'postgres'), 'small');
  assert.equal(sizeForMemory('postgres', '4g', 'postgres'), 'large');
  assert.equal(memMb('1g'), 1024);
});

test('sizes: unlimited has no memory limit and the large settings inside', () => {
  for (const tpl of ['postgres', 'mariadb', 'wordpress', 'mongodb', 'redis', 'umami', 'plausible', 'uptime-kuma']) {
    const r = renderSize(tpl, 'unlimited', { fresh: true });
    assert.equal(r.env.HANGAR_MEM, '0', tpl);
    assert.equal(sizingOf(tpl)!.sizes.find((p) => p.id === 'unlimited')!.mb, 0);
  }
  assert.equal(
    renderSize('postgres', 'unlimited').env.PG_SHARED_BUFFERS,
    renderSize('postgres', 'large').env.PG_SHARED_BUFFERS,
  );
  assert.equal(renderSize('redis', 'unlimited', { mode: 'data' }).env.REDIS_MAXMEMORY, '0');
  assert.equal(
    renderSize('redis', 'unlimited', { mode: 'cache' }).env.REDIS_MAXMEMORY,
    renderSize('redis', 'large', { mode: 'cache' }).env.REDIS_MAXMEMORY,
  );
  assert.match(renderSize('plausible', 'unlimited').files['clickhouse/hangar-size.xml'], /<max_server_memory_usage>0</);
});
