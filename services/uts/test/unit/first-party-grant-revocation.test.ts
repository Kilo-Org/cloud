import { eq, getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { endBrowserSessionsOf } from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import { refreshGrants } from '../../src/db/schema';
import { revokeFirstPartyGrants } from '../../src/grants/end';

type Compiled = { text: string; params: unknown[] };
type Row = Record<string, unknown>;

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

function makeResponder(config: {
  roots?: Row[];
  children?: Row[];
  widgets?: Row[];
  feedIds?: string[];
}): (query: Compiled) => Row[] {
  const all = [...(config.roots ?? []), ...(config.children ?? []), ...(config.widgets ?? [])];
  const eligible =
    config.feedIds ?? all.filter(row => row.needsFeed !== false).map(row => String(row.id));
  return query => {
    const { text } = query;
    if (/^INSERT INTO "uts"\."(revocations|audit_events)"/.test(text)) return [];
    if (text.includes('UPDATE "uts"."refresh_grants"')) {
      if (text.includes('parent_grant_id IS NULL')) return config.roots ?? [];
      if (text.includes('parent_grant_id = ANY(')) return config.children ?? [];
      if (text.includes('parent_grant_id IS NOT NULL')) return config.widgets ?? [];
    }
    if (
      text.includes('SELECT id FROM "uts"."refresh_grants"') &&
      text.includes('idle_expires_at')
    ) {
      return eligible.map(id => ({ id }));
    }
    if (text.includes('FOR NO KEY UPDATE')) return [];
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

  it('orders locks and audits, then writes the feed last', async () => {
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

    const rootIndex = queries.findIndex(
      query =>
        query.text.includes('UPDATE "uts"."refresh_grants"') &&
        query.text.includes('parent_grant_id IS NULL')
    );
    const childIndex = queries.findIndex(query => query.text.includes('parent_grant_id = ANY('));
    const parentLockIndex = queries.findIndex(query => query.text.includes('FOR NO KEY UPDATE'));
    const widgetIndex = queries.findIndex(
      query =>
        query.text.includes('UPDATE "uts"."refresh_grants"') &&
        query.text.includes('parent_grant_id IS NOT NULL')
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

    for (const index of [
      rootIndex,
      childIndex,
      parentLockIndex,
      widgetIndex,
      auditIndex,
      deviceIndex,
      feedIndex,
    ])
      expect(index).toBeGreaterThanOrEqual(0);
    expect(rootIndex).toBeLessThan(childIndex);
    expect(childIndex).toBeLessThan(parentLockIndex);
    expect(parentLockIndex).toBeLessThan(widgetIndex);
    expect(widgetIndex).toBeLessThan(auditIndex);
    expect(auditIndex).toBeLessThan(deviceIndex);
    expect(deviceIndex).toBeLessThan(feedIndex);

    for (const index of [rootIndex, childIndex, widgetIndex]) {
      expect(queries[index]?.text).toContain('ORDER BY id');
      expect(queries[index]?.text).toContain('FOR UPDATE');
    }
    expect(queries[parentLockIndex]?.text).toContain('ORDER BY id');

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
    const deviceUpdates = queries.filter(query =>
      query.text.includes('UPDATE "uts"."device_sessions"')
    );
    expect(deviceUpdates).toHaveLength(0);
  });
});
