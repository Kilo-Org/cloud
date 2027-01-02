import { createScheduledController, runInDurableObject, SELF } from 'cloudflare:test';
import { afterEach, expect, it, vi } from 'vitest';
import worker from '../src';
import { getRegistryDOStub, REGISTRY_DO_NAME } from '../src/dos/RegistryDO';
import { getSignerDOStub } from '../src/dos/SignerDO';
import { getStreamDOStub } from '../src/dos/StreamDO';
import { ARCHIVE_RETENTION_MS, archiveObjectKey, archiveStreamPrefix } from '../src/relay/archive';
import { directBatchPrefix, writeDirectBatch } from '../src/relay/direct-archive';
import { scanHoles, type HoleScanState } from '../src/relay/holes';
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

const HOUR = 60 * 60_000;

/** Lets pending microtasks and one task turn settle until `predicate` holds. */
async function waitFor(predicate: () => boolean): Promise<void> {
  for (let round = 0; round < 4 && !predicate(); round += 1) {
    for (let turn = 0; turn < 50 && !predicate(); turn += 1) await Promise.resolve();
    if (!predicate()) await new Promise(resolve => setTimeout(resolve, 0));
  }
}

/** Replaces one stub method on one named object in a Durable Object namespace binding. */
function gatedBinding<Binding extends object>(
  base: Binding,
  objectName: string,
  method: string,
  handler: (...args: unknown[]) => Promise<unknown>
): Binding {
  return new Proxy(base, {
    get(target, key, receiver) {
      if (key === 'getByName') {
        return (name: string) => {
          const getByName = (
            target as unknown as { getByName(value: string): object }
          ).getByName.bind(target);
          const stub = getByName(name);
          if (name !== objectName) return stub;
          return new Proxy(stub, {
            get(stubTarget, stubKey, stubReceiver) {
              if (stubKey === method) return handler;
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

/** Counts synchronous checkpoint transactions while `restore` is not called. */
function countCheckpointCommits(storage: DurableObjectStorage): {
  calls: () => number;
  restore: () => void;
} {
  let owner: object = storage;
  while (!Object.prototype.hasOwnProperty.call(owner, 'transactionSync')) {
    const parent = Object.getPrototypeOf(owner) as object | null;
    if (parent === null) break;
    owner = parent;
  }
  const descriptor = Object.getOwnPropertyDescriptor(owner, 'transactionSync');
  const original = storage.transactionSync as unknown as (...args: unknown[]) => unknown;
  let calls = 0;
  Object.defineProperty(owner, 'transactionSync', {
    configurable: true,
    value: function (this: unknown, ...args: unknown[]) {
      calls += 1;
      return original.apply(storage, args);
    },
  });
  return {
    calls: () => calls,
    restore: () => {
      if (descriptor === undefined) Reflect.deleteProperty(owner, 'transactionSync');
      else Object.defineProperty(owner, 'transactionSync', descriptor);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('finds direct streams hourly and treats legacy archive keys as covered', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-discovery');
  const oldKey = archiveObjectKey(stream, 3);
  // This body is deliberately opaque: the hourly check reads only the legacy key.
  await env.AUDIT_ARCHIVE.put(oldKey, 'opaque archive fixture');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(5, 7, stream));
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const state = await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.get<HoleScanState>('sequence_holes')
  );
  expect(state).toMatchObject({ legacyFloor: 3, highSeq: 7, holes: [{ fromSeq: 4, toSeq: 4 }] });
  expect(await (await env.AUDIT_ARCHIVE.get(oldKey))?.text()).toBe('opaque archive fixture');
  expect(http.requests).toEqual([]);
});

it('starts above a persisted floor when no scan state exists', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-persisted');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(201, 201, stream));
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, (_instance, state) => state.storage.put('legacy_floor', 200));

  await stub.check(stream);

  const [floor, state] = await runInDurableObject(stub, async (_instance, storage) => [
    await storage.storage.get<number>('legacy_floor'),
    await storage.storage.get<HoleScanState>('sequence_holes'),
  ]);
  expect(floor).toBeUndefined();
  expect(state).toMatchObject({ legacyFloor: 200, highSeq: 201, holes: [] });
});

it('retains the higher floor from the stored scan state', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-from-state');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.put({
      legacy_floor: 100,
      sequence_holes: {
        legacyFloor: 300,
        highSeq: 300,
        holes: [],
        next: 'forward',
      } satisfies HoleScanState,
    })
  );

  await expect(stub.legacyFloor()).resolves.toBe(300);
  await stub.check(stream);

  const [floor, state] = await runInDurableObject(stub, async (_instance, storage) => [
    await storage.storage.get<number>('legacy_floor'),
    await storage.storage.get<HoleScanState>('sequence_holes'),
  ]);
  expect(floor).toBeUndefined();
  expect(state).toMatchObject({ legacyFloor: 300, highSeq: 300, holes: [] });
});

it('preserves the age of a post-cutover hole above a raised floor', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-hole');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(202, 300, stream));
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const start = Date.now();
  const firstSeenAtMs = start - 25 * HOUR;
  await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.put({
      legacy_floor: 200,
      sequence_holes: {
        legacyFloor: 100,
        highSeq: 300,
        holes: [
          { fromSeq: 50, toSeq: 60, firstSeenAtMs: start - 30 * HOUR },
          { fromSeq: 101, toSeq: 201, firstSeenAtMs },
        ],
        next: 'forward',
      } satisfies HoleScanState,
    })
  );
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);

  await stub.check(stream);

  const [floor, state] = await runInDurableObject(stub, async (_instance, storage) => [
    await storage.storage.get<number>('legacy_floor'),
    await storage.storage.get<HoleScanState>('sequence_holes'),
  ]);
  expect(floor).toBeUndefined();
  expect(state?.legacyFloor).toBe(200);
  expect(state?.holes).toEqual([{ fromSeq: 201, toSeq: 201, firstSeenAtMs }]);
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(`audit stream ${stream}: seq 201..201`),
  ]);
});

it('reconciles holes atomically when a pre-page legacy-floor listing advances', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-prepage-advance');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const start = Date.now();
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put({
      legacy_floor: 0,
      scan_complete: true,
      sequence_holes: {
        legacyFloor: 0,
        highSeq: 5,
        holes: [{ fromSeq: 1, toSeq: 4, firstSeenAtMs: start - 25 * HOUR }],
        next: 'recheck',
      } satisfies HoleScanState,
    })
  );
  await env.AUDIT_ARCHIVE.put(archiveObjectKey(stream, 4), 'opaque archive fixture');
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);

  const custody = await stub.check(stream);

  expect(custody).toMatchObject({
    complete: false,
    unresolvedHoles: 0,
    highSeq: 5,
    legacyFloor: 4,
  });
  const [floor, state, retired] = await runInDurableObject(stub, async (_instance, storage) => [
    await storage.storage.get<number>('legacy_floor'),
    await storage.storage.get<HoleScanState>('sequence_holes'),
    await storage.storage.get<boolean>('scan_complete'),
  ]);
  expect(floor).toBeUndefined();
  expect(state).toMatchObject({
    legacyFloor: 4,
    highSeq: 5,
    holes: [],
    forwardScanUnfinished: true,
  });
  expect(retired).toBeUndefined();
  expect(pageTexts(http.requests)).toEqual([]);
});

it('keeps a truncated pre-page legacy-floor listing incomplete and resumes it next check', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-prepage-truncated');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const legacyPrefix = archiveStreamPrefix(stream);
  const start = Date.now();
  const hole = { fromSeq: 6, toSeq: 6, firstSeenAtMs: start - 25 * HOUR };
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put({
      legacy_floor: 0,
      sequence_holes: {
        legacyFloor: 0,
        highSeq: 10,
        holes: [hole],
        next: 'recheck',
      } satisfies HoleScanState,
    })
  );
  let truncate = true;
  const legacyListCalls: Array<{ prefix?: string; startAfter?: string }> = [];
  const archive = {
    list: async (options: R2ListOptions) => {
      if (options.prefix === legacyPrefix && options.delimiter === '/') {
        legacyListCalls.push({ prefix: options.prefix, startAfter: options.startAfter });
        if (truncate) {
          return {
            objects: [{ key: archiveObjectKey(stream, 4) }],
            truncated: true,
            cursor: 'next',
          };
        }
      }
      return env.AUDIT_ARCHIVE.list(options);
    },
  } as unknown as typeof env.AUDIT_ARCHIVE;
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: { ...env, AUDIT_ARCHIVE: archive },
    });
  });
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);

  const truncated = await stub.check(stream);

  expect(truncated).toMatchObject({
    complete: false,
    unresolvedHoles: 1,
    highSeq: 10,
    legacyFloor: 4,
  });
  const stored = await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.get<HoleScanState>('sequence_holes')
  );
  expect(stored).toMatchObject({
    legacyFloor: 4,
    highSeq: 10,
    holes: [hole],
    forwardScanUnfinished: true,
    legacyFloorUnfinished: true,
  });
  expect(pageTexts(http.requests)).toEqual([]);

  truncate = false;
  const resumed = await stub.check(stream);

  expect(resumed.complete).toBe(true);
  const after = await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.get<HoleScanState>('sequence_holes')
  );
  expect(after?.legacyFloorUnfinished).toBeUndefined();
  expect(after?.holes).toEqual([hole]);
  const resumedLegacyList = legacyListCalls.at(-1);
  expect(resumedLegacyList?.startAfter).toBe(archiveObjectKey(stream, 4));
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(`audit stream ${stream}: seq 6..6`),
  ]);
});

it('skips the pre-commit in steady state while legacy floors and reconciliation still commit', async () => {
  freezeClock();
  const readCheckpoint = async (stream: string, initial: Record<string, unknown>) => {
    const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
    await runInDurableObject(stub, (_instance, state) => state.storage.put(initial));
    return runInDurableObject(stub, async (instance, state) => {
      const counter = countCheckpointCommits(state.storage);
      try {
        const custody = await instance.check(stream);
        return {
          custody,
          commits: counter.calls(),
          floor: await state.storage.get<number>('legacy_floor'),
          stored: await state.storage.get<HoleScanState>('sequence_holes'),
        };
      } finally {
        counter.restore();
      }
    });
  };

  const steady = await readCheckpoint(uniqueStream('verifier-steady-state'), {
    sequence_holes: { legacyFloor: 200, highSeq: 200, holes: [], next: 'forward' },
  });
  expect(steady.commits).toBe(1);
  expect(steady.floor).toBeUndefined();
  expect(steady.custody.complete).toBe(true);

  const lingering = await readCheckpoint(uniqueStream('verifier-lingering-floor'), {
    legacy_floor: 100,
    sequence_holes: { legacyFloor: 200, highSeq: 200, holes: [], next: 'forward' },
  });
  expect(lingering.commits).toBe(2);
  expect(lingering.floor).toBeUndefined();
  expect(lingering.stored?.legacyFloor).toBe(200);

  const reconciled = await readCheckpoint(uniqueStream('verifier-reconciled-floor'), {
    legacy_floor: 200,
    sequence_holes: {
      legacyFloor: 100,
      highSeq: 250,
      holes: [{ fromSeq: 201, toSeq: 201, firstSeenAtMs: Date.now() }],
      next: 'forward',
    },
  });
  expect(reconciled.commits).toBe(2);
  expect(reconciled.floor).toBeUndefined();
  expect(reconciled.stored).toMatchObject({
    legacyFloor: 200,
    holes: [{ fromSeq: 201, toSeq: 201 }],
  });
});

it('keeps the initial listing checkpoint and resumes beyond it on the next check', async () => {
  freezeClock();
  const stream = uniqueStream('legacy-floor-resume');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, (_instance, state) => state.storage.put('legacy_floor', 200));
  let page = 200;
  const truncatedArchive = {
    list: async () => {
      page += 1;
      return {
        objects: [{ key: archiveObjectKey(stream, page) }],
        truncated: true,
        cursor: 'next',
      };
    },
  };
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: truncatedArchive,
      },
    });
  });

  await stub.check(stream);

  const checkpoint = await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.get<number>('legacy_floor')
  );
  expect(checkpoint).toBe(208);

  // The next check resumes above the eight scanned pages instead of restarting at the old floor.
  await env.AUDIT_ARCHIVE.put(archiveObjectKey(stream, 300), 'opaque archive fixture');
  const legacyListCalls: Array<{ prefix?: string; startAfter?: string }> = [];
  const recordingArchive = {
    list: async (options: R2ListOptions) => {
      legacyListCalls.push({ prefix: options.prefix, startAfter: options.startAfter });
      return env.AUDIT_ARCHIVE.list(options);
    },
  } as unknown as typeof env.AUDIT_ARCHIVE;
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_ARCHIVE: recordingArchive,
      },
    });
  });

  await stub.check(stream);

  const [floor, state] = await runInDurableObject(stub, async (_instance, storage) => [
    await storage.storage.get<number>('legacy_floor'),
    await storage.storage.get<HoleScanState>('sequence_holes'),
  ]);
  expect(floor).toBeUndefined();
  expect(state?.legacyFloor).toBe(300);
  const firstLegacyList = legacyListCalls.find(call => call.prefix === archiveStreamPrefix(stream));
  expect(firstLegacyList?.startAfter).toBe(archiveObjectKey(stream, 208));
});

it('does not replay a page-capable check on a retryable object error', async () => {
  const stream = uniqueStream('hourly-check-reset');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(2, 2, stream));
  const logs = captureLogs();
  const check = vi.fn(async () => {
    throw Object.assign(new Error('Object reset'), { retryable: true });
  });
  const AUDIT_VERIFIER = new Proxy(env.AUDIT_VERIFIER, {
    get(target, key, receiver) {
      if (key === 'getByName') {
        return (name: string) => (name === `holes:${stream}` ? { check } : target.getByName(name));
      }
      return Reflect.get(target, key, receiver);
    },
  });

  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), {
    ...env,
    AUDIT_VERIFIER,
  });
  expect(check).toHaveBeenCalledExactlyOnceWith(stream, undefined);
  expect(logs.events()).toContain('audit_relay.hole_check_failed');
});

it('marks a sweep with a failed custody registration dirty without logging a terminal hole check failure', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-custody-failure');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async instance => {
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_REGISTRY: {
          getByName: () => ({
            noteCustodyStream: async () => {
              throw new Error('registry unavailable');
            },
          }),
        },
      },
    });
  });
  const logs = captureLogs();
  try {
    await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);
    expect(logs.events()).toContain('audit_relay.custody_register_failed');
    expect(logs.events()).not.toContain('audit_relay.hole_check_failed');
    expect(logs.lines.map(line => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: 'audit_relay.hole_sweep', failures: 1 })
    );
  } finally {
    await runInDurableObject(stub, async instance => {
      Object.defineProperty(instance, 'env', { value: env });
    });
  }
});

it('logs after an hour, retries a failed page next hour, then observes cooldown and late fill', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-persistent');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(2, 2, stream));
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const logs = captureLogs();
  let slackDown = true;
  const http = recordingFetch(request =>
    slackDown ? new Response(null, { status: 503 }) : axiomOk(request)
  );
  vi.stubGlobal('fetch', http.impl);
  const start = Date.now();
  await stub.check(stream);
  expect(logs.events()).not.toContain('audit_relay.sequence_hole');
  vi.setSystemTime(start + HOUR);
  await stub.check(stream);
  expect(logs.events()).toContain('audit_relay.sequence_hole');
  vi.setSystemTime(start + 24 * HOUR - 1);
  await stub.check(stream);
  expect(http.requests).toEqual([]);
  vi.setSystemTime(start + 24 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(`audit stream ${stream}: seq 1..1`),
  ]);
  slackDown = false;
  vi.setSystemTime(start + 25 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toHaveLength(2);
  vi.setSystemTime(start + 26 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toHaveLength(2);

  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  vi.setSystemTime(start + 48 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toHaveLength(2);
  const state = await runInDurableObject(stub, (_instance, storage) =>
    storage.storage.get<HoleScanState>('sequence_holes')
  );
  expect(state?.holes).toEqual([]);
});

it('pages the first deferred hole after the 256 tracked holes fill', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-resumed-overflow');
  const archive = env.AUDIT_ARCHIVE;
  for (let seq = 2; seq <= 514; seq += 2) {
    await writeDirectBatch(archive, auditBatch(seq, seq, stream));
  }
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const readState = () =>
    runInDurableObject(stub, (_instance, state) =>
      state.storage.get<HoleScanState>('sequence_holes')
    );
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  const start = Date.now();
  await stub.check(stream);
  expect(await readState()).toMatchObject({
    highSeq: 512,
    holes: Array.from({ length: 256 }, (_, i) => ({
      fromSeq: 2 * i + 1,
      toSeq: 2 * i + 1,
      firstSeenAtMs: start,
    })),
  });

  await writeDirectBatch(archive, auditBatch(1, 500, stream));
  await writeDirectBatch(archive, auditBatch(501, 512, stream));
  vi.setSystemTime(start + HOUR);
  await stub.check(stream);
  expect(await readState()).toMatchObject({
    highSeq: 514,
    holes: [{ fromSeq: 513, toSeq: 513, firstSeenAtMs: start + HOUR }],
  });

  vi.setSystemTime(start + 25 * HOUR - 1);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toEqual([]);
  vi.setSystemTime(start + 25 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(`audit stream ${stream}: seq 513..513 missing from the archive`),
  ]);
});

it('pages an already tracked hole at its original age after a split at capacity', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-split-at-capacity');
  const archive = env.AUDIT_ARCHIVE;
  for (let seq = 4; seq <= 514; seq += 2) {
    await writeDirectBatch(archive, auditBatch(seq, seq, stream));
  }
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  const start = Date.now();
  await stub.check(stream);

  vi.setSystemTime(start + 23 * HOUR);
  await writeDirectBatch(archive, auditBatch(2, 2, stream));
  await stub.check(stream);
  const split = await runInDurableObject(stub, (_instance, state) =>
    state.storage.get<HoleScanState>('sequence_holes')
  );
  expect(split?.holes).toEqual([
    { fromSeq: 1, toSeq: 1, firstSeenAtMs: start },
    { fromSeq: 3, toSeq: 3, firstSeenAtMs: start },
    ...Array.from({ length: 255 }, (_, i) => ({
      fromSeq: 5 + 2 * i,
      toSeq: 5 + 2 * i,
      firstSeenAtMs: start,
    })),
  ]);
  expect(pageTexts(http.requests)).toEqual([]);

  await writeDirectBatch(archive, auditBatch(1, 500, stream));
  await writeDirectBatch(archive, auditBatch(501, 512, stream));
  vi.setSystemTime(start + 24 * HOUR);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(`audit stream ${stream}: seq 513..513 missing from the archive`),
  ]);
});

it('does not page for an old hole filled behind a paused recheck cursor', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-late-fill');
  const archive = env.AUDIT_ARCHIVE;
  for (const [fromSeq, toSeq] of [
    [3, 500],
    [501, 799],
    [801, 1300],
  ]) {
    await writeDirectBatch(archive, auditBatch(fromSeq, toSeq, stream));
  }

  const nowMs = Date.now();
  const firstSeenAtMs = nowMs - 25 * HOUR;
  const first = { fromSeq: 1, toSeq: 2, firstSeenAtMs };
  const second = { fromSeq: 800, toSeq: 800, firstSeenAtMs };
  const paused = await scanHoles(
    { list: options => archive.list({ ...options, limit: 2 }) },
    {
      stream,
      legacyFloor: 0,
      nowMs,
      state: { legacyFloor: 0, highSeq: 1300, holes: [first, second], next: 'recheck' },
      maxPages: 1,
    }
  );
  expect(paused.pageCandidate).toBeNull();
  expect(paused.state.recheck).toMatchObject({ nextSeq: 501 });
  await writeDirectBatch(archive, auditBatch(1, 1, stream));
  await writeDirectBatch(archive, auditBatch(2, 2, stream));
  vi.setSystemTime(nowMs + HOUR);

  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put({ legacy_floor: 0, sequence_holes: paused.state })
  );
  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  await stub.check(stream);
  expect(pageTexts(http.requests)).toEqual([]);
  const state = await runInDurableObject(stub, (_instance, state) =>
    state.storage.get<HoleScanState>('sequence_holes')
  );
  expect(state?.holes).toEqual([second]);
});

it('pages an old hole as unconfirmed when the final LIST budget is exhausted', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-incomplete-recheck');
  const archive = env.AUDIT_ARCHIVE;
  for (let seq = 1; seq <= 5; seq++) {
    await writeDirectBatch(archive, auditBatch(seq, seq, stream));
  }
  await writeDirectBatch(archive, auditBatch(6, 499, stream));
  await writeDirectBatch(archive, auditBatch(501, 501, stream));

  const prefix = directBatchPrefix(stream);
  let finalLists = 0;
  const smallFinalPages: Pick<R2Bucket, 'list'> = {
    list(options) {
      if (
        options?.prefix === prefix &&
        (options.startAfter === `${prefix}0000000000000001` || finalLists > 0)
      ) {
        finalLists++;
        return archive.list({ ...options, limit: 1 });
      }
      return archive.list(options);
    },
  };
  const nowMs = Date.now();
  const hole = { fromSeq: 500, toSeq: 500, firstSeenAtMs: nowMs - 25 * HOUR };
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, async (instance, state) => {
    Object.defineProperty(instance, 'env', { value: { ...env, AUDIT_ARCHIVE: smallFinalPages } });
    await state.storage.put({
      legacy_floor: 0,
      sequence_holes: {
        legacyFloor: 0,
        highSeq: 501,
        holes: [hole],
        next: 'recheck',
        recheck: { startedAtMs: nowMs - HOUR, highSeq: 501, nextSeq: 501 },
      } satisfies HoleScanState,
    });
  });

  const http = recordingFetch(axiomOk);
  vi.stubGlobal('fetch', http.impl);
  await stub.check(stream);
  expect(finalLists).toBe(4);
  expect(pageTexts(http.requests)).toEqual([
    expect.stringContaining(
      `audit stream ${stream}: seq 500..500 observed missing for at least 24 hours — unconfirmed (recheck incomplete)`
    ),
  ]);
});

it('activates registered non-STS custody actors hourly so parked rows arm their expiry', async () => {
  freezeClock();
  const stream = `uts:test:${crypto.randomUUID()}`;
  const unknown = getStreamDOStub(env, '~unknown');
  const admittedAt = Date.now() - 30_000;
  const stub = getStreamDOStub(env, stream);
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put('pending_parked:000000000001', {
      fromSeq: 1,
      toSeq: 1,
      stream,
      digest: '0'.repeat(64),
      envelope: new Uint8Array([1]),
      admittedAt,
    });
  });
  await runInDurableObject(unknown, async (_instance, state) => {
    await state.storage.put('pending_parked:000000000001', {
      fromSeq: 1,
      toSeq: 1,
      stream: '~unknown',
      digest: '0'.repeat(64),
      envelope: new Uint8Array([1]),
      admittedAt,
    });
  });
  await getRegistryDOStub(env).noteCustodyStream(stream);

  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);

  const expected = admittedAt + ARCHIVE_RETENTION_MS;
  expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
    expected
  );
  expect(await runInDurableObject(unknown, (_instance, state) => state.storage.getAlarm())).toBe(
    expected
  );
});

it('re-activates an archive stream with completed scan state hourly', async () => {
  freezeClock();
  const stream = uniqueStream('hourly-archive-parked');
  await writeDirectBatch(env.AUDIT_ARCHIVE, auditBatch(1, 1, stream));
  const verifier = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(verifier, async (_instance, state) => {
    await state.storage.put('sequence_holes', {
      legacyFloor: 1,
      highSeq: 1,
      holes: [],
      next: 'forward',
    } satisfies HoleScanState);
  });
  const stub = getStreamDOStub(env, stream);
  const admittedAt = Date.now() - 30_000;
  await runInDurableObject(stub, async (_instance, state) => {
    await state.storage.put('pending_parked:000000000001', {
      fromSeq: 1,
      toSeq: 1,
      stream,
      digest: '0'.repeat(64),
      envelope: new Uint8Array([1]),
      admittedAt,
    });
  });

  await worker.scheduled(createScheduledController({ cron: '0 * * * *' }), env);

  expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBe(
    admittedAt + ARCHIVE_RETENTION_MS
  );
});

it('overlaps stream activation with the ordered registry head and legacy listing reads', async () => {
  freezeClock();
  const stream = uniqueStream('verifier-overlap');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, async (instance, state) => {
    const events: string[] = [];
    const resumeGate = Promise.withResolvers<void>();
    const streamBinding = gatedBinding(env.AUDIT_STREAM, stream, 'resumeLegacyDrain', async () => {
      events.push('resume-start');
      await resumeGate.promise;
      events.push('resume-done');
    });
    const registryBinding = gatedBinding(
      env.AUDIT_REGISTRY,
      REGISTRY_DO_NAME,
      'legacyHead',
      async () => {
        events.push('registry-head');
        return 10;
      }
    );
    const legacyPrefix = archiveStreamPrefix(stream);
    const directPrefix = directBatchPrefix(stream);
    const archive = {
      list: async (options: R2ListOptions) => {
        if (options.prefix === legacyPrefix && options.delimiter === '/') {
          events.push('legacy-list');
          return {
            objects: [{ key: archiveObjectKey(stream, 12) }],
            truncated: false,
            delimitedPrefixes: [],
          };
        }
        if (options.prefix === directPrefix) {
          events.push('direct-list');
          return { objects: [], truncated: false, delimitedPrefixes: [] };
        }
        return env.AUDIT_ARCHIVE.list(options);
      },
    } as unknown as typeof env.AUDIT_ARCHIVE;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: {
        ...env,
        AUDIT_STREAM: streamBinding,
        AUDIT_REGISTRY: registryBinding,
        AUDIT_ARCHIVE: archive,
      },
    });
    try {
      const check = instance.check(stream);
      await waitFor(() => events.includes('legacy-list'));
      expect(events).toContain('resume-start');
      expect(events).toContain('legacy-list');
      expect(events).not.toContain('resume-done');
      expect(events).not.toContain('direct-list');
      expect(events.indexOf('registry-head')).toBeGreaterThanOrEqual(0);
      expect(events.indexOf('registry-head')).toBeLessThan(events.indexOf('legacy-list'));
      resumeGate.resolve();
      const custody = await check;
      expect(events.indexOf('resume-done')).toBeLessThan(events.indexOf('direct-list'));
      expect(custody).toEqual({ complete: true, unresolvedHoles: 0, highSeq: 12, legacyFloor: 12 });
      const [floor, stored] = await Promise.all([
        state.storage.get<number>('legacy_floor'),
        state.storage.get<HoleScanState>('sequence_holes'),
      ]);
      expect(floor).toBeUndefined();
      expect(stored).toMatchObject({ legacyFloor: 12, highSeq: 12, holes: [] });
    } finally {
      resumeGate.resolve();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('propagates activation failure without committing speculative legacy reads', async () => {
  freezeClock();
  const stream = uniqueStream('verifier-resume-failure');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, async (instance, state) => {
    const events: string[] = [];
    const resumeGate = Promise.withResolvers<void>();
    const streamBinding = gatedBinding(env.AUDIT_STREAM, stream, 'resumeLegacyDrain', async () => {
      events.push('resume-start');
      await resumeGate.promise;
    });
    const legacyPrefix = archiveStreamPrefix(stream);
    const archive = {
      list: async (options: R2ListOptions) => {
        if (options.prefix === legacyPrefix && options.delimiter === '/') {
          events.push('legacy-list');
          return {
            objects: [{ key: archiveObjectKey(stream, 9) }],
            truncated: false,
            delimitedPrefixes: [],
          };
        }
        return { objects: [], truncated: false, delimitedPrefixes: [] };
      },
    } as unknown as typeof env.AUDIT_ARCHIVE;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: { ...env, AUDIT_STREAM: streamBinding, AUDIT_ARCHIVE: archive },
    });
    try {
      const check = instance.check(stream);
      await waitFor(() => events.includes('legacy-list'));
      expect(events).toContain('legacy-list');
      resumeGate.reject(new Error('resume failed'));
      await expect(check).rejects.toThrow('resume failed');
      expect(await state.storage.get('sequence_holes')).toBeUndefined();
      expect(await state.storage.get('legacy_floor')).toBeUndefined();
      expect(await state.storage.get('scan_complete')).toBeUndefined();
    } finally {
      resumeGate.resolve();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('handles simultaneous activation and legacy listing failures without mutation', async () => {
  freezeClock();
  const stream = uniqueStream('verifier-double-failure');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, async (instance, state) => {
    const events: string[] = [];
    const resumeGate = Promise.withResolvers<void>();
    const archiveGate = Promise.withResolvers<void>();
    const streamBinding = gatedBinding(env.AUDIT_STREAM, stream, 'resumeLegacyDrain', async () => {
      events.push('resume-start');
      await resumeGate.promise;
      throw new Error('resume failed');
    });
    const legacyPrefix = archiveStreamPrefix(stream);
    const archive = {
      list: async (options: R2ListOptions) => {
        if (options.prefix === legacyPrefix && options.delimiter === '/') {
          events.push('legacy-list');
          await archiveGate.promise;
          throw new Error('archive failed');
        }
        return { objects: [], truncated: false, delimitedPrefixes: [] };
      },
    } as unknown as typeof env.AUDIT_ARCHIVE;
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: { ...env, AUDIT_STREAM: streamBinding, AUDIT_ARCHIVE: archive },
    });
    try {
      const check = instance.check(stream);
      await waitFor(() => events.includes('legacy-list'));
      expect(events).toContain('legacy-list');
      resumeGate.reject(new Error('resume failed'));
      archiveGate.reject(new Error('archive failed'));
      await expect(check).rejects.toThrow();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(await state.storage.get('sequence_holes')).toBeUndefined();
      expect(await state.storage.get('legacy_floor')).toBeUndefined();
    } finally {
      resumeGate.resolve();
      archiveGate.resolve();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('coalesces concurrent checks and rejects both callers on activation failure', async () => {
  freezeClock();
  const stream = uniqueStream('verifier-check-coalesce');
  const stub = env.AUDIT_VERIFIER.getByName(`holes:${stream}`);
  await runInDurableObject(stub, async (instance, state) => {
    const resumeGate = Promise.withResolvers<void>();
    let resumes = 0;
    const streamBinding = gatedBinding(env.AUDIT_STREAM, stream, 'resumeLegacyDrain', async () => {
      resumes += 1;
      await resumeGate.promise;
      throw new Error('resume failed');
    });
    Object.defineProperty(instance, 'env', {
      configurable: true,
      value: { ...env, AUDIT_STREAM: streamBinding },
    });
    try {
      const first = instance.check(stream);
      const second = instance.check(stream);
      await waitFor(() => resumes > 0);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(resumes).toBe(1);
      const settled = Promise.allSettled([first, second]);
      resumeGate.resolve();
      const results = await settled;
      expect(results.map(result => result.status)).toEqual(['rejected', 'rejected']);
      expect(await state.storage.get('sequence_holes')).toBeUndefined();
      expect(await state.storage.get('legacy_floor')).toBeUndefined();
    } finally {
      resumeGate.resolve();
      Object.defineProperty(instance, 'env', { configurable: true, value: env });
    }
  });
});

it('still serves an existing historical public key without its private bytes', async () => {
  const stub = getSignerDOStub(env);
  const publicKey = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: 'test-public',
    kid: 'test-kid',
    use: 'sig',
    alg: 'EdDSA',
  };
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put('checkpoint_signing_key', { publicKey, pkcs8: 'test-private-placeholder' })
  );
  const response = await SELF.fetch('https://relay.test/.well-known/audit-checkpoint-keys.json');
  expect(await response.json()).toEqual({ keys: [publicKey] });
});
