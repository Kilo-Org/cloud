import { randomUUID } from 'node:crypto';
import { ROUTING_OUTCOME_CODES } from '@kilocode/usage-contracts';
import { eq, sql, type SQL } from 'drizzle-orm';
import {
  auto_model,
  auto_routing_usage_hourly,
  auto_routing_usage_hourly_hours,
  microdollar_usage,
  microdollar_usage_metadata,
  organizations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION,
  AUTO_ROUTING_USAGE_CAPTURE_START,
  MAX_BACKFILL_DAYS,
  rebuildAutoRoutingUsageHour,
} from '@/lib/auto-routing-usage-hourly-rollup';
import { demoOrganizationSettings } from '@/lib/organizations/sales-demo-settings';
import { verifyAutoRoutingUsageHours } from '@/lib/usage-analytics/auto-routing-usage-verification';
import { MIN_HOUR_START_BUDGET_MS, rebuildUsageHourlyHour } from '@/lib/usage-hourly-rollup';
import { INCOMPLETE_EXIT_CODE, run } from '@/scripts/usage/verify-auto-routing-usage-hours';

const HOUR = '2026-12-05T08:00:00.000Z';
const NEXT = '2026-12-05T09:00:00.000Z';
const END = '2026-12-05T10:00:00.000Z';
const NOW = new Date('2026-12-10T00:00:00.000Z');

let userId: string;
let autoModelId: number;

async function insertUsage(input: {
  created_at: string;
  metadataCreatedAt?: string;
  kilo_user_id?: string;
  organization_id?: string;
  model?: string;
  cost?: number | SQL;
  has_error?: boolean;
  output_tokens?: number;
  confirmedAuto?: boolean;
  auto?: boolean;
  is_free?: boolean;
  is_user_byok?: boolean;
}) {
  const id = randomUUID();
  await db.insert(microdollar_usage).values({
    id,
    kilo_user_id: input.kilo_user_id ?? userId,
    organization_id: input.organization_id ?? null,
    cost: input.cost ?? 100,
    input_tokens: 10,
    output_tokens: input.output_tokens ?? 5,
    cache_write_tokens: 0,
    cache_hit_tokens: 0,
    created_at: input.created_at,
    model: input.model ?? 'acme/model',
    has_error: input.has_error ?? false,
  });
  await db.insert(microdollar_usage_metadata).values({
    id,
    created_at: input.metadataCreatedAt ?? input.created_at,
    is_free: input.is_free ?? false,
    is_user_byok: input.is_user_byok ?? false,
    routing_outcome: input.confirmedAuto ? ROUTING_OUTCOME_CODES.auto : null,
    auto_model_id: input.auto === false ? null : autoModelId,
  });
}

function verify(start = HOUR, end = NEXT, deadline = Date.now() + 60_000, database = db) {
  return verifyAutoRoutingUsageHours({ db: database, now: NOW, deadline, start, end });
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Calls `beforeStatement` before each statement of the `which`-th transaction. */
function hookTransaction(
  which: number,
  beforeStatement: (tx: Transaction, statement: number) => Promise<void> | void
): typeof db {
  let transactions = 0;
  return new Proxy(db, {
    get(target, property) {
      if (property !== 'transaction') return Reflect.get(target, property);
      return (run: (tx: Transaction) => Promise<unknown>) => {
        if (++transactions !== which) return target.transaction(run);
        return target.transaction(tx => {
          let statements = 0;
          const hooked = new Proxy(tx, {
            get(inner, key) {
              if (key !== 'execute') return Reflect.get(inner, key);
              return async (query: SQL) => {
                await beforeStatement(inner, ++statements);
                return inner.execute(query);
              };
            },
          });
          return run(hooked);
        });
      };
    },
  });
}

function measures(requests: string, cost: string, rows: string) {
  return [
    { measure: 'request_count', expected: requests, actual: requests, difference: '0' },
    { measure: 'cost_microdollars', expected: cost, actual: cost, difference: '0' },
    { measure: 'auto_answer_count', expected: '0', actual: '0', difference: '0' },
    { measure: 'auto_answer_cost_microdollars', expected: '0', actual: '0', difference: '0' },
    { measure: 'rows', expected: rows, actual: rows, difference: '0' },
  ];
}

beforeEach(async () => {
  await cleanupDbForTest();
  userId = (await insertTestUser()).id;
  [{ autoModelId }] = await db
    .insert(auto_model)
    .values({ auto_model: 'kilo-auto/efficient' })
    .returning({ autoModelId: auto_model.auto_model_id });
});

test('a mixed hour matches the writer population', async () => {
  const org = await createOrganization('Routing org');
  const demo = await createOrganization('Demo org');
  await db
    .update(organizations)
    .set({ settings: demoOrganizationSettings(new Date()) })
    .where(eq(organizations.id, demo.id));
  await insertUsage({ created_at: HOUR, cost: 11, organization_id: org.id });
  await insertUsage({ created_at: HOUR, cost: 13, is_free: true });
  await insertUsage({ created_at: HOUR, cost: 17, is_user_byok: true });
  await insertUsage({ created_at: HOUR, cost: 19, kilo_user_id: `deleted-${randomUUID()}` });
  await insertUsage({
    created_at: HOUR,
    cost: 23,
    auto: false,
    model: 'auto-routing/classifier',
  });
  await insertUsage({
    created_at: '2026-12-05T08:04:59.000Z',
    metadataCreatedAt: '2026-12-05T08:05:01.000Z',
    cost: 29,
  });
  await insertUsage({ created_at: '2026-12-05T08:59:59.999Z', cost: 31 });
  await insertUsage({ created_at: HOUR, cost: 1_000, auto: false });
  await insertUsage({ created_at: HOUR, cost: 1_000, organization_id: demo.id });
  await insertUsage({ created_at: HOUR, cost: 1_000, organization_id: randomUUID() });
  await rebuildUsageHourlyHour(HOUR, { db });
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  const rows = (await db.select().from(auto_routing_usage_hourly)).length;

  // The general rollup joins metadata per slice, so the straddling row leaves task labels uncovered.
  expect(await verify()).toEqual({
    hours: [
      {
        hour: HOUR,
        status: 'match',
        taskCoverage: false,
        measures: measures('7', '143', `${rows}`),
      },
    ],
    remaining: [],
    resumeEnd: null,
    stopReason: null,
  });
});

test('a summary that is too high is a mismatch with a positive difference', async () => {
  await insertUsage({ created_at: HOUR, cost: 40 });
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  await db
    .update(auto_routing_usage_hourly)
    .set({ cost_microdollars: 47 })
    .where(eq(auto_routing_usage_hourly.hour, HOUR));

  const [hour] = (await verify()).hours;
  expect(hour.status).toBe('mismatch');
  expect(hour.measures[1]).toEqual({
    measure: 'cost_microdollars',
    expected: '40',
    actual: '47',
    difference: '7',
  });
});

test('compares billed Auto answers and detects drift in each savings measure', async () => {
  const org = await createOrganization('Savings org');
  const base = { created_at: END, organization_id: org.id, confirmedAuto: true };
  const end = '2026-12-05T11:00:00.000Z';
  await insertUsage({ ...base, cost: 100 });
  await insertUsage({ ...base, cost: 0 });
  await insertUsage({ ...base, cost: 40, has_error: true });
  await insertUsage({ ...base, cost: 30, has_error: true, output_tokens: 0 });
  await insertUsage({ ...base, cost: 20, is_free: true });
  await insertUsage({ ...base, cost: 10, is_user_byok: true });
  await insertUsage({ ...base, cost: 5, model: 'auto-routing/classifier' });
  await rebuildAutoRoutingUsageHour(END, { db });

  const savings = async () => {
    const [hour] = (await verify(END, end)).hours;
    return {
      status: hour.status,
      measures: hour.measures.filter(m => m.measure.startsWith('auto_answer')),
    };
  };
  const count = { measure: 'auto_answer_count', expected: '2', actual: '2', difference: '0' };
  const cost = {
    measure: 'auto_answer_cost_microdollars',
    expected: '140',
    actual: '140',
    difference: '0',
  };
  expect(await savings()).toEqual({ status: 'match', measures: [count, cost] });

  const billedAnswer = sql`${auto_routing_usage_hourly.hour} = ${END} AND ${auto_routing_usage_hourly.auto_answer_count} > 0`;
  await db
    .update(auto_routing_usage_hourly)
    .set({ auto_answer_cost_microdollars: 150 })
    .where(billedAnswer);
  expect(await savings()).toEqual({
    status: 'mismatch',
    measures: [count, { ...cost, actual: '150', difference: '10' }],
  });

  await db
    .update(auto_routing_usage_hourly)
    .set({ auto_answer_count: 3, auto_answer_cost_microdollars: 140 })
    .where(billedAnswer);
  expect(await savings()).toEqual({
    status: 'mismatch',
    measures: [{ ...count, actual: '3', difference: '1' }, cost],
  });
});

test('savings before the cutoff are not applicable while base measures still compare', async () => {
  const hour = '2026-12-03T10:00:00.000Z';
  await insertUsage({ created_at: hour, cost: 100, confirmedAuto: true });
  await rebuildAutoRoutingUsageHour(hour, { db });
  await db
    .update(auto_routing_usage_hourly)
    .set({ auto_answer_count: 0, auto_answer_cost_microdollars: 0 })
    .where(eq(auto_routing_usage_hourly.hour, hour));

  expect((await verify(hour, '2026-12-03T11:00:00.000Z')).hours[0]).toMatchObject({
    status: 'match',
    measures: [
      { measure: 'request_count', expected: '1', actual: '1', difference: '0' },
      { measure: 'cost_microdollars', expected: '100', actual: '100', difference: '0' },
      { measure: 'auto_answer_count', status: 'not_applicable' },
      { measure: 'auto_answer_cost_microdollars', status: 'not_applicable' },
      { measure: 'rows', difference: '0' },
    ],
  });
});

test('savings comparisons start at the cutoff hour', async () => {
  const before = '2026-12-03T23:00:00.000Z';
  const cutoff = '2026-12-04T00:00:00.000Z';
  for (const hour of [before, cutoff]) {
    await insertUsage({ created_at: hour, cost: 100, confirmedAuto: true });
    await rebuildAutoRoutingUsageHour(hour, { db });
  }

  const [atCutoff, beforeCutoff] = (await verify(before, '2026-12-04T01:00:00.000Z')).hours;
  expect(atCutoff).toMatchObject({ hour: cutoff, status: 'match' });
  expect(atCutoff.measures).toEqual(
    expect.arrayContaining([
      { measure: 'auto_answer_count', expected: '1', actual: '1', difference: '0' },
      { measure: 'auto_answer_cost_microdollars', expected: '100', actual: '100', difference: '0' },
    ])
  );
  expect(beforeCutoff).toMatchObject({ hour: before, status: 'match' });
  expect(beforeCutoff.measures).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ measure: 'auto_answer_count', status: 'not_applicable' }),
      expect.objectContaining({
        measure: 'auto_answer_cost_microdollars',
        status: 'not_applicable',
      }),
    ])
  );
});

test('savings cost differences stay exact above the safe integer range', async () => {
  await insertUsage({ created_at: HOUR, cost: 100, confirmedAuto: true });
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  await db
    .update(microdollar_usage)
    .set({ cost: sql`9007199254740993` })
    .where(eq(microdollar_usage.created_at, HOUR));
  await db
    .update(auto_routing_usage_hourly)
    .set({
      cost_microdollars: sql`9007199254740993`,
      auto_answer_cost_microdollars: sql`9007199254740992`,
    })
    .where(eq(auto_routing_usage_hourly.hour, HOUR));

  const [hour] = (await verify()).hours;
  expect(hour.status).toBe('mismatch');
  expect(hour.measures).toContainEqual({
    measure: 'auto_answer_cost_microdollars',
    expected: '9007199254740993',
    actual: '9007199254740992',
    difference: '-1',
  });
});

test('hours without a marker are missing, with or without source rows', async () => {
  await insertUsage({ created_at: NEXT, cost: 40 });

  expect((await verify(HOUR, END)).hours).toEqual([
    {
      hour: NEXT,
      status: 'missing',
      taskCoverage: null,
      measures: [
        { measure: 'request_count', expected: '1', actual: null, difference: null },
        { measure: 'cost_microdollars', expected: '40', actual: null, difference: null },
        { measure: 'auto_answer_count', expected: '0', actual: null, difference: null },
        { measure: 'auto_answer_cost_microdollars', expected: '0', actual: null, difference: null },
      ],
    },
    expect.objectContaining({ hour: HOUR, status: 'missing', taskCoverage: null }),
  ]);
});

test('an empty built hour is verified until source rows appear', async () => {
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  expect((await verify()).hours).toEqual([
    {
      hour: HOUR,
      status: 'empty_verified',
      taskCoverage: false,
      measures: measures('0', '0', '0'),
    },
  ]);

  await insertUsage({ created_at: HOUR, cost: 40 });
  const [hour] = (await verify()).hours;
  expect(hour.status).toBe('mismatch');
  expect(hour.measures[0]).toMatchObject({ expected: '1', actual: '0', difference: '-1' });
});

test('a marker whose row count differs from the summary rows is a mismatch', async () => {
  await insertUsage({ created_at: HOUR });
  await rebuildUsageHourlyHour(HOUR, { db });
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  await db
    .update(auto_routing_usage_hourly_hours)
    .set({ rows: sql`${auto_routing_usage_hourly_hours.rows} + 1` })
    .where(eq(auto_routing_usage_hourly_hours.hour, HOUR));

  const [hour] = (await verify()).hours;
  expect(hour).toMatchObject({ status: 'mismatch', taskCoverage: true });
  expect(hour.measures.find(m => m.measure === 'rows')).toEqual({
    measure: 'rows',
    expected: '2',
    actual: '1',
    difference: '-1',
  });
});

test('rejects unsettled, early, reversed and over-long ranges', async () => {
  const error = /at most 30 days of settled UTC hours/;
  await expect(verify('2026-12-09T20:00:00Z', '2026-12-09T22:00:00Z')).rejects.toThrow(error);
  await expect(verify('2026-12-02T23:00:00Z', '2026-12-03T01:00:00Z')).rejects.toThrow(error);
  await expect(verify(NEXT, HOUR)).rejects.toThrow(error);
  await expect(
    verifyAutoRoutingUsageHours({
      db,
      now: new Date('2027-01-10T00:00:00Z'),
      deadline: Date.now() + 60_000,
      start: '2026-12-03T00:00:00Z',
      end: '2027-01-02T01:00:00Z',
    })
  ).rejects.toThrow(error);
  await expect(verify('2026-12-05T08:30:00Z', END)).rejects.toThrow(/explicit, valid UTC hour/);
  const midHour = (start: string, end: string) =>
    verifyAutoRoutingUsageHours({
      db,
      now: new Date('2026-12-10T00:30:00Z'),
      deadline: Date.now() + 60_000,
      start,
      end,
    });
  await expect(midHour('2026-12-09T21:00:00Z', '2026-12-09T22:00:00Z')).rejects.toThrow(error);
  expect((await midHour('2026-12-09T20:00:00Z', '2026-12-09T21:00:00Z')).hours).toHaveLength(1);
  expect((await verify('2026-12-03T00:00:00Z', '2026-12-03T01:00:00Z')).hours).toHaveLength(1);
  expect((await verify('2026-12-09T19:00:00Z', '2026-12-09T21:00:00Z')).hours).toHaveLength(2);
});

test('hours not started within the run budget return a resume point', async () => {
  expect(await verify(HOUR, END, Date.now() + MIN_HOUR_START_BUDGET_MS - 1_000)).toEqual({
    hours: [],
    remaining: [NEXT, HOUR],
    resumeEnd: END,
    stopReason: 'run_budget',
  });
});

test('each hour reads in one read-only repeatable read transaction', async () => {
  let settings: unknown;
  const hooked = hookTransaction(1, async (tx, statement) => {
    if (statement !== 2) return;
    ({
      rows: [settings],
    } = await tx.execute(sql`
      SELECT current_setting('transaction_read_only') AS read_only,
        current_setting('transaction_isolation') AS isolation
    `));
  });
  expect((await verify(HOUR, NEXT, Date.now() + 60_000, hooked)).hours).toHaveLength(1);
  expect(settings).toEqual({ read_only: 'on', isolation: 'repeatable read' });
});

test('verification leaves routing rows and build markers unchanged', async () => {
  await insertUsage({ created_at: HOUR, confirmedAuto: true });
  await rebuildAutoRoutingUsageHour(HOUR, { db });
  const snapshot = () =>
    Promise.all([
      db.select().from(auto_routing_usage_hourly).where(eq(auto_routing_usage_hourly.hour, HOUR)),
      db
        .select()
        .from(auto_routing_usage_hourly_hours)
        .where(eq(auto_routing_usage_hourly_hours.hour, HOUR)),
    ]);
  const before = await snapshot();

  expect((await verify()).hours[0].status).toBe('match');
  expect(await snapshot()).toEqual(before);
});

test('the database rejects writes inside the verifier transaction', async () => {
  const hooked = hookTransaction(1, async (tx, statement) => {
    if (statement !== 2) return;
    await tx.execute(sql`UPDATE ${auto_routing_usage_hourly_hours} SET rows = 0 WHERE false`);
  });
  await expect(verify(HOUR, NEXT, Date.now() + 60_000, hooked)).rejects.toMatchObject({
    cause: { code: '25006' },
  });
});

test('an hour that hits the statement timeout stops the run with a resume point at it', async () => {
  await rebuildAutoRoutingUsageHour(NEXT, { db });
  const hooked = hookTransaction(2, async (tx, statement) => {
    if (statement !== 10) return;
    await tx.execute(sql`SELECT set_config('statement_timeout', '1', true)`);
    await tx.execute(sql`SELECT pg_sleep(1)`);
  });
  expect(await verify(HOUR, END, Date.now() + 60_000, hooked)).toEqual({
    hours: [expect.objectContaining({ hour: NEXT, status: 'empty_verified' })],
    remaining: [HOUR],
    resumeEnd: NEXT,
    stopReason: 'hour_timeout',
  });
});

test('the run deadline caps the hour budget', async () => {
  let offset = 0;
  const now = Date.now.bind(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => now() + offset);
  const hooked = hookTransaction(1, (_tx, statement) => {
    if (statement === 5) offset = 50_000;
  });
  try {
    expect(await verify(HOUR, END, now() + 40_000, hooked)).toEqual({
      hours: [],
      remaining: [NEXT, HOUR],
      resumeEnd: END,
      stopReason: 'hour_timeout',
    });
  } finally {
    jest.restoreAllMocks();
  }
});

test('an error other than a timeout fails the run', async () => {
  const hooked = hookTransaction(1, async (tx, statement) => {
    if (statement === 5) await tx.execute(sql`SELECT 1 / 0`);
  });
  await expect(verify(HOUR, NEXT, Date.now() + 60_000, hooked)).rejects.toThrow();
});

describe('script', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'table').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  test('help states the range limit from the library constants', async () => {
    expect(await run('--help')).toBeUndefined();
    const help = String(log.mock.calls[0][0]).replace(/\s+/g, ' ');
    expect(help).toContain(
      `at most ${MAX_BACKFILL_DAYS} days from ${AUTO_ROUTING_USAGE_CAPTURE_START}, without writing.`
    );
  });

  test('prints JSON and succeeds when every hour passes', async () => {
    await rebuildAutoRoutingUsageHour(HOUR, { db });
    expect(await run(HOUR, NEXT, '--json')).toBeUndefined();
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      hours: [expect.objectContaining({ hour: HOUR, status: 'empty_verified' })],
      counts: { empty_verified: 1 },
      remaining: 0,
      resumeEnd: null,
    });
  });

  test('an old build before the cutoff passes when request and cost match', async () => {
    const hour = '2026-12-03T23:00:00.000Z';
    await insertUsage({ created_at: hour, cost: 100, confirmedAuto: true });
    await rebuildAutoRoutingUsageHour(hour, { db });
    await db
      .update(auto_routing_usage_hourly_hours)
      .set({ build_version: AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION - 1 })
      .where(eq(auto_routing_usage_hourly_hours.hour, hour));

    expect(await run(hour, '2026-12-04T00:00:00.000Z', '--json')).toBeUndefined();
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      counts: { match: 1 },
      hours: [
        {
          hour,
          status: 'match',
          measures: expect.arrayContaining([
            { measure: 'request_count', expected: '1', actual: '1', difference: '0' },
            { measure: 'cost_microdollars', expected: '100', actual: '100', difference: '0' },
            expect.objectContaining({ measure: 'auto_answer_count', status: 'not_applicable' }),
            expect.objectContaining({
              measure: 'auto_answer_cost_microdollars',
              status: 'not_applicable',
            }),
          ]),
        },
      ],
    });
  });

  test('a stale marker at the cutoff fails the run and still reports measure differences', async () => {
    const hour = '2026-12-04T00:00:00.000Z';
    await rebuildAutoRoutingUsageHour(hour, { db });
    await db
      .update(auto_routing_usage_hourly_hours)
      .set({ build_version: AUTO_ROUTING_SAVINGS_MIN_BUILD_VERSION - 1 })
      .where(eq(auto_routing_usage_hourly_hours.hour, hour));
    await insertUsage({ created_at: hour, confirmedAuto: true });

    await expect(run(hour, '2026-12-04T01:00:00.000Z', '--json')).rejects.toThrow(
      'failed for 1 hour(s)'
    );
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      counts: { stale: 1 },
      hours: [
        {
          status: 'stale',
          measures: expect.arrayContaining([
            { measure: 'auto_answer_count', expected: '1', actual: '0', difference: '-1' },
            {
              measure: 'auto_answer_cost_microdollars',
              expected: '100',
              actual: '0',
              difference: '-100',
            },
          ]),
        },
      ],
    });
  });

  test('an early stop prints the resume point and returns the incomplete exit code', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const now = Date.now.bind(Date);
    // The first call sets the run deadline; moving it back leaves no budget to start an hour.
    jest.spyOn(Date, 'now').mockImplementationOnce(() => now() - 200_000);
    expect(await run(HOUR, END, '--json')).toEqual({ exitCode: INCOMPLETE_EXIT_CODE });
    expect(INCOMPLETE_EXIT_CODE).toBe(3);
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      hours: [],
      counts: {},
      remaining: 2,
      resumeEnd: END,
    });
    expect(console.error).toHaveBeenCalledWith(
      'Stopped early because the run budget was spent before the next hour could start, with 2 hour(s) left.',
      `Rerun with the same start and end ${END}.`
    );
  });

  /** Makes the `which`-th transaction fail as a statement timeout. */
  function timeOutTransaction(which: number) {
    const transaction = db.transaction.bind(db);
    let transactions = 0;
    jest
      .spyOn(db, 'transaction')
      .mockImplementation(((run: Parameters<typeof db.transaction>[0]) =>
        ++transactions === which
          ? Promise.reject(Object.assign(new Error('statement timeout'), { code: '57014' }))
          : transaction(run)) as typeof db.transaction);
  }

  test('an hour timeout prints its stop reason and returns the incomplete exit code', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await rebuildAutoRoutingUsageHour(NEXT, { db });
    timeOutTransaction(2);
    expect(await run(HOUR, END, '--json')).toEqual({ exitCode: INCOMPLETE_EXIT_CODE });
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ remaining: 1, resumeEnd: NEXT });
    expect(console.error).toHaveBeenCalledWith(
      'Stopped early because an hour ran out of its time budget or hit the statement timeout, with 1 hour(s) left.',
      `Rerun with the same start and end ${NEXT}.`
    );
  });

  test('a failing hour exits 1 even when the run also stopped early', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    await rebuildAutoRoutingUsageHour(NEXT, { db });
    await insertUsage({ created_at: NEXT });
    timeOutTransaction(2);
    await expect(run(HOUR, END, '--json')).rejects.toThrow('failed for 1 hour(s)');
    expect(JSON.parse(log.mock.calls[0][0])).toEqual({
      hours: [expect.objectContaining({ hour: NEXT, status: 'mismatch' })],
      counts: { mismatch: 1 },
      remaining: 1,
      resumeEnd: NEXT,
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  test('prints the table and then throws when hours do not pass', async () => {
    const earlier = '2026-12-05T07:00:00.000Z';
    await rebuildAutoRoutingUsageHour(earlier, { db });
    await insertUsage({ created_at: earlier, cost: 40 });
    await rebuildAutoRoutingUsageHour(HOUR, { db });
    await expect(run(earlier, END)).rejects.toThrow('failed for 2 hour(s)');
    expect(console.table).toHaveBeenCalledWith([
      expect.objectContaining({
        hour: NEXT,
        status: 'missing',
        request_count: 'none (expected 0)',
      }),
      expect.objectContaining({ hour: HOUR, status: 'empty_verified', request_count: '0' }),
      expect.objectContaining({
        hour: earlier,
        status: 'mismatch',
        request_count: '0 (expected 1)',
      }),
    ]);
    expect(log).toHaveBeenCalledWith({
      counts: { missing: 1, empty_verified: 1, mismatch: 1 },
      remaining: 0,
      resumeEnd: null,
    });
  });
});
