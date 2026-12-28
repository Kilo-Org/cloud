import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_DECIDE_METADATA_LENGTH,
  MirrorPayloadSchema,
  type MirrorPayload,
} from '@kilocode/auto-routing-contracts';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import { toUsageRecordWireBody, UsageRecordRequestSchema } from '@kilocode/usage-contracts';
import {
  buildClassifierUsage,
  recordClassifierUsage,
  writeClassifierUsage,
  type ClassifierUsageIdentity,
} from './classifier-usage';
import { stsBinding } from './test-support/sts-bundle';

const payload: MirrorPayload = {
  userId: 'user-1',
  organizationId: null,
  sessionId: 'session-1',
  machineId: 'machine-1',
  clientRequestId: 'client-request-1',
  mode: 'code',
  userAgent: 'test-client',
  bodyBytes: 42,
  input: {
    apiKind: 'chat_completions',
    requestedModel: 'kilo-auto/efficient',
    systemPromptPrefix: 'private system prompt',
    userPromptPrefix: 'private user prompt',
    latestUserPromptPrefix: null,
    messageCount: 1,
    hasTools: false,
    stream: true,
    providerHints: { provider: null, providerOptions: null },
  },
};
const identity: ClassifierUsageIdentity = {
  scope: 'efficient',
  conversationKey: 'conversation-1',
  classifierModel: 'test/classifier',
  contentHash: 'exact-content-hash',
  kind: 'sync',
  requestStart: '1767225600123:10.5',
  requestedModel: 'kilo-auto/efficient',
};
const createdAt = '2026-01-01T00:00:00.000Z';
const costUsd = 0.000013;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('classifier usage route', () => {
  it('records OpenRouter without a region and Vercel with the pinned region', async () => {
    const plain = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    expect(plain.core).toMatchObject({ provider: 'openrouter', inference_provider: null });
    expect(plain.metadata.inference_region).toBeNull();

    const regionalClassifiers = {
      region: 'eu' as const,
      models: { 'test/classifier': { model: 'test/classifier', only: ['vertex'] } },
    };
    const regional = await buildClassifierUsage(
      { ...payload, regionalClassifiers },
      identity,
      costUsd,
      createdAt,
      'vertex'
    );
    expect(regional.core).toMatchObject({
      provider: 'vercel',
      inference_provider: 'vertex',
      cost: 13,
    });
    expect(regional.metadata.inference_region).toBe('eu');
  });
});

describe('classifier usage identity', () => {
  it('produces a stable UUID per call independently of delivery time', async () => {
    const first = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const retry = await buildClassifierUsage(
      payload,
      identity,
      costUsd,
      '2026-01-02T00:00:00.000Z'
    );
    expect(first.core.id).toBe(retry.core.id);
    expect(first.metadata.id).toBe(first.core.id);
    expect(UsageRecordRequestSchema.safeParse(first).success).toBe(true);
  });

  it('is a UUIDv7 stamped with the request start milliseconds', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    expect(usage.core.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(parseInt(usage.core.id.replace(/-/g, '').slice(0, 12), 16)).toBe(1767225600123);
  });

  it.each(['request-start-1', '', ':10', 'abc:10', '-5:10', '10'])(
    'rejects a requestStart without leading epoch milliseconds: %j',
    async requestStart => {
      await expect(
        buildClassifierUsage(payload, { ...identity, requestStart }, costUsd, createdAt)
      ).rejects.toThrow('requestStart');
    }
  );

  it.each([
    { conversationKey: 'conversation-2' },
    { classifierModel: 'other/classifier' },
    { contentHash: 'other-exact-hash' },
    { kind: 'background' as const },
    { kind: 'speculative' as const },
    { requestStart: '1767225600124:10.5' },
    { requestStart: '1767225600123:11.5' },
  ])('separates calls when identity changes: %j', async change => {
    const first = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const other = await buildClassifierUsage(
      payload,
      {
        ...identity,
        ...change,
      },
      costUsd,
      createdAt
    );
    expect(first.core.id).not.toBe(other.core.id);
  });

  it('namespaces usage IDs by decision scope', async () => {
    const efficientUsage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const frontierUsage = await buildClassifierUsage(
      payload,
      {
        ...identity,
        scope: 'frontier',
      },
      costUsd,
      createdAt
    );
    const customUsage = await buildClassifierUsage(
      payload,
      {
        ...identity,
        scope: 'custom:router-1',
      },
      costUsd,
      createdAt
    );
    expect(new Set([efficientUsage.core.id, frontierUsage.core.id, customUsage.core.id]).size).toBe(
      3
    );
    expect(frontierUsage.metadata.id).toBe(frontierUsage.core.id);
  });

  it('bills a custom router call under the custom router model ID', async () => {
    const usage = await buildClassifierUsage(
      payload,
      {
        ...identity,
        scope: 'custom:router-1',
        requestedModel: 'kilo-auto/custom/org/team',
      },
      costUsd,
      createdAt
    );
    expect(usage.core.requested_model).toBe('kilo-auto/custom/org/team');
    expect(usage.metadata.auto_model).toBe('kilo-auto/custom/org/team');
  });

  it('matches classifier billing fields without persisting prompt text or lifecycle identity', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    expect(usage.core).toMatchObject({
      kilo_user_id: payload.userId,
      model: 'auto-routing/classifier',
      requested_model: 'kilo-auto/efficient',
      provider: 'openrouter',
      cost: 13,
      input_tokens: 0,
      output_tokens: 0,
      organization_id: null,
      has_error: false,
    });
    expect(usage.metadata).toMatchObject({
      session_id: payload.sessionId,
      machine_id: payload.machineId,
      mode: payload.mode,
      is_byok: false,
      is_user_byok: false,
      streamed: false,
      has_tools: false,
      api_kind: payload.input.apiKind,
    });
    expect(usage.posthog_distinct_id).toBeNull();
    expect(JSON.stringify(usage)).not.toContain('private');
  });

  it('maps an omitted organization to the same personal payer as the parsed payload', async () => {
    const legacyPayload = { ...payload };
    Reflect.deleteProperty(legacyPayload, 'organizationId');
    const parsedPayload = MirrorPayloadSchema.parse(legacyPayload);
    expect(parsedPayload.organizationId).toBeNull();
    const legacyUsage = await buildClassifierUsage(legacyPayload, identity, costUsd, createdAt);
    const parsedUsage = await buildClassifierUsage(parsedPayload, identity, costUsd, createdAt);
    expect(legacyUsage.core.organization_id).toBeNull();
    expect(legacyUsage).toEqual(parsedUsage);
    expect(legacyUsage.core.cost).toBe(13);
  });

  it('preserves the org payer and strips NUL bytes from client metadata', async () => {
    const organizationId = '00000000-0000-4000-8000-000000000001';
    const usage = await buildClassifierUsage(
      {
        ...payload,
        organizationId,
        sessionId: 'session\u00001',
        machineId: 'machine\u00001',
        userAgent: 'client\u00001',
      },
      identity,
      costUsd,
      createdAt
    );
    expect(usage.core.organization_id).toBe(organizationId);
    expect(usage.metadata).toMatchObject({
      session_id: 'session1',
      machine_id: 'machine1',
      http_user_agent: 'client1',
    });
  });

  it('bounds oversized caller metadata after stripping NUL bytes', async () => {
    const oversized = 'x'.repeat(MAX_DECIDE_METADATA_LENGTH + 100);
    const usage = await buildClassifierUsage(
      {
        ...payload,
        sessionId: `s\u0000${'s'.repeat(MAX_DECIDE_METADATA_LENGTH + 100)}`,
        machineId: `m${oversized}`,
        mode: `c${oversized}`,
        userAgent: `u${oversized}`,
      },
      identity,
      costUsd,
      createdAt
    );
    const bounded = (prefix: string) =>
      `${prefix}${oversized}`.slice(0, MAX_DECIDE_METADATA_LENGTH);
    expect(usage.metadata.session_id).toBe('s'.repeat(MAX_DECIDE_METADATA_LENGTH));
    expect(usage.metadata.machine_id).toBe(bounded('m'));
    expect(usage.metadata.mode).toBe(bounded('c'));
    expect(usage.metadata.http_user_agent).toBe(bounded('u'));
    expect(UsageRecordRequestSchema.safeParse(usage).success).toBe(true);
  });

  it('copies the gateway product and the parent session onto the classifier row', async () => {
    const parsed = MirrorPayloadSchema.parse({
      ...payload,
      feature: 'code-review',
      parentSessionId: 'ses_parent',
    });
    const usage = await buildClassifierUsage(parsed, identity, costUsd, createdAt);
    expect(usage.metadata).toMatchObject({
      feature: 'code-review',
      parent_session_id: 'ses_parent',
      session_id: payload.sessionId,
    });
    // A classifier row never carries the answer's routing fields.
    expect(usage.metadata).toMatchObject({
      task_type: null,
      classification_source: null,
      routing_outcome: null,
      picked_model: null,
    });
  });

  it('leaves product and parent unknown for an older gateway or a malformed value', async () => {
    const legacy = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    expect(legacy.metadata).toMatchObject({ feature: null, parent_session_id: null });

    const parsed = MirrorPayloadSchema.parse({ ...payload, feature: '  ', parentSessionId: 7 });
    expect(parsed.feature).toBeNull();
    expect(parsed.parentSessionId).toBeNull();
    const malformed = await buildClassifierUsage(parsed, identity, costUsd, createdAt);
    expect(malformed.metadata).toMatchObject({ feature: null, parent_session_id: null });
    expect(malformed.core.cost).toBe(13);
  });

  it.each([
    ['an oversized feature', { feature: 'a'.repeat(65) }],
    ['a feature outside the product-name alphabet', { feature: 'Code Review' }],
    ['an oversized parent session', { parentSessionId: 's'.repeat(501) }],
    ['a parent session with a lone surrogate', { parentSessionId: 'ses_\ud800' }],
    ['a parent session with a NUL byte', { parentSessionId: 'ses_\u0000x' }],
  ])('keeps the decision and the bill but drops %s', async (_, attribution) => {
    // Parsing succeeds: the malformed key never rejects the decide payload.
    const parsed = MirrorPayloadSchema.parse({ ...payload, ...attribution });
    const usage = await buildClassifierUsage(parsed, identity, costUsd, createdAt);
    expect(usage.metadata).toMatchObject({ feature: null, parent_session_id: null });
    expect(usage.core.cost).toBe(13);
  });

  it('accepts a parent session at the gateway header bound', async () => {
    const parentSessionId = 's'.repeat(500);
    const parsed = MirrorPayloadSchema.parse({ ...payload, parentSessionId });
    const usage = await buildClassifierUsage(parsed, identity, costUsd, createdAt);
    expect(usage.metadata.parent_session_id).toBe(parentSessionId);
  });
});

describe('classifier usage delivery', () => {
  it.each(['sync', 'background', 'speculative'] as const)(
    'hands off one durable event for a %s call with no dependency on a decide response',
    async kind => {
      const record = vi.fn(async () => {});
      const idFromName = vi.fn((name: string) => name);
      const env = {
        AUTO_ROUTING_DECISION_CACHE: {
          idFromName,
          get: vi.fn(() => ({ recordClassifierUsage: record })),
        },
      } as unknown as Env;
      await recordClassifierUsage(env, payload, { ...identity, kind }, costUsd, createdAt);
      const expected = await buildClassifierUsage(
        payload,
        {
          ...identity,
          kind,
        },
        costUsd,
        createdAt
      );
      expect(record).toHaveBeenCalledExactlyOnceWith(toUsageRecordWireBody(expected));
      expect(idFromName).toHaveBeenCalledExactlyOnceWith(`efficient:${identity.conversationKey}`);
    }
  );

  it('delivers usage through its scope-keyed conversation object', async () => {
    const record = vi.fn(async () => {});
    const idFromName = vi.fn((name: string) => name);
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName,
        get: () => ({ recordClassifierUsage: record }),
      },
    } as unknown as Env;
    await recordClassifierUsage(
      env,
      payload,
      {
        ...identity,
        scope: 'custom:router-1',
      },
      costUsd,
      createdAt
    );
    expect(idFromName).toHaveBeenCalledExactlyOnceWith(
      `custom:router-1:${identity.conversationKey}`
    );
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('logs only the invalid field path and does not reject classifier usage recording', async () => {
    const record = vi.fn(async () => {});
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ recordClassifierUsage: record })),
      },
    } as unknown as Env;
    const warnSpy = vi.mocked(console.warn);
    await expect(
      recordClassifierUsage(
        env,
        {
          ...payload,
          organizationId: 'private-invalid-org-id',
        },
        identity,
        costUsd,
        createdAt
      )
    ).resolves.toBeUndefined();
    expect(record).not.toHaveBeenCalled();
    expect(vi.mocked(env.AUTO_ROUTING_DECISION_CACHE).get.mock.calls).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        event: 'auto_routing_classifier_usage_invalid',
        fieldPath: 'core.organization_id',
      })
    );
  });

  it.each([
    ['retryable', Object.assign(new Error('DO reset'), { retryable: true })],
    [
      'overloaded',
      Object.assign(new Error('DO overloaded'), { retryable: true, overloaded: true }),
    ],
  ])('attempts the usage RPC once when it fails as %s', async (_, error) => {
    const record = vi.fn(async () => {
      throw error;
    });
    const get = vi.fn(() => ({ recordClassifierUsage: record }));
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: (name: string) => name,
        get,
      },
    } as unknown as Env;

    await expect(recordClassifierUsage(env, payload, identity, costUsd, createdAt)).rejects.toBe(
      error
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('posts the usage contract with the internal secret outside production and the local stack', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: { usageId: usage.core.id, createdAt, newMicrodollarsUsed: 13 },
      })
    );
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
        STS: stsBinding({ INTERNAL_API_SECRET: 'test-internal-secret' }),
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      'https://app.kilo.ai/api/internal/usage/record',
      expect.objectContaining({
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-api-key': 'test-internal-secret',
        },
        body: JSON.stringify(toUsageRecordWireBody(usage)),
      })
    );
  });

  it('returns unavailable when the secret cannot be read so the DO retains the event', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    await expect(
      writeClassifierUsage(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
          STS: stsBinding({ INTERNAL_API_SECRET: undefined }),
        },
        usage
      )
    ).resolves.toEqual({ kind: 'unavailable', reason: 'missing_config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))).toEqual({
      event: 'auto_routing_classifier_usage_write_failed',
      usageId: usage.core.id,
      reason: 'missing_config',
      errorName: 'SecretUnavailableError',
      secretReason: 'missing',
      errorCode: 'configuration',
    });
  });

  it.each([
    ['unavailable', 'upstream_unavailable'],
    ['denied', 'denied'],
  ] as const)(
    'classifies a %s secret error as request_failed and logs bounded secret metadata',
    async (secretReason, errorCode) => {
      const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
      const outcome = await writeClassifierUsage(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
          get STS(): never {
            throw new SecretUnavailableError(secretReason);
          },
        },
        usage
      );
      expect(outcome).toEqual({ kind: 'unavailable', reason: 'request_failed' });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))).toEqual({
        event: 'auto_routing_classifier_usage_write_failed',
        usageId: usage.core.id,
        reason: 'request_failed',
        errorName: 'SecretUnavailableError',
        secretReason,
        errorCode,
      });
    }
  );

  it('classifies a not_granted secret error as missing_config', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
        STS: stsBinding({ OTHER_SECRET: 'value' }),
      },
      usage
    );
    expect(outcome).toEqual({ kind: 'unavailable', reason: 'missing_config' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))).toEqual({
      event: 'auto_routing_classifier_usage_write_failed',
      usageId: usage.core.id,
      reason: 'missing_config',
      errorName: 'SecretUnavailableError',
      secretReason: 'not_granted',
      errorCode: 'configuration',
    });
  });

  it('logs only the error name for an unexpected error and never its message', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        get KILO_WEB_API_BASE_URL(): never {
          throw new Error('https://synthetic-host.invalid/?token=synthetic-secret-token');
        },
      },
      usage
    );
    expect(outcome).toEqual({ kind: 'unavailable', reason: 'request_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(console.warn).mock.calls[0]?.[0]).not.toContain('synthetic-secret-token');
    expect(JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))).toEqual({
      event: 'auto_routing_classifier_usage_write_failed',
      usageId: usage.core.id,
      reason: 'request_failed',
      errorName: 'Error',
    });
  });

  it('logs the name of a cross-realm non-Error throw and classifies it as request_failed', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        get KILO_WEB_API_BASE_URL(): never {
          throw { name: 'DOMException' };
        },
      },
      usage
    );
    expect(outcome).toEqual({ kind: 'unavailable', reason: 'request_failed' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(String(vi.mocked(console.warn).mock.calls[0]?.[0]))).toEqual({
      event: 'auto_routing_classifier_usage_write_failed',
      usageId: usage.core.id,
      reason: 'request_failed',
      errorName: 'DOMException',
    });
  });

  it('presents a web:usage.classifier.record STS token on the local stack, never the secret', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: { usageId: usage.core.id, createdAt, newMicrodollarsUsed: 13 },
      })
    );
    const readBundle = vi.fn();
    const minted: unknown[] = [];
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
        STS_ISSUER: LOCAL_STS_ISSUER,
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-classifier-token',
                jti: 'jti-classifier',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    const headers = fetchMock.mock.calls[0]?.[1]?.headers;
    expect(headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer sts-classifier-token',
    });
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      {
        tokens: [{ audience: 'web', scope: 'web:usage.classifier.record' }],
      },
    ]);
  });

  it('mints the classifier token in production', async () => {
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: { usageId: usage.core.id, createdAt, newMicrodollarsUsed: 13 },
      })
    );
    const readBundle = vi.fn();
    const minted: unknown[] = [];
    const outcome = await writeClassifierUsage(
      {
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
        KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
        STS_ENVIRONMENT: 'production',
        STS: {
          getBundle: readBundle,
          async mintTokens(request) {
            minted.push(request);
            return {
              status: 'ok',
              tokens: request.tokens.map(({ audience, scope }) => ({
                status: 'issued',
                audience,
                scope,
                token: 'sts-classifier-token',
                jti: 'jti-classifier',
                expiresAt: Math.floor(Date.now() / 1000) + 300,
              })),
            };
          },
        },
      },
      usage
    );
    expect(outcome.kind).toBe('recorded');
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer sts-classifier-token',
    });
    expect(readBundle).not.toHaveBeenCalled();
    expect(minted).toEqual([
      {
        tokens: [{ audience: 'web', scope: 'web:usage.classifier.record' }],
      },
    ]);
  });

  it('returns unavailable without a request when production has no STS binding', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const usage = await buildClassifierUsage(payload, identity, costUsd, createdAt);
    await expect(
      writeClassifierUsage(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          KILO_WEB_API_BASE_URL: 'https://app.kilo.ai' as Env['KILO_WEB_API_BASE_URL'],
          STS_ENVIRONMENT: 'production',
        },
        usage
      )
    ).resolves.toEqual({ kind: 'unavailable', reason: 'missing_config' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
