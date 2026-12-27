import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CatalogRowSchema } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { EMBEDDING_DIMENSIONS, EMBEDDING_METRIC, EMBEDDING_MODEL } from '../src/embedding';
import type { Catalog } from '../src/types';
import {
  AUTH_RETRY_DELAY_MS,
  AUTH_RETRY_TIMEOUT_MS,
  CfApiError,
  EMBED_BATCH_SIZE,
  PRUNE_BATCH_SIZE,
  embedAndUpsert,
  ensureIndex,
  loadCatalog,
  parseCatalog,
  loadDeleteCandidates,
  pruneRemovedPaths,
} from '../scripts/embed-catalog.ts';

const ENV = {
  CLOUDFLARE_ACCOUNT_ID: 'acct123',
  CLOUDFLARE_API_TOKEN: 'token-secret',
  VECTORIZE_INDEX_NAME: 'kilo-mcp-catalog-dev',
};

/** A minimal catalog of `count` rows. */
function catalogOf(count: number): Catalog {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      `proc${i}.list`,
      {
        path: `proc${i}.list`,
        kind: 'query',
        summary: `Summary ${i}`,
        inputSchema: {},
        tags: [`tag${i}`],
        searchBlob: `proc${i}.list Summary ${i} tag${i}`,
      },
    ])
  );
}

/**
 * One well-formed catalog row with an arbitrary `kind`, for validator tests.
 * Built as a raw record because `parseCatalog` validates unknown JSON before
 * it is narrowed to `Catalog`.
 */
function rowOf(path: string, kind: string): Record<string, unknown> {
  return {
    path,
    kind,
    summary: `Summary ${path}`,
    inputSchema: {},
    tags: [`tag:${path}`],
    searchBlob: `${path} Summary ${path} tag:${path}`,
  };
}

type RecordedCall = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

/** A fetch fake that records calls and answers each route via `routes`. */
function fetchFake(routes: Array<(call: RecordedCall) => unknown | undefined>): {
  fetchImpl: (
    url: string,
    init?: Record<string, unknown>
  ) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = async (url: string, init?: Record<string, unknown>) => {
    const call: RecordedCall = {
      url,
      method: init?.['method'] as string | undefined,
      headers: init?.['headers'] as Record<string, string> | undefined,
      body: init?.['body'] as string | undefined,
    };
    calls.push(call);
    for (const route of routes) {
      const result = route(call);
      if (result !== undefined) {
        return { ok: true, status: 200, json: async () => ({ success: true, result }) };
      }
    }
    return {
      ok: false,
      status: 404,
      json: async () => ({ success: false, errors: [{ code: 7000, message: 'index not found' }] }),
    };
  };
  return { fetchImpl, calls };
}

/** Narrows a parsed delete_by_ids body so the test reads `ids` without a cast. */
function hasIds(value: unknown): value is { ids: string[] } {
  if (typeof value !== 'object' || value === null || !('ids' in value)) return false;
  const { ids } = value;
  return Array.isArray(ids) && ids.every(id => typeof id === 'string');
}

/** One scripted HTTP reply: an error envelope or a success envelope. */
type HttpReply = { status: number; body: unknown };

type FakeFetch = (
  url: string,
  init?: Record<string, unknown>
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** A fetch fake whose status and body, HTTP errors included, come from `reply`. */
function httpFake(reply: (call: RecordedCall) => HttpReply): {
  fetchImpl: FakeFetch;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FakeFetch = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init?.['method'] as string | undefined,
      headers: init?.['headers'] as Record<string, string> | undefined,
      body: init?.['body'] as string | undefined,
    };
    calls.push(call);
    const { status, body } = reply(call);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fetchImpl, calls };
}

/** A fake clock: `sleep` advances the clock instead of waiting and records each wait. */
type FakeClock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
};

function fakeClock(): FakeClock {
  const sleeps: number[] = [];
  let time = 0;
  return {
    now: () => time,
    sleep: async ms => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

/** The 401 envelope a Cloudflare node returns before it has the new token. */
const AUTH_PROPAGATION_ERROR: HttpReply = {
  status: 401,
  body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
};

describe('ensureIndex', () => {
  it('creates the index with the pinned dimensions and metric when it does not exist', async () => {
    const { fetchImpl, calls } = fetchFake([
      call =>
        call.url.endsWith(`/vectorize/v2/indexes/${ENV.VECTORIZE_INDEX_NAME}`) ? null : undefined,
      call => (call.url.endsWith('/vectorize/v2/indexes') ? {} : undefined),
    ]);
    const log = vi.fn();
    const outcome = await ensureIndex({
      ...ENV,
      catalog: {},
      fetchImpl,
      log,
    });
    expect(outcome).toEqual({ created: true, indexName: 'kilo-mcp-catalog-dev' });
    const create = calls.find(call => call.method === 'POST');
    expect(create?.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ENV.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes`
    );
    expect(JSON.parse(create!.body!)).toEqual({
      name: 'kilo-mcp-catalog-dev',
      config: { dimensions: EMBEDDING_DIMENSIONS, metric: EMBEDDING_METRIC },
      description: expect.any(String),
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('created index'));
  });

  it('leaves an existing index untouched (idempotent)', async () => {
    const { fetchImpl, calls } = fetchFake([
      call =>
        call.url.endsWith(`/vectorize/v2/indexes/${ENV.VECTORIZE_INDEX_NAME}`)
          ? { name: ENV.VECTORIZE_INDEX_NAME }
          : undefined,
    ]);
    const outcome = await ensureIndex({ ...ENV, catalog: {}, fetchImpl });
    expect(outcome).toEqual({ created: false, indexName: 'kilo-mcp-catalog-dev' });
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(0);
  });

  it('surfaces the HTTP status, numeric code and message for an API error', async () => {
    const fetchImpl = async () => ({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        errors: [{ code: 10000, message: 'authentication error' }],
      }),
    });
    await expect(ensureIndex({ ...ENV, catalog: {}, fetchImpl })).rejects.toThrow(CfApiError);
    await expect(ensureIndex({ ...ENV, catalog: {}, fetchImpl })).rejects.toThrow(
      'failed (HTTP 403): code 10000: authentication error'
    );
  });
});

describe('embedAndUpsert', () => {
  it('embeds searchBlobs with the pinned model and upserts vector id = path with {path, kind, tags} metadata', async () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.5);
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.includes('/ai/run/') ? { data: [vector] } : undefined),
      call => (call.url.includes('/upsert') ? { count: 1, mutationId: 'm1' } : undefined),
    ]);
    const outcome = await embedAndUpsert({ ...ENV, catalog: catalogOf(1), fetchImpl });
    expect(outcome).toEqual({ vectors: 1 });

    const embed = calls.find(call => call.url.includes('/ai/run/'))!;
    expect(embed.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ENV.CLOUDFLARE_ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`
    );
    expect(JSON.parse(embed.body!)).toEqual({ text: ['proc0.list Summary 0 tag0'] });

    const upsert = calls.find(call => call.url.includes('/upsert'))!;
    expect(upsert.headers?.['Content-Type']).toBe('application/x-ndjson');
    const record = JSON.parse(upsert.body!.split('\n')[0]!);
    expect(record.id).toBe('proc0.list');
    expect(record.values).toEqual(vector);
    expect(record.metadata).toEqual({ path: 'proc0.list', kind: 'query', tags: ['tag0'] });
  });

  it('batches at most 64 rows per embed and upsert request', async () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.25);
    const count = EMBED_BATCH_SIZE * 2 + 5;
    const { fetchImpl, calls } = fetchFake([
      call => {
        if (!call.url.includes('/ai/run/')) return undefined;
        const requested = (JSON.parse(call.body!) as { text: string[] }).text.length;
        return { data: Array.from({ length: requested }, () => vector) };
      },
      call => (call.url.includes('/upsert') ? { count: call.body!.split('\n').length } : undefined),
    ]);
    const outcome = await embedAndUpsert({ ...ENV, catalog: catalogOf(count), fetchImpl });
    const embedCalls = calls.filter(call => call.url.includes('/ai/run/'));
    expect(embedCalls).toHaveLength(3);
    const batchSizes = embedCalls.map(
      call => (JSON.parse(call.body!) as { text: string[] }).text.length
    );
    expect(batchSizes).toEqual([EMBED_BATCH_SIZE, EMBED_BATCH_SIZE, 5]);
    expect(outcome.vectors).toBe(count);
  });

  it('indexes a mutation row with kind "mutation" in the vector metadata', async () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.75);
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.includes('/ai/run/') ? { data: [vector] } : undefined),
      call => (call.url.includes('/upsert') ? { count: 1 } : undefined),
    ]);
    const catalog = parseCatalog({
      'agentProfiles.create': rowOf('agentProfiles.create', 'mutation'),
    });
    await embedAndUpsert({ ...ENV, catalog, fetchImpl });
    const upsert = calls.find(call => call.url.includes('/upsert'))!;
    const record = JSON.parse(upsert.body!.split('\n')[0]!);
    expect(record).toMatchObject({
      id: 'agentProfiles.create',
      metadata: {
        path: 'agentProfiles.create',
        kind: 'mutation',
        tags: ['tag:agentProfiles.create'],
      },
    });
  });

  it('fails loudly when the embedding API returns fewer vectors than rows sent', async () => {
    const { fetchImpl } = fetchFake([
      call => (call.url.includes('/ai/run/') ? { data: [] } : undefined),
    ]);
    await expect(embedAndUpsert({ ...ENV, catalog: catalogOf(2), fetchImpl })).rejects.toThrow(
      'returned 0 vectors for a batch of 2'
    );
  });
});

describe('pruneRemovedPaths', () => {
  const deleteUrl = `https://api.cloudflare.com/client/v4/accounts/${ENV.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${ENV.VECTORIZE_INDEX_NAME}/delete_by_ids`;

  it('deletes every known id the current catalog no longer has', async () => {
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.endsWith('/delete_by_ids') ? { mutationId: 'm1' } : undefined),
    ]);
    // The history names an id from an older release and one from a run whose
    // prune failed: both must go, so a failed run cannot strand a vector.
    const everIndexed = ['proc0.list', 'gone.lastRelease', 'gone.failedRun', 'gone.failedRun'];
    const outcome = await pruneRemovedPaths(
      { ...ENV, catalog: catalogOf(1), fetchImpl },
      everIndexed
    );
    expect(outcome).toEqual({ deleted: ['gone.failedRun', 'gone.lastRelease'] });
    const deletes = calls.filter(call => call.url.endsWith('/delete_by_ids'));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.url).toBe(deleteUrl);
    expect(deletes[0]!.method).toBe('POST');
    const body: unknown = JSON.parse(deletes[0]!.body!);
    if (!hasIds(body)) throw new Error('delete body has no ids array');
    expect(body.ids).toEqual(['gone.failedRun', 'gone.lastRelease']);
  });

  it('issues no request when every known id is still in the catalog', async () => {
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.endsWith('/delete_by_ids') ? {} : undefined),
    ]);
    const outcome = await pruneRemovedPaths({ ...ENV, catalog: catalogOf(2), fetchImpl }, [
      'proc0.list',
      'proc1.list',
    ]);
    expect(outcome).toEqual({ deleted: [] });
    expect(calls).toHaveLength(0);
  });

  it('prunes nothing without a known id list', async () => {
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.endsWith('/delete_by_ids') ? {} : undefined),
    ]);
    expect(
      await pruneRemovedPaths({ ...ENV, catalog: catalogOf(1), fetchImpl }, undefined)
    ).toEqual({ deleted: [] });
    expect(await pruneRemovedPaths({ ...ENV, catalog: catalogOf(1), fetchImpl }, [])).toEqual({
      deleted: [],
    });
    expect(calls).toHaveLength(0);
  });

  it('prunes nothing when the current catalog is empty, so a bad artifact cannot empty the index', async () => {
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.endsWith('/delete_by_ids') ? {} : undefined),
    ]);
    const outcome = await pruneRemovedPaths({ ...ENV, catalog: {}, fetchImpl }, [
      'proc0.list',
      'proc1.list',
    ]);
    expect(outcome).toEqual({ deleted: [] });
    expect(calls).toHaveLength(0);
  });

  it('batches deletes at PRUNE_BATCH_SIZE ids', async () => {
    const removedIds = Array.from({ length: PRUNE_BATCH_SIZE + 2 }, (_, i) => `gone${i}.list`);
    const { fetchImpl, calls } = fetchFake([
      call => (call.url.endsWith('/delete_by_ids') ? {} : undefined),
    ]);
    const outcome = await pruneRemovedPaths({ ...ENV, catalog: catalogOf(1), fetchImpl }, [
      'proc0.list',
      ...removedIds,
    ]);
    const ordered = [...removedIds].sort();
    const deletes = calls.filter(call => call.url.endsWith('/delete_by_ids'));
    expect(deletes).toHaveLength(2);
    const firstBatch: unknown = JSON.parse(deletes[0]!.body!);
    const lastBatch: unknown = JSON.parse(deletes[1]!.body!);
    if (!hasIds(firstBatch) || !hasIds(lastBatch)) throw new Error('delete body has no ids array');
    expect(firstBatch.ids).toHaveLength(PRUNE_BATCH_SIZE);
    expect(lastBatch.ids).toEqual(ordered.slice(-2));
    expect(outcome.deleted).toEqual(ordered);
  });
});

describe('loadDeleteCandidates', () => {
  it('reads the newline-delimited id list and reports none when the path is absent', () => {
    const path = join(tmpdir(), `kilo-catalog-ids-${process.pid}.txt`);
    writeFileSync(path, 'a.list\nb.get\n\n  c.create  \n');
    try {
      expect(loadDeleteCandidates(path)).toEqual(['a.list', 'b.get', 'c.create']);
      expect(loadDeleteCandidates(undefined)).toBeUndefined();
      expect(loadDeleteCandidates('')).toBeUndefined();
    } finally {
      rmSync(path, { force: true });
    }
  });
});

describe('loadCatalog', () => {
  it('reads the committed catalog.json beside the script (regression: double-encoded import.meta.url ENOENT)', () => {
    const catalog = loadCatalog();
    const rows = Object.values(catalog);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.path).toBeTruthy();
      expect(typeof row.searchBlob).toBe('string');
      expect(row.searchBlob.length).toBeGreaterThan(0);
    }
  });
});

describe('parseCatalog', () => {
  it('accepts a well-formed catalog and rejects malformed shapes', () => {
    const catalog = catalogOf(1);
    expect(parseCatalog(catalog)).toEqual(catalog);
    expect(() => parseCatalog(null)).toThrow(/JSON object/);
    expect(() => parseCatalog([])).toThrow(/JSON object/);
    expect(() => parseCatalog({ 'proc0.list': { path: 'proc0.list' } })).toThrow(/not a valid/);
    expect(() => parseCatalog({ wrong: catalog['proc0.list'] })).toThrow(/not a valid/);
  });

  it('accepts a mutation row and keeps its kind', () => {
    const mutation = rowOf('agentProfiles.create', 'mutation');
    const parsed = parseCatalog({ 'agentProfiles.create': mutation });
    expect(parsed).toEqual({ 'agentProfiles.create': mutation });
    expect(parsed['agentProfiles.create'].kind).toBe('mutation');
  });

  it('rejects an unknown kind (subscription)', () => {
    const subscription = rowOf('agentProfiles.onChanged', 'subscription');
    expect(() => parseCatalog({ 'agentProfiles.onChanged': subscription })).toThrow(/not a valid/);
  });

  it('rejects malformed admin and debug guard markers', () => {
    const base = rowOf('debug.ping', 'query');
    expect(() => parseCatalog({ 'debug.ping': { ...base, admin: false } })).toThrow(/not a valid/);
    expect(() => parseCatalog({ 'debug.ping': { ...base, debug: 'true' } })).toThrow(/not a valid/);
    expect(() => parseCatalog({ 'debug.ping': { ...base, admin: null } })).toThrow(/not a valid/);
    expect(() => parseCatalog({ 'debug.ping': { ...base, debug: 1 } })).toThrow(/not a valid/);
  });

  it('accepts literal-true admin and debug guard markers', () => {
    const debug = { ...rowOf('debug.ping', 'query'), debug: true as const };
    expect(parseCatalog({ 'debug.ping': debug })).toEqual({ 'debug.ping': debug });
    const admin = { ...rowOf('admin.users.list', 'query'), admin: true as const };
    expect(parseCatalog({ 'admin.users.list': admin })).toEqual({ 'admin.users.list': admin });
  });

  it('matches CatalogRowSchema acceptance and output for every row shape', () => {
    const base = rowOf('proc.list', 'query');
    const candidates: Array<{ label: string; row: unknown }> = [
      { label: 'base query', row: base },
      { label: 'mutation', row: rowOf('proc.list', 'mutation') },
      { label: 'unknown kind', row: rowOf('proc.list', 'subscription') },
      { label: 'missing kind', row: { ...base, kind: undefined } },
      { label: 'non-string path', row: { ...base, path: 42 } },
      { label: 'non-string summary', row: { ...base, summary: 1 } },
      { label: 'non-string searchBlob', row: { ...base, searchBlob: null } },
      { label: 'non-array tags', row: { ...base, tags: 'tag' } },
      { label: 'non-string tag', row: { ...base, tags: [1] } },
      { label: 'null inputSchema', row: { ...base, inputSchema: null } },
      { label: 'array inputSchema', row: { ...base, inputSchema: [] } },
      { label: 'string inputSchema', row: { ...base, inputSchema: 'x' } },
      { label: 'nested inputSchema', row: { ...base, inputSchema: { a: { b: [1] } } } },
      { label: 'admin true', row: { ...base, admin: true } },
      { label: 'admin false', row: { ...base, admin: false } },
      { label: 'admin string', row: { ...base, admin: 'true' } },
      { label: 'admin null', row: { ...base, admin: null } },
      { label: 'admin number', row: { ...base, admin: 1 } },
      { label: 'debug true', row: { ...base, debug: true } },
      { label: 'debug false', row: { ...base, debug: false } },
      { label: 'debug string', row: { ...base, debug: 'true' } },
      { label: 'debug null', row: { ...base, debug: null } },
      { label: 'debug number', row: { ...base, debug: 1 } },
      { label: 'both guards', row: { ...base, admin: true, debug: true } },
      { label: 'unknown keys stripped', row: { ...base, extra: 'ignored' } },
      { label: 'null row', row: null },
      { label: 'array row', row: [] },
      { label: 'string row', row: 'proc.list' },
    ];

    for (const { label, row } of candidates) {
      const key =
        typeof row === 'object' &&
        row !== null &&
        typeof (row as Record<string, unknown>)['path'] === 'string'
          ? ((row as Record<string, unknown>)['path'] as string)
          : 'proc.list';
      const schemaResult = CatalogRowSchema.safeParse(row);
      if (schemaResult.success) {
        expect(parseCatalog({ [key]: row }), label).toEqual({ [key]: schemaResult.data });
      } else {
        expect(() => parseCatalog({ [key]: row }), label).toThrow(/not a valid/);
      }
    }
  });

  it('rejects a row whose path differs from its catalog key even though CatalogRowSchema accepts it', () => {
    const row = rowOf('a.list', 'query');
    expect(CatalogRowSchema.safeParse(row).success).toBe(true);
    expect(() => parseCatalog({ 'b.list': row })).toThrow(/not a valid/);
  });
});

describe('embed-catalog bare-checkout runtime', () => {
  it('loads under bare Node with no installed node_modules', () => {
    const root = mkdtempSync(join(tmpdir(), 'kilo-mcp-embed-bare-'));
    try {
      const pkgRoot = join(root, 'nested', 'pkg');
      const scriptsDir = join(pkgRoot, 'scripts');
      const srcDir = join(pkgRoot, 'src');
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(srcDir, { recursive: true });
      const scriptPath = join(scriptsDir, 'embed-catalog.ts');
      const here = dirname(fileURLToPath(import.meta.url));
      cpSync(join(here, '../scripts/embed-catalog.ts'), scriptPath);
      cpSync(join(here, '../src/embedding.ts'), join(srcDir, 'embedding.ts'));
      const contractsDir = join(root, 'packages', 'uts-contracts', 'src');
      mkdirSync(contractsDir, { recursive: true });
      cpSync(
        join(here, '../../../packages/uts-contracts/src/mcp-catalog-row.ts'),
        join(contractsDir, 'mcp-catalog-row.ts')
      );

      const output = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          'import { pathToFileURL } from "node:url"; const m = await import(pathToFileURL(process.argv[2]).href); if (typeof m.parseCatalog !== "function" || typeof m.embedAndUpsert !== "function") process.exit(2); console.log("loaded");',
          'not-the-script',
          scriptPath,
        ],
        {
          cwd: root,
          encoding: 'utf8',
        }
      );

      expect(output).toContain('loaded');
      expect(existsSync(join(root, 'node_modules'))).toBe(false);
      expect(existsSync(join(root, 'nested', 'node_modules'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('auth retry (401 code 10000)', () => {
  const retryOf = (clock: FakeClock, timeoutMs = 30_000) => ({
    timeoutMs,
    delayMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
  });

  it('retries a propagating 401 on the embed endpoint, then upserts', async () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.5);
    const clock = fakeClock();
    const log = vi.fn();
    let attempts = 0;
    const { fetchImpl, calls } = httpFake(call => {
      if (!call.url.includes('/ai/run/')) {
        return { status: 200, body: { success: true, result: { count: 1 } } };
      }
      attempts += 1;
      return attempts === 1
        ? AUTH_PROPAGATION_ERROR
        : { status: 200, body: { success: true, result: { data: [vector] } } };
    });
    const outcome = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      log,
      // Only the clock and sleep are injected: the production timeout and
      // delay defaults must drive this retry.
      authRetry: { now: clock.now, sleep: clock.sleep },
    });
    expect(outcome).toEqual({ vectors: 1 });
    expect(calls.filter(call => call.url.includes('/ai/run/'))).toHaveLength(2);
    expect(AUTH_RETRY_TIMEOUT_MS).toBeGreaterThan(AUTH_RETRY_DELAY_MS);
    expect(clock.sleeps).toEqual([AUTH_RETRY_DELAY_MS]);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`retrying in ${AUTH_RETRY_DELAY_MS}ms`)
    );
  });

  it('retries a propagating 401 on the upsert endpoint', async () => {
    const vector = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.5);
    const clock = fakeClock();
    let attempts = 0;
    const { fetchImpl, calls } = httpFake(call => {
      if (call.url.includes('/ai/run/')) {
        return { status: 200, body: { success: true, result: { data: [vector] } } };
      }
      attempts += 1;
      return attempts === 1
        ? AUTH_PROPAGATION_ERROR
        : { status: 200, body: { success: true, result: { count: 1 } } };
    });
    const outcome = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: retryOf(clock),
    });
    expect(outcome).toEqual({ vectors: 1 });
    expect(calls.filter(call => call.url.includes('/upsert'))).toHaveLength(2);
    expect(clock.sleeps).toEqual([1_000]);
  });

  it('retries a propagating 401 on delete_by_ids', async () => {
    const clock = fakeClock();
    let attempts = 0;
    const { fetchImpl, calls } = httpFake(() => {
      attempts += 1;
      return attempts === 1
        ? AUTH_PROPAGATION_ERROR
        : { status: 200, body: { success: true, result: { mutationId: 'm1' } } };
    });
    const outcome = await pruneRemovedPaths(
      { ...ENV, catalog: catalogOf(1), fetchImpl, authRetry: retryOf(clock) },
      ['gone.lastRelease']
    );
    expect(outcome).toEqual({ deleted: ['gone.lastRelease'] });
    expect(calls).toHaveLength(2);
    expect(clock.sleeps).toEqual([1_000]);
  });

  it('retries a propagating 401 on the index lookup, then creates the missing index', async () => {
    const clock = fakeClock();
    let lookups = 0;
    const { fetchImpl } = httpFake(call => {
      if (call.method === 'POST') {
        return { status: 200, body: { success: true, result: {} } };
      }
      lookups += 1;
      if (lookups === 1) return AUTH_PROPAGATION_ERROR;
      return {
        status: 404,
        body: { success: false, errors: [{ code: 7000, message: 'index not found' }] },
      };
    });
    const outcome = await ensureIndex({
      ...ENV,
      catalog: {},
      fetchImpl,
      authRetry: retryOf(clock),
    });
    expect(outcome).toEqual({ created: true, indexName: ENV.VECTORIZE_INDEX_NAME });
    expect(lookups).toBe(2);
    expect(clock.sleeps).toEqual([1_000]);
  });

  it('stops retrying once the timeout budget is spent and reports the 401', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = httpFake(() => AUTH_PROPAGATION_ERROR);
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: retryOf(clock, 3_000),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(401);
    expect(error.message).toContain('code 10000');
    // Attempts at 0ms, 1000ms, 2000ms and 3000ms: the last one has no budget left.
    expect(calls).toHaveLength(4);
    expect(clock.sleeps).toEqual([1_000, 1_000, 1_000]);
  });

  it('fails a 401 with another error code on the first attempt', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = httpFake(() => ({
      status: 401,
      body: { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] },
    }));
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: retryOf(clock),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(401);
    expect(error.message).toContain('code 9109');
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('fails a 401 with no error detail on the first attempt', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = httpFake(() => ({
      status: 401,
      body: { success: false, errors: [] },
    }));
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: retryOf(clock),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(401);
    expect(error.message).toContain('no error detail');
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('never retries a 403 even when it carries code 10000', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = httpFake(() => ({
      status: 403,
      body: { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
    }));
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: retryOf(clock),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(403);
    expect(error.message).toContain('code 10000');
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });

  it('sends no second request when the sleep wakes past the deadline', async () => {
    let time = 0;
    let first = true;
    const sleeps: number[] = [];
    const { fetchImpl, calls } = httpFake(() => {
      if (first) {
        first = false;
        // The 401 arrives 29.9 s into the 30 s budget.
        time = 29_900;
      }
      return AUTH_PROPAGATION_ERROR;
    });
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: {
        timeoutMs: 30_000,
        delayMs: 1_000,
        now: () => time,
        sleep: async ms => {
          sleeps.push(ms);
          // The wake overshoots the deadline by 50 ms.
          time = 30_050;
        },
      },
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(401);
    expect(error.message).toContain('code 10000');
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([100]);
  });

  it.each([
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-1', -1],
    ['NaN', Number.NaN],
  ])('rejects timeoutMs %s before sending a request', async (_label, timeoutMs) => {
    const { fetchImpl, calls } = httpFake(() => AUTH_PROPAGATION_ERROR);
    await expect(
      embedAndUpsert({ ...ENV, catalog: catalogOf(1), fetchImpl, authRetry: { timeoutMs } })
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['0', 0],
    ['-1', -1],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['NaN', Number.NaN],
  ])('rejects delayMs %s before sending a request', async (_label, delayMs) => {
    const { fetchImpl, calls } = httpFake(() => AUTH_PROPAGATION_ERROR);
    await expect(
      embedAndUpsert({ ...ENV, catalog: catalogOf(1), fetchImpl, authRetry: { delayMs } })
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it('disables retries with an explicit timeoutMs of 0', async () => {
    const clock = fakeClock();
    const { fetchImpl, calls } = httpFake(() => AUTH_PROPAGATION_ERROR);
    const error = await embedAndUpsert({
      ...ENV,
      catalog: catalogOf(1),
      fetchImpl,
      authRetry: { timeoutMs: 0, now: clock.now, sleep: clock.sleep },
    }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(401);
    expect(calls).toHaveLength(1);
    expect(clock.sleeps).toEqual([]);
  });
});

describe('malformed Cloudflare responses', () => {
  const indexPath = `/accounts/${ENV.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${ENV.VECTORIZE_INDEX_NAME}`;

  it('rejects a successful response whose body is not valid JSON', async () => {
    const fetchImpl: FakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token');
      },
    });
    const error = await ensureIndex({ ...ENV, catalog: {}, fetchImpl }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(200);
    expect(error.message).toContain(`GET ${indexPath}`);
    expect(error.message).toContain('HTTP 200');
  });

  it('rejects a successful response whose body is JSON null', async () => {
    const { fetchImpl } = httpFake(() => ({ status: 200, body: null }));
    const error = await ensureIndex({ ...ENV, catalog: {}, fetchImpl }).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    if (!(error instanceof CfApiError)) throw new Error('expected a CfApiError');
    expect(error.status).toBe(200);
    expect(error.message).toContain(`GET ${indexPath}`);
    expect(error.message).toContain('HTTP 200');
  });
});
