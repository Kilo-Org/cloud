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
} from '../../src/subjects/revoke-store';

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: async () => undefined,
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
  recordOperation: async () => undefined,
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
  whereSql?: string;
};

function revokeEverythingTx(options: { account?: Row; boundBotKeys?: Row[] } = {}) {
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
    let where: unknown;
    const builder = {
      set() {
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
        const compiled =
          where === undefined
            ? { sql: '', params: [] as unknown[] }
            : dialect.sqlToQuery(where as SQL);
        queries.push({
          kind: 'update',
          table: name,
          text: '',
          params: compiled.params,
          whereSql: compiled.sql,
        });
        let value: unknown = hasReturning ? [] : { rowCount: 1 };
        if (name === 'personal_access_tokens' && hasReturning)
          value = [{ id: 'pat-1', hash: new Uint8Array(32) }];
        else if (name === 'third_party_grant_families' && hasReturning)
          value = /"consent_id"/i.test(compiled.sql)
            ? [{ id: 'sa-consent-family-1' }]
            : /"service_account_id"/i.test(compiled.sql)
              ? [{ id: 'sa-family-1' }]
              : [{ id: 'family-1', accountId: 'account-1', amr: ['pwd'] }];
        else if (name === 'third_party_consents' && hasReturning) value = [{ id: 'consent-1' }];
        else if (name === 'oidc_trust_policies' && hasReturning) value = [{ id: 'oidc-1' }];
        else if (name === 'org_bot_keys' && hasReturning) {
          const boundUpdate = /"bot_user_id"\s*=\s*\$/.test(compiled.sql);
          if (options.boundBotKeys !== undefined) value = boundUpdate ? options.boundBotKeys : [];
          else
            value = [
              {
                id: 'key-1',
                org: 'org-1',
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
        return sql`(SELECT 1 FROM ${sql.identifier('uts')}.${sql.identifier(from)})`;
      },
      then<Result = unknown>(
        onFulfilled?: (value: Row[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled =
          where === undefined
            ? { sql: '', params: [] as unknown[] }
            : dialect.sqlToQuery(where as SQL);
        queries.push({
          kind: 'select',
          table: from,
          text: '',
          params: compiled.params,
          whereSql: compiled.sql,
        });
        const rows: Row[] =
          from === 'third_party_grant_families'
            ? [{ id: 'family-1' }]
            : from === 'third_party_consents'
              ? [{ id: 'consent-1' }]
              : from === 'accounts' && options.account !== undefined
                ? [
                    {
                      status: 'active',
                      version: 1,
                      importVersion: null,
                      wait: 0,
                      ...options.account,
                    },
                  ]
                : [];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const remove = (table: unknown) => {
    const name = String(getTableName(table as never));
    let where: unknown;
    const builder = {
      where(condition: unknown) {
        where = condition;
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled =
          where === undefined
            ? { sql: '', params: [] as unknown[] }
            : dialect.sqlToQuery(where as SQL);
        queries.push({
          kind: 'delete',
          table: name,
          text: '',
          params: compiled.params,
          whereSql: compiled.sql,
        });
        return Promise.resolve({ rowCount: 1 }).then(onFulfilled, onRejected);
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

describe('managed service account subject operations', () => {
  const SERVICE_ACCOUNT = 'bot-sa-00000000-0000-0000-0000-000000000001';

  function operationInput(operation: 'revoke' | 'revoke-api-credentials') {
    return {
      workload: 'web',
      environment: 'development',
      operation,
      operationId: '00000000-0000-0000-0000-000000000099',
      subject: SERVICE_ACCOUNT,
      reason: operation === 'revoke' ? 'access_block' : 'staff_api_reset',
      actor: 'admin-1',
      sourceVersion: 1,
    } as const;
  }

  it('revokes delegated OAuth, OIDC policies, and bound bot keys without an accounts row', async () => {
    const boundKey = {
      id: 'key-1',
      org: 'org-1',
      tokenHash: new Uint8Array(32).fill(9),
    };
    const { tx, queries } = revokeEverythingTx({ boundBotKeys: [boundKey] });

    const result = await applySubjectOperation(tx, operationInput('revoke'));

    expect(result.outcome).toBe('applied');
    expect(
      queries.some(query => query.kind === 'select' && query.table === 'subject_tombstones')
    ).toBe(false);

    const queryFor = (kind: RecordedQuery['kind'], table: string, pattern: RegExp) =>
      queries.find(
        query => query.kind === kind && query.table === table && pattern.test(query.whereSql ?? '')
      );

    const directFamilyUpdate = queryFor(
      'update',
      'third_party_grant_families',
      /"service_account_id"/
    );
    expect(directFamilyUpdate?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(directFamilyUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'active']));

    const consentSelect = queryFor('select', 'third_party_consents', /"service_account_id"/);
    expect(consentSelect?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(consentSelect?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'active']));

    const consentFamilyUpdate = queryFor('update', 'third_party_grant_families', /"consent_id"/);
    expect(consentFamilyUpdate?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(consentFamilyUpdate?.params).toEqual(expect.arrayContaining(['consent-1', 'active']));

    const consentUpdate = queryFor('update', 'third_party_consents', /"service_account_id"/);
    expect(consentUpdate?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(consentUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'active']));

    const consentSelectIndex = queries.indexOf(consentSelect!);
    const consentFamilyUpdateIndex = queries.indexOf(consentFamilyUpdate!);
    const consentUpdateIndex = queries.indexOf(consentUpdate!);
    expect(consentSelectIndex).toBeGreaterThan(-1);
    expect(consentFamilyUpdateIndex).toBeGreaterThan(consentSelectIndex);
    expect(consentUpdateIndex).toBeGreaterThan(consentFamilyUpdateIndex);

    const codeDelete = queryFor('delete', 'authorization_codes', /"service_account_id"/);
    expect(codeDelete?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(codeDelete?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'issued']));

    const oidcUpdate = queryFor('update', 'oidc_trust_policies', /"bot_user_id"/);
    expect(oidcUpdate?.whereSql).toMatch(/"status"\s*=\s*\$/);
    expect(oidcUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT, 'active']));

    const botKeyUpdate = queryFor('update', 'org_bot_keys', /"bot_user_id"\s*=\s*\$/);
    expect(botKeyUpdate?.whereSql).toMatch(/<> 'revoked'/);
    expect(botKeyUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT]));

    const feedWrites = queries.filter(
      query => query.kind === 'execute' && /insert\s+into\s+"uts"\."revocations"/i.test(query.text)
    );
    expect(feedWrites.some(query => /'bot_key'/i.test(query.text))).toBe(true);
    expect(feedWrites.some(query => /'third_party_family'/i.test(query.text))).toBe(true);
    expect(feedWrites.some(query => /'grant'/i.test(query.text))).toBe(true);
    expect(
      feedWrites.some(
        query =>
          /'third_party_family'/i.test(query.text) &&
          JSON.stringify(query.params).includes('sa-family-1') &&
          JSON.stringify(query.params).includes('sa-consent-family-1')
      )
    ).toBe(true);
    expect(
      feedWrites.some(
        query =>
          /'bot_key'/i.test(query.text) &&
          JSON.stringify(query.params).includes('key-1') &&
          /now\(\) \+ interval '15 minutes'/i.test(query.text)
      )
    ).toBe(true);
    expect(
      feedWrites.some(
        query =>
          /'subject'/.test(query.text) && JSON.stringify(query.params).includes(SERVICE_ACCOUNT)
      )
    ).toBe(true);
    expect(feedWrites.some(query => /'blocked_account'/i.test(query.text))).toBe(true);

    const auditEnvelopes = queries
      .filter(
        query =>
          query.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(query.text)
      )
      .flatMap(query =>
        query.params
          .filter((param): param is string => typeof param === 'string')
          .flatMap(param => {
            try {
              return [JSON.parse(param) as Row];
            } catch {
              return [];
            }
          })
      );
    const auditTypes = auditEnvelopes.map(envelope => envelope.type as string | undefined);
    expect(auditTypes).toContain('ai.kilo.uts.bot_key.revoked');
    expect(auditTypes).toContain('ai.kilo.uts.subject.revoked');
    expect(
      auditEnvelopes
        .filter(envelope => envelope.type === 'ai.kilo.uts.bot_key.revoked')
        .map(envelope => (envelope.data as Row).attributes)
    ).toContainEqual(expect.objectContaining({ botKeyId: 'key-1' }));
  });

  it('revokes bound bot keys on revoke-api-credentials without an accounts row', async () => {
    const boundKey = {
      id: 'key-1',
      org: 'org-1',
      tokenHash: new Uint8Array(32).fill(9),
    };
    const { tx, queries } = revokeEverythingTx({ boundBotKeys: [boundKey] });

    const result = await applySubjectOperation(tx, operationInput('revoke-api-credentials'));

    expect(result.outcome).toBe('applied');
    const botKeyUpdate = queries.find(
      query =>
        query.kind === 'update' &&
        query.table === 'org_bot_keys' &&
        /"bot_user_id"\s*=\s*\$/.test(query.whereSql ?? '')
    );
    expect(botKeyUpdate?.whereSql).toMatch(/<> 'revoked'/);
    expect(botKeyUpdate?.params).toEqual(expect.arrayContaining([SERVICE_ACCOUNT]));
    expect(
      queries.some(query => query.kind === 'update' && query.table === 'oidc_trust_policies')
    ).toBe(false);
    expect(
      queries.some(query => query.kind === 'select' && query.table === 'subject_tombstones')
    ).toBe(false);
    expect(
      queries.some(
        query =>
          query.kind === 'execute' &&
          /insert\s+into\s+"uts"\."revocations"/i.test(query.text) &&
          /'bot_key'/i.test(query.text) &&
          JSON.stringify(query.params).includes('key-1')
      )
    ).toBe(true);
    const auditEnvelopes = queries
      .filter(
        query =>
          query.kind === 'execute' && /insert\s+into\s+"uts"\."audit_events"/i.test(query.text)
      )
      .flatMap(query =>
        query.params
          .filter((param): param is string => typeof param === 'string')
          .flatMap(param => {
            try {
              return [JSON.parse(param) as Row];
            } catch {
              return [];
            }
          })
      );
    expect(
      auditEnvelopes.some(
        envelope => (envelope.type as string | undefined) === 'ai.kilo.uts.bot_key.revoked'
      )
    ).toBe(true);
    expect(
      auditEnvelopes.some(
        envelope => (envelope.type as string | undefined) === 'ai.kilo.uts.api_credentials.revoked'
      )
    ).toBe(true);
  });

  it('runs no service-account or OIDC queries for a human subject operation', async () => {
    const { tx, queries } = revokeEverythingTx({ account: { version: 1 } });

    const result = await applySubjectOperation(tx, {
      ...operationInput('revoke'),
      subject: 'account-1',
    });

    expect(result.outcome).toBe('applied');
    expect(
      queries.some(
        query =>
          query.table === 'oidc_trust_policies' ||
          /service_account_id/i.test(query.text) ||
          /service_account_id/i.test(query.whereSql ?? '')
      )
    ).toBe(false);
  });
});
