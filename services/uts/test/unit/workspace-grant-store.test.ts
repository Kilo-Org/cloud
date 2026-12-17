import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { sidebarGrant, worktreeGrant } from '../../src/exchange/workspace-grant-store';

type Query = { kind: 'select' | 'insert' | 'update' | 'execute'; table: string; sqlText: string };
type Row = Record<string, unknown>;
type Source = { id: string; issuedAt: Date; kid: string };

const dialect = new PgDialect();
const ownerId = 'account-owner';
const kid = 'subject-kid';
const issuedAt = new Date('2026-01-01T00:00:00.000Z');

const state = {
  queries: [] as Query[],
  browserDeadlineCalls: 0,
  browserRowCalls: Number.POSITIVE_INFINITY,
  timingQualifies: true,
  browserRow: undefined as
    | { deadline: Date; ssoConnectionId: string | null; ssoOrganizationId: string | null }
    | undefined,
  worktreeStored: undefined as Row | undefined,
  worktreeRetired: false,
  sidebarStored: undefined as Row | undefined,
  sidebarRetired: false,
  sidebarUpdateCalls: 0,
  proofRevokedKid: undefined as string | undefined,
  source: undefined as Source | null | undefined,
  organizationId: null as string | null,
  rowLive: true,
  worktreeDeadline: 5000,
  sidebarDeadline: 4000,
};

function reset() {
  state.queries.length = 0;
  state.browserDeadlineCalls = 0;
  state.browserRowCalls = Number.POSITIVE_INFINITY;
  state.timingQualifies = true;
  state.browserRow = undefined;
  state.worktreeStored = undefined;
  state.worktreeRetired = false;
  state.sidebarStored = undefined;
  state.sidebarRetired = false;
  state.sidebarUpdateCalls = 0;
  state.proofRevokedKid = undefined;
  state.source = undefined;
  state.organizationId = null;
  state.rowLive = true;
  state.worktreeDeadline = 5000;
  state.sidebarDeadline = 4000;
}

function tableName(table: unknown): string {
  return String(getTableName(table as never));
}

function worktreeAdmissionMatches(row: Row): boolean {
  const source = state.source;
  if (source === null || source === undefined) return false;
  return (
    row.accountId === ownerId &&
    (row.orgId ?? null) === state.organizationId &&
    row.browser_session_id === source.id &&
    row.subjectKid === source.kid &&
    row.subjectIssuedAt === source.issuedAt.toISOString()
  );
}

function sidebarAdmissionMatches(row: Row): boolean {
  const source = state.source;
  if (source === null || source === undefined) return false;
  return (
    row.accountId === ownerId &&
    (row.orgId ?? null) === state.organizationId &&
    row.browserSessionId === source.id &&
    row.subjectKid === source.kid &&
    row.subjectIssuedAt === source.issuedAt.toISOString()
  );
}

function selectBuilder(_fields: Record<string, unknown>) {
  const tables: string[] = [];
  let condition: SQL | undefined;
  const builder = {
    from(table: unknown) {
      tables.push(tableName(table));
      return builder;
    },
    innerJoin(table: unknown) {
      tables.push(tableName(table));
      return builder;
    },
    leftJoin(table: unknown) {
      tables.push(tableName(table));
      return builder;
    },
    where(where: SQL) {
      condition = where;
      return builder;
    },
    limit() {
      return builder;
    },
    for() {
      return builder;
    },
    getSQL() {
      return sql`(select 1 from ${sql.raw(tables.join(', '))} where ${condition ?? sql`true`})`;
    },
    then<Result = Row[]>(
      onFulfilled?: (value: Row[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve(resolveSelect(tables, condition)).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function resolveSelect(tables: string[], condition: SQL | undefined): Row[] {
  const compiled = dialect.sqlToQuery(condition ?? sql`true`);
  const table = tables[0] ?? '';
  state.queries.push({ kind: 'select', table, sqlText: compiled.sql });
  if (tables.includes('browser_sessions')) {
    state.browserDeadlineCalls++;
    const browser = state.browserRow;
    if (browser === undefined || state.browserDeadlineCalls > state.browserRowCalls) return [];
    if (state.sidebarRetired && compiled.sql.includes('workspace_sidebar_grant_revocations'))
      return [];
    if (
      state.proofRevokedKid !== undefined &&
      compiled.sql.includes('runtime_delegation_revoked_keys') &&
      compiled.params.includes(state.proofRevokedKid)
    )
      return [];
    return [
      {
        deadline: browser.deadline,
        qualifies: state.timingQualifies,
        ssoConnectionId: browser.ssoConnectionId,
        ssoOrganizationId: browser.ssoOrganizationId,
      },
    ];
  }
  if (tables.includes('worktree_runtime_grants')) {
    const row = state.worktreeStored;
    return row === undefined ? [] : [{ ...row, admissionMatches: worktreeAdmissionMatches(row) }];
  }
  if (tables.includes('workspace_sidebar_grants')) {
    const row = state.sidebarStored;
    return row === undefined ? [] : [{ ...row, admissionMatches: sidebarAdmissionMatches(row) }];
  }
  if (table === 'worktree_runtime_grant_revocations')
    return state.worktreeRetired ? [{ id: 'retired' }] : [];
  if (table === 'workspace_sidebar_grant_revocations')
    return state.sidebarRetired ? [{ id: 'retired' }] : [];
  if (table === 'runtime_delegation_revoked_keys') {
    const revoked =
      state.proofRevokedKid !== undefined && compiled.params.includes(state.proofRevokedKid);
    return revoked ? [{ kid: state.proofRevokedKid }] : [];
  }
  if (tables.includes('subject_operations')) return [];
  return [];
}

function applyInsert(table: string, values: Row): Row[] {
  state.queries.push({ kind: 'insert', table, sqlText: '' });
  if (table === 'worktree_runtime_grants') {
    if (state.worktreeStored !== undefined) return [];
    const row: Row = {
      browser_session_id: values.browserSessionId,
      accountId: values.accountId,
      orgId: values.orgId ?? null,
      subjectIssuedAt: values.subjectIssuedAt,
      subjectKid: values.subjectKid,
      destination: values.destination,
      live: state.rowLive,
      issued_at: 1000,
      deadline: state.worktreeDeadline,
    };
    state.worktreeStored = row;
    return [{ ...row, admissionMatches: worktreeAdmissionMatches(row) }];
  }
  if (table === 'workspace_sidebar_grants') {
    if (state.sidebarStored !== undefined) return [];
    const row: Row = {
      browserSessionId: values.browserSessionId,
      accountId: values.accountId,
      orgId: values.orgId ?? null,
      subjectIssuedAt: values.subjectIssuedAt,
      subjectKid: values.subjectKid,
      endedAt: null,
      parent: values.parentBinding,
      live: state.rowLive,
      deadline: state.sidebarDeadline,
    };
    state.sidebarStored = row;
    return [{ ...row, admissionMatches: sidebarAdmissionMatches(row) }];
  }
  if (table === 'workspace_sidebar_grant_revocations') {
    state.sidebarRetired = true;
    return [];
  }
  if (table === 'worktree_runtime_grant_revocations') {
    state.worktreeRetired = true;
    return [];
  }
  return [];
}

function applyUpdate(table: string, values: Row): Row[] {
  state.queries.push({ kind: 'update', table, sqlText: '' });
  if (table !== 'workspace_sidebar_grants' || state.sidebarStored === undefined) return [];
  state.sidebarUpdateCalls++;
  const row = state.sidebarStored;
  if ('endedAt' in values && !('subjectKid' in values)) {
    if (row.endedAt === null) row.endedAt = 'ended-at';
    return [{ ...row, admissionMatches: sidebarAdmissionMatches(row) }];
  }
  if (row.endedAt === null && String(row.subjectIssuedAt) < String(values.subjectIssuedAt)) {
    row.browserSessionId = values.browserSessionId;
    row.subjectIssuedAt = values.subjectIssuedAt;
    row.subjectKid = values.subjectKid;
    row.live = state.rowLive;
    return [{ ...row, admissionMatches: sidebarAdmissionMatches(row) }];
  }
  return [];
}

function insertBuilder(table: string) {
  let values: Row = {};
  let returning = false;
  const builder = {
    values(input: Row) {
      values = input;
      return builder;
    },
    onConflictDoNothing() {
      return builder;
    },
    returning() {
      returning = true;
      return builder;
    },
    then<Result = Row[]>(
      onFulfilled?: (value: Row[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      const rows = applyInsert(table, values);
      const result = returning ? rows : [];
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function updateBuilder(table: string) {
  let values: Row = {};
  let returning = false;
  const builder = {
    set(input: Row) {
      values = input;
      return builder;
    },
    where() {
      return builder;
    },
    returning() {
      returning = true;
      return builder;
    },
    then<Result = Row[]>(
      onFulfilled?: (value: Row[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      const rows = applyUpdate(table, values);
      const result = returning ? rows : [];
      return Promise.resolve(result).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const tx = {
  select: (fields: Record<string, unknown>) => selectBuilder(fields),
  insert: (table: unknown) => insertBuilder(tableName(table)),
  update: (table: unknown) => updateBuilder(tableName(table)),
  execute: async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.queries.push({ kind: 'execute', table: '', sqlText: compiled.sql });
    if (compiled.sql.includes('as qualifies'))
      return { rows: [{ qualifies: state.timingQualifies }] };
    if (compiled.sql.toLowerCase().includes('as fenced')) return { rows: [{ fenced: false }] };
    if (compiled.sql.includes('pg_try_advisory_xact_lock_shared'))
      return { rows: [{ locked: true }] };
    return { rows: [] };
  },
};

const store = {
  transaction: async <Result>(work: (handle: UtsDb) => PromiseLike<Result>) =>
    await work(tx as unknown as UtsDb),
} as unknown as IdentityStore;

const workspaceId = () => `workspace_${crypto.randomUUID()}` as const;
const worktreeId = () => `worktree_${crypto.randomUUID()}` as const;
const environment = 'development';

function browserRow() {
  return {
    deadline: new Date(issuedAt.getTime() + 600_000),
    ssoConnectionId: null,
    ssoOrganizationId: null,
  };
}

function worktreeFixture() {
  const destination = {
    grantId: crypto.randomUUID(),
    destinationSessionId: workspaceId(),
    destinationKiloSessionId: 'ses_destination',
    ownerId,
    organizationId: state.organizationId,
  };
  const binding = {
    ...destination,
    sourceSessionId: workspaceId(),
    sourceKiloSessionId: 'ses_source',
    worktreeId: worktreeId(),
    operationKey: crypto.randomUUID(),
    allocationId: 'allocation',
    payer: { type: 'personal' as const, userId: ownerId },
  };
  return {
    destination,
    input: { action: 'issue' as const, admission: 'admit', binding },
  };
}

function sidebarFixture() {
  const parent = {
    grantId: crypto.randomUUID(),
    authorizationId: crypto.randomUUID(),
    workspaceSessionId: workspaceId(),
    worktreeId: worktreeId(),
    ownerId,
    organizationId: state.organizationId,
    deadline: Math.floor(issuedAt.getTime() / 1000) + 600,
  };
  return { parent };
}

function sidebarStored(overrides: Row = {}): Row {
  return {
    browserSessionId: state.source?.id,
    accountId: ownerId,
    orgId: state.organizationId,
    subjectIssuedAt: state.source?.issuedAt.toISOString(),
    subjectKid: state.source?.kid,
    endedAt: null,
    parent: { grantId: 'ignored' },
    live: true,
    deadline: state.sidebarDeadline,
    ...overrides,
  };
}

function countQueries(kind: Query['kind'], table?: string) {
  return state.queries.filter(
    query => query.kind === kind && (table === undefined || query.table === table)
  ).length;
}

beforeEach(reset);

describe('worktreeGrant query and admission optimization', () => {
  it('issues a fresh grant with no fallback select or separate timing query, then revalidates', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { destination, input } = worktreeFixture();

    const result = await worktreeGrant(
      store,
      environment,
      input,
      destination,
      source,
      null,
      undefined
    );

    expect(result).not.toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'worktree_runtime_grants')).toBe(0);
    expect(
      state.queries.some(
        query => query.kind === 'execute' && query.sqlText.includes('as qualifies')
      )
    ).toBe(false);
  });

  it('refuses an issuance whose fresh post-write revalidation loses the browser session', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { destination, input } = worktreeFixture();

    expect(
      await worktreeGrant(store, environment, input, destination, source, null, undefined)
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
  });

  it('refuses an issuance whose folded timing predicate fails', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.timingQualifies = false;
    const { destination, input } = worktreeFixture();

    expect(
      await worktreeGrant(store, environment, input, destination, source, null, undefined)
    ).toBeNull();
    expect(state.worktreeStored).toBeUndefined();
    expect(state.browserDeadlineCalls).toBe(1);
  });

  it('rechecks the stored row when a conflicting replay differs in subjectIssuedAt', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { destination, input } = worktreeFixture();
    state.worktreeStored = {
      browser_session_id: source.id,
      accountId: ownerId,
      orgId: null,
      subjectIssuedAt: new Date(issuedAt.getTime() - 60_000).toISOString(),
      destination,
      subjectKid: kid,
      live: true,
      issued_at: 1000,
      deadline: 5000,
    };

    expect(
      await worktreeGrant(store, environment, input, destination, source, null, undefined)
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'worktree_runtime_grants')).toBe(1);
  });

  it('rechecks the stored row when a conflicting replay differs in subjectKid', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { destination, input } = worktreeFixture();
    state.worktreeStored = {
      browser_session_id: source.id,
      accountId: ownerId,
      orgId: null,
      subjectIssuedAt: issuedAt.toISOString(),
      destination,
      subjectKid: 'other-kid',
      live: true,
      issued_at: 1000,
      deadline: 5000,
    };

    expect(
      await worktreeGrant(store, environment, input, destination, source, null, undefined)
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'worktree_runtime_grants')).toBe(1);
  });

  it('throws an authority error before a failing timing predicate is applied', async () => {
    const organizationId = crypto.randomUUID();
    state.organizationId = organizationId;
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.timingQualifies = false;
    const { destination, input } = worktreeFixture();

    await expect(
      worktreeGrant(
        store,
        environment,
        input,
        destination,
        source,
        { kind: 'unavailable' },
        undefined
      )
    ).rejects.toMatchObject({ name: 'IdentityStoreError' });
  });
});

describe('sidebarGrant query and admission optimization', () => {
  it('registers a fresh grant with no renewal update, fallback select, or separate timing query', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { parent } = sidebarFixture();

    const result = await sidebarGrant(
      store,
      environment,
      { action: 'register', parent, admission: 'admit' },
      source,
      null
    );

    expect(result).not.toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(state.sidebarUpdateCalls).toBe(0);
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(0);
    expect(
      state.queries.some(
        query => query.kind === 'execute' && query.sqlText.includes('as qualifies')
      )
    ).toBe(false);
  });

  it('renews a conflicting registration with a returning update and post-write revalidation', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({
      subjectIssuedAt: new Date(issuedAt.getTime() - 60_000).toISOString(),
      parent,
    });

    const result = await sidebarGrant(
      store,
      environment,
      { action: 'register', parent, admission: 'admit' },
      source,
      null
    );

    expect(result).not.toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(state.sidebarUpdateCalls).toBe(1);
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(0);
    expect((state.sidebarStored as Row).subjectIssuedAt).toBe(issuedAt.toISOString());
  });

  it('revalidates an idempotent matching replay after the write', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    const result = await sidebarGrant(
      store,
      environment,
      { action: 'register', parent, admission: 'admit' },
      source,
      null
    );

    expect(result).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(1);
  });

  it('rechecks the stored admission on a conflicting replay with a different subjectIssuedAt', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({
      subjectIssuedAt: new Date(issuedAt.getTime() + 60_000).toISOString(),
      parent,
    });

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        source,
        null
      )
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(1);
  });

  it('rechecks the stored admission on a conflicting replay with a different subjectKid', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ subjectKid: 'other-kid', parent });

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        source,
        null
      )
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(2);
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(1);
  });

  it('refuses a registration whose folded timing predicate fails', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.timingQualifies = false;
    const { parent } = sidebarFixture();

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        source,
        null
      )
    ).toBeNull();
    expect(state.sidebarStored).toBeUndefined();
    expect(state.browserDeadlineCalls).toBe(1);
  });

  it('folds the sidebar tombstone check before SSO evaluation without throwing', async () => {
    const organizationId = crypto.randomUUID();
    state.organizationId = organizationId;
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.sidebarRetired = true;
    const { parent } = sidebarFixture();

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        source,
        { kind: 'unavailable' }
      )
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(1);
  });

  it('folds distinct proofKid revocation checks into the deadline query', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.proofRevokedKid = 'proof-kid';
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'verify', parent, operation: { type: 'list' }, proof: 'proof' },
        undefined,
        null,
        'proof-kid',
        Math.floor(issuedAt.getTime() / 1000) + 30
      )
    ).toBeNull();
    expect(state.browserDeadlineCalls).toBe(1);
    expect(countQueries('select', 'runtime_delegation_revoked_keys')).toBe(0);
  });
});
