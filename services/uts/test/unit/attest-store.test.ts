import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { reservePlayDecode } from '../../src/attest/statements';
import { identityStoreAttestations, type ClaimInput } from '../../src/attest/store';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';

const dialect = new PgDialect();
const KEY_ID = new Uint8Array([0x01, 0x02, 0x03]);
const PUBLIC_KEY = new Uint8Array([0x04, 0x05, 0x06]);
const ACCOUNT = '11111111-2222-4333-8444-555555555555';

type StoreOptions = {
  rowCount?: number | null;
  advancedRows?: { keyId: Uint8Array }[];
  reservedRows?: Record<string, unknown>[];
  claimRows?: Record<string, unknown>[];
  claimSequence?: Record<string, unknown>[][];
  statementErrors?: (Error | undefined)[];
  error?: Error;
};

function claimInput(overrides: Partial<ClaimInput> = {}): ClaimInput {
  return {
    codeHash: new Uint8Array([1]),
    clientId: 'client',
    redirectUri: 'https://example.test/callback',
    codeChallenge: 'challenge',
    dpopJkt: new Uint8Array([2]),
    claimId: 'claim',
    proof: { type: 'play_integrity', keyId: null },
    ...overrides,
  };
}

function fakeStore(options: StoreOptions = {}) {
  const calls: string[] = [];
  const statements: string[] = [];
  const outcomes = { commits: 0, rollbacks: 0 };
  const claimSequence = options.claimSequence?.map(rows => [...rows]);
  let statementIndex = 0;
  const db = {
    execute: async (query: SQL) => {
      calls.push('statement');
      statements.push(dialect.sqlToQuery(query).sql);
      const statementError = options.statementErrors?.[statementIndex++];
      if (statementError) throw statementError;
      if (options.error) throw options.error;
      return {
        rowCount: options.rowCount ?? 0,
        rows: claimSequence
          ? (claimSequence.shift() ?? [])
          : (options.claimRows ?? options.reservedRows ?? []),
      };
    },
    select: () => {
      throw new Error('unexpected multi-statement operation');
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
    transaction: async <Result>(work: (db: UtsDb) => Promise<Result>): Promise<Result> => {
      calls.push('transaction');
      try {
        const result = await work(db);
        outcomes.commits += 1;
        return result;
      } catch (error) {
        outcomes.rollbacks += 1;
        throw error;
      }
    },
  } as unknown as IdentityStore;
  return { calls, statements, outcomes, store };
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

  it('keeps multi-statement operation settle inside a transaction', async () => {
    const { calls, store } = fakeStore();
    const work = identityStoreAttestations(store).settle({
      environment: 'production',
      codeHash: new Uint8Array([1]),
      claimId: 'claim',
      result: { kind: 'released' },
    });
    await expect(work).rejects.toThrow('unexpected multi-statement operation');
    expect(calls).toEqual(['transaction']);
  });

  it('claims a code in one statement inside a bounded transaction', async () => {
    const { calls, statements, store } = fakeStore({
      claimRows: [{ outcome: 'claimed', accountId: ACCOUNT, publicKey: null, signCount: null }],
    });
    const result = await identityStoreAttestations(store).claim(claimInput());
    expect(result).toEqual({ outcome: 'claimed', accountId: ACCOUNT, storedKey: null });
    expect(calls).toEqual(['transaction', 'statement']);
    expect(statements).toHaveLength(1);
  });

  it('rechecks a conflicting claim in a fresh statement and returns its terminal state', async () => {
    const { calls, statements, store } = fakeStore({
      claimSequence: [
        [{ outcome: 'busy', recheck: true, accountId: null, publicKey: null, signCount: null }],
        [{ outcome: 'attested' }],
      ],
    });
    await expect(identityStoreAttestations(store).claim(claimInput())).resolves.toEqual({
      outcome: 'attested',
    });
    expect(calls).toEqual(['transaction', 'statement', 'statement']);
    expect(statements).toHaveLength(2);
    expect(statements[1]).toMatch(/left join "uts"\."code_attestations"/i);
  });

  it('rechecks a matched consumed code before returning invalid_grant', async () => {
    const { calls, statements, store } = fakeStore({
      claimSequence: [
        [
          {
            outcome: 'invalid_grant',
            recheck: true,
            accountId: null,
            publicKey: null,
            signCount: null,
          },
        ],
        [{ outcome: 'attested' }],
      ],
    });
    await expect(identityStoreAttestations(store).claim(claimInput())).resolves.toEqual({
      outcome: 'attested',
    });
    expect(calls).toEqual(['transaction', 'statement', 'statement']);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/\(d\.outcome = 'invalid_grant' and d\.consumed_recheck\)/);
    expect(statements[1]).toMatch(/left join "uts"\."code_attestations"/i);
  });

  it('returns busy when a fresh decision still sees the claimable code after a retry', async () => {
    const { calls, store } = fakeStore({
      claimSequence: [
        [
          {
            outcome: 'unknown_key',
            recheck: true,
            accountId: null,
            publicKey: null,
            signCount: null,
          },
        ],
        [{ outcome: 'claimable' }],
        [
          {
            outcome: 'unknown_key',
            recheck: true,
            accountId: null,
            publicKey: null,
            signCount: null,
          },
        ],
        [{ outcome: 'claimable' }],
      ],
    });
    await expect(
      identityStoreAttestations(store).claim(
        claimInput({ proof: { type: 'app_attest_assertion', keyId: KEY_ID } })
      )
    ).resolves.toEqual({ outcome: 'busy' });
    expect(calls).toEqual(['transaction', 'statement', 'statement', 'statement', 'statement']);
  });

  it('locks the code before its claim and guards the conflicting upsert', async () => {
    const { statements, store } = fakeStore({
      claimRows: [
        { outcome: 'claimed', accountId: ACCOUNT, publicKey: PUBLIC_KEY, signCount: '7' },
      ],
    });
    const result = await identityStoreAttestations(store).claim(
      claimInput({ proof: { type: 'app_attest_assertion', keyId: KEY_ID } })
    );
    expect(result).toEqual({
      outcome: 'claimed',
      accountId: ACCOUNT,
      storedKey: { publicKey: PUBLIC_KEY, signCount: 7 },
    });

    const statement = statements[0]!;
    const codeLock = statement.indexOf('"authorization_codes"');
    const claimLock = statement.indexOf('"code_attestations"');
    const keyRead = statement.indexOf('"app_attest_keys"');
    expect(codeLock).toBeGreaterThanOrEqual(0);
    expect(claimLock).toBeGreaterThan(codeLock);
    expect(keyRead).toBeGreaterThan(claimLock);
    expect(statement).toMatch(/for update of c/i);
    expect(statement).toMatch(/for update of a/i);
    expect(statement).toMatch(/"app_attest_keys"[\s\S]*'app_attest_assertion'[\s\S]*key_id/i);
    const conflict = statement.slice(
      statement.search(/on conflict on constraint code_attestations_pkey do update/i)
    );
    expect(conflict).toMatch(/"state"\s*=\s*'verifying'/i);
    expect(conflict).toMatch(/claimed_at"?\s*<=\s*now\(\)\s*-\s*interval\s*'15 seconds'/i);
  });

  it.each([
    'attested',
    'proof_required',
    'unknown_key',
    'busy',
    'refused',
    'reused',
    'invalid_grant',
  ] as const)('returns the %s claim outcome from the statement row', async outcome => {
    const { calls, store } = fakeStore({
      claimRows: [{ outcome, accountId: null, publicKey: null, signCount: null }],
    });
    await expect(identityStoreAttestations(store).claim(claimInput())).resolves.toEqual({
      outcome,
    });
    expect(calls).toEqual(['transaction', 'statement']);
  });

  it('rejects an invalid claim proof without running a statement', async () => {
    const { calls, store } = fakeStore();
    await expect(
      identityStoreAttestations(store).claim(
        claimInput({ proof: { type: 'play_integrity', keyId: KEY_ID } })
      )
    ).rejects.toMatchObject({ sqlState: '22004' });
    expect(calls).toEqual(['transaction']);
  });

  it('propagates IdentityStoreError from the claim statement', async () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, store } = fakeStore({ error });
    await expect(identityStoreAttestations(store).claim(claimInput())).rejects.toBe(error);
    expect(calls).toEqual(['transaction', 'statement']);
  });

  it('claims a Play code and reserves its decode budget in one transaction', async () => {
    const { calls, statements, outcomes, store } = fakeStore({
      claimSequence: [
        [{ outcome: 'claimed', accountId: ACCOUNT, publicKey: null, signCount: null }],
        [{ reserved: 3 }],
      ],
    });
    const result = await identityStoreAttestations(store).claimPlayDecode(
      claimInput(),
      '198.51.100.10'
    );
    expect(result).toEqual({ outcome: 'claimed', accountId: ACCOUNT, storedKey: null });
    expect(calls).toEqual(['transaction', 'statement', 'statement']);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/code_attestations/i);
    expect(statements[1]).toMatch(/play_decode_budget/i);
    expect(outcomes).toEqual({ commits: 1, rollbacks: 0 });
  });

  it('rolls back the claim and returns budget_exhausted when the Play decode budget is spent', async () => {
    const { calls, outcomes, store } = fakeStore({
      claimSequence: [
        [{ outcome: 'claimed', accountId: ACCOUNT, publicKey: null, signCount: null }],
        [{ reserved: 0 }],
      ],
    });
    await expect(
      identityStoreAttestations(store).claimPlayDecode(claimInput(), '198.51.100.10')
    ).resolves.toEqual({ outcome: 'budget_exhausted' });
    expect(calls).toEqual(['transaction', 'statement', 'statement']);
    expect(outcomes).toEqual({ commits: 0, rollbacks: 1 });
  });

  it('rolls back the claim and returns budget_exhausted on a partial Play decode reservation', async () => {
    const error = new IdentityStoreError('permanent', {
      sqlState: '22012',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, outcomes, store } = fakeStore({
      claimRows: [{ outcome: 'claimed', accountId: ACCOUNT, publicKey: null, signCount: null }],
      statementErrors: [undefined, error],
    });
    await expect(identityStoreAttestations(store).claimPlayDecode(claimInput())).resolves.toEqual({
      outcome: 'budget_exhausted',
    });
    expect(calls).toEqual(['transaction', 'statement', 'statement']);
    expect(outcomes).toEqual({ commits: 0, rollbacks: 1 });
  });

  it('rolls back and propagates a non-22012 Play decode reservation error', async () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { outcomes, store } = fakeStore({
      claimRows: [{ outcome: 'claimed', accountId: ACCOUNT, publicKey: null, signCount: null }],
      statementErrors: [undefined, error],
    });
    await expect(identityStoreAttestations(store).claimPlayDecode(claimInput())).rejects.toBe(
      error
    );
    expect(outcomes).toEqual({ commits: 0, rollbacks: 1 });
  });

  it('skips the Play decode reservation when the claim is not claimed', async () => {
    const { calls, outcomes, store } = fakeStore({
      claimRows: [{ outcome: 'attested', accountId: null, publicKey: null, signCount: null }],
    });
    await expect(identityStoreAttestations(store).claimPlayDecode(claimInput())).resolves.toEqual({
      outcome: 'attested',
    });
    expect(calls).toEqual(['transaction', 'statement']);
    expect(outcomes).toEqual({ commits: 1, rollbacks: 0 });
  });
});
