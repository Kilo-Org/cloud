import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { writeAuditEvent, writeAuditEvents } from '../../src/audit/write';
import type { UtsDb } from '../../src/db/client';
import {
  applySubjectOperation,
  botKeyStopsAt,
  flagBotKeys,
  revokeEverything,
  revokePats,
  revokeServiceAccountOAuth,
} from '../../src/subjects/revoke-store';

type Compiled = { text: string; params: unknown[] };
type Row = Record<string, unknown>;

const dialect = new PgDialect();
const SERVICE_ACCOUNT = 'bot-sa-11111111-1111-4111-8111-111111111111';

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: async () => undefined,
  lockAccount: async () => [],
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
  replayFeedEntries: async () => [],
  recordOperation: async () => undefined,
}));

vi.mock('../../src/revocation/store', () => ({
  feedEntriesOfTransaction: async () => [],
}));

function compileCondition(condition: unknown): Compiled {
  if (condition === undefined || condition === null) return { text: '', params: [] };
  try {
    const compiled = dialect.sqlToQuery(condition as never);
    return { text: compiled.sql, params: compiled.params as unknown[] };
  } catch {
    return { text: '', params: [] };
  }
}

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
  setValues?: unknown;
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
      const ids = Array.isArray(compiled.params[0]) ? (compiled.params[0] as string[]) : [];
      return { rows: ids.map(id => ({ id })), rowCount: ids.length };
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
    let where: unknown;
    let setValues: unknown;
    const builder = {
      set(values: unknown) {
        setValues = values;
        return builder;
      },
      where(condition: unknown) {
        where = condition;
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
        const compiled = compileCondition(where);
        queries.push({
          kind: 'update',
          table: name,
          text: `update "uts"."${name}"${compiled.text ? ` where ${compiled.text}` : ''}`,
          params: compiled.params,
          setValues,
        });
        let value: unknown = hasReturning ? [] : { rowCount: 1 };
        if (name === 'personal_access_tokens' && hasReturning)
          value = compiled.params.includes(SERVICE_ACCOUNT)
            ? []
            : [{ id: 'pat-1', hash: new Uint8Array(32) }];
        else if (name === 'third_party_grant_families' && hasReturning) {
          if (/"consent_id"/i.test(compiled.text) && compiled.params.includes('sa-consent-1'))
            value = [{ id: 'sa-linked-family-1', accountId: 'human-1', amr: ['pwd'] }];
          else if (
            /"service_account_id"/i.test(compiled.text) &&
            compiled.params.includes(SERVICE_ACCOUNT)
          )
            value = [{ id: 'sa-family-1', accountId: 'human-1', amr: ['pwd'] }];
          else if (/"account_id"/i.test(compiled.text) && compiled.params.includes('account-1'))
            value = [{ id: 'family-1', accountId: 'account-1', amr: ['pwd'] }];
        } else if (name === 'third_party_consents' && hasReturning) {
          if (
            /"service_account_id"/i.test(compiled.text) &&
            compiled.params.includes(SERVICE_ACCOUNT)
          )
            value = [{ id: 'sa-consent-1' }];
        } else if (name === 'third_party_consents' && !hasReturning) {
          if (/"account_id"/i.test(compiled.text) && compiled.params.includes(SERVICE_ACCOUNT))
            value = { rowCount: 0 };
        } else if (name === 'oidc_trust_policies' && hasReturning) {
          if (/"bot_user_id"/i.test(compiled.text) && compiled.params.includes(SERVICE_ACCOUNT))
            value = [{ id: 'policy-1', orgId: 'org-1' }];
        } else if (name === 'org_bot_keys' && hasReturning) {
          if (/"bot_user_id"\s*=/i.test(compiled.text) && compiled.params.includes(SERVICE_ACCOUNT))
            value = [
              {
                id: 'sa-key-1',
                org: 'org-1',
                orgId: 'org-1',
                tokenHash: new Uint8Array(32),
                stopsAt: '2026-12-26T00:00:00Z',
              },
            ];
          else if (/created_by/i.test(compiled.text) && !compiled.params.includes(SERVICE_ACCOUNT))
            value = [
              {
                id: 'key-1',
                org: 'org-1',
                orgId: 'org-1',
                tokenHash: new Uint8Array(32),
                stopsAt: '2026-12-26T00:00:00Z',
              },
            ];
        } else if (name === 'browser_sessions' && hasReturning) value = [{ id: 'browser-1' }];
        return Promise.resolve(value).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const select = () => {
    let from = '';
    let where: unknown;
    const builder = {
      from(table: unknown) {
        from = String(getTableName(table as never));
        return builder;
      },
      where(condition: unknown) {
        where = condition;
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
        const compiled = compileCondition(where);
        return sql`(SELECT 1 FROM ${sql.identifier('uts')}.${sql.identifier(from)}${
          compiled.text ? sql` WHERE ${where as never}` : sql``
        })`;
      },
      then<Result = unknown>(
        onFulfilled?: (value: Row[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = compileCondition(where);
        queries.push({
          kind: 'select',
          table: from,
          text: `select from "uts"."${from}"${compiled.text ? ` where ${compiled.text}` : ''}`,
          params: compiled.params,
        });
        let rows: Row[] = [];
        if (from === 'third_party_grant_families') {
          if (/"consent_id"/i.test(compiled.text) && compiled.params.includes('sa-consent-1'))
            rows = [{ id: 'sa-linked-family-1' }];
          else if (
            /"service_account_id"/i.test(compiled.text) &&
            compiled.params.includes(SERVICE_ACCOUNT)
          )
            rows = [{ id: 'sa-family-1' }];
          else if (/"account_id"/i.test(compiled.text) && compiled.params.includes('account-1'))
            rows = [{ id: 'family-1' }];
          else if (
            /"id"\s+in\s*\(/i.test(compiled.text) &&
            compiled.params.includes('sa-family-1') &&
            compiled.params.includes('sa-linked-family-1')
          )
            rows = [
              { id: 'sa-family-1', clientId: 'client-sa' },
              { id: 'sa-linked-family-1', clientId: 'client-sa-linked' },
            ];
        } else if (from === 'third_party_consents') {
          if (
            /"service_account_id"/i.test(compiled.text) &&
            compiled.params.includes(SERVICE_ACCOUNT)
          )
            rows = [{ id: 'sa-consent-1' }];
        }
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where: unknown;
    let hasReturning = false;
    const builder = {
      where(condition: unknown) {
        where = condition;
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
        const compiled = compileCondition(where);
        queries.push({
          kind: 'delete',
          table: name,
          text: `delete from "uts"."${name}"${compiled.text ? ` where ${compiled.text}` : ''}`,
          params: compiled.params,
        });
        let value: unknown = { rowCount: 1 };
        if (!hasReturning && name === 'authorization_codes') {
          value = {
            rowCount:
              /"account_id"/i.test(compiled.text) && compiled.params.includes(SERVICE_ACCOUNT)
                ? 0
                : 1,
          };
        } else if (hasReturning && name === 'authorization_codes') {
          if (
            /"service_account_id"/i.test(compiled.text) &&
            compiled.params.includes(SERVICE_ACCOUNT)
          )
            value = [{ codeHash: 'sa-code-1' }];
          else if (/"account_id"/i.test(compiled.text) && compiled.params.includes(SERVICE_ACCOUNT))
            value = [];
          else value = [{ codeHash: 'code-1' }];
        } else if (hasReturning) {
          value = [{ codeHash: 'code-1' }];
        }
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

describe('revokeEverything', () => {
  it('defers every revocation-feed write until non-feed mutations, eligibility reads and audits complete', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'member_removed',
      70,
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
    expect(queries[subjectIndex]?.params).toContain(70);
  });

  it('writes deferred grant, third_party_family and pat entries in one batched insert', async () => {
    const { tx, queries } = revokeEverythingTx();

    await revokeEverything(
      tx,
      'account-1',
      'member_removed',
      70,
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

  it('preserves return counts and column-privilege boundaries in conservative mode', async () => {
    const credential = revokeEverythingTx();
    const credentialResult = await revokeEverything(
      credential.tx,
      'account-1',
      'member_removed',
      70,
      { environment: 'development', auditPats: true },
      'credential'
    );

    const conservative = revokeEverythingTx();
    const conservativeResult = await revokeEverything(
      conservative.tx,
      'account-1',
      'member_removed',
      70,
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
  });
});

describe('service-account credential revocation', () => {
  it('publishes every revoked family in conservative mode without a feed collector', async () => {
    const { tx, queries } = revokeEverythingTx();

    const result = await revokeServiceAccountOAuth(tx, SERVICE_ACCOUNT, 'member_removed', {
      feedMode: 'conservative',
    });

    expect(result.families).toBe(2);
    expect(result.revokedFamilies).toEqual([
      { id: 'sa-family-1', clientId: 'client-sa' },
      { id: 'sa-linked-family-1', clientId: 'client-sa-linked' },
    ]);
    expect(
      queries.some(query => /idle_expires_at|third_party_refresh_tokens/i.test(query.text))
    ).toBe(false);
    const familyFeeds = queries.filter(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /'third_party_family'/i.test(query.text)
    );
    expect(familyFeeds).toHaveLength(2);
    expect(JSON.stringify(familyFeeds.map(query => query.params))).toContain('sa-family-1');
    expect(JSON.stringify(familyFeeds.map(query => query.params))).toContain('sa-linked-family-1');
  });

  it('revokes delegated OAuth state, OIDC policies, auth codes, and bot keys in revokeEverything', async () => {
    const { tx, queries } = revokeEverythingTx();

    const result = await revokeEverything(
      tx,
      SERVICE_ACCOUNT,
      'member_removed',
      70,
      { environment: 'development' },
      'credential'
    );

    expect(result).toMatchObject({
      oidcPolicies: 1,
      botKeys: 1,
      authorizationCodes: 1,
      thirdPartyFamilies: 2,
      consents: 1,
      pats: 0,
      flaggedBotKeys: 0,
    });

    const policyUpdate = queries.find(
      query =>
        query.kind === 'update' &&
        query.table === 'oidc_trust_policies' &&
        /bot_user_id/i.test(query.text)
    );
    expect(policyUpdate?.text).toMatch(/bot_user_id/i);
    expect(policyUpdate?.text).toMatch(/status/i);
    expect(policyUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'active']));
    expect(policyUpdate?.setValues).toMatchObject({
      status: 'revoked',
      revokedBy: SERVICE_ACCOUNT,
    });
    const botKeyUpdate = queries.find(
      query =>
        query.kind === 'update' && query.table === 'org_bot_keys' && /bot_user_id/i.test(query.text)
    );
    expect(botKeyUpdate?.text).toMatch(/bot_user_id/i);
    expect(botKeyUpdate?.text).toMatch(/status/i);
    expect(botKeyUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'revoked']));
    expect(botKeyUpdate?.setValues).toMatchObject({
      status: 'revoked',
      revokedBy: SERVICE_ACCOUNT,
    });
    const serviceAccountCodeDelete = queries.find(
      query =>
        query.kind === 'delete' &&
        query.table === 'authorization_codes' &&
        /service_account_id/i.test(query.text)
    );
    expect(serviceAccountCodeDelete?.text).toMatch(/service_account_id/i);
    expect(serviceAccountCodeDelete?.text).toMatch(/status/i);
    expect(serviceAccountCodeDelete?.params).toEqual(
      expect.arrayContaining([SERVICE_ACCOUNT, 'issued'])
    );
    const humanCodeDelete = queries.find(
      query =>
        query.kind === 'delete' &&
        query.table === 'authorization_codes' &&
        /"account_id"/i.test(query.text)
    );
    expect(humanCodeDelete?.params).toContain(SERVICE_ACCOUNT);
    expect(
      queries.some(
        query =>
          query.kind === 'update' &&
          query.table === 'third_party_consents' &&
          /service_account_id/i.test(query.text)
      )
    ).toBe(true);

    const policyAudit = queries.find(
      query =>
        query.kind === 'execute' &&
        /audit_events/i.test(query.text) &&
        query.params.includes('ai.kilo.uts.oidc_policy.revoked')
    );
    expect(policyAudit?.params).toContain(SERVICE_ACCOUNT);
    expect(
      jsonParams(policyAudit ?? { text: '', params: [] }).some(envelope => {
        const attributes = (envelope.data as Row | undefined)?.attributes as Row | undefined;
        return attributes?.policyId === 'policy-1';
      })
    ).toBe(true);
    const botKeyAudit = queries.find(
      query =>
        query.kind === 'execute' &&
        /audit_events/i.test(query.text) &&
        query.params.includes('ai.kilo.uts.bot_key.revoked')
    );
    expect(botKeyAudit?.params).toContain(SERVICE_ACCOUNT);
    expect(
      jsonParams(botKeyAudit ?? { text: '', params: [] }).some(envelope => {
        const attributes = (envelope.data as Row | undefined)?.attributes as Row | undefined;
        return attributes?.botKeyId === 'sa-key-1';
      })
    ).toBe(true);

    const feedBatch = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /'bot_key'/i.test(query.text)
    );
    expect(feedBatch?.text).toContain("'grant'");
    expect(feedBatch?.text).toContain("'third_party_family'");
    expect(JSON.stringify(feedBatch?.params)).toContain('policy-1');
    expect(JSON.stringify(feedBatch?.params)).toContain('sa-key-1');
    expect(JSON.stringify(feedBatch?.params)).toContain('sa-family-1');
    expect(JSON.stringify(feedBatch?.params)).toContain('sa-linked-family-1');
  });

  it('revokes managed service-account subject credentials without an accounts row', async () => {
    const { tx, queries } = revokeEverythingTx();

    const result = await applySubjectOperation(tx, {
      environment: 'development',
      workload: 'web',
      operation: 'revoke',
      operationId: '00000000-0000-4000-8000-000000000010',
      subject: SERVICE_ACCOUNT,
      reason: 'access_block',
      actor: 'staff-1',
      sourceVersion: 2,
    });

    expect(result).toEqual({ outcome: 'applied', feedEntries: [] });
    expect(
      queries.some(
        query =>
          query.kind === 'update' &&
          query.table === 'oidc_trust_policies' &&
          /bot_user_id/i.test(query.text)
      )
    ).toBe(true);
    expect(
      queries.some(
        query =>
          query.kind === 'update' &&
          query.table === 'org_bot_keys' &&
          /bot_user_id/i.test(query.text)
      )
    ).toBe(true);
    expect(
      queries.some(
        query =>
          query.kind === 'delete' &&
          query.table === 'authorization_codes' &&
          /service_account_id/i.test(query.text)
      )
    ).toBe(true);
    const subjectAudit = queries.find(
      query =>
        query.kind === 'execute' &&
        /audit_events/i.test(query.text) &&
        query.params.includes('ai.kilo.uts.subject.revoked')
    );
    expect(subjectAudit?.params).toContain(SERVICE_ACCOUNT);
  });

  it('revokes managed service-account bound bot keys on revoke-api-credentials without an accounts row', async () => {
    const { tx, queries } = revokeEverythingTx();

    const result = await applySubjectOperation(tx, {
      environment: 'development',
      workload: 'web',
      operation: 'revoke-api-credentials',
      operationId: '00000000-0000-4000-8000-000000000011',
      subject: SERVICE_ACCOUNT,
      reason: 'staff_api_reset',
      actor: 'staff-1',
      sourceVersion: 3,
    });

    expect(result).toEqual({ outcome: 'applied', feedEntries: [] });
    const botKeyUpdate = queries.find(
      query =>
        query.kind === 'update' && query.table === 'org_bot_keys' && /bot_user_id/i.test(query.text)
    );
    expect(botKeyUpdate?.setValues).toMatchObject({
      status: 'revoked',
      revokedBy: SERVICE_ACCOUNT,
    });
    const botKeyAudit = queries.find(
      query =>
        query.kind === 'execute' &&
        /audit_events/i.test(query.text) &&
        query.params.includes('ai.kilo.uts.bot_key.revoked')
    );
    expect(botKeyAudit?.params).toContain(SERVICE_ACCOUNT);
    const feedInsert = queries.find(
      query =>
        query.kind === 'execute' &&
        /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
        /'bot_key'/i.test(query.text)
    );
    expect(JSON.stringify(feedInsert?.params)).toContain('sa-key-1');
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
