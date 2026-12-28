import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  PlayDecodeBudgetExhausted,
  claimPlayCodeAttestation,
  reservePlayDecode,
  settleCodeAttestation,
} from '../../src/attest/statements';
import { identityStoreAttestations, type ClaimInput } from '../../src/attest/store';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../../src/db/client';

const dialect = new PgDialect();
const KEY_ID = new Uint8Array([0x01, 0x02, 0x03]);
const PUBLIC_KEY = new Uint8Array([0x04, 0x05, 0x06]);
const ACCOUNT = '11111111-2222-4333-8444-555555555555';

type StoreOptions = {
  rowCount?: number | null;
  advancedRows?: Record<string, unknown>[];
  updateRows?: Record<string, unknown>[];
  reservedRows?: Record<string, unknown>[];
  claimRows?: Record<string, unknown>[];
  claimSequence?: Record<string, unknown>[][];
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
  const updates: { set: Record<string, string>; where: string; returning: string }[] = [];
  const claimSequence = options.claimSequence?.map(rows => [...rows]);
  const toSql = (value: unknown) =>
    value !== null && typeof value === 'object' && 'queryChunks' in value
      ? dialect.sqlToQuery(value as SQL).sql
      : String(value);
  const db = {
    execute: async (query: SQL) => {
      calls.push('statement');
      statements.push(dialect.sqlToQuery(query).sql);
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
      set: (values: Record<string, unknown>) => ({
        where: (condition: SQL) => ({
          returning: async (selection?: Record<string, unknown>) => {
            calls.push('statement');
            if (options.error) throw options.error;
            const set: Record<string, string> = {};
            for (const [name, value] of Object.entries(values)) set[name] = toSql(value);
            updates.push({
              set,
              where: dialect.sqlToQuery(condition).sql,
              returning: selection ? Object.keys(selection).join(',') : '',
            });
            return options.updateRows ?? options.advancedRows ?? [];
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
      return work(db);
    },
  } as unknown as IdentityStore;
  return { calls, statements, updates, store, db };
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

  function reserve(store: IdentityStore, accountId: string, clientIp?: string | null) {
    return store.drizzle(db => reservePlayDecode(db, accountId, clientIp, true));
  }

  it.each([
    [[{ reserved: 3 }], true],
    [[{ reserved: 0 }], false],
  ] as const)(
    'reserves a Play decode in one autocommit statement (rows %j)',
    async (rows, expected) => {
      const { calls, store } = fakeStore({ reservedRows: [...rows] });
      const result = await reserve(store, 'account');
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
    await expect(reserve(store, 'account')).resolves.toBe(false);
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
    await expect(reserve(failed.store, 'account')).rejects.toBe(error);

    const missing = fakeStore();
    await expect(reserve(missing.store, undefined as unknown as string)).rejects.toMatchObject({
      sqlState: '22004',
    });
    expect(missing.calls).toEqual(['drizzle']);
  });

  it('keeps multi-statement operation settle inside a transaction', async () => {
    const { calls, store } = fakeStore();
    const work = identityStoreAttestations(store).settle({
      environment: 'production',
      codeHash: new Uint8Array([1]),
      claimId: 'claim',
      result: { kind: 'refused', reason: 'bad_verdict' },
    });
    await expect(work).rejects.toThrow('unexpected multi-statement operation');
    expect(calls).toEqual(['transaction']);
  });

  it.each([
    [[{ codeHash: new Uint8Array([1]) }], 'released'],
    [[], 'stale'],
  ] as const)(
    'releases a code attestation claim in one autocommit statement (rows %j)',
    async (rows, expected) => {
      const { calls, updates, statements, store } = fakeStore({ updateRows: [...rows] });
      const result = await identityStoreAttestations(store).settle({
        environment: 'production',
        codeHash: new Uint8Array([1]),
        claimId: 'claim',
        result: { kind: 'released' },
      });
      expect(result).toBe(expected);
      expect(calls).toEqual(['drizzle', 'statement']);
      expect(statements).toHaveLength(0);
      expect(updates).toHaveLength(1);
      const { set, where, returning } = updates[0]!;
      expect(where).toMatch(/"code_hash" = \$1/);
      expect(where).toMatch(/"claim_id" = \$2/);
      expect(where).toMatch(/"state" = \$3/);
      expect(set.claimedAt).toMatch(/interval '15 seconds'/);
      expect(set.claimId).toMatch(/gen_random_uuid\(\)/);
      expect(returning).toBe('codeHash');
    }
  );

  it('releases a code attestation claim without a locking read when called directly', async () => {
    const { calls, db, updates } = fakeStore({ updateRows: [{ codeHash: new Uint8Array([1]) }] });
    const result = await settleCodeAttestation(db, {
      environment: 'production',
      codeHash: new Uint8Array([1]),
      claimId: 'claim',
      result: { kind: 'released' },
    });
    expect(result).toBe('released');
    expect(calls).toEqual(['statement']);
    expect(updates).toHaveLength(1);
  });

  it('rejects missing release inputs before running a statement', async () => {
    const { calls, store } = fakeStore();
    await expect(
      identityStoreAttestations(store).settle({
        environment: undefined as unknown as 'production',
        codeHash: new Uint8Array([1]),
        claimId: 'claim',
        result: { kind: 'released' },
      })
    ).rejects.toMatchObject({ sqlState: '22004' });
    expect(calls).toEqual(['drizzle']);
  });

  it('propagates IdentityStoreError from the release statement', async () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, store } = fakeStore({ error });
    await expect(
      identityStoreAttestations(store).settle({
        environment: 'production',
        codeHash: new Uint8Array([1]),
        claimId: 'claim',
        result: { kind: 'released' },
      })
    ).rejects.toBe(error);
    expect(calls).toEqual(['drizzle', 'statement']);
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

  function exemptStore(row: unknown) {
    const statements: { text: string; values: unknown[] }[] = [];
    const store = {
      maybeOne: async (
        statement: { text: string; values: unknown[] },
        schema: { parse(value: unknown): unknown }
      ) => {
        statements.push({ text: statement.text, values: [...statement.values] });
        return row === null ? null : schema.parse(row);
      },
    } as unknown as IdentityStore;
    return { statements, store };
  }

  it('passes a plain Uint8Array codeHash to the exempt query as a Buffer of its bytes', async () => {
    const { statements, store } = exemptStore({ outcome: 'exempt' });
    const codeHash = new Uint8Array([1, 2, 3]);
    await identityStoreAttestations(store).exempt({ environment: 'development', codeHash });
    expect(statements).toHaveLength(1);
    expect(statements[0].text).toBe('SELECT * FROM uts.exempt_code_attestation($1, $2)');
    expect(statements[0].values[0]).toBe('development');
    expect(Buffer.isBuffer(statements[0].values[1])).toBe(true);
    expect(statements[0].values[1]).toEqual(Buffer.from([1, 2, 3]));
  });

  it('preserves the byteOffset and byteLength of a subarray codeHash view in the exempt query', async () => {
    const { statements, store } = exemptStore({ outcome: 'exempt' });
    const backing = new Uint8Array([9, 1, 2, 3, 8]);
    const codeHash = backing.subarray(1, 4);
    expect(codeHash.byteOffset).toBe(1);
    await identityStoreAttestations(store).exempt({ environment: 'development', codeHash });
    expect(statements).toHaveLength(1);
    expect(Buffer.isBuffer(statements[0].values[1])).toBe(true);
    expect(statements[0].values[1]).toEqual(Buffer.from([1, 2, 3]));
  });

  it('rejects when the exempt query returns no row', async () => {
    const { statements, store } = exemptStore(null);
    await expect(
      identityStoreAttestations(store).exempt({
        environment: 'development',
        codeHash: new Uint8Array([1, 2, 3]),
      })
    ).rejects.toThrow('uts.exempt_code_attestation returned no row');
    expect(statements).toHaveLength(1);
  });
});

describe('claimPlayAttestation', () => {
  function playStore(responses: (() => Promise<unknown> | unknown)[]) {
    const calls: string[] = [];
    const statements: string[] = [];
    const parameters: unknown[][] = [];
    const db = {
      execute: async (query: SQL) => {
        const compiled = dialect.sqlToQuery(query);
        calls.push('statement');
        statements.push(compiled.sql);
        parameters.push(compiled.params);
        const next = responses.shift();
        if (next === undefined) throw new Error('unexpected statement');
        return await next();
      },
    } as unknown as UtsDb;
    const store = {
      transaction: async <Result>(work: (tx: UtsDb) => Promise<Result>): Promise<Result> => {
        calls.push('transaction');
        try {
          const result = await work(db);
          calls.push('commit');
          return result;
        } catch (error) {
          calls.push('rollback');
          throw error;
        }
      },
      drizzle: async () => {
        calls.push('drizzle');
        throw new Error('unexpected drizzle');
      },
    } as unknown as IdentityStore;
    return { calls, statements, parameters, store };
  }

  const claimedRow = () => ({
    rowCount: 1,
    rows: [
      {
        outcome: 'claimed',
        recheck: false,
        accountId: ACCOUNT,
        publicKey: null,
        signCount: null,
      },
    ],
  });

  it('commits the claim and decode reservation in one transaction', async () => {
    const { calls, statements, parameters, store } = playStore([
      claimedRow,
      () => ({ rowCount: 1, rows: [{ reserved: 3 }] }),
    ]);
    await expect(
      identityStoreAttestations(store).claimPlayAttestation(claimInput(), '198.51.100.10')
    ).resolves.toEqual({ outcome: 'claimed', accountId: ACCOUNT, storedKey: null });
    expect(calls).toEqual(['transaction', 'statement', 'statement', 'commit']);
    expect(statements[0]).toMatch(/insert into "uts"\."code_attestations"/i);
    expect(statements[1]).toMatch(/play_decode_budget/i);
    expect(statements[1]).toMatch(/network:.*set_masklen/i);
    expect(parameters[1]).toContain('198.51.100.10');
    expect(parameters[1]).toContain(24);
  });

  it('rolls back the claim and answers budget_exhausted when the decode budget is spent', async () => {
    const { calls, statements, store } = playStore([
      claimedRow,
      () => ({ rowCount: 1, rows: [{ reserved: 0 }] }),
    ]);
    await expect(
      identityStoreAttestations(store).claimPlayAttestation(claimInput())
    ).resolves.toEqual({ outcome: 'budget_exhausted' });
    expect(calls).toEqual(['transaction', 'statement', 'statement', 'rollback']);
    expect(statements).toHaveLength(2);
  });

  it('rolls back the claim and answers budget_exhausted on a partial first-insert race', async () => {
    const error = new IdentityStoreError('permanent', {
      sqlState: '22012',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, store } = playStore([
      claimedRow,
      () => {
        throw error;
      },
    ]);
    await expect(
      identityStoreAttestations(store).claimPlayAttestation(claimInput())
    ).resolves.toEqual({ outcome: 'budget_exhausted' });
    expect(calls).toEqual(['transaction', 'statement', 'statement', 'rollback']);
  });

  it('rolls back and propagates other reservation errors without a compensating release', async () => {
    const error = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const { calls, store } = playStore([
      claimedRow,
      () => {
        throw error;
      },
    ]);
    await expect(identityStoreAttestations(store).claimPlayAttestation(claimInput())).rejects.toBe(
      error
    );
    expect(calls).toEqual(['transaction', 'statement', 'statement', 'rollback']);
  });

  it('returns a non-claimed outcome without reserving a decode', async () => {
    const { calls, statements, store } = playStore([
      () => ({
        rowCount: 1,
        rows: [
          {
            outcome: 'attested',
            recheck: false,
            accountId: null,
            publicKey: null,
            signCount: null,
          },
        ],
      }),
    ]);
    await expect(
      identityStoreAttestations(store).claimPlayAttestation(claimInput())
    ).resolves.toEqual({ outcome: 'attested' });
    expect(calls).toEqual(['transaction', 'statement', 'commit']);
    expect(statements).toHaveLength(1);
  });

  it('throws the rollback sentinel from the statement layer when the budget is spent', async () => {
    const db = {
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql;
        if (text.includes('with locked_code')) {
          return {
            rowCount: 1,
            rows: [
              {
                outcome: 'claimed',
                recheck: false,
                accountId: ACCOUNT,
                publicKey: null,
                signCount: null,
              },
            ],
          };
        }
        return { rowCount: 1, rows: [{ reserved: 0 }] };
      },
    } as unknown as UtsDb;
    await expect(claimPlayCodeAttestation(db, claimInput())).rejects.toBeInstanceOf(
      PlayDecodeBudgetExhausted
    );
  });
});
