import { describe, expect, it } from 'vitest';
import { reservePlayDecode } from '../../src/attest/statements';
import { identityStoreAttestations } from '../../src/attest/store';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';

const KEY_ID = new Uint8Array([0x01, 0x02, 0x03]);
const PUBLIC_KEY = new Uint8Array([0x04, 0x05, 0x06]);

type StoreOptions = {
  rowCount?: number | null;
  advancedRows?: { keyId: Uint8Array }[];
  reservedRows?: Record<string, unknown>[];
  error?: Error;
};

function fakeStore(options: StoreOptions = {}) {
  const calls: string[] = [];
  const db = {
    execute: async () => {
      calls.push('statement');
      if (options.error) throw options.error;
      return { rowCount: options.rowCount ?? 0, rows: options.reservedRows ?? [] };
    },
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => {
            calls.push('statement');
            if (options.error) throw options.error;
            return options.advancedRows ?? [];
          },
        }),
      }),
    }),
  } as unknown as UtsDb;
  const store = {
    drizzle: async <Result>(work: (db: UtsDb) => Promise<Result>): Promise<Result> => {
      calls.push('drizzle');
      return work(db);
    },
    transaction: async (): Promise<never> => {
      calls.push('transaction');
      throw new Error('unexpected transaction');
    },
  } as unknown as IdentityStore;
  return { calls, store };
}

describe('identityStoreAttestations', () => {
  it.each([
    [1, 'registered'],
    [0, 'key_known'],
  ] as const)(
    'registers an App Attest key in one autocommit statement (rowCount %i)',
    async (rowCount, expected) => {
      const { calls, store } = fakeStore({ rowCount });
      const result = await identityStoreAttestations(store).registerAppAttestKey({
        keyId: KEY_ID,
        publicKey: PUBLIC_KEY,
      });
      expect(result).toBe(expected);
      expect(calls).toEqual(['drizzle', 'statement']);
    }
  );

  it.each([
    [[{ keyId: KEY_ID }], true],
    [[], false],
  ] as const)(
    'advances an App Attest key in one autocommit statement (rows %j)',
    async (rows, expected) => {
      const { calls, store } = fakeStore({ advancedRows: [...rows] });
      const result = await identityStoreAttestations(store).advanceAppAttestKey({
        keyId: KEY_ID,
        signCount: 2,
      });
      expect(result).toBe(expected);
      expect(calls).toEqual(['drizzle', 'statement']);
    }
  );

  it('propagates IdentityStoreError from both single-statement App Attest writes', async () => {
    const error = new IdentityStoreError('permanent', {
      sqlState: '23505',
      constraint: 'app_attest_keys_pkey',
      table: 'app_attest_keys',
      systemCode: undefined,
    });
    const register = fakeStore({ error });
    await expect(
      identityStoreAttestations(register.store).registerAppAttestKey({
        keyId: KEY_ID,
        publicKey: PUBLIC_KEY,
      })
    ).rejects.toBe(error);

    const advance = fakeStore({ error });
    await expect(
      identityStoreAttestations(advance.store).advanceAppAttestKey({
        keyId: KEY_ID,
        signCount: 2,
      })
    ).rejects.toBe(error);
  });

  it.each([
    [[{ reserved: 3 }], true],
    [[{ reserved: 0 }], false],
  ] as const)(
    'reserves a Play decode in one autocommit statement (rows %j)',
    async (rows, expected) => {
      const { calls, store } = fakeStore({ reservedRows: [...rows] });
      const result = await identityStoreAttestations(store).reservePlayDecode('account');
      expect(result).toBe(expected);
      expect(calls).toEqual(['drizzle', 'statement']);
    }
  );

  it('treats a partial Play decode reservation as refused', async () => {
    const error = new IdentityStoreError('permanent', {
      sqlState: '22012',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, store } = fakeStore({ error });
    await expect(identityStoreAttestations(store).reservePlayDecode('account')).resolves.toBe(
      false
    );
    expect(calls).toEqual(['drizzle', 'statement']);
  });

  it('propagates a partial Play decode reservation to an enclosing transaction', async () => {
    const error = new IdentityStoreError('permanent', {
      sqlState: '22012',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const tx = {
      execute: async () => {
        throw error;
      },
    } as unknown as UtsDb;
    await expect(reservePlayDecode(tx, 'account')).rejects.toBe(error);
  });

  it('propagates other Play decode reservation errors and rejects a missing account', async () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const failed = fakeStore({ error });
    await expect(identityStoreAttestations(failed.store).reservePlayDecode('account')).rejects.toBe(
      error
    );

    const missing = fakeStore();
    await expect(
      identityStoreAttestations(missing.store).reservePlayDecode(undefined as unknown as string)
    ).rejects.toMatchObject({ sqlState: '22004' });
    expect(missing.calls).toEqual(['drizzle']);
  });

  it.each(['claim', 'settle'] as const)(
    'keeps multi-statement operation %s inside a transaction',
    async operation => {
      const { calls, store } = fakeStore();
      const records = identityStoreAttestations(store);
      const work =
        operation === 'claim'
          ? records.claim({
              codeHash: new Uint8Array([1]),
              clientId: 'client',
              redirectUri: 'https://example.test/callback',
              codeChallenge: 'challenge',
              dpopJkt: new Uint8Array([2]),
              claimId: 'claim',
              proof: null,
            })
          : records.settle({
              environment: 'production',
              codeHash: new Uint8Array([1]),
              claimId: 'claim',
              result: { kind: 'released' },
            });
      await expect(work).rejects.toThrow('unexpected transaction');
      expect(calls).toEqual(['transaction']);
    }
  );
});
