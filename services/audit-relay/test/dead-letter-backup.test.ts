import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStreamDOStub } from '../src/dos/StreamDO';
import type { StreamDO } from '../src/dos/StreamDO';
import { hold } from '../src/dos/stream/dead-letter-backup';
import type { BackupContext } from '../src/dos/stream/dead-letter-backup';
import { deadLetterKey } from '../src/relay/archive';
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

type BackupView = {
  active: BackupRow[];
  conflicts: (BackupRow & { conflict: { detail: string } })[];
  counters: { rows: number; bytes: number; conflicts: number; unpaged: number } | undefined;
  alarm: number | null;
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
    counters: await state.storage.get('dead_letter_backup_counters'),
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

/**
 * One backup row exactly as the previous build held it: the row, its due-index entry and its
 * counters, due now. Returns the immutable R2 key the row owes its write to.
 */
async function seedBackupRow(
  stub: DurableObjectStub<StreamDO>,
  owner: string,
  text: string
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
    heldAt: enqueuedAt,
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
    expect(released.counters).toEqual({ rows: 0, bytes: 0, conflicts: 0, unpaged: 0 });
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
