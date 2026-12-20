import { afterEach, describe, expect, it } from '@jest/globals';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  keyUtsImportSubjects,
  keyUtsImportSubjectsWithKey,
  readUtsImportKey,
  type UtsImportSubject,
} from './account-import-key';
import {
  attachPreparedUtsImportKey,
  markUtsAccountCopy,
  prepareUtsImportKey,
} from './account-import-marker';

const SECRET_NAME = 'USER_DELETION_AUDIT_HMAC_KEY';
const SECRET_VALUE = Buffer.alloc(32, 7).toString('base64');

function markerTx() {
  const values: Array<Record<string, unknown>> = [];
  const tx = {
    insert: () => ({
      values: (rows: Array<Record<string, unknown>>) => {
        values.push(...rows);
        return { onConflictDoUpdate: async () => undefined };
      },
    }),
  };
  return { tx: tx as unknown as DrizzleTransaction, values };
}

let restoreSecretRead: (() => void) | undefined;

function installSecretRead(read: (name: string) => Promise<string>) {
  const prior = globalThis.__kilocodeServerSecretRead;
  const calls: string[] = [];
  installServerSecretRead(
    Object.assign(
      async (name: string) => {
        calls.push(name);
        return read(name);
      },
      { fromSts: () => true }
    )
  );
  restoreSecretRead = () => {
    globalThis.__kilocodeServerSecretRead = prior;
  };
  return calls;
}

afterEach(() => {
  restoreSecretRead?.();
  restoreSecretRead = undefined;
});

describe('account import subject keys', () => {
  it('keys subjects identically with a pre-read key and through the async helper', async () => {
    const calls = installSecretRead(async () => SECRET_VALUE);
    const subjects = ['user-1', 'user-2'];

    const [key, asyncKeys] = await Promise.all([
      readUtsImportKey(),
      keyUtsImportSubjects(subjects),
    ]);

    expect(calls).toEqual([SECRET_NAME, SECRET_NAME]);
    expect(keyUtsImportSubjectsWithKey(key, subjects)).toEqual(asyncKeys);
  });

  it('uses the transaction-attached key without reading the secret inside the marker', async () => {
    const calls = installSecretRead(async () => SECRET_VALUE);
    const prepared = await prepareUtsImportKey();
    expect(calls).toEqual([SECRET_NAME]);

    const { tx, values } = markerTx();
    attachPreparedUtsImportKey(tx, prepared);
    await markUtsAccountCopy(tx, [{ subject: 'user-1', source_version: 1, deleted: false }]);

    expect(calls).toEqual([SECRET_NAME]);
    expect(values).toEqual([
      {
        user_id: 'user-1',
        subject_key: keyUtsImportSubjectsWithKey(Buffer.from(SECRET_VALUE, 'base64'), ['user-1'])[0]
          .subject_key,
        status: 'pending',
        source_version: 1,
        last_outcome: null,
      },
    ]);
  });

  it('defers a prepared secret-read failure until an unkeyed subject must be keyed', async () => {
    const failure = new Error('secret unavailable');
    const calls = installSecretRead(async () => {
      throw failure;
    });
    const prepared = await prepareUtsImportKey();
    expect(calls).toEqual([SECRET_NAME]);

    const precomputed: UtsImportSubject = { user_id: 'user-precomputed', subject_key: 'pre-key' };

    const unused = markerTx();
    attachPreparedUtsImportKey(unused.tx, prepared);
    await expect(
      markUtsAccountCopy(
        unused.tx,
        [{ subject: 'user-precomputed', source_version: 1, deleted: false }],
        [precomputed]
      )
    ).resolves.toBeUndefined();
    expect(unused.values[0].subject_key).toBe('pre-key');

    const needsKey = markerTx();
    attachPreparedUtsImportKey(needsKey.tx, prepared);
    await expect(
      markUtsAccountCopy(needsKey.tx, [
        { subject: 'user-unkeyed', source_version: 1, deleted: false },
      ])
    ).rejects.toBe(failure);
    expect(calls).toEqual([SECRET_NAME]);
  });

  it('honors explicit precomputed keys and keys only missing subjects directly', async () => {
    const calls = installSecretRead(async () => SECRET_VALUE);
    const [precomputed] = await keyUtsImportSubjects(['user-precomputed']);
    calls.length = 0;

    const { tx, values } = markerTx();
    await markUtsAccountCopy(
      tx,
      [
        { subject: 'user-precomputed', source_version: 1, deleted: false },
        { subject: 'user-missing', source_version: 1, deleted: false },
      ],
      [precomputed]
    );

    expect(calls).toEqual([SECRET_NAME]);
    expect(values[0].subject_key).toBe(precomputed.subject_key);
    expect(values[1].subject_key).toBe(
      keyUtsImportSubjectsWithKey(Buffer.from(SECRET_VALUE, 'base64'), ['user-missing'])[0]
        .subject_key
    );
  });
});
