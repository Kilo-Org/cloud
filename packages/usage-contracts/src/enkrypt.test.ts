import { describe, expect, test } from 'vitest';

import {
  ENKRYPT_DETECTOR_IDS,
  ENKRYPT_GUARDRAIL_DECISIONS,
  ENKRYPT_GUARDRAIL_DIRECTIONS,
  ENKRYPT_REQUESTED_MODEL_MAX_LENGTH,
  ENKRYPT_USAGE_WRITE_PATH,
  EnkryptUsageBatchQueueMessageSchema,
  EnkryptUsageBatchWriteResponseSchema,
  EnkryptUsageBatchWriteSchema,
  EnkryptUsageQueueMessageSchema,
  EnkryptUsageWriteResponseSchema,
  EnkryptUsageWriteSchema,
  MAX_ENKRYPT_CREDITS_PER_CALL,
  MAX_ENKRYPT_USAGE_BATCH_SIZE,
  USAGE_DIMENSION_MAX_LENGTH,
} from './index';

describe('USAGE_DIMENSION_MAX_LENGTH', () => {
  test('is the single source of truth for the requested model cap', () => {
    expect(USAGE_DIMENSION_MAX_LENGTH).toBe(256);
    expect(ENKRYPT_REQUESTED_MODEL_MAX_LENGTH).toBe(USAGE_DIMENSION_MAX_LENGTH);
  });
});

function validWrite(): Record<string, unknown> {
  return {
    id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
    occurredAt: '2026-11-06T12:00:00.000Z',
    organizationId: '9b2d7c4e-1f3a-4b5c-8d6e-7f8a9b0c1d2e',
    kiloUserId: 'oauth/github:12345',
    sessionId: 'ses_guardrail',
    microdollarUsageId: '6c1f0a2b-3d4e-4f5a-8b6c-7d8e9f0a1b2c',
    requestedModel: 'anthropic/claude-sonnet-4.5',
    projectId: 'github.com/kilo-org/cloud',
    decision: 'blocked',
    creditsCost: 7,
    addedLatencyMs: 212,
    guardrail: 'output',
  };
}

function writeWith(overrides: Record<string, unknown>) {
  return { ...validWrite(), ...overrides };
}

function writeWithout(key: string) {
  const write = validWrite();
  delete write[key];
  return write;
}

describe('EnkryptUsageWriteSchema', () => {
  test('exposes the internal writer path', () => {
    expect(ENKRYPT_USAGE_WRITE_PATH).toBe('/api/internal/enkrypt-usage/record');
  });

  test('accepts a well-formed output guardrail write', () => {
    expect(EnkryptUsageWriteSchema.parse(validWrite())).toStrictEqual(validWrite());
  });

  test('survives a JSON round trip, which is how it travels', () => {
    const roundTripped: unknown = JSON.parse(JSON.stringify(validWrite()));
    expect(EnkryptUsageWriteSchema.parse(roundTripped)).toStrictEqual(validWrite());
  });

  test('defaults an omitted guardrail to input', () => {
    expect(EnkryptUsageWriteSchema.parse(writeWithout('guardrail'))).toStrictEqual(
      writeWith({ guardrail: 'input' })
    );
  });

  test('accepts a write without credits, latency or a session', () => {
    const write = writeWith({ creditsCost: null, addedLatencyMs: null, sessionId: null });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test('requires the microdollar usage id, also for a request blocked before inference', () => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWithout('microdollarUsageId')).success).toBe(
      false
    );
    expect(
      EnkryptUsageWriteSchema.safeParse(
        writeWith({ decision: 'blocked', microdollarUsageId: null })
      ).success
    ).toBe(false);
  });

  test('accepts the requested model and project', () => {
    const write = writeWith({ requestedModel: 'kilo-auto/balanced', projectId: 'team/repo' });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test('accepts a null project', () => {
    const write = writeWith({ projectId: null });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test('accepts a write from a gateway that predates the requested model and project', () => {
    const write = writeWithout('requestedModel');
    delete write.projectId;
    const parsed = EnkryptUsageWriteSchema.parse(write);
    expect(parsed).toStrictEqual(write);
    expect(parsed).not.toHaveProperty('requestedModel');
    expect(parsed).not.toHaveProperty('projectId');
  });

  test.each(['requestedModel', 'projectId'])('rejects an empty %s', field => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ [field]: '' })).success).toBe(false);
  });

  test.each([
    ['null', null],
    ['a number', 7],
    ['a value longer than the model dictionary holds', 'm'.repeat(257)],
  ])('rejects %s as requestedModel', (_label, requestedModel) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ requestedModel })).success).toBe(false);
  });

  test('rejects a number as projectId', () => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ projectId: 7 })).success).toBe(false);
  });

  test.each([
    ['a non-RFC variant', '4f4f4f4f-4f4f-4f4f-4f4f-4f4f4f4f4f4f'],
    ['a non-RFC version', '9b2d7c4e-1f3a-0b5c-8d6e-7f8a9b0c1d2e'],
    ['the nil GUID', '00000000-0000-0000-0000-000000000000'],
    ['upper case', '9B2D7C4E-1F3A-4B5C-8D6E-7F8A9B0C1D2E'],
  ])('accepts a GUID with %s as organizationId', (_label, organizationId) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ organizationId })).success).toBe(true);
  });

  test('keeps organizationId looser than the strict UUID usage id', () => {
    const guid = '4f4f4f4f-4f4f-4f4f-4f4f-4f4f4f4f4f4f';
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ organizationId: guid })).success).toBe(
      true
    );
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ id: guid })).success).toBe(false);
  });

  test.each([
    ['an empty string', ''],
    ['a non-GUID string', 'org-456'],
    ['a GUID with surrounding whitespace', ' 9b2d7c4e-1f3a-4b5c-8d6e-7f8a9b0c1d2e '],
    ['null', null],
  ])('rejects %s as organizationId', (_label, organizationId) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ organizationId })).success).toBe(false);
  });

  test.each([
    'id',
    'occurredAt',
    'organizationId',
    'kiloUserId',
    'sessionId',
    'microdollarUsageId',
    'decision',
    'creditsCost',
    'addedLatencyMs',
  ])('rejects a write without %s', key => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWithout(key)).success).toBe(false);
  });

  test.each([
    ['prompt', 'secret text'],
    ['usageId', '3f2504e0-4f89-41d3-9a0c-0305e82c3301'],
    ['kilo_user_id', 'user-1'],
    ['organization_id', '9b2d7c4e-1f3a-4b5c-8d6e-7f8a9b0c1d2e'],
  ])('rejects the unknown key %s', (key, value) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ [key]: value })).success).toBe(false);
  });

  test('rejects an LLM usage record', () => {
    const llmRecord = {
      core: { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', kilo_user_id: 'user-1', cost: 1 },
      metadata: {},
      prior_microdollar_usage: 0,
      posthog_distinct_id: null,
    };
    expect(EnkryptUsageWriteSchema.safeParse(llmRecord).success).toBe(false);
  });

  test.each([
    ['id', 'usage-1'],
    ['microdollarUsageId', 'usage-1'],
    ['microdollarUsageId', null],
  ])('rejects %s as %j', (key, value) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ [key]: value })).success).toBe(false);
  });

  test.each([
    ['a positive offset', '2026-11-06T13:00:00.000+01:00'],
    ['no fractional seconds', '2026-11-06T12:00:00Z'],
  ])('accepts occurredAt with %s', (_label, occurredAt) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ occurredAt })).success).toBe(true);
  });

  test.each([
    ['production-shaped PostgreSQL timestamptz', '2026-04-29 01:16:12.945+00'],
    ['no offset', '2026-11-06T12:00:00.000'],
    ['epoch milliseconds', 1_793_966_400_000],
  ])('rejects occurredAt as %s', (_label, occurredAt) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ occurredAt })).success).toBe(false);
  });

  test('rejects an empty kiloUserId', () => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ kiloUserId: '' })).success).toBe(false);
  });

  test('accepts a write without the obsolete api kind', () => {
    expect(EnkryptUsageWriteSchema.parse(validWrite())).not.toHaveProperty('apiKind');
  });

  test.each(['chat_completions', 'messages', 'responses'])(
    'still accepts the obsolete api kind %s from an older gateway',
    apiKind => {
      const write = writeWith({ apiKind });
      expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
    }
  );

  test.each(['unknown_kind', ''])('rejects the api kind %j', apiKind => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ apiKind })).success).toBe(false);
  });

  test.each(['allowed', 'blocked', 'error'])('accepts the decision %s', decision => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ decision })).success).toBe(true);
  });

  test.each(['maybe', ''])('rejects the decision %j', decision => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ decision })).success).toBe(false);
  });

  test('accepts the detectors that fired', () => {
    const write = writeWith({ decision: 'allowed', detectorsFired: ['pii', 'toxicity'] });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test('leaves omitted detectors absent', () => {
    expect(EnkryptUsageWriteSchema.parse(validWrite())).not.toHaveProperty('detectorsFired');
  });

  test.each([
    ['an empty list', []],
    ['an unknown detector', ['system_prompt_similarity']],
    ['null', null],
    ['a single detector string', 'pii'],
  ])('rejects %s as detectorsFired', (_label, detectorsFired) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ detectorsFired })).success).toBe(false);
  });

  test('accepts the scanned characters and the obsolete total characters', () => {
    const write = writeWith({ scannedCharacters: 2_400, totalCharacters: 10_000 });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test('accepts a write without sizes from an older sender', () => {
    const parsed = EnkryptUsageWriteSchema.parse(validWrite());
    expect(parsed).not.toHaveProperty('scannedCharacters');
    expect(parsed).not.toHaveProperty('totalCharacters');
  });

  test.each(['scannedCharacters', 'totalCharacters'])('rejects an invalid %s', field => {
    for (const value of [-1, 1.5, 2 ** 31, null, '10']) {
      expect(EnkryptUsageWriteSchema.safeParse(writeWith({ [field]: value })).success).toBe(false);
    }
  });

  test.each(['both', 'Input', null])('rejects the guardrail %j', guardrail => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ guardrail })).success).toBe(false);
  });

  test.each([
    ['zero', 0],
    ['fractional', 2.5],
    ['the per-call maximum', MAX_ENKRYPT_CREDITS_PER_CALL],
  ])('accepts %s credits', (_label, creditsCost) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ creditsCost })).success).toBe(true);
  });

  test.each([
    ['negative', -1],
    ['above the per-call maximum', MAX_ENKRYPT_CREDITS_PER_CALL + 1],
    ['fractionally above the per-call maximum', MAX_ENKRYPT_CREDITS_PER_CALL + 0.5],
    ['a numeric string', '7'],
  ])('rejects %s credits', (_label, creditsCost) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ creditsCost })).success).toBe(false);
  });

  test('caps credits at 1,000 per call', () => {
    expect(MAX_ENKRYPT_CREDITS_PER_CALL).toBe(1_000);
  });

  test.each([
    ['negative', -1],
    ['fractional', 1.5],
  ])('rejects a %s addedLatencyMs', (_label, addedLatencyMs) => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ addedLatencyMs })).success).toBe(false);
  });

  test('exports the canonical Enkrypt enums in stable order', () => {
    expect(ENKRYPT_DETECTOR_IDS).toEqual([
      'injection_attack',
      'pii',
      'keyword_detector',
      'topic_detector',
      'policy_violation',
      'toxicity',
      'nsfw',
      'bias',
      'sponge_attack',
    ]);
    expect(ENKRYPT_GUARDRAIL_DECISIONS).toEqual(['allowed', 'blocked', 'error']);
    expect(ENKRYPT_GUARDRAIL_DIRECTIONS).toEqual(['input', 'output']);
  });

  test.each(ENKRYPT_DETECTOR_IDS)('accepts the canonical detector %s', detector => {
    const write = writeWith({ decision: 'allowed', detectorsFired: [detector] });
    expect(EnkryptUsageWriteSchema.parse(write)).toStrictEqual(write);
  });

  test.each(ENKRYPT_GUARDRAIL_DECISIONS)('accepts the canonical decision %s', decision => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ decision })).success).toBe(true);
  });

  test.each(ENKRYPT_GUARDRAIL_DIRECTIONS)('accepts the canonical guardrail %s', guardrail => {
    expect(EnkryptUsageWriteSchema.safeParse(writeWith({ guardrail })).success).toBe(true);
  });
});

describe('EnkryptUsageWriteResponseSchema', () => {
  test.each(['recorded', 'duplicate'])('accepts %s', status => {
    expect(EnkryptUsageWriteResponseSchema.parse({ status })).toStrictEqual({ status });
  });

  test.each(['recorded', 'duplicate'])('accepts %s with an echoed usage id', status => {
    const body = { status, usageId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' };
    expect(EnkryptUsageWriteResponseSchema.parse(body)).toStrictEqual(body);
  });

  test.each([
    ['an unknown status', { status: 'not_recorded' }],
    ['a missing status', {}],
    ['a non-UUID usage id', { status: 'recorded', usageId: 'usage-1' }],
    ['a null usage id', { status: 'recorded', usageId: null }],
    ['an extra key', { status: 'duplicate', result: null }],
    [
      'an extra key beside an echoed usage id',
      { status: 'recorded', usageId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', result: null },
    ],
  ])('rejects %s', (_label, body) => {
    expect(EnkryptUsageWriteResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('EnkryptUsageBatchWriteSchema', () => {
  test('bounds a batch to between 1 and 32 records', () => {
    expect(MAX_ENKRYPT_USAGE_BATCH_SIZE).toBe(32);
    expect(EnkryptUsageBatchWriteSchema.safeParse({ records: [] }).success).toBe(false);
    expect(
      EnkryptUsageBatchWriteSchema.safeParse({
        records: Array.from({ length: 32 }, validWrite),
      }).success
    ).toBe(true);
    expect(
      EnkryptUsageBatchWriteSchema.safeParse({
        records: Array.from({ length: 33 }, validWrite),
      }).success
    ).toBe(false);
  });

  test('accepts a valid batch and rejects an extra key or an invalid record', () => {
    const batch = { records: [validWrite(), writeWith({ decision: 'allowed' })] };
    expect(EnkryptUsageBatchWriteSchema.parse(batch)).toStrictEqual(batch);
    expect(EnkryptUsageBatchWriteSchema.safeParse({ ...batch, extra: true }).success).toBe(false);
    expect(
      EnkryptUsageBatchWriteSchema.safeParse({ records: [writeWith({ id: 'x' })] }).success
    ).toBe(false);
    expect(EnkryptUsageBatchWriteSchema.safeParse(validWrite()).success).toBe(false);
  });

  test('applies record defaults inside the batch', () => {
    const parsed = EnkryptUsageBatchWriteSchema.parse({ records: [writeWithout('guardrail')] });
    expect(parsed.records[0].guardrail).toBe('input');
  });
});

describe('EnkryptUsageBatchWriteResponseSchema', () => {
  test('accepts one result per record and rejects empty or extra-key responses', () => {
    const response = {
      results: [
        { status: 'recorded', usageId: validWrite().id },
        { status: 'duplicate', usageId: validWrite().id },
      ],
    };
    expect(EnkryptUsageBatchWriteResponseSchema.parse(response)).toStrictEqual(response);
    expect(EnkryptUsageBatchWriteResponseSchema.safeParse({ results: [] }).success).toBe(false);
    expect(
      EnkryptUsageBatchWriteResponseSchema.safeParse({ ...response, extra: true }).success
    ).toBe(false);
  });
});

describe('EnkryptUsageBatchQueueMessageSchema', () => {
  test('accepts the version 1 envelope around a valid batch', () => {
    const message = {
      kind: 'enkrypt_usage_batch',
      v: 1,
      record: { records: [validWrite(), validWrite()] },
    };
    expect(EnkryptUsageBatchQueueMessageSchema.parse(message)).toStrictEqual(message);
  });

  test('rejects a single-record envelope and an unbounded batch', () => {
    expect(
      EnkryptUsageBatchQueueMessageSchema.safeParse({
        kind: 'enkrypt_usage',
        v: 1,
        record: validWrite(),
      }).success
    ).toBe(false);
    expect(
      EnkryptUsageBatchQueueMessageSchema.safeParse({
        kind: 'enkrypt_usage_batch',
        v: 1,
        record: { records: Array.from({ length: 33 }, validWrite) },
      }).success
    ).toBe(false);
  });
});

describe('EnkryptUsageQueueMessageSchema', () => {
  test('accepts the version 1 envelope around a valid write', () => {
    const message = { kind: 'enkrypt_usage', v: 1, record: validWrite() };
    expect(EnkryptUsageQueueMessageSchema.parse(message)).toStrictEqual(message);
  });

  test('applies the write defaults to the enveloped record', () => {
    const message = { kind: 'enkrypt_usage', v: 1, record: writeWithout('guardrail') };
    expect(EnkryptUsageQueueMessageSchema.parse(message).record.guardrail).toBe('input');
  });

  test.each([
    ['another kind', { kind: 'exa_usage', v: 1, record: validWrite() }],
    ['another version', { kind: 'enkrypt_usage', v: 2, record: validWrite() }],
    ['a string version', { kind: 'enkrypt_usage', v: '1', record: validWrite() }],
    ['a missing version', { kind: 'enkrypt_usage', record: validWrite() }],
    ['an extra key', { kind: 'enkrypt_usage', v: 1, record: validWrite(), extra: true }],
    ['an invalid record', { kind: 'enkrypt_usage', v: 1, record: writeWith({ id: 'x' }) }],
    ['an unknown record key', { kind: 'enkrypt_usage', v: 1, record: writeWith({ prompt: 'x' }) }],
    ['a missing record', { kind: 'enkrypt_usage', v: 1 }],
    ['a bare record', validWrite()],
  ])('rejects %s', (_label, message) => {
    expect(EnkryptUsageQueueMessageSchema.safeParse(message).success).toBe(false);
  });
});
