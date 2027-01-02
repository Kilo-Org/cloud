import { afterEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import {
  EXA_MAX_COST_MICRODOLLARS_PER_CALL,
  EXA_USAGE_WRITE_PATH,
  type ExaUsageRecord,
} from '@kilocode/usage-contracts';
import {
  exa_monthly_usage,
  exa_usage_log,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db, taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import {
  queueWriterAdmission,
  taggedWriterAdmission,
} from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

const internalApiSecret = getEnvVariable('INTERNAL_API_SECRET');

const authorized = { 'x-internal-api-key': internalApiSecret };
const fromQueue = { ...authorized, 'x-usage-write-source': 'queue' };
const SHARED_LIMIT = 8;
const NON_LLM_CEILING = 2;

type HeldSlot = { release: () => void };
const heldSlots: HeldSlot[] = [];

afterEach(() => {
  for (const slot of heldSlots.splice(0)) slot.release();
  jest.restoreAllMocks();
});

async function holdNonLlmSlots(): Promise<HeldSlot[]> {
  const held: HeldSlot[] = [];
  for (let attempt = 0; attempt <= SHARED_LIMIT; attempt++) {
    const slot = await taggedWriterAdmission.acquire('queue', randomUUID(), {
      maxWaitMs: 0,
    });
    if (!slot.admitted) break;
    held.push(slot);
    heldSlots.push(slot);
  }
  return held;
}

function holdLlmSlots(): HeldSlot[] {
  const held: HeldSlot[] = [];
  for (let attempt = 0; attempt <= SHARED_LIMIT; attempt++) {
    const slot = queueWriterAdmission.tryAcquire('queue', randomUUID());
    if (!slot.admitted) break;
    held.push(slot);
    heldSlots.push(slot);
  }
  return held;
}

function request(body: unknown, headers: Record<string, string> = authorized) {
  return new NextRequest(`http://localhost${EXA_USAGE_WRITE_PATH}`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function post(body: unknown, headers: Record<string, string> = authorized) {
  return POST(request(body, headers));
}

async function personalRecord(): Promise<ExaUsageRecord> {
  const user = await insertTestUser({
    microdollars_used: 0,
    total_microdollars_acquired: 100_000_000,
  });
  return {
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    userId: user.id,
    organizationId: null,
    path: '/search',
    costMicrodollars: 7000,
    chargedToBalance: true,
    freeAllowanceMicrodollars: 10_000_000,
    featureId: 'kiloclaw',
    type: 'deep',
  };
}

async function organizationRecord(): Promise<ExaUsageRecord> {
  const user = await insertTestUser();
  const organization = await createTestOrganization(`exa-writer-${randomUUID()}`, user.id, 50_000);
  return {
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    userId: user.id,
    organizationId: organization.id,
    path: '/contents',
    costMicrodollars: 9000,
    chargedToBalance: true,
    freeAllowanceMicrodollars: 10_000_000,
  };
}

async function logRows(userId: string) {
  return db.select().from(exa_usage_log).where(eq(exa_usage_log.kilo_user_id, userId));
}

async function monthlyRows(userId: string) {
  return db.select().from(exa_monthly_usage).where(eq(exa_monthly_usage.kilo_user_id, userId));
}

async function debitedMicrodollars(record: ExaUsageRecord) {
  if (record.organizationId) {
    const [row] = await db
      .select({ used: organizations.microdollars_used })
      .from(organizations)
      .where(eq(organizations.id, record.organizationId));
    return row?.used;
  }
  const [row] = await db
    .select({ used: kilocode_users.microdollars_used })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, record.userId));
  return row?.used;
}

function heldWrite() {
  const settle = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const transaction = taggedWriterDb.transaction.bind(taggedWriterDb);
  jest.spyOn(taggedWriterDb, 'transaction').mockImplementationOnce(async (...args) => {
    started.resolve();
    await settle.promise;
    return transaction(...args);
  });
  return { started: started.promise, settle: settle.resolve };
}

describe(`POST ${EXA_USAGE_WRITE_PATH}`, () => {
  test.each([
    ['no secret', {}],
    ['a wrong secret', { 'x-internal-api-key': `${internalApiSecret}-wrong` }],
  ])('rejects a request with %s before reading the body', async (_name, headers) => {
    const record = await personalRecord();
    const unauthorized = request(record, headers);
    const readBody = jest.spyOn(unauthorized, 'json');

    const response = await POST(unauthorized);

    expect(response.status).toBe(401);
    expect(readBody).not.toHaveBeenCalled();
    expect(await logRows(record.userId)).toEqual([]);
  });

  test.each([
    ['a body that is not JSON', () => 'not json secret text'],
    ['a non-UUID id', (record: ExaUsageRecord) => ({ ...record, id: 'usage-1' })],
    ['a non-ISO occurredAt', (record: ExaUsageRecord) => ({ ...record, occurredAt: 'yesterday' })],
    [
      'a non-UUID organization id',
      (record: ExaUsageRecord) => ({ ...record, organizationId: 'secret text' }),
    ],
    [
      'a missing field',
      ({ costMicrodollars: _costMicrodollars, ...record }: ExaUsageRecord) => record,
    ],
    ['an unexpected field', (record: ExaUsageRecord) => ({ ...record, prompt: 'secret text' })],
  ])('rejects %s with 400, a bounded log and no write', async (_name, makeBody) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const record = await personalRecord();

    const response = await post(makeBody(record));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(consoleError).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain('secret text');
    expect(logged).not.toContain(record.userId);
    expect(await logRows(record.userId)).toEqual([]);
  });

  test.each([
    [
      'logs only the class of a JSON syntax error, whose message quotes the body',
      new SyntaxError('Unexpected token, "secret text" is not valid JSON'),
      { error_name: 'SyntaxError' },
    ],
    [
      'logs the class and message of a body stream failure',
      new TypeError('Body is unusable'),
      { error_name: 'TypeError', error_message: 'Body is unusable' },
    ],
  ])('%s and returns 400', async (_name, failure, expectedLog) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const record = await personalRecord();
    const unreadable = request(record);
    jest.spyOn(unreadable, 'json').mockRejectedValueOnce(failure);

    const response = await POST(unreadable);

    expect(response.status).toBe(400);
    expect(consoleError).toHaveBeenCalledWith(
      '[exa-usage] usage record request body could not be read as JSON',
      expectedLog
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret text');
    expect(await logRows(record.userId)).toEqual([]);
  });

  test.each([
    ['personal', personalRecord, 7000],
    ['organization', organizationRecord, 9000],
  ])(
    'records a %s charge once and reports the replay as a duplicate',
    async (_payer, makeRecord, cost) => {
      const record = await makeRecord();

      const first = await post(record);
      const second = await post(record);

      expect(first.status).toBe(200);
      await expect(first.json()).resolves.toEqual({ status: 'recorded', usageId: record.id });
      expect(second.status).toBe(200);
      await expect(second.json()).resolves.toEqual({ status: 'duplicate', usageId: record.id });
      expect(await logRows(record.userId)).toEqual([
        expect.objectContaining({
          id: record.id,
          organization_id: record.organizationId,
          path: record.path,
          cost_microdollars: cost,
          charged_to_balance: true,
          feature_id: record.featureId ?? null,
          type: record.type ?? null,
        }),
      ]);
      expect(await monthlyRows(record.userId)).toEqual([
        expect.objectContaining({
          total_cost_microdollars: cost,
          total_charged_microdollars: cost,
          request_count: 1,
        }),
      ]);
      expect(await debitedMicrodollars(record)).toBe(cost);
    }
  );

  test('returns a rejected status for a record naming an unknown user and writes no row', async () => {
    const record = await personalRecord();
    const unknownUserRecord = { ...record, userId: `missing-exa-user-${randomUUID()}` };

    const response = await post(unknownUserRecord);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'rejected', usageId: record.id });
    expect(await logRows(unknownUserRecord.userId)).toEqual([]);
  });

  test('rejects a cost above the per-call maximum with 400 and writes nothing', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const record = await personalRecord();

    const response = await post({
      ...record,
      costMicrodollars: EXA_MAX_COST_MICRODOLLARS_PER_CALL + 1,
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'Invalid body' });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(await logRows(record.userId)).toEqual([]);
  });

  test('returns the overload body for a queue write when admission is full, without writing', async () => {
    const record = await personalRecord();
    const acquire = jest
      .spyOn(taggedWriterAdmission, 'acquire')
      .mockResolvedValueOnce({ admitted: false, reason: 'queue_limit' });
    const transaction = jest.spyOn(taggedWriterDb, 'transaction');

    const response = await post(record, fromQueue);

    expect(response.status).toBe(429);
    expect(response.headers.get('x-usage-class-limit')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      error: 'Usage writer overloaded',
      reason: 'queue_limit',
    });
    expect(acquire).toHaveBeenCalledWith('queue', record.id, {
      maxWaitMs: 1_500,
      signal: expect.any(AbortSignal),
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(await logRows(record.userId)).toEqual([]);
  });

  test('rejects a queue write over the non-LLM ceiling with 429 and no write, leaving LLM slots free', async () => {
    const record = await personalRecord();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const transaction = jest.spyOn(taggedWriterDb, 'transaction');
    const nonLlm = await holdNonLlmSlots();

    const response = await post(record, fromQueue);

    expect(nonLlm).toHaveLength(NON_LLM_CEILING);
    expect(response.status).toBe(429);
    expect(response.headers.get('x-usage-class-limit')).toBe('non_llm');
    await expect(response.json()).resolves.toEqual({
      error: 'Usage writer overloaded',
      reason: 'queue_limit',
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(await logRows(record.userId)).toEqual([]);
    expect(await debitedMicrodollars(record)).toBe(0);
    expect(holdLlmSlots()).toHaveLength(SHARED_LIMIT);
  });

  test('returns the non-LLM slot after a queue write succeeds and after it throws', async () => {
    const recorded = await personalRecord();
    const failed = await personalRecord();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(taggedWriterDb, 'transaction')
      .mockRejectedValueOnce(new Error('synthetic write failure'));

    expect((await post(failed, fromQueue)).status).toBe(500);
    expect((await post(recorded, fromQueue)).status).toBe(200);

    expect(await holdNonLlmSlots()).toHaveLength(NON_LLM_CEILING);
    expect(await logRows(recorded.userId)).toHaveLength(1);
    expect(await logRows(failed.userId)).toEqual([]);
  });

  test.each([
    ['personal', personalRecord, 7000],
    ['organization', organizationRecord, 9000],
  ])(
    'reports a queued replay of a directly written %s charge as a duplicate with one debit',
    async (_payer, makeRecord, cost) => {
      const record = await makeRecord();

      const direct = await post(record);
      const queued = await post(record, fromQueue);

      await expect(direct.json()).resolves.toEqual({ status: 'recorded', usageId: record.id });
      expect(queued.status).toBe(200);
      await expect(queued.json()).resolves.toEqual({ status: 'duplicate', usageId: record.id });
      expect(await logRows(record.userId)).toEqual([expect.objectContaining({ id: record.id })]);
      expect(await monthlyRows(record.userId)).toEqual([
        expect.objectContaining({ total_charged_microdollars: cost, request_count: 1 }),
      ]);
      expect(await debitedMicrodollars(record)).toBe(cost);
      expect(await holdNonLlmSlots()).toHaveLength(NON_LLM_CEILING);
    }
  );

  test('keeps the admission slot until a queue write commits', async () => {
    const record = await personalRecord();
    const release = jest.fn();
    jest.spyOn(taggedWriterAdmission, 'acquire').mockResolvedValueOnce({ admitted: true, release });
    const write = heldWrite();

    const pending = post(record, fromQueue);
    await write.started;
    expect(release).not.toHaveBeenCalled();
    write.settle();
    const response = await pending;

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ status: 'recorded', usageId: record.id });
    expect(release).toHaveBeenCalledTimes(1);
    expect(await logRows(record.userId)).toHaveLength(1);
  });

  test('releases the admission slot after a failed queue write and logs only the usage id', async () => {
    const record = await personalRecord();
    const release = jest.fn();
    jest.spyOn(taggedWriterAdmission, 'acquire').mockResolvedValueOnce({ admitted: true, release });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(taggedWriterDb, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error(`Failed query: insert ... params: ${record.userId}`), {
        cause: Object.assign(new Error('violates foreign key'), {
          code: '23503',
          constraint: 'fk_test',
        }),
      })
    );

    const response = await post(record, fromQueue);

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: 'Usage write failed' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[exa-usage] failed to record usage in the primary region',
      {
        usage_id: record.id,
        error: expect.objectContaining({ code: '23503', constraint: 'fk_test' }),
      }
    );
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain(record.userId);
    expect(logged).not.toContain(internalApiSecret);
  });

  test.each([undefined, 'queue_vercel', 'region_handoff', 'QUEUE'])(
    'writes source %s without taking queue admission',
    async source => {
      const record = await personalRecord();
      const acquire = jest.spyOn(taggedWriterAdmission, 'acquire');

      const response = await post(
        record,
        source === undefined ? authorized : { ...authorized, 'x-usage-write-source': source }
      );

      expect(response.status).toBe(200);
      expect(acquire).not.toHaveBeenCalled();
      expect(await logRows(record.userId)).toHaveLength(1);
    }
  );

  test('records a batch of distinct personal charges once and returns one status per record', async () => {
    const base = await personalRecord();
    const now = new Date();
    const monthDate = (day: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day, 12)).toISOString();
    const records = [
      {
        ...base,
        id: '00000000-0000-4000-8000-000000000201',
        occurredAt: monthDate(6),
        costMicrodollars: 7000,
      },
      {
        ...base,
        id: '00000000-0000-4000-8000-000000000202',
        occurredAt: monthDate(7),
        costMicrodollars: 3000,
      },
    ];

    const response = await post({ records });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      results: [
        { status: 'recorded', usageId: records[0].id },
        { status: 'recorded', usageId: records[1].id },
      ],
    });
    expect(await logRows(base.userId)).toHaveLength(2);
    expect(await monthlyRows(base.userId)).toEqual([
      expect.objectContaining({
        total_cost_microdollars: 10_000,
        total_charged_microdollars: 10_000,
        request_count: 2,
      }),
    ]);
    expect(await debitedMicrodollars(base)).toBe(10_000);
  });

  test('treats equivalent timestamps of one id in a batch as a duplicate charge', async () => {
    const base = await personalRecord();
    const now = new Date();
    const occurredAt = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 6, 12)
    ).toISOString();
    const record = {
      ...base,
      id: '00000000-0000-4000-8000-000000000203',
      occurredAt,
      costMicrodollars: 7000,
    };

    const response = await post({
      records: [record, { ...record, occurredAt: occurredAt.replace('.000Z', 'Z') }],
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      results: [
        { status: 'recorded', usageId: record.id },
        { status: 'duplicate', usageId: record.id },
      ],
    });
    expect(await logRows(base.userId)).toEqual([
      expect.objectContaining({ id: record.id, cost_microdollars: 7000 }),
    ]);
    expect(await monthlyRows(base.userId)).toEqual([
      expect.objectContaining({
        total_cost_microdollars: 7000,
        total_charged_microdollars: 7000,
        request_count: 1,
      }),
    ]);
    expect(await debitedMicrodollars(record)).toBe(7000);
  });
});
