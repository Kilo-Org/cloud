import {
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_SUBJECT_OPERATIONS,
} from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  writeAuditEvent,
  writeAuditEventWithNotice,
  writeAuditEvents,
} from '../../src/audit/write';
import type { UtsDb } from '../../src/db/client';
import type * as RevocationStoreModule from '../../src/revocation/store';
import type * as AuthorityLocksModule from '../../src/subjects/authority-locks';
import type * as HeldEffectsModule from '../../src/subjects/held-effects';
import type * as OperationReceiptsModule from '../../src/subjects/operation-receipts';
import {
  DELETED_ACCOUNT_REVOCATION_RETENTION_MINUTES,
  SUBJECT_REVOCATION_RETENTION_MINUTES,
} from '../../src/subjects/revocation-cutoff';
import {
  SSF_REVOKE_OPERATIONS,
  SSF_SESSION_OPERATIONS,
  SSF_SIGNAL,
  applySubjectOperation,
  botKeyStopsAt,
  flagBotKeys,
  operationAllowed,
  revokeEverything,
  revokePats,
} from '../../src/subjects/revoke-store';
import type { OperationInput } from '../../src/subjects/store';

const storeMocks = vi.hoisted(() => ({
  lockSubject: vi.fn(async () => undefined),
  beginAuthorityEffect: vi.fn(async () => ({ kind: 'unheld' }) as const),
  repeatedOperation: vi.fn(async () => null),
  recordOperation: vi.fn(async () => undefined),
  feedEntriesOfTransaction: vi.fn(async () => []),
}));

vi.mock('../../src/subjects/authority-locks', async importOriginal => ({
  ...(await importOriginal<typeof AuthorityLocksModule>()),
  lockSubject: storeMocks.lockSubject,
}));

vi.mock('../../src/subjects/held-effects', async importOriginal => ({
  ...(await importOriginal<typeof HeldEffectsModule>()),
  beginAuthorityEffect: storeMocks.beginAuthorityEffect,
}));

vi.mock('../../src/subjects/operation-receipts', async importOriginal => ({
  ...(await importOriginal<typeof OperationReceiptsModule>()),
  repeatedOperation: storeMocks.repeatedOperation,
  recordOperation: storeMocks.recordOperation,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStoreModule>()),
  feedEntriesOfTransaction: storeMocks.feedEntriesOfTransaction,
}));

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
    expect(insert.text.match(/::jsonb/g)).toHaveLength(3);
    expect(insert.text).not.toContain('jsonb_set(');
    expect(insert.text).not.toContain('jsonb_strip_nulls');
    expect(insert.text).not.toContain('jsonb_build_object');
    expect(insert.text).not.toContain('to_char(');
    expect(insert.params).toHaveLength(12);

    const envelopes = jsonParams(insert);
    expect(envelopes).toHaveLength(3);
    for (let index = 0; index < ids.length; index += 1) {
      const eventId = ids[index];
      expect(insert.params).toContain(eventId);
      expect(envelopes[index]).toMatchObject({
        id: eventId,
        source: 'kilo:uts:development',
        type: 'ai.kilo.uts.test.event',
        time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        data: {
          classUid: 6003,
          activityId: 7,
          outcome: 'success',
          attributes: { patId: `pat-${index + 1}` },
        },
      });
    }
    expect(envelopes.map(envelope => envelope.time)).toEqual([
      envelopes[0].time,
      envelopes[0].time,
      envelopes[0].time,
    ]);
    expect(insert.params).toContain(null);
  });

  it('strips null and undefined attributes recursively while preserving arrays', async () => {
    const [id] = await writeAuditEvents(tx, [
      input({
        attributes: {
          keep: 'value',
          dropNull: null,
          dropUndefined: undefined,
          nested: { keep: 1, drop: null, deeper: { drop: undefined } },
          list: [1, null, { keep: true, drop: null }],
        },
      }),
    ]);

    const [insert] = state.queries;
    const [envelope] = jsonParams(insert);
    expect(envelope).toMatchObject({ id });
    expect((envelope.data as Row).attributes).toEqual({
      keep: 'value',
      nested: { keep: 1, deeper: {} },
      list: [1, null, { keep: true }],
    });
    expect(JSON.stringify(envelope)).not.toContain('dropNull');
    expect(JSON.stringify(envelope)).not.toContain('dropUndefined');
  });

  it('serializes toJSON values like Date and strips nulls they produce', async () => {
    const timestamp = new Date('2026-01-02T03:04:05.678Z');
    const withToJSON = {
      keep: 1,
      drop: null,
      toJSON() {
        return { keep: 1, drop: null };
      },
    };
    const nullToJSON = {
      toJSON() {
        return null;
      },
    };
    const invalidDate = new Date('invalid');
    const [id] = await writeAuditEvents(tx, [
      input({
        attributes: {
          timestamp,
          withToJSON,
          nullToJSON,
          invalidDate,
          list: [timestamp, withToJSON, nullToJSON, invalidDate],
        },
      }),
    ]);

    const [insert] = state.queries;
    const [envelope] = jsonParams(insert);
    expect(envelope).toMatchObject({ id });
    expect((envelope.data as Row).attributes).toEqual({
      timestamp: '2026-01-02T03:04:05.678Z',
      withToJSON: { keep: 1 },
      list: ['2026-01-02T03:04:05.678Z', { keep: 1 }, null, null],
    });
    const attributes = (envelope.data as Row).attributes as Row;
    expect(attributes).not.toHaveProperty('nullToJSON');
    expect(attributes).not.toHaveProperty('invalidDate');
  });

  it('serializes non-finite numbers as null in objects and arrays', async () => {
    const [id] = await writeAuditEvents(tx, [
      input({
        attributes: {
          keep: 1,
          nan: Number.NaN,
          infinity: Number.POSITIVE_INFINITY,
          negativeInfinity: Number.NEGATIVE_INFINITY,
          nested: { keep: 2, nan: Number.NaN },
          list: [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
          toJSON: { toJSON: () => Number.NaN },
        },
      }),
    ]);

    const [insert] = state.queries;
    const [envelope] = jsonParams(insert);
    expect(envelope).toMatchObject({ id });
    const attributes = (envelope.data as Row).attributes as Row;
    expect(attributes).toEqual({
      keep: 1,
      nested: { keep: 2 },
      list: [null, null, null],
    });
    expect(attributes).not.toHaveProperty('nan');
    expect(attributes).not.toHaveProperty('infinity');
    expect(attributes).not.toHaveProperty('negativeInfinity');
    expect(attributes).not.toHaveProperty('toJSON');
  });

  it('chunks large batches below the parameter limit', async () => {
    const events = Array.from({ length: 1001 }, (_, index) => input({ attributes: { index } }));
    const ids = await writeAuditEvents(tx, events);

    expect(new Set(ids).size).toBe(1001);
    expect(state.queries).toHaveLength(2);
    expect(state.queries[0].params.length).toBe(4000);
    expect(state.queries[1].params.length).toBe(4);
    expect(state.queries[0].params.length).toBeLessThan(65_535);
    expect(state.queries[1].params.length).toBeLessThan(65_535);
    expect(state.queries[0].text.match(/::jsonb/g)).toHaveLength(1000);
    expect(state.queries[1].text.match(/::jsonb/g)).toHaveLength(1);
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
    expect(insert.text.match(/::jsonb/g)).toHaveLength(1);
    expect(insert.params).toHaveLength(4);
    expect(insert.params.slice(0, 3)).toEqual([eventId, 'ai.kilo.uts.test.event', 'account-1']);
    const envelope = jsonParams(insert).find(object => object.specversion === '1.0');
    expect(envelope).toMatchObject({
      id: eventId,
      data: { outcomeDetail: 'detail', attributes: { patId: 'pat-1' } },
    });
  });
});

describe('writeAuditEventWithNotice', () => {
  it('builds the envelope with auditInsertRow inside the audit+notice CTE', async () => {
    const eventId = await writeAuditEventWithNotice(
      tx,
      input({
        outcomeDetail: 'detail',
        actor: { kind: 'system', id: 'uts' },
        attributes: { keep: 'value', dropNull: null, dropUndefined: undefined },
      }),
      { accountId: 'notice-account', kind: 'test_notice', details: { patId: 'pat-1' } }
    );

    expect(state.queries).toHaveLength(1);
    const [insert] = state.queries;
    expect(insert.text).toContain('WITH audit_event AS');
    expect(insert.text).toContain('INSERT INTO "uts"."audit_events"');
    expect(insert.text).toContain('INSERT INTO "uts"."notices"');
    expect(insert.text).toContain('::uts.notice_kind');
    expect(insert.text).not.toContain('jsonb_set(');
    expect(insert.text).not.toContain('jsonb_strip_nulls');
    expect(insert.text).not.toContain('jsonb_build_object');
    expect(insert.text).not.toContain('to_char(');

    const envelope = jsonParams(insert).find(object => object.specversion === '1.0');
    expect(envelope).toMatchObject({
      specversion: '1.0',
      id: eventId,
      source: 'kilo:uts:development',
      type: 'ai.kilo.uts.test.event',
      time: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      datacontenttype: 'application/json',
      data: {
        classUid: 6003,
        activityId: 7,
        outcome: 'success',
        actor: { kind: 'system', id: 'uts' },
        outcomeDetail: 'detail',
        attributes: { keep: 'value' },
      },
    });
    expect(JSON.stringify(envelope)).not.toContain('dropNull');
    expect(JSON.stringify(envelope)).not.toContain('dropUndefined');

    expect(insert.params).toContain(eventId);
    expect(insert.params).toContain('notice-account');
    expect(insert.params).toContain('test_notice');
    expect(jsonParams(insert)).toContainEqual({ patId: 'pat-1' });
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
    expect(audits[0].text.match(/::jsonb/g)).toHaveLength(2);
    const envelopes = jsonParams(audits[0]).filter(object => object.specversion === '1.0');
    const attributes = envelopes.map(envelope => (envelope.data as Row).attributes);
    expect(attributes).toEqual([
      { patId: 'pat-1', patRef: expect.any(String), reason: 'member_removed', org: 'org-1' },
      { patId: 'pat-2', patRef: expect.any(String), reason: 'member_removed', org: 'org-1' },
    ]);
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

type RecordedQuery = {
  kind: 'execute' | 'select' | 'update' | 'delete' | 'count';
  table?: string;
  text: string;
  params: unknown[];
};

function revokeEverythingTx() {
  const queries: RecordedQuery[] = [];
  const pendingGrantIds: string[] = [];
  let grantSequence = 0;

  const execute = async (query: SQL) => {
    const compiled = dialect.sqlToQuery(query);
    const text = compiled.sql;
    queries.push({ kind: 'execute', text, params: compiled.params });
    if (/with recursive seeds as/i.test(text)) {
      grantSequence += 1;
      const id = `grant-${grantSequence}`;
      pendingGrantIds.push(id);
      return {
        rows: [
          {
            id,
            parent_grant_id: null,
            account_id: 'account-1',
            client_id: 'client-1',
            audit_environment: null,
            device_session_id: `session-${grantSequence}`,
            matched: true,
            session_amr: ['pwd'],
          },
        ],
        rowCount: 1,
      };
    }
    if (
      /select\s+id\s+from\s+"uts"\."refresh_grants"/i.test(text) &&
      /idle_expires_at/i.test(text)
    ) {
      const id = pendingGrantIds.shift();
      return { rows: id ? [{ id }] : [], rowCount: id ? 1 : 0 };
    }
    if (
      /select\s+"uts"\."third_party_grant_families"\."id"::text\s+as\s+id/i.test(text) &&
      /=\s*any/i.test(text)
    ) {
      return { rows: [{ id: 'family-1' }], rowCount: 1 };
    }
    if (/has_column_privilege/i.test(text)) {
      return { rows: [{ allowed: true }], rowCount: 1 };
    }
    if (/insert\s+into\s+"uts"\."revocations"/i.test(text) && /clock_timestamp\(\)/i.test(text)) {
      return { rows: [{ cutoff: '2026-12-20T00:00:00Z' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  const update = (table: unknown) => {
    const name = String(getTableName(table as never));
    let hasReturning = false;
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        hasReturning = true;
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        queries.push({ kind: 'update', table: name, text: '', params: [] });
        let value: unknown = hasReturning ? [] : { rowCount: 1 };
        if (name === 'personal_access_tokens' && hasReturning)
          value = [{ id: 'pat-1', hash: new Uint8Array(32) }];
        else if (name === 'third_party_grant_families' && hasReturning)
          value = [{ id: 'family-1', accountId: 'account-1', amr: ['pwd'] }];
        else if (name === 'org_bot_keys' && hasReturning)
          value = [
            {
              id: 'key-1',
              org: 'org-1',
              tokenHash: new Uint8Array(32),
              stopsAt: '2026-12-26T00:00:00Z',
            },
          ];
        else if (name === 'workflow_grants' && hasReturning) value = [{ id: 'workflow-1' }];
        else if (name === 'session_ingest_runtime_parents' && hasReturning)
          value = [{ id: 'parent-1' }];
        else if (name === 'browser_sessions' && hasReturning) value = [{ id: 'browser-1' }];
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const select = () => {
    let from = '';
    let joined = false;
    const builder = {
      from(table: unknown) {
        from = String(getTableName(table as never));
        return builder;
      },
      innerJoin() {
        joined = true;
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
      getSQL() {
        return sql`(SELECT 1 FROM ${sql.identifier('uts')}.${sql.identifier(from)})`;
      },
      then<Result = unknown>(
        onFulfilled?: (value: Row[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        queries.push({ kind: 'select', table: from, text: '', params: [] });
        const rows: Row[] =
          from === 'third_party_grant_families' && !joined ? [{ id: 'family-1' }] : [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let hasReturning = false;
    const builder = {
      where() {
        return builder;
      },
      returning() {
        hasReturning = true;
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        queries.push({ kind: 'delete', table: name, text: '', params: [] });
        let value: unknown = hasReturning ? [] : { rowCount: 1 };
        if (name === 'runtime_delegations' && hasReturning) value = [{ id: 'lease-1' }];
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const count = async (table: unknown) => {
    queries.push({
      kind: 'count',
      table: String(getTableName(table as never)),
      text: '',
      params: [],
    });
    return 1;
  };

  return {
    tx: { execute, update, select, delete: remove, $count: count } as unknown as UtsDb,
    queries,
  };
}

function isFeedWrite(query: RecordedQuery): boolean {
  if (query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text))
    return true;
  return (
    query.kind === 'update' &&
    ['browser_sessions', 'sandbox_grants', 'accounts'].includes(query.table ?? '')
  );
}

function isExplicitFeedBatch(query: RecordedQuery): boolean {
  return (
    query.kind === 'execute' &&
    /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
    /union all/i.test(query.text)
  );
}

describe('subject revocation retention contract', () => {
  it('derives the standard window from the bot-token max lifetime with a 10-minute margin', () => {
    expect(SUBJECT_REVOCATION_RETENTION_MINUTES).toBe(
      Math.ceil(UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS / 60) + 10
    );
    expect(Number.isInteger(SUBJECT_REVOCATION_RETENTION_MINUTES)).toBe(true);
  });

  it('retains deleted account revocations for one day', () => {
    expect(DELETED_ACCOUNT_REVOCATION_RETENTION_MINUTES).toBe(24 * 60);
  });

  it('binds the shared retention windows into the compiled subject SQL', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'account_deleted',
      DELETED_ACCOUNT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const subjectIndex = queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /clock_timestamp\(\)/i.test(query.text)
    );
    expect(queries[subjectIndex]?.params).toContain(DELETED_ACCOUNT_REVOCATION_RETENTION_MINUTES);
  });
});

describe('revokeEverything', () => {
  it('defers every revocation-feed write until non-feed mutations, eligibility reads and audits complete', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'member_removed',
      SUBJECT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const firstFeed = queries.findIndex(isFeedWrite);
    expect(firstFeed).toBeGreaterThan(-1);
    const beforeFeed = queries.slice(0, firstFeed);
    const updatedTables = beforeFeed
      .filter(query => query.kind === 'update')
      .map(query => query.table);
    expect(updatedTables).toEqual(
      expect.arrayContaining([
        'personal_access_tokens',
        'third_party_grant_families',
        'org_bot_keys',
        'ci_trust_policies',
        'device_codes',
        'email_codes',
        'third_party_consents',
      ])
    );
    expect(
      beforeFeed.some(query => query.kind === 'delete' && query.table === 'authorization_codes')
    ).toBe(true);
    expect(
      beforeFeed.some(
        query => query.kind === 'execute' && /update\s+"uts"\."refresh_grants"/i.test(query.text)
      )
    ).toBe(true);
    expect(
      beforeFeed.some(
        query => query.kind === 'execute' && /update\s+"uts"\."device_sessions"/i.test(query.text)
      )
    ).toBe(true);
    expect(
      beforeFeed.some(
        query =>
          query.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(query.text)
      )
    ).toBe(true);
    expect(beforeFeed.some(query => /idle_expires_at/i.test(query.text))).toBe(true);
    expect(beforeFeed.some(query => /third_party_refresh_tokens/i.test(query.text))).toBe(true);

    const batchIndex = queries.findIndex(isExplicitFeedBatch);
    expect(batchIndex).toBe(firstFeed);
    const browserIndex = queries.findIndex(
      query => query.kind === 'update' && query.table === 'browser_sessions'
    );
    const sandboxIndex = queries.findIndex(
      query => query.kind === 'update' && query.table === 'sandbox_grants'
    );
    const subjectIndex = queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /clock_timestamp\(\)/i.test(query.text)
    );
    const accountsIndex = queries.findIndex(
      query => query.kind === 'update' && query.table === 'accounts'
    );
    expect(batchIndex).toBeLessThan(browserIndex);
    expect(browserIndex).toBeLessThan(sandboxIndex);
    expect(sandboxIndex).toBeLessThan(subjectIndex);
    expect(subjectIndex).toBeLessThan(accountsIndex);
    expect(queries[subjectIndex]?.params).toContain(SUBJECT_REVOCATION_RETENTION_MINUTES);
  });

  it('writes deferred grant, third_party_family and pat entries in one batched insert', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'member_removed',
      SUBJECT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const revocationsInserts = queries.filter(
      query => query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text)
    );
    expect(revocationsInserts).toHaveLength(2);
    const batch = revocationsInserts.find(query => /union all/i.test(query.text));
    expect(batch).toBeDefined();
    expect(batch?.text).toMatch(
      /SELECT 'grant'::uts\.revocation_kind,\s*id,\s*now\(\) \+ interval '20 minutes'/i
    );
    expect(batch?.text).toMatch(
      /SELECT 'third_party_family'::uts\.revocation_kind,\s*id,\s*now\(\) \+ interval '20 minutes'/i
    );
    expect(batch?.text).toMatch(
      /SELECT 'pat'::uts\.revocation_kind,\s*id,\s*now\(\) \+ interval '15 minutes'/i
    );
    const params = JSON.stringify(batch?.params);
    expect(params).toContain('grant-1');
    expect(params).toContain('grant-2');
    expect(params).toContain('family-1');
    expect(params).toContain('pat-1');
    expect(batch?.text).toMatch(/on conflict \(kind, subject_id\) do nothing/i);
  });

  it('revokes workflow grants and runtime leases with audit and feed entries before browser, sandbox and cutoff writes', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'account_blocked',
      SUBJECT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const batchIndex = queries.findIndex(isExplicitFeedBatch);
    expect(batchIndex).toBeGreaterThan(-1);
    const workflowUpdate = queries.findIndex(
      query => query.kind === 'update' && query.table === 'workflow_grants'
    );
    const parentUpdate = queries.findIndex(
      query => query.kind === 'update' && query.table === 'session_ingest_runtime_parents'
    );
    const delegationDelete = queries.findIndex(
      query => query.kind === 'delete' && query.table === 'runtime_delegations'
    );
    expect(workflowUpdate).toBeGreaterThan(-1);
    expect(parentUpdate).toBeGreaterThan(-1);
    expect(delegationDelete).toBeGreaterThan(-1);
    expect(workflowUpdate).toBeLessThan(batchIndex);
    expect(parentUpdate).toBeLessThan(batchIndex);
    expect(delegationDelete).toBeLessThan(batchIndex);

    const batch = queries[batchIndex];
    expect(batch?.text).toMatch(
      /SELECT 'workflow_grant'::uts\.revocation_kind,\s*id,\s*now\(\) \+ interval '20 minutes'/i
    );
    expect(batch?.text).toMatch(
      /SELECT 'runtime_lease'::uts\.revocation_kind,\s*id,\s*now\(\) \+ interval '20 minutes'/i
    );
    expect(JSON.stringify(batch?.params)).toContain('workflow-1');
    expect(JSON.stringify(batch?.params)).toContain('parent-1');
    expect(JSON.stringify(batch?.params)).toContain('lease-1');

    const workflowAudit = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."audit_events"/i.test(query.text) &&
        JSON.stringify(query.params).includes('workflow_grant.revoked')
    );
    expect(workflowAudit).toBeDefined();
    expect(JSON.stringify(workflowAudit?.params)).toContain('workflow-1');

    const browserIndex = queries.findIndex(
      query => query.kind === 'update' && query.table === 'browser_sessions'
    );
    const sandboxIndex = queries.findIndex(
      query => query.kind === 'update' && query.table === 'sandbox_grants'
    );
    const subjectIndex = queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /clock_timestamp\(\)/i.test(query.text)
    );
    expect(batchIndex).toBeLessThan(browserIndex);
    expect(batchIndex).toBeLessThan(sandboxIndex);
    expect(batchIndex).toBeLessThan(subjectIndex);
  });

  it('preserves return counts and column-privilege boundaries in conservative mode', async () => {
    const credential = revokeEverythingTx();
    const credentialResult = await revokeEverything(
      credential.tx,
      'account-1',
      'member_removed',
      SUBJECT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const conservative = revokeEverythingTx();
    const conservativeResult = await revokeEverything(
      conservative.tx,
      'account-1',
      'member_removed',
      SUBJECT_REVOCATION_RETENTION_MINUTES,
      { environment: 'development', auditPats: true },
      'conservative'
    );

    expect(conservativeResult).toEqual(credentialResult);
    expect(conservativeResult).toMatchObject({
      browserSessions: 2,
      deviceGrants: 1,
      deviceCodes: 1,
      thirdPartyFamilies: 1,
      pats: 1,
      flaggedBotKeys: 1,
      ciTrustPolicies: 1,
      sandboxGrants: 1,
      authorizationCodes: 1,
      signInCodes: 1,
      consents: 1,
    });
    expect(conservative.queries.some(query => /idle_expires_at/i.test(query.text))).toBe(false);
    expect(conservative.queries.some(query => /third_party_refresh_tokens/i.test(query.text))).toBe(
      false
    );
    const conservativeBatch = conservative.queries.find(isExplicitFeedBatch);
    expect(conservativeBatch?.text).toContain("'grant'");
    expect(conservativeBatch?.text).toContain("'third_party_family'");
    expect(conservativeBatch?.text).toContain("'pat'");
    expect(conservativeBatch?.text).not.toContain("'workflow_grant'");
    expect(conservativeBatch?.text).not.toContain("'runtime_lease'");
    expect(
      conservative.queries.some(
        query =>
          query.table === 'workflow_grants' ||
          query.table === 'session_ingest_runtime_parents' ||
          query.table === 'runtime_delegations'
      )
    ).toBe(false);
  });
});

describe('SSF subject operations', () => {
  const SUBJECT = 'account-1';

  function operationInput(overrides: Partial<OperationInput> = {}): OperationInput {
    return {
      environment: 'development',
      workload: SSF_SIGNAL.workload,
      operation: 'revoke',
      operationId: '00000000-0000-8000-8000-000000000001',
      subject: SUBJECT,
      reason: SSF_SIGNAL.reason,
      actor: SSF_SIGNAL.actor,
      sourceVersion: 0,
      ...overrides,
    };
  }

  type Query = {
    kind: 'execute' | 'select' | 'update' | 'delete';
    table?: string;
    sql: string;
    params: unknown[];
    returning?: boolean;
    set?: Record<string, unknown>;
  };

  function applyTx(options: { account?: boolean; botKeys?: Row[]; pats?: Row[] } = {}) {
    const queries: Query[] = [];

    const execute = async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      const text = compiled.sql;
      queries.push({ kind: 'execute', sql: text, params: compiled.params });
      if (/insert\s+into\s+"uts"\."revocations"/i.test(text) && /clock_timestamp\(\)/i.test(text))
        return { rows: [{ cutoff: '2026-12-20T00:00:00Z' }], rowCount: 1 };
      if (/with recursive seeds as/i.test(text))
        return {
          rows: [
            {
              id: 'grant-1',
              parent_grant_id: null,
              account_id: SUBJECT,
              client_id: 'client-1',
              audit_environment: null,
              device_session_id: 'session-1',
              matched: true,
              session_amr: ['pwd'],
            },
          ],
          rowCount: 1,
        };
      if (
        /select\s+id\s+from\s+"uts"\."refresh_grants"/i.test(text) &&
        /idle_expires_at/i.test(text)
      )
        return { rows: [{ id: 'grant-1' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    };

    const update = (table: unknown) => {
      const name = String(getTableName(table as never));
      let where = { sql: '', params: [] as unknown[] };
      let set: Record<string, unknown> = {};
      let returning = false;
      const builder = {
        set(values: Record<string, unknown>) {
          set = values;
          return builder;
        },
        where(condition: SQL) {
          const compiled = dialect.sqlToQuery(condition);
          where = { sql: compiled.sql, params: compiled.params };
          return builder;
        },
        returning() {
          returning = true;
          return builder;
        },
        then<Result = unknown>(
          onFulfilled?: (value: unknown) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          queries.push({ kind: 'update', table: name, ...where, returning, set });
          let value: unknown = returning ? [] : { rowCount: 1 };
          if (name === 'third_party_grant_families' && returning)
            value = [{ id: 'family-1', accountId: SUBJECT, amr: ['pwd'] }];
          else if (name === 'session_ingest_runtime_parents' && returning)
            value = [{ id: 'parent-1' }];
          else if (name === 'org_bot_keys' && returning) value = options.botKeys ?? [];
          else if (name === 'personal_access_tokens' && returning) value = options.pats ?? [];
          return Promise.resolve(value).then(onFulfilled, onRejected);
        },
      };
      return builder;
    };

    const select = () => {
      let from = '';
      let joined = false;
      const builder = {
        from(table: unknown) {
          from = String(getTableName(table as never));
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
        innerJoin() {
          joined = true;
          return builder;
        },
        getSQL() {
          return sql`(SELECT 1 FROM ${sql.identifier('uts')}.${sql.identifier(from)})`;
        },
        then<Result = unknown>(
          onFulfilled?: (value: Row[]) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          queries.push({ kind: 'select', table: from, sql: '', params: [] });
          let rows: Row[] = [];
          if (from === 'accounts' && options.account !== false)
            rows = [{ status: 'active', version: '0', importVersion: null, wait: 0 }];
          else if (!joined && from === 'third_party_grant_families') rows = [{ id: 'family-1' }];
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    };

    const remove = (table: unknown) => {
      const name = String(getTableName(table as never));
      let where = { sql: '', params: [] as unknown[] };
      let returning = false;
      const builder = {
        where(condition: SQL) {
          const compiled = dialect.sqlToQuery(condition);
          where = { sql: compiled.sql, params: compiled.params };
          return builder;
        },
        returning() {
          returning = true;
          return builder;
        },
        then<Result = unknown>(
          onFulfilled?: (value: unknown) => Result,
          onRejected?: (reason: unknown) => unknown
        ) {
          queries.push({ kind: 'delete', table: name, ...where, returning });
          const value =
            returning && name === 'runtime_delegations' ? [{ id: 'lease-1' }] : { rowCount: 1 };
          return Promise.resolve(value).then(onFulfilled, onRejected);
        },
      };
      return builder;
    };

    return {
      tx: { execute, update, select, delete: remove } as unknown as UtsDb,
      queries,
    };
  }

  function auditEnvelope(query: Query | undefined): Record<string, unknown> | undefined {
    if (query === undefined) return undefined;
    for (const param of query.params) {
      if (typeof param !== 'string') continue;
      try {
        const parsed = JSON.parse(param) as Record<string, unknown>;
        if (parsed.specversion === '1.0') return parsed;
      } catch {
        // Not a JSON parameter.
      }
    }
    return undefined;
  }

  it('admits only revoke and session-ending operations under workload ssf with reason ssf_signal', () => {
    expect(SSF_REVOKE_OPERATIONS).toEqual(['revoke']);
    expect(SSF_SESSION_OPERATIONS).toEqual(['end-browser-sessions', 'end-device-sessions']);
    for (const operation of [...SSF_REVOKE_OPERATIONS, ...SSF_SESSION_OPERATIONS]) {
      expect(operationAllowed(operationInput({ operation }))).toBe(true);
    }
    expect(operationAllowed(operationInput({ operation: 'unblock' }))).toBe(false);
    expect(operationAllowed(operationInput({ operation: 'revoke-api-credentials' }))).toBe(false);
    for (const reason of UTS_SUBJECT_OPERATIONS.revoke.reasons) {
      expect(operationAllowed(operationInput({ reason }))).toBe(false);
    }
    expect(
      operationAllowed(
        operationInput({ workload: 'web', operation: 'revoke', reason: SSF_SIGNAL.reason })
      )
    ).toBe(false);
    expect(
      operationAllowed(
        operationInput({
          workload: 'web',
          operation: 'end-device-sessions',
          reason: 'apple_consent_revoked',
        })
      )
    ).toBe(true);
  });

  it('rejects an SSF operation outside the SSF allow-list with SQLSTATE 22023', async () => {
    const input = operationInput({ operation: 'revoke-api-credentials' });
    await expect(applySubjectOperation(tx, input)).rejects.toMatchObject({ sqlState: '22023' });
  });

  it('ends SSF device sessions by revoking third-party grants, all codes, sandbox grants, runtime leases and the cutoff', async () => {
    const { tx: fakeTx, queries } = applyTx();

    const result = await applySubjectOperation(
      fakeTx,
      operationInput({ operation: 'end-device-sessions' })
    );

    expect(result).toMatchObject({ outcome: 'applied' });
    const cutoff = queries.findIndex(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
        /clock_timestamp\(\)/i.test(query.sql)
    );
    expect(cutoff).toBeGreaterThan(-1);
    expect(queries[cutoff]?.params).toContain(SUBJECT_REVOCATION_RETENTION_MINUTES);
    expect(queries.some(query => query.kind === 'update' && query.table === 'accounts')).toBe(true);

    const deviceCodes = queries.find(
      query => query.kind === 'update' && query.table === 'device_codes'
    );
    expect(deviceCodes).toBeDefined();
    expect(deviceCodes?.sql).not.toMatch(/https:\/\/%/i);
    expect(deviceCodes?.params).toContain(SUBJECT);

    const families = queries.find(
      query => query.kind === 'update' && query.table === 'third_party_grant_families'
    );
    expect(families).toBeDefined();
    expect(families?.set?.revokeReason).toBe('session_ended');

    const authorizationCodes = queries.find(
      query => query.kind === 'delete' && query.table === 'authorization_codes'
    );
    expect(authorizationCodes).toBeDefined();
    expect(authorizationCodes?.params).toEqual(expect.arrayContaining([SUBJECT, 'issued']));

    expect(queries.some(query => query.kind === 'update' && query.table === 'sandbox_grants')).toBe(
      true
    );
    expect(
      queries.some(
        query => query.kind === 'update' && query.table === 'session_ingest_runtime_parents'
      )
    ).toBe(true);
    expect(
      queries.some(query => query.kind === 'delete' && query.table === 'runtime_delegations')
    ).toBe(true);

    const runtimeFeed = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
        /'runtime_lease'/i.test(query.sql)
    );
    expect(runtimeFeed).toBeDefined();
    expect(runtimeFeed?.sql).not.toMatch(/union all/i);
    expect(JSON.stringify(runtimeFeed?.params)).toContain('parent-1');
    expect(JSON.stringify(runtimeFeed?.params)).toContain('lease-1');

    const audit = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."audit_events"/i.test(query.sql) &&
        query.params.includes('ai.kilo.uts.device_sessions.ended')
    );
    expect(audit).toBeDefined();
    expect(auditEnvelope(audit)).toMatchObject({
      type: 'ai.kilo.uts.device_sessions.ended',
      data: {
        attributes: {
          reason: 'ssf_signal',
          deviceGrants: 1,
          deviceCodes: 1,
          thirdPartyFamilies: 1,
          authorizationCodes: 1,
          sandboxGrants: 1,
          runtimeLeases: 2,
        },
      },
    });
  });

  it('leaves non-SSF end-device-sessions scoped to first-party grants and native codes', async () => {
    const { tx: fakeTx, queries } = applyTx();

    const result = await applySubjectOperation(
      fakeTx,
      operationInput({
        workload: 'web',
        operation: 'end-device-sessions',
        reason: 'apple_consent_revoked',
        actor: 'system:apple-notification',
      })
    );

    expect(result).toMatchObject({ outcome: 'applied' });
    expect(
      queries.some(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
          /clock_timestamp\(\)/i.test(query.sql)
      )
    ).toBe(false);
    expect(queries.some(query => query.kind === 'update' && query.table === 'accounts')).toBe(
      false
    );
    const deviceCodes = queries.find(
      query => query.kind === 'update' && query.table === 'device_codes'
    );
    expect(deviceCodes?.sql).toMatch(/not like\s+'https:\/\/%'/i);
    expect(deviceCodes?.params).toEqual(expect.arrayContaining([SUBJECT, 'approved']));
    expect(queries.some(query => query.table === 'third_party_grant_families')).toBe(false);
    expect(queries.some(query => query.table === 'sandbox_grants')).toBe(false);
    expect(queries.some(query => query.table === 'session_ingest_runtime_parents')).toBe(false);
    expect(queries.some(query => query.table === 'runtime_delegations')).toBe(false);
    const authorizationCodes = queries.find(
      query => query.kind === 'delete' && query.table === 'authorization_codes'
    );
    expect(authorizationCodes?.sql).toMatch(/client_kind/i);
    expect(authorizationCodes?.sql).not.toMatch(/https:\/\/%/i);
    const audit = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."audit_events"/i.test(query.sql) &&
        query.params.includes('ai.kilo.uts.device_sessions.ended')
    );
    expect(auditEnvelope(audit)).toMatchObject({
      type: 'ai.kilo.uts.device_sessions.ended',
      data: {
        attributes: {
          reason: 'apple_consent_revoked',
          deviceGrants: 1,
          deviceCodes: 1,
          authorizationCodes: 1,
        },
      },
    });
  });

  describe('revoke-api-credentials for managed service accounts', () => {
    const SERVICE_ACCOUNT = 'bot-sa-00000000-0000-4000-8000-000000000001';

    function revokeCredentialsInput(overrides: Partial<OperationInput> = {}): OperationInput {
      return operationInput({
        workload: 'web',
        operation: 'revoke-api-credentials',
        reason: 'staff_api_reset',
        actor: 'system:web',
        subject: SERVICE_ACCOUNT,
        ...overrides,
      });
    }

    it('revokes bound bot keys without an accounts row and records the feed receipt', async () => {
      const { tx: fakeTx, queries } = applyTx({
        account: false,
        botKeys: [{ id: 'key-1', org: 'org-1' }],
      });
      storeMocks.recordOperation.mockClear();
      storeMocks.feedEntriesOfTransaction.mockResolvedValue([]);

      const operation = revokeCredentialsInput();
      await expect(applySubjectOperation(fakeTx, operation)).resolves.toEqual({
        outcome: 'applied',
        feedEntries: [],
      });

      const keysUpdate = queries.find(
        query => query.kind === 'update' && query.table === 'org_bot_keys'
      );
      expect(keysUpdate?.set).toMatchObject({
        status: 'revoked',
        revokedBy: SERVICE_ACCOUNT,
      });
      expect(keysUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'revoked']));

      const botKeyAudit = queries.find(
        query => query.kind === 'execute' && query.params.includes('ai.kilo.uts.bot_key.revoked')
      );
      expect(botKeyAudit).toBeDefined();
      expect(botKeyAudit?.params).toContain(SERVICE_ACCOUNT);
      expect(auditEnvelope(botKeyAudit)).toMatchObject({
        type: 'ai.kilo.uts.bot_key.revoked',
        data: {
          classUid: 6003,
          activityId: 4,
          actor: { kind: 'system', id: 'uts' },
          attributes: { botKeyId: 'key-1', org: 'org-1', reason: 'staff_api_reset' },
        },
      });

      const feed = queries.find(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
          /'bot_key'/i.test(query.sql)
      );
      expect(feed).toBeDefined();
      expect(feed?.sql).toMatch(/now\(\) \+ interval '15 minutes'/i);
      expect(feed?.params).toContain('key-1');

      const apiAudit = queries.find(
        query =>
          query.kind === 'execute' && query.params.includes('ai.kilo.uts.api_credentials.revoked')
      );
      expect(apiAudit).toBeDefined();
      expect(auditEnvelope(apiAudit)).toMatchObject({
        type: 'ai.kilo.uts.api_credentials.revoked',
        data: {
          attributes: {
            reason: 'staff_api_reset',
            revokedBotKeys: 1,
          },
        },
      });

      expect(
        queries.some(
          query =>
            query.kind === 'execute' &&
            /insert\s+into\s+"uts"\."subject_tombstones"/i.test(query.sql)
        )
      ).toBe(false);
      expect(storeMocks.recordOperation).toHaveBeenCalledWith(
        fakeTx,
        operation.operationId,
        'revoke_api_credentials',
        SERVICE_ACCOUNT,
        operation.sourceVersion,
        []
      );
    });

    it('returns already_applied without audits or feed entries when no bot key is active', async () => {
      const { tx: fakeTx, queries } = applyTx({ account: false, botKeys: [] });
      storeMocks.recordOperation.mockClear();

      await expect(applySubjectOperation(fakeTx, revokeCredentialsInput())).resolves.toEqual({
        outcome: 'already_applied',
        feedEntries: [],
      });

      expect(
        queries.some(
          query =>
            query.params.includes('ai.kilo.uts.bot_key.revoked') ||
            query.params.includes('ai.kilo.uts.api_credentials.revoked')
        )
      ).toBe(false);
      expect(
        queries.some(
          query =>
            query.kind === 'execute' &&
            /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
            /'bot_key'/i.test(query.sql)
        )
      ).toBe(false);
      expect(storeMocks.recordOperation).toHaveBeenCalledWith(
        fakeTx,
        '00000000-0000-8000-8000-000000000001',
        'revoke_api_credentials',
        SERVICE_ACCOUNT,
        0,
        []
      );
    });

    it('revokes both PATs and bound bot keys when the service account has an accounts row', async () => {
      const { tx: fakeTx, queries } = applyTx({
        botKeys: [{ id: 'key-1', org: 'org-1' }],
        pats: [{ id: 'pat-1', hash: new Uint8Array(32).fill(1) }],
      });

      const result = await applySubjectOperation(fakeTx, revokeCredentialsInput());
      expect(result).toMatchObject({ outcome: 'applied' });

      expect(
        queries.some(query => query.kind === 'update' && query.table === 'personal_access_tokens')
      ).toBe(true);
      expect(queries.some(query => query.kind === 'update' && query.table === 'org_bot_keys')).toBe(
        true
      );

      const botKeyFeed = queries.find(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
          /'bot_key'/i.test(query.sql)
      );
      expect(botKeyFeed?.params).toContain('key-1');
      const patFeed = queries.find(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.sql) &&
          /'pat'/i.test(query.sql)
      );
      expect(JSON.stringify(patFeed?.params)).toContain('pat-1');
      expect(
        queries.some(
          query => query.kind === 'execute' && query.params.includes('ai.kilo.uts.bot_key.revoked')
        )
      ).toBe(true);
      const apiAudit = queries.find(
        query =>
          query.kind === 'execute' && query.params.includes('ai.kilo.uts.api_credentials.revoked')
      );
      expect(auditEnvelope(apiAudit)).toMatchObject({
        type: 'ai.kilo.uts.api_credentials.revoked',
        data: { attributes: { pats: 1, revokedBotKeys: 1 } },
      });
    });

    it('keeps non-service-account revoke-api-credentials absent when there is no accounts row', async () => {
      const { tx: fakeTx, queries } = applyTx({ account: false });

      const result = await applySubjectOperation(
        fakeTx,
        revokeCredentialsInput({ subject: 'human-1' })
      );
      expect(result).toMatchObject({ outcome: 'no_subject' });
      expect(queries.some(query => query.kind === 'update' && query.table === 'org_bot_keys')).toBe(
        false
      );
    });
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
    expect(audits[0].text.match(/::jsonb/g)).toHaveLength(2);
    const envelopes = jsonParams(audits[0]).filter(object => object.specversion === '1.0');
    const attributes = envelopes.map(envelope => (envelope.data as Row).attributes);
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
