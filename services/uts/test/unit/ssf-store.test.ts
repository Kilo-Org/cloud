import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { DrizzleQueryError } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AuditWriteModule from '../../src/audit/write';
import type * as SessionEndModule from '../../src/bff/session-end';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
} from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type * as AuthorityLocksModule from '../../src/subjects/authority-locks';
import type * as HeldEffectsModule from '../../src/subjects/held-effects';
import type * as OperationReceiptsModule from '../../src/subjects/operation-receipts';
import type * as RevokeStoreModule from '../../src/subjects/revoke-store';
import type { FeedEntry } from '../../src/revocation/entries';
import { ssfDeps } from '../../src/ssf/store';
import type { SsfTransmitter } from '../../src/ssf/config';
import {
  identityStoreSubjects,
  OPERATIONS_CHUNK_SIZE,
  type OperationInput,
  type OperationRow,
} from '../../src/subjects/store';
import type * as RevocationStoreModule from '../../src/revocation/store';

const mocks = vi.hoisted(() => ({
  applySubjectOperation: vi.fn(),
  actualApplySubjectOperation: null as
    | ((tx: UtsDb, input: OperationInput) => Promise<OperationRow>)
    | null,
  lockSubject: vi.fn(),
  beginAuthorityEffect: vi.fn(),
  restoreHeldAccount: vi.fn(),
  settleAuthorityEffect: vi.fn(),
  repeatedOperation: vi.fn(),
  recordOperation: vi.fn(),
  feedEntriesOfTransaction: vi.fn(),
  endBrowserSessionsOf: vi.fn(),
  liveBrowserSessionFeedEntries: vi.fn(),
}));

vi.mock('../../src/subjects/revoke-store', async importOriginal => {
  const actual = await importOriginal<typeof RevokeStoreModule>();
  mocks.actualApplySubjectOperation = actual.applySubjectOperation;
  return { ...actual, applySubjectOperation: mocks.applySubjectOperation };
});

vi.mock('../../src/subjects/authority-locks', async importOriginal => ({
  ...(await importOriginal<typeof AuthorityLocksModule>()),
  lockSubject: mocks.lockSubject,
}));

vi.mock('../../src/subjects/held-effects', async importOriginal => ({
  ...(await importOriginal<typeof HeldEffectsModule>()),
  beginAuthorityEffect: mocks.beginAuthorityEffect,
  restoreHeldAccount: mocks.restoreHeldAccount,
  settleAuthorityEffect: mocks.settleAuthorityEffect,
}));

vi.mock('../../src/subjects/operation-receipts', async importOriginal => ({
  ...(await importOriginal<typeof OperationReceiptsModule>()),
  repeatedOperation: mocks.repeatedOperation,
  recordOperation: mocks.recordOperation,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStoreModule>()),
  feedEntriesOfTransaction: mocks.feedEntriesOfTransaction,
}));

vi.mock('../../src/bff/session-end', async importOriginal => ({
  ...(await importOriginal<typeof SessionEndModule>()),
  endBrowserSessionsOf: mocks.endBrowserSessionsOf,
  liveBrowserSessionFeedEntries: mocks.liveBrowserSessionFeedEntries,
}));

vi.mock('../../src/audit/write', async importOriginal => ({
  ...(await importOriginal<typeof AuditWriteModule>()),
  writeAuditEvent: vi.fn(async () => 'audit-1'),
  writeAuditEvents: vi.fn(async () => []),
}));

const CONNECTION_STRING = 'postgres://unused';
const TRANSMITTER: SsfTransmitter = { issuer: 'https://idp.example.com', provider: 'google' };
const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.test', origins: ['https://app.test'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const env = { IDENTITY_STORE: { connectionString: CONNECTION_STRING } } as unknown as Env;

type RecordedQuery = { clientId: number; text: string; values: readonly unknown[] };

let clients: { id: number; ended: boolean }[] = [];
let queries: RecordedQuery[] = [];
let nextClientId = 0;
let accountRows: string[] = [];

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<RecordedQuery, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[] };
  return { text: query.text ?? '', values: query.values ?? values ?? [] };
}

function queryTexts(): string[] {
  return queries.map(query => query.text.trim().toUpperCase());
}

const countBegin = () => queryTexts().filter(text => text.startsWith('BEGIN')).length;
const countCommit = () => queryTexts().filter(text => text === 'COMMIT').length;
const countRollback = () => queryTexts().filter(text => text === 'ROLLBACK').length;

beforeEach(() => {
  clients = [];
  queries = [];
  nextClientId = 0;
  accountRows = [];
  mocks.applySubjectOperation.mockReset();
  mocks.lockSubject.mockReset().mockResolvedValue(undefined);
  mocks.beginAuthorityEffect.mockReset().mockResolvedValue({ kind: 'unheld' });
  mocks.restoreHeldAccount.mockReset().mockResolvedValue(undefined);
  mocks.settleAuthorityEffect.mockReset().mockResolvedValue(undefined);
  mocks.repeatedOperation.mockReset().mockResolvedValue(null);
  mocks.recordOperation.mockReset().mockResolvedValue(undefined);
  mocks.feedEntriesOfTransaction.mockReset().mockResolvedValue([]);
  mocks.endBrowserSessionsOf.mockReset().mockResolvedValue(1);
  mocks.liveBrowserSessionFeedEntries.mockReset().mockResolvedValue([]);

  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { harnessClientId: number }).harnessClientId = id;
    clients.push({ id, ended: false });
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { harnessClientId?: number }).harnessClientId;
    const record = clients.find(client => client.id === id);
    if (record !== undefined) record.ended = true;
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { harnessClientId?: number }).harnessClientId ?? 0;
    const query = queryParts(arg, values);
    queries.push({ clientId, ...query });
    const text = query.text.trim().toUpperCase();
    const command = text.startsWith('BEGIN')
      ? 'BEGIN'
      : text === 'COMMIT'
        ? 'COMMIT'
        : text === 'ROLLBACK'
          ? 'ROLLBACK'
          : 'SELECT';
    const rawRows = text.includes('SIGN_IN_METHODS') ? accountRows.map(id => [id]) : [];
    const rowMode = typeof arg === 'string' ? undefined : (arg as { rowMode?: string }).rowMode;
    const rows =
      rowMode === 'array'
        ? rawRows
        : rawRows.map(row => Object.fromEntries(row.map((value, index) => [`c${index}`, value])));
    return Promise.resolve({ command, rowCount: rows.length, rows, fields: [] });
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function operationInput(operation: OperationInput['operation'], suffix: number): OperationInput {
  return {
    environment: 'development',
    workload: 'ssf',
    operation,
    operationId: `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`,
    subject: 'acct-1',
    reason: 'ssf_signal',
    actor: 'system:ssf',
    sourceVersion: 0,
  };
}

async function runEvent(
  store: NonNullable<ReturnType<typeof ssfDeps>['store']>,
  operations: readonly OperationInput['operation'][]
) {
  const work = async () => {
    const accounts = await store.accounts(TRANSMITTER, {
      kind: 'provider_subject',
      value: 'sub-1',
    });
    const inputs = accounts.flatMap((account, accountIndex) =>
      operations.map((operation, index) => ({
        ...operationInput(operation, accountIndex * operations.length + index + 1),
        subject: account,
      }))
    );
    const rows = inputs.length === 0 ? [] : await store.applyOperations(inputs);
    return { accounts, rows };
  };
  return store.scope === undefined ? await work() : await store.scope(work);
}

describe('SSF subject store connection and transaction reuse', () => {
  it('uses one connection and one transaction for lookup and operations, releasing before publishing', async () => {
    accountRows = ['acct-1', 'acct-2'];
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;
    const applied: OperationInput[] = [];
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      applied.push(input);
      return {
        outcome: 'applied',
        feedEntries: [
          {
            kind: 'session',
            id: `${input.operation}:${input.subject}`,
            revokedBefore: null,
            revokedAt: 1_800_000_000_000,
            expiresAt: 1_800_000_060_000,
          },
        ],
      };
    });

    const { accounts, rows } = await runEvent(store, [
      'end-browser-sessions',
      'end-device-sessions',
    ]);

    expect(accounts).toEqual(['acct-1', 'acct-2']);
    expect(applied).toHaveLength(4);
    expect(rows).toHaveLength(4);
    expect(clients).toHaveLength(1);
    expect(countBegin()).toBe(1);
    expect(countCommit()).toBe(1);
    expect(countRollback()).toBe(0);
    // The scope releases the held connection as it settles, before any feed publish runs.
    expect(clients[0]?.ended).toBe(true);
    await Promise.all(promises);
  });

  it('starts no transaction when lookup matches zero accounts and closes the connection', async () => {
    accountRows = [];
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    const { accounts, rows } = await runEvent(store, ['revoke']);

    expect(accounts).toEqual([]);
    expect(rows).toEqual([]);
    expect(mocks.applySubjectOperation).not.toHaveBeenCalled();
    expect(clients).toHaveLength(1);
    expect(countBegin()).toBe(0);
    expect(countCommit()).toBe(0);
    expect(clients[0]?.ended).toBe(true);
    await Promise.all(promises);
  });

  it('rolls the whole batch back atomically when a later operation fails', async () => {
    accountRows = ['acct-1'];
    mocks.applySubjectOperation
      .mockResolvedValueOnce({ outcome: 'applied', feedEntries: [] })
      .mockRejectedValueOnce(new Error('operation failed'));
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    await expect(runEvent(store, ['end-browser-sessions', 'end-device-sessions'])).rejects.toThrow(
      'operation failed'
    );

    expect(clients).toHaveLength(1);
    expect(countBegin()).toBe(1);
    expect(countCommit()).toBe(0);
    expect(countRollback()).toBe(1);
    expect(clients[0]?.ended).toBe(true);
    await Promise.all(promises);
  });

  it('locks every distinct subject in sorted order before applying any operation', async () => {
    accountRows = ['acct-b', 'acct-a'];
    const events: string[] = [];
    mocks.lockSubject.mockImplementation(async (_tx: unknown, subject: string) => {
      events.push(`lock:${subject}`);
    });
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      events.push(`apply:${input.subject}`);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    await runEvent(store, ['revoke']);

    expect(events).toEqual(['lock:acct-a', 'lock:acct-b', 'apply:acct-b', 'apply:acct-a']);
    await Promise.all(promises);
  });

  it('chunks large account batches into bounded transactions', async () => {
    const accounts = OPERATIONS_CHUNK_SIZE * 2 + 1;
    accountRows = Array.from(
      { length: accounts },
      (_, index) => `acct-${String(index).padStart(2, '0')}`
    );
    mocks.applySubjectOperation.mockResolvedValue({ outcome: 'applied', feedEntries: [] });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    const { rows } = await runEvent(store, ['end-browser-sessions', 'end-device-sessions']);

    const transactions = Math.ceil((accounts * 2) / OPERATIONS_CHUNK_SIZE);
    expect(rows).toHaveLength(accounts * 2);
    expect(countBegin()).toBe(transactions);
    expect(countCommit()).toBe(transactions);
    expect(countRollback()).toBe(0);
    expect(clients).toHaveLength(1);
    await Promise.all(promises);
  });

  it('rolls back only the failing subject and commits the others before rethrowing', async () => {
    accountRows = ['acct-1', 'acct-2', 'acct-3'];
    const applied: string[] = [];
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      if (input.subject === 'acct-2') throw new Error('subject held');
      applied.push(`${input.subject}:${input.operation}`);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    await expect(runEvent(store, ['revoke', 'end-device-sessions'])).rejects.toThrow(
      'subject held'
    );

    expect(applied).toEqual([
      'acct-1:revoke',
      'acct-1:end-device-sessions',
      'acct-3:revoke',
      'acct-3:end-device-sessions',
    ]);
    const texts = queryTexts();
    expect(texts.filter(text => text === 'SAVEPOINT SUBJECT_OPERATION')).toHaveLength(3);
    expect(texts.filter(text => text === 'ROLLBACK TO SAVEPOINT SUBJECT_OPERATION')).toHaveLength(
      1
    );
    expect(countBegin()).toBe(1);
    expect(countCommit()).toBe(1);
    expect(countRollback()).toBe(0);
    await Promise.all(promises);
  });

  it('rethrows a multi-subject savepoint failure as IdentityStoreError rather than raw Drizzle error', async () => {
    accountRows = ['acct-1', 'acct-2'];
    const statementTimeout = Object.assign(
      new pg.DatabaseError('canceling statement due to statement timeout', 0, 'error'),
      { code: '57014' }
    );
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      if (input.subject === 'acct-2') throw new DrizzleQueryError('select 1', [], statementTimeout);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    const error = await runEvent(store, ['revoke']).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IdentityStoreError);
    expect(error).toMatchObject({ failure: 'retryable', sqlState: '57014' });
    expect(countBegin()).toBe(1);
    expect(countCommit()).toBe(1);
    expect(countRollback()).toBe(0);
    await Promise.all(promises);
  });

  it('keeps processing later chunks after a subject failure, then rethrows', async () => {
    accountRows = Array.from(
      { length: OPERATIONS_CHUNK_SIZE + 1 },
      (_, index) => `acct-${String(index).padStart(2, '0')}`
    );
    const applied = new Set<string>();
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      if (input.operation === 'revoke' && input.subject === 'acct-00') {
        throw new Error('first subject held');
      }
      applied.add(input.subject);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    await expect(runEvent(store, ['revoke'])).rejects.toThrow('first subject held');

    expect(applied.size).toBe(OPERATIONS_CHUNK_SIZE);
    expect(applied.has('acct-00')).toBe(false);
    expect(countBegin()).toBe(2);
    expect(countCommit()).toBe(2);
    expect(countRollback()).toBe(0);
    await Promise.all(promises);
  });

  it('runs later chunks after a single-subject chunk fails, then rethrows its error', async () => {
    accountRows = ['acct-1', 'acct-2'];
    const applied: string[] = [];
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      if (input.subject === 'acct-1') throw new Error('first chunk held');
      applied.push(input.subject);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;
    const operations = Array.from(
      { length: Math.floor(OPERATIONS_CHUNK_SIZE / 2) + 1 },
      () => 'end-device-sessions' as const
    );

    await expect(runEvent(store, operations)).rejects.toThrow('first chunk held');

    expect(applied).toHaveLength(operations.length);
    expect(new Set(applied)).toEqual(new Set(['acct-2']));
    expect(countBegin()).toBe(2);
    expect(countCommit()).toBe(1);
    expect(countRollback()).toBe(1);
    expect(clients[0]?.ended).toBe(true);
    await Promise.all(promises);
  });

  it('rethrows the first chunk failure when a later single-subject chunk also fails', async () => {
    accountRows = Array.from(
      { length: OPERATIONS_CHUNK_SIZE + 1 },
      (_, index) => `acct-${String(index).padStart(2, '0')}`
    );
    const applied: string[] = [];
    mocks.applySubjectOperation.mockImplementation(async (_tx: unknown, input: OperationInput) => {
      if (input.subject === 'acct-00') throw new Error('first chunk held');
      if (input.subject === 'acct-08') throw new Error('last subject held');
      applied.push(input.subject);
      return { outcome: 'applied', feedEntries: [] };
    });
    const { context, promises } = waitUntilCollector();
    const store = ssfDeps(env, context, config, [TRANSMITTER]).store!;

    await expect(runEvent(store, ['revoke'])).rejects.toThrow('first chunk held');

    expect(applied).toHaveLength(OPERATIONS_CHUNK_SIZE - 1);
    expect(applied).not.toContain('acct-00');
    expect(applied).not.toContain('acct-08');
    expect(countBegin()).toBe(2);
    expect(countCommit()).toBe(1);
    expect(countRollback()).toBe(1);
    await Promise.all(promises);
  });

  it('records and returns only new feed entries per operation in a batch', async () => {
    mocks.applySubjectOperation.mockImplementation(
      (...args: Parameters<NonNullable<typeof mocks.actualApplySubjectOperation>>) =>
        mocks.actualApplySubjectOperation!(...args)
    );
    const firstEntry: FeedEntry = {
      kind: 'session',
      id: 'session-1',
      revokedBefore: null,
      revokedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_060_000,
    };
    const secondEntry: FeedEntry = {
      kind: 'session',
      id: 'session-2',
      revokedBefore: null,
      revokedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_060_000,
    };
    // A single transaction's now() is fixed, so every read sees rows written by earlier operations.
    mocks.feedEntriesOfTransaction
      .mockResolvedValueOnce([firstEntry])
      .mockResolvedValueOnce([firstEntry, secondEntry]);
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [{ status: 'active', version: '0', importVersion: null, wait: 0 }],
          }),
        }),
      }),
    } as unknown as UtsDb;

    const connection = {
      transaction: async <Result>(work: (tx: UtsDb) => PromiseLike<Result>) => work(tx),
    } as unknown as IdentityStore;
    const store = identityStoreSubjects(connection);
    const [first, second] = await store.applyOperations([
      operationInput('end-browser-sessions', 1),
      operationInput('end-browser-sessions', 2),
    ]);

    expect(first).toMatchObject({ outcome: 'applied', feedEntries: [firstEntry] });
    expect(second).toMatchObject({ outcome: 'applied', feedEntries: [secondEntry] });
    expect(mocks.recordOperation).toHaveBeenCalledTimes(2);
    expect(mocks.recordOperation.mock.calls[0]?.[5]).toEqual([firstEntry]);
    expect(mocks.recordOperation.mock.calls[1]?.[5]).toEqual([secondEntry]);
  });

  it('deduplicates live browser-session entries against writes in an unbatched operation', async () => {
    mocks.applySubjectOperation.mockImplementation(mocks.actualApplySubjectOperation!);
    const written: FeedEntry = {
      kind: 'session',
      id: 'session-1',
      revokedBefore: null,
      revokedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_060_000,
    };
    const liveOnly: FeedEntry = {
      kind: 'session',
      id: 'session-2',
      revokedBefore: null,
      revokedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_060_000,
    };
    mocks.feedEntriesOfTransaction.mockResolvedValue([written]);
    mocks.liveBrowserSessionFeedEntries.mockResolvedValue([written, liveOnly]);
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [{ status: 'active', version: '0', importVersion: null, wait: 0 }],
          }),
        }),
      }),
    } as unknown as UtsDb;
    const connection = {
      transaction: async <Result>(work: (tx: UtsDb) => PromiseLike<Result>) => work(tx),
    } as unknown as IdentityStore;
    const store = identityStoreSubjects(connection);

    const result = await store.applyOperation(operationInput('end-browser-sessions', 1));

    expect(result).toMatchObject({ outcome: 'applied', feedEntries: [written, liveOnly] });
    expect(mocks.recordOperation).toHaveBeenCalledTimes(1);
    expect(mocks.recordOperation.mock.calls[0]?.[5]).toEqual([written, liveOnly]);
  });

  it('returns feed entries written again by a later transaction on the same connection handle', async () => {
    mocks.applySubjectOperation.mockImplementation(mocks.actualApplySubjectOperation!);
    const entry: FeedEntry = {
      kind: 'session',
      id: 'session-1',
      revokedBefore: null,
      revokedAt: 1_800_000_000_000,
      expiresAt: 1_800_000_060_000,
    };
    mocks.feedEntriesOfTransaction.mockResolvedValue([entry]);
    const tx = {
      select: () => ({
        from: () => ({
          where: () => ({
            for: async () => [{ status: 'active', version: '0', importVersion: null, wait: 0 }],
          }),
        }),
      }),
    } as unknown as UtsDb;
    const connection = {
      transaction: async <Result>(work: (tx: UtsDb) => PromiseLike<Result>) => work(tx),
    } as unknown as IdentityStore;
    const store = identityStoreSubjects(connection);

    const first = await store.applyOperation(operationInput('end-browser-sessions', 1));
    const second = await store.applyOperation(operationInput('end-browser-sessions', 2));

    expect(first).toMatchObject({ outcome: 'applied', feedEntries: [entry] });
    expect(second).toMatchObject({ outcome: 'applied', feedEntries: [entry] });
  });
});
