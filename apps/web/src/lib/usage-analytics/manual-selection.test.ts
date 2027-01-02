import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import {
  ai_gateway_config,
  ai_gateway_metadata_cache as cache,
  api_kind,
  auto_routing_usage_hourly_hours,
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
} from '@kilocode/db/schema';
import { openRouterEmbeddingModelsMetadataSource as embeddings } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  openRouterGatewayModelsSource as openRouter,
  vercelGatewayModelsSource as vercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { openRouterTranscriptionModelsMetadataSource as transcription } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { FAILURE_BACKOFF_MS } from '@kilocode/web-shared/lib/cached-fetch';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { mockOpenRouterModels } from '@kilocode/web-shared/tests/helpers/openrouter-models.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { rebuildAutoRoutingUsageHour } from '@/lib/auto-routing-usage-hourly-rollup';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { rebuildUsageDailyDay } from '@/lib/usage-daily-rollup';
import { rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { lookupId, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';
import { usageSourceSql, type UsageRows } from './query';
import { estimatedManualUsageSql } from './manual-selection';
import {
  createManualNonChatModelIdsLoader,
  remainingCatalogStatementMs,
} from './manual-selection-catalog';

const start = '2026-12-05T08:00:00.000Z';
const end = '2026-12-05T09:00:00.000Z';
const chat = 'openai/gpt-5';
const vercelChat = 'fixture/language';
const evaluation = 'fixture/evaluation';
const embedding = 'text-embedding-3-small';
const audio = 'fixture/transcribe';
const decision = 'typesafe/jev-1.13';
const hourly: UsageRows = { rollup: [{ table: 'usage_hourly', start, end }], live: null };
let userId: string;
let now: number;
let loadIds: ReturnType<typeof createManualNonChatModelIdsLoader>;

beforeEach(async () => {
  now = 0;
  loadIds = createManualNonChatModelIdsLoader(() => now);
  await cleanupDbForTest();
  userId = (await insertTestUser()).id;
});

async function storeCatalog() {
  const filler = Array.from({ length: 100 }, (_, i) => ({ id: 'fixture/' + i, name: 'Fixture' }));
  await db.insert(cache).values(
    [
      { url: embeddings.url, data: { data: [{ id: 'openai/' + embedding, name: 'Embed' }] } },
      { url: transcription.url, data: { data: [{ ...mockOpenRouterModels.data[0], id: audio }] } },
      {
        url: openRouter.url,
        data: {
          data: [
            ...filler,
            { id: chat, name: 'Chat', architecture: { output_modalities: ['text'] } },
            {
              id: decision,
              name: 'System One',
              architecture: { output_modalities: ['decisions'] },
            },
          ],
        },
      },
      {
        url: vercel.url,
        data: {
          data: [
            ...filler,
            { id: vercelChat, name: 'Chat', type: 'language' },
            { id: evaluation, name: 'Evaluation', type: 'evaluation' },
            { id: 'cohere/embed-v4.0', name: 'Embed', type: 'embedding' },
          ],
        },
      },
    ].map(row => ({ ...row, updated_at: '2026-11-25T00:00:00Z' }))
  );
}

type Fixture = {
  model?: string;
  alias?: number | null;
  project?: string;
  at?: string;
  metadataAt?: string | null;
  org?: string;
  cost?: number;
  market?: number;
  error?: boolean;
  kind?: typeof api_kind.$inferInsert.api_kind;
};

async function add(requested: string | null, f: Fixture = {}) {
  const id = randomUUID();
  const at = f.at ?? start;
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: userId,
    organization_id: f.org,
    created_at: at,
    requested_model: requested,
    model: f.model ?? requested ?? chat,
    project_id: f.project,
    input_tokens: 10,
    output_tokens: 2,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    cost: f.cost ?? 100,
    has_error: f.error ?? false,
  });
  const [kind] = f.kind
    ? await db
        .insert(api_kind)
        .values({ api_kind: f.kind })
        .onConflictDoUpdate({ target: api_kind.api_kind, set: { api_kind: f.kind } })
        .returning()
    : [];
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: f.metadataAt === undefined ? at : f.metadataAt,
    market_cost: f.market ?? 120,
    auto_model_id: f.alias,
    api_kind_id: kind?.api_kind_id,
    task_type: 2,
    subtask_type: 4,
  });
}

function live(window = { start, end }): UsageRows {
  return {
    rollup: [],
    live: { kind: 'unbuilt', window, scope: { organizationIds: null, userId } },
  };
}

async function measure(rows: UsageRows, nonChatModelIds: readonly string[] | null = [audio]) {
  const source = usageSourceSql(rows, () => []);
  const estimate = estimatedManualUsageSql({
    nonChatModelIds,
    isSalesDemo: rows.live?.kind === 'sales-demo',
  });
  const result = await db.execute(sql`
    SELECT sum(request_count)::int AS requests, sum(error_count)::int AS errors,
      sum(cost_microdollars)::int AS billed, sum(market_cost_microdollars)::int AS market,
      coalesce(sum(request_count) FILTER (WHERE manual),0)::int AS manual,
      sum(error_count) FILTER (WHERE manual)::int AS manual_errors,
      sum(cost_microdollars) FILTER (WHERE manual)::int AS manual_billed,
      sum(market_cost_microdollars) FILTER (WHERE manual)::int AS manual_market,
      count(*) FILTER (WHERE manual IS NULL)::int AS undecided
    FROM (SELECT u.*, ${estimate} AS manual FROM ${source.from}) classified
  `);
  return result.rows[0];
}

test('counts two of five requests as estimated Manual', async () => {
  await storeCatalog();
  const ids = await loadIds();
  await add(chat);
  await add(chat, { cost: 50, market: 60, error: true });
  await add(embedding, { cost: 20, market: 25, model: chat });
  await add(audio, { cost: 30, market: 30 });
  await add(decision, { cost: 10, market: 10, error: true });
  const expected = {
    requests: 5,
    errors: 2,
    billed: 210,
    market: 245,
    manual: 2,
    manual_errors: 1,
    manual_billed: 150,
    manual_market: 180,
    undecided: 0,
  };
  expect(await measure(live(), ids)).toEqual(expected);
  await rebuildUsageHourlyHour(start, { db });
  expect(await measure(hourly, ids)).toEqual(expected);
  const window = { start: '2026-12-05T00:00:00Z', end: '2026-12-06T00:00:00Z' };
  await recordUsageHours(window.start, window.end);
  await rebuildUsageDailyDay('2026-12-05', { db });
  expect(await measure({ rollup: [{ table: 'usage_daily', ...window }], live: null }, ids)).toEqual(
    expected
  );
});

test('checks served identity alone and maps both gateway inventories', async () => {
  await storeCatalog();
  const ids = await loadIds();
  expect(ids).toEqual(
    expect.arrayContaining([
      embedding,
      'openai/' + embedding,
      audio,
      decision,
      evaluation,
      'jev-1.13',
      'cohere/embed-v4.0',
    ])
  );
  expect(ids).not.toContain(chat);
  expect(ids).not.toContain(vercelChat);
  await add(chat, { model: 'openai/' + embedding });
  expect(await measure(live(), ids)).toMatchObject({ manual: 0 });
  await rebuildUsageHourlyHour(start, { db });
  expect(await measure(hourly, ids)).toMatchObject({ manual: 0 });
});

test('bounds a stalled catalog refresh and recovers when it finishes', async () => {
  await add('fixture/unlisted');
  let finish: (ids: readonly string[]) => void = () => {};
  const refresh = jest.fn(
    () =>
      new Promise<readonly string[]>(resolve => {
        finish = resolve;
      })
  );
  const load = createManualNonChatModelIdsLoader(() => now, refresh, 20);
  const [first, concurrent] = await Promise.all([load(), load()]);
  expect(first).toBeNull();
  expect(concurrent).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(await measure(live(), first)).toMatchObject({ requests: 1, manual: 0, billed: 100 });
  now += FAILURE_BACKOFF_MS;
  expect(await load()).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  finish(['fixture/stale']);
  await new Promise(resolve => setImmediate(resolve));
  now += FAILURE_BACKOFF_MS;
  refresh.mockImplementationOnce(async () => ['fixture/recovered']);
  expect(await load()).toEqual(['fixture/recovered']);
  expect(refresh).toHaveBeenCalledTimes(2);
});

test('ignores a locked override config while reading inventory', async () => {
  await storeCatalog();
  let unlock = () => {};
  let locked = () => {};
  const ready = new Promise<void>(resolve => {
    locked = resolve;
  });
  const release = new Promise<void>(resolve => {
    unlock = resolve;
  });
  const blocker = db.transaction(async tx => {
    await tx.execute(sql`LOCK TABLE ai_gateway_config IN ACCESS EXCLUSIVE MODE`);
    locked();
    await release;
  });
  await ready;
  try {
    expect(await loadIds()).toContain(embedding);
  } finally {
    unlock();
    await blocker;
  }
  now += FAILURE_BACKOFF_MS;
  expect(await loadIds()).toContain(embedding);
});

test('shares one deadline across sequential catalog statements', () => {
  const deadline = 1_000;
  expect(remainingCatalogStatementMs(deadline, 0)).toBe(750);
  expect(remainingCatalogStatementMs(deadline, 720)).toBe(280);
  expect(() => remainingCatalogStatementMs(deadline, 1_000)).toThrow('timed out');
});

test('shares one refresh and expires the derived list after 60 seconds', async () => {
  await storeCatalog();
  const [ids, concurrent] = await Promise.all([loadIds(), loadIds()]);
  expect(ids).toContain(embedding);
  expect(concurrent).toBe(ids);
  await db
    .update(cache)
    .set({ data: { data: [{ id: 'fixture/new', name: 'New' }] } })
    .where(eq(cache.url, embeddings.url));
  now = 59_000;
  expect(await loadIds()).toBe(ids);
  now = 59_999;
  expect(await loadIds()).toBe(ids);
  now = 60_000;
  const [fresh, shared] = await Promise.all([loadIds(), loadIds()]);
  expect(fresh).toContain('fixture/new');
  expect(fresh).not.toContain(embedding);
  expect(shared).toBe(fresh);
});

test('refreshes once at the TTL even if the clock ticks during the first fill', async () => {
  await storeCatalog();
  // The first lookup and success see zero. A second deadline would see a different tick.
  const initial = [0, 0];
  now = 1;
  const load = createManualNonChatModelIdsLoader(() => initial.shift() ?? now);
  const ids = await load();
  expect(ids).toContain(embedding);
  now = 60_000;
  const [fresh, shared] = await Promise.all([load(), load()]);
  expect(fresh).toContain(embedding);
  expect(fresh).not.toBe(ids);
  expect(shared).toBe(fresh);
});

test('keeps Manual unknown through failure backoff and recovers at the next refresh', async () => {
  await add('fixture/unlisted');
  await storeCatalog();
  const ids = await loadIds();
  expect(await measure(live(), ids)).toMatchObject({ requests: 1, manual: 1 });
  await db
    .update(cache)
    .set({ data: { data: [] } })
    .where(eq(cache.url, embeddings.url));
  now = 60_000;
  const [unavailable, concurrent] = await Promise.all([loadIds(), loadIds()]);
  expect(unavailable).toBeNull();
  expect(concurrent).toBeNull();
  expect(await measure(live(), unavailable)).toMatchObject({ requests: 1, manual: 0, billed: 100 });
  await db
    .update(cache)
    .set({ data: { data: [{ id: 'fixture/recovered', name: 'Recovered' }] } })
    .where(eq(cache.url, embeddings.url));
  expect(await loadIds()).toBeNull();
  now += FAILURE_BACKOFF_MS;
  const recovered = await loadIds();
  expect(recovered).toContain('fixture/recovered');
  expect(recovered).not.toContain(embedding);
  expect(await measure(live(), recovered)).toMatchObject({ manual: 1 });
});

test('rejects malformed transcription even with valid override config', async () => {
  await storeCatalog();
  await db.insert(ai_gateway_config).values({
    vercel_model_id_overrides: {
      overrides: [{ openrouter_model_id: 'vendor/override', vercel_model_id: 'cohere/embed-v4.0' }],
    },
  });
  const ids = await loadIds();
  expect(ids).toContain('cohere/embed-v4.0');
  expect(ids).not.toContain('vendor/override');
  expect(ids).not.toContain('cohere/embed-v4');
  await add('cohere/embed-v4', { model: 'cohere/embed-v4' });
  await add('cohere/embed-v4.0', { model: 'cohere/embed-v4.0' });
  expect(await measure(live(), ids)).toMatchObject({ requests: 2, manual: 1, billed: 200 });
  now += 60_000;
  await db
    .update(cache)
    .set({ data: { data: [{ ...mockOpenRouterModels.data[0], id: '  ' }] } })
    .where(eq(cache.url, transcription.url));
  expect(await loadIds()).toBeNull();
});

test.each([openRouter.url, vercel.url])(
  'rejects a list without usable kind evidence at %s',
  async url => {
    await storeCatalog();
    const data = Array.from({ length: 100 }, (_, i) => ({ id: 'fixture/' + i, name: 'Fixture' }));
    await db.update(cache).set({ data: { data } }).where(eq(cache.url, url));
    expect(await loadIds()).toBeNull();
  }
);

test('keeps Manual unknown when every OpenRouter output modality is empty', async () => {
  await storeCatalog();
  const data = Array.from({ length: 100 }, (_, i) => ({
    id: 'fixture/' + i,
    name: 'Fixture',
    architecture: { output_modalities: [''] },
  }));
  await db.update(cache).set({ data: { data } }).where(eq(cache.url, openRouter.url));
  expect(await loadIds()).toBeNull();
});

test('rejects overhead, routing, benchmark, missing requests and upstream rewrites', async () => {
  await add(chat, { model: 'auto-routing/classifier' });
  await add(chat, { project: 'Auto-routing benchmarks / run' });
  for (const name of ['kilo-auto/efficient', 'kilo-auto/frontier', 'custom', '\t'])
    await add(chat, { alias: await lookupId('autoModel', name) });
  await add(chat, { alias: -1 });
  for (const model of [
    null,
    '',
    'typesafe/jev-router',
    'nvidia/switchyard',
    'openrouter/auto',
    '~vendor/latest',
    'kilo-auto/pool',
  ])
    await add(model);
  expect(await measure(live())).toMatchObject({ requests: 14, manual: 0, undecided: 0 });
  await rebuildUsageHourlyHour(start, { db });
  expect(await measure(hourly)).toMatchObject({ requests: 14, manual: 0, undecided: 0 });
});

test('matches the benchmark prefix including its space on live and stored projects', async () => {
  await add(chat, { project: 'Auto-routing benchmarks / platform', cost: 20 });
  await add(chat, { project: 'Auto-routing benchmarks-extra' });
  const expected = { requests: 2, manual: 1, manual_billed: 100 };
  expect(await measure(live())).toMatchObject(expected);
  await rebuildUsageHourlyHour(start, { db });
  expect(await measure(hourly)).toMatchObject(expected);
});

test('counts absent, empty and space-only aliases from the first covered UTC day', async () => {
  const cutover = '2026-11-24T00:00:00Z';
  const before = '2026-11-23T23:00:00Z';
  const after = '2026-11-24T01:00:00Z';
  await add(chat, { at: '2026-11-23T23:59:00Z', cost: 20 });
  await add(chat, { at: cutover });
  for (const name of ['', '   '])
    await add(chat, { at: cutover, alias: await lookupId('autoModel', name) });
  const expected = { requests: 4, manual: 3, manual_billed: 300, billed: 320 };
  expect(await measure(live({ start: before, end: after }))).toMatchObject(expected);
  for (const hour of [before, cutover]) await rebuildUsageHourlyHour(hour, { db });
  expect(
    await measure({ rollup: [{ table: 'usage_hourly', start: before, end: after }], live: null })
  ).toMatchObject(expected);
});

test('keeps a synthetic demo request in scope but outside estimated Manual', async () => {
  const demo = await createOrganization('Demo');
  await db
    .update(organizations)
    .set({ settings: demoOrganizationSettings(new Date()) })
    .where(eq(organizations.id, demo.id));
  await add(chat, { org: demo.id, metadataAt: null });
  await add(chat, { cost: 999 });
  const rows: UsageRows = {
    live: { kind: 'sales-demo', window: { start, end }, organizationIds: [demo.id] },
    rollup: [],
  };
  expect(await measure(rows)).toMatchObject({ requests: 1, billed: 100, manual: 0 });
  expect(await measure(live())).toMatchObject({ requests: 1, billed: 999, manual: 1 });
});

test('cannot distinguish Edit from FIM at the same retained grain', async () => {
  await add('fixture/unlisted', { kind: 'chat_completions' });
  await add('fixture/shared', { kind: 'fim_completions' });
  await add('fixture/shared', { kind: 'edit_completions', cost: 100, market: 100 });
  expect(await measure(live())).toMatchObject({ requests: 3, manual: 3 });
  for (let i = 0; i < 2; i++)
    await add('fixture/shared', { kind: 'edit_completions', cost: 100, market: 100 });
  await rebuildUsageHourlyHour(start, { db });
  // Two reference Manual requests plus three synthetic Edits sharing the FIM model.
  expect(await measure(hourly)).toMatchObject({
    requests: 5,
    manual: 5,
    manual_errors: 0,
    manual_billed: 200 + 300,
    manual_market: 240 + 300,
  });
});

test.each([
  ['08:04:59', true, 0, 120],
  ['08:05:01', false, 1, 0],
] as const)(
  'preserves the existing general slice when alias metadata is at %s UTC',
  async (time, matches, manual, market) => {
    await add(chat, {
      at: '2026-12-05T08:04:59Z',
      metadataAt: '2026-12-05T' + time + 'Z',
      alias: await lookupId('autoModel', 'kilo-auto/efficient'),
    });
    expect(await measure(live())).toMatchObject({
      requests: 1,
      manual: 0,
      billed: 100,
      market: 120,
    });
    await rebuildUsageHourlyHour(start, { db });
    await rebuildAutoRoutingUsageHour(start, { db });
    const [marker] = await db.select().from(auto_routing_usage_hourly_hours);
    expect(marker.general_usage_matches).toBe(matches);
    // The live and routing joins span the hour. The general writer sees only the usage slice.
    expect(await measure(hourly)).toMatchObject({ requests: 1, manual, billed: 100, market });
  }
);
