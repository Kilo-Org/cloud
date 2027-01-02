import {
  abortAllDurableObjects,
  createScheduledController,
  runInDurableObject,
} from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import {
  AckConflictError,
  CUSTODY_LIST_MAX_PAGES,
  CUSTODY_LIST_PAGE_SIZE,
  getRegistryDOStub,
  noteAxiomAcked,
  RECEIPT_PRUNE_ACK_INTERVAL,
  RECEIPT_PRUNE_INTERVAL_MS,
  RECEIPT_RETENTION_MS,
  STS_BUNDLE_INVENTORY_MAX_ENTRIES,
  STS_BUNDLE_INVENTORY_TTL_MS,
} from '../src/dos/RegistryDO';
import { CUSTODY_REGISTRATION_TTL_MS, getStreamDOStub } from '../src/dos/StreamDO';
import { getVerifierDOStub, VerifierDO } from '../src/dos/VerifierDO';
import type { Env } from '../src/env';
import { ARCHIVE_PREFIX, deadLetterKey } from '../src/relay/archive';
import {
  deliverBatch,
  directBatchKey,
  directBatchPrefix,
  writeDirectBatch,
} from '../src/relay/direct-archive';
import type { HoleScanState } from '../src/relay/holes';
import {
  auditBatch,
  axiomOk,
  captureLogs,
  env,
  freezeClock,
  pageTexts,
  recordingFetch,
  uniqueStream,
} from './helpers';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Removes archived STS streams left by earlier tests so sweep totals are deterministic. */
async function clearArchivedStsStreams(): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await env.AUDIT_ARCHIVE.list({
      prefix: `${ARCHIVE_PREFIX}sts:`,
      limit: 1000,
      cursor,
    });
    await Promise.all(listed.objects.map(object => env.AUDIT_ARCHIVE.delete(object.key)));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

/** Patches `method` on the owner of `target`'s property (its shared prototype) and returns a restore callback. */
function patchStorageMethod(
  target: object,
  method: string,
  replace: (
    original: (...args: unknown[]) => unknown
  ) => (this: unknown, ...args: unknown[]) => unknown
): () => void {
  const originalList = (target as Record<string, unknown>)[method] as (
    this: unknown,
    ...args: unknown[]
  ) => unknown;
  let owner: object = target;
  while (!Object.prototype.hasOwnProperty.call(owner, method)) {
    const parent = Object.getPrototypeOf(owner) as object | null;
    if (parent === null) break;
    owner = parent;
  }
  const descriptor = Object.getOwnPropertyDescriptor(owner, method);
  Object.defineProperty(owner, method, {
    configurable: true,
    value: replace(originalList),
  });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(owner, method);
    else Object.defineProperty(owner, method, descriptor);
  };
}

/** Counts synchronous `storage.kv.list` calls while `restore` is not called. */
function countKvLists(storage: DurableObjectStorage): {
  calls: () => number;
  restore: () => void;
} {
  let calls = 0;
  // Patch the method on its owner (the shared prototype) so every DurableObjectKV
  // wrapper for this object is counted, even if `storage.kv` returns a fresh one.
  const restore = patchStorageMethod(
    storage.kv,
    'list',
    originalList =>
      function (this: unknown, ...args: unknown[]) {
        calls += 1;
        return originalList.apply(this, args);
      }
  );
  return { calls: () => calls, restore };
}

/** Counts synchronous `storage.kv.get` calls for keys matching `match`. */
function countKvGets(
  storage: DurableObjectStorage,
  match: (key: string) => boolean
): { calls: () => number; restore: () => void } {
  let calls = 0;
  const restore = patchStorageMethod(
    storage.kv,
    'get',
    originalGet =>
      function (this: unknown, ...args: unknown[]) {
        const key = args[0];
        if (typeof key === 'string' && match(key)) calls += 1;
        return originalGet.apply(this, args);
      }
  );
  return { calls: () => calls, restore };
}

/** Counts asynchronous `storage.get` calls whose key or key list matches `match`. */
function countStorageGets(
  storage: DurableObjectStorage,
  match: (key: string) => boolean
): { calls: () => number; restore: () => void } {
  let calls = 0;
  const restore = patchStorageMethod(
    storage,
    'get',
    originalGet =>
      function (this: unknown, ...args: unknown[]) {
        const key = args[0];
        if (typeof key === 'string' && match(key)) calls += 1;
        else if (Array.isArray(key) && key.some(item => typeof item === 'string' && match(item))) {
          calls += 1;
        }
        return originalGet.apply(this, args);
      }
  );
  return { calls: () => calls, restore };
}

type StorageListOptions = { prefix?: string; limit?: number; startAfter?: string };

/** Wraps the registry binding so tests can count or gate `noteCustodyStream` RPCs. */
function countingRegistry(
  base: Env['AUDIT_REGISTRY'],
  onCall: (call: () => Promise<void>) => Promise<void>
): Env['AUDIT_REGISTRY'] {
  return new Proxy(base, {
    get(target, key, receiver) {
      if (key === 'getByName') {
        return (name: string) => {
          const stub = target.getByName(name);
          return new Proxy(stub, {
            get(stubTarget, stubKey, stubReceiver) {
              if (stubKey === 'noteCustodyStream') {
                const note = (...args: unknown[]) =>
                  (
                    stubTarget as unknown as {
                      noteCustodyStream: (...noteArgs: unknown[]) => Promise<void>;
                    }
                  ).noteCustodyStream(...args);
                return (...args: unknown[]) => onCall(() => note(...args));
              }
              const value = Reflect.get(stubTarget, stubKey, stubReceiver);
              return typeof value === 'function' ? value.bind(stubTarget) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, key, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Stubs asynchronous `storage.list` responses for the options `respond` handles. */
function stubStorageList(
  storage: DurableObjectStorage,
  respond: (options: StorageListOptions) => Map<string, unknown> | undefined
): { calls: StorageListOptions[]; restore: () => void } {
  const calls: StorageListOptions[] = [];
  const restore = patchStorageMethod(
    storage,
    'list',
    originalList =>
      function (this: unknown, ...args: unknown[]) {
        const options = (args[0] ?? {}) as StorageListOptions;
        const mocked = respond(options);
        if (mocked !== undefined) {
          calls.push(options);
          return Promise.resolve(mocked);
        }
        return originalList.apply(this, args);
      }
  );
  return { calls, restore };
}

/** Makes the next synchronous `storage.kv.list` for `prefix` throw once, like a storage fault. */
function failNextKvList(storage: DurableObjectStorage, prefix: string): () => void {
  let pending = true;
  return patchStorageMethod(
    storage.kv,
    'list',
    originalList =>
      function (this: unknown, ...args: unknown[]) {
        const options = args[0] as { prefix?: string } | undefined;
        if (pending && options?.prefix === prefix) {
          pending = false;
          throw new Error('transient list failure');
        }
        return originalList.apply(this, args);
      }
  );
}

it('counts parked and Axiom-owed custody rows per stream object', async () => {
  const stream = uniqueStream('custody-counts');
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put({
      'hot_copy_parked:000000000002': { stream },
      'hot_copy:000000000003': { stream },
      'pending:000000000004': { stream },
      dead_letter_backup_counters: { rows: 2, bytes: 10, conflicts: 1, unpaged: 0 },
    });
  });
  await expect(stub.custodyCounts()).resolves.toEqual({ hotCopyParked: 1, axiomOwed: 4 });
});

it('probes one custody row per prefix even with multi-row backlogs', async () => {
  const stream = uniqueStream('custody-count-cap');
  const stub = getStreamDOStub(env, stream);
  const result = await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put({
      'hot_copy_parked:000000000002': { stream },
      'hot_copy_parked:000000000003': { stream },
      'pending_parked:000000000004': { stream, envelope: new Uint8Array(128) },
      'pending_parked:000000000005': { stream, envelope: new Uint8Array(128) },
      'hot_copy:000000000006': { stream },
      'hot_copy:000000000007': { stream },
      'pending:000000000008': { stream, envelope: new Uint8Array(128) },
      'pending:000000000009': { stream, envelope: new Uint8Array(128) },
      dead_letter_backup_counters: { rows: 2, bytes: 10, conflicts: 1, unpaged: 0 },
    });
    const calls: StorageListOptions[] = [];
    const lists = stubStorageList(state.storage, options => {
      calls.push(options);
      return undefined;
    });
    try {
      return { counts: await instance.custodyCounts(), calls };
    } finally {
      lists.restore();
    }
  });
  expect(result.counts).toEqual({ hotCopyParked: 2, axiomOwed: 4 });
  expect(result.calls.map(call => call.prefix).sort()).toEqual([
    'hot_copy:',
    'hot_copy_parked:',
    'pending:',
    'pending_parked:',
  ]);
  expect(result.calls.every(call => call.limit === 1)).toBe(true);
});

it('sweeps a stream that holds only DO custody rows and no archive object', async () => {
  const stream = uniqueStream('custody-do-only');
  const registry = getRegistryDOStub(env);
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put({ 'hot_copy_parked:000000000002': { stream } });
  });
  const before = await registry.stsBundleCustody();
  expect(before.streamsChecked).toBeGreaterThanOrEqual(0);
  // First sight of the stream (its resume wake) registers it in the registry inventory:
  // with no R2 prefix and no legacy head, the sweep used to miss it entirely.
  await stub.resumeLegacyDrain(stream);
  const after = await registry.stsBundleCustody();
  expect(after.streamsChecked).toBe(before.streamsChecked + 1);
  expect(after.hotCopyParked).toBe(before.hotCopyParked + 1);
});

it.each(['hot copy', 'dead letter'])('discovers parked-only %s custody on alarm', async lane => {
  const stream = uniqueStream('custody-parked-alarm');
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (instance, state) => {
    if (lane === 'hot copy') {
      await state.storage.put('hot_copy_parked:000000000002', { stream });
    } else {
      await state.storage.put({
        'dead_letter_backup_conflict:fixture': { owner: stream },
        dead_letter_backup_counters: { rows: 1, bytes: 10, conflicts: 1, unpaged: 0 },
      });
    }
    await instance.alarm();
  });
  const after = await registry.stsBundleCustody();
  expect(after.streamsChecked).toBe(before.streamsChecked + 1);
  expect(after.hotCopyParked).toBe(before.hotCopyParked + (lane === 'hot copy' ? 1 : 0));
  expect(after.deadLetterAxiomOwed).toBe(
    before.deadLetterAxiomOwed + (lane === 'dead letter' ? 1 : 0)
  );
});

it.each(['hot copy', 'dead letter'])(
  'retries failed registration of parked-only %s custody',
  async lane => {
    const stream = uniqueStream('custody-parked-retry');
    const registry = getRegistryDOStub(env);
    const before = await registry.stsBundleCustody();
    const stub = getStreamDOStub(env, stream);
    const logs = captureLogs();
    await runInDurableObject(stub, async (instance, state) => {
      if (lane === 'hot copy') {
        await state.storage.put('hot_copy_parked:000000000002', { stream });
      } else {
        await state.storage.put({
          'dead_letter_backup_conflict:fixture': { owner: stream },
          dead_letter_backup_counters: { rows: 1, bytes: 10, conflicts: 1, unpaged: 0 },
        });
      }
      const registryBinding = new Proxy(env.AUDIT_REGISTRY, {
        get(target, key, receiver) {
          return key === 'getByName'
            ? () => ({
                noteCustodyStream: async () => {
                  throw new Error('registry unavailable');
                },
              })
            : Reflect.get(target, key, receiver);
        },
      });
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: { ...env, AUDIT_REGISTRY: registryBinding },
      });
      try {
        await instance.alarm();
        expect(await state.storage.getAlarm()).not.toBeNull();
        await expect(instance.resumeLegacyDrain(stream)).rejects.toThrow(
          'custody_registration_failed'
        );
        expect(await state.storage.get('legacy_drained')).toBeUndefined();
        expect(logs.events()).not.toContain('audit_relay.legacy_drained');
      } finally {
        Object.defineProperty(instance, 'env', { value: env });
      }
      await instance.alarm();
      expect(await state.storage.get('legacy_drained')).toMatchObject({ stream });
    });
    const after = await registry.stsBundleCustody();
    expect(after.streamsChecked).toBe(before.streamsChecked + 1);
    expect(after.hotCopyParked).toBe(before.hotCopyParked + (lane === 'hot copy' ? 1 : 0));
    expect(after.deadLetterAxiomOwed).toBe(
      before.deadLetterAxiomOwed + (lane === 'dead letter' ? 1 : 0)
    );
  }
);

it('discovers parked dead-letter custody from compact metadata after indexing', async () => {
  const stream = uniqueStream('custody-parked-indexed');
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put({
      'dead_letter_backup_conflict:fixture': { owner: stream },
      dead_letter_backup_counters: { rows: 1, bytes: 10, conflicts: 1, unpaged: 0 },
    });
    await instance.alarm();
  });
  await abortAllDurableObjects();
  const restarted = getStreamDOStub(env, stream);
  await runInDurableObject(restarted, async (instance, state) => {
    const calls: StorageListOptions[] = [];
    const lists = stubStorageList(state.storage, options => {
      calls.push(options);
      return undefined;
    });
    try {
      await instance.resumeLegacyDrain(stream);
    } finally {
      lists.restore();
    }
    expect(calls.some(call => call.prefix === 'dead_letter_backup_conflict:')).toBe(false);
    expect(calls.some(call => call.prefix === 'dead_letter_backup:')).toBe(false);
    expect(calls.some(call => call.prefix === 'dead_letter_backup_expiry:')).toBe(true);
  });
});

it('restores custody registration from the checkpoint after a cold wake without registry work', async () => {
  const stream = uniqueStream('custody-checkpoint-cold');
  const stub = getStreamDOStub(env, stream);
  await stub.resumeLegacyDrain(stream);
  const registry = getRegistryDOStub(env);
  await expect(registry.listCustodyStreams()).resolves.toContain(stream);

  await abortAllDurableObjects();

  const result = await runInDurableObject(getStreamDOStub(env, stream), async (instance, state) => {
    let registryCalls = 0;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          registryCalls += 1;
          await call();
        }),
      },
    });
    try {
      await instance.resumeLegacyDrain(stream);
      return {
        registryCalls,
        checkpoint: await state.storage.get('custody_registration'),
      };
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
  expect(result.registryCalls).toBe(0);
  expect(result.checkpoint).toMatchObject({ stream });
  await expect(getRegistryDOStub(env).listCustodyStreams()).resolves.toContain(stream);
});

it('restores the custody checkpoint for a dead-letter admission after a cold wake', async () => {
  const stream = uniqueStream('custody-checkpoint-hold');
  const stub = getStreamDOStub(env, stream);
  await stub.resumeLegacyDrain(stream);

  await abortAllDurableObjects();

  const enqueuedAt = Date.now();
  const result = await runInDurableObject(getStreamDOStub(env, stream), async (instance, state) => {
    let registryCalls = 0;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          registryCalls += 1;
          await call();
        }),
      },
    });
    try {
      const outcome = await instance.holdDeadLetterBackup({
        key: deadLetterKey(stream, new Date(enqueuedAt), 'cold-hold'),
        owner: stream,
        enqueuedAt,
        messageId: 'cold-hold',
        queue: 'kilo-audit-dlq',
        bytes: new TextEncoder().encode('cold wake custody checkpoint'),
        disposition: {
          fate: 'waiting',
          reason: 'final_dlq_attempt',
          attempts: 101,
          final: true,
          stream,
          fromSeq: 1,
          toSeq: 1,
        },
      });
      return {
        outcome,
        registryCalls,
        checkpoint: await state.storage.get('custody_registration'),
      };
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
  expect(result.outcome).toEqual({ kind: 'held' });
  expect(result.registryCalls).toBe(0);
  expect(result.checkpoint).toMatchObject({ stream });
});

it('expires the custody checkpoint in memory and storage, then refreshes it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.parse('2027-01-01T00:00:00.000Z');
  vi.setSystemTime(start);
  const stream = uniqueStream('custody-checkpoint-expiry');
  const stub = getStreamDOStub(env, stream);
  await stub.resumeLegacyDrain(stream);

  let calls = 0;
  await runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          calls += 1;
          await call();
        }),
      },
    });
    try {
      vi.setSystemTime(start + CUSTODY_REGISTRATION_TTL_MS - 1);
      await instance.resumeLegacyDrain(stream);
      expect(calls).toBe(0);
      vi.setSystemTime(start + CUSTODY_REGISTRATION_TTL_MS);
      await instance.resumeLegacyDrain(stream);
      expect(calls).toBe(1);
      expect(await state.storage.get('custody_registration')).toMatchObject({
        stream,
        registeredAt: start + CUSTODY_REGISTRATION_TTL_MS,
      });
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });

  await abortAllDurableObjects();
  vi.setSystemTime(start + 2 * CUSTODY_REGISTRATION_TTL_MS);
  let coldCalls = 0;
  await runInDurableObject(getStreamDOStub(env, stream), async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          coldCalls += 1;
          await call();
        }),
      },
    });
    try {
      await instance.resumeLegacyDrain(stream);
      expect(coldCalls).toBe(1);
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('invalidates custody checkpoints with mismatched identity or jurisdiction', async () => {
  for (const override of [{ jurisdiction: 'eu' }, { stream: 'sts:production:bundle:other' }]) {
    const stream = uniqueStream('custody-checkpoint-mismatch');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('legacy_stream', stream);
      await state.storage.put('custody_registration', {
        stream,
        jurisdiction: 'none',
        registeredAt: Date.now(),
        ...override,
      });
    });
    let calls = 0;
    await runInDurableObject(stub, async (instance, state) => {
      Object.defineProperty(instance, 'env', {
        configurable: true,
        value: {
          ...env,
          AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
            calls += 1;
            await call();
          }),
        },
      });
      try {
        await instance.resumeLegacyDrain(stream);
        expect(calls).toBe(1);
        expect(await state.storage.get('custody_registration')).toMatchObject({
          stream,
          jurisdiction: 'none',
        });
      } finally {
        Object.defineProperty(instance, 'env', { configurable: true, value: env });
      }
    });
  }
});

it('keeps a failed checkpoint write retryable without proving registration', async () => {
  const stream = uniqueStream('custody-checkpoint-write-failure');
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (instance, state) => {
    let calls = 0;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          calls += 1;
          await call();
        }),
      },
    });
    const restorePut = patchStorageMethod(
      state.storage,
      'put',
      originalPut =>
        function (this: unknown, ...args: unknown[]) {
          if (args[0] === 'custody_registration') throw new Error('checkpoint write failed');
          return originalPut.apply(this, args);
        }
    );
    try {
      await expect(instance.resumeLegacyDrain(stream)).rejects.toThrow(
        'custody_registration_failed'
      );
      expect(calls).toBe(1);
      expect(await state.storage.get('custody_registration')).toBeUndefined();
      expect(await state.storage.get('legacy_drained')).toBeUndefined();
    } finally {
      restorePut();
    }
    try {
      await instance.resumeLegacyDrain(stream);
      expect(calls).toBe(2);
      expect(await state.storage.get('custody_registration')).toMatchObject({ stream });
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('never checkpoints an ineligible stream name and preserves local success', async () => {
  const stream = `${uniqueStream('custody-ineligible')}-${'x'.repeat(512)}`;
  const stub = getStreamDOStub(env, stream);
  let calls = 0;
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put('legacy_stream', stream);
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          calls += 1;
          await call();
        }),
      },
    });
    try {
      // The capability boundary refuses overlong object names, so resume the actor without
      // routing the overlong stream name through that argument.
      await instance.resumeLegacyDrain();
      expect(calls).toBe(0);
      expect(await state.storage.get('custody_registration')).toBeUndefined();
      expect(await state.storage.get('legacy_drained')).toMatchObject({ stream });
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
  await expect(getRegistryDOStub(env).listCustodyStreams()).resolves.not.toContain(stream);
});

it('coalesces overlapping custody registration for the same actor', async () => {
  const stream = uniqueStream('custody-checkpoint-coalesce');
  const stub = getStreamDOStub(env, stream);
  const enqueuedAt = Date.now();
  const input = (messageId: string) => ({
    key: deadLetterKey(stream, new Date(enqueuedAt), messageId),
    owner: stream,
    enqueuedAt,
    messageId,
    queue: 'kilo-audit-dlq',
    bytes: new TextEncoder().encode('coalesce custody registration'),
    disposition: {
      fate: 'waiting' as const,
      reason: 'final_dlq_attempt' as const,
      attempts: 101,
      final: true,
      stream,
      fromSeq: 1,
      toSeq: 1,
    },
  });
  await runInDurableObject(stub, async instance => {
    let calls = 0;
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: countingRegistry(env.AUDIT_REGISTRY, async call => {
          calls += 1;
          started.resolve();
          await gate.promise;
          await call();
        }),
      },
    });
    try {
      const first = instance.holdDeadLetterBackup(input('first'));
      const second = instance.holdDeadLetterBackup(input('second'));
      await started.promise;
      // Let the second admission reach registration while the first RPC is still in flight.
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(calls).toBe(1);
      gate.resolve();
      const outcomes = await Promise.all([first, second]);
      expect(outcomes).toEqual([{ kind: 'held' }, { kind: 'held' }]);
      expect(calls).toBe(1);
    } finally {
      gate.resolve();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('derives hole custody completeness from scan state and ignores legacy scan_complete', async () => {
  const stream = uniqueStream('custody-holes');
  const stub = getVerifierDOStub(env, stream);
  // No state at all: never a proven zero.
  await expect(stub.holeCustody()).resolves.toMatchObject({ complete: false });
  const incomplete: HoleScanState = {
    legacyFloor: 0,
    highSeq: 9,
    holes: [
      { fromSeq: 2, toSeq: 2, firstSeenAtMs: 1 },
      { fromSeq: 5, toSeq: 6, firstSeenAtMs: 2 },
    ],
    // A forward cursor left by a truncated scan: not complete.
    forwardCursor: 'cursor-1',
    next: 'forward',
  };
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put('sequence_holes', incomplete);
    // A stale flag from an older build must not override the derived state.
    await state.storage.put('scan_complete', true);
  });
  await expect(stub.holeCustody()).resolves.toMatchObject({
    complete: false,
    unresolvedHoles: 2,
    highSeq: 9,
  });
  await runInDurableObject(stub, async (_instance, state) => {
    const complete: HoleScanState = { ...incomplete };
    delete complete.forwardCursor;
    await state.storage.put('sequence_holes', complete);
    await state.storage.put('scan_complete', false);
  });
  await expect(stub.holeCustody()).resolves.toMatchObject({
    complete: true,
    unresolvedHoles: 2,
    highSeq: 9,
  });
  // A legacy-floor checkpoint ahead of the scan state also leaves the scan unproven.
  await runInDurableObject(stub, (_instance, state) => state.storage.put('legacy_floor', 10));
  await expect(stub.holeCustody()).resolves.toMatchObject({ complete: false });
});

it('check returns the same hole custody summary as holeCustody after truncated and complete sweeps', async () => {
  freezeClock();
  const stream = uniqueStream('custody-check-summary');
  const stub = getVerifierDOStub(env, stream);
  // A truncated legacy-floor seed leaves the scan incomplete and returns the stored summary.
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async () => ({ objects: [], truncated: true, cursor: 'next' }),
        },
      },
    });
    try {
      const returned = await instance.check(stream);
      expect(returned).toEqual(await instance.holeCustody());
      expect(returned).toEqual({ complete: false, unresolvedHoles: 0, highSeq: 0, legacyFloor: 0 });
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  // A complete scan returns the persisted summary without a follow-up read.
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const complete = await stub.check(stream);
  expect(complete).toEqual(await stub.holeCustody());
  expect(complete.complete).toBe(true);
});

it('derives the check summary from committed state without re-reading the checkpoint', async () => {
  freezeClock();
  const stream = uniqueStream('custody-check-reads');
  const stub = getVerifierDOStub(env, stream);
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const result = await runInDurableObject(stub, async (instance, state) => {
    const counter = countStorageGets(
      state.storage,
      key => key === 'sequence_holes' || key === 'legacy_floor'
    );
    try {
      return { custody: await instance.check(stream), reads: counter.calls() };
    } finally {
      counter.restore();
    }
  });
  expect(result.reads).toBe(2);
  expect(result.custody).toEqual({
    complete: true,
    unresolvedHoles: 0,
    highSeq: 1,
    legacyFloor: 0,
  });
});

it('returns the committed summary when a page candidate changes before paging', async () => {
  freezeClock();
  const stream = uniqueStream('custody-changed-candidate');
  const stub = getVerifierDOStub(env, stream);
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const start = Date.now();
  const hole = { fromSeq: 1, toSeq: 1, firstSeenAtMs: start - 25 * 60 * 60_000 };
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.put('sequence_holes', {
      legacyFloor: 0,
      highSeq: 1,
      holes: [hole],
      next: 'recheck',
    } satisfies HoleScanState);
    const prefix = directBatchPrefix(stream);
    let directLists = 0;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async (options: R2ListOptions) => {
            if (options.prefix === prefix) {
              directLists += 1;
              if (directLists <= 2) return { objects: [], truncated: false, delimitedPrefixes: [] };
            }
            return env.AUDIT_ARCHIVE.list(options);
          },
        },
      },
    });
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    try {
      const custody = await instance.check(stream);
      expect(directLists).toBe(3);
      expect(custody).toEqual(await instance.holeCustody());
      expect(custody).toEqual({
        complete: true,
        unresolvedHoles: 0,
        highSeq: 1,
        legacyFloor: 0,
      });
      const stored = await state.storage.get<HoleScanState>('sequence_holes');
      expect(stored?.holes).toEqual([]);
      expect(pageTexts(http.requests)).toEqual([]);
    } finally {
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('runs verifier check and stream custody counts concurrently without holeCustody', async () => {
  const stream = uniqueStream('custody-overlap');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const registry = getRegistryDOStub(env);
  let checkDone = false;
  let overlap = false;
  let holeCustodyCalls = 0;
  await runInDurableObject(registry, async instance => {
    const wrapped = {
      ...env,
      AUDIT_VERIFIER: {
        ...env.AUDIT_VERIFIER,
        getByName: (name: string) => {
          const real = env.AUDIT_VERIFIER.getByName(name);
          if (name !== `holes:${stream}`) return real;
          return {
            check: async () => {
              await Promise.resolve();
              await Promise.resolve();
              checkDone = true;
              return { complete: false, unresolvedHoles: 0, highSeq: 50, legacyFloor: 0 };
            },
            holeCustody: async () => {
              holeCustodyCalls += 1;
              return { complete: false, unresolvedHoles: 0, highSeq: 50, legacyFloor: 0 };
            },
          };
        },
      },
      AUDIT_STREAM: {
        ...env.AUDIT_STREAM,
        getByName: (name: string) => {
          const real = env.AUDIT_STREAM.getByName(name);
          if (name !== stream) return real;
          return {
            custodyCounts: async () => {
              if (!checkDone) overlap = true;
              return { hotCopyParked: 0, axiomOwed: 0 };
            },
          };
        },
      },
    };
    Object.defineProperty(instance, 'env', { value: wrapped });
    try {
      const totals = await instance.stsBundleCustody();
      expect(totals.streamsChecked).toBeGreaterThanOrEqual(1);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect(holeCustodyCalls).toBe(0);
  expect(overlap).toBe(true);
});

it('a direct batch acked before first custody sighting is clean immediately', async () => {
  const stream = uniqueStream('custody-direct-pending');
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  // The batch landed in R2 with no ack note: custody seeds its rollout baseline and
  // counts it pending.
  const unacked = await registry.stsBundleCustody();
  expect(unacked.directAxiomPending).toBe(before.directAxiomPending + 1);
});

it('an out-of-order first ack never seeds the watermark from its own range', async () => {
  const stream = uniqueStream('custody-ack-order');
  const registry = getRegistryDOStub(env);
  const readAck = () =>
    runInDurableObject(registry, async (_instance, state) =>
      state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
    );
  await registry.noteAxiomAcked(stream, 10, 12);
  await expect(readAck()).resolves.toMatchObject({ through: 0, ahead: [[10, 12]] });
  await registry.noteAxiomAcked(stream, 1, 9);
  await expect(readAck()).resolves.toMatchObject({ through: 12, ahead: [] });
});

it('stores a content receipt and rejects a different digest for the same range without folding', async () => {
  const stream = uniqueStream('custody-receipt');
  const registry = getRegistryDOStub(env);
  const batch = auditBatch(1, 2, stream);
  const written = await writeDirectBatch(env.AUDIT_ARCHIVE, batch);
  expect(written).toEqual({
    archive: 'written',
    key: await directBatchKey(stream, batch),
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  const readState = () =>
    runInDurableObject(registry, async (_instance, state) => ({
      ack: await state.storage.get<{ through: number }>(`axiom_acked:${stream}`),
      receipt: await state.storage.get<{ digest: string; key: string; ackedAt: number }>(
        `axiom_receipt:${stream}:1:2`
      ),
    }));
  await registry.noteAxiomAcked(stream, 1, 2, {
    digest: written.digest,
    key: written.key,
    ackedAt: 123,
  });
  expect(await readState()).toEqual({
    ack: expect.objectContaining({ through: 2 }),
    receipt: { digest: written.digest, key: written.key, ackedAt: 123 },
  });
  // Same range, different content: the typed conflict leaves the fold and receipt untouched,
  // both through the instance and through the RPC stub the queue uses.
  const conflict = { digest: '0'.repeat(64), key: written.key, ackedAt: 456 };
  await expect(
    runInDurableObject(registry, async instance => instance.noteAxiomAcked(stream, 1, 2, conflict))
  ).resolves.toBe('conflict');
  await expect(registry.noteAxiomAcked(stream, 1, 2, conflict)).resolves.toBe('conflict');
  await expect(noteAxiomAcked(env, stream, 1, 2, conflict)).rejects.toThrow(AckConflictError);
  expect(await readState()).toEqual({
    ack: expect.objectContaining({ through: 2 }),
    receipt: { digest: written.digest, key: written.key, ackedAt: 123 },
  });
  // The same digest redelivered is a duplicate, not a conflict, and keeps the first receipt.
  await expect(
    registry.noteAxiomAcked(stream, 1, 2, {
      digest: written.digest,
      key: written.key,
      ackedAt: 999,
    })
  ).resolves.toBe('ok');
  expect((await readState()).receipt).toEqual({
    digest: written.digest,
    key: written.key,
    ackedAt: 123,
  });
});

it('sorts a hot batch by fromSeq so a gap-closing range folds before a higher one', async () => {
  const stream = uniqueStream('batch-hot-sort');
  const registry = getRegistryDOStub(env);
  const ackKey = `axiom_acked:${stream}`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(ackKey, {
      through: 1,
      ahead: Array.from({ length: 64 }, (_, index) => {
        const seq = 3 + index * 2;
        return [seq, seq];
      }),
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
    })
  );
  // 131 is disjoint from the last parked range 129: alone it overflows the 64-range buffer.
  const high = 131;
  const outcomes = await runInDurableObject(registry, async instance => {
    const wrapped = {
      ...env,
      AUDIT_VERIFIER: {
        getByName: () => {
          throw new Error('hot batch must not fall back to pass 2');
        },
      },
    };
    Object.defineProperty(instance, 'env', { value: wrapped });
    try {
      return await instance.noteAxiomAckedBatch([
        { stream, fromSeq: high, toSeq: high },
        { stream, fromSeq: 2, toSeq: 2 },
      ]);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  // Outcomes stay aligned with the input indices even though the fold order is sorted.
  expect(outcomes).toEqual([{ outcome: 'ok' }, { outcome: 'ok' }]);
  const ack = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get<{ through: number; ahead: [number, number][] }>(ackKey)
  );
  expect(ack).toMatchObject({ through: 3 });
  expect(ack?.ahead).toHaveLength(64);
  expect(ack?.ahead.at(-1)).toEqual([high, high]);
});

it('classifies repeated ack streams with one watermark read per stream', async () => {
  const registry = getRegistryDOStub(env);
  const streams = [
    uniqueStream('batch-repeat-a'),
    uniqueStream('batch-repeat-b'),
    uniqueStream('batch-repeat-c'),
  ];
  const digest = '4'.repeat(64);
  const otherDigest = '5'.repeat(64);
  const now = 100_000;
  const rows: Record<string, unknown> = {};
  for (const stream of streams) {
    rows[`axiom_acked:${stream}`] = {
      through: 0,
      ahead: [],
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
      lastPruneAt: now,
      acksSincePrune: 0,
    };
  }
  await runInDurableObject(registry, async (_instance, state) => {
    await state.storage.put(rows);
  });
  const entries = streams.flatMap(stream => [
    { stream, fromSeq: 1, toSeq: 1, receipt: { digest, key: 'k1', ackedAt: now } },
    { stream, fromSeq: 2, toSeq: 2, receipt: { digest, key: 'k2', ackedAt: now } },
    { stream, fromSeq: 1, toSeq: 1, receipt: { digest, key: 'k1-dup', ackedAt: now + 1 } },
    {
      stream,
      fromSeq: 2,
      toSeq: 2,
      receipt: { digest: otherDigest, key: 'k2-conflict', ackedAt: now },
    },
    { stream, fromSeq: 3, toSeq: 3, receipt: { digest, key: 'k3', ackedAt: now } },
  ]);
  const result = await runInDurableObject(registry, async (instance, state) => {
    const counter = countKvGets(state.storage, key => key.startsWith('axiom_acked:'));
    try {
      const outcomes = await instance.noteAxiomAckedBatch(entries);
      return { outcomes, reads: counter.calls() };
    } finally {
      counter.restore();
    }
  });
  expect(result.outcomes).toEqual(
    streams.flatMap(() => [
      { outcome: 'ok' },
      { outcome: 'ok' },
      { outcome: 'ok' },
      { outcome: 'conflict' },
      { outcome: 'ok' },
    ])
  );
  expect(result.reads).toBeLessThanOrEqual(streams.length * 2);
  const stored = await runInDurableObject(registry, async (_instance, state) =>
    Promise.all(
      streams.map(stream =>
        state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
      )
    )
  );
  for (const ack of stored) expect(ack).toMatchObject({ through: 3, ahead: [] });
});

it('isolates per-entry conflict and overflow outcomes in one ack batch', async () => {
  const registry = getRegistryDOStub(env);
  const conflictStream = uniqueStream('batch-conflict');
  const validStream = uniqueStream('batch-valid');
  const overflowStream = uniqueStream('batch-overflow');
  const originalDigest = 'a'.repeat(64);
  const conflictDigest = 'b'.repeat(64);
  const validDigest = 'c'.repeat(64);
  const overflowDigest = 'd'.repeat(64);
  const nextDigest = 'e'.repeat(64);
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put({
      [`axiom_acked:${conflictStream}`]: {
        through: 1,
        ahead: [],
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
      },
      [`axiom_receipt:${conflictStream}:1:1`]: {
        digest: originalDigest,
        key: 'first-key',
        ackedAt: 100,
      },
      [`axiom_acked:${overflowStream}`]: {
        through: 1,
        ahead: Array.from({ length: 64 }, (_, index) => {
          const seq = 3 + index * 2;
          return [seq, seq];
        }),
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
      },
    })
  );
  const outcomes = await registry.noteAxiomAckedBatch([
    {
      stream: conflictStream,
      fromSeq: 1,
      toSeq: 1,
      receipt: { digest: conflictDigest, key: 'conflict-key', ackedAt: 101 },
    },
    {
      stream: validStream,
      fromSeq: 1,
      toSeq: 2,
      receipt: { digest: validDigest, key: 'valid-key', ackedAt: 102 },
    },
    {
      stream: overflowStream,
      fromSeq: 131,
      toSeq: 131,
      receipt: { digest: overflowDigest, key: 'overflow-key', ackedAt: 103 },
    },
    {
      stream: conflictStream,
      fromSeq: 2,
      toSeq: 3,
      receipt: { digest: nextDigest, key: 'next-key', ackedAt: 104 },
    },
  ]);
  expect(outcomes).toEqual([
    { outcome: 'conflict' },
    { outcome: 'ok' },
    { outcome: 'overflow' },
    { outcome: 'ok' },
  ]);
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    conflictAck: await state.storage.get<{ through: number; ahead: [number, number][] }>(
      `axiom_acked:${conflictStream}`
    ),
    conflictReceipt: await state.storage.get(`axiom_receipt:${conflictStream}:1:1`),
    nextReceipt: await state.storage.get(`axiom_receipt:${conflictStream}:2:3`),
    validAck: await state.storage.get(`axiom_acked:${validStream}`),
    validReceipt: await state.storage.get(`axiom_receipt:${validStream}:1:2`),
    overflowAck: await state.storage.get<{ through: number; ahead: [number, number][] }>(
      `axiom_acked:${overflowStream}`
    ),
    overflowReceipt: await state.storage.get(`axiom_receipt:${overflowStream}:131:131`),
  }));
  expect(stored.conflictAck).toMatchObject({ through: 3, ahead: [] });
  expect(stored.conflictReceipt).toEqual({
    digest: originalDigest,
    key: 'first-key',
    ackedAt: 100,
  });
  expect(stored.nextReceipt).toEqual({ digest: nextDigest, key: 'next-key', ackedAt: 104 });
  expect(stored.validAck).toMatchObject({ through: 2, ahead: [] });
  expect(stored.validReceipt).toEqual({ digest: validDigest, key: 'valid-key', ackedAt: 102 });
  expect(stored.overflowAck).toMatchObject({ through: 1 });
  expect(stored.overflowAck?.ahead).toHaveLength(64);
  expect(stored.overflowReceipt).toBeUndefined();
});

it("keeps the newest prune clock when pass 2 merges a stream's deferred prune request", async () => {
  const stream = uniqueStream('batch-prune-merge');
  const registry = getRegistryDOStub(env);
  const ackKey = `axiom_acked:${stream}`;
  const digest = '9'.repeat(64);
  const firstAt = 5_000_000;
  const secondAt = 4_000_000;
  await runInDurableObject(registry, async (_instance, state) => {
    await state.storage.put(ackKey, {
      through: 1,
      ahead: Array.from({ length: 64 }, (_, index) => {
        const seq = 3 + index * 2;
        return [seq, seq];
      }),
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
    });
  });
  await runInDurableObject(getVerifierDOStub(env, stream), (_instance, state) =>
    state.storage.put('legacy_floor', 130)
  );
  const outcomes = await registry.noteAxiomAckedBatch([
    { stream, fromSeq: 1, toSeq: 1, receipt: { digest, key: 'k1', ackedAt: firstAt } },
    { stream, fromSeq: 131, toSeq: 131, receipt: { digest, key: 'k131', ackedAt: secondAt } },
  ]);
  expect(outcomes).toEqual([{ outcome: 'ok' }, { outcome: 'ok' }]);
  const ack = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get<{ through: number; lastPruneAt?: number; acksSincePrune?: number }>(ackKey)
  );
  expect(ack).toMatchObject({ through: 131, lastPruneAt: firstAt, acksSincePrune: 0 });
});

it('carries receipts beyond one bounded prune scan into a follow-up pass', async () => {
  const stream = uniqueStream('batch-prune-excess');
  const registry = getRegistryDOStub(env);
  const ackKey = `axiom_acked:${stream}`;
  const digest = '8'.repeat(64);
  const freshAt = RECEIPT_RETENTION_MS + 10_000;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(ackKey, {
      through: 0,
      ahead: [],
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
    })
  );
  const entries = Array.from({ length: 100 }, (_, index) => {
    const seq = index + 1;
    return {
      stream,
      fromSeq: seq,
      toSeq: seq,
      receipt: {
        digest,
        key: `k${seq}`,
        ackedAt: seq === 100 ? freshAt : 1_000 + seq,
      },
    };
  });
  const outcomes = await registry.noteAxiomAckedBatch(entries);
  expect(outcomes.every(result => result.outcome === 'ok')).toBe(true);
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    ack: await state.storage.get<{
      through: number;
      lastPruneAt?: number;
      acksSincePrune?: number;
    }>(ackKey),
    receipts: [...(await state.storage.list({ prefix: `axiom_receipt:${stream}:` })).keys()],
    cursor: await state.storage.get(`axiom_receipt_prune_cursor:${stream}`),
  }));
  expect(stored.ack).toMatchObject({
    through: 100,
    lastPruneAt: freshAt,
    acksSincePrune: 0,
  });
  expect(stored.receipts).toEqual([`axiom_receipt:${stream}:100:100`]);
  expect(stored.cursor).toBeUndefined();
});

it('deduplicates pass-2 legacyFloor per stream and isolates a failed stream', async () => {
  const registry = getRegistryDOStub(env);
  const good = uniqueStream('batch-floor-good');
  const bad = uniqueStream('batch-floor-bad');
  const calls = new Map<string, number>();
  const outcomes = await runInDurableObject(registry, async instance => {
    const wrapped = {
      ...env,
      AUDIT_VERIFIER: {
        ...env.AUDIT_VERIFIER,
        getByName: (name: string) => {
          calls.set(name, (calls.get(name) ?? 0) + 1);
          if (name === `holes:${bad}`) {
            return {
              legacyFloor: async () => {
                throw new Error('verifier unavailable');
              },
            };
          }
          return env.AUDIT_VERIFIER.getByName(name);
        },
      },
    };
    Object.defineProperty(instance, 'env', { value: wrapped });
    try {
      return await instance.noteAxiomAckedBatch([
        { stream: good, fromSeq: 1, toSeq: 1 },
        { stream: good, fromSeq: 2, toSeq: 2 },
        { stream: bad, fromSeq: 1, toSeq: 1 },
      ]);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect(outcomes).toEqual([
    { outcome: 'ok' },
    { outcome: 'ok' },
    { outcome: 'error', error: 'Error' },
  ]);
  expect(calls.get(`holes:${good}`)).toBe(1);
  expect(calls.get(`holes:${bad}`)).toBe(1);
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    good: await state.storage.get<{ through: number; ahead: [number, number][] }>(
      `axiom_acked:${good}`
    ),
    bad: await state.storage.get(`axiom_acked:${bad}`),
  }));
  expect(stored.good).toMatchObject({ through: 2, ahead: [] });
  expect(stored.bad).toBeUndefined();
});

it('batch below-floor acks keep the standalone throttle and ignore invalid ranges', async () => {
  const stream = uniqueStream('batch-below-floor');
  await runInDurableObject(getVerifierDOStub(env, stream), (_instance, state) =>
    state.storage.put('legacy_floor', 100)
  );
  const registry = getRegistryDOStub(env);
  const digest = '7'.repeat(64);
  const now = RECEIPT_RETENTION_MS + 10_000;
  const outcomes = await registry.noteAxiomAckedBatch([
    { stream, fromSeq: 10, toSeq: 20, receipt: { digest, key: 'first-key', ackedAt: now } },
    { stream, fromSeq: 11, toSeq: 21, receipt: { digest, key: 'second-key', ackedAt: now + 1 } },
    { stream, fromSeq: 0, toSeq: 1, receipt: { digest, key: 'invalid-key', ackedAt: now } },
    { stream, fromSeq: 5, toSeq: 4 },
    { stream, fromSeq: 1.5, toSeq: 2 },
  ]);
  expect(outcomes).toEqual([
    { outcome: 'ok' },
    { outcome: 'ok' },
    { outcome: 'ok' },
    { outcome: 'ok' },
    { outcome: 'ok' },
  ]);
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    ack: await state.storage.get(`axiom_acked:${stream}`),
    throttle: await state.storage.get(`axiom_receipt_prune_throttle:${stream}`),
    receipts: [...(await state.storage.list({ prefix: `axiom_receipt:${stream}:` })).keys()].sort(),
  }));
  expect(stored.ack).toBeUndefined();
  expect(stored.throttle).toMatchObject({ lastPruneAt: now + 1, acksSincePrune: 0 });
  expect(stored.receipts).toEqual([
    `axiom_receipt:${stream}:10:20`,
    `axiom_receipt:${stream}:11:21`,
  ]);
});

it('rejects a malformed batch receipt with TypeError before committing any entry', async () => {
  const registry = getRegistryDOStub(env);
  const good = uniqueStream('batch-malformed-good');
  const bad = uniqueStream('batch-malformed-bad');
  const rejected = await runInDurableObject(registry, async instance => {
    try {
      await instance.noteAxiomAckedBatch([
        { stream: good, fromSeq: 1, toSeq: 1 },
        {
          stream: bad,
          fromSeq: 1,
          toSeq: 1,
          receipt: { digest: 'not-hex', key: 'k', ackedAt: 1 },
        },
      ]);
      return null;
    } catch (error) {
      return {
        isTypeError: error instanceof TypeError,
        message: error instanceof Error ? error.message : '',
      };
    }
  });
  expect(rejected).toEqual({ isTypeError: true, message: 'invalid axiom ack receipt' });
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    good: await state.storage.get(`axiom_acked:${good}`),
    bad: await state.storage.get(`axiom_acked:${bad}`),
  }));
  expect(stored).toEqual({ good: undefined, bad: undefined });
});

it('prunes folded receipts older than the retention window on the next ack', async () => {
  const stream = uniqueStream('receipt-prune');
  const registry = getRegistryDOStub(env);
  const now = RECEIPT_RETENTION_MS + 10_000;
  const old = 'a'.repeat(64);
  const recent = 'b'.repeat(64);
  const ahead = 'c'.repeat(64);
  const fresh = 'd'.repeat(64);
  await runInDurableObject(registry, async (_instance, state) => {
    await state.storage.put({
      // Folded (toSeq 2) and older than the retention window at `now`: pruned.
      [`axiom_receipt:${stream}:1:2`]: { digest: old, key: 'old-key', ackedAt: 0 },
      // Folded but acked recently relative to `now`: kept.
      [`axiom_receipt:${stream}:3:4`]: {
        digest: recent,
        key: 'recent-key',
        ackedAt: now - 1_000,
      },
      // Old, but still ahead of the watermark this ack folds to (4): kept.
      [`axiom_receipt:${stream}:9:10`]: { digest: ahead, key: 'ahead-key', ackedAt: 0 },
    });
  });

  await registry.noteAxiomAcked(stream, 1, 4, { digest: fresh, key: 'fresh-key', ackedAt: now });

  const receipts = await runInDurableObject(registry, async (_instance, state) => {
    const entries = await state.storage.list<{ digest: string; ackedAt: number }>({
      prefix: `axiom_receipt:${stream}:`,
    });
    return {
      through: (await state.storage.get<{ through: number }>(`axiom_acked:${stream}`))?.through,
      keys: [...entries.keys()].sort(),
      digests: [...entries.values()].map(value => value.digest).sort(),
    };
  });
  expect(receipts.through).toBe(4);
  expect(receipts.keys).toEqual([
    `axiom_receipt:${stream}:1:4`,
    `axiom_receipt:${stream}:3:4`,
    `axiom_receipt:${stream}:9:10`,
  ]);
  expect(receipts.digests).toEqual([recent, ahead, fresh].sort());
});

it('wraps the receipt prune cursor past the lexicographically last key instead of stalling', async () => {
  const stream = uniqueStream('receipt-prune-cursor-wrap');
  const registry = getRegistryDOStub(env);
  const ackedAt = 10_000;
  const digest = 'e'.repeat(64);
  const cursorKey = `axiom_receipt_prune_cursor:${stream}`;
  // One entry past a full 64-entry scan page. Keys `1:1`..`65:65` sort lexicographically,
  // so `9:9` is the last key overall and `8:8` is the last key of the first page: the
  // `limit + 1` lookahead must report a next page there and set the cursor on `8:8`.
  await runInDurableObject(registry, async (_instance, state) => {
    const rows: Record<string, unknown> = {
      [`axiom_acked:${stream}`]: {
        through: 65,
        ahead: [],
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
      },
    };
    for (let seq = 1; seq <= 65; seq += 1) {
      rows[`axiom_receipt:${stream}:${seq}:${seq}`] = { digest, key: `k${seq}`, ackedAt };
    }
    await state.storage.put(rows);
  });
  const ack = (at: number) =>
    registry.noteAxiomAcked(stream, 9, 9, { digest, key: 'k9', ackedAt: at });
  const readPruneState = () =>
    runInDurableObject(registry, async (_instance, state) => ({
      cursor: await state.storage.get<string>(cursorKey),
      receiptCount: (await state.storage.list({ prefix: `axiom_receipt:${stream}:` })).size,
    }));

  // First sight scans a full page, prunes nothing recent, and the lookahead sees the
  // one remaining key, so the cursor lands on the page's last key, `8:8`.
  await ack(ackedAt);
  await expect(readPruneState()).resolves.toEqual({
    cursor: `axiom_receipt:${stream}:8:8`,
    receiptCount: 65,
  });

  // Once the prune interval elapses, the next scan starts after `8:8`, reaches the
  // lexicographically last key `9:9`, and finds nothing past it: the cursor is cleared
  // (wraps) instead of stalling on `9:9` forever, and still nothing recent is pruned.
  await ack(ackedAt + RECEIPT_PRUNE_INTERVAL_MS);
  await expect(readPruneState()).resolves.toEqual({ cursor: undefined, receiptCount: 65 });

  // Once the receipts age past retention and another interval elapses, the wrapped
  // cursor rescans from the beginning and prunes the first page; the follow-up pass
  // prunes the last key and clears the cursor instead of leaving a stale one on `9:9`.
  await ack(ackedAt + RECEIPT_RETENTION_MS + RECEIPT_PRUNE_INTERVAL_MS);
  await expect(readPruneState()).resolves.toEqual({
    cursor: `axiom_receipt:${stream}:8:8`,
    receiptCount: 1,
  });
  await ack(ackedAt + RECEIPT_RETENTION_MS + RECEIPT_PRUNE_INTERVAL_MS * 2);
  await expect(readPruneState()).resolves.toEqual({ cursor: undefined, receiptCount: 0 });
});

it('throttles receipt pruning across consecutive acks', async () => {
  const stream = uniqueStream('receipt-prune-throttle');
  const registry = getRegistryDOStub(env);
  const digest = 'f'.repeat(64);
  const now = 100_000;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(`axiom_acked:${stream}`, {
      through: 0,
      ahead: [],
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
      lastPruneAt: now,
      acksSincePrune: 0,
    })
  );
  const result = await runInDurableObject(registry, async (instance, state) => {
    const counter = countKvLists(state.storage);
    try {
      for (let seq = 1; seq <= 5; seq += 1) {
        await instance.noteAxiomAcked(stream, seq, seq, {
          digest,
          key: `k${seq}`,
          ackedAt: now,
        });
      }
      return {
        listCalls: counter.calls(),
        ack: await state.storage.get<{
          through: number;
          lastPruneAt: number;
          acksSincePrune: number;
        }>(`axiom_acked:${stream}`),
        receipts: (await state.storage.list({ prefix: `axiom_receipt:${stream}:` })).size,
      };
    } finally {
      counter.restore();
    }
  });
  expect(result).toEqual({
    listCalls: 0,
    ack: expect.objectContaining({ through: 5, lastPruneAt: now, acksSincePrune: 5 }),
    receipts: 5,
  });
});

it('triggers a receipt prune pass after enough new receipts without waiting for time', async () => {
  const stream = uniqueStream('receipt-prune-ack-count');
  const registry = getRegistryDOStub(env);
  const digest = '1'.repeat(64);
  const now = 100_000;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(`axiom_acked:${stream}`, {
      through: 0,
      ahead: [],
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
      lastPruneAt: now,
      acksSincePrune: 0,
    })
  );
  const lastSeq = RECEIPT_PRUNE_ACK_INTERVAL;
  const result = await runInDurableObject(registry, async (instance, state) => {
    const counter = countKvLists(state.storage);
    try {
      for (let seq = 1; seq < lastSeq; seq += 1) {
        await instance.noteAxiomAcked(stream, seq, seq, {
          digest,
          key: `k${seq}`,
          ackedAt: now,
        });
      }
      const beforeTrigger = counter.calls();
      await instance.noteAxiomAcked(stream, lastSeq, lastSeq, {
        digest,
        key: `k${lastSeq}`,
        ackedAt: now,
      });
      return {
        beforeTrigger,
        afterTrigger: counter.calls(),
        ack: await state.storage.get<{
          lastPruneAt: number;
          acksSincePrune: number;
        }>(`axiom_acked:${stream}`),
      };
    } finally {
      counter.restore();
    }
  });
  expect(result).toEqual({
    beforeTrigger: 0,
    afterTrigger: 1,
    ack: expect.objectContaining({ lastPruneAt: now, acksSincePrune: 0 }),
  });
});

it('prunes folded receipts once the prune interval elapses', async () => {
  const stream = uniqueStream('receipt-prune-interval');
  const registry = getRegistryDOStub(env);
  const digest = '2'.repeat(64);
  const start = RECEIPT_RETENTION_MS + 10_000;
  const prefix = `axiom_receipt:${stream}:`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put({
      [`axiom_acked:${stream}`]: {
        through: 2,
        ahead: [],
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
        lastPruneAt: start,
        acksSincePrune: 0,
      },
      [`${prefix}1:2`]: { digest, key: 'old-key', ackedAt: 0 },
    })
  );
  const receiptCount = () =>
    runInDurableObject(
      registry,
      async (_instance, state) => (await state.storage.list({ prefix })).size
    );
  // Still inside the throttle window: the old folded receipt is not scanned or pruned.
  await registry.noteAxiomAcked(stream, 1, 2, {
    digest,
    key: 'old-key',
    ackedAt: start + RECEIPT_PRUNE_INTERVAL_MS - 1,
  });
  await expect(receiptCount()).resolves.toBe(1);
  // The interval elapses: one bounded pass deletes the expired folded receipt.
  await registry.noteAxiomAcked(stream, 1, 2, {
    digest,
    key: 'old-key',
    ackedAt: start + RECEIPT_PRUNE_INTERVAL_MS,
  });
  await expect(receiptCount()).resolves.toBe(0);
  const ack = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get<{ lastPruneAt: number; acksSincePrune: number }>(`axiom_acked:${stream}`)
  );
  expect(ack).toMatchObject({
    lastPruneAt: start + RECEIPT_PRUNE_INTERVAL_MS,
    acksSincePrune: 0,
  });
});

it('throttles receipt pruning for below-floor acks that never materialize an ack row', async () => {
  const stream = uniqueStream('receipt-prune-below-floor');
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, (_instance, state) => state.storage.put('legacy_floor', 100));
  const registry = getRegistryDOStub(env);
  const digest = '5'.repeat(64);
  const now = RECEIPT_RETENTION_MS + 10_000;
  const prefix = `axiom_receipt:${stream}:`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(`${prefix}1:2`, { digest, key: 'old-key', ackedAt: 0 })
  );
  const calls = await runInDurableObject(registry, async (instance, state) => {
    const counter = countKvLists(state.storage);
    try {
      await instance.noteAxiomAcked(stream, 10, 20, { digest, key: 'first-key', ackedAt: now });
      const afterFirst = counter.calls();
      await instance.noteAxiomAcked(stream, 11, 21, {
        digest,
        key: 'second-key',
        ackedAt: now + 1,
      });
      return { afterFirst, afterSecond: counter.calls() };
    } finally {
      counter.restore();
    }
  });
  expect(calls).toEqual({ afterFirst: 1, afterSecond: 1 });
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    ack: await state.storage.get(`axiom_acked:${stream}`),
    receipts: [...(await state.storage.list({ prefix })).keys()].sort(),
  }));
  expect(stored.ack).toBeUndefined();
  expect(stored.receipts).toEqual([`${prefix}10:20`, `${prefix}11:21`]);
});

it('keeps a committed ack when receipt pruning fails and retries the prune on the next ack', async () => {
  const stream = uniqueStream('receipt-prune-failure');
  const registry = getRegistryDOStub(env);
  const digest = '6'.repeat(64);
  const start = RECEIPT_RETENTION_MS + 10_000;
  const now = start + RECEIPT_PRUNE_INTERVAL_MS;
  const prefix = `axiom_receipt:${stream}:`;
  const ackKey = `axiom_acked:${stream}`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put({
      [ackKey]: {
        through: 2,
        ahead: [],
        baselineSeq: 0,
        baselineAt: 0,
        baselineSeeded: false,
        lastPruneAt: start,
        acksSincePrune: 0,
      },
      [`${prefix}1:2`]: { digest, key: 'old-key', ackedAt: 0 },
    })
  );
  const logs = captureLogs();
  const failed = await runInDurableObject(registry, async (instance, state) => {
    const restore = failNextKvList(state.storage, prefix);
    try {
      const outcome = await instance.noteAxiomAcked(stream, 1, 2, {
        digest,
        key: 'old-key',
        ackedAt: now,
      });
      return {
        outcome,
        ack: await state.storage.get<{ lastPruneAt: number; acksSincePrune: number }>(ackKey),
        receipt: await state.storage.get(`${prefix}1:2`),
      };
    } finally {
      restore();
    }
  });
  expect(failed.outcome).toBe('ok');
  expect(failed.ack).toMatchObject({ lastPruneAt: start, acksSincePrune: 0 });
  expect(failed.receipt).toBeDefined();
  expect(logs.events()).toContain('audit_relay.receipt_prune_failed');

  await registry.noteAxiomAcked(stream, 1, 2, {
    digest,
    key: 'old-key',
    ackedAt: now + 1,
  });
  const retried = await runInDurableObject(registry, async (_instance, state) => ({
    ack: await state.storage.get<{ lastPruneAt: number; acksSincePrune: number }>(ackKey),
    receipt: await state.storage.get(`${prefix}1:2`),
  }));
  expect(retried.receipt).toBeUndefined();
  expect(retried.ack).toMatchObject({ lastPruneAt: now + 1, acksSincePrune: 0 });
});

it('does not materialize an ack row for a below-floor initial ack', async () => {
  const stream = uniqueStream('custody-below-floor-initial');
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, (_instance, state) => state.storage.put('legacy_floor', 100));
  const registry = getRegistryDOStub(env);
  const key = `axiom_acked:${stream}`;
  const digest = '3'.repeat(64);
  await registry.noteAxiomAcked(stream, 10, 20, { digest, key: 'old-key', ackedAt: 100_000 });
  const afterInitial = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get(key)
  );
  expect(afterInitial).toBeUndefined();

  await registry.noteAxiomAcked(stream, 101, 105, { digest, key: 'new-key', ackedAt: 100_001 });
  const ack = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get<{ through: number; ahead: [number, number][] }>(key)
  );
  expect(ack).toMatchObject({ through: 105, ahead: [] });
});

it('refuses an ack it cannot keep instead of dropping it from the ahead buffer', async () => {
  const stream = uniqueStream('custody-ahead-full');
  const registry = getRegistryDOStub(env);
  const readAck = () =>
    runInDurableObject(registry, async (_instance, state) =>
      state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
    );
  await registry.noteAxiomAcked(stream, 1, 1);
  for (let index = 0; index < 64; index += 1) {
    const seq = 3 + index * 2;
    await registry.noteAxiomAcked(stream, seq, seq);
  }
  const full = await readAck();
  expect(full).toMatchObject({ through: 1 });
  expect(full?.ahead).toHaveLength(64);

  // A 65th disjoint range would be sliced off, and the queue would ack a batch whose watermark
  // note never landed. It must fail the delivery instead, leaving the stored row untouched. The
  // awaited instance call keeps this assertion on the object's own rejection.
  const overflowing = 3 + 64 * 2;
  await expect(
    runInDurableObject(registry, async instance =>
      instance.noteAxiomAcked(stream, overflowing, overflowing)
    )
  ).rejects.toThrow(/axiom ack ahead buffer full/);
  const afterRefusal = await readAck();
  expect(afterRefusal).toMatchObject({ through: 1 });
  expect(afterRefusal?.ahead).toHaveLength(64);
  expect(afterRefusal?.ahead.at(-1)).toEqual([overflowing - 2, overflowing - 2]);

  // Closing every gap lets the retried receipt land and the watermark reach the archived head.
  for (let index = 0; index < 65; index += 1) {
    const seq = 2 + index * 2;
    await registry.noteAxiomAcked(stream, seq, seq);
  }
  await registry.noteAxiomAcked(stream, overflowing, overflowing);
  await expect(readAck()).resolves.toMatchObject({ through: overflowing, ahead: [] });
});

it('refreshes the saved verifier floor before refusing an overflowing ack', async () => {
  const stream = uniqueStream('custody-ahead-refresh');
  const registry = getRegistryDOStub(env);
  const key = `axiom_acked:${stream}`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(key, {
      through: 1,
      ahead: Array.from({ length: 64 }, (_, index) => {
        const seq = 3 + index * 2;
        return [seq, seq];
      }),
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
    })
  );
  await runInDurableObject(getVerifierDOStub(env, stream), (_instance, state) =>
    state.storage.put('legacy_floor', 130)
  );

  await expect(registry.noteAxiomAcked(stream, 131, 131)).resolves.toBe('ok');
  const ack = await runInDurableObject(registry, (_instance, state) => state.storage.get(key));
  expect(ack).toMatchObject({ through: 131, ahead: [] });
});

it('refreshes the saved verifier floor so a batched overflowing ack folds and persists its receipt', async () => {
  const stream = uniqueStream('batch-ahead-refresh');
  const registry = getRegistryDOStub(env);
  const key = `axiom_acked:${stream}`;
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(key, {
      through: 1,
      ahead: Array.from({ length: 64 }, (_, index) => {
        const seq = 3 + index * 2;
        return [seq, seq];
      }),
      baselineSeq: 0,
      baselineAt: 0,
      baselineSeeded: false,
    })
  );
  await runInDurableObject(getVerifierDOStub(env, stream), (_instance, state) =>
    state.storage.put('legacy_floor', 130)
  );
  const digest = '5'.repeat(64);
  const outcomes = await registry.noteAxiomAckedBatch([
    {
      stream,
      fromSeq: 131,
      toSeq: 131,
      receipt: { digest, key: 'refresh-key', ackedAt: 123 },
    },
  ]);
  expect(outcomes).toEqual([{ outcome: 'ok' }]);
  const stored = await runInDurableObject(registry, async (_instance, state) => ({
    ack: await state.storage.get<{ through: number; ahead: [number, number][] }>(key),
    receipt: await state.storage.get(`axiom_receipt:${stream}:131:131`),
  }));
  expect(stored.ack).toMatchObject({ through: 131, ahead: [] });
  expect(stored.receipt).toEqual({ digest, key: 'refresh-key', ackedAt: 123 });
});

it('an ack before the first sweep seeds above the legacy registry head', async () => {
  const stream = uniqueStream('custody-legacy-head-ack');
  const registry = getRegistryDOStub(env);
  await runInDurableObject(registry, (_instance, state) =>
    state.storage.put(`head:${stream}`, { seq: 50913 })
  );
  const readAck = () =>
    runInDurableObject(registry, async (_instance, state) =>
      state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
    );
  // The first ack lands before any custody sweep seeds a baseline: the registry head
  // is its starting watermark, so the contiguous range folds straight through.
  await registry.noteAxiomAcked(stream, 50914, 50916);
  await expect(readAck()).resolves.toMatchObject({ through: 50916, ahead: [] });
  await expect(registry.legacyFloor(stream)).resolves.toBe(50913);
});

it.each([undefined, 50900])(
  'an ack advances above the saved verifier floor when the registry head is %s',
  async head => {
    const stream = uniqueStream('custody-verifier-floor-ack');
    const verifier = getVerifierDOStub(env, stream);
    await runInDurableObject(verifier, (_instance, state) =>
      state.storage.put('legacy_floor', 50913)
    );

    const registry = getRegistryDOStub(env);
    if (head !== undefined) {
      await runInDurableObject(registry, (_instance, state) =>
        state.storage.put(`head:${stream}`, { seq: head })
      );
    }
    await registry.noteAxiomAcked(stream, 50914, 50916);

    const readAck = () =>
      runInDurableObject(registry, (_instance, state) =>
        state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
      );
    await expect(readAck()).resolves.toMatchObject({ through: 50916, ahead: [] });

    await runInDurableObject(registry, async instance => {
      Object.defineProperty(instance, 'env', {
        value: {
          ...env,
          AUDIT_VERIFIER: {
            getByName: () => {
              throw new Error('verifier unavailable');
            },
          },
        },
      });
      try {
        expect(await instance.noteAxiomAcked(stream, 50917, 50918)).toBe('ok');
      } finally {
        Object.defineProperty(instance, 'env', { value: env });
      }
    });
    await expect(readAck()).resolves.toMatchObject({ through: 50918, ahead: [] });
  }
);

it('an ack row below the persisted verifier floor folds on the first sweep', async () => {
  const stream = uniqueStream('custody-persisted-floor');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(50914, 50914, stream));
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, async (_instance, state) => {
    const holes: HoleScanState = {
      legacyFloor: 50913,
      highSeq: 50920,
      holes: [],
      next: 'forward',
    };
    await state.storage.put('sequence_holes', holes);
    await state.storage.put('scan_complete', true);
  });
  const registry = getRegistryDOStub(env);
  // The ack row has a watermark below the verifier floor, with real receipts parked in `ahead`.
  await runInDurableObject(registry, async (_instance, state) => {
    await state.storage.put(`axiom_acked:${stream}`, {
      through: 10,
      ahead: [[50914, 50920]],
      baselineSeq: 10,
      baselineAt: 0,
      baselineSeeded: false,
    });
  });
  await registry.stsBundleCustody();
  const ack = await runInDurableObject(registry, async (_instance, state) =>
    state.storage.get<{ through: number; ahead: [number, number][] }>(`axiom_acked:${stream}`)
  );
  expect(ack).toMatchObject({ through: 50920, ahead: [] });
});

it('a pre-existing stream stays pending until its 744h rollout warm-up expires', async () => {
  freezeClock();
  const stream = uniqueStream('custody-baseline');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, async (_instance, state) => {
    const holes: HoleScanState = { legacyFloor: 0, highSeq: 50, holes: [], next: 'forward' };
    await state.storage.put('sequence_holes', holes);
    await state.storage.put('scan_complete', true);
  });
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  // First sighting seeded the baseline at the archived head; warm-up keeps it pending.
  expect(before.directAxiomPending).toBeGreaterThanOrEqual(1);
  await registry.noteAxiomAcked(stream, 51, 55);
  const warming = await registry.stsBundleCustody();
  expect(warming.directAxiomPending).toBe(before.directAxiomPending);
  const warmupMs = 744 * 60 * 60 * 1000;
  const setBaselineAge = (ageMs: number) =>
    runInDurableObject(registry, async (_instance, state) => {
      const key = `axiom_acked:${stream}`;
      const ack = await state.storage.get<{ baselineAt: number }>(key);
      if (ack === undefined) throw new Error('baseline missing');
      await state.storage.put(key, { ...ack, baselineAt: Date.now() - ageMs });
    });
  await setBaselineAge(warmupMs - 1);
  expect((await registry.stsBundleCustody()).directAxiomPending).toBe(before.directAxiomPending);
  // Every in-window batch now has an ack receipt (through 55 >= head 50, nothing ahead).
  await setBaselineAge(warmupMs);
  const healed = await registry.stsBundleCustody();
  expect(healed.directAxiomPending).toBe(before.directAxiomPending - 1);
  const ack = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get(`axiom_acked:${stream}`)
  );
  expect(ack).toMatchObject({
    through: 55,
    ahead: [],
    baselineSeq: 0,
    baselineAt: 0,
    baselineSeeded: true,
  });
});

it('a brand-new stream swept mid-flight clears the instant its receipt lands', async () => {
  const stream = uniqueStream('custody-new-stream');
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 5, stream));
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, async (_instance, state) => {
    const holes: HoleScanState = { legacyFloor: 0, highSeq: 5, holes: [], next: 'forward' };
    await state.storage.put('sequence_holes', holes);
    await state.storage.put('scan_complete', true);
  });
  // The sweep runs between the R2 write and the Axiom receipt: baseline seeded at the
  // head, real watermark still at the floor, custody pending.
  const midFlight = await registry.stsBundleCustody();
  expect(midFlight.directAxiomPending).toBe(before.directAxiomPending + 1);
  const midFlightAck = await runInDurableObject(registry, (_instance, state) =>
    state.storage.get(`axiom_acked:${stream}`)
  );
  expect(midFlightAck).toMatchObject({
    through: 0,
    ahead: [],
    baselineSeq: 5,
    baselineSeeded: true,
  });
  // The receipt lands and reaches the baseline: warm-up clears immediately, no 744h wait.
  await registry.noteAxiomAcked(stream, 1, 5);
  const after = await registry.stsBundleCustody();
  expect(after.directAxiomPending).toBe(before.directAxiomPending);
  const ack = await runInDurableObject(registry, async (_instance, state) =>
    state.storage.get<{ through: number; baselineAt: number; baselineSeeded: boolean }>(
      `axiom_acked:${stream}`
    )
  );
  expect(ack).toMatchObject({ through: 5, baselineAt: 0, baselineSeeded: true });
});

it('a truncated first sweep does not seed the baseline; a complete one seeds the true head', async () => {
  const stream = uniqueStream('custody-truncated-seed');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const registry = getRegistryDOStub(env);
  const readAck = () =>
    runInDurableObject(registry, async (_instance, state) =>
      state.storage.get<{ baselineSeeded: boolean; baselineSeq: number }>(`axiom_acked:${stream}`)
    );
  // Verifier reports an incomplete scan: custody must not seed from its head.
  await runInDurableObject(registry, async instance => {
    const wrapped = {
      ...env,
      AUDIT_VERIFIER: {
        ...env.AUDIT_VERIFIER,
        getByName: (name: string) => {
          const real = env.AUDIT_VERIFIER.getByName(name);
          if (!name.endsWith(stream)) return real;
          return {
            check: async () => ({
              complete: false,
              unresolvedHoles: 0,
              highSeq: 50,
              legacyFloor: 0,
            }),
          };
        },
      },
    };
    Object.defineProperty(instance, 'env', { value: wrapped });
    try {
      const totals = await instance.stsBundleCustody();
      expect(totals.incompleteScans).toBeGreaterThanOrEqual(1);
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect((await readAck())?.baselineSeeded).not.toBe(true);
  // A subsequent complete sweep seeds at the true archived head.
  await registry.stsBundleCustody();
  expect(await readAck()).toMatchObject({ baselineSeeded: true, baselineSeq: 1 });
});

it('folds an ack that arrives while a verifier check is pending', async () => {
  const stream = uniqueStream('custody-ack-mid-check');
  const registry = getRegistryDOStub(env);
  const before = await registry.stsBundleCustody();
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 5, stream));
  const verifier = getVerifierDOStub(env, stream);
  await runInDurableObject(verifier, async (_instance, state) => {
    const holes: HoleScanState = { legacyFloor: 0, highSeq: 5, holes: [], next: 'forward' };
    await state.storage.put('sequence_holes', holes);
  });
  const result = await runInDurableObject(registry, async (instance, state) => {
    const wrapped = {
      ...env,
      AUDIT_VERIFIER: {
        ...env.AUDIT_VERIFIER,
        getByName: (name: string) => {
          const real = env.AUDIT_VERIFIER.getByName(name);
          if (!name.endsWith(stream)) return real;
          return {
            legacyFloor: async () => 0,
            check: async () => {
              await instance.noteAxiomAcked(stream, 1, 5);
              return { complete: true, unresolvedHoles: 0, highSeq: 5, legacyFloor: 0 };
            },
          };
        },
      },
    };
    Object.defineProperty(instance, 'env', { configurable: true, value: wrapped });
    try {
      const totals = await instance.stsBundleCustody();
      const ack = await state.storage.get(`axiom_acked:${stream}`);
      return { totals, ack };
    } finally {
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect(result.totals.directAxiomPending).toBe(before.directAxiomPending);
  expect(result.ack).toMatchObject({
    through: 5,
    ahead: [],
    baselineSeq: 0,
    baselineAt: 0,
    baselineSeeded: true,
  });
});

it('deliverBatch notes the Axiom ack only after ingestion succeeds', async () => {
  const stream = uniqueStream('custody-deliver-ack');
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
  await deliverBatch(env, auditBatch(1, 2, stream));
  const acked = await runInDurableObject(getRegistryDOStub(env), async (_instance, state) =>
    state.storage.get(`axiom_acked:${stream}`)
  );
  expect(acked).toMatchObject({ through: 2 });
});

it('deliverBatch refuses to settle when the ack note cannot be persisted', async () => {
  const stream = uniqueStream('custody-note-fails');
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
  const failing: Env = {
    ...env,
    AUDIT_REGISTRY: {
      ...env.AUDIT_REGISTRY,
      getByName: () => ({
        noteAxiomAcked: async () => {
          throw new Error('registry unavailable');
        },
      }),
    } as unknown as Env['AUDIT_REGISTRY'],
  };
  await expect(deliverBatch(failing, auditBatch(1, 1, stream))).rejects.toMatchObject({
    kind: 'unavailable',
  });
});

it('narrows and paginates STS custody storage listings across pages', async () => {
  await clearArchivedStsStreams();
  const streamA = uniqueStream('custody-paged-a');
  const streamB = uniqueStream('custody-paged-b');
  const page1 = new Map<string, unknown>([[`head:${streamA}`, {}]]);
  for (let index = 0; index < CUSTODY_LIST_PAGE_SIZE; index += 1) {
    page1.set(`head:sts:production:other:${index}`, {});
  }
  const firstPageKeys = [...page1.keys()];
  const cursorKey = firstPageKeys[CUSTODY_LIST_PAGE_SIZE - 1];
  const page2 = new Map<string, unknown>([
    [firstPageKeys[CUSTODY_LIST_PAGE_SIZE], {}],
    [`head:${streamB}`, {}],
    ['head:sts:production:other:tail', {}],
  ]);
  const custody = new Map<string, unknown>([[`custody_stream:${streamB}`, true]]);
  const acked = new Map<string, unknown>([
    [`axiom_acked:${streamB}`, { through: 1, ahead: [] }],
    ['axiom_acked:sts:production:other', { through: 1, ahead: [] }],
  ]);
  const registry = getRegistryDOStub(env);
  const result = await runInDurableObject(registry, async (instance, state) => {
    const stub = stubStorageList(state.storage, options => {
      if (options.prefix === 'head:sts:') {
        return options.startAfter === undefined ? page1 : page2;
      }
      if (options.prefix === 'custody_stream:sts:') return custody;
      if (options.prefix === 'axiom_acked:sts:') return acked;
      return undefined;
    });
    try {
      return { totals: await instance.stsBundleCustody(), calls: stub.calls };
    } finally {
      stub.restore();
    }
  });
  expect(result.totals.streamsChecked).toBe(2);
  expect(result.calls.map(call => call.prefix).sort()).toEqual([
    'axiom_acked:sts:',
    'custody_stream:sts:',
    'head:sts:',
    'head:sts:',
  ]);
  expect(result.calls.every(call => call.limit === CUSTODY_LIST_PAGE_SIZE + 1)).toBe(true);
  const headCalls = result.calls.filter(call => call.prefix === 'head:sts:');
  expect(headCalls).toHaveLength(2);
  expect(headCalls[0]?.startAfter).toBeUndefined();
  expect(headCalls[1]?.startAfter).toBe(cursorKey);
});

it('pages the durable custody inventory without dropping streams at a page boundary', async () => {
  const registry = getRegistryDOStub(env);
  const keys = Array.from(
    { length: 129 },
    (_, index) => `custody_stream:stream-${String(index).padStart(3, '0')}`
  );
  await runInDurableObject(registry, async (instance, state) => {
    const calls: StorageListOptions[] = [];
    const stub = stubStorageList(state.storage, options => {
      if (options.prefix !== 'custody_stream:') return undefined;
      calls.push(options);
      const start = options.startAfter === undefined ? 0 : keys.indexOf(options.startAfter) + 1;
      const page = keys.slice(start, start + (options.limit ?? keys.length));
      return new Map(page.map(key => [key, true]));
    });
    try {
      const first = await instance.listCustodyStreamsPage(undefined, 128);
      const second = await instance.listCustodyStreamsPage(first.cursor, 128);
      expect(first.streams).toEqual(
        keys.slice(0, 128).map(key => key.slice('custody_stream:'.length))
      );
      expect(first.cursor).toBe(keys[127]);
      expect(second.streams).toEqual(['stream-128']);
      expect(second.cursor).toBeUndefined();
      expect(calls).toEqual([
        { prefix: 'custody_stream:', limit: 129 },
        { prefix: 'custody_stream:', limit: 129, startAfter: keys[127] },
      ]);
    } finally {
      stub.restore();
    }
  });
});

it('reuses valid prefetched holes and skips archive listing only when supplied', async () => {
  const streamA = uniqueStream('prefetch-a');
  const streamB = uniqueStream('prefetch-b');
  const valid = { complete: true, unresolvedHoles: 3, highSeq: 10, legacyFloor: 2 };
  const invalid = { complete: true, unresolvedHoles: -1, highSeq: 10, legacyFloor: 2 };
  const checked: string[] = [];
  let archiveLists = 0;
  const registry = getRegistryDOStub(env);
  await runInDurableObject(registry, async (instance, state) => {
    const headKeys = new Map([
      [`head:${streamA}`, {}],
      [`head:${streamB}`, {}],
    ]);
    const stub = stubStorageList(state.storage, options => {
      if (options.prefix === 'head:sts:') return headKeys;
      if (options.prefix === 'custody_stream:sts:') return new Map();
      if (options.prefix === 'axiom_acked:sts:') return new Map();
      return undefined;
    });
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async () => {
            archiveLists += 1;
            return { delimitedPrefixes: [], objects: [], truncated: false };
          },
        },
        AUDIT_VERIFIER: {
          ...env.AUDIT_VERIFIER,
          getByName: () => ({
            check: async (stream: string) => {
              checked.push(stream);
              return { complete: true, unresolvedHoles: 1, highSeq: 20, legacyFloor: 0 };
            },
            legacyFloor: async () => 0,
          }),
        },
        AUDIT_STREAM: {
          ...env.AUDIT_STREAM,
          getByName: () => ({
            custodyCounts: async () => ({ hotCopyParked: 0, axiomOwed: 0 }),
          }),
        },
      },
    });
    try {
      const reused = await instance.stsBundleCustody(undefined, {
        prefetchedHoles: { [streamA]: valid, [streamB]: invalid },
        archiveStsStreams: [streamA, streamB],
      });
      expect(checked).toEqual([streamB]);
      expect(archiveLists).toBe(0);
      expect(reused.sequenceHoles).toBe(4);
      expect(reused.streamsChecked).toBe(2);

      const fresh = await instance.stsBundleCustody();
      expect(archiveLists).toBe(1);
      expect(checked).toEqual([streamB, streamA, streamB]);
      expect(fresh.streamsChecked).toBe(2);
    } finally {
      stub.restore();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('reuses a sweep hole check in the hourly custody tally', async () => {
  const stream = `sts:production:bundle:aaa-${crypto.randomUUID()}`;
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const originalCheck = VerifierDO.prototype.check;
  let checks = 0;
  vi.spyOn(VerifierDO.prototype, 'check').mockImplementation(function (
    this: VerifierDO,
    checkedStream,
    capability
  ) {
    if (checkedStream === stream) checks += 1;
    return originalCheck.call(this, checkedStream, capability);
  });
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);

  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);

  expect(checks).toBe(1);
});

it('maintains a bounded inventory snapshot across hourly tallies', async () => {
  const streamFromCustody = uniqueStream('cache-custody');
  const streamFromAck = uniqueStream('cache-ack');
  const registry = getRegistryDOStub(env);
  await runInDurableObject(registry, async (instance, state) => {
    (instance as unknown as { stsBundleInventoryCache?: unknown }).stsBundleInventoryCache =
      undefined;
    let storageLists = 0;
    const stub = stubStorageList(state.storage, options => {
      if (
        options.prefix === 'head:sts:' ||
        options.prefix === 'custody_stream:sts:' ||
        options.prefix === 'axiom_acked:sts:'
      ) {
        storageLists += 1;
        return new Map();
      }
      return undefined;
    });
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async () => ({ delimitedPrefixes: [], objects: [], truncated: false }),
        },
        AUDIT_VERIFIER: {
          ...env.AUDIT_VERIFIER,
          getByName: () => ({
            check: async () => ({
              complete: true,
              unresolvedHoles: 0,
              highSeq: 1,
              legacyFloor: 0,
            }),
            legacyFloor: async () => 0,
          }),
        },
        AUDIT_STREAM: {
          ...env.AUDIT_STREAM,
          getByName: () => ({
            custodyCounts: async () => ({ hotCopyParked: 0, axiomOwed: 0 }),
          }),
        },
      },
    });
    const tally = () =>
      instance.stsBundleCustody(undefined, { archiveStsStreams: [], useInventoryCache: true });
    try {
      expect((await tally()).streamsChecked).toBe(0);
      expect(storageLists).toBe(3);
      await tally();
      expect(storageLists).toBe(3);

      await instance.noteCustodyStream(streamFromCustody);
      expect((await tally()).streamsChecked).toBe(1);
      expect(storageLists).toBe(3);

      await instance.noteAxiomAcked(streamFromAck, 1, 1);
      expect((await tally()).streamsChecked).toBe(2);
      expect(storageLists).toBe(3);

      vi.useFakeTimers({
        now: Date.now() + STS_BUNDLE_INVENTORY_TTL_MS,
        toFake: ['Date'],
      });
      expect((await tally()).streamsChecked).toBe(0);
      expect(storageLists).toBe(6);
    } finally {
      stub.restore();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('invalidates the inventory snapshot instead of dropping streams at its size cap', async () => {
  const stream = uniqueStream('cache-cap');
  const registry = getRegistryDOStub(env);
  await runInDurableObject(registry, async (instance, state) => {
    const cache = instance as unknown as {
      stsBundleInventoryCache?: { refreshedAt: number; streams: Set<string> };
    };
    cache.stsBundleInventoryCache = {
      refreshedAt: Date.now(),
      streams: new Set(
        Array.from(
          { length: STS_BUNDLE_INVENTORY_MAX_ENTRIES },
          (_, index) => `sts:production:bundle:cached-${index}`
        )
      ),
    };
    await instance.noteCustodyStream(stream);
    expect(cache.stsBundleInventoryCache).toBeUndefined();
    expect(await state.storage.get(`custody_stream:${stream}`)).toBe(true);

    let storageLists = 0;
    const stub = stubStorageList(state.storage, options => {
      if (
        options.prefix === 'head:sts:' ||
        options.prefix === 'custody_stream:sts:' ||
        options.prefix === 'axiom_acked:sts:'
      ) {
        storageLists += 1;
        return new Map();
      }
      return undefined;
    });
    try {
      const totals = await instance.stsBundleCustody(undefined, {
        archiveStsStreams: [],
        useInventoryCache: true,
      });
      expect(totals.streamsChecked).toBe(0);
      expect(storageLists).toBe(3);
    } finally {
      stub.restore();
    }
  });
});

it('overlaps the three custody prefix listings', async () => {
  const registry = getRegistryDOStub(env);
  const result = await runInDurableObject(registry, async (instance, state) => {
    const prefixes = ['head:sts:', 'custody_stream:sts:', 'axiom_acked:sts:'];
    let release: (() => void) | undefined;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const calls: StorageListOptions[] = [];
    const restore = patchStorageMethod(
      state.storage,
      'list',
      originalList =>
        function (this: unknown, ...args: unknown[]) {
          const options = (args[0] ?? {}) as StorageListOptions;
          if (options.prefix !== undefined && prefixes.includes(options.prefix)) {
            calls.push(options);
            return gate.then(() => new Map<string, unknown>());
          }
          return originalList.apply(this, args);
        }
    );
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async () => ({ delimitedPrefixes: [], objects: [], truncated: false }),
        },
      },
    });
    try {
      const sweep = instance.stsBundleCustody();
      for (let turn = 0; turn < 20 && calls.length < prefixes.length; turn += 1) {
        await Promise.resolve();
      }
      const started = calls.map(call => call.prefix);
      release?.();
      const totals = await sweep;
      return { started, totals, calls };
    } finally {
      restore();
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect([...result.started].sort()).toEqual([
    'axiom_acked:sts:',
    'custody_stream:sts:',
    'head:sts:',
  ]);
  expect(result.totals.streamsChecked).toBe(0);
  expect(result.calls).toHaveLength(3);
});

it('reconciles each custody wave in one transaction with bounded concurrency', async () => {
  const registry = getRegistryDOStub(env);
  const streams = Array.from({ length: 17 }, (_, index) => uniqueStream(`wave-${index}`));
  const result = await runInDurableObject(registry, async (instance, state) => {
    const headKeys = new Map(streams.map(stream => [`head:${stream}`, {}]));
    const list = stubStorageList(state.storage, options => {
      if (options.prefix === 'head:sts:') return headKeys;
      if (options.prefix === 'custody_stream:sts:') return new Map();
      if (options.prefix === 'axiom_acked:sts:') return new Map();
      return undefined;
    });
    let transactions = 0;
    const restoreTransactions = patchStorageMethod(
      state.storage,
      'transactionSync',
      originalTransaction =>
        function (this: unknown, ...args: unknown[]) {
          transactions += 1;
          return originalTransaction.apply(this, args);
        }
    );
    let inflight = 0;
    let maxInflight = 0;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: {
          list: async () => ({ delimitedPrefixes: [], objects: [], truncated: false }),
        },
        AUDIT_VERIFIER: {
          ...env.AUDIT_VERIFIER,
          getByName: () => ({
            check: async () => {
              inflight += 1;
              maxInflight = Math.max(maxInflight, inflight);
              await Promise.resolve();
              await Promise.resolve();
              inflight -= 1;
              return { complete: true, unresolvedHoles: 0, highSeq: 5, legacyFloor: 0 };
            },
            legacyFloor: async () => 0,
          }),
        },
        AUDIT_STREAM: {
          ...env.AUDIT_STREAM,
          getByName: () => ({
            custodyCounts: async () => ({ hotCopyParked: 0, axiomOwed: 0 }),
          }),
        },
      },
    });
    try {
      const totals = await instance.stsBundleCustody();
      const sample = await state.storage.get(`axiom_acked:${streams[0]}`);
      return { totals, transactions, maxInflight, sample };
    } finally {
      list.restore();
      restoreTransactions();
      Object.defineProperty(instance, 'env', { value: env });
    }
  });
  expect(result.totals).toMatchObject({ streamsChecked: 17 });
  expect(result.transactions).toBe(Math.ceil(streams.length / 8));
  expect(result.maxInflight).toBeLessThanOrEqual(8);
  expect(result.maxInflight).toBeGreaterThan(1);
  expect(result.sample).toMatchObject({ baselineSeeded: true, baselineSeq: 5 });
});

it('accepts an exact-boundary STS custody storage listing page without an extra read', async () => {
  await clearArchivedStsStreams();
  const stream = uniqueStream('custody-exact-page');
  const page = new Map<string, unknown>();
  for (let index = 0; index < CUSTODY_LIST_PAGE_SIZE - 1; index += 1) {
    page.set(`head:sts:production:other:${index}`, {});
  }
  page.set(`head:${stream}`, {});
  const registry = getRegistryDOStub(env);
  const result = await runInDurableObject(registry, async (instance, state) => {
    const stub = stubStorageList(state.storage, options => {
      if (options.prefix === 'head:sts:') return page;
      if (options.prefix === 'custody_stream:sts:') return new Map();
      if (options.prefix === 'axiom_acked:sts:') return new Map();
      return undefined;
    });
    try {
      return { totals: await instance.stsBundleCustody(), calls: stub.calls };
    } finally {
      stub.restore();
    }
  });
  expect(result.totals.streamsChecked).toBe(1);
  expect(result.calls.filter(call => call.prefix === 'head:sts:')).toHaveLength(1);
  expect(result.calls[0]?.startAfter).toBeUndefined();
});

it('fails closed when STS custody storage listings exceed the page cap', async () => {
  const page = new Map<string, unknown>();
  for (let index = 0; index < CUSTODY_LIST_PAGE_SIZE + 1; index += 1) {
    page.set(`head:sts:production:other:${index}`, {});
  }
  const registry = getRegistryDOStub(env);
  let calls: StorageListOptions[] = [];
  await expect(
    runInDurableObject(registry, async (instance, state) => {
      const stub = stubStorageList(state.storage, options =>
        options.prefix === 'head:sts:' ? page : undefined
      );
      calls = stub.calls;
      try {
        await instance.stsBundleCustody();
      } finally {
        stub.restore();
      }
    })
  ).rejects.toThrow(/truncated/);
  expect(calls).toHaveLength(CUSTODY_LIST_MAX_PAGES);
  expect(calls.every(call => call.prefix === 'head:sts:')).toBe(true);
  expect(calls.every(call => call.limit === CUSTODY_LIST_PAGE_SIZE + 1)).toBe(true);
  expect(calls[1]?.startAfter).toBeDefined();
});

it('aggregates STS bundle custody in the registry and the hourly sweep log', async () => {
  const stream = uniqueStream('custody-sweep');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(3, 3, stream));
  const streamStub = getStreamDOStub(env, stream);
  await runInDurableObject(streamStub, async (_instance, state) => {
    await state.storage.put({ 'hot_copy_parked:000000000002': { stream } });
  });

  const totals = await getRegistryDOStub(env).stsBundleCustody();
  expect(totals.streamsChecked).toBeGreaterThanOrEqual(1);
  expect(totals.hotCopyParked).toBeGreaterThanOrEqual(1);
  expect(totals.sequenceHoles).toBeGreaterThanOrEqual(1);

  const logs = captureLogs();
  vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
  const sweep = logs.lines
    .map(line => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .find(line => line?.event === 'audit_relay.hole_sweep');
  expect(sweep).toMatchObject({ event: 'audit_relay.hole_sweep' });
  expect(typeof sweep?.hot_copy_parked).toBe('number');
  expect(typeof sweep?.dead_letter_axiom_owed).toBe('number');
  expect(typeof sweep?.sequence_holes).toBe('number');
  expect(sweep?.hot_copy_parked as number).toBeGreaterThanOrEqual(1);
});
