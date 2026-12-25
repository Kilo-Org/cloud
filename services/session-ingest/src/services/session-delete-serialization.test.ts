import type { WorkerDb } from '@kilocode/db/client';
import { describe, expect, it } from 'vitest';
import {
  isRetryableDeleteConflict,
  isSerializationFailure,
  runSessionDeleteTransaction,
  SessionDeleteRaceError,
  type SessionDeleteRetryOptions,
} from './session-delete-serialization';

const serializationFailure = () =>
  Object.assign(new Error('could not serialize access'), { code: '40001' });

function fakeDb(
  failures: number,
  events: string[],
  error: () => unknown = serializationFailure
) {
  let attempts = 0;
  const db = {
    transaction: async <T>(run: () => Promise<T>) => {
      attempts += 1;
      events.push(`attempt:${attempts}`);
      if (attempts <= failures) throw error();
      return run();
    },
  } as unknown as Pick<WorkerDb, 'transaction'>;
  return { db, attempts: () => attempts };
}

function recordingOptions(
  events: string[],
  rolls: number[] = [0, 0.5, 1]
): SessionDeleteRetryOptions {
  const options: SessionDeleteRetryOptions = {
    random: () => rolls.shift() ?? 0,
    sleep: async ms => {
      events.push(`sleep:${ms}`);
    },
  };
  return options;
}

describe('session delete race classification', () => {
  it('retries a serialization failure, also when it is wrapped', () => {
    expect(isSerializationFailure({ code: '40001' })).toBe(true);
    expect(isRetryableDeleteConflict({ code: '40001' })).toBe(true);
    expect(isRetryableDeleteConflict(new Error('wrapped', { cause: { code: '40001' } }))).toBe(
      true
    );
  });

  it('retries a PostgreSQL deadlock reported by the driver', () => {
    expect(isRetryableDeleteConflict(new Error('wrapped', { cause: { code: '40P01' } }))).toBe(
      true
    );
  });

  it('retries only the session tree parent constraint, not another foreign key', () => {
    expect(
      isRetryableDeleteConflict({
        code: '23503',
        constraint: 'cli_sessions_v2_parent_session_id_kilo_user_id_fk',
      })
    ).toBe(true);
    expect(isRetryableDeleteConflict({ code: '23503', constraint: 'another_table_fk' })).toBe(
      false
    );
    expect(isRetryableDeleteConflict({ code: '23505' })).toBe(false);
  });
});

describe('session delete transaction retries', () => {
  it('succeeds after two consecutive serialization failures on the third attempt', async () => {
    const events: string[] = [];
    const { db, attempts } = fakeDb(2, events);
    const result = await runSessionDeleteTransaction(
      db,
      async () => 'ok',
      recordingOptions(events)
    );

    expect(result).toBe('ok');
    expect(attempts()).toBe(3);
    expect(events.filter(event => event.startsWith('sleep:'))).toHaveLength(2);
  });

  it('succeeds after three consecutive serialization failures on the fourth attempt', async () => {
    const events: string[] = [];
    const { db, attempts } = fakeDb(3, events);
    const result = await runSessionDeleteTransaction(
      db,
      async () => 'ok',
      recordingOptions(events)
    );

    expect(result).toBe('ok');
    expect(attempts()).toBe(4);
    expect(events.filter(event => event.startsWith('sleep:'))).toHaveLength(3);
  });

  it('waits a bounded jittered delay only between retryable attempts', async () => {
    const events: string[] = [];
    const { db } = fakeDb(3, events);
    await runSessionDeleteTransaction(db, async () => 'ok', recordingOptions(events, [0, 0.5, 1]));

    expect(events).toEqual([
      'attempt:1',
      'sleep:10',
      'attempt:2',
      'sleep:30',
      'attempt:3',
      'sleep:50',
      'attempt:4',
    ]);
  });

  it('throws SessionDeleteRaceError after four consecutive serialization failures with no trailing sleep', async () => {
    const events: string[] = [];
    const { db, attempts } = fakeDb(4, events);

    await expect(
      runSessionDeleteTransaction(db, async () => 'ok', recordingOptions(events, [0, 0.5, 1]))
    ).rejects.toMatchObject({
      name: SessionDeleteRaceError.name,
      message: 'Session delete lost four consecutive tree races',
    });

    expect(attempts()).toBe(4);
    expect(events).toEqual([
      'attempt:1',
      'sleep:10',
      'attempt:2',
      'sleep:30',
      'attempt:3',
      'sleep:50',
      'attempt:4',
    ]);
  });

  it('rethrows a non-retryable error immediately without retrying or sleeping', async () => {
    const events: string[] = [];
    const duplicateKey = Object.assign(new Error('duplicate key'), { code: '23505' });
    const { db, attempts } = fakeDb(1, events, () => duplicateKey);

    await expect(
      runSessionDeleteTransaction(db, async () => 'ok', recordingOptions(events))
    ).rejects.toBe(duplicateKey);

    expect(attempts()).toBe(1);
    expect(events).toEqual(['attempt:1']);
  });
});
