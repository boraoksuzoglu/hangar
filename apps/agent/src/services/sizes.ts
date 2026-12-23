// Size presets of the one-click services: "only what you need runs".
//
// A preset sets each container's memory limit AND the settings inside it
// that decide how much memory the program takes (Postgres buffers and
// connections, the MariaDB and MongoDB caches, Apache's PHP processes, Redis maxmemory, the Node heap, ClickHouse
// caches and pools), so the service stays inside its limit instead of being
// OOM-killed. Everything here is pure: renderSize() returns the .env values
// (and, for ClickHouse, config files) a template's compose.yml reads.
//
// Services made before sizes existed have no HANGAR_SIZE: their compose.yml
// (copied at creation) and .env stay exactly as they are until someone
// picks a size. sizeForMemory() maps their memory limit to the nearest
// preset at or above it where a size is needed (moving, disaster recovery).

// "unlimited": no memory limit on the containers; inside, the large settings.
export type SizeId = 'small' | 'medium' | 'large' | 'unlimited';
export const SIZE_IDS: SizeId[] = ['small', 'medium', 'large', 'unlimited'];
type Tuned = Exclude<SizeId, 'unlimited'>;
const tuned = (s: SizeId): Tuned => (s === 'unlimited' ? 'large' : s);

// Memory limit per container (compose service name → MB).
type Limits = Record<string, number>;

export type SizePreset = {
  id: SizeId;
  label: string;
  hint: string; // what it suits (English; the panel translates by service and size id)
  containers: Limits;
  mb: number; // sum of the limits: the most the service can take (0 = no limit)
};

export type ServiceMode = { id: string; label: string; hint: string };

export type ServiceSizing = {
  defaultSize: SizeId;
  sizes: SizePreset[];
  modes?: ServiceMode[];
  defaultMode?: string;
  // What Hangar turns down or off in this service (English; the panel
  // translates them: apps/server/src/locales/<lng>/sizes.json).
  tuning: string[];
};

export type Rendered = { env: Record<string, string>; files: Record<string, string> };

const LABEL: Record<SizeId, string> = { small: 'Small', medium: 'Medium', large: 'Large', unlimited: 'Unlimited' };

// ---------------- Postgres ----------------

type Pg = {
  sharedBuffers: number; // MB, ~25% of the limit (Postgres' own recommendation)
  effectiveCache: number; // MB, planner hint only (no memory is taken): ~75%
  workMem: number; // MB per sort/hash per query
  maintenanceWorkMem: number; // MB for VACUUM / CREATE INDEX / restore
  maxConnections: number; // each idle backend costs ~2-3 MB, busy ones more
  autovacuumWorkers: number; // each may take maintenance_work_mem
  parallelWorkers: number; // per query; each worker is a backend with its own work_mem
  jit: boolean; // LLVM JIT: tens of MB per backend that uses it; rarely helps OLTP
  maxWalSize: number; // MB of WAL between checkpoints (disk, not memory)
};

function pgEnv(p: Pg): Record<string, string> {
  return {
    PG_SHARED_BUFFERS: `${p.sharedBuffers}MB`,
    PG_EFFECTIVE_CACHE_SIZE: `${p.effectiveCache}MB`,
    PG_WORK_MEM: `${p.workMem}MB`,
    PG_MAINTENANCE_WORK_MEM: `${p.maintenanceWorkMem}MB`,
    PG_MAX_CONNECTIONS: String(p.maxConnections),
    PG_AUTOVACUUM_WORKERS: String(p.autovacuumWorkers),
    PG_PARALLEL_WORKERS: String(p.parallelWorkers),
    PG_JIT: p.jit ? 'on' : 'off',
    PG_MAX_WAL_SIZE: `${p.maxWalSize}MB`,
  };
}

// The plain Postgres service. "medium" is Postgres' stock configuration
// (shared_buffers 128MB, 100 connections) in the old 512 MB limit.
const PG_STANDALONE: Record<Tuned, Pg> = {
  small: {
    sharedBuffers: 64,
    effectiveCache: 192,
    workMem: 2,
    maintenanceWorkMem: 32,
    maxConnections: 40,
    autovacuumWorkers: 2,
    parallelWorkers: 0,
    jit: false,
    maxWalSize: 512,
  },
  medium: {
    sharedBuffers: 128,
    effectiveCache: 384,
    workMem: 4,
    maintenanceWorkMem: 64,
    maxConnections: 100,
    autovacuumWorkers: 3,
    parallelWorkers: 1,
    jit: false,
    maxWalSize: 1024,
  },
  large: {
    sharedBuffers: 256,
    effectiveCache: 768,
    workMem: 8,
    maintenanceWorkMem: 128,
    maxConnections: 120,
    autovacuumWorkers: 3,
    parallelWorkers: 2,
    jit: true,
    maxWalSize: 2048,
  },
};
// /dev/shm (parallel query); counts toward the limit only when used.
const PG_SHM: Record<Tuned, string> = { small: '64m', medium: '128m', large: '256m' };

// The database next to Umami and Plausible: one app with a small pool.
const PG_SIDECAR: Record<Tuned, Pg> = {
  small: {
    sharedBuffers: 32,
    effectiveCache: 96,
    workMem: 2,
    maintenanceWorkMem: 16,
    maxConnections: 30,
    autovacuumWorkers: 2,
    parallelWorkers: 0,
    jit: false,
    maxWalSize: 256,
  },
  medium: {
    sharedBuffers: 64,
    effectiveCache: 192,
    workMem: 4,
    maintenanceWorkMem: 32,
    maxConnections: 50,
    autovacuumWorkers: 2,
    parallelWorkers: 0,
    jit: false,
    maxWalSize: 512,
  },
  large: {
    sharedBuffers: 128,
    effectiveCache: 384,
    workMem: 4,
    maintenanceWorkMem: 64,
    maxConnections: 100,
    autovacuumWorkers: 3,
    parallelWorkers: 1,
    jit: false,
    maxWalSize: 1024,
  },
};

// ---------------- MariaDB ----------------

// The InnoDB buffer pool is the main memory user (MariaDB's default: 128 MB,
// Medium). Outside it mariadbd needs ~100 MB, plus ~1 MB per connection in
// use, plus mariadb-dump during backups in the same container.
type Maria = { bufferPool: number; maxConnections: number };
const mariaEnv = (m: Maria) => ({
  MARIADB_BUFFER_POOL: `${m.bufferPool}M`,
  MARIADB_MAX_CONNECTIONS: String(m.maxConnections),
});
const MARIADB: Record<Tuned, Maria> = {
  small: { bufferPool: 64, maxConnections: 50 },
  medium: { bufferPool: 128, maxConnections: 100 },
  large: { bufferPool: 512, maxConnections: 200 },
};

// ---------------- WordPress ----------------

// A PHP process takes 40-60 MB, a heavy page (page builders, image resizing)
// up to 256 MB (php.ini memory_limit). Its database gets one connection per
// process, and a few more for backups and the health check.
const WP_WORKERS: Record<Tuned, number> = { small: 6, medium: 12, large: 30 };
const WP_DB: Record<Tuned, Maria> = {
  small: { bufferPool: 64, maxConnections: 30 },
  medium: { bufferPool: 128, maxConnections: 50 },
  large: { bufferPool: 256, maxConnections: 80 },
};

// ---------------- MongoDB ----------------

// WiredTiger's cache is MongoDB's main memory user (default: half of
// limit−1 GB, at least 256 MB). Outside the cache mongod needs ~150 MB, plus
// ~1 MB per connection, plus the mongosh health check and mongodump/
// mongorestore during backups, which run inside the same container.
const MONGO: Record<Tuned, { cacheGb: string; maxConns: number }> = {
  small: { cacheGb: '0.25', maxConns: 100 }, // 0.25 GB is the smallest cache MongoDB accepts
  medium: { cacheGb: '0.5', maxConns: 200 },
  large: { cacheGb: '1', maxConns: 500 },
};

// ---------------- Redis ----------------

// maxmemory counts the data only. Saving (RDB snapshots, AOF rewrite and the
// backup's `redis-cli --rdb`) forks, and pages written meanwhile are copied,
// so ~40% of the limit stays free for that and for fragmentation.
const REDIS_MAXMEMORY: Record<Tuned, string> = { small: '80mb', medium: '160mb', large: '640mb' };

// ---------------- Node (Umami, Uptime Kuma) ----------------

// V8's old-generation heap cap. The rest of the limit is for code, native
// memory (sqlite, buffers) and the young generation.
const UMAMI_HEAP: Record<Tuned, number> = { small: 224, medium: 320, large: 704 };
const KUMA_HEAP: Record<Tuned, number> = { small: 128, medium: 224, large: 512 };

// ---------------- ClickHouse (Plausible) ----------------

type Ch = {
  markCache: number;
  indexMarkCache: number;
  uncompressedCache: number;
  compiledExpressions: number;
  maxQueries: number;
  pool: number;
  mergeBlock: number;
};
const CH: Record<Tuned, Ch> = {
  small: {
    markCache: 64,
    indexMarkCache: 16,
    uncompressedCache: 0,
    compiledExpressions: 16,
    maxQueries: 30,
    pool: 2,
    mergeBlock: 1024,
  },
  medium: {
    markCache: 128,
    indexMarkCache: 32,
    uncompressedCache: 16,
    compiledExpressions: 32,
    maxQueries: 60,
    pool: 4,
    mergeBlock: 4096,
  },
  large: {
    markCache: 256,
    indexMarkCache: 64,
    uncompressedCache: 32,
    compiledExpressions: 64,
    maxQueries: 100,
    pool: 8,
    mergeBlock: 8192,
  },
};
const MB = 1024 * 1024;

// Server settings (config.d). Based on ClickHouse's "less than 16 GB of RAM"
// advice and Altinity's low-memory example.
export function clickhouseConfig(size: Tuned, limitMb: number) {
  // limitMb 0 (no container limit): max_server_memory_usage 0 is ClickHouse's own default (a share of the RAM).
  const c = CH[size];
  // Free pool entries below which merges shrink / mutations wait: must stay
  // under background_pool_size × concurrency ratio (2), or ClickHouse refuses
  // the tables.
  const free = c.pool;
  return `<!-- Written by Hangar for the "${size}" size (container limit ${limitMb} MB). Changing the size rewrites it. -->
<clickhouse>
    <!-- Stop well below the container limit: queries fail before the kernel kills ClickHouse. -->
    <max_server_memory_usage>${Math.floor(limitMb * 0.75) * MB}</max_server_memory_usage>
    <mark_cache_size>${c.markCache * MB}</mark_cache_size>
    <index_mark_cache_size>${c.indexMarkCache * MB}</index_mark_cache_size>
    <uncompressed_cache_size>${c.uncompressedCache * MB}</uncompressed_cache_size>
    <compiled_expression_cache_size>${c.compiledExpressions * MB}</compiled_expression_cache_size>
    <max_concurrent_queries>${c.maxQueries}</max_concurrent_queries>

    <!-- Fewer background threads: fewer merges at once, lower peaks. Plausible needs no replication, Kafka or distributed tables. -->
    <background_pool_size>${c.pool}</background_pool_size>
    <background_merges_mutations_concurrency_ratio>2</background_merges_mutations_concurrency_ratio>
    <background_common_pool_size>2</background_common_pool_size>
    <background_schedule_pool_size>16</background_schedule_pool_size>
    <background_buffer_flush_schedule_pool_size>1</background_buffer_flush_schedule_pool_size>
    <background_move_pool_size>1</background_move_pool_size>
    <background_fetches_pool_size>1</background_fetches_pool_size>
    <background_message_broker_schedule_pool_size>1</background_message_broker_schedule_pool_size>
    <background_distributed_schedule_pool_size>1</background_distributed_schedule_pool_size>
    <merge_tree>
        <merge_max_block_size>${c.mergeBlock}</merge_max_block_size>
        <number_of_free_entries_in_pool_to_lower_max_size_of_merge>${free}</number_of_free_entries_in_pool_to_lower_max_size_of_merge>
        <number_of_free_entries_in_pool_to_execute_mutation>${free}</number_of_free_entries_in_pool_to_execute_mutation>
        <number_of_free_entries_in_pool_to_execute_optimize_entire_partition>${free}</number_of_free_entries_in_pool_to_execute_optimize_entire_partition>
    </merge_tree>

    <!-- Plausible talks HTTP only. -->
    <mysql_port remove="1" />
    <postgresql_port remove="1" />
</clickhouse>
`;
}

// Query settings (users.d): big GROUP BY / ORDER BY spill to disk instead of
// failing at the memory cap.
export function clickhouseProfile(size: Tuned, limitMb: number) {
  const spill = Math.floor(limitMb * 0.2) * MB;
  return `<!-- Written by Hangar for the "${size}" size. Changing the size rewrites it. -->
<clickhouse>
    <profiles>
        <default>
            <max_bytes_before_external_group_by>${spill}</max_bytes_before_external_group_by>
            <max_bytes_before_external_sort>${spill}</max_bytes_before_external_sort>
        </default>
    </profiles>
</clickhouse>
`;
}

// ---------------- the presets ----------------

const preset = (id: SizeId, hint: string, containers: Limits): SizePreset => ({
  id,
  label: LABEL[id],
  hint,
  containers,
  mb: Object.values(containers).reduce((a, b) => a + b, 0),
});
const unlimited = (large: SizePreset): SizePreset => ({
  id: 'unlimited',
  label: LABEL.unlimited,
  hint: 'No memory limit; it can use the free memory of the server.',
  containers: large.containers,
  mb: 0,
});

const SIZING: Record<string, ServiceSizing> = {
  postgres: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Personal projects', { postgres: 256 }),
      preset('medium', 'Teams', { postgres: 512 }),
      preset('large', 'Production', { postgres: 1024 }),
    ],
    tuning: [
      'Cache, query memory, connection count and autovacuum are set by size.',
      'JIT is on only in the Large size.',
    ],
  },
  mariadb: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Personal projects', { mariadb: 256 }),
      preset('medium', 'Teams', { mariadb: 512 }),
      preset('large', 'Production', { mariadb: 1024 }),
    ],
    tuning: ['Cache and connection limit are set by size.'],
  },
  mongodb: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Personal projects', { mongodb: 512 }),
      preset('medium', 'Teams', { mongodb: 1024 }),
      preset('large', 'Production', { mongodb: 2048 }),
    ],
    tuning: ['Cache and connection limit are set by size.', 'Diagnostic data collection and telemetry are off.'],
  },
  redis: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Sessions, small queues', { redis: 128 }),
      preset('medium', 'Teams', { redis: 256 }),
      preset('large', 'Large cache, busy queues', { redis: 1024 }),
    ],
    modes: [
      {
        id: 'data',
        label: 'Persistent data / queue',
        hint: 'For queues, sessions and counters. Data is written to disk; no key is ever evicted.',
      },
      {
        id: 'cache',
        label: 'Cache',
        hint: 'For data that can be rebuilt. When full, the least recently used keys are evicted.',
      },
    ],
    defaultMode: 'data',
    tuning: ['The data limit is about 60% of the memory; the rest is kept for saving to disk.'],
  },
  wordpress: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'A blog or company site', { wordpress: 512, db: 256 }),
      preset('medium', 'Many plugins, a small shop', { wordpress: 1024, db: 384 }),
      preset('large', 'Heavy traffic, a large shop', { wordpress: 2048, db: 768 }),
    ],
    tuning: ['The number of PHP processes and the database memory are set by size.'],
  },
  umami: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'A few sites', { umami: 384, db: 192 }),
      preset('medium', 'Many sites', { umami: 512, db: 256 }),
      preset('large', 'Heavy traffic', { umami: 1024, db: 512 }),
    ],
    tuning: ['App and database memory are set by size.'],
  },
  plausible: {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Personal sites', { plausible: 512, plausible_db: 128, plausible_events_db: 640 }),
      preset('medium', 'Many sites', { plausible: 768, plausible_db: 256, plausible_events_db: 1024 }),
      preset('large', 'Heavy traffic', { plausible: 1024, plausible_db: 512, plausible_events_db: 2048 }),
    ],
    tuning: ['ClickHouse caches and concurrent jobs are set by size.', 'ClickHouse system log tables are off.'],
  },
  'uptime-kuma': {
    defaultSize: 'small',
    sizes: [
      preset('small', 'Up to 25 monitors', { kuma: 256 }),
      preset('medium', 'Up to 100 monitors', { kuma: 384 }),
      preset('large', 'Hundreds of monitors', { kuma: 768 }),
    ],
    tuning: ['App memory is set by size.', 'SQLite is used as the database.'],
  },
};

// Every service can also run without a memory limit.
for (const x of Object.values(SIZING)) x.sizes.push(unlimited(x.sizes.find((p) => p.id === 'large')!));

export function sizingOf(template: string): ServiceSizing | null {
  return SIZING[template] ?? null;
}

export const isSize = (v: unknown): v is SizeId => typeof v === 'string' && (SIZE_IDS as string[]).includes(v);

// Docker memory ("512m", "1g") in MB.
export function memMb(mem: string): number {
  const m = /^(\d+)([mg])$/.exec(mem.trim().toLowerCase());
  if (!m) return 0;
  return Number(m[1]) * (m[2] === 'g' ? 1024 : 1);
}

// A service without a size (made before sizes, or an older panel that sends
// only a memory limit): the smallest preset whose main container gets at
// least that much, else the largest.
export function sizeForMemory(template: string, mem: string, main: string): SizeId {
  const s = sizingOf(template);
  if (!s) return 'small';
  const want = memMb(mem);
  const limited = s.sizes.filter((p) => p.id !== 'unlimited');
  return limited.find((p) => (p.containers[main] ?? 0) >= want)?.id ?? limited[limited.length - 1].id;
}

// The .env values (and files) of a template at a size. fresh: a new service
// (not resizing an old one): settings that must not change under existing
// data are only set then.
export function renderSize(template: string, size: SizeId, opts: { mode?: string; fresh?: boolean } = {}): Rendered {
  const s = sizingOf(template);
  if (!s) throw new Error(`${template} has no sizes`);
  const p = s.sizes.find((x) => x.id === size);
  if (!p) throw new Error(`unknown size ${size}`);
  const mem = (name: string) => (size === 'unlimited' ? '0' : `${p.containers[name]}m`); // 0 = no limit
  const t = tuned(size); // inside: the large settings when unlimited
  const env: Record<string, string> = { HANGAR_SIZE: size };
  const files: Record<string, string> = {};
  switch (template) {
    case 'postgres':
      Object.assign(env, { HANGAR_MEM: mem('postgres'), PG_SHM: PG_SHM[t] }, pgEnv(PG_STANDALONE[t]));
      break;
    case 'mariadb':
      Object.assign(env, { HANGAR_MEM: mem('mariadb') }, mariaEnv(MARIADB[t]));
      break;
    case 'wordpress':
      Object.assign(
        env,
        { HANGAR_MEM: mem('wordpress'), HANGAR_MEM_DB: mem('db'), APACHE_WORKERS: String(WP_WORKERS[t]) },
        mariaEnv(WP_DB[t]),
      );
      break;
    case 'mongodb':
      Object.assign(env, {
        HANGAR_MEM: mem('mongodb'),
        MONGO_CACHE_GB: MONGO[t].cacheGb,
        MONGO_MAX_CONNS: String(MONGO[t].maxConns),
      });
      break;
    case 'redis': {
      const mode = opts.mode ?? s.defaultMode!;
      if (!s.modes!.some((m) => m.id === mode)) throw new Error(`unknown mode ${mode}`);
      Object.assign(env, {
        HANGAR_MODE: mode,
        HANGAR_MEM: mem('redis'),
        // Unlimited: no maxmemory for data (Redis' default), the large cap for a cache (it must evict at some point).
        REDIS_MAXMEMORY: size === 'unlimited' && mode !== 'cache' ? '0' : REDIS_MAXMEMORY[t],
        REDIS_POLICY: mode === 'cache' ? 'allkeys-lru' : 'noeviction',
        HANGAR_REDIS_AOF: mode === 'cache' ? 'no' : 'yes',
      });
      break;
    }
    case 'umami':
      // Umami's Prisma pool is 2 × CPU cores + 1 connections (33 on a 16-core host).
      Object.assign(
        env,
        { HANGAR_MEM: mem('umami'), HANGAR_MEM_DB: mem('db'), NODE_HEAP_MB: String(UMAMI_HEAP[t]) },
        pgEnv({ ...PG_SIDECAR[t], maxConnections: Math.max(PG_SIDECAR[t].maxConnections, 50) }),
      );
      break;
    case 'plausible':
      Object.assign(
        env,
        { HANGAR_MEM: mem('plausible'), HANGAR_MEM_DB: mem('plausible_db'), HANGAR_MEM_CH: mem('plausible_events_db') },
        pgEnv(PG_SIDECAR[t]),
      );
      files['clickhouse/hangar-size.xml'] = clickhouseConfig(
        t,
        size === 'unlimited' ? 0 : p.containers.plausible_events_db,
      );
      files['clickhouse/hangar-size-users.xml'] = clickhouseProfile(
        t,
        size === 'unlimited' ? 0 : p.containers.plausible_events_db,
      );
      break;
    case 'uptime-kuma':
      Object.assign(env, { HANGAR_MEM: mem('kuma'), NODE_HEAP_MB: String(KUMA_HEAP[t]) });
      // Skips Kuma's database wizard. Only for new services: the variable
      // overrides data/db-config.json on every start, and an older service
      // may have picked MariaDB there.
      if (opts.fresh) env.KUMA_DB_TYPE = 'sqlite';
      break;
    default:
      throw new Error(`${template} has no sizes`);
  }
  return { env, files };
}
