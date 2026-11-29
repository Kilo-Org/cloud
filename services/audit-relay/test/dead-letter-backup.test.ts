import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStreamDOStub } from '../src/dos/StreamDO';
import type { StreamDO } from '../src/dos/StreamDO';
import {
  DEAD_LETTER_BACKUP_MAX_ROWS,
  DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS,
  DEAD_LETTER_BACKUP_RUNBOOK,
  DEAD_LETTER_BACKUP_STUCK_AFTER_MS,
  UNKNOWN_STREAM_OBJECT,
} from '../src/dos/stream/dead-letter-backup';
import type { DeadLetterBackupInput } from '../src/dos/stream/dead-letter-backup';
import * as archive from '../src/relay/archive';
import { deadLetterKey, putImmutableExact } from '../src/relay/archive';
import type { ArchiveBucket } from '../src/relay/archive';
import {
  auditBatch,
  axiomOk,
  backupRows,
  captureLogs,
  env,
  freezeClock,
  pageTexts,
  pendingRows,
  recordingFetch,
  seedPendingRows,
  uniqueStream,
} from './helpers';
import type { BackupRowView } from './helpers';

type BackupView = {
  active: BackupRowView[];
  conflicts: (BackupRowView & { conflict: { detail: string } })[];
  counters: { rows: number; bytes: number; conflicts: number } | undefined;
  alarm: number | null;
};

function backupState(stub: DurableObjectStub<StreamDO>): Promise<BackupView> {
  return runInDurableObject(stub, async (_instance, state) => ({
    active: [
      ...(await state.storage.list<BackupRowView>({ prefix: 'dead_letter_backup:' })).values(),
    ],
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

function handoff(owner: string | null, bytes: Uint8Array): DeadLetterBackupInput {
  const enqueuedAt = Date.now();
  const messageId = crypto.randomUUID();
  return {
    key: deadLetterKey(owner, new Date(enqueuedAt), messageId),
    owner,
    enqueuedAt,
    messageId,
    queue: 'kilo-audit-dlq',
    bytes,
    disposition: {
      fate: 'waiting',
      reason: 'gap',
      attempts: 1,
      final: false,
      stream: owner,
      fromSeq: 3,
      toSeq: 4,
    },
  };
}

function bodyOf(text: string): Uint8Array<ArrayBuffer> {
  // `TextEncoder#encode` is typed `ArrayBufferLike`; a copy gives the fresh `ArrayBuffer` that
  // the exact write helpers take.
  return new Uint8Array(new TextEncoder().encode(text));
}

async function storedText(key: string): Promise<string | null> {
  const object = await env.AUDIT_ARCHIVE.get(key);
  return object ? object.text() : null;
}

/** Runs the object's alarm at its first backup row's retry deadline. */
async function runAtBackupDeadline(stub: DurableObjectStub<StreamDO>): Promise<boolean> {
  const [first] = await backupRows(stub);
  if (first) vi.setSystemTime(first.retry.notBefore + 1);
  return runDurableObjectAlarm(stub);
}

function realBucket(overrides: Partial<ArchiveBucket>): ArchiveBucket {
  const real = env.AUDIT_ARCHIVE;
  return {
    put: real.put.bind(real),
    get: real.get.bind(real),
    head: real.head.bind(real),
    list: real.list.bind(real),
    ...overrides,
  };
}

async function digestOf(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

describe('putImmutableExact', () => {
  it('writes a free key, then proves the same bytes already there', async () => {
    const key = `dead-letter/exact-${crypto.randomUUID()}.gz`;
    const bytes = bodyOf('exact');
    const sha = await digestOf(bytes);
    expect(await putImmutableExact(env.AUDIT_ARCHIVE, key, bytes, sha, 'x')).toEqual({
      kind: 'written',
    });
    expect(await putImmutableExact(env.AUDIT_ARCHIVE, key, bytes, sha, 'x')).toEqual({
      kind: 'existing',
    });
  });

  it('reports other bytes under the key as a conflict, by size or by content', async () => {
    const key = `dead-letter/exact-${crypto.randomUUID()}.gz`;
    await env.AUDIT_ARCHIVE.put(key, bodyOf('first'));
    const sameSize = bodyOf('other');
    const longer = bodyOf('longer body');
    expect(
      await putImmutableExact(env.AUDIT_ARCHIVE, key, sameSize, await digestOf(sameSize), 'x')
    ).toEqual({ kind: 'conflict', detail: 'content' });
    expect(
      await putImmutableExact(env.AUDIT_ARCHIVE, key, longer, await digestOf(longer), 'x')
    ).toEqual({ kind: 'conflict', detail: 'size' });
    expect(await storedText(key)).toBe('first');
  });

  it('stages a failed put, a failed read-back, and a put that threw after storing', async () => {
    const bytes = bodyOf('staged');
    const sha = await digestOf(bytes);
    const failingPut = realBucket({
      put: async () => {
        throw new TypeError('network lost');
      },
    });
    const free = `dead-letter/exact-${crypto.randomUUID()}.gz`;
    expect(await putImmutableExact(failingPut, free, bytes, sha, 'x')).toEqual({
      kind: 'failed',
      stage: 'put',
      error: 'TypeError',
    });

    const stored = `dead-letter/exact-${crypto.randomUUID()}.gz`;
    await env.AUDIT_ARCHIVE.put(stored, bytes);
    expect(await putImmutableExact(failingPut, stored, bytes, sha, 'x')).toEqual({
      kind: 'existing',
    });

    const failingRead = realBucket({
      get: async () => {
        throw new RangeError('read failed');
      },
    });
    expect(await putImmutableExact(failingRead, stored, bytes, sha, 'x')).toEqual({
      kind: 'failed',
      stage: 'readback',
      error: 'RangeError',
    });
  });
});

describe('dead-letter backup custody', () => {
  beforeEach(() => {
    freezeClock();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('holds the exact bytes with a wake, then writes them once R2 recovers', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-recover');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('exact body'));

    expect(await stub.retainDeadLetter(input)).toMatchObject({
      kind: 'held',
      held: 'new',
      rows: 1,
    });
    const held = await backupState(stub);
    expect(held.active).toHaveLength(1);
    expect(held.active[0].key).toBe(input.key);
    expect(new TextDecoder().decode(held.active[0].bytes)).toBe('exact body');
    expect(held.alarm).toBe(held.active[0].retry.notBefore);
    expect(await storedText(input.key)).toBeNull();

    // The first R2 attempt fails: the row and its bytes stay, with their own backoff.
    vi.spyOn(archive, 'putImmutableExact').mockResolvedValueOnce({
      kind: 'failed',
      stage: 'put',
      error: 'Error',
    });
    expect(await runAtBackupDeadline(stub)).toBe(true);
    const retried = await backupState(stub);
    expect(retried.active).toHaveLength(1);
    expect(retried.active[0].retry).toMatchObject({ attempts: 1, stage: 'put', stuck: false });
    expect(retried.active[0].retry.notBefore).toBeGreaterThan(Date.now());
    expect(retried.alarm).not.toBeNull();
    expect(retried.alarm).toBeLessThanOrEqual(retried.active[0].retry.notBefore);

    // A wake before the row's deadline (another lane's) writes nothing.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(archive.putImmutableExact).toHaveBeenCalledTimes(1);

    expect(await runAtBackupDeadline(stub)).toBe(true);
    expect(await storedText(input.key)).toBe('exact body');
    const released = await backupState(stub);
    expect(released.active).toEqual([]);
    expect(released.counters).toEqual({ rows: 0, bytes: 0, conflicts: 0, unpaged: 0 });
    expect(logs.events()).toEqual(
      expect.arrayContaining([
        'audit_relay.dead_letter_backup_retry',
        'audit_relay.dead_letter_backup_written',
      ])
    );
    // New lines carry an error class and stage, never the key or the body.
    expect(logs.lines.some(line => line.includes(input.key) || line.includes('exact body'))).toBe(
      false
    );
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('never touches the head or pending custody of its stream', async () => {
    const stream = uniqueStream('backup-isolated');
    const stub = getStreamDOStub(env, stream);
    await seedPendingRows(stub, stream, 3);
    await stub.retainDeadLetter(handoff(stream, bodyOf('isolated')));
    expect(await pendingRows(stub)).toHaveLength(3);
    const head = await runInDurableObject(stub, (_instance, state) => state.storage.get('head'));
    expect(head).toBeUndefined();
  });

  it('keeps the first bytes for a key: same bytes are a no-op, other bytes are refused', async () => {
    const stream = uniqueStream('backup-dedup');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('first'));

    expect(await stub.retainDeadLetter(input)).toMatchObject({ kind: 'held', held: 'new' });
    expect(await stub.retainDeadLetter(input)).toMatchObject({ kind: 'held', held: 'existing' });
    expect(await stub.retainDeadLetter({ ...input, bytes: bodyOf('other') })).toEqual({
      kind: 'refused',
      reason: 'conflict',
    });
    const state = await backupState(stub);
    expect(state.active).toHaveLength(1);
    expect(new TextDecoder().decode(state.active[0].bytes)).toBe('first');
    expect(state.counters).toMatchObject({ rows: 1, conflicts: 0 });
  });

  it('refuses a key or object that does not belong together', async () => {
    const stream = uniqueStream('backup-misrouted');
    const other = getStreamDOStub(env, uniqueStream('backup-other'));
    expect(await other.retainDeadLetter(handoff(stream, bodyOf('x')))).toEqual({
      kind: 'refused',
      reason: 'misrouted',
    });
    const own = getStreamDOStub(env, stream);
    const forged = handoff(stream, bodyOf('x'));
    expect(
      await own.retainDeadLetter({ ...forged, key: `dead-letter/${stream}/forged.gz` })
    ).toEqual({ kind: 'refused', reason: 'misrouted' });
    // An unknown-prefix body belongs only to the `~unknown` object, never to a stream's.
    expect(await own.retainDeadLetter(handoff(null, bodyOf('x')))).toEqual({
      kind: 'refused',
      reason: 'misrouted',
    });
    const unknown = getStreamDOStub(env, UNKNOWN_STREAM_OBJECT);
    expect(await unknown.retainDeadLetter(handoff(null, bodyOf('x')))).toMatchObject({
      kind: 'held',
    });
  });

  it('refuses a handoff once its store is full', async () => {
    const stream = uniqueStream('backup-full');
    const stub = getStreamDOStub(env, stream);
    await runInDurableObject(stub, (_instance, state) =>
      state.storage.put('dead_letter_backup_counters', {
        rows: DEAD_LETTER_BACKUP_MAX_ROWS,
        bytes: 0,
        conflicts: DEAD_LETTER_BACKUP_MAX_ROWS,
        unpaged: 0,
      })
    );
    expect(await stub.retainDeadLetter(handoff(stream, bodyOf('x')))).toEqual({
      kind: 'refused',
      reason: 'full',
    });
    expect((await backupState(stub)).active).toEqual([]);
  });

  it('never moves an earlier alarm later', async () => {
    const stream = uniqueStream('backup-alarm');
    const stub = getStreamDOStub(env, stream);
    const early = Date.now() + 1_000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(early));
    await stub.retainDeadLetter(handoff(stream, bodyOf('x')));
    expect((await backupState(stub)).alarm).toBe(early);
  });

  it('re-arms a held row after a restart whose alarm was lost', async () => {
    const stream = uniqueStream('backup-restart');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('survives'));
    await stub.retainDeadLetter(input);
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    await abortAllDurableObjects();

    const restarted = getStreamDOStub(env, stream);
    const state = await backupState(restarted);
    expect(state.active.map(row => row.key)).toEqual([input.key]);
    expect(state.alarm).not.toBeNull();
    expect(await runAtBackupDeadline(restarted)).toBe(true);
    expect(await storedText(input.key)).toBe('survives');
  });

  it('parks a row whose key holds other bytes, pages once, and never retries it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('backup-conflict');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('ours'));
    // Same length, other content: only the byte-for-byte compare can tell them apart.
    await env.AUDIT_ARCHIVE.put(input.key, bodyOf('mine'));
    await stub.retainDeadLetter(input);
    const write = vi.spyOn(archive, 'putImmutableExact');

    expect(await runAtBackupDeadline(stub)).toBe(true);
    const parked = await backupState(stub);
    expect(parked.active).toEqual([]);
    expect(parked.conflicts).toHaveLength(1);
    expect(parked.conflicts[0].conflict.detail).toBe('content');
    expect(new TextDecoder().decode(parked.conflicts[0].bytes)).toBe('ours');
    expect(parked.counters).toEqual({ rows: 1, bytes: 4, conflicts: 1, unpaged: 0 });
    expect(await storedText(input.key)).toBe('mine');
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit-relay dead-letter backup custody parked dead letter(s): 1 whose R2 key already holds different bytes (R2 conflict). First: ${stream} seq 3..4 (R2 conflict, content). Parked rows are kept unchanged and never retried. Next step: open an audit-relay incident for the audit-relay owners with the stream, range and page time; do not delete, overwrite or export the R2 object or the custody row. Runbook: ${DEAD_LETTER_BACKUP_RUNBOOK}`,
    ]);
    expect(pageTexts(http.requests)[0]).not.toContain(input.messageId);

    // A later wake and a repeated handoff of the same bytes neither retry nor page it again.
    expect(await stub.retainDeadLetter(input)).toMatchObject({ kind: 'held', held: 'existing' });
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(Date.now()));
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect((await backupState(stub)).alarm).toBeNull();
  });

  it('keeps a held-back parked-row page owed across a restart that lost its alarm', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('backup-page-restart');
    const stub = getStreamDOStub(env, stream);
    const first = handoff(stream, bodyOf('ours'));
    await env.AUDIT_ARCHIVE.put(first.key, bodyOf('mine'));
    await stub.retainDeadLetter(first);
    expect(await runAtBackupDeadline(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    const pagedAt = Date.now();

    // A second conflict inside the hour is parked, and its page is held back by the window.
    const second = handoff(stream, bodyOf('ours'));
    await env.AUDIT_ARCHIVE.put(second.key, bodyOf('mine'));
    await stub.retainDeadLetter(second);
    expect(await runAtBackupDeadline(stub)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(1);
    expect((await backupState(stub)).counters).toMatchObject({ conflicts: 2, unpaged: 1 });

    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    await abortAllDurableObjects();
    const restarted = getStreamDOStub(env, stream);
    expect((await backupState(restarted)).alarm).not.toBeNull();
    vi.setSystemTime(pagedAt + DEAD_LETTER_BACKUP_PAGE_INTERVAL_MS + 1);
    expect(await runDurableObjectAlarm(restarted)).toBe(true);
    expect(pageTexts(http.requests)).toHaveLength(2);
    expect((await backupState(restarted)).counters).toMatchObject({ unpaged: 0 });
  });

  it('parks a retained row whose own bytes changed, and never writes or acknowledges it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const stream = uniqueStream('backup-invalid');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('kept'));
    await stub.retainDeadLetter(input);
    // The stored body changes under its unchanged digest and size.
    await runInDurableObject(stub, async (_instance, state) => {
      const key = `dead_letter_backup:${input.key}`;
      const row = await state.storage.get<BackupRowView & { digest: string }>(key);
      if (!row) throw new Error('row missing');
      await state.storage.put(key, { ...row, bytes: bodyOf('KEPT') });
    });

    // A redelivery of the original bytes is not acknowledged against the changed row.
    expect(await stub.retainDeadLetter(input)).toEqual({ kind: 'refused', reason: 'conflict' });
    const write = vi.spyOn(archive, 'putImmutableExact');
    expect(await runAtBackupDeadline(stub)).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(await storedText(input.key)).toBeNull();
    const parked = await backupState(stub);
    expect(parked.active).toEqual([]);
    expect(parked.conflicts.map(row => row.conflict.detail)).toEqual(['row_integrity']);
    expect(await stub.retainDeadLetter(input)).toEqual({ kind: 'refused', reason: 'conflict' });
    expect(pageTexts(http.requests)).toEqual([
      `bot: audit-relay dead-letter backup custody parked dead letter(s): 1 whose retained row no longer matches its own digest or key (invalid custody row). First: ${stream} seq 3..4 (invalid custody row). Parked rows are kept unchanged and never retried. Next step: open an audit-relay incident for the audit-relay owners with the stream, range and page time; do not delete, overwrite or export the R2 object or the custody row. Runbook: ${DEAD_LETTER_BACKUP_RUNBOOK}`,
    ]);
  });

  it('writes due rows behind more than a wake of earlier keys still backing off', async () => {
    const stream = uniqueStream('backup-fair');
    const stub = getStreamDOStub(env, stream);
    const inputs: DeadLetterBackupInput[] = [];
    for (let index = 0; index < 40; index += 1) {
      const input = handoff(stream, bodyOf(`row ${index}`));
      inputs.push(input);
      await stub.retainDeadLetter(input);
    }
    const sorted = inputs.map(input => input.key).sort();
    const early = new Set(sorted.slice(0, 32));
    const late = sorted.slice(32);
    const real = archive.putImmutableExact;
    vi.spyOn(archive, 'putImmutableExact').mockImplementation(async (bucket, key, ...rest) =>
      early.has(key) ? { kind: 'failed', stage: 'put', error: 'Error' } : real(bucket, key, ...rest)
    );

    // Every row is due once; the 32 lexicographically first keys fail and back off.
    vi.setSystemTime(Math.max(...(await backupRows(stub)).map(row => row.retry.notBefore)) + 1);
    for (let wake = 0; wake < 6; wake += 1) await runDurableObjectAlarm(stub);

    for (const key of late) expect(await storedText(key)).not.toBeNull();
    const state = await backupState(stub);
    expect(state.active.map(row => row.key).sort()).toEqual([...early].sort());
    expect(state.active.every(row => row.retry.attempts === 1)).toBe(true);
  });

  it('releases a row whose key already holds exactly its bytes', async () => {
    const stream = uniqueStream('backup-existing');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('same'));
    await env.AUDIT_ARCHIVE.put(input.key, bodyOf('same'));
    await stub.retainDeadLetter(input);
    expect(await runAtBackupDeadline(stub)).toBe(true);
    expect((await backupState(stub)).active).toEqual([]);
  });

  it('logs a row still failing after an hour once, without paging, and keeps retrying it', async () => {
    const http = recordingFetch(axiomOk);
    vi.stubGlobal('fetch', http.impl);
    const logs = captureLogs();
    const stream = uniqueStream('backup-stuck');
    const stub = getStreamDOStub(env, stream);
    const input = handoff(stream, bodyOf('stuck'));
    await stub.retainDeadLetter(input);
    vi.spyOn(archive, 'putImmutableExact').mockResolvedValue({
      kind: 'failed',
      stage: 'readback',
      error: 'Error',
    });

    vi.setSystemTime(Date.now() + DEAD_LETTER_BACKUP_STUCK_AFTER_MS);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runAtBackupDeadline(stub)).toBe(true);
    const state = await backupState(stub);
    expect(state.active).toHaveLength(1);
    expect(state.active[0].retry).toMatchObject({ attempts: 2, stage: 'readback', stuck: true });
    expect(logs.events().filter(event => event === 'audit_relay.dead_letter_backup_stuck')).toEqual(
      ['audit_relay.dead_letter_backup_stuck']
    );
    // Still retrying on its own: visible in the logs, not an on-call action.
    expect(pageTexts(http.requests)).toEqual([]);
  });

  it('does not change an ordinary batch', async () => {
    const stream = uniqueStream('backup-ordinary');
    const stub = getStreamDOStub(env, stream);
    vi.stubGlobal('fetch', recordingFetch(axiomOk).impl);
    expect(await stub.acceptBatch(auditBatch(1, 2, stream))).toMatchObject({ kind: 'accepted' });
    expect((await backupState(stub)).counters).toBeUndefined();
  });
});
