import { and, getTableName, sql, Table, type SQL } from 'drizzle-orm';
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advisoryHashLockSql,
  advisoryLockNamespaces,
  advisoryLockSql,
  advisoryTryLockSharedSql,
  issuanceLockSql,
} from '../../src/db/advisory-locks';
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
  authorityFenced: false,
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
  state.authorityFenced = false;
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

const isAliasSymbol = (Table as unknown as { Symbol: { IsAlias: symbol } }).Symbol.IsAlias;

function lockOfName(table: unknown): string {
  const config = getTableConfig(table as never);
  if ((table as Record<symbol, unknown>)[isAliasSymbol] === true) return config.name;
  return config.schema === undefined ? config.name : `${config.schema}.${config.name}`;
}

function selectBuilder(fields: Record<string, unknown>) {
  const tables: string[] = [];
  let condition: SQL | undefined;
  let lockMode: string | undefined;
  let lockOf: string | undefined;
  const builder = {
    from(table: unknown) {
      tables.push(tableName(table));
      return builder;
    },
    innerJoin(table: unknown, onCondition?: SQL) {
      tables.push(tableName(table));
      if (onCondition !== undefined)
        condition = condition === undefined ? onCondition : and(condition, onCondition);
      return builder;
    },
    leftJoin(table: unknown, onCondition?: SQL) {
      tables.push(tableName(table));
      if (onCondition !== undefined)
        condition = condition === undefined ? onCondition : and(condition, onCondition);
      return builder;
    },
    where(where: SQL) {
      condition = condition === undefined ? where : and(condition, where);
      return builder;
    },
    limit() {
      return builder;
    },
    for(mode?: string, config?: { of?: unknown }) {
      lockMode = mode;
      if (config?.of !== undefined) {
        const of = Array.isArray(config.of) ? config.of : [config.of];
        lockOf = of.map(lockOfName).join(', ');
      }
      return builder;
    },
    getSQL() {
      return sql`(select 1 from ${sql.raw(tables.join(', '))} where ${condition ?? sql`true`})`;
    },
    then<Result = Row[]>(
      onFulfilled?: (value: Row[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve(resolveSelect(tables, condition, lockMode, fields, lockOf)).then(
        onFulfilled,
        onRejected
      );
    },
  };
  return builder;
}

function selectedFieldSql(fields: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [
      name,
      value !== null && typeof value === 'object' && 'queryChunks' in value
        ? dialect.sqlToQuery(value as SQL).sql
        : name,
    ])
  );
}

function resolveSelect(
  tables: string[],
  condition: SQL | undefined,
  lockMode: string | undefined,
  fields: Record<string, unknown>,
  lockOf?: string
): Row[] {
  const compiled = dialect.sqlToQuery(condition ?? sql`true`);
  const fieldSql = selectedFieldSql(fields);
  const table = tables[0] ?? '';
  const fieldText = Object.values(fieldSql).join(', ');
  state.queries.push({
    kind: 'select',
    table,
    sqlText: `${fieldText} where ${compiled.sql}${lockMode === undefined ? '' : ` for ${lockMode}${lockOf === undefined ? '' : ` of ${lockOf}`}`}`,
  });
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
    const fenced =
      (fieldSql.fenced?.includes('authority_holds') ||
        fieldSql.fenced?.includes('subject_operations')) &&
      state.authorityFenced;
    const revoked =
      fieldSql.revoked?.includes('worktree_runtime_grant_revocations') === true &&
      state.worktreeRetired;
    const retired =
      fieldSql.retired?.includes('workspace_sidebar_grant_revocations') === true &&
      state.sidebarRetired;
    if (tables.includes('worktree_runtime_grants')) {
      const row = state.worktreeStored;
      if (row === undefined) return [];
      return [
        {
          ...row,
          admissionMatches: worktreeAdmissionMatches(row),
          ssoConnectionId: browser.ssoConnectionId,
          ssoOrganizationId: browser.ssoOrganizationId,
          revoked,
          fenced,
        },
      ];
    }
    if (tables.includes('workspace_sidebar_grants')) {
      const row = state.sidebarStored;
      if (row === undefined) return [];
      return [
        {
          ...row,
          admissionMatches: sidebarAdmissionMatches(row),
          ssoConnectionId: browser.ssoConnectionId,
          ssoOrganizationId: browser.ssoOrganizationId,
          retired,
          revoked,
          fenced,
        },
      ];
    }
    return [
      {
        deadline: browser.deadline,
        qualifies: state.timingQualifies,
        ssoConnectionId: browser.ssoConnectionId,
        ssoOrganizationId: browser.ssoOrganizationId,
        revoked,
        fenced,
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
    if (
      compiled.sql.toLowerCase().includes('as fenced') &&
      compiled.sql.includes('worktree_runtime_grant_revocations')
    )
      return { rows: [{ revoked: state.worktreeRetired, fenced: state.authorityFenced }] };
    if (compiled.sql.toLowerCase().includes('as fenced'))
      return { rows: [{ fenced: state.authorityFenced }] };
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

  it('takes the shared subject lock before the exclusive grant lock and reads rows FOR SHARE', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { destination, input } = worktreeFixture();
    state.worktreeStored = {
      browser_session_id: source.id,
      accountId: ownerId,
      orgId: null,
      subjectIssuedAt: source.issuedAt.toISOString(),
      subjectKid: source.kid,
      destination,
      live: true,
      issued_at: 1000,
      deadline: 5000,
    };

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
    const locks = state.queries.filter(
      query => query.kind === 'execute' && query.sqlText.includes('worktree_runtime_grant:')
    );
    expect(locks).toHaveLength(1);
    const lockText = locks[0]!.sqlText;
    const subjectAt = lockText.indexOf(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'"
    );
    const grantAt = lockText.indexOf(
      "pg_advisory_xact_lock(hashtextextended('worktree_runtime_grant:'"
    );
    expect(subjectAt).toBeGreaterThanOrEqual(0);
    expect(grantAt).toBeGreaterThan(subjectAt);

    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'worktree_runtime_grants'
    );
    expect(rowSelect?.sqlText).toContain('for share');
    expect(rowSelect?.sqlText).not.toContain('for update');
    expect(rowSelect?.sqlText).not.toContain('of uts.');

    const probe = state.queries.find(query =>
      query.sqlText.includes('worktree_runtime_grant_revocations')
    );
    const probeIndex = state.queries.indexOf(probe!);
    const lockIndex = state.queries.findIndex(
      query => query.kind === 'execute' && query.sqlText.includes('worktree_runtime_grant:')
    );
    expect(probe?.sqlText).toContain('authority_holds');
    expect(probeIndex).toBeGreaterThan(lockIndex);
    expect(probe?.table).not.toBe('worktree_runtime_grant_revocations');
  });

  it('uses shared subject and grant locks for a worktree renewal', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { destination, input } = worktreeFixture();
    state.worktreeStored = {
      browser_session_id: source.id,
      accountId: ownerId,
      orgId: null,
      subjectIssuedAt: source.issuedAt.toISOString(),
      subjectKid: source.kid,
      destination,
      live: true,
      issued_at: 1000,
      deadline: 5000,
    };

    const result = await worktreeGrant(
      store,
      environment,
      { action: 'renew', binding: input.binding },
      destination,
      null,
      null
    );

    expect(result).not.toBeNull();
    const lock = state.queries.find(
      query => query.kind === 'execute' && query.sqlText.includes('worktree_runtime_grant:')
    );
    expect(lock?.sqlText).toContain("pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'");
    expect(lock?.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('worktree_runtime_grant:'"
    );
    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'worktree_runtime_grants'
    );
    expect(rowSelect?.sqlText).toContain('for share');
    expect(rowSelect?.sqlText).not.toContain('for update');
    expect(rowSelect?.sqlText).toContain('for share of worktree_runtime_grants');
    expect(rowSelect?.sqlText).not.toContain('of uts.');
  });

  it('returns null for a retired renewal even when the authority fence would also reject', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.worktreeRetired = true;
    state.authorityFenced = true;
    const { destination, input } = worktreeFixture();

    await expect(
      worktreeGrant(
        store,
        environment,
        { action: 'renew', binding: input.binding },
        destination,
        null,
        null
      )
    ).resolves.toBeNull();
    const probe = state.queries.find(query =>
      query.sqlText.includes('worktree_runtime_grant_revocations')
    );
    expect(probe?.sqlText).toContain('authority_holds');
    const lockIndex = state.queries.findIndex(
      query => query.kind === 'execute' && query.sqlText.includes('worktree_runtime_grant:')
    );
    expect(state.queries.indexOf(probe!)).toBeGreaterThan(lockIndex);
  });

  it('returns null for an existing tombstone before applying a rejecting authority fence', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.worktreeRetired = true;
    state.authorityFenced = true;
    const { destination, input } = worktreeFixture();

    await expect(
      worktreeGrant(store, environment, input, destination, source, null, undefined)
    ).resolves.toBeNull();
  });

  it.each([
    { name: 'exact', sid: (grantId: string) => grantId },
    { name: 'uppercase', sid: (grantId: string) => grantId.toUpperCase() },
  ])(
    'refuses a worktree grant issue whose admission sid matches grantId ($name) without persisting or auditing',
    async ({ sid }) => {
      const { destination, input } = worktreeFixture();
      const source = { id: sid(destination.grantId), issuedAt, kid };
      state.source = source;
      state.browserRow = browserRow();

      const result = await worktreeGrant(
        store,
        environment,
        input,
        destination,
        source,
        null,
        undefined
      );

      expect(result).toBeNull();
      expect(state.worktreeStored).toBeUndefined();
      expect(countQueries('insert', 'worktree_runtime_grants')).toBe(0);
      expect(
        state.queries.some(
          query => query.kind === 'execute' && query.sqlText.includes('audit_events')
        )
      ).toBe(false);
    }
  );

  it.each([
    { name: 'exact', sid: (grantId: string) => grantId },
    { name: 'uppercase', sid: (grantId: string) => grantId.toUpperCase() },
  ])(
    'refuses a worktree grant renew whose stored browser session matches grantId ($name) without auditing',
    async ({ sid }) => {
      const { destination, input } = worktreeFixture();
      const source = { id: sid(destination.grantId), issuedAt, kid };
      state.source = source;
      state.browserRow = browserRow();
      state.worktreeStored = {
        browser_session_id: source.id,
        accountId: ownerId,
        orgId: null,
        subjectIssuedAt: issuedAt.toISOString(),
        subjectKid: kid,
        destination,
        live: true,
        issued_at: 1000,
        deadline: 5000,
      };

      const result = await worktreeGrant(
        store,
        environment,
        { action: 'renew', binding: input.binding },
        destination,
        null,
        null
      );

      expect(result).toBeNull();
      expect(
        state.queries.some(
          query => query.kind === 'execute' && query.sqlText.includes('audit_events')
        )
      ).toBe(false);
    }
  );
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

  it('refuses a fresh registration whose post-write revalidation loses the browser session', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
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
    expect(state.browserDeadlineCalls).toBe(2);
  });

  it('refuses a renewal whose post-write revalidation loses the browser session', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.browserRowCalls = 1;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({
      subjectIssuedAt: new Date(issuedAt.getTime() - 60_000).toISOString(),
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
    expect(state.sidebarUpdateCalls).toBe(1);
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

  it('folds distinct proofKid revocation checks into the deadline query under shared verify locks', async () => {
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
    const deadline = state.queries.find(
      query => query.kind === 'select' && query.sqlText.includes('runtime_delegation_revoked_keys')
    );
    expect(deadline).toBeDefined();
    expect(
      deadline!.sqlText.match(/from\s+(?:"uts"\.)?"?runtime_delegation_revoked_keys"?/g)
    ).toHaveLength(1);
    const lock = state.queries.find(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    expect(lock?.sqlText).toContain("pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'");
    expect(lock?.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('workspace_sidebar_grant:'"
    );
    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    expect(rowSelect?.sqlText).toContain('for share of workspace_sidebar_grants');
  });

  it('keeps one revoked-key predicate when the proof key matches the subject key', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'verify', parent, operation: { type: 'list' }, proof: 'proof' },
        undefined,
        null,
        kid,
        Math.floor(issuedAt.getTime() / 1000) + 30
      )
    ).not.toBeNull();
    const deadline = state.queries.find(
      query => query.kind === 'select' && query.sqlText.includes('runtime_delegation_revoked_keys')
    );
    expect(deadline).toBeDefined();
    expect(
      deadline!.sqlText.match(/from\s+(?:"uts"\.)?"?runtime_delegation_revoked_keys"?/g)
    ).toHaveLength(1);
  });

  it('serializes sidebar mutations under a shared subject lock before the exclusive grant lock', async () => {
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
    const locks = state.queries.filter(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    expect(locks).toHaveLength(1);
    const lockText = locks[0]!.sqlText;
    const subjectAt = lockText.indexOf(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'"
    );
    const grantAt = lockText.indexOf(
      "pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:'"
    );
    expect(subjectAt).toBeGreaterThanOrEqual(0);
    expect(grantAt).toBeGreaterThan(subjectAt);
  });

  it('uses shared subject and grant locks plus FOR SHARE reads for sidebar derive and status', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'derive', parent, operation: { type: 'list' } },
        undefined,
        null
      )
    ).not.toBeNull();
    const lockIndex = state.queries.findIndex(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(state.queries[lockIndex]!.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'"
    );
    expect(state.queries[lockIndex]!.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('workspace_sidebar_grant:'"
    );
    const fenceIndex = state.queries.findIndex(query => query.sqlText.includes('authority_holds'));
    expect(fenceIndex).toBeGreaterThan(lockIndex);
    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    expect(rowSelect?.sqlText).toContain('for share');
    expect(rowSelect?.sqlText).not.toContain('for update');
    expect(rowSelect?.sqlText).toContain('for share of workspace_sidebar_grants');
    expect(rowSelect?.sqlText).not.toContain('of uts.');

    state.queries.length = 0;
    expect(
      await sidebarGrant(store, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: true });
    const statusLock = state.queries.find(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    expect(statusLock?.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'"
    );
    expect(statusLock?.sqlText).toContain(
      "pg_advisory_xact_lock_shared(hashtextextended('workspace_sidebar_grant:'"
    );
    const statusSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    expect(statusSelect?.sqlText).toContain('for share');
    expect(statusSelect?.sqlText).toContain('for share of workspace_sidebar_grants');
  });

  it('returns null from a fenced status without an authority version', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.authorityFenced = true;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    expect(
      await sidebarGrant(store, environment, { action: 'status', parent }, undefined, {
        kind: 'not_member',
      })
    ).toBeNull();
    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    expect(rowSelect?.sqlText).toContain('for share of workspace_sidebar_grants');
  });

  it('enforces the authority fence before refusing a missing registration admission', async () => {
    const { parent } = sidebarFixture();

    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        undefined,
        null
      )
    ).toBeNull();

    state.queries.length = 0;
    state.authorityFenced = true;
    await expect(
      sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'admit' },
        undefined,
        null
      )
    ).rejects.toMatchObject({ name: 'IdentityStoreError' });
    const lockIndex = state.queries.findIndex(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    const fenceIndex = state.queries.findIndex(query => query.sqlText.includes('authority_holds'));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(fenceIndex).toBeGreaterThan(lockIndex);
  });

  it('revokes a live sidebar grant by ending it and writing a tombstone with no fallback select', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent });

    expect(
      await sidebarGrant(store, environment, { action: 'revoke', parent }, undefined, null)
    ).toBeNull();
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(0);
    expect(state.sidebarUpdateCalls).toBe(1);
    expect(countQueries('insert', 'workspace_sidebar_grant_revocations')).toBe(1);
    expect(state.sidebarRetired).toBe(true);
    expect((state.sidebarStored as Row).endedAt).toBe('ended-at');
    const lock = state.queries.find(
      query => query.kind === 'execute' && query.sqlText.includes('workspace_sidebar_grant:')
    );
    const lockText = lock?.sqlText ?? '';
    const subjectAt = lockText.indexOf(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:'"
    );
    const grantAt = lockText.indexOf(
      "pg_advisory_xact_lock(hashtextextended('workspace_sidebar_grant:'"
    );
    expect(subjectAt).toBeGreaterThanOrEqual(0);
    expect(grantAt).toBeGreaterThan(subjectAt);
  });

  it('tombstones a sidebar revoke with no live row without a fallback select', async () => {
    const { parent } = sidebarFixture();

    expect(
      await sidebarGrant(store, environment, { action: 'revoke', parent }, undefined, null)
    ).toBeNull();
    expect(countQueries('select', 'workspace_sidebar_grants')).toBe(0);
    expect(countQueries('insert', 'workspace_sidebar_grant_revocations')).toBe(1);
    expect(state.sidebarRetired).toBe(true);
  });

  it('refuses status, derive, and verify from the tombstone table without relying on ended_at', async () => {
    const source = { id: crypto.randomUUID(), issuedAt, kid };
    state.source = source;
    state.browserRow = browserRow();
    state.sidebarRetired = true;
    const { parent } = sidebarFixture();
    state.sidebarStored = sidebarStored({ parent, endedAt: null });

    expect(
      await sidebarGrant(store, environment, { action: 'status', parent }, undefined, null)
    ).toEqual({ allowed: false });
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'derive', parent, operation: { type: 'list' } },
        undefined,
        null
      )
    ).toBeNull();
    expect(
      await sidebarGrant(
        store,
        environment,
        { action: 'verify', parent, operation: { type: 'list' }, proof: 'proof' },
        undefined,
        null,
        kid,
        Math.floor(issuedAt.getTime() / 1000) + 30
      )
    ).toBeNull();
    const rowSelect = state.queries.find(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    expect(rowSelect?.sqlText).toContain('workspace_sidebar_grant_revocations');
  });

  it('honors personal-domain SSO mode on personal worktree and sidebar grants (observe allows with telemetry, enforce blocks)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const domainSso = {
      kind: 'ok' as const,
      appOrganizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      orgName: 'Acme',
      workosOrganizationId: 'org_workos_1',
      workosConnectionIds: ['conn_workos_1'],
      workosConnectionId: 'conn_workos_1',
      verifiedDomains: ['acme.example'],
      enforcement: 'required' as const,
    };
    try {
      const source: Source = { id: crypto.randomUUID(), issuedAt, kid };
      state.source = source;
      state.organizationId = null;
      state.browserRow = {
        deadline: new Date('2026-01-02T00:00:00.000Z'),
        ssoConnectionId: null,
        ssoOrganizationId: null,
      };
      const { destination, input } = worktreeFixture();
      const observedWorktree = await worktreeGrant(
        store,
        environment,
        input,
        destination,
        source,
        null,
        null,
        { mode: 'observe', sessionSso: null, domainSso }
      );
      expect(observedWorktree).not.toBeNull();
      expect(warn).toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'worktree_grant',
        mode: 'observe',
        hasProof: false,
      });

      warn.mockClear();
      const enforcedWorktree = await worktreeGrant(
        store,
        environment,
        { action: 'renew', binding: input.binding },
        destination,
        null,
        null,
        null,
        { mode: 'enforce', sessionSso: null, domainSso }
      );
      expect(enforcedWorktree).toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'worktree_grant',
        mode: 'enforce',
        hasProof: false,
      });

      warn.mockClear();
      const { parent } = sidebarFixture();
      const observedSidebar = await sidebarGrant(
        store,
        environment,
        { action: 'register', parent, admission: 'token' },
        source,
        null,
        undefined,
        undefined,
        null,
        { mode: 'observe', sessionSso: null, domainSso }
      );
      expect(observedSidebar).not.toBeNull();
      expect(warn).toHaveBeenCalled();
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'workspace_sidebar_grant',
        mode: 'observe',
        hasProof: false,
      });

      warn.mockClear();
      const enforcedStatus = await sidebarGrant(
        store,
        environment,
        { action: 'status', parent },
        undefined,
        null,
        undefined,
        undefined,
        null,
        { mode: 'enforce', sessionSso: null, domainSso }
      );
      expect(enforcedStatus).toEqual({ allowed: false });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'workspace_sidebar_grant',
        mode: 'enforce',
        hasProof: false,
      });
    } finally {
      warn.mockRestore();
    }
  });
});

function advisoryNamespacesInSql(directory: string): string[] {
  const namespaces = new Set<string>();
  for (const file of readdirSync(directory)) {
    if (!file.endsWith('.sql')) continue;
    const text = readFileSync(resolve(directory, file), 'utf8');
    for (const match of text.matchAll(/hashtext(?:extended)?\(\s*'([^']+)'\s*\|\|/g)) {
      namespaces.add(match[1]!);
    }
  }
  return [...namespaces].sort();
}

describe('advisory lock namespace registry', () => {
  it('keeps every PostgreSQL advisory lock prefix aligned with the canonical registry', () => {
    const utsRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const sqlNamespaces = [
      ...advisoryNamespacesInSql(resolve(utsRoot, 'migrations')),
      ...advisoryNamespacesInSql(resolve(utsRoot, 'drizzle')),
    ];
    const registry = new Set<string>(Object.values(advisoryLockNamespaces));
    expect([...new Set(sqlNamespaces)].filter(namespace => !registry.has(namespace))).toEqual([]);
    expect([...new Set(sqlNamespaces)].sort()).toEqual(
      Object.entries(advisoryLockNamespaces)
        .filter(([name]) => name !== 'issuance' && name !== 'oidcPolicy')
        .map(([, prefix]) => prefix)
        .sort()
    );
  });

  it('emits the canonical lock-key hash expressions for every mode', () => {
    expect(
      dialect.sqlToQuery(advisoryLockSql('subject', sql`subject::text`, 'exclusive')).sql
    ).toBe("pg_advisory_xact_lock(hashtextextended('uts.subject:' || subject::text, 0))");
    expect(dialect.sqlToQuery(advisoryLockSql('subject', sql`subject::text`, 'shared')).sql).toBe(
      "pg_advisory_xact_lock_shared(hashtextextended('uts.subject:' || subject::text, 0))"
    );
    expect(dialect.sqlToQuery(advisoryTryLockSharedSql('subject', sql`subject::text`)).sql).toBe(
      "pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || subject::text, 0))"
    );
    expect(dialect.sqlToQuery(advisoryHashLockSql('oidcPolicy', sql`user_id`)).sql).toBe(
      "pg_advisory_xact_lock(hashtext('oidc_policy:' || user_id))"
    );
    const issuance = dialect.sqlToQuery(issuanceLockSql('code', 'acct'));
    expect(issuance.sql).toBe('pg_advisory_xact_lock(hashtextextended($1, 0))');
    expect(issuance.params).toEqual(['uts.issuance:code:acct']);
  });
});
