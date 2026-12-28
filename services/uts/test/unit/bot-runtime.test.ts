import { randomUUID } from 'node:crypto';
import {
  AutomationRuntimeSourceSchema,
  BOT_LAUNCH_PURPOSES,
  BotRuntimeLinkSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  TokenExchangeResponseSchema,
  UTS_BOT_RUNTIME_ISSUE_PATH,
  UTS_BOT_RUNTIME_ISSUE_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
} from '@kilocode/uts-contracts';
import { runtimeAuthorizationMaximumLifetimeMs } from '@kilocode/worker-utils/runtime-authorization-contract';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { IdentityStore } from '../../src/db/client';
import type * as AutomationAuthorityModule from '../../src/exchange/automation-runtime-authority';
import type * as BotAuthorityModule from '../../src/exchange/bot-runtime-authority';
import type * as EndpointModule from '../../src/exchange/endpoint';
import type * as PortsModule from '../../src/sso-authority/ports';
import type { UtsConfig } from '../../src/env';
import type { SignerAccess } from '../../src/token/mint';
import { newExchangeWindows } from '../../src/exchange/limits';
import { failureResponse } from '../../src/oauth/errors';
import {
  botRuntimeDelegations,
  botRuntimeRenewalResponse,
  issueBotRuntime,
  issueBotRuntimeRenewal,
  type BotRuntime,
} from '../../src/exchange/bot-runtime';

type CompiledQuery = {
  kind: 'select' | 'execute';
  table: string | undefined;
  sql: string;
  params: unknown[];
};

const state = vi.hoisted(() => ({
  queries: [] as CompiledQuery[],
  generation: 1,
  existingRows: [] as Record<string, unknown>[],
  active: true,
  revoked: false,
  binding: null as {
    accountId: string;
    orgId: string | null;
    ssoConnectionId?: string | null;
  } | null,
  bindingCalls: [] as string[][],
  bindingImpl: null as
    | ((
        ids: readonly string[]
      ) => Promise<
        Map<string, { accountId: string; orgId: string | null; ssoConnectionId?: string | null }>
      >)
    | null,
  orgAuthority: null as unknown,
  resolveCalls: [] as { accountId: string; orgId: string | null }[],
  resolveImpl: null as ((accountId: string, orgId: string | null) => Promise<unknown>) | null,
  connectionCalls: [] as string[],
  connectionAuthority: { kind: 'absent' } as unknown,
  botSource: null as Record<string, unknown> | null,
  botSourceArgs: [] as unknown[],
  automationPurpose: null as string | null,
  audit: [] as Record<string, unknown>[],
  verified: null as unknown,
  registerResult: null as unknown,
  leaseInserted: true,
  inserted: false,
  revokedAfterInsert: false,
  liveBotLease: null as Record<string, unknown> | null,
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const { getTableName, sql } = await import('drizzle-orm');
  const dialect = new PgDialect();
  const includes = (value: string, part: string) => value.toLowerCase().includes(part);
  const respond = (query: CompiledQuery): Record<string, unknown>[] => {
    if (query.table === 'runtime_delegation_pepper_generations')
      return [{ generation: state.generation }];
    if (query.table === 'bot_runtime_delegations') return state.existingRows;
    if (query.kind === 'execute') {
      if (includes(query.sql, ' as active')) return [{ active: state.active }];
      if (includes(query.sql, 'insert into') && includes(query.sql, 'returning')) {
        const rows = state.leaseInserted ? [{ id: 'inserted' }] : [];
        if (rows.length > 0) state.inserted = true;
        return rows;
      }
      if (includes(query.sql, ' as revoked'))
        return [{ revoked: state.revoked || (state.inserted && state.revokedAfterInsert) }];
    }
    return [];
  };
  function selectBuilder() {
    let table: { name?: unknown } | undefined;
    let condition: SQL | undefined;
    const builder = {
      from(source: { name?: unknown }) {
        table = source;
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      for() {
        return builder;
      },
      getSQL() {
        return sql`select 1 from ${table as never} where ${condition ?? sql`true`}`;
      },
      then<Result = Record<string, unknown>[]>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        const query: CompiledQuery = {
          kind: 'select',
          table: table === undefined ? undefined : String(getTableName(table as never)),
          sql: compiled.sql,
          params: compiled.params,
        };
        state.queries.push(query);
        return Promise.resolve(respond(query)).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  const tx = {
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      const record: CompiledQuery = {
        kind: 'execute',
        table: undefined,
        sql: compiled.sql,
        params: compiled.params,
      };
      state.queries.push(record);
      return { rows: respond(record) };
    },
    select: selectBuilder,
  };
  return {
    ...actual,
    withIdentityStore: async (
      _connection: string,
      _context: unknown,
      work: (store: {
        drizzle: <Result>(fn: (db: unknown) => Promise<Result>) => Promise<Result>;
        transaction: <Result>(fn: (db: unknown) => Promise<Result>) => Promise<Result>;
      }) => Promise<unknown>
    ) => {
      const store = {
        drizzle: async <Result>(fn: (db: unknown) => Promise<Result>) => fn({}),
        transaction: async <Result>(fn: (db: unknown) => Promise<Result>) => fn(tx),
      };
      return work(store);
    },
  };
});

vi.mock('../../src/sso-authority/prefetch', () => ({
  workflowGrantBinding: async () => state.binding,
  workflowGrantBindings: async (_db: unknown, ids: readonly string[]) => {
    state.bindingCalls.push([...ids]);
    if (state.bindingImpl !== null) return state.bindingImpl(ids);
    const bindings = new Map<
      string,
      { accountId: string; orgId: string | null; ssoConnectionId?: string | null }
    >();
    if (state.binding !== null) {
      for (const id of ids) bindings.set(id.toLowerCase(), state.binding);
    }
    return bindings;
  },
  botLeaseGrant: async () => null,
}));

vi.mock('../../src/sso-authority/ports', async importOriginal => ({
  ...(await importOriginal<typeof PortsModule>()),
  resolveOrgAuthorityOrNull: async (_ports: unknown, accountId: string, orgId: string | null) => {
    state.resolveCalls.push({ accountId, orgId });
    return state.resolveImpl === null ? state.orgAuthority : state.resolveImpl(accountId, orgId);
  },
  ssoAuthorityForConnection: async (_sso: unknown, connectionId: string) => {
    state.connectionCalls.push(connectionId);
    return state.connectionAuthority;
  },
}));

vi.mock('../../src/exchange/bot-runtime-authority', async importOriginal => ({
  ...(await importOriginal<typeof BotAuthorityModule>()),
  botRuntimeSource: async (...args: unknown[]) => {
    state.botSourceArgs = args;
    return state.botSource;
  },
  liveBotRuntimeLease: async () => state.liveBotLease,
}));

vi.mock('../../src/exchange/automation-runtime-authority', async importOriginal => ({
  ...(await importOriginal<typeof AutomationAuthorityModule>()),
  automationRuntimePurpose: async () => state.automationPurpose,
}));

vi.mock('../../src/audit/write', () => ({
  writeAuditEvent: async (_tx: unknown, input: Record<string, unknown>) => {
    state.audit.push(input);
    return 'audit-event';
  },
}));

vi.mock('../../src/exchange/endpoint', async importOriginal => {
  const actual = await importOriginal<typeof EndpointModule>();
  return {
    ...actual,
    verifySubject: async () => state.verified,
  };
});

const context = { waitUntil: () => undefined };
const environment = 'development';
const issuer = 'https://uts.example.test';
const pepper = { generation: 7, tag: new Uint8Array(32).fill(3) };

beforeEach(() => {
  state.queries.length = 0;
  state.generation = pepper.generation;
  state.existingRows = [];
  state.active = true;
  state.revoked = false;
  state.binding = null;
  state.bindingCalls.length = 0;
  state.bindingImpl = null;
  state.orgAuthority = null;
  state.resolveCalls.length = 0;
  state.resolveImpl = null;
  state.connectionCalls.length = 0;
  state.connectionAuthority = { kind: 'absent' };
  state.botSource = null;
  state.botSourceArgs = [];
  state.automationPurpose = null;
  state.audit.length = 0;
  state.verified = null;
  state.registerResult = null;
  state.leaseInserted = true;
  state.inserted = false;
  state.revokedAfterInsert = false;
  state.liveBotLease = null;
});

describe('botRuntimeDelegations lifetime cap', () => {
  const contractCap = 111;

  async function mockedDelegations() {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<Record<string, unknown>>();
      return { ...actual, UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS: contractCap };
    });
    const { botRuntimeDelegations: mocked } = await import('../../src/exchange/bot-runtime');
    const store = mocked(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    return { store };
  }

  afterEach(() => {
    vi.doUnmock('@kilocode/uts-contracts');
    vi.resetModules();
  });

  it('caps register lifetime at the shared contract limit', async () => {
    const { store } = await mockedDelegations();
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(result).toMatchObject({
      status: 'registered',
      issued: { lifetime_seconds: contractCap },
    });
  });

  it('caps issue lifetime at the shared contract limit', async () => {
    const { store } = await mockedDelegations();
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const link = BotRuntimeLinkSchema.parse({
      grantId,
      subject,
      organizationId: null,
      purpose: 'slack-bot',
      target: `installation:${randomUUID()}`,
    });
    const issuedAt = new Date(1_800_000_000 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.existingRows = [{ id }];
    state.liveBotLease = {
      grantId,
      subject,
      organizationId: null,
      purpose: 'slack-bot',
      deadline: new Date(1_800_000_300 * 1000),
      pepperGeneration: pepper.generation,
    };

    const result = await store.issue({ environment, id, pepper, issuedAt, link });

    expect(result).toMatchObject({ outcome: 'issued', lifetime_seconds: contractCap });
  });
});

describe('botRuntimeDelegations.register', () => {
  it('registers the lease and issues the initial token and audit event in one transaction', async () => {
    const store = botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.leaseInserted = false;
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(result).toMatchObject({
      status: 'registered',
      issued: {
        outcome: 'issued',
        grant_id: grantId,
        subject,
        organization_id: null,
        purpose: 'slack-bot',
        lifetime_seconds: 300,
      },
    });
    const issued = (result as { issued: { token_id: string } }).issued;
    expect(issued.token_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(state.audit).toEqual([
      {
        environment,
        type: 'ai.kilo.uts.workflow_token.issued',
        classUid: 3002,
        activityId: 1,
        outcome: 'success',
        accountId: subject,
        attributes: {
          grantId,
          delegationId: id,
          purpose: 'slack-bot',
          requestingWorkload: UTS_RUNTIME_DELEGATION_ACTOR,
          org: null,
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
          tokenRefs: [issued.token_id],
        },
      },
    ]);

    // Admission refuses an id any earlier revocation names, whose own entry would be lost.
    const admission = state.queries.find(query => query.sql.toLowerCase().includes(' as active'));
    expect(admission?.sql).toContain(`"kind" = 'workflow_grant'`);
    expect(admission?.sql).toContain('"uts"."revocations"."subject_id"');

    const existing = state.queries.find(
      query => query.kind === 'select' && query.table === 'bot_runtime_delegations'
    );
    expect(existing).toBeDefined();
    const sql = existing!.sql.toLowerCase();
    expect(sql).toContain('pepper_generation');
    expect(sql).toContain('pepper_tag');
    expect(sql).toContain('launch_kid');
    expect(sql).toContain('runtime_delegation_revoked_keys');
    expect(sql).toContain('clock_timestamp');
    const insert = state.queries.find(
      query => query.kind === 'execute' && query.sql.toLowerCase().includes('insert into')
    );
    expect(insert?.sql.toLowerCase()).toContain('returning id');
  });

  it('skips the post-insert lease reselect but rechecks revocations in a fresh statement on a fresh insert', async () => {
    const store = botRuntimeDelegations(
      'connection-unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(result).toMatchObject({ status: 'registered' });
    expect(
      state.queries.some(
        query => query.kind === 'select' && query.table === 'bot_runtime_delegations'
      )
    ).toBe(false);
    const insertIndex = state.queries.findIndex(
      query => query.kind === 'execute' && query.sql.toLowerCase().includes('insert into')
    );
    const revocationChecks = state.queries.filter(
      query => query.kind === 'execute' && query.sql.toLowerCase().includes(' as revoked')
    );
    expect(revocationChecks).toHaveLength(2);
    const postWriteCheck = state.queries
      .slice(insertIndex + 1)
      .find(query => query.kind === 'execute' && query.sql.toLowerCase().includes(' as revoked'));
    expect(postWriteCheck?.sql.toLowerCase()).toContain('runtime_delegation_revoked_keys');
    expect(postWriteCheck?.sql.toLowerCase()).toContain('revocations');
    expect(postWriteCheck?.sql.toLowerCase()).toContain('clock_timestamp');
  });

  it('refuses a fresh insert whose post-write revocation check loses the subject or signing key', async () => {
    const store = botRuntimeDelegations(
      'connection-unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.revokedAfterInsert = true;

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(result).toEqual({ status: 'invalid_grant' });
    expect(state.audit).toEqual([]);
  });

  it('revalidates a conflicting lease replay and refuses a mismatched row', async () => {
    const store = botRuntimeDelegations(
      'connection-unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    state.binding = { accountId: subject, orgId: null };
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.leaseInserted = false;
    state.existingRows = [];

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(result).toEqual({ status: 'invalid_grant' });
    expect(
      state.queries.some(
        query => query.kind === 'select' && query.table === 'bot_runtime_delegations'
      )
    ).toBe(true);
  });

  it('refuses a token lifetime under one second before inserting a lease or audit event', async () => {
    const store = botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const tokenIssuedAt = new Date(1_800_000_000 * 1000);

    const result = await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject: 'account-1',
        organizationId: null,
        purpose: 'slack-bot',
        target: `installation:${randomUUID()}`,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt: tokenIssuedAt,
      kid: 'launch-kid',
      deadline: new Date(tokenIssuedAt.getTime() + 500),
      pepper,
      tokenIssuedAt,
    });

    expect(result).toEqual({ status: 'invalid_grant' });
    expect(state.queries).toEqual([]);
    expect(state.audit).toEqual([]);
  });

  it('prefetches the installation source original WorkOS connection and passes it to the authority check', async () => {
    const store = botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const issuedAt = new Date(1_800_000_000 * 1000);
    const deadline = new Date(1_800_000_300 * 1000);
    const connection = { kind: 'ok' as const };
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.connectionAuthority = connection;
    state.botSource = {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES['cloud-agent-next:slack.session.launch'],
      target,
    };
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(state.connectionCalls).toEqual(['conn-1']);
    expect(state.botSourceArgs.at(-1)).toBe(connection);

    state.binding = { accountId: subject, orgId: null };
    state.connectionCalls.length = 0;
    state.botSourceArgs = [];
    await store.register({
      environment,
      id,
      link: BotRuntimeLinkSchema.parse({
        grantId,
        subject,
        organizationId: null,
        purpose: 'slack-bot',
        target,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt,
      kid: 'launch-kid',
      deadline,
      pepper,
      tokenIssuedAt: issuedAt,
    });

    expect(state.connectionCalls).toEqual([]);
    expect(state.botSourceArgs.at(-1)).toBeNull();
  });
});

describe('botRuntimeDelegations automation authority prefetch', () => {
  function automationStore() {
    return botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
  }

  async function registerAutomation(
    store: ReturnType<typeof automationStore>,
    source: ReturnType<typeof AutomationRuntimeSourceSchema.parse>
  ) {
    state.active = false;
    return store.register({
      environment,
      id: randomUUID(),
      link: source,
      scope: source.scope,
      issuedAt: new Date(1_800_000_000 * 1000),
      kid: 'launch-kid',
      deadline: new Date(1_800_000_300 * 1000),
      pepper,
    });
  }

  function reviewSource(overrides: { subject?: string } = {}) {
    return AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:review-session.start',
      grantId: randomUUID(),
      subject: overrides.subject ?? 'account-1',
      organizationId: randomUUID(),
      rootGrantId: randomUUID(),
      target: `review-attempt:${randomUUID()}`,
    });
  }

  it('batches grant bindings and starts the principal lookup before the binding read resolves', async () => {
    const store = automationStore();
    const source = reviewSource();
    await Promise.resolve();
    expect(source.organizationId).not.toBeNull();
    expect('rootGrantId' in source).toBe(true);
    const org = source.organizationId!;
    const rootGrantId = 'rootGrantId' in source ? source.rootGrantId : '';
    const owner = 'owner-account';
    const rootOwner = 'root-account';
    let releaseBindings!: () => void;
    const bindingsGate = new Promise<void>(resolve => {
      releaseBindings = resolve;
    });
    state.bindingImpl = async () => {
      await bindingsGate;
      return new Map([
        [source.grantId.toLowerCase(), { accountId: owner, orgId: org }],
        [rootGrantId.toLowerCase(), { accountId: rootOwner, orgId: org }],
      ]);
    };
    state.resolveImpl = async () => ({ kind: 'not_member' });

    const pending = registerAutomation(store, source);
    expect(state.bindingCalls).toEqual([[source.grantId, rootGrantId]]);
    expect(state.resolveCalls).toEqual([{ accountId: source.subject, orgId: org }]);
    releaseBindings();
    await pending;

    expect(state.resolveCalls.map(call => call.accountId).sort()).toEqual(
      [owner, source.subject, rootOwner].sort()
    );
  });

  it('resolves independent org, principal and root authorities concurrently', async () => {
    const store = automationStore();
    const source = reviewSource();
    if (!('rootGrantId' in source) || source.organizationId === null) {
      throw new Error('expected an org-scoped review source');
    }
    const org = source.organizationId;
    const rootGrantId = source.rootGrantId;
    const owner = 'owner-account';
    const rootOwner = 'root-account';
    state.bindingImpl = async () =>
      new Map([
        [source.grantId.toLowerCase(), { accountId: owner, orgId: org }],
        [rootGrantId.toLowerCase(), { accountId: rootOwner, orgId: org }],
      ]);
    const releases: Array<() => void> = [];
    state.resolveImpl = () =>
      new Promise(resolve => {
        releases.push(() => resolve({ kind: 'not_member' }));
      });

    const pending = registerAutomation(store, source);
    try {
      for (let i = 0; i < 10 && state.resolveCalls.length < 3; i += 1) {
        await Promise.resolve();
      }
      expect(state.resolveCalls.map(call => call.accountId).sort()).toEqual(
        [owner, source.subject, rootOwner].sort()
      );
    } finally {
      for (const release of releases) release();
      await pending;
    }
  });

  it('deduplicates identical account and organization authority resolutions', async () => {
    const store = automationStore();
    const source = reviewSource({ subject: 'shared-account' });
    if (!('rootGrantId' in source) || source.organizationId === null) {
      throw new Error('expected an org-scoped review source');
    }
    const org = source.organizationId;
    const rootGrantId = source.rootGrantId;
    state.bindingImpl = async () =>
      new Map([
        [source.grantId.toLowerCase(), { accountId: source.subject, orgId: org }],
        [rootGrantId.toLowerCase(), { accountId: source.subject, orgId: org }],
      ]);
    state.resolveImpl = async () => ({ kind: 'not_member' });

    await registerAutomation(store, source);

    expect(state.resolveCalls).toEqual([{ accountId: source.subject, orgId: org }]);
  });

  it('reads the personal source binding and prefetches its WorkOS connection authority', async () => {
    const store = automationStore();
    const source = AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:webhook.personal.execute',
      grantId: randomUUID(),
      subject: 'user-1',
      organizationId: null,
      target: 'user/user-1/trigger',
      requestId: randomUUID(),
    });
    state.bindingImpl = async () =>
      new Map([
        [
          source.grantId.toLowerCase(),
          { accountId: source.subject, orgId: null, ssoConnectionId: 'conn-1' },
        ],
      ]);

    await registerAutomation(store, source);

    expect(state.bindingCalls).toEqual([[source.grantId]]);
    expect(state.connectionCalls).toEqual(['conn-1']);
    expect(state.resolveCalls).toEqual([]);
  });

  it('skips the WorkOS connection authority read when the personal source stores no connection', async () => {
    const store = automationStore();
    const source = AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:webhook.personal.execute',
      grantId: randomUUID(),
      subject: 'user-1',
      organizationId: null,
      target: 'user/user-1/trigger',
      requestId: randomUUID(),
    });
    state.bindingImpl = async () =>
      new Map([[source.grantId.toLowerCase(), { accountId: source.subject, orgId: null }]]);

    await registerAutomation(store, source);

    expect(state.bindingCalls).toEqual([[source.grantId]]);
    expect(state.connectionCalls).toEqual([]);
    expect(state.resolveCalls).toEqual([]);
  });
});

describe('issueBotRuntime', () => {
  it('issues the access token through register without a second store issue', async () => {
    const now = 1_800_000_000;
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const scope = 'cloud-agent-next:slack.session.launch';
    const maximumDeadline = now + runtimeAuthorizationMaximumLifetimeMs('cloud-agent-next') / 1000;
    state.verified = {
      status: 'ok',
      subject: {
        kid: 'launch-kid',
        claims: {
          iss: issuer,
          aud: 'cloud-agent-next',
          sub: subject,
          sid: grantId,
          client_id: 'kilo-web',
          jti: id,
          scope,
          target,
          workflow_grant: true,
          act: { sub: 'web' },
          req: 'web',
          iat: now,
          exp: now + 60,
          env: environment,
        },
      },
    };
    state.registerResult = {
      status: 'registered',
      issued: {
        outcome: 'issued',
        grant_id: grantId,
        subject,
        organization_id: null,
        purpose: 'slack-bot',
        token_id: randomUUID(),
        lifetime_seconds: 300,
      },
    };
    const issue = vi.fn<BotRuntime['store']['issue']>(async () => null);
    const register = vi.fn<BotRuntime['store']['register']>(
      async () => state.registerResult as never
    );
    const sign: SignerAccess = async () => ({ status: 'signed', tokens: ['access-token'] });
    const runtime: BotRuntime = {
      config: {
        environment,
        endpoints: { issuer },
      } as unknown as UtsConfig,
      store: {
        register,
        issue,
        read: vi.fn(),
        revoke: vi.fn(),
      },
      validateLink: vi.fn<BotRuntime['validateLink']>(async () => 'valid'),
      publish: async () => 'published' as const,
      sign,
    };
    const response = await issueBotRuntime(
      new Request(`${issuer}${UTS_BOT_RUNTIME_ISSUE_PATH}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer workspace.fixture' },
        body: JSON.stringify({
          launch_token: 'launch-token',
          session_id: `workspace_${id}`,
          session_deadline: maximumDeadline,
        }),
      }),
      runtime,
      {
        callers: async (header, askedScope) =>
          header === 'Bearer workspace.fixture' && askedScope === UTS_BOT_RUNTIME_ISSUE_SCOPE
            ? { status: 'verified', workload: UTS_RUNTIME_DELEGATION_ACTOR }
            : { status: 'invalid' },
        keys: async () => ({ status: 'found', key: {} as never }),
        pepper: async () => pepper,
        windows: newExchangeWindows(),
        now: () => now * 1000,
      }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(TokenExchangeResponseSchema.parse(await response.json())).toMatchObject({
      access_token: 'access-token',
      delegation_id: id,
      token_type: 'Bearer',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
    expect(register).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({
        environment,
        id,
        kid: 'launch-kid',
        pepper,
        tokenIssuedAt: new Date(now * 1000),
      })
    );
    expect(issue).not.toHaveBeenCalled();
  });
});

describe('bot runtime renewal', () => {
  it('issues and signs a renewed bot token', async () => {
    const id = randomUUID();
    const link = BotRuntimeLinkSchema.parse({
      grantId: randomUUID(),
      subject: 'account-1',
      organizationId: null,
      purpose: 'slack-bot',
      target: `installation:${randomUUID()}`,
    });
    const now = 1_800_000_000;
    const issue = vi.fn<BotRuntime['store']['issue']>(async () => ({
      outcome: 'issued',
      grant_id: link.grantId,
      subject: link.subject,
      organization_id: link.organizationId,
      purpose: link.purpose,
      token_id: randomUUID(),
      lifetime_seconds: 300,
    }));
    const sign = vi.fn<SignerAccess>(async (_grantId, claims) => ({
      status: 'signed',
      tokens: claims.map(() => 'renewed-token'),
    }));
    const runtime: BotRuntime = {
      config: { environment, endpoints: { issuer } } as unknown as UtsConfig,
      store: {
        register: vi.fn(),
        read: vi.fn(),
        issue,
        revoke: vi.fn(),
      },
      validateLink: vi.fn<BotRuntime['validateLink']>(async () => 'valid'),
      publish: vi.fn<BotRuntime['publish']>(async () => 'published'),
      sign,
    };

    const renewal = await issueBotRuntimeRenewal(runtime, id, pepper, () => now * 1000, link);
    const response = await botRuntimeRenewalResponse(runtime, id, () => now * 1000, renewal);

    expect(response.status).toBe(200);
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(await response.json()).toMatchObject({
      access_token: 'renewed-token',
      token_type: 'Bearer',
      expires_in: 300,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
    expect(issue).toHaveBeenCalledOnce();
    expect(sign).toHaveBeenCalledOnce();
  });
});

type ReadQuery = {
  fields: Record<string, unknown> | undefined;
  sql: string;
  params: unknown[];
};

function readStore(row?: Record<string, unknown>) {
  const queries: ReadQuery[] = [];
  const dialect = new PgDialect();
  function selectBuilder(fields?: Record<string, unknown>) {
    let condition: SQL | undefined;
    const builder = {
      from() {
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      getSQL() {
        return sql`select 1 where ${condition ?? sql`true`}`;
      },
      then<Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        queries.push({ fields, sql: compiled.sql, params: compiled.params });
        const rows = row === undefined ? [] : [row];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }
  const db = { select: selectBuilder };
  const store = {
    drizzle: async <Result>(work: (db: unknown) => Promise<Result>) => work(db),
  } as unknown as IdentityStore;
  return { store, queries, dialect };
}

function botReadRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    automationSource: null,
    grantId: randomUUID(),
    subject: 'account-1',
    organizationId: null,
    purpose: 'slack-bot',
    target: `installation:${randomUUID()}`,
    accountHeld: false,
    principalAccountHeld: false,
    ...overrides,
  };
}

function automationSourceRow(): Record<string, unknown> {
  return {
    grantId: randomUUID(),
    subject: 'account-1',
    organizationId: null,
    scope: 'cloud-agent-next:webhook.personal.execute',
    requestId: randomUUID(),
    target: 'user/account-1/repo',
  };
}

async function expectRetryableReadFailure(error: unknown) {
  expect(error).toMatchObject({
    name: 'IdentityStoreError',
    failure: 'retryable',
    sqlState: '40001',
  });
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = failureResponse(error, 'bot_runtime_read');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
  } finally {
    spy.mockRestore();
  }
}

describe('botRuntimeDelegations.read prepared-hold masking', () => {
  const delegations = () =>
    botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );

  it('shares lease liveness and masks both grant owner and principal accounts in one query', async () => {
    const { store, queries, dialect } = readStore(botReadRow());

    await expect(
      delegations().read({ environment, id: randomUUID() }, store)
    ).resolves.toMatchObject({ subject: 'account-1' });

    expect(queries).toHaveLength(1);
    const query = queries[0]!;
    expect(query.sql).toContain('"runtime_delegation_revoked_keys"');
    expect(query.sql).toContain('clock_timestamp');
    expect(query.sql).toContain('"accounts"."revoked_before"');
    expect(query.sql).toContain('"principal_account"."revoked_before"');
    expect(query.sql).toContain('revocations');
    expect(query.sql.match(/authority_holds/g)).toHaveLength(2);
    expect(query.sql.match(/least\(/g)).toHaveLength(2);

    const fields = query.fields!;
    expect(Object.keys(fields)).toEqual(
      expect.arrayContaining(['accountHeld', 'principalAccountHeld'])
    );
    const ownerMask = dialect.sqlToQuery(fields.accountHeld as SQL);
    expect(ownerMask.sql).toContain(`"accounts"."status" = 'blocked'`);
    expect(ownerMask.sql).toContain('authority_holds');
    expect(ownerMask.sql).toContain(`saved_status = 'active'`);
    const principalMask = dialect.sqlToQuery(fields.principalAccountHeld as SQL);
    expect(principalMask.sql).toContain(`"principal_account"."status" = 'blocked'`);
    expect(principalMask.sql).toContain('authority_holds');
    expect(principalMask.sql).toContain(`saved_status = 'active'`);
  });

  it('refuses retryably when a prepared hold masks the grant owner account', async () => {
    const { store } = readStore(botReadRow({ accountHeld: true }));

    const error = await delegations()
      .read({ environment, id: randomUUID() }, store)
      .catch(caught => caught);

    await expectRetryableReadFailure(error);
  });

  it('refuses retryably when a prepared hold masks the principal account', async () => {
    const { store } = readStore(botReadRow({ principalAccountHeld: true }));

    const error = await delegations()
      .read({ environment, id: randomUUID() }, store)
      .catch(caught => caught);

    await expectRetryableReadFailure(error);
  });

  it('refuses retryably for a masked automation lease before parsing its source', async () => {
    const { store } = readStore(
      botReadRow({
        automationSource: automationSourceRow(),
        principalAccountHeld: true,
      })
    );

    const error = await delegations()
      .read({ environment, id: randomUUID() }, store)
      .catch(caught => caught);

    await expectRetryableReadFailure(error);
  });

  it('parses an unheld bot link and an automation source', async () => {
    const botRow = botReadRow();
    const bot = await delegations().read(
      { environment, id: randomUUID() },
      readStore(botRow).store
    );
    expect(bot).toEqual({
      grantId: botRow.grantId,
      subject: botRow.subject,
      organizationId: botRow.organizationId,
      purpose: botRow.purpose,
      target: botRow.target,
    });

    const source = automationSourceRow();
    const automation = await delegations().read(
      { environment, id: randomUUID() },
      readStore(botReadRow({ automationSource: source })).store
    );
    expect(automation).toEqual(source);
  });

  it('returns null when no lease matches', async () => {
    const { store } = readStore();

    await expect(delegations().read({ environment, id: randomUUID() }, store)).resolves.toBeNull();
  });
});
