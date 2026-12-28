import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClassifierOutput } from '@kilocode/auto-routing-contracts/classifier';
import {
  AutoRoutingDecisionCacheDO,
  clearClassificationHotCache,
  getHotCachedClassification,
  putCachedClassification,
  putConversationState,
  putStickyDecision,
  readConversationState,
} from './decision-cache';
import { customRouterDecisionScope, decisionCacheObjectName } from './decision-cache-scope';
import { MirrorPayloadSchema } from '@kilocode/auto-routing-contracts';
import { toUsageRecordWireBody } from '@kilocode/usage-contracts';
import { buildClassifierUsage, recordClassifierUsage } from './classifier-usage';
import { doCapability, type DoCapabilityEnv } from './do-capability';
import { readAutoRoutingSecret } from './secrets';
import { stsBinding } from './test-support/sts-bundle';

const fetchMock = vi.fn<typeof fetch>();
const realSetImmediate = globalThis.setImmediate;
const writerEnv = {
  STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
  KILO_WEB_API_BASE_URL: 'https://web.example.test',
  STS: stsBinding({ INTERNAL_API_SECRET: 'test-secret' }),
};

async function warmWriterSecrets() {
  await readAutoRoutingSecret(writerEnv, 'INTERNAL_API_SECRET');
}

function putBatchSize(arg: string | Record<string, unknown>): number {
  return typeof arg === 'string' ? 1 : Object.keys(arg).length;
}

const usagePayload = {
  userId: 'user-1',
  organizationId: null,
  sessionId: 'session-1',
  machineId: null,
  clientRequestId: null,
  mode: null,
  userAgent: null,
  bodyBytes: 10,
  input: {
    apiKind: 'chat_completions',
    requestedModel: 'kilo-auto/efficient',
    systemPromptPrefix: null,
    userPromptPrefix: 'Test request',
    latestUserPromptPrefix: null,
    messageCount: 1,
    hasTools: false,
    stream: false,
    providerHints: { provider: null, providerOptions: null },
  },
};

async function classifierUsage(index = 0) {
  return buildClassifierUsage(
    MirrorPayloadSchema.parse(usagePayload),
    {
      scope: 'efficient',
      conversationKey: 'conversation-1',
      classifierModel: 'test/classifier',
      contentHash: index === 0 ? 'hash' : `hash-${index}`,
      kind: 'sync',
      requestStart: `${1767225600123 + index}:10`,
      requestedModel: 'kilo-auto/efficient',
    },
    0.000013,
    new Date().toISOString()
  );
}

const classification = {
  taskType: 'implementation',
  subtaskType: 'feature_development',
  contextComplexity: 'medium',
  reasoningComplexity: 'medium',
  riskLevel: 'low',
  executionMode: 'code_change',
  requiresTools: true,
  confidence: 0.82,
} satisfies ClassifierOutput;

function createFakeStorage() {
  const entries = new Map<string, unknown>();
  let alarm: number | null = null;

  return {
    entries,
    getAlarm: vi.fn(async () => alarm),
    setAlarm: vi.fn(async (time: number) => {
      alarm = time;
    }),
    deleteAlarm: vi.fn(async () => {
      alarm = null;
    }),
    clearAlarmForTest: () => {
      alarm = null;
    },
    get: vi.fn(async (key: string | string[]) => {
      if (Array.isArray(key)) {
        return new Map(key.filter(k => entries.has(k)).map(k => [k, entries.get(k)]));
      }
      return entries.get(key);
    }),
    put: vi.fn(async (key: string | Record<string, unknown>, value?: unknown) => {
      if (typeof key === 'string') entries.set(key, value);
      else {
        for (const [entryKey, entryValue] of Object.entries(key)) {
          entries.set(entryKey, entryValue);
        }
      }
    }),
    delete: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        entries.delete(key);
      }
    }),
    deleteAll: vi.fn(async () => {
      entries.clear();
    }),
    list: vi.fn(async (options?: { limit?: number; startAfter?: string }) => {
      const sorted = ([...entries] as Array<[string, unknown]>).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      );
      let start = 0;
      if (options?.startAfter !== undefined) {
        while (start < sorted.length && sorted[start][0] <= options.startAfter) start += 1;
      }
      // Storage returns at most one bounded page per list() call.
      const limit = Math.min(options?.limit ?? 128, 128);
      return new Map(sorted.slice(start, start + limit));
    }),
  };
}

function createCacheDO(capabilityEnv?: DoCapabilityEnv) {
  const storage = createFakeStorage();
  const background: Promise<unknown>[] = [];
  const cacheDO = new AutoRoutingDecisionCacheDO(
    {
      storage,
      id: 'efficient:conversation-1',
      waitUntil: (promise: Promise<unknown>) => {
        background.push(promise);
      },
    } as unknown as DurableObjectState,
    // The fixture supplies only the writer bindings this Durable Object uses.
    (capabilityEnv ? { ...writerEnv, ...capabilityEnv } : writerEnv) as unknown as Env
  );
  const runAlarm = cacheDO.alarm.bind(cacheDO);
  // Match the Workers runtime, which clears the firing alarm before invoking alarm().
  cacheDO.alarm = async () => {
    storage.clearAlarmForTest();
    await runAlarm();
  };
  async function drainBackground() {
    while (background.length > 0) {
      await Promise.all(background.splice(0));
    }
  }
  return { cacheDO, storage, drainBackground };
}

function createCacheEnv() {
  const { cacheDO, storage, drainBackground } = createCacheDO();
  let inputGate = Promise.resolve();
  // Node's DurableObject stub has no input gates; serialize storage-only RPCs as the runtime does.
  function invoke<T>(call: () => Promise<T>): Promise<T> {
    const result = inputGate.then(call);
    inputGate = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  const readRpc = vi.fn((key: string) => invoke(() => cacheDO.readConversationState(key)));
  const putConversationStateRpc = vi.fn(
    (
      key: string,
      value: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[1],
      sticky: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[2],
      generation: number,
      usageOrCapability?: Parameters<AutoRoutingDecisionCacheDO['putConversationState']>[4],
      capability?: string
    ) =>
      invoke(() =>
        cacheDO.putConversationState(key, value, sticky, generation, usageOrCapability, capability)
      )
  );
  const stub = {
    readConversationState: readRpc,
    putStickyDecision: (
      value: Parameters<AutoRoutingDecisionCacheDO['putStickyDecision']>[0],
      generation: number
    ) => invoke(() => cacheDO.putStickyDecision(value, generation)),
    putEntry: (key: string, value: Parameters<AutoRoutingDecisionCacheDO['putEntry']>[1]) =>
      invoke(() => cacheDO.putEntry(key, value)),
    putConversationState: putConversationStateRpc,
  };
  const env = {
    AUTO_ROUTING_DECISION_CACHE: {
      idFromName: (name: string) => name,
      get: () => stub,
    },
  } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;
  const readState = () => readConversationState(env, 'conversation-1', 'hash', 'model');
  return { env, cacheDO, storage, readRpc, putConversationStateRpc, readState, drainBackground };
}

beforeEach(() => {
  clearClassificationHotCache();
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-06-11T12:00:00Z'));
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('AutoRoutingDecisionCacheDO', () => {
  it('reads classification and sticky in one storage batch', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:hash', classification);
    await cacheDO.putEntry('sticky', { model: 'mid/chat', variant: null, routeKey: null });
    storage.get.mockClear();
    storage.put.mockClear();
    storage.delete.mockClear();

    const state = await cacheDO.readConversationState('model:hash');

    expect(state.classification?.value).toEqual(classification);
    expect(state.sticky).toEqual({ model: 'mid/chat', variant: null, routeKey: null });
    expect(storage.get).toHaveBeenCalledExactlyOnceWith(['model:hash', 'sticky']);
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('returns the same state for repeated reads of empty storage', async () => {
    const { cacheDO, storage } = createCacheDO();
    const expected = { classification: null, sticky: null };
    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual(expected);
    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual(expected);
    expect(storage.get).toHaveBeenCalledTimes(2);
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('returns the same state for repeated reads of populated storage', async () => {
    const { cacheDO, storage } = createCacheDO();
    const sticky = {
      model: 'mid/chat',
      variant: 'thinking',
      routeKey: 'implementation/code_generation',
    };
    await cacheDO.putEntry('model:hash', classification);
    await cacheDO.putEntry('sticky', sticky);
    storage.put.mockClear();

    const expected = {
      classification: { value: classification, storedAt: Date.now() },
      sticky,
    };
    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual(expected);
    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual(expected);
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('expires cached decisions after the cache TTL', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:hash', classification);
    await cacheDO.putEntry('sticky', { model: 'mid/chat', variant: null, routeKey: null });

    vi.advanceTimersByTime(31 * 60 * 1000);

    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual({
      classification: null,
      sticky: null,
    });
    expect([...storage.entries.keys()]).toEqual(['model:hash', 'sticky']);
  });

  it('ignores expired entries without writing or dropping fresh sticky state', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:hash', classification);
    vi.advanceTimersByTime(29 * 60 * 1000);
    await cacheDO.putEntry('sticky', { model: 'mid/chat', variant: null, routeKey: null });
    vi.advanceTimersByTime(2 * 60 * 1000);

    await expect(cacheDO.readConversationState('model:hash')).resolves.toEqual({
      classification: null,
      sticky: { model: 'mid/chat', variant: null, routeKey: null },
    });
    expect([...storage.entries.keys()]).toEqual(['model:hash', 'sticky']);
  });

  it('schedules a sweep alarm only when none is pending', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:old', classification);
    const firstAlarm = await storage.getAlarm();
    expect(firstAlarm).not.toBeNull();

    vi.advanceTimersByTime(60 * 1000);
    await cacheDO.putEntry('model:hash', classification);
    await expect(storage.getAlarm()).resolves.toBe(firstAlarm);
  });

  it('sweeps expired entries and reschedules while live entries remain', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:old', classification);
    vi.advanceTimersByTime(31 * 60 * 1000);
    await cacheDO.putEntry('model:fresh', classification);

    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.list).toHaveBeenCalledTimes(1);
    expect([...storage.entries.keys()]).toEqual(['model:fresh']);
    await expect(storage.getAlarm()).resolves.not.toBeNull();
  });

  it('stops rescheduling once the sweep leaves no entries', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:old', classification);
    vi.advanceTimersByTime(31 * 60 * 1000);

    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.entries.size).toBe(0);
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('reclaims storage with one deleteAll when every entry expired', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:old', classification);
    vi.advanceTimersByTime(31 * 60 * 1000);
    storage.delete.mockClear();
    storage.list.mockClear();

    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(storage.delete).not.toHaveBeenCalled();
    expect(storage.list).toHaveBeenCalledTimes(1);
    expect(storage.entries.size).toBe(0);
  });

  it('reclaims storage when an alarm fires on an already-empty object', async () => {
    const { cacheDO, storage } = createCacheDO();
    storage.clearAlarmForTest();

    await cacheDO.alarm();

    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('preserves unrecognized entries without calling deleteAll', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:old', classification);
    storage.entries.set('unknown', { value: classification });
    vi.advanceTimersByTime(31 * 60 * 1000);
    storage.clearAlarmForTest();

    await cacheDO.alarm();

    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect([...storage.entries.keys()]).toEqual(['unknown']);
  });

  it('paginates the alarm sweep across all storage pages before reclaiming or scheduling', async () => {
    const { cacheDO, storage } = createCacheDO();
    const now = Date.now();
    const expiredAt = now - 31 * 60 * 1000;
    for (let index = 0; index < 128; index += 1) {
      storage.entries.set(`a-${String(index).padStart(3, '0')}`, {
        value: classification,
        storedAt: expiredAt,
      });
    }
    const usage = await classifierUsage();
    const usageKey = `usage:${usage.core.id}`;
    const retryAt = now + 40 * 60 * 1000;
    storage.entries.set(usageKey, {
      usage,
      attempts: 1,
      firstAttemptAt: now,
      nextAttemptAt: retryAt,
    });
    storage.entries.set('z-expired', { value: classification, storedAt: expiredAt });
    storage.entries.set('z-live', { value: classification, storedAt: now });
    storage.entries.set('zz-unrecognized', { value: classification });
    storage.clearAlarmForTest();
    storage.list.mockClear();
    storage.delete.mockClear();

    await cacheDO.alarm();

    expect(storage.list).toHaveBeenCalledTimes(2);
    expect(storage.list).toHaveBeenNthCalledWith(1, { limit: 128 });
    expect(storage.list).toHaveBeenNthCalledWith(2, {
      startAfter: 'a-127',
      limit: 128,
    });
    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect(storage.delete).toHaveBeenCalledTimes(2);
    expect(
      storage.delete.mock.calls.map(([keys]) => (Array.isArray(keys) ? keys.length : 1))
    ).toEqual([128, 1]);
    expect(storage.entries.has('a-000')).toBe(false);
    expect(storage.entries.has('z-expired')).toBe(false);
    expect(storage.entries.has('z-live')).toBe(true);
    expect(storage.entries.has(usageKey)).toBe(true);
    expect(storage.entries.has('zz-unrecognized')).toBe(true);
    await expect(storage.getAlarm()).resolves.toBe(now + 30 * 60 * 1000);
  });
});

describe('AutoRoutingDecisionCacheDO caller proof', () => {
  const keyed = { AUTO_ROUTING_DO_CAPABILITY_SECRET: 'synthetic-do-capability-key-current-01' };
  const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };

  it('refuses every RPC that carries no proof and writes nothing', async () => {
    const { cacheDO, storage } = createCacheDO(keyed);
    const refused = 'capability refused';

    await expect(cacheDO.readConversationState('key')).rejects.toThrow(refused);
    await expect(cacheDO.putEntry('key', classification)).rejects.toThrow(refused);
    await expect(cacheDO.putStickyDecision(sticky, 1)).rejects.toThrow(refused);
    await expect(
      cacheDO.putConversationState('key', classification, sticky, 1, 'A'.repeat(43))
    ).rejects.toThrow(refused);
    await expect(
      cacheDO.recordClassifierUsage(toUsageRecordWireBody(await classifierUsage()))
    ).rejects.toThrow(refused);

    expect(storage.put).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('admits the legacy trailing capability argument without touching usage', async () => {
    const { cacheDO, storage } = createCacheDO(keyed);
    const id = { toString: () => 'efficient:conversation-1' } as unknown as DurableObjectId;
    const capability = await doCapability(
      keyed,
      'AutoRoutingDecisionCacheDO',
      'putConversationState',
      id
    );

    await expect(
      cacheDO.putConversationState('key', classification, sticky, 1, ...capability)
    ).resolves.toBe(false);

    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledWith({
      key: { value: classification, storedAt: Date.now() },
      sticky: { value: sticky, storedAt: Date.now(), stickyGeneration: 1 },
    });
  });

  it('admits the reads, writes and usage records this Worker makes', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO(keyed);
    const env = {
      ...keyed,
      AUTO_ROUTING_DECISION_CACHE: { idFromName: (name: string) => name, get: () => cacheDO },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE' | 'KILO_WEB_API_BASE_URL'>;

    await putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 1);
    await expect(readConversationState(env, 'conversation-1', 'hash', 'model')).resolves.toEqual({
      classification,
      sticky,
    });

    fetchMock.mockResolvedValue(new Response(null, { status: 503 }));
    await recordClassifierUsage(
      env,
      MirrorPayloadSchema.parse(usagePayload),
      {
        scope: 'efficient',
        conversationKey: 'conversation-1',
        classifierModel: 'test/classifier',
        contentHash: 'hash',
        kind: 'sync',
        requestStart: '1767225600123:10',
        requestedModel: 'kilo-auto/efficient',
      },
      0.000013,
      new Date().toISOString()
    );
    await drainBackground();
    expect([...storage.entries.keys()].filter(key => key.startsWith('usage:'))).toHaveLength(1);
  });
});

describe('classifier usage retries', () => {
  it('resolves while usage delivery is pending and completes delivery via waitUntil', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const key = `usage:${usage.core.id}`;
    await warmWriterSecrets();
    const fetchStarted = Promise.withResolvers<void>();
    const fetchRelease = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => {
      fetchStarted.resolve();
      return fetchRelease.promise;
    });

    const recording = cacheDO.recordClassifierUsage(usage);
    const outcome = await Promise.race([
      recording.then(() => 'recorded'),
      fetchStarted.promise.then(
        () => new Promise<string>(resolve => realSetImmediate(() => resolve('pending')))
      ),
    ]);

    expect(outcome).toBe('recorded');
    expect(storage.entries.get(key)).toMatchObject({
      usage: toUsageRecordWireBody(usage),
      attempts: 0,
      nextAttemptAt: Date.now() + 160_000,
    });
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 160_000);

    fetchRelease.resolve(
      Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      })
    );
    await drainBackground();
    expect(storage.entries.has(key)).toBe(false);
  });

  it('logs background delivery storage failures without rejecting and keeps the alarm armed', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const key = `usage:${usage.core.id}`;
    await warmWriterSecrets();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValueOnce(Response.json({ status: 'not_recorded', result: null }));
    const persist = storage.put.getMockImplementation();
    let puts = 0;
    storage.put.mockImplementation(async (putKey, putValue) => {
      puts += 1;
      if (puts === 2) throw new Error('storage unavailable');
      await persist?.(putKey, putValue);
    });

    await cacheDO.recordClassifierUsage(usage);
    await expect(drainBackground()).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"auto_routing_classifier_usage_delivery_failed"')
    );
    expect(storage.entries.get(key)).toMatchObject({
      usage: toUsageRecordWireBody(usage),
      attempts: 0,
      nextAttemptAt: Date.now() + 160_000,
    });
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 160_000);
  });

  it('persists before delivery and retries failures with the same event until recorded', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const key = `usage:${usage.core.id}`;
    fetchMock.mockRejectedValueOnce(new Error('connection lost'));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    expect(storage.put.mock.calls[0]).toEqual([
      key,
      expect.objectContaining({ usage: toUsageRecordWireBody(usage) }),
    ]);
    expect(storage.put.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]
    );
    expect(storage.entries.get(key)).toMatchObject({ usage, attempts: 1 });
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 1000);

    fetchMock.mockResolvedValueOnce(Response.json({ status: 'not_recorded', result: null }));
    vi.advanceTimersByTime(1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(storage.entries.get(key)).toEqual(
      expect.objectContaining({ usage: toUsageRecordWireBody(usage), attempts: 2 })
    );
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 2000);

    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      })
    );
    vi.advanceTimersByTime(2000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(storage.entries.has(key)).toBe(false);
    await expect(storage.getAlarm()).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      const body = init?.body;
      if (typeof body !== 'string') throw new Error('Expected serialized usage body');
      expect(JSON.parse(body)).toEqual(toUsageRecordWireBody(usage));
    }
  });

  it('accepts duplicate acknowledgement after a lost recorded response and stops retries', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    fetchMock.mockRejectedValueOnce(new Error('response lost after commit'));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'duplicate',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: null,
        },
      })
    );
    vi.advanceTimersByTime(1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(storage.entries.has(`usage:${usage.core.id}`)).toBe(false);
    vi.advanceTimersByTime(60 * 60 * 1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('multiplexes retries and TTL sweeps without expiring usage events', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    await cacheDO.putEntry('model:hash', classification);
    const sweepAt = Date.now() + 30 * 60 * 1000;
    const usage = await classifierUsage();
    fetchMock.mockResolvedValue(Response.json({ status: 'not_recorded', result: null }));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 1000);

    const key = `usage:${usage.core.id}`;
    const retryAt = Date.now() + 40 * 60 * 1000;
    storage.entries.set(key, {
      usage,
      attempts: 1,
      firstAttemptAt: Date.now(),
      nextAttemptAt: retryAt,
    });
    storage.clearAlarmForTest();
    vi.setSystemTime(sweepAt);
    await cacheDO.alarm();
    expect(storage.entries.has('model:hash')).toBe(false);
    expect(storage.entries.has(key)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(storage.getAlarm()).resolves.toBe(retryAt);

    vi.setSystemTime(retryAt);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(storage.entries.get(key)).toMatchObject({ attempts: 2, usage });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(storage.getAlarm()).resolves.toBe(retryAt + 2000);
  });

  it('preserves an earlier alarm armed while a usage retry is in flight', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('model:fresh', classification);
    const usage = await classifierUsage();
    const key = `usage:${usage.core.id}`;
    const earlier = Date.now() + 500;
    storage.entries.set(key, {
      usage,
      attempts: 1,
      firstAttemptAt: Date.now(),
      nextAttemptAt: Date.now() - 1,
    });
    storage.clearAlarmForTest();
    fetchMock.mockImplementation(async () => {
      // A concurrent write arms an earlier wake while the retry waits on the writer.
      storage.clearAlarmForTest();
      await storage.setAlarm(earlier);
      return Response.json({ status: 'not_recorded', result: null });
    });

    await cacheDO.alarm();

    await expect(storage.getAlarm()).resolves.toBe(earlier);
  });

  it('reschedules consecutive fired alarms and preserves the later TTL sweep', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    await cacheDO.putEntry('model:hash', classification);
    const sweepAt = Date.now() + 30 * 60 * 1000;
    const usage = await classifierUsage();
    fetchMock.mockImplementation(async () =>
      Response.json({ status: 'not_recorded', result: null })
    );
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();

    vi.advanceTimersByTime(1000);
    await expect(storage.getAlarm()).resolves.toBe(Date.now());
    await cacheDO.alarm();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(storage.getAlarm()).resolves.toBe(Date.now() + 2000);

    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      })
    );
    vi.advanceTimersByTime(2000);
    await expect(storage.getAlarm()).resolves.toBe(Date.now());
    await cacheDO.alarm();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(storage.entries.has(`usage:${usage.core.id}`)).toBe(false);
    expect(storage.entries.has('model:hash')).toBe(true);
    await expect(storage.getAlarm()).resolves.toBe(sweepAt);

    vi.setSystemTime(sweepAt);
    await cacheDO.alarm();
    expect(storage.entries.size).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('logs and removes writes still unavailable at the retry horizon', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(Response.json({ status: 'not_recorded', result: null }));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();
    expect(storage.entries.has(`usage:${usage.core.id}`)).toBe(false);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('"event":"auto_routing_classifier_usage_dropped"')
    );
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('reclaims storage after the last due usage retry succeeds', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    fetchMock.mockRejectedValueOnce(new Error('connection lost'));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      })
    );
    vi.advanceTimersByTime(1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.entries.size).toBe(0);
    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('reclaims storage after a usage retry reaches the retention horizon', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(Response.json({ status: 'not_recorded', result: null }));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.entries.size).toBe(0);
    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('clears a stale alarm before reclaiming after a usage retry finishes', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    fetchMock.mockRejectedValueOnce(new Error('connection lost'));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    fetchMock.mockImplementationOnce(async () => {
      await storage.setAlarm(Date.now() + 500);
      return Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      });
    });
    vi.advanceTimersByTime(1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
    expect(storage.deleteAlarm).toHaveBeenCalledTimes(1);
    await expect(storage.getAlarm()).resolves.toBeNull();
  });

  it('preserves concurrent writes that land while a usage retry awaits I/O', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    fetchMock.mockRejectedValueOnce(new Error('connection lost'));
    await cacheDO.recordClassifierUsage(usage);
    await drainBackground();
    const concurrentAlarm = Date.now() + 500;
    fetchMock.mockImplementationOnce(async () => {
      storage.entries.set('model:concurrent', { value: classification, storedAt: Date.now() });
      await storage.setAlarm(concurrentAlarm);
      return Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      });
    });
    vi.advanceTimersByTime(1000);
    storage.clearAlarmForTest();
    await cacheDO.alarm();

    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect(storage.entries.has('model:concurrent')).toBe(true);
    await expect(storage.getAlarm()).resolves.toBe(concurrentAlarm);
  });

  it('leases each wave before delivery with bounded concurrency', async () => {
    const { cacheDO, storage } = createCacheDO();
    const now = Date.now();
    const usages = await Promise.all(
      Array.from({ length: 13 }, (_, index) => classifierUsage(index))
    );
    const entries = usages
      .map(usage => ({ usage, key: `usage:${usage.core.id}` }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    for (const { usage, key } of entries) {
      storage.entries.set(key, {
        usage,
        attempts: 1,
        firstAttemptAt: now,
        nextAttemptAt: now - 1,
      });
    }
    const succeededByUsageId = new Map(
      entries.slice(0, 8).map(({ usage }) => [usage.core.id, usage])
    );
    let inFlight = 0;
    let maxInFlight = 0;
    fetchMock.mockImplementation(async (_input, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      const usageId = body?.core?.id as string;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>(resolve => realSetImmediate(resolve));
      inFlight -= 1;
      const succeededUsage = succeededByUsageId.get(usageId);
      if (!succeededUsage) return Response.json({ status: 'not_recorded', result: null });
      return Response.json({
        status: 'recorded',
        result: {
          usageId,
          createdAt: succeededUsage.core.created_at,
          newMicrodollarsUsed: succeededUsage.core.cost,
        },
      });
    });
    await warmWriterSecrets();
    storage.clearAlarmForTest();
    storage.put.mockClear();
    storage.delete.mockClear();
    storage.getAlarm.mockClear();
    storage.setAlarm.mockClear();
    storage.deleteAll.mockClear();

    await cacheDO.alarm();

    expect(maxInFlight).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(13);
    expect(storage.put.mock.calls.map(([arg]) => putBatchSize(arg))).toEqual([6, 6, 4, 1, 1]);
    expect(
      storage.delete.mock.calls.map(([keys]) => (Array.isArray(keys) ? keys.length : 1))
    ).toEqual([6, 2]);
    const waves = [entries.slice(0, 6), entries.slice(6, 12), entries.slice(12)];
    const leaseCalls = [0, 1, 3];
    for (let index = 0; index < waves.length; index += 1) {
      expect(storage.put.mock.calls[leaseCalls[index]]?.[0]).toEqual(
        Object.fromEntries(
          waves[index].map(({ key, usage }) => [
            key,
            expect.objectContaining({
              usage: toUsageRecordWireBody(usage),
              nextAttemptAt: now + 160_000,
            }),
          ])
        )
      );
    }
    expect(storage.getAlarm).toHaveBeenCalledTimes(1);
    expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect([...storage.entries.keys()].sort()).toEqual(
      entries
        .slice(8)
        .map(({ key }) => key)
        .sort()
    );
    for (const { key, usage } of entries.slice(8)) {
      expect(storage.entries.get(key)).toEqual(
        expect.objectContaining({
          usage: toUsageRecordWireBody(usage),
          attempts: 2,
          nextAttemptAt: now + 2000,
        })
      );
    }
    await expect(storage.getAlarm()).resolves.toBe(now + 2000);
  });

  it('drains due usage sets larger than a storage batch in per-wave leases', async () => {
    const { cacheDO, storage } = createCacheDO();
    const now = Date.now();
    const usages = await Promise.all(
      Array.from({ length: 130 }, (_, index) => classifierUsage(index))
    );
    for (const usage of usages) {
      storage.entries.set(`usage:${usage.core.id}`, {
        usage,
        attempts: 0,
        firstAttemptAt: now,
        nextAttemptAt: now - 1,
      });
    }
    fetchMock.mockImplementation(async () =>
      Response.json({ status: 'not_recorded', result: null })
    );
    await warmWriterSecrets();
    storage.clearAlarmForTest();
    storage.put.mockClear();
    storage.delete.mockClear();
    storage.getAlarm.mockClear();
    storage.setAlarm.mockClear();
    storage.deleteAll.mockClear();

    await cacheDO.alarm();

    const batchSizes = storage.put.mock.calls.map(([arg]) => putBatchSize(arg));
    expect(batchSizes).toHaveLength(44);
    expect(batchSizes.filter(size => size === 6)).toHaveLength(42);
    expect(batchSizes.slice(-2)).toEqual([4, 4]);
    expect(batchSizes.every(size => size <= 6)).toBe(true);
    expect(storage.put.mock.calls.every(([arg]) => typeof arg !== 'string')).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(130);
    expect(storage.entries.size).toBe(130);
    for (const usage of usages) {
      expect(storage.entries.get(`usage:${usage.core.id}`)).toEqual(
        expect.objectContaining({ attempts: 1, nextAttemptAt: now + 1000 })
      );
    }
    await expect(storage.getAlarm()).resolves.toBe(now + 1000);
  });

  it('leaves unattempted waves due when an alarm fails mid-drain', async () => {
    const { cacheDO, storage } = createCacheDO();
    const now = Date.now();
    const usages = await Promise.all(
      Array.from({ length: 7 }, (_, index) => classifierUsage(index))
    );
    const entries = usages
      .map(usage => ({ usage, key: `usage:${usage.core.id}` }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    for (const { usage, key } of entries) {
      storage.entries.set(key, {
        usage,
        attempts: 0,
        firstAttemptAt: now,
        nextAttemptAt: now - 1,
      });
    }
    fetchMock.mockImplementation(async () =>
      Response.json({ status: 'not_recorded', result: null })
    );
    await warmWriterSecrets();
    storage.clearAlarmForTest();
    const persist = storage.put.getMockImplementation();
    let putCount = 0;
    storage.put.mockImplementation(async (key, value) => {
      putCount += 1;
      if (putCount === 2) throw new Error('alarm evicted');
      await persist?.(key, value);
    });

    await expect(cacheDO.alarm()).rejects.toThrow('alarm evicted');

    expect(storage.entries.get(entries[0].key)).toEqual(
      expect.objectContaining({
        usage: toUsageRecordWireBody(entries[0].usage),
        nextAttemptAt: now + 160_000,
      })
    );
    expect(storage.entries.get(entries[6].key)).toEqual(
      expect.objectContaining({ nextAttemptAt: now - 1 })
    );
    await expect(storage.getAlarm()).resolves.toBeNull();
  });
});

describe('decision cache scope', () => {
  it('builds one scope-qualified conversation object name for platform and custom scopes', () => {
    expect(decisionCacheObjectName('efficient', 'conversation-1')).toBe('efficient:conversation-1');
    expect(decisionCacheObjectName(customRouterDecisionScope('router-1'), 'conversation-1')).toBe(
      'custom:router-1:conversation-1'
    );
  });
});

describe('conversation state', () => {
  it('rejects older sticky writes without dropping their classification', async () => {
    const { env, readState } = createCacheEnv();
    const older = Date.now();
    vi.advanceTimersByTime(1);
    const newer = Date.now();
    await putStickyDecision(env, 'conversation-1', 'new/chat', null, 'new/route', newer);
    await putStickyDecision(env, 'conversation-1', 'old/chat', null, 'old/route', older);
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    const state = await readState();
    expect(state.sticky?.model).toBe('new/chat');
    expect(state.classification).toEqual(classification);
  });

  it('accepts the last sticky write when request start times are equal', async () => {
    const { env, readState } = createCacheEnv();
    const generation = Date.now();
    await putStickyDecision(env, 'conversation-1', 'first/chat', null, 'first/route', generation);
    await putStickyDecision(env, 'conversation-1', 'last/chat', null, 'last/route', generation);
    expect((await readState()).sticky?.model).toBe('last/chat');
  });

  it('does not write when reading a conversation', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.readConversationState('model:hash');
    expect(storage.put).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
  });

  it('makes exactly one RPC on each cold and hot read', async () => {
    const { cacheDO, readRpc, readState } = createCacheEnv();
    await cacheDO.putEntry('efficient:model:hash', classification);

    expect((await readState()).classification).toEqual(classification);
    expect(readRpc).toHaveBeenCalledTimes(1);
    expect((await readState()).classification).toEqual(classification);
    expect(readRpc).toHaveBeenCalledTimes(2);
  });

  it('serves a hot classification while reading the latest sticky from storage', async () => {
    const { env, storage, readState } = createCacheEnv();
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    await putStickyDecision(
      env,
      'conversation-1',
      'mid/chat',
      'thinking',
      'implementation/code_generation',
      1
    );
    storage.entries.delete('efficient:model:hash');

    expect(await readState()).toEqual({
      classification,
      sticky: {
        model: 'mid/chat',
        variant: 'thinking',
        routeKey: 'implementation/code_generation',
      },
    });

    await putStickyDecision(
      env,
      'conversation-1',
      'other/chat',
      null,
      'implementation/code_generation',
      2
    );
    expect((await readState()).sticky?.model).toBe('other/chat');
  });

  it('reuses content-addressed classifications across conversations but not sticky state', async () => {
    const first = createCacheEnv();
    const second = createCacheEnv();
    await putCachedClassification(first.env, 'conversation-1', 'hash', 'model', classification);
    await putStickyDecision(
      first.env,
      'conversation-1',
      'mid/chat',
      null,
      'implementation/code_generation',
      1
    );

    const state = await readConversationState(second.env, 'conversation-2', 'hash', 'model');

    expect(state).toEqual({ classification, sticky: null });
    expect(second.readRpc).toHaveBeenCalledTimes(1);
  });

  it('isolates sticky and classification state by router, defaulting to efficient', async () => {
    const efficient = createCacheDO();
    const frontier = createCacheDO();
    const idFromName = vi.fn((name: string) => name);
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName,
        get: (name: string) =>
          name.startsWith('frontier:') ? frontier.cacheDO : efficient.cacheDO,
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    await putStickyDecision(env, 'conversation-1', 'efficient/chat', null, 'route', 1);
    expect(await readConversationState(env, 'conversation-1', 'hash', 'model', 'frontier')).toEqual(
      { classification: null, sticky: null }
    );
    const frontierClassification = { ...classification, confidence: 0.9 };
    await putCachedClassification(
      env,
      'conversation-1',
      'hash',
      'model',
      frontierClassification,
      'frontier'
    );
    await putStickyDecision(env, 'conversation-1', 'frontier/chat', null, 'route', 1, 'frontier');
    const efficientState = await readConversationState(env, 'conversation-1', 'hash', 'model');
    const frontierState = await readConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      'frontier'
    );
    expect(efficientState.classification).toEqual(classification);
    expect(efficientState.sticky?.model).toBe('efficient/chat');
    expect(frontierState.classification).toEqual(frontierClassification);
    expect(frontierState.sticky?.model).toBe('frontier/chat');
    expect(idFromName).toHaveBeenCalledWith('efficient:conversation-1');
    expect(idFromName).toHaveBeenCalledWith('frontier:conversation-1');
    expect(efficient.storage.entries.has('efficient:model:hash')).toBe(true);
    expect(frontier.storage.entries.has('frontier:model:hash')).toBe(true);
  });

  it('populates the hot cache on a DO hit without extending the stored TTL', async () => {
    const { cacheDO, storage, readState } = createCacheEnv();
    await cacheDO.putEntry('efficient:model:hash', classification);
    vi.advanceTimersByTime(29 * 60 * 1000);
    expect((await readState()).classification).toEqual(classification);
    storage.entries.delete('efficient:model:hash');
    expect((await readState()).classification).toEqual(classification);

    vi.advanceTimersByTime(2 * 60 * 1000);
    expect((await readState()).classification).toBeNull();
  });

  it('expires classifications cached by a write and separates classifier models', async () => {
    const { env, storage, readState } = createCacheEnv();
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    storage.entries.delete('efficient:model:hash');
    expect((await readState()).classification).toEqual(classification);
    expect(
      (await readConversationState(env, 'conversation-1', 'hash', 'other-model')).classification
    ).toBeNull();

    vi.advanceTimersByTime(31 * 60 * 1000);
    expect((await readState()).classification).toBeNull();
  });

  it('validates each stored value independently for rolling deploys', async () => {
    const { env, storage, readState } = createCacheEnv();
    await putStickyDecision(
      env,
      'conversation-1',
      'mid/chat',
      null,
      'implementation/code_generation',
      1
    );
    storage.entries.set('efficient:model:hash', { value: { nope: true }, storedAt: Date.now() });

    expect(await readState()).toEqual({
      classification: null,
      sticky: { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' },
    });
  });

  it('returns null for invalid sticky shapes while keeping valid classification', async () => {
    const { env, storage, readState } = createCacheEnv();
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    storage.entries.set('sticky', { value: { nope: true }, storedAt: Date.now() });

    expect(await readState()).toEqual({
      classification,
      sticky: null,
    });
  });

  it('serves sticky entries written before routeKey and variant existed', async () => {
    const { storage, readState } = createCacheEnv();
    storage.entries.set('sticky', { value: { model: 'mid/chat' }, storedAt: Date.now() });

    expect((await readState()).sticky).toEqual({
      model: 'mid/chat',
      routeKey: null,
      variant: null,
    });
  });

  it('reuses the cached alarm across warm writes', async () => {
    const { cacheDO, storage } = createCacheDO();
    await cacheDO.putEntry('first', classification);
    await cacheDO.putEntry('second', classification);
    await cacheDO.putEntry('third', classification);

    expect(storage.getAlarm).toHaveBeenCalledTimes(1);
    expect(storage.setAlarm).toHaveBeenCalledTimes(1);
  });

  it('writes classification and sticky in one RPC and storage put batch', async () => {
    const { env, storage, putConversationStateRpc } = createCacheEnv();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    await putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 1);

    expect(putConversationStateRpc).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledWith({
      'efficient:model:hash': { value: classification, storedAt: Date.now() },
      sticky: { value: sticky, storedAt: Date.now(), stickyGeneration: 1 },
    });
  });

  it('coalesces classifier usage into the conversation-state storage put and alarm', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    await warmWriterSecrets();
    const usage = await classifierUsage();
    const usageKey = `usage:${usage.core.id}`;
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const now = Date.now();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        status: 'recorded',
        result: {
          usageId: usage.core.id,
          createdAt: usage.core.created_at,
          newMicrodollarsUsed: usage.core.cost,
        },
      })
    );

    const accepted = await cacheDO.putConversationState(
      'efficient:model:hash',
      classification,
      sticky,
      1,
      toUsageRecordWireBody(usage)
    );
    await drainBackground();

    expect(accepted).toBe(true);
    expect(storage.get).toHaveBeenCalledTimes(1);
    expect(storage.get).toHaveBeenCalledWith(['sticky', usageKey]);
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledWith({
      'efficient:model:hash': { value: classification, storedAt: now },
      sticky: { value: sticky, storedAt: now, stickyGeneration: 1 },
      [usageKey]: {
        usage: toUsageRecordWireBody(usage),
        attempts: 0,
        firstAttemptAt: now,
        nextAttemptAt: now + 160_000,
      },
    });
    expect(storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(storage.setAlarm).toHaveBeenCalledWith(now + 160_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite or redeliver existing classifier usage', async () => {
    const { cacheDO, storage, drainBackground } = createCacheDO();
    const usage = await classifierUsage();
    const usageKey = `usage:${usage.core.id}`;
    const now = Date.now();
    const existing = {
      usage: toUsageRecordWireBody(usage),
      attempts: 2,
      firstAttemptAt: now - 10_000,
      nextAttemptAt: now + 5_000,
    };
    storage.entries.set(usageKey, existing);
    await storage.setAlarm(existing.nextAttemptAt);
    storage.put.mockClear();
    storage.setAlarm.mockClear();

    const accepted = await cacheDO.putConversationState(
      'efficient:model:hash',
      classification,
      null,
      1,
      toUsageRecordWireBody(usage)
    );
    await drainBackground();

    expect(accepted).toBe(true);
    expect(storage.put).toHaveBeenCalledExactlyOnceWith({
      'efficient:model:hash': { value: classification, storedAt: now },
    });
    expect(storage.entries.get(usageKey)).toBe(existing);
    expect(storage.setAlarm).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('persists an advanced sticky generation with the batched classification write', async () => {
    const { env, storage } = createCacheEnv();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const initialStoredAt = Date.now();
    await putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 10);
    storage.put.mockClear();

    vi.advanceTimersByTime(60 * 1000);
    const newerClassification = { ...classification, confidence: 0.9 };
    await putConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      newerClassification,
      { ...sticky, variant: null, routeKey: 'implementation/code_generation' },
      20
    );

    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.put).toHaveBeenCalledWith({
      'efficient:model:hash': { value: newerClassification, storedAt: Date.now() },
      sticky: { value: sticky, storedAt: initialStoredAt, stickyGeneration: 20 },
    });
    expect(storage.entries.get('sticky')).toMatchObject({ stickyGeneration: 20 });

    await putConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      classification,
      { ...sticky, model: 'new/chat' },
      20
    );
    expect(storage.entries.get('sticky')).toMatchObject({
      value: { model: 'new/chat' },
      stickyGeneration: 20,
    });

    storage.put.mockClear();
    await putConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      classification,
      { ...sticky, model: 'old/chat' },
      15
    );
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.entries.get('sticky')).toMatchObject({ value: { model: 'new/chat' } });
  });

  it('persists advanced generations before the refresh interval and refreshes after it', async () => {
    const { cacheDO, storage } = createCacheDO();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const initialStoredAt = Date.now();
    await cacheDO.putStickyDecision(sticky, 10);
    storage.put.mockClear();
    storage.get.mockClear();
    storage.getAlarm.mockClear();
    storage.setAlarm.mockClear();

    vi.advanceTimersByTime(60 * 1000);
    await cacheDO.putStickyDecision(sticky, 20);
    expect(storage.put).toHaveBeenCalledExactlyOnceWith('sticky', {
      value: sticky,
      storedAt: initialStoredAt,
      stickyGeneration: 20,
    });
    expect(storage.get).not.toHaveBeenCalled();
    expect(storage.getAlarm).not.toHaveBeenCalled();
    expect(storage.setAlarm).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5 * 60 * 1000);
    const refreshedStoredAt = Date.now();
    storage.put.mockClear();
    await cacheDO.putStickyDecision(sticky, 30);
    expect(storage.put).toHaveBeenCalledTimes(1);
    expect(storage.entries.get('sticky')).toEqual({
      value: sticky,
      storedAt: refreshedStoredAt,
      stickyGeneration: 30,
    });
  });

  it('persists the advanced generation across DO recreation so a delayed older write loses', async () => {
    const { cacheDO, storage } = createCacheDO();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    await cacheDO.putStickyDecision(sticky, 10);
    vi.advanceTimersByTime(60 * 1000);
    await cacheDO.putStickyDecision(sticky, 20);

    const restarted = new AutoRoutingDecisionCacheDO(
      { storage } as unknown as DurableObjectState,
      writerEnv as unknown as Env
    );
    await restarted.putStickyDecision({ ...sticky, model: 'older/chat' }, 15);

    expect(storage.entries.get('sticky')).toMatchObject({
      value: { model: sticky.model },
      stickyGeneration: 20,
    });
  });

  it('records usage separately when an older DO ignores the trailing usage payload', async () => {
    const usage = await classifierUsage();
    const recordClassifierUsageRpc = vi.fn(async () => {});
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: (name: string) => name,
        get: () => ({
          putConversationState: vi.fn(async () => undefined),
          putEntry: vi.fn(async () => {}),
          putStickyDecision: vi.fn(async () => {}),
          recordClassifierUsage: recordClassifierUsageRpc,
        }),
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;

    await putConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      classification,
      null,
      7,
      undefined,
      toUsageRecordWireBody(usage)
    );

    expect(recordClassifierUsageRpc).toHaveBeenCalledTimes(1);
    expect(getHotCachedClassification('hash', 'model')).toEqual(classification);
  });

  it('falls back to retained writes and usage recording when the batched RPC rejects', async () => {
    const usage = await classifierUsage();
    const putEntry = vi.fn(async () => {});
    const putStickyDecisionRpc = vi.fn(async () => {});
    const recordClassifierUsageRpc = vi.fn(async () => {});
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: (name: string) => name,
        get: () => ({
          putConversationState: vi.fn(async () => {
            throw new Error('The RPC method is not implemented by this Durable Object');
          }),
          putEntry,
          putStickyDecision: putStickyDecisionRpc,
          recordClassifierUsage: recordClassifierUsageRpc,
        }),
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    await putConversationState(
      env,
      'conversation-1',
      'hash',
      'model',
      classification,
      null,
      7,
      undefined,
      toUsageRecordWireBody(usage)
    );

    expect(putEntry).toHaveBeenCalledWith('efficient:model:hash', classification);
    expect(recordClassifierUsageRpc).toHaveBeenCalledTimes(1);
    expect(getHotCachedClassification('hash', 'model')).toEqual(classification);
  });

  it('falls back to retained writes when putConversationState is unavailable during a rolling deploy', async () => {
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const putEntry = vi.fn(async () => {});
    const putStickyDecisionRpc = vi.fn(async () => {});
    const env = {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: (name: string) => name,
        get: () => ({
          putConversationState: vi.fn(async () => {
            throw new Error('The RPC method is not implemented by this Durable Object');
          }),
          putEntry,
          putStickyDecision: putStickyDecisionRpc,
        }),
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;

    await putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 7);

    expect(putEntry).toHaveBeenCalledWith('efficient:model:hash', classification);
    expect(putStickyDecisionRpc).toHaveBeenCalledWith(sticky, 7);
    expect(getHotCachedClassification('hash', 'model')).toEqual(classification);
  });

  it('returns empty state on RPC errors even when a classification is hot', async () => {
    const { env, readRpc, readState } = createCacheEnv();
    await putCachedClassification(env, 'conversation-1', 'hash', 'model', classification);
    readRpc.mockRejectedValueOnce(new Error('DO unavailable'));

    await expect(readState()).resolves.toEqual({
      classification: null,
      sticky: null,
    });
  });
});

describe('decision cache failure logging', () => {
  type LoggedRecord = Record<string, unknown>;

  function jsonWarnRecords(): LoggedRecord[] {
    return vi
      .mocked(console.warn)
      .mock.calls.map(([line]) => JSON.parse(String(line)) as LoggedRecord);
  }

  function createFailingEnv(overrides: Record<string, unknown>) {
    return {
      AUTO_ROUTING_DECISION_CACHE: {
        idFromName: (name: string) => name,
        get: () => overrides,
      },
    } as unknown as Pick<Env, 'AUTO_ROUTING_DECISION_CACHE'>;
  }

  it('logs read failures with a bounded operation label and returns empty state', async () => {
    const { readRpc, readState } = createCacheEnv();
    vi.mocked(console.warn).mockClear();
    readRpc.mockRejectedValueOnce(new Error('DO read unavailable'));

    await expect(readState()).resolves.toEqual({ classification: null, sticky: null });

    expect(jsonWarnRecords()).toHaveLength(1);
    const [record] = jsonWarnRecords();
    expect(record).toMatchObject({
      event: 'auto_routing_decision_cache_read_failed',
      operation: 'readConversationState',
      error: 'DO read unavailable',
    });
    expect(Object.keys(record!).sort()).toEqual(['error', 'event', 'operation', 'stack']);
    expect(String(record!.error)).not.toContain('conversation-1');
    expect(String(record!.error)).not.toContain('efficient:model:hash');
  });

  it('logs sticky and classification write failures without rejecting', async () => {
    vi.mocked(console.warn).mockClear();
    const env = createFailingEnv({
      putStickyDecision: vi.fn(async () => {
        throw new Error('sticky write unavailable');
      }),
      putEntry: vi.fn(async () => {
        throw new Error('entry write unavailable');
      }),
    });

    await expect(
      putStickyDecision(env, 'conversation-1', 'new/chat', null, 'new/route', 1)
    ).resolves.toBeUndefined();
    await expect(
      putCachedClassification(env, 'conversation-1', 'hash', 'model', classification)
    ).resolves.toBeUndefined();

    expect(getHotCachedClassification('hash', 'model')).toBeNull();
    expect(jsonWarnRecords()).toEqual([
      expect.objectContaining({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putStickyDecision',
        error: 'sticky write unavailable',
      }),
      expect.objectContaining({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putEntry',
        error: 'entry write unavailable',
      }),
    ]);
  });

  it('attributes each rejected fallback write after the batched RPC fails', async () => {
    vi.mocked(console.warn).mockClear();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const env = createFailingEnv({
      putConversationState: vi.fn(async () => {
        throw new Error('batched RPC unavailable');
      }),
      putEntry: vi.fn(async () => {
        throw new Error('fallback entry unavailable');
      }),
      putStickyDecision: vi.fn(async () => {
        throw new Error('fallback sticky unavailable');
      }),
    });

    await expect(
      putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 3)
    ).resolves.toBeUndefined();

    expect(getHotCachedClassification('hash', 'model')).toBeNull();
    expect(jsonWarnRecords()).toEqual([
      expect.objectContaining({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putConversationState',
        error: 'batched RPC unavailable',
      }),
      expect.objectContaining({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putEntry',
        error: 'fallback entry unavailable',
      }),
      expect.objectContaining({
        event: 'auto_routing_decision_cache_write_failed',
        operation: 'putStickyDecision',
        error: 'fallback sticky unavailable',
      }),
    ]);
  });

  it('keeps hot-cache population when only the fallback sticky write rejects', async () => {
    vi.mocked(console.warn).mockClear();
    const sticky = { model: 'mid/chat', variant: null, routeKey: 'implementation/code_generation' };
    const putEntry = vi.fn(async () => {});
    const env = createFailingEnv({
      putConversationState: vi.fn(async () => {
        throw new Error('batched RPC unavailable');
      }),
      putEntry,
      putStickyDecision: vi.fn(async () => {
        throw new Error('fallback sticky unavailable');
      }),
    });

    await putConversationState(env, 'conversation-1', 'hash', 'model', classification, sticky, 3);

    expect(putEntry).toHaveBeenCalledWith('efficient:model:hash', classification);
    expect(getHotCachedClassification('hash', 'model')).toEqual(classification);
    expect(jsonWarnRecords()).toEqual([
      expect.objectContaining({ operation: 'putConversationState' }),
      expect.objectContaining({
        operation: 'putStickyDecision',
        error: 'fallback sticky unavailable',
      }),
    ]);
  });
});
