import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStreamDOStub, LEGACY_DRAIN_RETRY_MS } from '../src/dos/StreamDO';
import type { StreamDO } from '../src/dos/StreamDO';
import {
  DEAD_LETTER_BACKUP_MAX_ROWS,
  DEAD_LETTER_BACKUP_COUNTERS_KEY,
  drain,
  earliestBackupExpiry,
  hold,
  isBackupExpiryIndexReady,
  needsWake,
} from '../src/dos/stream/dead-letter-backup';
import type { BackupContext, BackupCounters } from '../src/dos/stream/dead-letter-backup';
import { ARCHIVE_RETENTION_MS, deadLetterKey } from '../src/relay/archive';
import {
  axiomOk,
  axiomRequests,
  captureLogs,
  env,
  freezeClock,
  pageTexts,
  recordingFetch,
  uniqueStream,
} from './helpers';

type BackupRow = {
  key: string;
  bytes: Uint8Array;
  retry: { attempts: number; notBefore: number; stage: string | null; stuck: boolean };
};

type BackupPageView = {
  lastPageAt: number | null;
  conflicts: number;
  invalid: number;
  sample: { stream: string | null; fromSeq: number | null; toSeq: number | null } | null;
  unpagedKeys?: string[];
};

type BackupView = {
  active: BackupRow[];
  conflicts: (BackupRow & { conflict: { detail: string } })[];
  counters: BackupCounters | undefined;
  page: BackupPageView | undefined;
  alarm: number | null;
};

const EMPTY_PAGE = {
  lastPageAt: null,
  conflicts: 0,
  invalid: 0,
  sample: null,
  unpagedKeys: [],
};

function backupState(stub: DurableObjectStub<StreamDO>): Promise<BackupView> {
  return runInDurableObject(stub, async (_instance, state) => ({
    active: [...(await state.storage.list<BackupRow>({ prefix: 'dead_letter_backup:' })).values()],
    conflicts: [
      ...(
        await state.storage.list<BackupView['conflicts'][number]>({
          prefix: 'dead_letter_backup_conflict:',
        })
      ).values(),
    ],
    counters: await state.storage.get<BackupCounters>('dead_letter_backup_counters'),
    page: await state.storage.get<BackupPageView>('dead_letter_backup_page'),
    alarm: await state.storage.getAlarm(),
  }));
}

function bodyOf(text: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(new TextEncoder().encode(text));
}

async function sha256HexOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function storedText(key: string): Promise<string | null> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  return object ? object.text() : null;
}

type TracedStorageCall = {
  method: 'list' | 'get';
  prefix?: string;
  key?: string;
  limit?: number;
  entries: number;
  payloadBytes: number;
};

function patchStorageMethod(
  target: object,
  method: string,
  replace: (
    original: (...args: unknown[]) => unknown
  ) => (this: unknown, ...args: unknown[]) => unknown
): () => void {
  const original = (target as Record<string, unknown>)[method] as (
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
    value: replace(original),
  });
  return () => {
    if (descriptor === undefined) Reflect.deleteProperty(owner, method);
    else Object.defineProperty(owner, method, descriptor);
  };
}

function payloadBytesOf(value: unknown): number {
  if (value instanceof Uint8Array) return value.byteLength;
  if (value && typeof value === 'object') {
    const bytes = (value as { bytes?: unknown }).bytes;
    if (bytes instanceof Uint8Array) return bytes.byteLength;
  }
  return 0;
}

function traceStorageCalls(storage: DurableObjectStorage): {
  calls: TracedStorageCall[];
  restore: () => void;
} {
  const calls: TracedStorageCall[] = [];
  const restoreList = patchStorageMethod(
    storage,
    'list',
    original =>
      function (this: unknown, ...args: unknown[]) {
        const options = (args[0] ?? {}) as { prefix?: string; limit?: number };
        const result = original.apply(this, args);
        return Promise.resolve(result).then(listed => {
          const entries = listed as Map<string, unknown>;
          let payloadBytes = 0;
          for (const value of entries.values()) payloadBytes += payloadBytesOf(value);
          calls.push({
            method: 'list',
            ...(options.prefix === undefined ? {} : { prefix: options.prefix }),
            ...(options.limit === undefined ? {} : { limit: options.limit }),
            entries: entries.size,
            payloadBytes,
          });
          return listed;
        });
      }
  );
  const restoreGet = patchStorageMethod(
    storage,
    'get',
    original =>
      function (this: unknown, ...args: unknown[]) {
        const key = args[0];
        const result = original.apply(this, args);
        return Promise.resolve(result).then(value => {
          calls.push({
            method: 'get',
            key: String(key),
            entries: value === undefined ? 0 : 1,
            payloadBytes: payloadBytesOf(value),
          });
          return value;
        });
      }
  );
  return {
    calls,
    restore: () => {
      restoreList();
      restoreGet();
    },
  };
}

type BulkWriteCall = {
  method: 'delete' | 'put';
  keys: number;
  batched: boolean;
};

function traceBulkWrites(storage: DurableObjectStorage): {
  calls: BulkWriteCall[];
  restore: () => void;
} {
  const calls: BulkWriteCall[] = [];
  const restoreDelete = patchStorageMethod(
    storage,
    'delete',
    original =>
      function (this: unknown, ...args: unknown[]) {
        const keys = args[0];
        calls.push({
          method: 'delete',
          keys: Array.isArray(keys) ? keys.length : 1,
          batched: Array.isArray(keys),
        });
        return original.apply(this, args);
      }
  );
  const restorePut = patchStorageMethod(
    storage,
    'put',
    original =>
      function (this: unknown, ...args: unknown[]) {
        const entries = args[0];
        const batched = typeof entries !== 'string';
        const keyCount =
          batched && entries !== null && typeof entries === 'object'
            ? Object.keys(entries).length
            : 1;
        calls.push({
          method: 'put',
          keys: keyCount,
          batched,
        });
        return original.apply(this, args);
      }
  );
  return {
    calls,
    restore: () => {
      restorePut();
      restoreDelete();
    },
  };
}

/**
 * One backup row exactly as the previous build held it: the row, its due-index entry and its
 * counters, due now. Returns the immutable R2 key the row owes its write to.
 */
async function seedBackupRow(
  stub: DurableObjectStub<StreamDO>,
  owner: string,
  text: string,
  heldAt = Date.now()
): Promise<string> {
  const bytes = bodyOf(text);
  const enqueuedAt = Date.now();
  const messageId = crypto.randomUUID();
  const key = deadLetterKey(owner, new Date(enqueuedAt), messageId);
  const notBefore = enqueuedAt - 1_000;
  const row = {
    key,
    owner,
    enqueuedAt,
    messageId,
    queue: 'kilo-audit-dlq',
    disposition: {
      fate: 'waiting',
      reason: 'gap',
      attempts: 1,
      final: false,
      stream: owner,
      fromSeq: 3,
      toSeq: 4,
    },
    bytes,
    size: bytes.byteLength,
    digest: await sha256HexOf(bytes),
    heldAt,
    retry: { attempts: 0, notBefore, stage: null, error: null, stuck: false },
  };
  await runInDurableObject(stub, async (_instance, state) => {
    await Promise.all([
      state.storage.put(`dead_letter_backup:${key}`, row),
      state.storage.put(
        `dead_letter_backup_due:${String(notBefore).padStart(15, '0')}:${key}`,
        key
      ),
      state.storage.put('dead_letter_backup_counters', {
        rows: 1,
        bytes: bytes.byteLength,
        conflicts: 0,
        unpaged: 0,
      }),
      state.storage.setAlarm(notBefore),
    ]);
  });
  return key;
}

describe('dead-letter backup legacy drain', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('writes an already-held row to its existing immutable key and releases it, logs only', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-drain');
    const stub = getStreamDOStub(env, stream);
    const key = await seedBackupRow(stub, stream, 'exact body');
    expect(await storedText(key)).toBeNull();

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await storedText(key)).toBe('exact body');
    const released = await backupState(stub);
    expect(released.active).toEqual([]);
    expect(released.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_written');
    // The drain is retention only: no Axiom replay and no page.
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('parks a held row whose key already holds other bytes, preserving both, logs only', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-conflict');
    const stub = getStreamDOStub(env, stream);
    const key = await seedBackupRow(stub, stream, 'held body');
    await env.AUDIT_ARCHIVE.put(key, bodyOf('other bytes already there'));

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await storedText(key)).toBe('other bytes already there');
    const parked = await backupState(stub);
    expect(parked.active).toEqual([]);
    expect(parked.conflicts).toHaveLength(1);
    expect(new TextDecoder().decode(parked.conflicts[0].bytes)).toBe('held body');
    expect(parked.counters).toMatchObject({ conflicts: 1, unpaged: 0 });
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_conflict');
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_parked');
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('logs and clears a parked summary a previous build left unwritten, without paging', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-unpaged');
    const stub = getStreamDOStub(env, stream);
    const bytes = bodyOf('parked before deploy');
    const enqueuedAt = Date.now();
    const key = deadLetterKey(stream, new Date(enqueuedAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          enqueuedAt,
          messageId: 'seeded',
          queue: 'kilo-audit-dlq',
          disposition: {
            fate: 'waiting',
            reason: 'gap',
            attempts: 1,
            final: false,
            stream,
            fromSeq: 3,
            toSeq: 4,
          },
          bytes,
          size: bytes.byteLength,
          digest: await sha256HexOf(bytes),
          heldAt: enqueuedAt,
          retry: { attempts: 1, notBefore: enqueuedAt, stage: 'put', error: 'Error', stuck: false },
          conflict: { detail: 'content', at: enqueuedAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 1,
        }),
        state.storage.put('dead_letter_backup_page', {
          lastPageAt: null,
          conflicts: 1,
          invalid: 0,
          sample: { stream, fromSeq: 3, toSeq: 4, detail: 'content' },
        }),
        state.storage.setAlarm(Date.now() - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const settled = await backupState(stub);
    expect(settled.conflicts).toHaveLength(1);
    expect(settled.counters?.unpaged).toBe(0);
    expect(settled.page).toBeUndefined();
    expect(settled.counters?.page).toEqual(EMPTY_PAGE);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_parked');
    expect(pageTexts(http.requests)).toEqual([]);
    expect(await storedText(key)).toBeNull();
  });

  it('holdDeadLetterBackup admits exact bytes, refuses a conflict, and the alarm flushes them', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-admit');
    const stub = getStreamDOStub(env, stream);
    const bytes = bodyOf('held exact bytes');
    const enqueuedAt = Date.now();
    const messageId = crypto.randomUUID();
    const key = deadLetterKey(stream, new Date(enqueuedAt), messageId);
    const input = {
      key,
      owner: stream,
      enqueuedAt,
      messageId,
      queue: 'kilo-audit-dlq',
      bytes,
      disposition: {
        fate: 'waiting' as const,
        reason: 'final_dlq_attempt',
        attempts: 101,
        final: true,
        stream,
        fromSeq: 1,
        toSeq: 1,
      },
    };

    await expect(stub.holdDeadLetterBackup(input)).resolves.toEqual({ kind: 'held' });
    // A repeated handoff of the same bytes is held again without double-charging the caps.
    await expect(stub.holdDeadLetterBackup(input)).resolves.toEqual({ kind: 'held' });
    await expect(
      stub.holdDeadLetterBackup({ ...input, bytes: bodyOf('other bytes') })
    ).resolves.toEqual({ kind: 'conflict' });

    const held = await backupState(stub);
    expect(held.active).toHaveLength(1);
    expect(new TextDecoder().decode(held.active[0].bytes)).toBe('held exact bytes');
    expect(held.counters).toMatchObject({ rows: 1 });
    expect(await storedText(key)).toBeNull();

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await storedText(key)).toBe('held exact bytes');
    expect((await backupState(stub)).active).toEqual([]);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_held');
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_written');
  });

  it('holdDeadLetterBackup refuses a full store and a misrouted handoff', async () => {
    const stream = uniqueStream('backup-full');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('dead_letter_backup_counters', {
        rows: 256,
        bytes: 0,
        conflicts: 0,
        unpaged: 0,
      });
    });
    const enqueuedAt = Date.now();
    const messageId = crypto.randomUUID();
    const key = deadLetterKey(stream, new Date(enqueuedAt), messageId);
    const input = {
      key,
      owner: stream,
      enqueuedAt,
      messageId,
      queue: 'kilo-audit-dlq',
      bytes: bodyOf('too late'),
      disposition: {
        fate: 'waiting' as const,
        reason: 'final_dlq_attempt',
        attempts: 101,
        final: true,
        stream,
        fromSeq: 1,
        toSeq: 1,
      },
    };
    await expect(stub.holdDeadLetterBackup(input)).resolves.toEqual({ kind: 'full' });
    await expect(
      stub.holdDeadLetterBackup({
        ...input,
        key: deadLetterKey(uniqueStream('other'), new Date(enqueuedAt), messageId),
      })
    ).resolves.toEqual({ kind: 'invalid' });
    expect((await backupState(stub)).active).toEqual([]);
  });

  it('persists nothing when custody registration fails and registers again on retry', async () => {
    const stream = uniqueStream('backup-registration-retry');
    const stub = getStreamDOStub(env, stream);
    const enqueuedAt = Date.now();
    const messageId = crypto.randomUUID();
    const input = {
      key: deadLetterKey(stream, new Date(enqueuedAt), messageId),
      owner: stream,
      enqueuedAt,
      messageId,
      queue: 'kilo-audit-dlq',
      bytes: bodyOf('retry registration'),
      disposition: {
        fate: 'waiting' as const,
        reason: 'final_dlq_attempt' as const,
        attempts: 101,
        final: true,
        stream,
        fromSeq: 1,
        toSeq: 1,
      },
    };
    await runInDurableObject(stub, async (_instance, state) => {
      let registrations = 0;
      const ctx: BackupContext = {
        storage: state.storage,
        bucket: env.AUDIT_ARCHIVE,
        ownsStream: name => name === stream,
        noteStream: async () => {
          registrations += 1;
          if (registrations === 1) throw new Error('registry unavailable');
        },
        serialiseState: work => work(),
        backoffMs: () => 1_000,
      };

      await expect(hold(ctx, input)).rejects.toThrow('registry unavailable');
      expect(await state.storage.get('dead_letter_backup_counters')).toBeUndefined();
      expect((await state.storage.list({ prefix: 'dead_letter_backup:' })).size).toBe(0);

      await expect(hold(ctx, input)).resolves.toEqual({ kind: 'held' });
      expect(registrations).toBe(2);
      expect(await state.storage.get('dead_letter_backup_counters')).toMatchObject({ rows: 1 });
    });
  });

  it('purges an expired active row without writing R2 and logs only metadata', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-active-expired');
    const stub = getStreamDOStub(env, stream);
    const canary = 'CANARY_PII_MARKER_ACTIVE_2c4e';
    const heldAt = Date.now() - ARCHIVE_RETENTION_MS - 60_000;
    const key = await seedBackupRow(stub, stream, canary, heldAt);

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await storedText(key)).toBeNull();
    const state = await backupState(stub);
    expect(state.active).toEqual([]);
    expect(state.conflicts).toEqual([]);
    expect(state.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    expect(state.alarm).toBeNull();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.lines.join('\n')).not.toContain(canary);
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('purges an expired parked conflict row and releases its counters with no further wake', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-conflict-expired');
    const stub = getStreamDOStub(env, stream);
    const canary = 'CANARY_PII_MARKER_CONFLICT_7f3a';
    const bytes = bodyOf(canary);
    const now = Date.now();
    const heldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const key = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          enqueuedAt: heldAt,
          messageId: 'expired-conflict',
          queue: 'kilo-audit-dlq',
          disposition: {
            fate: 'waiting',
            reason: 'gap',
            attempts: 1,
            final: false,
            stream,
            fromSeq: 3,
            toSeq: 4,
          },
          bytes,
          size: bytes.byteLength,
          digest: await sha256HexOf(bytes),
          heldAt,
          retry: { attempts: 1, notBefore: heldAt, stage: 'put', error: 'Error', stuck: false },
          conflict: { detail: 'content', at: heldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.active).toEqual([]);
    expect(state.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    expect(state.alarm).toBeNull();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.lines.join('\n')).not.toContain(canary);
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('arms the earliest expiry for an unexpired parked conflict row and bounds missing timestamps', async () => {
    const stream = uniqueStream('backup-conflict-expiry-wake');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const bytes = bodyOf('parked for retention wake');
    const key = deadLetterKey(stream, new Date(now), crypto.randomUUID());
    const malformedKey = deadLetterKey(stream, new Date(now), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          enqueuedAt: now,
          messageId: 'parked-wake',
          queue: 'kilo-audit-dlq',
          disposition: {
            fate: 'waiting',
            reason: 'gap',
            attempts: 1,
            final: false,
            stream,
            fromSeq: 1,
            toSeq: 1,
          },
          bytes,
          size: bytes.byteLength,
          digest: await sha256HexOf(bytes),
          heldAt,
          retry: { attempts: 1, notBefore: heldAt, stage: 'put', error: 'Error', stuck: false },
          conflict: { detail: 'content', at: heldAt },
        }),
        // A malformed legacy fixture with no timestamp gets a bounded deadline, not deletion.
        state.storage.put(`dead_letter_backup_conflict:${malformedKey}`, {
          owner: stream,
          bytes: bodyOf('legacy without timestamp'),
          size: bodyOf('legacy without timestamp').byteLength,
          conflict: { detail: 'legacy' },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 2,
          bytes: bytes.byteLength + 23,
          conflicts: 2,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toHaveLength(2);
    expect(state.alarm).toBe(heldAt + ARCHIVE_RETENTION_MS);
  });

  it('expiring an already-paged conflict row does not cancel a newer unpaged conflict alert', async () => {
    const stream = uniqueStream('backup-conflict-page-accounting');
    const stub = getStreamDOStub(env, stream);
    const logs = captureLogs();
    const now = Date.now();
    const oldHeldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const newHeldAt = now - 30_000;
    const oldKey = deadLetterKey(stream, new Date(oldHeldAt), crypto.randomUUID());
    const newKey = deadLetterKey(stream, new Date(newHeldAt), crypto.randomUUID());
    const oldCanary = 'CANARY_PII_MARKER_OLD_CONFLICT_5a10';
    const newCanary = 'CANARY_PII_MARKER_NEW_CONFLICT_c7e2';
    const oldBytes = bodyOf(oldCanary);
    const newBytes = bodyOf(newCanary);
    const sample = { stream, fromSeq: 7, toSeq: 8, detail: 'content' };
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${oldKey}`, {
          key: oldKey,
          owner: stream,
          heldAt: oldHeldAt,
          bytes: oldBytes,
          size: oldBytes.byteLength,
          conflict: { detail: 'content', at: oldHeldAt },
        }),
        state.storage.put(`dead_letter_backup_conflict:${newKey}`, {
          key: newKey,
          owner: stream,
          heldAt: newHeldAt,
          bytes: newBytes,
          size: newBytes.byteLength,
          conflict: { detail: 'content', at: newHeldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 2,
          bytes: oldBytes.byteLength + newBytes.byteLength,
          conflicts: 2,
          unpaged: 1,
        }),
        state.storage.put('dead_letter_backup_page', {
          lastPageAt: now - 10_000,
          conflicts: 1,
          invalid: 0,
          sample,
          unpagedKeys: [newKey],
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts.map(row => row.key)).toEqual([newKey]);
    expect(state.counters).toMatchObject({
      rows: 1,
      bytes: newBytes.byteLength,
      conflicts: 1,
      unpaged: 0,
    });
    expect(state.page).toBeUndefined();
    expect(state.counters?.page).toMatchObject({
      conflicts: 0,
      invalid: 0,
      sample: null,
      unpagedKeys: [],
    });
    expect(state.alarm).toBe(newHeldAt + ARCHIVE_RETENTION_MS);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_parked');
    const parkedPage = logs.lines
      .map(line => {
        try {
          return JSON.parse(line) as {
            event?: string;
            conflicts?: number;
            fromSeq?: number;
            toSeq?: number;
            detail?: string;
          };
        } catch {
          return {};
        }
      })
      .find(line => line.event === 'audit_relay.dead_letter_backup_parked');
    expect(parkedPage).toMatchObject({ conflicts: 1, fromSeq: 7, toSeq: 8, detail: 'content' });
    expect(logs.lines.join('\n')).not.toContain(oldCanary);
    expect(logs.lines.join('\n')).not.toContain(newCanary);
  });

  it('sweeps conflict rows past one bounded page with a cursor and arms the earliest expiry', async () => {
    const stream = uniqueStream('backup-conflict-sweep-cursor');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const expiredAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const firstPage = DEAD_LETTER_BACKUP_MAX_ROWS + 1;
    const unexpiredKeys = Array.from(
      { length: firstPage },
      (_, index) => `row-${String(index).padStart(4, '0')}`
    );
    const expiredKey = 'zzz-expired';
    const bytes = bodyOf('synthetic conflict payload');
    const entries: Record<string, unknown> = {};
    for (const key of [...unexpiredKeys, expiredKey]) {
      const at = key === expiredKey ? expiredAt : heldAt;
      entries[`dead_letter_backup_conflict:${key}`] = {
        key,
        owner: stream,
        heldAt: at,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at },
      };
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const keys = Object.keys(entries);
      for (let index = 0; index < keys.length; index += 64) {
        const chunk: Record<string, unknown> = {};
        for (const key of keys.slice(index, index + 64)) chunk[key] = entries[key];
        await state.storage.put(chunk);
      }
      await Promise.all([
        state.storage.put('dead_letter_backup_counters', {
          rows: firstPage + 1,
          bytes: bytes.byteLength * (firstPage + 1),
          conflicts: firstPage + 1,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toHaveLength(firstPage);
    expect(
      (await runInDurableObject(stub, (_instance, storage) =>
        storage.storage.get(`dead_letter_backup_conflict:${expiredKey}`)
      )) as unknown
    ).toBeUndefined();
    expect(state.counters?.rows).toBe(firstPage);
    expect(state.counters?.conflicts).toBe(firstPage);
    expect(state.alarm).toBe(heldAt + ARCHIVE_RETENTION_MS);
  });

  it('wakes immediately for a missing-timestamp row when only the planner runs', async () => {
    const stream = uniqueStream('backup-missing-timestamp-planner');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const bytes = bodyOf('legacy no timestamp');
    const key = deadLetterKey(stream, new Date(now), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          owner: stream,
          bytes,
          size: bytes.byteLength,
          conflict: { detail: 'legacy' },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 0,
        }),
      ]);
    });

    await abortAllDurableObjects();
    const restarted = getStreamDOStub(env, stream);
    expect((await backupState(restarted)).alarm).toBe(now);

    expect(await runDurableObjectAlarm(restarted)).toBe(true);
    const state = await backupState(restarted);
    expect(state.conflicts).toHaveLength(1);
    expect(state.alarm).toBe(now + ARCHIVE_RETENTION_MS);
  });

  it('deletes an expired active row due entry by its stored key, never its raw key field', async () => {
    const stream = uniqueStream('backup-expired-due-key');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const sharedNotBefore = now + 60_000;
    const storedKey = 'expired-stored-key';
    const victimKey = deadLetterKey(stream, new Date(now), crypto.randomUUID());
    const victimBytes = bodyOf('victim body');
    const expiredBytes = bodyOf('expired body');
    const dueEntry = (key: string): string =>
      `dead_letter_backup_due:${String(sharedNotBefore).padStart(15, '0')}:${key}`;
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup:${storedKey}`, {
          key: victimKey,
          owner: stream,
          heldAt: now - ARCHIVE_RETENTION_MS - 60_000,
          bytes: expiredBytes,
          size: expiredBytes.byteLength,
          retry: {
            attempts: 0,
            notBefore: sharedNotBefore,
            stage: null,
            error: null,
            stuck: false,
          },
        }),
        state.storage.put(`dead_letter_backup:${victimKey}`, {
          key: victimKey,
          owner: stream,
          heldAt: now - 30_000,
          bytes: victimBytes,
          size: victimBytes.byteLength,
          retry: {
            attempts: 0,
            notBefore: sharedNotBefore,
            stage: null,
            error: null,
            stuck: false,
          },
        }),
        state.storage.put(dueEntry(storedKey), storedKey),
        state.storage.put(dueEntry(victimKey), victimKey),
        state.storage.put('dead_letter_backup_counters', {
          rows: 2,
          bytes: expiredBytes.byteLength + victimBytes.byteLength,
          conflicts: 0,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.active.map(row => row.key)).toEqual([victimKey]);
    expect(state.counters).toEqual({
      rows: 1,
      bytes: victimBytes.byteLength,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    const due = await runInDurableObject(stub, async (_instance, storage) => ({
      own: await storage.storage.get(dueEntry(storedKey)),
      victim: await storage.storage.get(dueEntry(victimKey)),
    }));
    expect(due).toEqual({ own: undefined, victim: victimKey });
  });

  it('arms expiry for a conflict row parked by the due loop after an empty completed sweep', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('backup-due-park-after-sweep');
    const stub = getStreamDOStub(env, stream);
    const heldAt = Date.now() - 30_000;
    const key = await seedBackupRow(stub, stream, 'held body', heldAt);
    await env.AUDIT_ARCHIVE.put(key, bodyOf('other bytes already there'));
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put('dead_letter_backup_sweep_cursor', {
        active: null,
        activeDone: true,
        conflicts: null,
        conflictsDone: true,
        nextExpiry: null,
      });
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toHaveLength(1);
    expect(state.counters).toMatchObject({ rows: 1, conflicts: 1, unpaged: 0 });
    expect(state.alarm).toBe(heldAt + ARCHIVE_RETENTION_MS);
  });

  it('releases accounting and page state for malformed non-object conflict rows', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-malformed-conflict');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('dead_letter_backup_conflict:bad', 'not-an-object'),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: 500,
          conflicts: 1,
          unpaged: 1,
        }),
        state.storage.put('dead_letter_backup_page', {
          lastPageAt: null,
          conflicts: 1,
          invalid: 0,
          sample: { stream, fromSeq: 1, toSeq: 1, detail: 'content' },
          unpagedKeys: ['bad'],
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    expect(state.page).toBeUndefined();
    expect(state.alarm).toBeNull();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
  });

  it('purges a malformed non-object active row, its due entry, and its charged bytes', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-malformed-active');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const notBefore = now - 1_000;
    const dueKey = `dead_letter_backup_due:${String(notBefore).padStart(15, '0')}:bad-active`;
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('dead_letter_backup:bad-active', 'not-an-object'),
        state.storage.put(dueKey, 'bad-active'),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: 12_345,
          conflicts: 0,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.active).toEqual([]);
    expect(state.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    expect(
      await runInDurableObject(stub, (_instance, storage) => storage.storage.get(dueKey))
    ).toBeUndefined();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
  });

  it('never serialises unvalidated legacy row fields into expiry logs', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-expiry-log-fields');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const canary = 'CANARY_PII_MARKER_LOG_FIELDS_f00d';
    const bytes = bodyOf('expired payload');
    const heldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const key = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: { leak: canary },
          queue: { leak: canary },
          heldAt,
          bytes,
          size: bytes.byteLength,
          disposition: {
            fate: 'waiting',
            fromSeq: { leak: canary },
            toSeq: [canary],
            leak: canary,
          },
          conflict: { detail: canary, at: heldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 0,
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.lines.join('\n')).not.toContain(canary);
    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.counters).toEqual({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
  });

  it('releases pending summary accounting when a parked row expires', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-pending-expiry');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const bytes = bodyOf('expired pending parked body');
    const key = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          heldAt,
          bytes,
          size: bytes.byteLength,
          conflict: { detail: 'content', at: heldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 1,
          page: {
            lastPageAt: null,
            conflicts: 1,
            invalid: 0,
            sample: { stream, fromSeq: 3, toSeq: 4, detail: 'content' },
            unpagedKeys: [key],
          },
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.page).toBeUndefined();
    expect(state.counters).toMatchObject({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
    });
    expect(state.counters?.page).toEqual(EMPTY_PAGE);
    expect(state.alarm).toBeNull();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_parked');
  });

  it('releases invalid pending summary accounting when an invalid parked row expires', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-invalid-pending-expiry');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const bytes = bodyOf('expired invalid parked body');
    const key = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          heldAt,
          bytes,
          size: bytes.byteLength,
          conflict: { detail: 'row_integrity', at: heldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 1,
          page: {
            lastPageAt: null,
            conflicts: 0,
            invalid: 1,
            sample: { stream, fromSeq: 1, toSeq: 2, detail: 'row_integrity' },
            unpagedKeys: [key],
          },
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.page).toBeUndefined();
    expect(state.counters).toMatchObject({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
    });
    expect(state.counters?.page).toEqual(EMPTY_PAGE);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_parked');
  });

  it('releases legacy page drift without unpagedKeys when a parked row expires', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-legacy-pending-expiry');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const bytes = bodyOf('expired legacy parked body');
    const key = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put(`dead_letter_backup_conflict:${key}`, {
          key,
          owner: stream,
          heldAt,
          bytes,
          size: bytes.byteLength,
          conflict: { detail: 'content', at: heldAt },
        }),
        state.storage.put('dead_letter_backup_counters', {
          rows: 1,
          bytes: bytes.byteLength,
          conflicts: 1,
          unpaged: 0,
        }),
        state.storage.put('dead_letter_backup_page', {
          lastPageAt: null,
          conflicts: 1,
          invalid: 0,
          sample: { stream, fromSeq: 5, toSeq: 6, detail: 'content' },
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.conflicts).toEqual([]);
    expect(state.page).toBeUndefined();
    expect(state.counters).toMatchObject({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
    });
    expect(state.counters?.page).toEqual(EMPTY_PAGE);
    expect(state.alarm).toBeNull();
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_expired');
    expect(logs.events()).not.toContain('audit_relay.dead_letter_backup_parked');
  });

  it('clears orphaned pending summary and unpaged state when no rows remain', async () => {
    const logs = captureLogs();
    const stream = uniqueStream('backup-orphaned-pending');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    await runInDurableObject(stub, async (_instance, state) => {
      await Promise.all([
        state.storage.put('dead_letter_backup_counters', {
          rows: 0,
          bytes: 0,
          conflicts: 0,
          unpaged: 1,
        }),
        state.storage.put('dead_letter_backup_page', {
          lastPageAt: now - 10_000,
          conflicts: 1,
          invalid: 0,
          sample: { stream, fromSeq: 7, toSeq: 8, detail: 'content' },
          unpagedKeys: [],
        }),
        state.storage.setAlarm(now - 1_000),
      ]);
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const state = await backupState(stub);
    expect(state.page).toBeUndefined();
    expect(state.counters).toMatchObject({
      rows: 0,
      bytes: 0,
      conflicts: 0,
      unpaged: 0,
    });
    expect(state.counters?.page).toMatchObject({
      lastPageAt: now - 10_000,
      conflicts: 0,
      invalid: 0,
      sample: null,
      unpagedKeys: [],
    });
    expect(state.alarm).toBeNull();
    expect(needsWake(state.counters)).toBe(false);
    expect(logs.events()).toContain('audit_relay.dead_letter_backup_parked');
  });

  it('backfills legacy rows across bounded pages, survives an interruption, and finishes atomically', async () => {
    const stream = uniqueStream('backup-backfill-pages');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const bytes = bodyOf('legacy payload');
    const total = DEAD_LETTER_BACKUP_MAX_ROWS + 1;
    const entries: Record<string, unknown> = {};
    for (let index = 0; index < total; index += 1) {
      const key = `legacy-${String(index).padStart(4, '0')}`;
      entries[`dead_letter_backup_conflict:${key}`] = {
        key,
        owner: stream,
        heldAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: heldAt },
      };
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const keys = Object.keys(entries);
      for (let index = 0; index < keys.length; index += 64) {
        const chunk: Record<string, unknown> = {};
        for (const key of keys.slice(index, index + 64)) chunk[key] = entries[key];
        await state.storage.put(chunk);
      }
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: total,
        bytes: bytes.byteLength * total,
        conflicts: total,
        unpaged: 0,
      });
      await state.storage.deleteAlarm();
    });
    await runInDurableObject(stub, async (_instance, state) => {
      const live: BackupContext = {
        storage: state.storage,
        bucket: env.AUDIT_ARCHIVE,
        ownsStream: () => true,
        noteStream: async () => {},
        serialiseState: work => work(),
        backoffMs: () => 1_000,
      };
      let failOnce = true;
      const restoreFail = patchStorageMethod(
        state.storage,
        'list',
        original =>
          function (this: unknown, ...args: unknown[]) {
            const options = (args[0] ?? {}) as { prefix?: string };
            if (failOnce && options.prefix === 'dead_letter_backup_conflict:') {
              failOnce = false;
              throw new Error('transient backfill list failure');
            }
            return original.apply(this, args);
          }
      );
      const counters = await state.storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
      try {
        await expect(drain(live, counters)).rejects.toThrow('transient backfill list failure');
      } finally {
        restoreFail();
      }
      expect(await isBackupExpiryIndexReady(state.storage)).toBe(false);
      expect(await state.storage.get('dead_letter_backup_expiry_migration')).toBeUndefined();

      const firstPageWake = await drain(live, counters);
      expect(firstPageWake).toBe(Date.now());
      expect(await isBackupExpiryIndexReady(state.storage)).toBe(false);
      const expired = await drain(live, counters);
      expect(expired).toBe(heldAt + ARCHIVE_RETENTION_MS);
      expect(await isBackupExpiryIndexReady(state.storage)).toBe(true);
      const indexed = await state.storage.list({ prefix: 'dead_letter_backup_expiry:' });
      expect(indexed.size).toBe(total);
      const raw = await state.storage.list({ prefix: 'dead_letter_backup_conflict:' });
      expect(raw.size).toBe(total);
    });
  });

  it('backs off the alarm after a backup drain failure instead of hot-looping', async () => {
    const stream = uniqueStream('backup-drain-failure-backoff');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const bytes = bodyOf('failure payload');
    const key = 'row';
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put(`dead_letter_backup_conflict:${key}`, {
        key,
        owner: stream,
        heldAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: heldAt },
      });
      await state.storage.put('legacy_stream', stream);
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: 1,
        bytes: bytes.byteLength,
        conflicts: 1,
        unpaged: 0,
      });
      await state.storage.setAlarm(now - 1_000);
    });
    let restore: (() => void) | undefined;
    await runInDurableObject(stub, async (_instance, state) => {
      restore = patchStorageMethod(
        state.storage,
        'list',
        original =>
          function (this: unknown, ...args: unknown[]) {
            const options = (args[0] ?? {}) as { prefix?: string; limit?: number };
            if (
              options.prefix === 'dead_letter_backup_conflict:' &&
              options.limit === DEAD_LETTER_BACKUP_MAX_ROWS + 1
            ) {
              throw new Error('persistent list failure');
            }
            return original.apply(this, args);
          }
      );
    });
    try {
      await runDurableObjectAlarm(stub).catch(() => false);
    } finally {
      await runInDurableObject(stub, async () => {
        restore?.();
      });
    }
    const state = await backupState(stub);
    expect(state.alarm).not.toBeNull();
    expect(state.alarm as number).toBeGreaterThanOrEqual(now + LEGACY_DRAIN_RETRY_MS);
    expect(state.alarm as number).toBeLessThan(now + LEGACY_DRAIN_RETRY_MS + 5_000);
  });

  it('uses compact metadata only for unexpired sweeps and planning after mixed backfill', async () => {
    const stream = uniqueStream('backup-indexed-work-count');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const activeBytes = bodyOf('newly admitted active payload');
    const legacyBytes = bodyOf('legacy parked payload');
    const enqueuedAt = Date.now();
    const messageId = crypto.randomUUID();
    const activeKey = deadLetterKey(stream, new Date(enqueuedAt), messageId);
    await expect(
      stub.holdDeadLetterBackup({
        key: activeKey,
        owner: stream,
        enqueuedAt,
        messageId,
        queue: 'kilo-audit-dlq',
        bytes: activeBytes,
        disposition: {
          fate: 'waiting',
          reason: 'final_dlq_attempt',
          attempts: 101,
          final: true,
          stream,
          fromSeq: 1,
          toSeq: 1,
        },
      })
    ).resolves.toEqual({ kind: 'held' });
    const conflictKey = deadLetterKey(stream, new Date(heldAt), crypto.randomUUID());
    await runInDurableObject(stub, async (_instance, state) => {
      const activeRow = await state.storage.get<BackupRow & Record<string, unknown>>(
        `dead_letter_backup:${activeKey}`
      );
      const oldNotBefore = activeRow?.retry.notBefore;
      const futureNotBefore = Date.now() + 3_600_000;
      if (activeRow && typeof oldNotBefore === 'number') {
        await state.storage.delete(
          `dead_letter_backup_due:${String(oldNotBefore).padStart(15, '0')}:${activeKey}`
        );
      }
      if (activeRow) {
        await state.storage.put(`dead_letter_backup:${activeKey}`, {
          ...activeRow,
          retry: { ...activeRow.retry, notBefore: futureNotBefore },
        });
        await state.storage.put(
          `dead_letter_backup_due:${String(futureNotBefore).padStart(15, '0')}:${activeKey}`,
          activeKey
        );
      }
      await state.storage.put(`dead_letter_backup_conflict:${conflictKey}`, {
        key: conflictKey,
        owner: stream,
        heldAt,
        bytes: legacyBytes,
        size: legacyBytes.byteLength,
        conflict: { detail: 'content', at: heldAt },
      });
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: 2,
        bytes: activeBytes.byteLength + legacyBytes.byteLength,
        conflicts: 1,
        unpaged: 0,
      });
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await runInDurableObject(stub, async (_instance, state) => {
      expect(await isBackupExpiryIndexReady(state.storage)).toBe(true);
      const counters = await state.storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
      const trace = traceStorageCalls(state.storage);
      try {
        const live: BackupContext = {
          storage: state.storage,
          bucket: env.AUDIT_ARCHIVE,
          ownsStream: () => true,
          noteStream: async () => {},
          serialiseState: work => work(),
          backoffMs: () => 1_000,
        };
        await drain(live, counters);
        const drainCalls = trace.calls.splice(0);
        const planned = await earliestBackupExpiry(state.storage);
        const plannerCalls = trace.calls.splice(0);

        const rawCalls = [...drainCalls, ...plannerCalls].filter(
          call =>
            (call.method === 'list' &&
              (call.prefix === 'dead_letter_backup:' ||
                call.prefix === 'dead_letter_backup_conflict:')) ||
            (call.method === 'get' &&
              (call.key?.startsWith('dead_letter_backup:') ||
                call.key?.startsWith('dead_letter_backup_conflict:')))
        );
        expect(rawCalls).toEqual([]);
        expect([...drainCalls, ...plannerCalls].every(call => call.payloadBytes === 0)).toBe(true);
        const plannerLists = plannerCalls.filter(
          call => call.method === 'list' && call.prefix === 'dead_letter_backup_expiry:'
        );
        expect(plannerLists).toHaveLength(1);
        expect(plannerLists[0]).toMatchObject({ limit: 1, entries: 1, payloadBytes: 0 });
        expect(planned).toEqual({ next: heldAt + ARCHIVE_RETENTION_MS, truncated: false });
      } finally {
        trace.restore();
      }
    });
  });

  it('chunks a large expiry sweep into bounded bulk deletes and puts', async () => {
    const stream = uniqueStream('backup-sweep-bulk-storage');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const expiredAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const heldAt = now - 30_000;
    const bytes = bodyOf('compact metadata payload');
    const expiredCount = 120;
    const movedCount = 130;
    const stamp = (value: number): string => String(value).padStart(15, '0');
    const expiryPrefix = 'dead_letter_backup_expiry:';
    const conflictPrefix = 'dead_letter_backup_conflict:';
    const entries: Record<string, unknown> = {};
    for (let index = 0; index < expiredCount; index += 1) {
      const storedKey = `expired-${String(index).padStart(4, '0')}`;
      entries[conflictPrefix + storedKey] = {
        key: storedKey,
        owner: stream,
        heldAt: expiredAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: expiredAt },
      };
      entries[`${expiryPrefix}${stamp(expiredAt)}:c:${storedKey}`] = {
        lane: 'conflict',
        at: expiredAt,
        size: bytes.byteLength,
        malformed: false,
        log: { queue: null, stream: null, fromSeq: null, toSeq: null, fate: null },
        detail: 'content',
        conflictAt: expiredAt,
        owner: stream,
      };
    }
    for (let index = 0; index < movedCount; index += 1) {
      const storedKey = `moved-${String(index).padStart(4, '0')}`;
      entries[conflictPrefix + storedKey] = {
        key: storedKey,
        owner: stream,
        heldAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: heldAt },
      };
      entries[`${expiryPrefix}${stamp(expiredAt)}:c:${storedKey}`] = {
        lane: 'conflict',
        at: heldAt,
        size: bytes.byteLength,
        malformed: false,
        log: { queue: null, stream: null, fromSeq: null, toSeq: null, fate: null },
        detail: 'content',
        conflictAt: heldAt,
        owner: stream,
      };
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const keys = Object.keys(entries);
      for (let index = 0; index < keys.length; index += 64) {
        const chunk: Record<string, unknown> = {};
        for (const key of keys.slice(index, index + 64)) chunk[key] = entries[key];
        await state.storage.put(chunk);
      }
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: expiredCount + movedCount,
        bytes: bytes.byteLength * (expiredCount + movedCount),
        conflicts: expiredCount + movedCount,
        unpaged: 0,
      });
      await state.storage.put('dead_letter_backup_expiry_migration', {
        active: null,
        activeDone: true,
        conflicts: null,
        conflictsDone: true,
      });
    });

    let bulkCalls: BulkWriteCall[] = [];
    await runInDurableObject(stub, async (_instance, state) => {
      const live: BackupContext = {
        storage: state.storage,
        bucket: env.AUDIT_ARCHIVE,
        ownsStream: () => true,
        noteStream: async () => {},
        serialiseState: work => work(),
        backoffMs: () => 1_000,
      };
      const counters = await state.storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
      const trace = traceBulkWrites(state.storage);
      try {
        await drain(live, counters);
        bulkCalls = [...trace.calls];
      } finally {
        trace.restore();
      }
    });

    const deleteCalls = bulkCalls.filter(call => call.method === 'delete');
    const putCalls = bulkCalls.filter(call => call.method === 'put');
    expect(bulkCalls.every(call => call.batched && call.keys > 0 && call.keys <= 128)).toBe(true);
    expect(deleteCalls.map(call => call.keys)).toEqual([128, 128, 114]);
    expect(putCalls.map(call => call.keys)).toEqual([128, 3]);
    const state = await backupState(stub);
    expect(state.active).toEqual([]);
    expect(state.conflicts).toHaveLength(movedCount);
    expect(state.counters).toEqual({
      rows: movedCount,
      bytes: bytes.byteLength * movedCount,
      conflicts: movedCount,
      unpaged: 0,
      page: EMPTY_PAGE,
    });
    await runInDurableObject(stub, async (_instance, storage) => {
      expect((await storage.storage.list({ prefix: expiryPrefix })).size).toBe(movedCount);
    });
  });

  it('waits for every bulk storage chunk to settle before rethrowing the first failure', async () => {
    const stream = uniqueStream('backup-bulk-settle-failure');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const expiredAt = now - ARCHIVE_RETENTION_MS - 60_000;
    const bytes = bodyOf('bulk settle payload');
    const total = 70;
    const expiryPrefix = 'dead_letter_backup_expiry:';
    const conflictPrefix = 'dead_letter_backup_conflict:';
    const stamp = (value: number): string => String(value).padStart(15, '0');
    const entries: Record<string, unknown> = {};
    for (let index = 0; index < total; index += 1) {
      const storedKey = `expired-${String(index).padStart(4, '0')}`;
      entries[conflictPrefix + storedKey] = {
        key: storedKey,
        owner: stream,
        heldAt: expiredAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: expiredAt },
      };
      entries[`${expiryPrefix}${stamp(expiredAt)}:c:${storedKey}`] = {
        lane: 'conflict',
        at: expiredAt,
        size: bytes.byteLength,
        malformed: false,
        log: { queue: null, stream: null, fromSeq: null, toSeq: null, fate: null },
        detail: 'content',
        conflictAt: expiredAt,
        owner: stream,
      };
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const keys = Object.keys(entries);
      for (let index = 0; index < keys.length; index += 64) {
        const chunk: Record<string, unknown> = {};
        for (const key of keys.slice(index, index + 64)) chunk[key] = entries[key];
        await state.storage.put(chunk);
      }
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: total,
        bytes: bytes.byteLength * total,
        conflicts: total,
        unpaged: 0,
      });
      await state.storage.put('dead_letter_backup_expiry_migration', {
        active: null,
        activeDone: true,
        conflicts: null,
        conflictsDone: true,
      });
    });

    await runInDurableObject(stub, async (_instance, state) => {
      const live: BackupContext = {
        storage: state.storage,
        bucket: env.AUDIT_ARCHIVE,
        ownsStream: () => true,
        noteStream: async () => {},
        serialiseState: work => work(),
        backoffMs: () => 1_000,
      };
      const counters = await state.storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
      let bulkDeleteCalls = 0;
      let secondChunkSettled = false;
      const restore = patchStorageMethod(
        state.storage,
        'delete',
        original =>
          function (this: unknown, ...args: unknown[]) {
            bulkDeleteCalls += 1;
            if (bulkDeleteCalls === 1) {
              return Promise.reject(new Error('bulk delete failed'));
            }
            if (bulkDeleteCalls === 2) {
              return new Promise(resolve => {
                setTimeout(() => {
                  secondChunkSettled = true;
                  resolve(undefined);
                }, 20);
              });
            }
            return original.apply(this, args);
          }
      );
      try {
        await expect(drain(live, counters)).rejects.toThrow('bulk delete failed');
        expect(bulkDeleteCalls).toBe(2);
        expect(secondChunkSettled).toBe(true);
      } finally {
        restore();
      }
    });
  });

  it('chunks expiry-index backfill writes into bounded bulk puts', async () => {
    const stream = uniqueStream('backup-backfill-bulk-storage');
    const stub = getStreamDOStub(env, stream);
    const now = Date.now();
    const heldAt = now - 30_000;
    const bytes = bodyOf('legacy bulk payload');
    const total = 200;
    const entries: Record<string, unknown> = {};
    for (let index = 0; index < total; index += 1) {
      const key = `legacy-${String(index).padStart(4, '0')}`;
      entries[`dead_letter_backup_conflict:${key}`] = {
        key,
        owner: stream,
        heldAt,
        bytes,
        size: bytes.byteLength,
        conflict: { detail: 'content', at: heldAt },
      };
    }
    await runInDurableObject(stub, async (_instance, state) => {
      const keys = Object.keys(entries);
      for (let index = 0; index < keys.length; index += 64) {
        const chunk: Record<string, unknown> = {};
        for (const key of keys.slice(index, index + 64)) chunk[key] = entries[key];
        await state.storage.put(chunk);
      }
      await state.storage.put(DEAD_LETTER_BACKUP_COUNTERS_KEY, {
        rows: total,
        bytes: bytes.byteLength * total,
        conflicts: total,
        unpaged: 0,
      });
    });

    let bulkCalls: BulkWriteCall[] = [];
    await runInDurableObject(stub, async (_instance, state) => {
      const live: BackupContext = {
        storage: state.storage,
        bucket: env.AUDIT_ARCHIVE,
        ownsStream: () => true,
        noteStream: async () => {},
        serialiseState: work => work(),
        backoffMs: () => 1_000,
      };
      const counters = await state.storage.get<BackupCounters>(DEAD_LETTER_BACKUP_COUNTERS_KEY);
      const trace = traceBulkWrites(state.storage);
      try {
        await drain(live, counters);
        bulkCalls = [...trace.calls];
      } finally {
        trace.restore();
      }
    });

    expect(bulkCalls.every(call => call.method === 'put' && call.batched)).toBe(true);
    expect(bulkCalls.every(call => call.keys > 0 && call.keys <= 128)).toBe(true);
    expect(bulkCalls.map(call => call.keys)).toEqual([128, 73]);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await isBackupExpiryIndexReady(state.storage)).toBe(true);
      const expiry = await state.storage.list({ prefix: 'dead_letter_backup_expiry:' });
      const raw = await state.storage.list({ prefix: 'dead_letter_backup_conflict:' });
      expect(expiry.size).toBe(total);
      expect(raw.size).toBe(total);
    });
    const state = await backupState(stub);
    expect(state.counters).toEqual({
      rows: total,
      bytes: bytes.byteLength * total,
      conflicts: total,
      unpaged: 0,
    });
  });

  it('never reads or replays a historical dead-letter object that no custody row names', async () => {
    const http = recordingFetch(request => axiomOk(request));
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('backup-historical');
    const stub = getStreamDOStub(env, stream);
    const key = deadLetterKey(stream, new Date(), crypto.randomUUID());
    await env.AUDIT_ARCHIVE.put(key, bodyOf('historical dead letter'));
    await runInDurableObject(stub, async (_instance, state) =>
      state.storage.setAlarm(Date.now() - 1_000)
    );

    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await storedText(key)).toBe('historical dead letter');
    expect(axiomRequests(http.requests)).toEqual([]);
    expect(pageTexts(http.requests)).toEqual([]);
  });
});
