import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it } from 'vitest';
import { writeAuditEvent, writeAuditEvents } from '../../src/audit/write';
import type { UtsDb } from '../../src/db/client';
import { botKeyStopsAt, flagBotKeys, revokePats } from '../../src/subjects/revoke-store';

type Compiled = { text: string; params: unknown[] };
type Row = Record<string, unknown>;

const dialect = new PgDialect();

const state = {
  queries: [] as Compiled[],
  updateReturning: [] as Row[],
  returningFields: undefined as Record<string, unknown> | undefined,
};

beforeEach(() => {
  state.queries.length = 0;
  state.updateReturning = [];
  state.returningFields = undefined;
});

function tableName(table: unknown): string {
  return String(getTableName(table as never));
}

function updateBuilder(table: unknown) {
  const builder = {
    set() {
      return builder;
    },
    where() {
      return builder;
    },
    returning(fields: Record<string, unknown>) {
      state.returningFields = fields;
      return builder;
    },
    then<Result = Row[]>(
      onFulfilled?: (value: Row[]) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      const rows = state.updateReturning.filter(row => {
        if (tableName(table) === 'personal_access_tokens') return row.table === 'pat';
        if (tableName(table) === 'org_bot_keys') return row.table === 'bot_key';
        return false;
      });
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const tx = {
  update: (table: unknown) => updateBuilder(table),
  execute: async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    state.queries.push({ text: compiled.sql, params: compiled.params });
    return { rows: [] };
  },
} as unknown as UtsDb;

function auditInserts(): Compiled[] {
  return state.queries.filter(query => /insert\s+into\s+"uts"\."audit_events"/i.test(query.text));
}

function jsonParams(query: Compiled): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = [];
  for (const value of query.params) {
    if (typeof value !== 'string') continue;
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
        objects.push(parsed as Record<string, unknown>);
    } catch {
      // Not a JSON parameter.
    }
  }
  return objects;
}

function input(overrides: Partial<Parameters<typeof writeAuditEvents>[1][number]> = {}) {
  return {
    environment: 'development',
    type: 'ai.kilo.uts.test.event',
    classUid: 6003,
    activityId: 7,
    outcome: 'success',
    accountId: 'account-1',
    attributes: { example: true },
    ...overrides,
  };
}

describe('writeAuditEvents', () => {
  it('executes no query and returns an empty list for no inputs', async () => {
    await expect(writeAuditEvents(tx, [])).resolves.toEqual([]);
    expect(state.queries).toHaveLength(0);
  });

  it('writes all events in one multi-row INSERT with distinct ids and envelopes', async () => {
    const ids = await writeAuditEvents(tx, [
      input({ attributes: { patId: 'pat-1' } }),
      input({ attributes: { patId: 'pat-2' } }),
      input({ accountId: null, attributes: { patId: 'pat-3' } }),
    ]);

    expect(state.queries).toHaveLength(1);
    const [insert] = state.queries;
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(insert.text).toMatch(/^INSERT INTO "uts"\."audit_events"/);
    expect(insert.text.match(/jsonb_set\(/g)).toHaveLength(3);
    expect(insert.text).toContain('jsonb_strip_nulls');
    expect(insert.text).toContain("to_char(now() AT TIME ZONE 'UTC'");

    const objects = jsonParams(insert);
    const envelopes = objects.filter(object => object.specversion === '1.0');
    expect(envelopes).toHaveLength(3);
    for (let index = 0; index < ids.length; index += 1) {
      const eventId = ids[index];
      expect(insert.params).toContain(eventId);
      expect(envelopes[index]).toMatchObject({
        id: eventId,
        source: 'kilo:uts:development',
        type: 'ai.kilo.uts.test.event',
        data: { classUid: 6003, activityId: 7, outcome: 'success' },
      });
    }
    const attributes = objects.filter(object => 'patId' in object);
    expect(attributes).toEqual([{ patId: 'pat-1' }, { patId: 'pat-2' }, { patId: 'pat-3' }]);
    expect(insert.params).toContain(null);
  });

  it('chunks large batches below the parameter limit', async () => {
    const events = Array.from({ length: 1001 }, (_, index) => input({ attributes: { index } }));
    const ids = await writeAuditEvents(tx, events);

    expect(new Set(ids).size).toBe(1001);
    expect(state.queries).toHaveLength(2);
    expect(state.queries[0].params.length).toBeLessThan(65_535);
    expect(state.queries[1].params.length).toBeLessThan(65_535);
    expect(state.queries[0].text.match(/jsonb_set\(/g)).toHaveLength(1000);
    expect(state.queries[1].text.match(/jsonb_set\(/g)).toHaveLength(1);
  });
});

describe('writeAuditEvent', () => {
  it('preserves the single-row INSERT shape and returns the envelope id', async () => {
    const eventId = await writeAuditEvent(
      tx,
      input({ outcomeDetail: 'detail', attributes: { patId: 'pat-1' } })
    );

    expect(state.queries).toHaveLength(1);
    const [insert] = state.queries;
    expect(insert.text).toMatch(/^INSERT INTO "uts"\."audit_events"/);
    expect(insert.text.match(/jsonb_set\(/g)).toHaveLength(1);
    expect(insert.params).toEqual([
      eventId,
      'ai.kilo.uts.test.event',
      'account-1',
      expect.any(String),
      JSON.stringify({ patId: 'pat-1' }),
    ]);
    const envelope = jsonParams(insert).find(object => object.specversion === '1.0');
    expect(envelope).toMatchObject({
      id: eventId,
      data: { outcomeDetail: 'detail' },
    });
  });
});

describe('revokePats', () => {
  const hash = (fill: number) => new Uint8Array(32).fill(fill);

  it('writes one revocation insert and one multi-row audit insert for all revoked PATs', async () => {
    state.updateReturning = [
      { table: 'pat', id: 'pat-1', hash: hash(1) },
      { table: 'pat', id: 'pat-2', hash: hash(2) },
    ];

    const count = await revokePats(tx, 'account-1', 'member_removed', 'development', {
      orgId: 'org-1',
    });

    expect(count).toBe(2);
    expect(state.queries).toHaveLength(2);
    expect(state.queries[0].text).toMatch(/^INSERT INTO "uts"\."audit_events"/);
    expect(state.queries[1].text).toMatch(/^INSERT INTO "uts"\."revocations"/);
    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    expect(audits[0].text.match(/jsonb_set\(/g)).toHaveLength(2);
    const attributes = jsonParams(audits[0]).filter(object => 'patId' in object);
    expect(attributes).toEqual([
      { patId: 'pat-1', patRef: expect.any(String), reason: 'member_removed', org: 'org-1' },
      { patId: 'pat-2', patRef: expect.any(String), reason: 'member_removed', org: 'org-1' },
    ]);
    const envelopes = jsonParams(audits[0]).filter(object => object.specversion === '1.0');
    expect(envelopes).toHaveLength(2);
    for (const envelope of envelopes)
      expect(envelope).toMatchObject({
        type: 'ai.kilo.uts.pat.revoked',
        data: { classUid: 6003, activityId: 4, actor: { kind: 'system', id: 'uts' } },
      });
  });

  it('executes no query when no PAT is revoked', async () => {
    await expect(revokePats(tx, 'account-1', 'member_removed', 'development')).resolves.toBe(0);
    expect(state.queries).toHaveLength(0);
  });

  it('writes no audit events when no environment is supplied', async () => {
    state.updateReturning = [{ table: 'pat', id: 'pat-1', hash: hash(1) }];

    await expect(revokePats(tx, 'account-1', 'member_removed')).resolves.toBe(1);
    expect(state.queries).toHaveLength(1);
    expect(state.queries[0].text).toMatch(/^INSERT INTO "uts"\."revocations"/);
    expect(auditInserts()).toHaveLength(0);
  });
});

describe('flagBotKeys', () => {
  const hash = (fill: number) => new Uint8Array(32).fill(fill);

  it('returns stopsAt inline from the UPDATE and writes one multi-row audit insert', async () => {
    state.updateReturning = [
      {
        table: 'bot_key',
        id: 'key-1',
        org: 'org-1',
        tokenHash: hash(1),
        stopsAt: '2026-12-24T00:00:00Z',
      },
      {
        table: 'bot_key',
        id: 'key-2',
        org: 'org-2',
        tokenHash: hash(2),
        stopsAt: '2026-12-24T00:00:00Z',
      },
    ];

    const count = await flagBotKeys(tx, 'account-1', 'development', 'member_removed');

    expect(count).toBe(2);
    expect(state.updateReturning).toHaveLength(2);
    expect(state.queries).toHaveLength(1);
    expect(state.queries[0].text).not.toMatch(/^\s*SELECT\b/i);

    const returning = state.returningFields;
    expect(returning).toBeDefined();
    const stopsAt = returning?.stopsAt;
    expect(stopsAt).toBeDefined();
    expect(dialect.sqlToQuery(stopsAt as SQL).sql).toBe(dialect.sqlToQuery(botKeyStopsAt).sql);

    const audits = auditInserts();
    expect(audits).toHaveLength(1);
    expect(audits[0].text.match(/jsonb_set\(/g)).toHaveLength(2);
    const attributes = jsonParams(audits[0]).filter(object => 'botKeyId' in object);
    expect(attributes).toEqual([
      {
        botKeyId: 'key-1',
        botKeyRef: expect.any(String),
        org: 'org-1',
        reason: 'member_removed',
        stopsAt: '2026-12-24T00:00:00Z',
      },
      {
        botKeyId: 'key-2',
        botKeyRef: expect.any(String),
        org: 'org-2',
        reason: 'member_removed',
        stopsAt: '2026-12-24T00:00:00Z',
      },
    ]);
    const envelopes = jsonParams(audits[0]).filter(object => object.specversion === '1.0');
    expect(envelopes).toHaveLength(2);
    for (const envelope of envelopes)
      expect(envelope).toMatchObject({
        type: 'ai.kilo.uts.bot_key.flagged',
        data: { classUid: 6003, activityId: 3, actor: { kind: 'system', id: 'uts' } },
      });
  });

  it('executes no query and returns 0 when no key is flagged', async () => {
    await expect(flagBotKeys(tx, 'account-1', 'development', 'member_removed')).resolves.toBe(0);
    expect(state.queries).toHaveLength(0);
  });
});
