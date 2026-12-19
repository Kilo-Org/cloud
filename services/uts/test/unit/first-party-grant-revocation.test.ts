import { eq, getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { endBrowserSessionsOf } from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import { revokeFirstPartyGrants, revokeThirdPartyFamilies } from '../../src/grants/end';

type Compiled = { text: string; params: unknown[] };
type Row = Record<string, unknown>;
type BoundFilter = { column: string; value: unknown };

const dialect = new PgDialect();

function tableName(table: unknown): string {
  return String(getTableName(table as never));
}

function createFakeTx(respond: (query: Compiled) => Row[]) {
  const queries: Compiled[] = [];
  function updateBuilder(table: unknown) {
    const name = tableName(table);
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = Row[]>(
        onFulfilled?: (value: Row[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        queries.push({ text: `UPDATE ${name}`, params: [] });
        return Promise.resolve([] as Row[]).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  function selectBuilder() {
    let name = 'unknown';
    const builder = {
      from(table: unknown) {
        name = tableName(table);
        return builder;
      },
      innerJoin() {
        return builder;
      },
      where() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      then<Result = Row[]>(
        onFulfilled?: (value: Row[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        queries.push({ text: `SELECT ${name}`, params: [] });
        return Promise.resolve([] as Row[]).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  const tx = {
    update: (table: unknown) => updateBuilder(table),
    select: () => selectBuilder(),
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      const entry = { text: compiled.sql, params: compiled.params as unknown[] };
      queries.push(entry);
      return { rows: respond(entry), rowCount: 0 };
    },
  } as unknown as UtsDb;
  return { tx, queries };
}

function grantRow(overrides: Partial<Row> = {}): Row {
  return {
    id: 'grant-1',
    accountId: 'acct-1',
    clientId: 'kilo-web',
    deviceSessionId: 'session-1',
    parentGrantId: null,
    auditEnvironment: null,
    needsFeed: true,
    ...overrides,
  };
}

function boundEqualities(query: Compiled): BoundFilter[] {
  const filters: BoundFilter[] = [];
  for (const match of query.text.matchAll(/"([a-z][a-z0-9_]*)" = \$(\d+)/g)) {
    const column = match[1]!.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
    filters.push({ column, value: query.params[Number(match[2]) - 1] });
  }
  return filters;
}

function matchesFilters(row: Row, filters: BoundFilter[]): boolean {
  return filters.every(
    filter => filter.column in row && String(row[filter.column]) === String(filter.value)
  );
}

function boundArray(query: Compiled, pattern: RegExp): string[] {
  const match = query.text.match(pattern);
  const value = match ? query.params[Number(match[1]) - 1] : undefined;
  if (!Array.isArray(value)) throw new Error(`expected an array bind parameter in ${query.text}`);
  return value.map(String);
}

function parentOf(row: Row): string | null {
  const parent = row.parentGrantId;
  return parent === null || parent === undefined ? null : String(parent);
}

function depthOf(row: Row, allById: Map<string, Row>, seen = new Set<string>()): number {
  const parent = parentOf(row);
  if (parent === null) return 0;
  const id = String(row.id);
  if (seen.has(id)) return 0;
  seen.add(id);
  const parentRow = allById.get(parent);
  return parentRow === undefined ? 1 : 1 + depthOf(parentRow, allById, seen);
}

function assertPrelockShape(query: Compiled): void {
  for (const fragment of [
    'WITH RECURSIVE',
    'ancestors(id, parent_grant_id, path) AS (',
    'SELECT m.id, m.parent_grant_id, ARRAY[m.id]',
    'descendants(id, parent_grant_id, path) AS (',
    "WHERE child.status = 'active'",
    'lock_ids AS (',
    'tree(id, depth, path) AS (',
    'WHERE root.parent_grant_id IS NULL',
    'JOIN "uts"."refresh_grants" AS child ON child.parent_grant_id = tree.id',
    'ORDER BY tree.depth, g.id',
    'FOR UPDATE OF g',
  ]) {
    if (!query.text.includes(fragment)) throw new Error(`prelock query is missing: ${fragment}`);
  }
  if (!/WHERE ancestors\.parent_grant_id IS NOT NULL\s+AND/.test(query.text))
    throw new Error('prelock upward walk is missing its recursive filter');
  if (
    !/WHERE child\.status = 'active'\s+AND NOT \(child\.id = ANY\(descendants\.path\)\)/.test(
      query.text
    )
  )
    throw new Error('prelock downward walk is missing its active or cycle filter');
  if (
    !/WHERE child\.id IN \(SELECT id FROM lock_ids\)\s+AND NOT \(child\.id = ANY\(tree\.path\)\)/.test(
      query.text
    )
  )
    throw new Error('prelock depth walk is missing its lock-set or cycle filter');
}

/**
 * The production plan must compute nesting depth, include matched widgets' parents, classify
 * direct versus cascaded targets, and lock every target in one canonical `(depth, id)` order.
 */
function assertPlanLockShape(query: Compiled): void {
  for (const fragment of [
    'WITH RECURSIVE',
    'matched_roots AS (',
    'root_tree(id, depth, is_direct, path) AS (',
    'SELECT root.id, 0, true, ARRAY[root.id]',
    'SELECT child.id, tree.depth + 1, false, tree.path || child.id',
    "WHERE child.status = 'active' AND NOT (child.id = ANY(tree.path))",
    'widget_candidates AS (',
    'ancestors(start_id, id, parent_grant_id, steps, path) AS (',
    'SELECT w.id, parent.id, parent.parent_grant_id, 1, ARRAY[parent.id]',
    'SELECT a.start_id, next.id, next.parent_grant_id, a.steps + 1, a.path || next.id',
    'widget_seeds AS (',
    'COALESCE(MAX(a.steps), 0) AS depth',
    'widget_tree(id, depth, is_direct, path) AS (',
    'lock_nodes AS (',
    'bool_or(needs_update) AS needs_update',
    'bool_or(is_direct) AS is_direct',
    'SELECT parent.id, w.depth - 1 AS depth, false AS needs_update',
    "WHERE NOT l.needs_update OR g.status = 'active'",
    'locked AS (',
    'FOR UPDATE OF g',
    'FROM locked',
  ]) {
    if (!query.text.includes(fragment))
      throw new Error(`revocation lock plan is missing: ${fragment}`);
  }
  if (
    !/WHERE NOT l\.needs_update OR g\.status = 'active'\s+ORDER BY l\.depth, l\.id\s+FOR UPDATE OF g/.test(
      query.text
    )
  )
    throw new Error('revocation lock plan does not filter active targets before locking');
  if (!/root\.id = \$\d+::uuid/.test(query.text))
    throw new Error('revocation lock plan does not bind the single-grant guard');
  const lockedJoins = query.text.match(/JOIN "uts"\."refresh_grants" AS g ON g\.id = l\.id/g) ?? [];
  if (lockedJoins.length !== 1)
    throw new Error('revocation lock plan must not re-read locked rows from a stale snapshot');
}

function planRows(
  query: Compiled,
  config: { roots?: Row[]; children?: Row[]; widgets?: Row[] }
): Row[] {
  const filters = boundEqualities(query);
  const allById = new Map<string, Row>();
  for (const row of [
    ...(config.roots ?? []),
    ...(config.children ?? []),
    ...(config.widgets ?? []),
  ])
    allById.set(String(row.id), row);
  const all = [...allById.values()];

  const nodes = new Map<
    string,
    { row: Row; depth: number; needsUpdate: boolean; isDirect: boolean }
  >();
  const merge = (row: Row, depth: number, needsUpdate: boolean, isDirect: boolean) => {
    const id = String(row.id);
    const existing = nodes.get(id);
    if (existing) {
      existing.depth = Math.max(existing.depth, depth);
      existing.needsUpdate = existing.needsUpdate || needsUpdate;
      existing.isDirect = existing.isDirect || isDirect;
      return;
    }
    nodes.set(id, { row, depth, needsUpdate, isDirect });
  };
  const expandTree = (seeds: Array<{ row: Row; depth: number; isDirect: boolean }>) => {
    const queue = [...seeds];
    const seen = new Set(queue.map(seed => String(seed.row.id)));
    while (queue.length > 0) {
      const current = queue.shift()!;
      merge(current.row, current.depth, true, current.isDirect);
      for (const child of all) {
        if (parentOf(child) !== String(current.row.id)) continue;
        const childId = String(child.id);
        if (seen.has(childId)) continue;
        seen.add(childId);
        queue.push({ row: child, depth: current.depth + 1, isDirect: false });
      }
    }
  };

  const matchedRoots = (config.roots ?? []).filter(row => matchesFilters(row, filters));
  expandTree(matchedRoots.map(row => ({ row, depth: 0, isDirect: true })));

  const singleMatch = query.text.match(/root\.id = \$(\d+)::uuid/);
  const singleGrantId = singleMatch ? query.params[Number(singleMatch[1]) - 1] : null;
  const skipWidgets =
    typeof singleGrantId === 'string' && matchedRoots.some(row => String(row.id) === singleGrantId);
  if (!skipWidgets) {
    const matchedWidgets = (config.widgets ?? []).filter(
      row => matchesFilters(row, filters) && parentOf(row) !== null && !nodes.has(String(row.id))
    );
    expandTree(matchedWidgets.map(row => ({ row, depth: depthOf(row, allById), isDirect: true })));
    for (const widget of matchedWidgets) {
      const parentId = parentOf(widget);
      const parentRow = parentId === null ? undefined : allById.get(parentId);
      if (parentRow !== undefined) merge(parentRow, depthOf(widget, allById) - 1, false, false);
    }
  }

  return [...nodes.values()]
    .sort(
      (left, right) =>
        left.depth - right.depth || String(left.row.id).localeCompare(String(right.row.id))
    )
    .map(node => ({
      ...node.row,
      needsUpdate: node.needsUpdate,
      isDirect: node.isDirect,
    }));
}

function makeResponder(config: {
  roots?: Row[];
  children?: Row[];
  widgets?: Row[];
  feedIds?: string[];
}): (query: Compiled) => Row[] {
  const allById = new Map<string, Row>();
  for (const row of [
    ...(config.roots ?? []),
    ...(config.children ?? []),
    ...(config.widgets ?? []),
  ])
    allById.set(String(row.id), row);
  const all = [...allById.values()];
  const eligible =
    config.feedIds ?? all.filter(row => row.needsFeed !== false).map(row => String(row.id));
  return query => {
    const { text } = query;
    if (text.includes('lock_ids AS (')) {
      assertPrelockShape(query);
      return [];
    }
    if (text.includes('lock_nodes AS (')) {
      assertPlanLockShape(query);
      return planRows(query, config);
    }
    if (/^INSERT INTO "uts"\."(revocations|audit_events)"/.test(text)) return [];
    if (text.includes('UPDATE "uts"."refresh_grants"')) return [];
    if (
      text.includes('SELECT id FROM "uts"."refresh_grants"') &&
      text.includes('idle_expires_at')
    ) {
      const bound = new Set(boundArray(query, /WHERE id = ANY\(\$(\d+)/));
      return eligible.filter(id => bound.has(id)).map(id => ({ id }));
    }
    if (text.includes('UPDATE "uts"."device_sessions"')) return [];
    return [];
  };
}

function feedInserts(queries: Compiled[]): Compiled[] {
  return queries.filter(query => /^INSERT INTO "uts"\."revocations"/.test(query.text));
}

function auditInserts(queries: Compiled[]): Compiled[] {
  return queries.filter(query => /^INSERT INTO "uts"\."audit_events"/.test(query.text));
}

function jsonObjects(query: Compiled): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const value of query.params) {
    if (typeof value !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
        objects.push(parsed as Record<string, unknown>);
    } catch {
      // Not JSON.
    }
  }
  return objects;
}

describe('bulk first-party grant revocation', () => {
  it('issues a constant statement count and one deferred feed insert', async () => {
    const run = async (count: number) => {
      const roots = Array.from({ length: count }, (_, index) =>
        grantRow({
          id: `root-${index}`,
          deviceSessionId: `session-${index}`,
        })
      );
      const { tx, queries } = createFakeTx(makeResponder({ roots }));
      const ended = await endBrowserSessionsOf(tx, 'acct-1', 'sign_out', 'credential');
      return { ended, queries };
    };

    const small = await run(2);
    const large = await run(5);

    expect(small.ended).toBe(2);
    expect(large.ended).toBe(5);
    expect(large.queries).toHaveLength(small.queries.length);

    const inserts = feedInserts(large.queries);
    expect(inserts).toHaveLength(1);
    expect(large.queries.at(-1)).toBe(inserts[0]);
    for (const id of ['root-0', 'root-1', 'root-2', 'root-3', 'root-4'])
      expect(JSON.stringify(inserts[0]?.params)).toContain(id);
  });

  it('locks roots, plans in canonical depth order, updates, audits, closes, then writes the feed', async () => {
    const root = grantRow({ id: 'root-1', clientId: 'kilo-mobile', needsFeed: true });
    const child = grantRow({
      id: 'widget-child',
      clientId: 'kilo-mobile',
      parentGrantId: 'root-1',
      auditEnvironment: 'development',
      deviceSessionId: root.deviceSessionId,
      needsFeed: true,
    });
    const standalone = grantRow({
      id: 'widget-standalone',
      clientId: 'kilo-mobile',
      parentGrantId: 'root-2',
      auditEnvironment: 'development',
      deviceSessionId: root.deviceSessionId,
      needsFeed: true,
    });
    const { tx, queries } = createFakeTx(
      makeResponder({ roots: [root], children: [child], widgets: [standalone] })
    );

    const result = await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, 'acct-1'),
      'member_removed',
      'credential'
    );

    expect(result.direct.map(row => row.id)).toEqual(['root-1', 'widget-standalone']);
    expect(result.cascaded.map(row => row.id)).toEqual(['widget-child']);

    const prelockIndex = queries.findIndex(query => query.text.includes('lock_ids AS ('));
    const planIndex = queries.findIndex(query => query.text.includes('lock_nodes AS ('));
    const updateIndex = queries.findIndex(query =>
      query.text.includes('UPDATE "uts"."refresh_grants"')
    );
    const auditIndex = queries.findIndex(query =>
      /^INSERT INTO "uts"\."audit_events"/.test(query.text)
    );
    const deviceIndex = queries.findIndex(query =>
      query.text.includes('UPDATE "uts"."device_sessions"')
    );
    const feedIndex = queries.findIndex(query =>
      /^INSERT INTO "uts"\."revocations"/.test(query.text)
    );

    for (const index of [prelockIndex, planIndex, updateIndex, auditIndex, deviceIndex, feedIndex])
      expect(index).toBeGreaterThanOrEqual(0);
    expect(prelockIndex).toBeLessThan(planIndex);
    expect(planIndex).toBeLessThan(updateIndex);
    expect(updateIndex).toBeLessThan(auditIndex);
    expect(auditIndex).toBeLessThan(deviceIndex);
    expect(deviceIndex).toBeLessThan(feedIndex);

    assertPrelockShape(queries[prelockIndex] as Compiled);
    assertPlanLockShape(queries[planIndex] as Compiled);
    expect(queries[updateIndex]?.text).toContain('WHERE g.id = ANY(');
    expect(queries[updateIndex]?.text).toContain("AND g.status = 'active'");
    expect(queries[updateIndex]?.text).not.toContain('ORDER BY');

    const audits = auditInserts(queries);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.text.match(/jsonb_set\(/g)).toHaveLength(1);
    const attributes = jsonObjects(audits[0] as Compiled).find(
      object => object.grantId === 'widget-child'
    );
    expect(attributes).toMatchObject({
      clientId: 'kilo-mobile',
      clientKind: 'first_party',
      grantId: 'widget-child',
      parentGrantId: 'root-1',
      reason: 'member_removed',
    });
    const envelopes = jsonObjects(audits[0] as Compiled).filter(
      object => object.specversion === '1.0'
    );
    expect(envelopes[0]).toMatchObject({
      type: 'ai.kilo.uts.grant.revoked',
      data: { actor: { kind: 'system', id: 'uts' } },
    });

    const feeds = feedInserts(queries);
    expect(feeds).toHaveLength(1);
    for (const id of ['root-1', 'widget-child', 'widget-standalone'])
      expect(JSON.stringify(feeds[0]?.params)).toContain(id);
    const feedLookup = queries.findIndex(query => query.text.includes('idle_expires_at'));
    expect(boundArray(queries[feedLookup] as Compiled, /WHERE id = ANY\(\$(\d+)/)).toEqual([
      'root-1',
      'widget-child',
      'widget-standalone',
    ]);
  });

  it('cascades through nested widget chains', async () => {
    const root = grantRow({ id: 'root-1' });
    const child = grantRow({
      id: 'widget-child',
      parentGrantId: 'root-1',
      auditEnvironment: 'development',
    });
    const grandchild = grantRow({
      id: 'widget-grandchild',
      parentGrantId: 'widget-child',
      auditEnvironment: 'development',
    });
    const { tx, queries } = createFakeTx(
      makeResponder({ roots: [root], children: [child, grandchild] })
    );

    const result = await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.id, 'root-1'),
      'member_removed',
      'credential',
      { singleGrantId: 'root-1' }
    );

    expect(result.direct.map(row => row.id)).toEqual(['root-1']);
    expect(result.cascaded.map(row => row.id).sort()).toEqual([
      'widget-child',
      'widget-grandchild',
    ]);
    const planQuery = queries.find(query => query.text.includes('lock_nodes AS ('));
    assertPlanLockShape(planQuery as Compiled);
    expect(planQuery?.params).toContain('root-1');
    const audits = auditInserts(queries);
    expect(audits).toHaveLength(1);
    const attributes = jsonObjects(audits[0] as Compiled);
    expect(attributes.find(object => object.grantId === 'widget-grandchild')).toMatchObject({
      grantId: 'widget-grandchild',
      parentGrantId: 'widget-child',
      reason: 'member_removed',
    });
  });

  it('cascades descendants of a standalone matched widget', async () => {
    const widget = grantRow({
      id: 'widget-1',
      parentGrantId: 'root-1',
      auditEnvironment: 'development',
    });
    const nested = grantRow({
      id: 'widget-2',
      parentGrantId: 'widget-1',
      auditEnvironment: 'development',
    });
    const { tx, queries } = createFakeTx(makeResponder({ widgets: [widget], children: [nested] }));

    const result = await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.id, 'widget-1'),
      'member_removed',
      'credential',
      { singleGrantId: 'widget-1' }
    );

    expect(result.direct.map(row => row.id)).toEqual(['widget-1']);
    expect(result.cascaded.map(row => row.id)).toEqual(['widget-2']);
    assertPlanLockShape(queries.find(query => query.text.includes('lock_nodes AS (')) as Compiled);
  });

  it('never references idle_expires_at under conservative feed mode', async () => {
    const { tx, queries } = createFakeTx(makeResponder({ roots: [grantRow()] }));

    await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, 'acct-1'),
      'member_removed',
      'conservative'
    );

    expect(queries.some(query => query.text.includes('idle_expires_at'))).toBe(false);
    expect(feedInserts(queries)).toHaveLength(1);
  });

  it('skips the revocation insert when no revoked grant needs a feed entry', async () => {
    const { tx, queries } = createFakeTx(
      makeResponder({ roots: [grantRow({ needsFeed: false })] })
    );

    await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, 'acct-1'),
      'member_removed',
      'credential'
    );

    expect(queries.some(query => query.text.includes('idle_expires_at'))).toBe(true);
    expect(feedInserts(queries)).toHaveLength(0);
  });

  it('binds the match predicate and does not revoke unmatched grants', async () => {
    const outsider = grantRow({ id: 'root-other', accountId: 'acct-2' });
    const { tx, queries } = createFakeTx(makeResponder({ roots: [outsider] }));

    const result = await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, 'acct-1'),
      'member_removed',
      'credential'
    );

    expect(result).toEqual({ direct: [], cascaded: [] });
    const planQuery = queries.find(query => query.text.includes('lock_nodes AS ('));
    expect(planQuery?.params).toContain('acct-1');
    expect(JSON.stringify(planQuery?.params)).not.toContain('acct-2');
  });

  it('fails closed when the match predicate is undefined', async () => {
    const { tx, queries } = createFakeTx(makeResponder({ roots: [grantRow()] }));

    await expect(
      revokeFirstPartyGrants(tx, undefined, 'member_removed', 'credential')
    ).rejects.toThrow(/match predicate/);
    await expect(
      revokeThirdPartyFamilies(tx, undefined, 'member_removed', 'credential')
    ).rejects.toThrow(/match predicate/);
    expect(queries).toHaveLength(0);
  });

  it('executes no feed insert and never reads idle_expires_at when no grant matches', async () => {
    const { tx, queries } = createFakeTx(makeResponder({}));

    const result = await revokeFirstPartyGrants(
      tx,
      eq(refreshGrants.accountId, 'acct-1'),
      'member_removed',
      'credential'
    );

    expect(result).toEqual({ direct: [], cascaded: [] });
    expect(queries.some(query => query.text.includes('idle_expires_at'))).toBe(false);
    expect(feedInserts(queries)).toHaveLength(0);
    const planQuery = queries.find(query => query.text.includes('lock_nodes AS ('));
    expect(planQuery?.params).toContain('acct-1');
    const deviceUpdates = queries.filter(query =>
      query.text.includes('UPDATE "uts"."device_sessions"')
    );
    expect(deviceUpdates).toHaveLength(0);
  });
});
