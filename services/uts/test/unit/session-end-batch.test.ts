import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { endBrowserSessionsOf } from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import { browserSessions, refreshGrants } from '../../src/db/schema';
import { revokeFirstPartyGrants } from '../../src/grants/end';

const dialect = new PgDialect();

function fragment(value: unknown): string {
  return dialect.sqlToQuery(sql`${value as SQLWrapper}`).sql;
}

type Row = Record<string, unknown>;
type QueryResult = readonly Row[];

type CapturedQuery = {
  kind: 'select' | 'update' | 'execute';
  table: unknown;
  text: string;
  params: readonly unknown[];
  keys: readonly string[];
  outputs: Record<string, string>;
  lock: string | undefined;
  index: number;
};

type Handler = (query: CapturedQuery, call: number) => QueryResult | undefined;

class FakeQuery implements PromiseLike<QueryResult> {
  #table: unknown = undefined;
  #condition: SQL | undefined = undefined;
  #lock: string | undefined = undefined;
  #order: string[] = [];
  #returningFields: Record<string, unknown> | undefined = undefined;
  #setValues: Record<string, unknown> | undefined = undefined;

  constructor(
    readonly kind: 'select' | 'update',
    readonly tx: FakeTx,
    readonly fields: Record<string, unknown> = {},
    initialTable?: unknown
  ) {
    if (initialTable !== undefined) this.#table = initialTable;
  }

  from(table: unknown) {
    this.#table = table;
    return this;
  }

  where(condition?: SQL) {
    this.#condition = condition;
    return this;
  }

  orderBy(...fields: unknown[]) {
    this.#order.push(...fields.map(fragment));
    return this;
  }

  for(strength: string) {
    this.#lock = strength;
    return this;
  }

  set(values: Record<string, unknown>) {
    this.#setValues = values;
    return this;
  }

  returning(fields: Record<string, unknown>) {
    this.#returningFields = fields;
    return this;
  }

  #snapshot(): CapturedQuery {
    const tableSql = this.#table === undefined ? '' : fragment(this.#table);
    const where = this.#condition
      ? dialect.sqlToQuery(this.#condition)
      : { sql: '', params: [] as unknown[] };
    const source = this.kind === 'select' ? this.fields : this.#returningFields;
    const outputs: Record<string, string> = {};
    for (const [key, value] of Object.entries(source ?? {})) outputs[key] = fragment(value);
    const setText = this.#setValues ? ` set ${Object.keys(this.#setValues).join(', ')}` : '';
    const returningText =
      Object.keys(outputs).length > 0
        ? ` returning ${Object.entries(outputs)
            .map(([key, value]) => `${key}: ${value}`)
            .join(', ')}`
        : '';
    const orderText = this.#order.length > 0 ? ` order by ${this.#order.join(', ')}` : '';
    const lockText = this.#lock ? ` for ${this.#lock}` : '';
    const whereText = where.sql ? ` where ${where.sql}` : '';
    return {
      kind: this.kind,
      table: this.#table,
      text: `${this.kind} ${tableSql}${setText}${whereText}${returningText}${orderText}${lockText}`,
      params: where.params,
      keys: Object.keys(source ?? {}),
      outputs,
      lock: this.#lock,
      index: -1,
    };
  }

  #run(): Promise<QueryResult> {
    const query = this.#snapshot();
    this.tx.record(query);
    return Promise.resolve(this.tx.respond(query));
  }

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
  ): Promise<TResult1 | TResult2> {
    return this.#run().then(onfulfilled, onrejected);
  }
}

class FakeTx {
  readonly statements: CapturedQuery[] = [];

  constructor(readonly handler: Handler) {}

  select(fields: Record<string, unknown>) {
    return new FakeQuery('select', this, fields);
  }

  update(table: unknown) {
    return new FakeQuery('update', this, {}, table);
  }

  async execute(query: SQL) {
    const { sql: text, params } = dialect.sqlToQuery(query);
    const captured: CapturedQuery = {
      kind: 'execute',
      table: undefined,
      text,
      params,
      keys: [],
      outputs: {},
      lock: undefined,
      index: -1,
    };
    this.record(captured);
    const rows = this.respond(captured);
    return { rows, rowCount: rows.length, command: 'UPDATE', oid: 0, fields: [] };
  }

  record(query: CapturedQuery) {
    query.index = this.statements.length;
    this.statements.push(query);
  }

  respond(query: CapturedQuery): QueryResult {
    return this.handler(query, query.index) ?? [];
  }
}

function fakeTx(handler: Handler) {
  return new FakeTx(handler);
}

const ROOT_LOCK = /parent_grant_id"?\s+is\s+null/i;

function isGrantRootLock(query: CapturedQuery) {
  return query.kind === 'select' && query.table === refreshGrants && ROOT_LOCK.test(query.text);
}

function isRevocationInsert(query: CapturedQuery) {
  return query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text);
}

function isAuditInsert(query: CapturedQuery) {
  return query.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(query.text);
}

function isDeviceUpdate(query: CapturedQuery) {
  return query.kind === 'execute' && /update\s+"uts"\."device_sessions"/i.test(query.text);
}

function selectedIds(query: CapturedQuery): unknown[] | undefined {
  const inMatch = query.text.match(/"refresh_grants"\."id"\s+in\s+\(([^)]*)\)/i);
  if (inMatch)
    return [...inMatch[1]!.matchAll(/\$(\d+)/g)].map(match => query.params[Number(match[1]) - 1]);
  const eqMatch = query.text.match(/"refresh_grants"\."id"\s*=\s*\$(\d+)/i);
  return eqMatch ? [query.params[Number(eqMatch[1]) - 1]] : undefined;
}

describe('batched first-party grant revocation', () => {
  it('uses a constant statement count and one revocation insert per batch', async () => {
    async function run(rootCount: number) {
      const roots = Array.from({ length: rootCount }, (_, index) => ({
        id: `root-${index + 1}`,
        accountId: 'acct-1',
        deviceSessionId: `sess-${index + 1}`,
        needsFeed: true,
      }));
      const matchingRoots = (query: CapturedQuery) => {
        const ids = selectedIds(query);
        return ids === undefined ? roots : roots.filter(root => ids.includes(root.id));
      };
      const tx = fakeTx(query => {
        if (query.table === browserSessions && query.kind === 'update') return [];
        if (query.table === refreshGrants) {
          // The sequential fallback reads active grant ids before revoking each one.
          if (
            query.kind === 'select' &&
            !query.lock &&
            query.keys.length === 1 &&
            query.keys[0] === 'id'
          )
            return roots.map(root => ({ id: root.id }));
          if (isGrantRootLock(query)) return matchingRoots(query).map(root => ({ id: root.id }));
          if (query.kind === 'select' && query.keys.includes('parentGrantId')) return [];
          if (query.kind === 'select' && query.lock === 'update') return [];
          if (query.kind === 'update' && query.keys.includes('deviceSessionId'))
            return matchingRoots(query);
        }
        return [];
      });
      const ended = await endBrowserSessionsOf(
        tx as unknown as UtsDb,
        'acct-1',
        'sign_out',
        'credential'
      );
      return { ended, statements: tx.statements };
    }

    const one = await run(1);
    const five = await run(5);
    expect(five.ended).toBe(5);
    expect(one.ended).toBe(1);
    expect(five.statements.length).toBe(one.statements.length);
    const oneInserts = one.statements.filter(isRevocationInsert);
    const fiveInserts = five.statements.filter(isRevocationInsert);
    expect(oneInserts).toHaveLength(1);
    expect(fiveInserts).toHaveLength(1);
    expect(fiveInserts[0]?.text).toContain('unnest');
  });

  it('locks the parent before a directly matched child with no cascade audit', async () => {
    const widget = {
      id: 'widget-1',
      accountId: 'acct-1',
      deviceSessionId: 'sess-1',
      needsFeed: true,
    };
    const tx = fakeTx(query => {
      if (query.table === refreshGrants && query.kind === 'select') {
        if (isGrantRootLock(query)) return [];
        if (query.keys.includes('parentGrantId'))
          return [{ id: widget.id, parentGrantId: 'parent-1' }];
        if (query.lock === 'no key update') return [{ id: 'parent-1' }];
        if (query.lock === 'update') return [{ id: widget.id }];
      }
      if (
        query.table === refreshGrants &&
        query.kind === 'update' &&
        query.keys.includes('deviceSessionId')
      )
        return [widget];
      return [];
    });

    const ended = await revokeFirstPartyGrants(
      tx as unknown as UtsDb,
      sql`true`,
      'sign_out',
      'credential'
    );
    expect(ended).toHaveLength(1);
    expect(ended[0]?.accountId).toBe('acct-1');

    const rootLock = tx.statements.find(isGrantRootLock);
    const parentLock = tx.statements.find(
      query =>
        query.kind === 'select' && query.table === refreshGrants && query.lock === 'no key update'
    );
    const childLock = tx.statements.find(
      query =>
        query.kind === 'select' &&
        query.table === refreshGrants &&
        query.lock === 'update' &&
        query.text.includes('"id" in')
    );
    expect(rootLock).toBeDefined();
    expect(parentLock).toBeDefined();
    expect(childLock).toBeDefined();
    expect(rootLock?.text).toContain('order by');
    expect(parentLock?.text).toContain('order by');
    expect(childLock?.text).toContain('order by');
    expect(parentLock?.index).toBeLessThan(childLock!.index);
    expect(tx.statements.some(isAuditInsert)).toBe(false);

    const device = tx.statements.find(isDeviceUpdate);
    expect(device?.text).toMatch(/not exists/i);
    expect(device?.text).toContain("status = 'active'");
  });

  it('cascades widgets later, batches audits, and filters feed entries', async () => {
    const rootOne = {
      id: 'root-1',
      accountId: 'acct-1',
      deviceSessionId: 'sess-1',
      needsFeed: false,
    };
    const rootTwo = {
      id: 'root-2',
      accountId: 'acct-2',
      deviceSessionId: 'sess-2',
      needsFeed: true,
    };
    const widgets = [
      {
        id: 'widget-1',
        accountId: 'acct-1',
        deviceSessionId: 'sess-1',
        clientId: 'kilo-mobile',
        parentGrantId: 'root-1',
        auditEnvironment: 'production',
        needsFeed: true,
      },
      {
        id: 'widget-2',
        accountId: 'acct-2',
        deviceSessionId: 'sess-2',
        clientId: 'kilo-mobile',
        parentGrantId: 'root-2',
        auditEnvironment: 'staging',
        needsFeed: true,
      },
    ];
    const tx = fakeTx(query => {
      if (query.table === refreshGrants && query.kind === 'select') {
        if (isGrantRootLock(query)) return [{ id: rootOne.id }, { id: rootTwo.id }];
        if (query.keys.includes('parentGrantId')) return [];
        if (query.lock === 'update') return widgets.map(widget => ({ id: widget.id }));
      }
      if (query.table === refreshGrants && query.kind === 'update') {
        if (query.keys.includes('clientId')) return widgets;
        if (query.keys.includes('deviceSessionId')) return [rootOne, rootTwo];
      }
      return [];
    });

    const ended = await revokeFirstPartyGrants(
      tx as unknown as UtsDb,
      sql`true`,
      'sign_out',
      'credential'
    );
    expect(ended.map(row => row.id)).toEqual([
      rootOne.id,
      rootTwo.id,
      widgets[0]!.id,
      widgets[1]!.id,
    ]);

    const rootUpdate = tx.statements.find(
      query =>
        query.kind === 'update' &&
        query.table === refreshGrants &&
        query.keys.includes('deviceSessionId') &&
        !query.keys.includes('clientId')
    );
    const cascadeLock = tx.statements.find(
      query =>
        query.kind === 'select' &&
        query.table === refreshGrants &&
        query.lock === 'update' &&
        query.text.includes('parent_grant_id') &&
        !ROOT_LOCK.test(query.text)
    );
    const cascadeUpdate = tx.statements.find(
      query =>
        query.kind === 'update' && query.table === refreshGrants && query.keys.includes('clientId')
    );
    expect(rootUpdate).toBeDefined();
    expect(cascadeLock).toBeDefined();
    expect(cascadeUpdate).toBeDefined();
    expect(rootUpdate!.index).toBeLessThan(cascadeLock!.index);
    expect(cascadeLock!.index).toBeLessThan(cascadeUpdate!.index);

    const audits = tx.statements.filter(isAuditInsert);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.text).toContain('unnest');
    const auditParams = JSON.stringify(audits[0]?.params);
    expect(auditParams).toContain(widgets[0]!.id);
    expect(auditParams).toContain(widgets[1]!.id);
    expect(auditParams).toContain('parentGrantId');

    const inserts = tx.statements.filter(isRevocationInsert);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.text).toContain('unnest');
    const feedParams = JSON.stringify(inserts[0]?.params);
    expect(feedParams).toContain(rootTwo.id);
    expect(feedParams).toContain(widgets[0]!.id);
    expect(feedParams).toContain(widgets[1]!.id);
    expect(feedParams).not.toContain(rootOne.id);

    const device = tx.statements.find(isDeviceUpdate);
    expect(device).toBeDefined();
    expect(audits[0]!.index).toBeLessThan(inserts[0]!.index);
    expect(device!.index).toBeLessThan(inserts[0]!.index);
  });

  it('never references idle_expires_at under the restricted conservative feed mode', async () => {
    const root = {
      id: 'root-1',
      accountId: 'acct-1',
      deviceSessionId: 'sess-1',
      needsFeed: true,
    };
    const tx = fakeTx(query => {
      if (query.table === refreshGrants && query.kind === 'select') {
        if (isGrantRootLock(query)) return [{ id: root.id }];
        if (query.keys.includes('parentGrantId')) return [];
        if (query.lock === 'update') return [];
      }
      if (query.table === refreshGrants && query.kind === 'update') return [root];
      return [];
    });

    await revokeFirstPartyGrants(tx as unknown as UtsDb, sql`true`, 'sign_out', 'conservative');
    for (const statement of tx.statements) {
      expect(statement.text).not.toMatch(/idle_expires_at|idleExpiresAt/i);
    }
    const inserts = tx.statements.filter(isRevocationInsert);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.text).toContain('unnest');
    expect(JSON.stringify(inserts[0]?.params)).toContain(root.id);
  });

  it('writes nothing when no grant matches or none needs a feed row', async () => {
    const empty = fakeTx(() => []);
    await revokeFirstPartyGrants(empty as unknown as UtsDb, sql`true`, 'sign_out', 'credential');
    expect(empty.statements).toHaveLength(2);
    expect(empty.statements.every(query => query.kind === 'select')).toBe(true);
    expect(empty.statements.some(isRevocationInsert)).toBe(false);
    expect(empty.statements.some(isDeviceUpdate)).toBe(false);
    expect(empty.statements.some(isAuditInsert)).toBe(false);

    const noFeed = fakeTx(query => {
      if (query.table === refreshGrants && query.kind === 'select') {
        if (isGrantRootLock(query)) return [{ id: 'root-1' }];
        if (query.keys.includes('parentGrantId')) return [];
        if (query.lock === 'update') return [];
      }
      if (query.table === refreshGrants && query.kind === 'update')
        return [
          {
            id: 'root-1',
            accountId: 'acct-1',
            deviceSessionId: 'sess-1',
            needsFeed: false,
          },
        ];
      return [];
    });
    await revokeFirstPartyGrants(noFeed as unknown as UtsDb, sql`true`, 'sign_out', 'credential');
    expect(noFeed.statements.some(isRevocationInsert)).toBe(false);
    expect(noFeed.statements.some(isDeviceUpdate)).toBe(true);
  });
});
