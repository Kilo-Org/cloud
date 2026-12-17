import { describe, expect, it, vi } from 'vitest';
import { UTS_EXCHANGE_POLICY, type WorkGrantExchangeRule } from '@kilocode/uts-contracts';
import { workSourceChain } from '../../src/sso-authority/prefetch';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { workSources } from '../../src/workflow-grants/work-source-store';

type FakeQuery = {
  fields: string[];
  params: unknown[];
  joins: number;
  leftJoins: number;
  forMode: string | undefined;
  text: string | undefined;
};

type Resolver = (query: FakeQuery) => unknown[];

function sqlValues(value: unknown, out: unknown[] = []): unknown[] {
  if (value === null || typeof value !== 'object') return out;
  const chunk = value as { queryChunks?: unknown[]; value?: unknown; table?: unknown };
  if (Array.isArray(chunk.queryChunks)) {
    for (const part of chunk.queryChunks) sqlValues(part, out);
  } else if (Array.isArray(chunk.value)) {
    for (const part of chunk.value) if (typeof part === 'string') out.push(part);
  } else if ('value' in chunk && !('table' in chunk)) {
    out.push(chunk.value);
  }
  return out;
}

function sqlText(value: unknown): string {
  if (value === null || typeof value !== 'object') return '';
  const chunk = value as { queryChunks?: unknown[]; value?: unknown };
  if (Array.isArray(chunk.queryChunks)) {
    return chunk.queryChunks.map(sqlText).join('');
  }
  if (Array.isArray(chunk.value)) return chunk.value.map(String).join('');
  return 'value' in chunk ? String(chunk.value) : '';
}

function fakeDb(resolve: Resolver) {
  const queries: FakeQuery[] = [];
  let transactionCalls = 0;

  const select = (fields: Record<string, unknown>) => {
    const query: FakeQuery = {
      fields: Object.keys(fields),
      params: [],
      joins: 0,
      leftJoins: 0,
      forMode: undefined,
      text: undefined,
    };
    let settled = false;
    const builder = {
      from() {
        return builder;
      },
      innerJoin() {
        query.joins += 1;
        return builder;
      },
      leftJoin() {
        query.leftJoins += 1;
        return builder;
      },
      where(condition: unknown) {
        query.params.push(...sqlValues(condition));
        return builder;
      },
      limit() {
        return builder;
      },
      for(mode: string) {
        query.forMode = mode;
        return builder;
      },
      then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
        if (!settled) {
          settled = true;
          queries.push(query);
        }
        return Promise.resolve(resolve(query)).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const db = {
    select,
    execute(statement: unknown) {
      queries.push({
        fields: [],
        params: sqlValues(statement),
        joins: 0,
        leftJoins: 0,
        forMode: undefined,
        text: sqlText(statement),
      });
      return Promise.resolve({ rows: [{ locked: true }] });
    },
  };

  const store = {
    drizzle<Result>(work: (db: unknown) => PromiseLike<Result>): Promise<Result> {
      return Promise.resolve(work(db));
    },
    transaction<Result>(work: (db: unknown) => PromiseLike<Result>): Promise<Result> {
      transactionCalls += 1;
      return Promise.resolve(work(db));
    },
  };

  return {
    db,
    store,
    queries,
    get transactionCalls() {
      return transactionCalls;
    },
  };
}

const fake = vi.hoisted(() => ({
  current: undefined as { store: unknown } | undefined,
}));

vi.mock('../../src/db/client', async () => ({
  ...(await vi.importActual<Record<string, unknown>>('../../src/db/client')),
  withIdentityStore: async (
    _connectionString: string,
    _context: unknown,
    work: (store: unknown) => Promise<unknown>
  ) => {
    if (fake.current === undefined) throw new Error('identity store fake is not configured');
    return await work(fake.current.store);
  },
}));

const ports: AuthorityPorts = {
  orgs: async () => {
    throw new Error('unexpected organization read');
  },
  sso: async () => {
    throw new Error('unexpected SSO read');
  },
};

function reviewRule(): WorkGrantExchangeRule {
  const rule = UTS_EXCHANGE_POLICY['kilo-code-review-worker']?.find(
    entry =>
      entry.source === 'installation' &&
      entry.targetScope === 'cloud-agent-next:review-session.start'
  );
  if (rule === undefined || rule.source === 'access_token')
    throw new Error('missing review exchange rule');
  return rule;
}

const environment = 'development';
const account = 'a0000000-0000-4000-8000-000000000001';
const rootGrantId = 'b0000000-0000-4000-8000-000000000001';
const childGrantId = 'c0000000-0000-4000-8000-000000000001';
const target = 'installation/example';
const createdAt = '2026-01-01T00:00:00.000Z';

function sourceRow(overrides: { grantId: string; target: string; parentGrantId: string | null }) {
  return {
    grantId: overrides.grantId,
    target: overrides.target,
    orgId: null,
    authorizer: account,
    createdAt,
    principal: 'session',
    parentGrantId: overrides.parentGrantId,
    ssoConnectionId: null,
    ssoOrganizationId: null,
  };
}

function install(db: ReturnType<typeof fakeDb>) {
  fake.current = { store: db.store };
  return workSources('postgres://unused', { waitUntil: () => undefined }, ports);
}

function setQuery(resolver: Resolver): ReturnType<typeof fakeDb> {
  return fakeDb(resolver);
}

describe('work-source store query shape', () => {
  it('locks the ancestor root strictly before the child in one query each and returns its target', async () => {
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: childGrantId,
            accountId: account,
            orgId: null,
            parentGrantId: rootGrantId,
            parentAccountId: account,
            parentOrgId: null,
          },
        ];
      }
      if (query.fields.includes('authorizer')) {
        return query.params.includes(rootGrantId)
          ? [
              sourceRow({
                grantId: rootGrantId,
                target: 'security-config:root',
                parentGrantId: null,
              }),
            ]
          : [sourceRow({ grantId: childGrantId, target, parentGrantId: rootGrantId })];
      }
      if (query.fields.includes('subject')) return [];
      return [];
    });
    const result = await install(db).exchange({
      environment,
      grantId: childGrantId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
      resolvedSubject: null,
      linkValidated: false,
    });

    expect(result).toEqual({
      outcome: 'validate_link',
      parent_grant_id: rootGrantId,
      root: 'security-config:root',
      org_id: null,
    });
    const sourceQueries = db.queries.filter(query => query.fields.includes('authorizer'));
    expect(sourceQueries).toHaveLength(2);
    expect(sourceQueries.map(query => query.forMode)).toEqual(['share', 'share']);
    expect(sourceQueries.every(query => query.leftJoins === 0 && query.joins === 2)).toBe(true);
    expect(sourceQueries[0]?.params).toContain(rootGrantId);
    expect(sourceQueries[1]?.params).toContain(childGrantId);
    expect(db.queries.filter(query => query.fields.includes('subject'))).toHaveLength(1);
  });

  it('returns invalid_grant when a derived child fails predicates before unavailable ancestor authority', async () => {
    const org = 'f0000000-0000-4000-8000-000000000001';
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: childGrantId,
            accountId: account,
            orgId: org,
            parentGrantId: rootGrantId,
            parentAccountId: account,
            parentOrgId: org,
          },
        ];
      }
      if (query.fields.includes('authorizer')) {
        return query.params.includes(rootGrantId)
          ? [
              {
                ...sourceRow({
                  grantId: rootGrantId,
                  target: 'security-config:root',
                  parentGrantId: null,
                }),
                orgId: org,
              },
            ]
          : [];
      }
      return [];
    });
    const unavailable: AuthorityPorts = {
      orgs: async () => ({ outcome: 'retry' }),
      sso: async () => {
        throw new Error('unexpected SSO read');
      },
    };
    fake.current = { store: db.store };
    const store = workSources('postgres://unused', { waitUntil: () => undefined }, unavailable);
    const result = await store.exchange({
      environment,
      grantId: childGrantId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
      resolvedSubject: null,
      linkValidated: false,
    });
    expect(result).toEqual({ outcome: 'invalid_grant' });
    const locked = db.queries.filter(query => query.forMode === 'share');
    expect(locked.map(query => query.params.includes(rootGrantId))).toEqual([true, false]);
  });

  it('checks a standalone exchange with one locked three-table query and no parent join', async () => {
    const standaloneId = 'd0000000-0000-4000-8000-000000000001';
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: standaloneId,
            accountId: account,
            orgId: null,
            parentGrantId: null,
            parentAccountId: null,
            parentOrgId: null,
          },
        ];
      }
      if (query.fields.includes('authorizer')) {
        return [sourceRow({ grantId: standaloneId, target, parentGrantId: null })];
      }
      if (query.fields.includes('subject')) return [];
      return [];
    });
    const result = await install(db).exchange({
      environment,
      grantId: standaloneId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
      resolvedSubject: null,
      linkValidated: false,
    });

    expect(result).toMatchObject({ outcome: 'issued', parent_grant_id: null, subject_id: account });
    const sourceQueries = db.queries.filter(query => query.fields.includes('authorizer'));
    expect(sourceQueries).toHaveLength(1);
    expect(sourceQueries[0]?.forMode).toBe('share');
    expect(sourceQueries[0]?.joins).toBe(2);
    expect(sourceQueries[0]?.leftJoins).toBe(0);
  });

  it('refuses a standalone exchange if the locked row unexpectedly has a parent', async () => {
    const standaloneId = 'd0000000-0000-4000-8000-000000000002';
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: standaloneId,
            accountId: account,
            orgId: null,
            parentGrantId: null,
            parentAccountId: null,
            parentOrgId: null,
          },
        ];
      }
      if (query.fields.includes('authorizer')) {
        return [sourceRow({ grantId: standaloneId, target, parentGrantId: rootGrantId })];
      }
      if (query.fields.includes('subject')) return [];
      return [];
    });
    const result = await install(db).exchange({
      environment,
      grantId: standaloneId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
      resolvedSubject: null,
      linkValidated: true,
    });
    expect(result).toEqual({ outcome: 'invalid_grant' });
  });

  it('derive folds predicates into one FOR UPDATE query without calling liveSource', async () => {
    const existingId = 'e0000000-0000-4000-8000-000000000001';
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: rootGrantId,
            accountId: account,
            orgId: null,
            parentGrantId: null,
            parentAccountId: null,
            parentOrgId: null,
          },
        ];
      }
      if (query.fields.includes('subject')) return [];
      if (query.fields.includes('clientId')) {
        return [
          {
            accountId: account,
            purpose: 'code-review',
            orgId: null,
            clientId: 'client',
            audience: 'code-review',
            principal: 'session',
            ssoConnectionId: null,
            ssoOrganizationId: null,
          },
        ];
      }
      if (query.fields.includes('id') && query.fields.includes('status')) {
        return [{ id: existingId, status: 'active' }];
      }
      return [];
    });
    const result = await install(db).derive({
      environment,
      grantId: rootGrantId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
    });

    expect(result).toBe(existingId);
    const locked = db.queries.filter(query => query.forMode === 'update');
    expect(locked).toHaveLength(1);
    expect(locked[0]?.fields).toEqual(
      expect.arrayContaining([
        'accountId',
        'purpose',
        'orgId',
        'clientId',
        'audience',
        'principal',
        'ssoConnectionId',
        'ssoOrganizationId',
      ])
    );
    expect(locked[0]?.joins).toBe(2);
    expect(locked[0]?.leftJoins).toBe(0);
    expect(db.queries.filter(query => query.fields.includes('authorizer'))).toHaveLength(0);
    expect(db.queries.filter(query => query.fields.includes('subject'))).toHaveLength(1);
  });

  it('derive returns null before its transaction for a child grant', async () => {
    const db = setQuery(query => {
      if (query.fields.includes('parentAccountId')) {
        return [
          {
            grantId: childGrantId,
            accountId: account,
            orgId: null,
            parentGrantId: rootGrantId,
            parentAccountId: account,
            parentOrgId: null,
          },
        ];
      }
      return [];
    });
    const result = await install(db).derive({
      environment,
      grantId: childGrantId,
      actor: 'kilo-code-review-worker',
      rule: reviewRule(),
      target,
    });
    expect(result).toBeNull();
    expect(db.transactionCalls).toBe(0);
    expect(db.queries).toHaveLength(1);
  });

  it('workSourceChain exposes grant ids from the joined work source row', async () => {
    const db = setQuery(() => [
      {
        grantId: childGrantId,
        accountId: account,
        orgId: null,
        parentGrantId: rootGrantId,
        parentAccountId: account,
        parentOrgId: null,
      },
    ]);
    const chain = await workSourceChain(db.db as never, childGrantId);
    expect(chain).toEqual([
      { grantId: childGrantId, accountId: account, orgId: null },
      { grantId: rootGrantId, accountId: account, orgId: null },
    ]);
    expect(db.queries).toHaveLength(1);
  });
});
