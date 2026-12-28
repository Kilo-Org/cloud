import { getTableName, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { orgMembershipRevocationKey } from '@kilocode/uts-contracts';
import type { UtsDb } from '../../src/db/client';
import type * as GrantsEndModule from '../../src/grants/end';
import { grantFeedCutoff, grantFeedExpiry } from '../../src/revocation/entries';
import { syncMembershipRemoval } from '../../src/subjects/membership-removal';
import type { MembershipRemovalInput } from '../../src/subjects/store';

type Row = Record<string, unknown>;
type Query = {
  kind: 'select' | 'update' | 'delete' | 'insert' | 'execute';
  table?: string;
  text: string;
  params: unknown[];
  whereSql?: string;
  orderSql?: string;
  lockSql?: string;
};

const hoisted = vi.hoisted(() => ({
  queries: [] as Query[],
  selectResponses: new Map<string, unknown>(),
  updateQueues: new Map<string, Row[][]>(),
  deleteQueues: new Map<string, Row[][]>(),
  insertQueues: new Map<string, Row[][]>(),
  worktreeRows: [] as Row[],
  /** The first-party grants the tree revocation of a demotion ends. */
  endedGrantRows: [] as Row[],
  feedEntries: [] as unknown[],
  recordedOperations: [] as unknown[][],
  hasPersonalCredentials: false,
}));

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: async () => undefined,
  lockAccount: async () => [{ id: 'acct-1', status: 'active' }],
}));

vi.mock('../../src/subjects/held-effects', () => ({
  beginAuthorityEffect: async () => ({ kind: 'unheld' }),
  restoreHeldAccount: async () => undefined,
  settleAuthorityEffect: async () => undefined,
  rejectAuthorityEffect: (code: string) => {
    throw new Error(`rejectAuthorityEffect:${code}`);
  },
}));

vi.mock('../../src/subjects/operation-receipts', () => ({
  repeatedOperation: async () => null,
  replayCredentialOperation: async () => null,
  recordOperation: async (...args: unknown[]) => {
    hoisted.recordedOperations.push(args);
  },
}));

vi.mock('../../src/revocation/store', () => ({
  feedEntriesOfTransaction: async () => hoisted.feedEntries,
}));

vi.mock('../../src/grants/end', async importOriginal => {
  const actual = await importOriginal<typeof GrantsEndModule>();
  const drizzle = await import('drizzle-orm');
  const schema = await import('../../src/db/schema');
  const entries = await import('../../src/revocation/entries');
  return {
    ...actual,
    recordThirdPartyFamilyRevocations: async (
      tx: { execute: (query: unknown) => Promise<unknown> },
      ids: readonly string[]
    ) => {
      if (ids.length === 0) return;
      await tx.execute(drizzle.sql`
        INSERT INTO ${schema.revocations} (kind, subject_id, feed_expires_at)
        SELECT 'third_party_family', id, ${entries.grantFeedExpiry}
        FROM unnest(${drizzle.sql.param([...ids])}::text[]) AS ids(id)
        ON CONFLICT (kind, subject_id) DO NOTHING
      `);
    },
  };
});

const dialect = new PgDialect();
const ORG = '00000000-0000-0000-0000-000000000001';
const SUBJECT = 'acct-1';
const ELEVATED_SCOPE = 'git-token-service:bitbucket.code-review.pull-request';

function range(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index);
}

function tableName(table: unknown): string {
  return String(getTableName(table as never));
}

function compileWhere(condition: unknown): { sql: string; params: unknown[] } {
  if (condition === undefined || condition === null) return { sql: '', params: [] };
  try {
    const compiled = dialect.sqlToQuery(condition as never);
    return { sql: compiled.sql, params: compiled.params as unknown[] };
  } catch {
    return { sql: '', params: [] };
  }
}

function updateBuilder(table: unknown) {
  const name = tableName(table);
  let where: unknown;
  const builder = {
    set(_values: unknown) {
      return builder;
    },
    where(condition: unknown) {
      where = condition;
      return builder;
    },
    returning(_fields?: unknown) {
      return builder;
    },
    then(onFulfilled?: (rows: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      const compiled = compileWhere(where);
      hoisted.queries.push({
        kind: 'update',
        table: name,
        text: `update "uts"."${name}"${compiled.sql ? ` where ${compiled.sql}` : ''}`,
        params: compiled.params,
        whereSql: compiled.sql,
      });
      const queue = hoisted.updateQueues.get(name) ?? [];
      const rows = queue.length === 0 ? [] : (queue.shift() ?? []);
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function deleteBuilder(table: unknown) {
  const name = tableName(table);
  let where: unknown;
  const builder = {
    where(condition: unknown) {
      where = condition;
      return builder;
    },
    returning(_fields?: unknown) {
      return builder;
    },
    then(onFulfilled?: (rows: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      const compiled = compileWhere(where);
      hoisted.queries.push({
        kind: 'delete',
        table: name,
        text: `delete from "uts"."${name}"${compiled.sql ? ` where ${compiled.sql}` : ''}`,
        params: compiled.params,
        whereSql: compiled.sql,
      });
      const queue = hoisted.deleteQueues.get(name) ?? [];
      const rows = queue.length === 0 ? [] : (queue.shift() ?? []);
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function insertBuilder(table: unknown) {
  const name = tableName(table);
  const builder = {
    values(_values: unknown) {
      return builder;
    },
    onConflictDoNothing() {
      return builder;
    },
    returning(_fields?: unknown) {
      return builder;
    },
    then(onFulfilled?: (rows: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      hoisted.queries.push({
        kind: 'insert',
        table: name,
        text: `insert into "uts"."${name}"`,
        params: [],
      });
      const queue = hoisted.insertQueues.get(name) ?? [];
      const rows = queue.length === 0 ? [] : (queue.shift() ?? []);
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function selectBuilder() {
  let name = 'unknown';
  const joins: string[] = [];
  let where: unknown;
  let orderSql = '';
  let lockSql = '';
  const builder = {
    from(table: unknown) {
      name = tableName(table);
      return builder;
    },
    innerJoin(table: unknown, _condition?: unknown) {
      joins.push(tableName(table));
      return builder;
    },
    leftJoin(table: unknown, _condition?: unknown) {
      joins.push(tableName(table));
      return builder;
    },
    where(condition: unknown) {
      where = condition;
      return builder;
    },
    orderBy(...args: unknown[]) {
      orderSql = args.map(arg => dialect.sqlToQuery(sql`${arg as never}`).sql).join(', ');
      return builder;
    },
    for(mode?: unknown) {
      lockSql = `for ${String(mode)}`;
      return builder;
    },
    getSQL() {
      return sql.raw('(select 1)');
    },
    then(onFulfilled?: (rows: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      const compiled = compileWhere(where);
      const record: Query = {
        kind: 'select',
        table: name,
        text: `select from "uts"."${name}"${
          joins.length === 0 ? '' : ` join ${joins.map(join => `"uts"."${join}"`).join(', ')}`
        }${compiled.sql ? ` where ${compiled.sql}` : ''}`,
        params: compiled.params,
        whereSql: compiled.sql,
        orderSql,
        lockSql,
      };
      hoisted.queries.push(record);
      const response = hoisted.selectResponses.get(name);
      let rows: Row[] = [];
      if (typeof response === 'function') rows = (response as (query: Query) => Row[])(record);
      else if (Array.isArray(response)) rows = response as Row[];
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const tx = {
  select: () => selectBuilder(),
  update: (table: unknown) => updateBuilder(table),
  delete: (table: unknown) => deleteBuilder(table),
  insert: (table: unknown) => insertBuilder(table),
  execute: async (query: unknown) => {
    const compiled = dialect.sqlToQuery(query as never);
    const text = compiled.sql;
    hoisted.queries.push({ kind: 'execute', text, params: compiled.params as unknown[] });
    if (/insert\s+into\s+"uts"\."worktree_runtime_grant_revocations"/i.test(text))
      return { rows: hoisted.worktreeRows, rowCount: hoisted.worktreeRows.length };
    if (/insert\s+into\s+"uts"\."notices"/i.test(text)) return { rows: [], rowCount: 1 };
    if (/as present\b/i.test(text))
      return { rows: [{ present: hoisted.hasPersonalCredentials }], rowCount: 1 };
    if (/with\s+recursive\s+seeds/i.test(text) || /idle_expires_at\s*>/i.test(text))
      return { rows: hoisted.endedGrantRows, rowCount: hoisted.endedGrantRows.length };
    return { rows: [], rowCount: 0 };
  },
} as unknown as UtsDb;

function reset(): void {
  hoisted.queries.length = 0;
  hoisted.selectResponses.clear();
  hoisted.updateQueues.clear();
  hoisted.deleteQueues.clear();
  hoisted.insertQueues.clear();
  hoisted.worktreeRows = [];
  hoisted.endedGrantRows = [];
  hoisted.recordedOperations.length = 0;
  hoisted.hasPersonalCredentials = false;
  hoisted.feedEntries = [
    { kind: 'grant', id: 'feed-1', revokedBefore: null, revokedAt: 1, expiresAt: 2 },
  ];
}

function input(change: 'removed' | 'demoted'): MembershipRemovalInput {
  return {
    environment: 'development',
    workload: 'web',
    request: {
      operation_id: 'op-1',
      subject: SUBJECT,
      actor: 'user-1',
      org_id: ORG,
      change,
      notify: ['admin-1'],
      source_version: 1,
    },
  };
}

function setupRemoved(n: number) {
  reset();
  const patRows = range(n).map(i => ({ id: `pat-${i}`, hash: new Uint8Array(32).fill(i + 1) }));
  const grantRows = [
    ...range(n).map(i => ({
      id: `root-${i}`,
      accountId: SUBJECT,
      clientId: `client-root-${i}`,
      deviceSessionId: `sess-root-${i}`,
      parentGrantId: null,
      auditEnvironment: null,
      needsFeed: true,
    })),
    ...range(n).map(i => ({
      id: `widget-${i}`,
      accountId: SUBJECT,
      clientId: `client-widget-${i}`,
      deviceSessionId: `sess-widget-${i}`,
      parentGrantId: `root-${i}`,
      auditEnvironment: 'production',
      needsFeed: i % 2 === 0,
    })),
  ];
  const directFamilyRows = range(n).map(i => ({
    id: `fam-${i}`,
    accountId: SUBJECT,
    clientId: `tp-client-${i}`,
  }));
  const consentRows = range(n).map(i => ({ id: `consent-${i}` }));
  const consentFamilyRows = range(n).map(i => ({ id: `cfam-${i}` }));
  hoisted.updateQueues.set('personal_access_tokens', [patRows]);
  hoisted.updateQueues.set('refresh_grants', [grantRows]);
  hoisted.updateQueues.set('device_sessions', [[]]);
  hoisted.updateQueues.set('third_party_grant_families', [directFamilyRows, consentFamilyRows]);
  hoisted.updateQueues.set('third_party_consents', [consentRows]);
  hoisted.updateQueues.set('ci_trust_policies', [range(n).map(i => ({ id: `pol-${i}` }))]);
  hoisted.updateQueues.set('workflow_grants', [range(n).map(i => ({ id: `wf-${i}` }))]);
  hoisted.updateQueues.set('session_ingest_runtime_parents', [
    range(n).map(i => ({ id: `parent-${i}` })),
  ]);
  hoisted.updateQueues.set('workspace_sidebar_grants', [range(n).map(i => ({ id: `side-${i}` }))]);
  hoisted.updateQueues.set('org_bot_keys', [
    range(n).map(i => ({
      id: `key-${i}`,
      org: ORG,
      tokenHash: new Uint8Array(32).fill(i + 1),
      stopsAt: '2026-12-26T00:00:00Z',
    })),
  ]);
  hoisted.updateQueues.set('bot_runtime_delegations', [range(n).map(i => ({ id: `botdel-${i}` }))]);
  hoisted.updateQueues.set('sandbox_grants', [range(n).map(i => ({ id: `sand-${i}` }))]);
  hoisted.deleteQueues.set('runtime_delegations', [range(n).map(i => ({ id: `lease-${i}` }))]);
  hoisted.selectResponses.set('third_party_grant_families', (query: Query) =>
    query.text.includes('consent_id') ? consentFamilyRows : directFamilyRows
  );
  hoisted.selectResponses.set('third_party_consents', consentRows);
  hoisted.selectResponses.set('refresh_grants', grantRows);
  hoisted.selectResponses.set(
    'workspace_sidebar_grants',
    range(n).map(i => ({ id: `side-${n - i - 1}` }))
  );
  hoisted.selectResponses.set(
    'workflow_grants',
    range(n).map(i => ({ id: `wf-${i}`, scopes: ['kilo-api:profile.read'] }))
  );
  hoisted.selectResponses.set(
    'worktree_runtime_grants',
    range(n).map(i => ({ id: `wt-${i}`, binding: { index: i } }))
  );
  hoisted.insertQueues.set('worktree_runtime_grant_revocations', [
    range(n).map(i => ({ id: `wt-${i}` })),
  ]);
  hoisted.worktreeRows = range(n).map(i => ({ id: `wt-${i}` }));
}

function setupDemoted(n: number, elevated: number) {
  reset();
  const workflowRows = range(n).map(i => ({
    id: `wf-${i}`,
    scopes: i < elevated ? [ELEVATED_SCOPE] : ['kilo-api:profile.read'],
  }));
  const elevatedRows = workflowRows
    .filter(row => row.scopes.includes(ELEVATED_SCOPE))
    .map(row => ({ id: row.id }));
  hoisted.selectResponses.set('workflow_grants', workflowRows);
  hoisted.updateQueues.set('workflow_grants', [elevatedRows]);
  hoisted.updateQueues.set('org_bot_keys', [
    range(n).map(i => ({
      id: `key-${i}`,
      org: ORG,
      tokenHash: new Uint8Array(32).fill(i + 1),
      stopsAt: '2026-12-26T00:00:00Z',
    })),
  ]);
  hoisted.updateQueues.set('sandbox_grants', [range(n).map(i => ({ id: `sand-${i}` }))]);
  return { workflowRows, elevatedRows };
}

function auditEvents() {
  const events: { type: string; envelope: Row; attributes: Row }[] = [];
  for (const query of hoisted.queries) {
    if (query.kind !== 'execute' || !/insert\s+into\s+"uts"\."audit_events"/i.test(query.text))
      continue;
    for (let index = 0; index + 3 < query.params.length; index += 4) {
      const envelope = JSON.parse(String(query.params[index + 3])) as Row;
      events.push({
        type: String(query.params[index + 1]),
        envelope,
        attributes: (envelope.data as Row).attributes as Row,
      });
    }
  }
  return events;
}

function isFeedWrite(query: Query): boolean {
  if (query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text))
    return true;
  if (
    query.kind === 'execute' &&
    /insert\s+into\s+"uts"\."worktree_runtime_grant_revocations"/i.test(query.text)
  )
    return true;
  if (query.kind === 'insert' && query.table === 'worktree_runtime_grant_revocations') return true;
  return (
    query.kind === 'update' &&
    (query.table === 'sandbox_grants' || query.table === 'bot_runtime_delegations')
  );
}

beforeEach(reset);

describe('syncMembershipRemoval', () => {
  it('keeps the SQL statement count independent of the number of revoked rows', async () => {
    setupRemoved(1);
    await syncMembershipRemoval(tx, input('removed'));
    const one = hoisted.queries.length;

    setupRemoved(5);
    await syncMembershipRemoval(tx, input('removed'));
    const five = hoisted.queries.length;

    expect(five).toBe(one);
  });

  it('defers every revocation-feed write until non-feed updates and audits complete', async () => {
    setupRemoved(2);
    await syncMembershipRemoval(tx, input('removed'));

    const firstFeed = hoisted.queries.findIndex(isFeedWrite);
    expect(firstFeed).toBeGreaterThan(-1);
    const beforeFeed = hoisted.queries.slice(0, firstFeed);
    const updatedTables = beforeFeed
      .filter(query => query.kind === 'update')
      .map(query => query.table);
    expect(updatedTables).toEqual(
      expect.arrayContaining([
        'personal_access_tokens',
        'refresh_grants',
        'device_sessions',
        'third_party_grant_families',
        'third_party_consents',
        'ci_trust_policies',
        'workflow_grants',
        'session_ingest_runtime_parents',
        'workspace_sidebar_grants',
        'org_bot_keys',
      ])
    );
    expect(
      beforeFeed.some(query => query.kind === 'delete' && query.table === 'runtime_delegations')
    ).toBe(true);
    expect(
      beforeFeed.some(
        query => query.kind === 'execute' && /insert\s+into\s+"uts"\."notices"/i.test(query.text)
      )
    ).toBe(true);

    const auditedTypes = new Set(
      beforeFeed.flatMap(query =>
        query.params.filter(
          (param): param is string => typeof param === 'string' && param.startsWith('ai.kilo.uts.')
        )
      )
    );
    for (const type of [
      'ai.kilo.uts.pat.revoked',
      'ai.kilo.uts.grant.revoked',
      'ai.kilo.uts.workflow_grant.revoked',
      'ai.kilo.uts.bot_key.flagged',
    ])
      expect(auditedTypes.has(type)).toBe(true);
  });

  it('writes explicit deferred revocation feed entries in one combined INSERT', async () => {
    setupRemoved(2);
    await syncMembershipRemoval(tx, input('removed'));

    const revocationsWrites = hoisted.queries.filter(
      query => query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text)
    );
    const combined = revocationsWrites.filter(query => /'pat'/i.test(query.text));
    expect(combined).toHaveLength(1);
    const { text } = combined[0]!;
    expect(text).toMatch(
      /select 'pat'::uts\.revocation_kind, id, now\(\) \+ interval '15 minutes'/i
    );
    expect(text).toMatch(
      /select 'grant'::uts\.revocation_kind, id, now\(\) \+ interval '20 minutes'/i
    );
    expect(text).toMatch(
      /select 'workflow_grant'::uts\.revocation_kind, id, now\(\) \+ interval '20 minutes'/i
    );
    expect(text).toMatch(
      /select 'runtime_lease'::uts\.revocation_kind, id, now\(\) \+ interval '20 minutes'/i
    );
    expect((text.match(/union all/gi) ?? []).length).toBe(3);
    expect(text).toMatch(/on conflict \(kind, subject_id\) do nothing/i);
    expect(
      revocationsWrites.filter(
        query => query !== combined[0] && !/'third_party_family'/i.test(query.text)
      )
    ).toEqual([]);

    setupDemoted(2, 1);
    await syncMembershipRemoval(tx, input('demoted'));
    const demotedWrite = hoisted.queries.find(
      query => query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text)
    );
    expect(demotedWrite?.text).toMatch(/select 'workflow_grant'/i);
    expect(demotedWrite?.text).not.toMatch(/union all|'pat'|'grant'|'runtime_lease'/i);
  });

  it('locks active org grants in parent-before-child order before the bulk update', async () => {
    setupRemoved(2);
    await syncMembershipRemoval(tx, input('removed'));

    const lockIndex = hoisted.queries.findIndex(
      query => query.kind === 'select' && query.table === 'refresh_grants'
    );
    const updateIndex = hoisted.queries.findIndex(
      query => query.kind === 'update' && query.table === 'refresh_grants'
    );
    expect(lockIndex).toBeGreaterThan(-1);
    expect(updateIndex).toBeGreaterThan(lockIndex);
    const lock = hoisted.queries[lockIndex];
    expect(lock?.lockSql).toBe('for update');
    expect(lock?.orderSql).toMatch(/parent_grant_id"\s+nulls first/i);
    expect(lock?.orderSql).toMatch(/"id"$/);
    const update = hoisted.queries[updateIndex];
    expect(update?.whereSql).toMatch(/id"\s+in/i);
    expect(update?.params).toEqual(expect.arrayContaining(['root-0', 'widget-0']));
  });

  it('retires worktree grants in one INSERT ... SELECT and matches the automation-source index predicate', async () => {
    setupRemoved(2);
    await syncMembershipRemoval(tx, input('removed'));

    const worktreeInsert = hoisted.queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."worktree_runtime_grant_revocations"/i.test(query.text)
    );
    expect(worktreeInsert).toBeDefined();
    expect(worktreeInsert?.text).toMatch(
      /select\s+id,\s*binding\s+from\s+"uts"\."worktree_runtime_grants"/i
    );
    expect(worktreeInsert?.text).toMatch(/on conflict do nothing/i);
    expect(worktreeInsert?.text).toMatch(/returning/i);
    expect(
      hoisted.queries.some(
        query => query.kind === 'select' && query.table === 'worktree_runtime_grants'
      )
    ).toBe(false);

    const botUpdate = hoisted.queries.find(
      query => query.kind === 'update' && query.table === 'bot_runtime_delegations'
    );
    expect(botUpdate).toBeDefined();
    expect(botUpdate?.whereSql).toMatch(/automation_source/i);
    expect(botUpdate?.whereSql).toMatch(/is not null/i);
  });

  it('locks removed sidebar grants in id order before updating rows and tombstoning them', async () => {
    setupRemoved(3);
    await syncMembershipRemoval(tx, input('removed'));

    const sidebarSelectIndex = hoisted.queries.findIndex(
      query => query.kind === 'select' && query.table === 'workspace_sidebar_grants'
    );
    const sidebarLockIndex = hoisted.queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /pg_advisory_xact_lock\(hashtextextended\('workspace_sidebar_grant:'/i.test(query.text)
    );
    const sidebarUpdateIndex = hoisted.queries.findIndex(
      query => query.kind === 'update' && query.table === 'workspace_sidebar_grants'
    );
    const sidebarInsertIndex = hoisted.queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."workspace_sidebar_grant_revocations"/i.test(query.text)
    );
    expect(sidebarSelectIndex).toBeGreaterThan(-1);
    expect(sidebarLockIndex).toBeGreaterThan(sidebarSelectIndex);
    expect(sidebarUpdateIndex).toBeGreaterThan(sidebarLockIndex);
    expect(sidebarInsertIndex).toBeGreaterThan(sidebarUpdateIndex);
    const lock = hoisted.queries[sidebarLockIndex];
    expect(lock?.text).toMatch(/workspace_sidebar_grant:/i);
    expect(lock?.text).toMatch(/unnest\(\$\d+::uuid\[\]\)/i);
    expect(lock?.params).toEqual([['side-0', 'side-1', 'side-2']]);
  });

  it('tombstones removed sidebar grants in one ordered INSERT ... SELECT before the feed phase', async () => {
    setupRemoved(2);
    await syncMembershipRemoval(tx, input('removed'));

    const sidebarInsertIndex = hoisted.queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."workspace_sidebar_grant_revocations"/i.test(query.text)
    );
    expect(sidebarInsertIndex).toBeGreaterThan(-1);
    const sidebarInsert = hoisted.queries[sidebarInsertIndex];
    expect(sidebarInsert?.text).toMatch(
      /select\s+id,\s*parent_binding\s+from\s+"uts"\."workspace_sidebar_grants"/i
    );
    expect(sidebarInsert?.text).toMatch(
      /where\s+(?:[a-z_]+\.)?"?account_id"?\s*=\s*\$\d+\s+and\s+(?:[a-z_]+\.)?"?org_id"?\s*=\s*\$\d+\s+and\s+ended_at\s+is\s+not\s+null/i
    );
    expect(sidebarInsert?.params).toEqual([SUBJECT, ORG]);
    expect(sidebarInsert?.text).toMatch(/order by\s+"?id"?/i);
    expect(sidebarInsert?.text).toMatch(/on conflict\s*\(id\)\s*do nothing/i);
    expect(sidebarInsertIndex).toBeLessThan(hoisted.queries.findIndex(isFeedWrite));
  });

  it('preserves widget cascade audits, exclusion from revokedGrants, counts, and receipts', async () => {
    setupRemoved(2);
    const result = await syncMembershipRemoval(tx, input('removed'));

    expect(result).toEqual({ outcome: 'applied', feedEntries: hoisted.feedEntries });
    expect(hoisted.recordedOperations).toHaveLength(1);
    expect(hoisted.recordedOperations[0][5]).toBe(hoisted.feedEntries);

    const events = auditEvents();
    const orgEvent = events.find(event => event.type === 'ai.kilo.uts.org_member.removed');
    expect(orgEvent).toBeDefined();
    expect(orgEvent?.attributes).toMatchObject({
      org: ORG,
      revokedPats: 2,
      revokedGrants: 4,
      revokedWorkflowGrants: 2,
      endedSandboxGrants: 2,
      endedRuntimeDelegations: 2,
      endedSessionIngestRuntimeParents: 2,
      flaggedKeys: 2,
      revokedConsents: 2,
      revokedCiTrustPolicies: 2,
      retiredWorktreeGrants: 2,
      endedSidebarGrants: 2,
      revokedBotRuntimeDelegations: 2,
      notified: 1,
    });

    const rootEvents = events.filter(
      event =>
        event.type === 'ai.kilo.uts.grant.revoked' &&
        String(event.attributes.grantId).startsWith('root-')
    );
    expect(rootEvents).toHaveLength(2);
    for (const event of rootEvents) {
      expect(event.envelope.source).toBe('kilo:uts:development');
      expect(event.attributes).toMatchObject({
        clientKind: 'first_party',
        org: ORG,
        reason: 'member_removed',
      });
    }

    const widgetEvents = events.filter(
      event =>
        event.type === 'ai.kilo.uts.grant.revoked' &&
        String(event.attributes.grantId).startsWith('widget-')
    );
    expect(widgetEvents).toHaveLength(2);
    for (const event of widgetEvents) {
      expect(event.envelope.source).toBe('kilo:uts:production');
      expect(event.attributes.parentGrantId).toMatch(/^root-/);
      expect(event.attributes.clientKind).toBe('first_party');
      expect(event.attributes.reason).toBe('member_removed');
    }
  });

  it('bulk-revokes elevated workflow grants on demotion with chunked audits and O(1) queries', async () => {
    setupDemoted(1, 1);
    await syncMembershipRemoval(tx, input('demoted'));
    const one = hoisted.queries.length;

    setupDemoted(205, 205);
    const result = await syncMembershipRemoval(tx, input('demoted'));
    expect(result).toEqual({ outcome: 'applied', feedEntries: hoisted.feedEntries });
    expect(hoisted.queries.length).toBe(one);

    const workflowEvents = auditEvents().filter(
      event => event.type === 'ai.kilo.uts.workflow_grant.revoked'
    );
    expect(workflowEvents.map(event => (event.attributes.grantIds as string[]).length)).toEqual([
      100, 100, 5,
    ]);
    const orgEvent = auditEvents().find(event => event.type === 'ai.kilo.uts.org_member.demoted');
    expect(orgEvent?.attributes).toMatchObject({
      revokedWorkflowGrants: 205,
      endedSandboxGrants: 205,
      flaggedKeys: 205,
    });

    const firstFeed = hoisted.queries.findIndex(isFeedWrite);
    expect(firstFeed).toBeGreaterThan(-1);
    const beforeFeed = hoisted.queries.slice(0, firstFeed);
    expect(
      beforeFeed.some(query => query.kind === 'update' && query.table === 'workflow_grants')
    ).toBe(true);
    expect(
      beforeFeed.some(query => query.kind === 'update' && query.table === 'org_bot_keys')
    ).toBe(true);
    expect(
      beforeFeed.some(
        query => query.kind === 'execute' && /insert\s+into\s+"uts"\."notices"/i.test(query.text)
      )
    ).toBe(true);
    expect(
      beforeFeed.some(query => query.params.includes('ai.kilo.uts.workflow_grant.revoked'))
    ).toBe(true);

    setupDemoted(2, 1);
    await syncMembershipRemoval(tx, input('demoted'));
    const workflowUpdate = hoisted.queries.find(
      query => query.kind === 'update' && query.table === 'workflow_grants'
    );
    expect(workflowUpdate).toBeDefined();
    expect(workflowUpdate?.params).toContain('wf-0');
    expect(workflowUpdate?.params).not.toContain('wf-1');
  });

  it('revokes elevated work-source grants (webhook_bot, security_actor, root, derived) on demotion while keeping parentless session grants', async () => {
    reset();
    const rows = [
      {
        id: 'ws-webhook',
        scopes: ['cloud-agent-next:webhook.org-bot.execute'],
        principal: 'webhook_bot',
        kind: 'installation',
        parentGrantId: null,
      },
      {
        id: 'ws-security',
        scopes: ['cloud-agent-next:security-analysis.control'],
        principal: 'security_actor',
        kind: 'installation',
        parentGrantId: null,
      },
      {
        id: 'ws-root',
        scopes: ['cloud-agent-next:review-session.start'],
        principal: 'session',
        kind: 'root',
        parentGrantId: null,
      },
      {
        id: 'ws-derived',
        scopes: ['cloud-agent-next:review-session.start'],
        principal: 'session',
        kind: 'installation',
        parentGrantId: 'ws-root',
      },
      {
        id: 'ws-session-plain',
        scopes: ['kilo-gateway:slack.inference'],
        principal: 'session',
        kind: 'installation',
        parentGrantId: null,
      },
    ];
    hoisted.selectResponses.set('workflow_grants', rows);
    hoisted.updateQueues.set('workflow_grants', [
      [{ id: 'ws-webhook' }, { id: 'ws-security' }, { id: 'ws-root' }, { id: 'ws-derived' }],
    ]);
    hoisted.updateQueues.set('org_bot_keys', [[]]);
    hoisted.updateQueues.set('sandbox_grants', [[]]);

    await syncMembershipRemoval(tx, input('demoted'));

    const workflowUpdate = hoisted.queries.find(
      query => query.kind === 'update' && query.table === 'workflow_grants'
    );
    expect(workflowUpdate?.params).toEqual(
      expect.arrayContaining(['ws-webhook', 'ws-security', 'ws-root', 'ws-derived'])
    );
    expect(workflowUpdate?.params).not.toContain('ws-session-plain');
  });

  it('ends the first-party and third-party grants a demoted member cannot hold, and no others', async () => {
    hoisted.selectResponses.set('refresh_grants', [
      { id: 'grant-elevated', clientId: 'kilo-cli', scopes: [ELEVATED_SCOPE] },
      { id: 'grant-plain', clientId: 'kilo-cli', scopes: ['kilo-api:profile.read'] },
    ]);
    hoisted.endedGrantRows = [
      {
        id: 'grant-elevated',
        parent_grant_id: null,
        account_id: SUBJECT,
        client_id: 'kilo-cli',
        audit_environment: null,
        device_session_id: 'device-1',
        matched: true,
        session_amr: [],
      },
    ];
    hoisted.selectResponses.set('third_party_grant_families', [
      { id: 'family-elevated', scopes: [ELEVATED_SCOPE], serviceAccountId: null },
      { id: 'family-delegated', scopes: ['kilo-api:profile.read'], serviceAccountId: 'bot-sa-1' },
      { id: 'family-plain', scopes: ['kilo-api:profile.read'], serviceAccountId: null },
    ]);
    hoisted.updateQueues.set('third_party_grant_families', [
      [
        { id: 'family-elevated', clientId: 'client-1' },
        { id: 'family-delegated', clientId: 'client-1' },
      ],
    ]);

    await syncMembershipRemoval(tx, input('demoted'));

    const grantUpdate = hoisted.queries.find(query => /with\s+recursive\s+seeds/i.test(query.text));
    expect(grantUpdate?.params).toContain('grant-elevated');
    expect(grantUpdate?.params).not.toContain('grant-plain');
    const familyUpdate = hoisted.queries.find(
      query => query.kind === 'update' && query.table === 'third_party_grant_families'
    );
    expect(familyUpdate?.params).toEqual(['family-elevated', 'family-delegated']);

    const feedWrites = hoisted.queries.filter(
      query => query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text)
    );
    expect(feedWrites.some(query => /'grant'::uts/i.test(query.text))).toBe(true);
    expect(feedWrites.some(query => /'third_party_family'/i.test(query.text))).toBe(true);
    const events = auditEvents();
    expect(
      events
        .filter(event => event.type === 'ai.kilo.uts.grant.revoked')
        .map(event => event.attributes.grantId)
    ).toEqual(['grant-elevated', 'family-elevated', 'family-delegated']);
    expect(events.at(-1)?.attributes).toMatchObject({ revokedGrants: 3 });
  });

  it('ends the security workflow grants that recently minted a token for the removed member', async () => {
    hoisted.selectResponses.set('workflow_grants', (query: Query) =>
      query.text.includes('audit_events') ? [{ id: 'wf-security' }] : []
    );
    hoisted.updateQueues.set('workflow_grants', [
      [],
      [{ id: 'wf-security', accountId: 'acct-authorizer' }],
    ]);

    await syncMembershipRemoval(tx, input('removed'));

    const lookup = hoisted.queries.find(
      query => query.table === 'workflow_grants' && query.text.includes('audit_events')
    );
    expect(lookup?.params).toEqual(expect.arrayContaining(['security_actor', ORG, SUBJECT]));
    // 300 seconds of token life, and 60 of verifier clock skew at each end.
    expect(lookup?.params).toContain(420);
    const feedWrite = hoisted.queries.find(query => /'workflow_grant'::uts/i.test(query.text));
    expect(feedWrite?.params).toContainEqual(['wf-security']);
    // The revocation trigger looks the audit row up by the grant's own account.
    const audit = hoisted.queries.find(query =>
      query.params.includes('ai.kilo.uts.workflow_grant.revoked')
    );
    expect(audit?.params).toContain('acct-authorizer');
    expect(auditEvents().at(-1)?.attributes).toMatchObject({ revokedWorkflowGrants: 1 });
  });
});

describe('OIDC trust policies of an offboarded admin', () => {
  const policyRows = (count: number) =>
    range(count).map(i => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      org: ORG,
      name: `ci-${i}`,
      issuer: 'https://idp.example.com',
      botUserId: 'bot-sa-1',
    }));

  /** The JSON part of the notice that names the policies. */
  function noticePolicies() {
    type Details = { oidcPolicies: number; oidcPolicyIds: string[] };
    return hoisted.queries
      .filter(query => /insert\s+into\s+"uts"\."notices"/i.test(query.text))
      .flatMap(query => query.params)
      .filter(param => typeof param === 'string' && param.startsWith('{"oidcPolicies"'))
      .map(param => JSON.parse(String(param)) as Details);
  }

  it.each([
    ['removed', 'member_removed'],
    ['demoted', 'member_demoted'],
  ] as const)('audits and notifies without revoking them when %s', async (change, reason) => {
    hoisted.selectResponses.set('oidc_trust_policies', policyRows(2));
    await syncMembershipRemoval(tx, input(change));

    const events = auditEvents();
    expect(
      events
        .filter(event => event.type === 'ai.kilo.uts.oidc_policy.creator_offboarded')
        .map(event => event.attributes)
    ).toEqual(
      policyRows(2).map(({ id, ...policy }) => ({
        policyId: id,
        ...policy,
        createdBy: SUBJECT,
        reason,
      }))
    );
    expect(noticePolicies()).toEqual([
      { oidcPolicies: 2, oidcPolicyIds: policyRows(2).map(row => row.id) },
    ]);
    expect(events.at(-1)?.attributes).toMatchObject({ activeOidcPolicies: 2, notified: 1 });
    expect(hoisted.queries.some(query => query.table === 'oidc_trust_policies')).toBe(true);
    expect(
      hoisted.queries.some(
        query => query.kind === 'update' && query.table === 'oidc_trust_policies'
      )
    ).toBe(false);
  });

  it('counts every policy but bounds the ids in the notice', async () => {
    hoisted.selectResponses.set('oidc_trust_policies', policyRows(45));
    await syncMembershipRemoval(tx, input('removed'));
    const [details] = noticePolicies();
    expect(details?.oidcPolicies).toBe(45);
    expect(details?.oidcPolicyIds).toHaveLength(20);
    expect(JSON.stringify(details).length).toBeLessThan(1_500);
  });

  it('writes no notice when the member leaves nothing to review', async () => {
    await syncMembershipRemoval(tx, input('removed'));
    expect(
      hoisted.queries.some(query => /insert\s+into\s+"uts"\."notices"/i.test(query.text))
    ).toBe(false);
  });
});

describe('revocation feed grace', () => {
  it('derives feed expiry and cutoff from one 20-minute grace', () => {
    const expiry = dialect.sqlToQuery(grantFeedExpiry).sql;
    const cutoff = dialect.sqlToQuery(grantFeedCutoff).sql;
    expect(expiry).toBe("now() + interval '20 minutes'");
    expect(cutoff).toBe("now() - interval '20 minutes'");
  });
});

describe('org membership cutoff for personal credentials', () => {
  it('writes a deferred (subject, orgId) revocation cutoff when a personal grant or browser session is live', async () => {
    hoisted.hasPersonalCredentials = true;
    const result = await syncMembershipRemoval(tx, input('removed'));

    expect(result).toEqual({ outcome: 'applied', feedEntries: hoisted.feedEntries });
    const expectedKey = await orgMembershipRevocationKey(SUBJECT, ORG);
    const cutoffWriteIndex = hoisted.queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /revoked_before/i.test(query.text)
    );
    expect(cutoffWriteIndex).toBeGreaterThan(-1);
    const cutoffWrite = hoisted.queries[cutoffWriteIndex];
    expect(cutoffWrite?.params).toContain(expectedKey);
    expect(cutoffWrite?.text).toMatch(/on conflict \(kind, subject_id\) do update set/i);
    // Personal grants must never be updated/revoked by membership removal.
    expect(
      hoisted.queries.some(query => query.kind === 'update' && query.table === 'refresh_grants')
    ).toBe(false);
  });

  it('does not write an org cutoff on demotion', async () => {
    hoisted.hasPersonalCredentials = true;
    await syncMembershipRemoval(tx, input('demoted'));
    expect(
      hoisted.queries.some(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
          /revoked_before/i.test(query.text)
      )
    ).toBe(false);
  });
});
