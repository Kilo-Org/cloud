import { afterEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { NextRequest } from 'next/server';
import {
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  organizations,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { db, taggedWriterDb } from '@kilocode/web-shared/lib/drizzle';
import {
  queueWriterAdmission,
  taggedWriterAdmission,
} from '@kilocode/web-shared/lib/ai-gateway/usage-writer-admission';
import { MICRODOLLARS_PER_ENKRYPT_CREDIT } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import {
  recordEnkryptUsageBatchInPrimaryRegion,
  recordEnkryptUsageInPrimaryRegion,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage-primary-region';
import { MAX_ENKRYPT_CREDITS_PER_CALL, type EnkryptUsageWrite } from '@kilocode/usage-contracts';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation', () => ({
  reconcileEnkryptCreditsDebit: jest.fn(async () => undefined),
}));

const nativeFetch = globalThis.fetch;
const internalApiSecret = getEnvVariable('INTERNAL_API_SECRET');

const authorized = { 'x-internal-api-key': internalApiSecret };
const fromQueue = { ...authorized, 'x-usage-write-source': 'queue' };
const SHARED_LIMIT = 8;
const NON_LLM_CEILING = 2;

type HeldSlot = { release: () => void };
const heldSlots: HeldSlot[] = [];

afterEach(() => {
  for (const slot of heldSlots.splice(0)) slot.release();
  globalThis.fetch = nativeFetch;
  jest.restoreAllMocks();
});

async function usageWriteForNewOrganization(): Promise<EnkryptUsageWrite> {
  const user = await insertTestUser();
  const organization = await createTestOrganization(
    `enkrypt-guardrail-${randomUUID()}`,
    user.id,
    10_000_000
  );
  return {
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    organizationId: organization.id,
    kiloUserId: user.id,
    sessionId: 'ses_guardrail',
    microdollarUsageId: randomUUID(),
    requestedModel: 'anthropic/claude-sonnet-4.5',
    projectId: 'github.com/kilo-org/cloud',
    decision: 'blocked',
    creditsCost: 7,
    addedLatencyMs: 212,
    guardrail: 'output',
  };
}

function post(body: unknown, headers: Record<string, string> = authorized) {
  return POST(
    new NextRequest('http://localhost/api/internal/enkrypt-usage/record', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

async function ledgerRows(organizationId: string) {
  const rows = await db
    .select({
      row: enkrypt_usage_v2,
      kilo_user_id: kilocode_users.id,
      session_id: usage_session.session_id,
      requested_model: usage_model.usage_model,
      project_id: usage_project.usage_project,
      guardrail: enkrypt_usage_guardrail.guardrail,
    })
    .from(enkrypt_usage_v2)
    .innerJoin(
      organizations,
      eq(organizations.organization_numeric_id, enkrypt_usage_v2.organization_numeric_id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.user_numeric_id, enkrypt_usage_v2.user_numeric_id))
    .leftJoin(
      usage_session,
      eq(usage_session.session_numeric_id, enkrypt_usage_v2.session_numeric_id)
    )
    .leftJoin(usage_model, eq(usage_model.usage_model_id, enkrypt_usage_v2.requested_model_id))
    .leftJoin(usage_project, eq(usage_project.usage_project_id, enkrypt_usage_v2.project_id))
    .leftJoin(
      enkrypt_usage_guardrail,
      eq(enkrypt_usage_guardrail.guardrail_id, enkrypt_usage_v2.guardrail_id)
    )
    .where(eq(organizations.id, organizationId));
  return rows.map(({ row, ...joined }) => ({ ...row, ...joined }));
}

async function microdollarsUsed(organizationId: string) {
  const [row] = await db
    .select({ microdollarsUsed: organizations.microdollars_used })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row?.microdollarsUsed;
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

describe('POST /api/internal/enkrypt-usage/record', () => {
  test.each([
    ['no secret', {}],
    ['a wrong secret', { 'x-internal-api-key': `${internalApiSecret}-wrong` }],
  ])('rejects a request with %s', async (_name, headers) => {
    const usageWrite = await usageWriteForNewOrganization();

    const response = await post(usageWrite, headers);

    expect(response.status).toBe(401);
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([]);
  });

  test.each([
    ['a body that is not JSON', () => 'not json'],
    ['a non-UUID id', (write: EnkryptUsageWrite) => ({ ...write, id: 'usage-1' })],
    [
      'a non-UUID inference usage id',
      (write: EnkryptUsageWrite) => ({ ...write, microdollarUsageId: 'usage-1' }),
    ],
    ['an unknown decision', (write: EnkryptUsageWrite) => ({ ...write, decision: 'maybe' })],
    ['an unknown guardrail', (write: EnkryptUsageWrite) => ({ ...write, guardrail: 'both' })],
    ['negative credits', (write: EnkryptUsageWrite) => ({ ...write, creditsCost: -1 })],
    [
      'credits above the per-call maximum',
      (write: EnkryptUsageWrite) => ({ ...write, creditsCost: MAX_ENKRYPT_CREDITS_PER_CALL + 1 }),
    ],
    [
      'a missing inference usage id',
      ({ microdollarUsageId: _microdollarUsageId, ...write }: EnkryptUsageWrite) => write,
    ],
    ['an empty requested model', (write: EnkryptUsageWrite) => ({ ...write, requestedModel: '' })],
    ['an empty project id', (write: EnkryptUsageWrite) => ({ ...write, projectId: '' })],
    ['a missing field', ({ creditsCost: _creditsCost, ...write }: EnkryptUsageWrite) => write],
    ['an unexpected field', (write: EnkryptUsageWrite) => ({ ...write, prompt: 'secret text' })],
  ])('rejects %s without writing', async (_name, makeBody) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const usageWrite = await usageWriteForNewOrganization();

    const response = await post(makeBody(usageWrite));

    expect(response.status).toBe(400);
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret text');
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([]);
  });

  test('logs a body that cannot be read as JSON without its contents', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    const response = await post('{"prompt": "secret text"');

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid body' });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[enkrypt-guardrail] usage handoff request body could not be read as JSON',
      { error_name: expect.any(String) }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret text');
  });

  test('logs only the error name when reading the body throws a SyntaxError', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const unreadable = new NextRequest('http://localhost/api/internal/enkrypt-usage/record', {
      method: 'POST',
      headers: authorized,
      body: '{}',
    });
    jest
      .spyOn(unreadable, 'json')
      .mockRejectedValueOnce(new SyntaxError('Unexpected token in JSON: secret text'));

    const response = await POST(unreadable);

    expect(response.status).toBe(400);
    expect(consoleError).toHaveBeenCalledWith(
      '[enkrypt-guardrail] usage handoff request body could not be read as JSON',
      { error_name: 'SyntaxError' }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain('secret text');
  });

  test('records the usage once and reports a redelivery as a duplicate', async () => {
    const usageWrite = await usageWriteForNewOrganization();

    const first = await post(usageWrite);
    const second = await post(usageWrite);

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: 'recorded', usageId: usageWrite.id });
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ status: 'duplicate', usageId: usageWrite.id });
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([
      expect.objectContaining({
        id: usageWrite.id,
        kilo_user_id: usageWrite.kiloUserId,
        session_id: 'ses_guardrail',
        requested_model: 'anthropic/claude-sonnet-4.5',
        project_id: 'github.com/kilo-org/cloud',
        microdollar_usage_id: usageWrite.microdollarUsageId,
        enkrypt_credits_cost: 7,
        charged_microdollars: 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
        latency_ms: 212,
        guardrail: 'output',
      }),
    ]);
    expect(await microdollarsUsed(usageWrite.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  test('records a batch in one write, aggregates the debit, and reports redeliveries as duplicates', async () => {
    const first = await usageWriteForNewOrganization();
    const second = { ...first, id: randomUUID(), microdollarUsageId: randomUUID(), creditsCost: 5 };
    const batch = { records: [first, second] };

    const response = await post(batch);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        { status: 'recorded', usageId: first.id },
        { status: 'recorded', usageId: second.id },
      ],
    });
    expect(await ledgerRows(first.organizationId)).toHaveLength(2);
    expect(await microdollarsUsed(first.organizationId)).toBe(
      (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );

    const replay = await post(batch);
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({
      results: [
        { status: 'duplicate', usageId: first.id },
        { status: 'duplicate', usageId: second.id },
      ],
    });
    expect(await ledgerRows(first.organizationId)).toHaveLength(2);
    expect(await microdollarsUsed(first.organizationId)).toBe(
      (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  test('accepts a batch handoff from recordEnkryptUsageBatchInPrimaryRegion', async () => {
    const first = await usageWriteForNewOrganization();
    const second = { ...first, id: randomUUID(), microdollarUsageId: randomUUID() };
    globalThis.fetch = async (input, init) => POST(new NextRequest(new Request(input, init)));

    expect(await recordEnkryptUsageBatchInPrimaryRegion([first, second])).toBe('recorded');
    expect(await ledgerRows(first.organizationId)).toHaveLength(2);
  });

  test('records a call from a gateway that predates the requested model, project and guardrail', async () => {
    const {
      guardrail: _guardrail,
      requestedModel: _requestedModel,
      projectId: _projectId,
      ...current
    } = await usageWriteForNewOrganization();
    const usageWrite = { ...current, sessionId: null, apiKind: 'messages' as const };

    const response = await post(usageWrite);

    expect(response.status).toBe(200);
    const rows = await ledgerRows(usageWrite.organizationId);
    expect(rows).toEqual([
      expect.objectContaining({
        id: usageWrite.id,
        guardrail: 'input',
        session_id: null,
        session_numeric_id: null,
        requested_model: null,
        requested_model_id: null,
        project_id: null,
        microdollar_usage_id: usageWrite.microdollarUsageId,
      }),
    ]);
    expect(rows[0]).not.toHaveProperty('api_kind');
    expect(rows[0]).not.toHaveProperty('api_kind_id');
  });

  test('records a call without credits or latency as nulls', async () => {
    const usageWrite = {
      ...(await usageWriteForNewOrganization()),
      decision: 'error' as const,
      creditsCost: null,
      addedLatencyMs: null,
    };

    const response = await post(usageWrite);

    expect(response.status).toBe(200);
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([
      expect.objectContaining({
        id: usageWrite.id,
        enkrypt_credits_cost: null,
        charged_microdollars: 0,
        latency_ms: null,
      }),
    ]);
    expect(await microdollarsUsed(usageWrite.organizationId)).toBe(0);
  });

  test('fails a write of an unknown organization without recording it', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const usageWrite = {
      ...(await usageWriteForNewOrganization()),
      organizationId: randomUUID(),
    };

    const response = await post(usageWrite);

    expect(response.status).toBe(500);
    expect(consoleError).toHaveBeenCalled();
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([]);
  });

  test('reports a failed write without logging query parameters', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(db, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error(`Failed query: insert ... params: ${usageWrite.kiloUserId}`), {
        cause: Object.assign(new Error('violates foreign key'), {
          code: '23503',
          constraint: 'fk_test',
        }),
      })
    );

    const response = await post(usageWrite);

    expect(response.status).toBe(500);
    expect(consoleError).toHaveBeenCalledWith(
      '[enkrypt-guardrail] failed to record usage in the primary region',
      {
        usage_id: usageWrite.id,
        error: expect.objectContaining({ code: '23503', constraint: 'fk_test' }),
      }
    );
    expect(JSON.stringify(consoleError.mock.calls)).not.toContain(usageWrite.kiloUserId);
  });

  test('accepts a handoff from recordEnkryptUsageInPrimaryRegion without taking queue admission', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    const acquire = jest.spyOn(taggedWriterAdmission, 'acquire');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    globalThis.fetch = async (input, init) => POST(new NextRequest(new Request(input, init)));

    expect(await recordEnkryptUsageInPrimaryRegion(usageWrite)).toBe(true);

    expect(acquire).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(await ledgerRows(usageWrite.organizationId)).toHaveLength(1);
  });

  test('returns the overload body for a queue write when admission is full, without writing', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    const acquire = jest
      .spyOn(taggedWriterAdmission, 'acquire')
      .mockResolvedValueOnce({ admitted: false, reason: 'queue_limit' });
    const transaction = jest.spyOn(taggedWriterDb, 'transaction');

    const response = await post(usageWrite, fromQueue);

    expect(response.status).toBe(429);
    expect(response.headers.get('x-usage-class-limit')).toBeNull();
    expect(await response.json()).toEqual({
      error: 'Usage writer overloaded',
      reason: 'queue_limit',
    });
    expect(acquire).toHaveBeenCalledWith('queue', usageWrite.id, {
      maxWaitMs: 250,
      signal: expect.any(AbortSignal),
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([]);
    expect(await microdollarsUsed(usageWrite.organizationId)).toBe(0);
  });

  test('rejects a queue write over the non-LLM ceiling with 429 and no write, leaving LLM slots free', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const transaction = jest.spyOn(taggedWriterDb, 'transaction');
    const nonLlm = await holdNonLlmSlots();

    const response = await post(usageWrite, fromQueue);

    expect(nonLlm).toHaveLength(NON_LLM_CEILING);
    expect(response.status).toBe(429);
    expect(response.headers.get('x-usage-class-limit')).toBe('non_llm');
    expect(await response.json()).toEqual({
      error: 'Usage writer overloaded',
      reason: 'queue_limit',
    });
    expect(transaction).not.toHaveBeenCalled();
    expect(await ledgerRows(usageWrite.organizationId)).toEqual([]);
    expect(await microdollarsUsed(usageWrite.organizationId)).toBe(0);
    const llm = holdLlmSlots();
    expect(llm).toHaveLength(SHARED_LIMIT);
  });

  test('returns the non-LLM slot after a queue write succeeds and after it throws', async () => {
    const recorded = await usageWriteForNewOrganization();
    const failed = await usageWriteForNewOrganization();
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest
      .spyOn(taggedWriterDb, 'transaction')
      .mockRejectedValueOnce(new Error('synthetic write failure'));

    expect((await post(failed, fromQueue)).status).toBe(500);
    expect((await post(recorded, fromQueue)).status).toBe(200);

    const nonLlm = await holdNonLlmSlots();
    expect(nonLlm).toHaveLength(NON_LLM_CEILING);
    expect(await ledgerRows(recorded.organizationId)).toHaveLength(1);
    expect(await ledgerRows(failed.organizationId)).toEqual([]);
  });

  test('keeps the admission slot until a queue write commits', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    const release = jest.fn();
    jest.spyOn(taggedWriterAdmission, 'acquire').mockResolvedValueOnce({ admitted: true, release });
    const write = heldWrite();

    const pending = post(usageWrite, fromQueue);
    await write.started;
    expect(release).not.toHaveBeenCalled();
    write.settle();
    const response = await pending;

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'recorded', usageId: usageWrite.id });
    expect(release).toHaveBeenCalledTimes(1);
    expect(await ledgerRows(usageWrite.organizationId)).toHaveLength(1);
  });

  test('releases the admission slot after a failed queue write and logs only the usage id', async () => {
    const usageWrite = await usageWriteForNewOrganization();
    const release = jest.fn();
    jest.spyOn(taggedWriterAdmission, 'acquire').mockResolvedValueOnce({ admitted: true, release });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(taggedWriterDb, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error(`Failed query: insert ... params: ${usageWrite.kiloUserId}`), {
        cause: Object.assign(new Error('violates foreign key'), {
          code: '23503',
          constraint: 'fk_test',
        }),
      })
    );

    const response = await post(usageWrite, fromQueue);

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Usage write failed' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      '[enkrypt-guardrail] failed to record usage in the primary region',
      {
        usage_id: usageWrite.id,
        error: expect.objectContaining({ code: '23503', constraint: 'fk_test' }),
      }
    );
    const logged = JSON.stringify(consoleError.mock.calls);
    expect(logged).not.toContain(usageWrite.kiloUserId);
    expect(logged).not.toContain(internalApiSecret);
  });

  test.each([undefined, 'queue_vercel', 'region_handoff', 'QUEUE'])(
    'writes source %s without taking queue admission',
    async source => {
      const usageWrite = await usageWriteForNewOrganization();
      const acquire = jest.spyOn(taggedWriterAdmission, 'acquire');

      const response = await post(
        usageWrite,
        source === undefined ? authorized : { ...authorized, 'x-usage-write-source': source }
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'recorded', usageId: usageWrite.id });
      expect(acquire).not.toHaveBeenCalled();
      expect(await ledgerRows(usageWrite.organizationId)).toHaveLength(1);
    }
  );
});
