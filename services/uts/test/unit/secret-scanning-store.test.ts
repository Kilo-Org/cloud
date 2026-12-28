import { Buffer } from 'node:buffer';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type UtsDb } from '../../src/db/client';
import type * as IdentityStoreClient from '../../src/db/client';
import {
  identityStoreLeakRevocation,
  type Leak,
  type LeakOutcome,
} from '../../src/secret-scanning/store';

type Credential = {
  kind: Leak['kind'];
  id: string;
  hash: Buffer;
  accountId: string;
  orgId: string | null;
  status: 'active' | 'revoked';
};

type Revocation = {
  kind: Leak['kind'];
  id: string;
  revokedAt: number;
  expiresAt: number;
};

type StoreState = {
  credentials: Map<string, Credential>;
  revocations: Map<string, Revocation>;
  accounts: Set<string>;
  audits: string[];
  notices: { id: string; accountId: string; details: string }[];
};

type Query = { text: string; params: unknown[] };

const dialect = new PgDialect();
let appState: StoreState;
let createSession: () => unknown;

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof IdentityStoreClient>();
  return {
    ...actual,
    createIdentityStoreSession: () => createSession(),
  };
});

function emptyState(): StoreState {
  return {
    credentials: new Map(),
    revocations: new Map(),
    accounts: new Set(),
    audits: [],
    notices: [],
  };
}

function cloneState(state: StoreState): StoreState {
  return {
    credentials: new Map([...state.credentials].map(([key, value]) => [key, { ...value }])),
    revocations: new Map([...state.revocations].map(([key, value]) => [key, { ...value }])),
    accounts: new Set(state.accounts),
    audits: [...state.audits],
    notices: state.notices.map(notice => ({ ...notice })),
  };
}

function restoreState(snapshot: StoreState): void {
  appState.credentials.clear();
  for (const [key, value] of snapshot.credentials) {
    appState.credentials.set(key, { ...value });
  }
  appState.revocations.clear();
  for (const [key, value] of snapshot.revocations) {
    appState.revocations.set(key, { ...value });
  }
  appState.accounts = new Set(snapshot.accounts);
  appState.audits = [...snapshot.audits];
  appState.notices = snapshot.notices.map(notice => ({ ...notice }));
}

function isBytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
}

function flatParams(params: readonly unknown[]): unknown[] {
  return params.flatMap(value => (Array.isArray(value) ? value : [value]));
}

function credentialKey(kind: Leak['kind'], id: string): string {
  return `${kind}:${id}`;
}

function revocationKey(kind: Leak['kind'], id: string): string {
  return `${kind}:${id}`;
}

function liveRevocation(kind: Leak['kind'], id: string): Revocation | undefined {
  const row = appState.revocations.get(revocationKey(kind, id));
  return row !== undefined && row.expiresAt > Date.now() ? row : undefined;
}

function triggerRefusal(snapshot: StoreState): void {
  for (const credential of appState.credentials.values()) {
    const before = snapshot.credentials.get(credentialKey(credential.kind, credential.id));
    if (credential.status !== 'revoked' || before?.status === 'revoked') continue;
    if (liveRevocation(credential.kind, credential.id) !== undefined) continue;
    const constraint =
      credential.kind === 'pat'
        ? 'personal_access_tokens_lifecycle_evidence'
        : 'org_bot_keys_lifecycle_evidence';
    throw new IdentityStoreError('permanent', {
      sqlState: '23514',
      constraint,
      table: credential.kind === 'pat' ? 'personal_access_tokens' : 'org_bot_keys',
      systemCode: undefined,
    });
  }
}

type FailureHook = {
  retryable?: (query: Query) => boolean;
  permanent?: (query: Query) => boolean;
};

let failureHook: FailureHook = {};

class FakeDb {
  readonly queries: Query[] = [];
  readonly savepoints: StoreState[] = [];
  txSnapshot: StoreState = emptyState();
  readonly tx: UtsDb;

  constructor() {
    this.tx = {
      update: (table: unknown) => this.updateBuilder(table),
      select: (fields: unknown) => this.selectBuilder(fields),
      execute: async (query: SQL) => this.execute(query),
    } as unknown as UtsDb;
  }

  record(text: string, params: unknown[]): void {
    const query = { text, params };
    this.queries.push(query);
    const failure = failureHook.permanent?.(query);
    if (failure === true) {
      throw new IdentityStoreError('permanent', {
        sqlState: '23514',
        constraint: 'forced_permanent',
        table: undefined,
        systemCode: undefined,
      });
    }
    if (failureHook.retryable?.(query) === true) {
      throw new IdentityStoreError('retryable', {
        sqlState: '08006',
        constraint: undefined,
        table: undefined,
        systemCode: 'ECONNRESET',
      });
    }
  }

  updateBuilder(table: unknown) {
    const tableName = String(getTableName(table as never));
    let condition: SQL | undefined;
    let returningFields: Record<string, unknown> | undefined;
    const builder = {
      set() {
        return builder;
      },
      where(next: SQL) {
        condition = next;
        return builder;
      },
      returning(fields: Record<string, unknown>) {
        returningFields = fields;
        return builder;
      },
      then: <Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) => {
        const promise = this.update(tableName, condition, returningFields);
        return promise.then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  update(
    tableName: string,
    condition: SQL | undefined,
    returningFields: Record<string, unknown> | undefined
  ): Promise<Record<string, unknown>[]> {
    const compiled =
      condition === undefined ? { sql: '', params: [] } : dialect.sqlToQuery(condition);
    this.record(`UPDATE "uts"."${tableName}" WHERE ${compiled.sql}`, compiled.params);
    const hashes = new Set(flatParams(compiled.params).filter(isBytes).map(hex));
    const kind: Leak['kind'] = tableName === 'personal_access_tokens' ? 'pat' : 'bot_key';
    const rows: Record<string, unknown>[] = [];
    for (const credential of appState.credentials.values()) {
      if (credential.kind !== kind || !hashes.has(hex(credential.hash))) continue;
      if (kind === 'pat' && credential.status !== 'active') continue;
      if (kind === 'bot_key' && credential.status === 'revoked') continue;
      credential.status = 'revoked';
      rows.push({
        id: credential.id,
        accountId: credential.accountId,
        orgId: credential.orgId,
        tokenHash: credential.hash,
      });
    }
    if (returningFields === undefined) return Promise.resolve([]);
    const keys = Object.keys(returningFields);
    return Promise.resolve(rows.map(row => Object.fromEntries(keys.map(key => [key, row[key]]))));
  }

  selectBuilder(_fields: unknown) {
    let tableName = '';
    let condition: SQL | undefined;
    const builder = {
      from(table: unknown) {
        tableName = String(getTableName(table as never));
        return builder;
      },
      where(next: SQL) {
        condition = next;
        return builder;
      },
      orderBy() {
        return builder;
      },
      then: <Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) => {
        const promise = this.select(tableName, condition);
        return promise.then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  select(tableName: string, condition: SQL | undefined): Promise<Record<string, unknown>[]> {
    const compiled =
      condition === undefined ? { sql: '', params: [] } : dialect.sqlToQuery(condition);
    this.record(`SELECT FROM "uts"."${tableName}" WHERE ${compiled.sql}`, compiled.params);
    const params = flatParams(compiled.params);
    if (tableName === 'revocations') {
      const kind = params[0] as Leak['kind'];
      const ids = params.slice(1).filter((value): value is string => typeof value === 'string');
      const rows: Record<string, unknown>[] = [];
      for (const id of ids) {
        const row = appState.revocations.get(revocationKey(kind, id));
        if (row === undefined || row.expiresAt <= Date.now()) continue;
        rows.push({
          kind: row.kind,
          id: row.id,
          revoked_before: null,
          revoked_at: row.revokedAt,
          expires_at: row.expiresAt,
        });
      }
      return Promise.resolve(rows);
    }
    const kind: Leak['kind'] = tableName === 'personal_access_tokens' ? 'pat' : 'bot_key';
    const hashes = new Set(params.filter(isBytes).map(hex));
    const rows: Record<string, unknown>[] = [];
    for (const credential of appState.credentials.values()) {
      if (credential.kind !== kind || !hashes.has(hex(credential.hash))) continue;
      rows.push({ id: credential.id, tokenHash: credential.hash });
    }
    return Promise.resolve(rows);
  }

  async execute(query: SQL): Promise<{ rows: Record<string, unknown>[] }> {
    const compiled = dialect.sqlToQuery(query);
    const text = compiled.sql;
    const lower = text.toLowerCase();
    this.record(text, compiled.params);
    if (lower.includes('savepoint') && !lower.includes('release')) {
      if (lower.includes('rollback to')) {
        const snapshot = this.savepoints.at(-1);
        if (snapshot === undefined) throw new Error('no savepoint to roll back to');
        restoreState(snapshot);
        return { rows: [] };
      }
      this.savepoints.push(cloneState(appState));
      return { rows: [] };
    }
    if (lower.includes('release savepoint')) {
      this.savepoints.pop();
      return { rows: [] };
    }
    if (lower.includes('set constraints')) {
      if (lower.includes('immediate')) triggerRefusal(this.txSnapshot);
      return { rows: [] };
    }
    if (lower.includes('insert into "uts"."revocations"')) {
      const params = compiled.params;
      const rows: Record<string, unknown>[] = [];
      for (let index = 0; index + 1 < params.length; index += 2) {
        const kind = params[index] as Leak['kind'];
        const id = params[index + 1] as string;
        const key = revocationKey(kind, id);
        if (appState.revocations.has(key)) continue;
        const now = Date.now();
        const row: Revocation = { kind, id, revokedAt: now, expiresAt: now + 900_000 };
        appState.revocations.set(key, row);
        rows.push({
          kind,
          id,
          revoked_before: null,
          revoked_at: now,
          expires_at: row.expiresAt,
        });
      }
      return { rows };
    }
    if (lower.includes('insert into "uts"."audit_events"')) {
      const params = compiled.params;
      for (let index = 0; index + 3 < params.length; index += 4) {
        appState.audits.push(String(params[index + 3]));
      }
      return { rows: [] };
    }
    if (lower.includes('insert into "uts"."notices"')) {
      const params = compiled.params;
      const rows: Record<string, unknown>[] = [];
      if (lower.includes('from (values')) {
        for (let index = 0; index + 2 < params.length; index += 3) {
          const accountId = params[index] as string;
          const auditEventId = params[index + 1] as string;
          if (!appState.accounts.has(accountId)) continue;
          const id = crypto.randomUUID();
          appState.notices.push({
            id,
            accountId,
            details: String(params[index + 2]),
          });
          rows.push({ id, audit_event_id: auditEventId });
        }
        return { rows };
      }
      const accountId = params[0] as string;
      if (appState.accounts.has(accountId)) {
        const id = crypto.randomUUID();
        appState.notices.push({ id, accountId, details: String(params[2]) });
        rows.push({ id });
      }
      return { rows };
    }
    throw new Error(`unexpected SQL in secret-scanning store test: ${text}`);
  }

  async transaction<Result>(work: (tx: UtsDb) => Promise<Result>): Promise<Result> {
    const snapshot = cloneState(appState);
    this.txSnapshot = snapshot;
    this.savepoints.length = 0;
    try {
      const result = await work(this.tx);
      triggerRefusal(snapshot);
      return result;
    } catch (error) {
      restoreState(snapshot);
      throw error;
    } finally {
      this.savepoints.length = 0;
    }
  }
}

function sessionFor(db: FakeDb) {
  return {
    scope: async <Result>(work: () => Promise<Result>) => await work(),
    access: async <Result>(work: (store: unknown) => Promise<Result>) =>
      await work({
        transaction: (callback: (tx: UtsDb) => Promise<Result>) => db.transaction(callback),
      }),
    track: <Result>(work: Promise<Result>) => work,
    release: () => undefined,
  };
}

function makeLeak(kind: Leak['kind'], seed: number): Leak {
  return {
    kind,
    hash: new Uint8Array(Buffer.alloc(32, seed)),
    reference: `ref-${seed}`,
    source: 'commit',
  };
}

function seedCredential(
  kind: Leak['kind'],
  seed: number,
  options: {
    id?: string;
    accountId?: string;
    orgId?: string | null;
    status?: 'active' | 'revoked';
    accountExists?: boolean;
    expiredRevocation?: boolean;
  } = {}
): { credential: Credential; leak: Leak } {
  const leak = makeLeak(kind, seed);
  const id = options.id ?? `${kind}-${seed}`;
  const accountId = options.accountId ?? `account-${seed}`;
  const credential: Credential = {
    kind,
    id,
    hash: Buffer.from(leak.hash),
    accountId,
    orgId: options.orgId ?? (kind === 'bot_key' ? `org-${seed}` : null),
    status: options.status ?? 'active',
  };
  appState.credentials.set(credentialKey(kind, id), credential);
  if (options.accountExists !== false) appState.accounts.add(accountId);
  if (options.expiredRevocation === true) {
    const now = Date.now();
    appState.revocations.set(revocationKey(kind, id), {
      kind,
      id,
      revokedAt: now - 1_200_000,
      expiresAt: now - 300_000,
    });
  }
  return { credential, leak };
}

function revocation() {
  let db: FakeDb | undefined;
  return {
    get db(): FakeDb {
      if (db === undefined) throw new Error('database not started');
      return db;
    },
    start(): void {
      db = new FakeDb();
      createSession = () => sessionFor(db!);
    },
  };
}

const run = (leaks: readonly Leak[]) =>
  identityStoreLeakRevocation('unused', { waitUntil: () => undefined }, 'production')(leaks);

beforeEach(() => {
  appState = emptyState();
  failureHook = {};
  createSession = () => {
    throw new Error('the identity-store session must not open');
  };
});

describe('batched secret-scanning revocation', () => {
  it('revokes a mixed chunk in O(1) statements without savepoints or per-leak constraint flips', async () => {
    const harness = revocation();
    harness.start();
    const leaks: Leak[] = [];
    for (let seed = 1; seed <= 10; seed += 1) {
      leaks.push(seedCredential('pat', seed).leak);
      leaks.push(seedCredential('bot_key', seed).leak);
    }
    const outcomes = await run(leaks);

    expect(outcomes).toHaveLength(20);
    expect(outcomes.every(outcome => outcome.status === 'revoked')).toBe(true);
    expect(outcomes.every(outcome => outcome.feedEntries.length === 1)).toBe(true);
    expect(outcomes.every(outcome => outcome.noticeId !== null)).toBe(true);
    expect(appState.audits).toHaveLength(20);
    expect(appState.notices).toHaveLength(20);

    const statements = harness.db.queries;
    expect(statements.length).toBeLessThanOrEqual(8);
    expect(
      statements.some(query =>
        /^\s*(savepoint|release savepoint|set constraints)/i.test(query.text)
      )
    ).toBe(false);
    expect(statements.filter(query => /^UPDATE /i.test(query.text))).toHaveLength(2);
    expect(
      statements.filter(query => /insert into "uts"\."revocations"/i.test(query.text))
    ).toHaveLength(1);
    expect(
      statements.filter(query => /insert into "uts"\."audit_events"/i.test(query.text))
    ).toHaveLength(1);
    expect(
      statements.filter(query => /insert into "uts"\."notices"/i.test(query.text))
    ).toHaveLength(1);
  });

  it('keeps duplicate-leak semantics within one chunk and handles orphan bot keys', async () => {
    const harness = revocation();
    harness.start();
    const pat = seedCredential('pat', 1);
    const bot = seedCredential('bot_key', 2);
    const orphan = seedCredential('bot_key', 3, { accountExists: false });
    const existing = seedCredential('pat', 4, { status: 'revoked' });
    const missing = makeLeak('pat', 99);
    const outcomes: LeakOutcome[] = await run([
      pat.leak,
      pat.leak,
      bot.leak,
      orphan.leak,
      existing.leak,
      missing,
    ]);

    expect(outcomes.map(outcome => outcome.status)).toEqual([
      'revoked',
      'already_revoked',
      'revoked',
      'revoked',
      'already_revoked',
      'not_found',
    ]);
    expect(outcomes[0]?.noticeId).not.toBeNull();
    expect(outcomes[1]).toEqual({
      status: 'already_revoked',
      feedEntries: expect.arrayContaining([
        expect.objectContaining({ kind: 'pat', id: pat.credential.id }),
      ]),
      noticeId: null,
    });
    expect(outcomes[3]?.noticeId).toBeNull();
    expect(outcomes[3]?.feedEntries).toEqual([
      expect.objectContaining({ kind: 'bot_key', id: orphan.credential.id }),
    ]);
    expect(outcomes[4]?.noticeId).toBeNull();
    expect(appState.audits).toHaveLength(3);
    expect(appState.notices).toHaveLength(2);

    const statements = harness.db.queries;
    expect(
      statements.some(query =>
        /^\s*(savepoint|release savepoint|set constraints)/i.test(query.text)
      )
    ).toBe(false);
    expect(
      statements.filter(query => /insert into "uts"\."revocations"/i.test(query.text))
    ).toHaveLength(1);
    expect(
      statements.filter(query => /insert into "uts"\."audit_events"/i.test(query.text))
    ).toHaveLength(1);
    expect(
      statements.filter(query => /insert into "uts"\."notices"/i.test(query.text))
    ).toHaveLength(1);
    expect(
      statements.filter(query => /SELECT FROM "uts"\."revocations"/i.test(query.text)).length
    ).toBeLessThanOrEqual(2);
  });

  it('rolls back a permanently refused chunk and isolates the refusal with per-leak savepoints', async () => {
    const harness = revocation();
    harness.start();
    const goodBefore = seedCredential('pat', 1);
    const refused = seedCredential('pat', 2, { expiredRevocation: true });
    const goodAfter = seedCredential('bot_key', 3);
    const outcomes = await run([goodBefore.leak, refused.leak, goodAfter.leak]);

    expect(outcomes.map(outcome => outcome.status)).toEqual(['revoked', 'failed', 'revoked']);
    expect(appState.credentials.get(credentialKey('pat', goodBefore.credential.id))?.status).toBe(
      'revoked'
    );
    expect(appState.credentials.get(credentialKey('pat', refused.credential.id))?.status).toBe(
      'active'
    );
    expect(
      appState.credentials.get(credentialKey('bot_key', goodAfter.credential.id))?.status
    ).toBe('revoked');
    expect(harness.db.queries.some(query => /^\s*SAVEPOINT /i.test(query.text))).toBe(true);
  });

  it('a single-leak permanent refusal logs leak_refused without retrying', async () => {
    const harness = revocation();
    harness.start();
    const refused = seedCredential('pat', 1, { expiredRevocation: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outcomes = await run([refused.leak]);
    expect(outcomes).toEqual([{ status: 'failed', feedEntries: [], noticeId: null }]);
    const events = error.mock.calls.map(call => JSON.parse(String(call[0])) as { event: string });
    expect(events.map(entry => entry.event)).toContain('uts.secret_scanning.leak_refused');
    expect(
      harness.db.queries.some(query => /^\s*(savepoint|release savepoint)/i.test(query.text))
    ).toBe(false);
    error.mockRestore();
  });

  it('fails fast without per-leak fallback when a chunk hits a retryable error', async () => {
    const harness = revocation();
    harness.start();
    const leaks: Leak[] = [];
    for (let seed = 1; seed <= 25; seed += 1) {
      leaks.push(seedCredential('pat', seed).leak);
    }
    failureHook.retryable = query => /insert into "uts"\."revocations"/i.test(query.text);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outcomes = await run(leaks);
    expect(outcomes).toHaveLength(25);
    expect(outcomes.every(outcome => outcome.status === 'failed')).toBe(true);
    expect(
      harness.db.queries.some(query => /^\s*(savepoint|release savepoint)/i.test(query.text))
    ).toBe(false);
    expect(appState.credentials.size).toBeGreaterThan(0);
    for (const credential of appState.credentials.values()) {
      expect(credential.status).toBe('active');
    }
    error.mockRestore();
  });

  it('returns [] without opening a session for an empty batch and propagates other errors', async () => {
    await expect(run([])).resolves.toEqual([]);

    const harness = revocation();
    harness.start();
    const pat = seedCredential('pat', 1);
    const forced = new Error('not an identity-store failure');
    failureHook.permanent = () => {
      throw forced;
    };
    await expect(run([pat.leak])).rejects.toBe(forced);
  });
});
