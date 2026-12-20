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
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type * as AutomationAuthorityModule from '../../src/exchange/automation-runtime-authority';
import type * as BotAuthorityModule from '../../src/exchange/bot-runtime-authority';
import type * as PortsModule from '../../src/sso-authority/ports';
import type { UtsConfig } from '../../src/env';
import type { SignerAccess } from '../../src/token/mint';
import { newExchangeWindows } from '../../src/exchange/limits';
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
  ssoAuthority: null as unknown,
  ssoCalls: [] as string[],
  ssoImpl: null as ((connectionId: string) => Promise<unknown>) | null,
  botSource: null as Record<string, unknown> | null,
  botSourceCalls: [] as { authority: unknown; sessionSso: unknown }[],
  liveLease: null as Record<string, unknown> | null,
  liveCalls: [] as { authority: unknown; purpose: unknown; sessionSso: unknown }[],
  events: [] as string[],
  activeTransactions: 0,
  automationPurpose: null as string | null,
  audit: [] as Record<string, unknown>[],
  verified: null as unknown,
  registerResult: null as unknown,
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
      if (includes(query.sql, ' as revoked')) return [{ revoked: state.revoked }];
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
        transaction: async <Result>(fn: (db: unknown) => Promise<Result>) => {
          state.events.push('transaction');
          state.activeTransactions++;
          try {
            return await fn(tx);
          } finally {
            state.activeTransactions--;
          }
        },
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
    state.ssoCalls.push(connectionId);
    state.events.push('sso');
    return state.ssoImpl === null ? state.ssoAuthority : state.ssoImpl(connectionId);
  },
}));

vi.mock('../../src/exchange/bot-runtime-authority', async importOriginal => {
  const actual = await importOriginal<typeof BotAuthorityModule>();
  return {
    ...actual,
    botRuntimeSource: async (
      _tx: unknown,
      _environment: string,
      _grantId: string,
      launchScope: string,
      authority: unknown,
      sessionSso: unknown
    ) => {
      state.botSourceCalls.push({ authority, sessionSso });
      if (state.botSource === null) return null;
      return actual.authorizeBotRuntimeAuthority(
        authority as never,
        launchScope,
        state.botSource as never,
        sessionSso as never
      );
    },
    liveBotRuntimeLease: async (
      _tx: unknown,
      _environment: string,
      _id: string,
      authority: unknown,
      purpose: string | undefined,
      sessionSso: unknown
    ) => {
      state.liveCalls.push({ authority, purpose, sessionSso });
      const row = state.liveLease;
      if (row === null) return null;
      if (
        !actual.authorizeBotRuntimeAuthority(
          authority as never,
          row.scope as string,
          row as never,
          sessionSso as never
        )
      )
        return null;
      if (purpose !== undefined && row.purpose !== purpose) return null;
      return { ...row };
    },
  };
});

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

vi.mock('../../src/exchange/endpoint', () => ({
  verifySubject: async () => state.verified,
}));

const context = { waitUntil: () => undefined };
const environment = 'development' as const;
const issuer = 'https://uts.example.test';
const pepper = { generation: 7, tag: new Uint8Array(32).fill(3) };
const WORKOS_ORG = 'workos-org-1';
const BOT_SCOPE = 'cloud-agent-next:slack.session.launch';

function connectionAuthority(connectionIds: string[]) {
  return {
    kind: 'ok' as const,
    appOrganizationId: randomUUID(),
    orgName: 'Org',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: connectionIds,
    workosConnectionId: connectionIds[0] ?? null,
    verifiedDomains: [],
    enforcement: 'optional' as const,
  };
}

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
  state.ssoAuthority = null;
  state.ssoCalls.length = 0;
  state.ssoImpl = null;
  state.botSource = null;
  state.botSourceCalls.length = 0;
  state.liveLease = null;
  state.liveCalls.length = 0;
  state.events.length = 0;
  state.activeTransactions = 0;
  state.automationPurpose = null;
  state.audit.length = 0;
  state.verified = null;
  state.registerResult = null;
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
      ssoConnectionId: null,
      ssoOrganizationId: null,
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
});

describe('botRuntimeDelegations original connection liveness', () => {
  function store() {
    return botRuntimeDelegations(
      'postgres://unused',
      context,
      {} as Parameters<typeof botRuntimeDelegations>[2]
    );
  }
  function linkOf(grantId: string, subject: string, target: string) {
    return BotRuntimeLinkSchema.parse({
      grantId,
      subject,
      organizationId: null,
      purpose: 'slack-bot',
      target,
    });
  }
  function sourceOf(subject: string, target: string, connectionId: string | null) {
    return {
      subject,
      organizationId: null,
      purpose: BOT_LAUNCH_PURPOSES[BOT_SCOPE],
      target,
      ssoConnectionId: connectionId,
      ssoOrganizationId: connectionId === null ? null : WORKOS_ORG,
    };
  }
  function leaseOf(
    id: string,
    grantId: string,
    subject: string,
    target: string,
    connectionId: string | null,
    issuedAt: Date
  ) {
    return {
      ...sourceOf(subject, target, connectionId),
      grantId,
      scope: BOT_SCOPE,
      issuedAt: issuedAt.toISOString(),
      deadline: new Date(issuedAt.getTime() + 300_000).toISOString(),
      pepperGeneration: pepper.generation,
      id,
    };
  }
  function registerArgs(
    id: string,
    grantId: string,
    subject: string,
    target: string,
    issuedAt: Date
  ) {
    return {
      environment,
      id,
      link: linkOf(grantId, subject, target),
      scope: BOT_SCOPE,
      issuedAt,
      kid: 'launch-kid',
      deadline: new Date(issuedAt.getTime() + 300_000),
      pepper,
      tokenIssuedAt: issuedAt,
    };
  }

  it('prefetches a live original WorkOS connection authority before the register transaction', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const authority = connectionAuthority(['conn-1']);
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = authority;
    state.botSource = sourceOf(subject, target, 'conn-1');
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    const result = await store().register(registerArgs(id, grantId, subject, target, issuedAt));

    expect(result).toMatchObject({
      status: 'registered',
      issued: { outcome: 'issued', grant_id: grantId },
    });
    expect(state.ssoCalls).toEqual(['conn-1']);
    expect(state.botSourceCalls).toEqual([{ authority: null, sessionSso: authority }]);
    expect(state.events.indexOf('sso')).toBe(0);
    expect(state.events.indexOf('transaction')).toBeGreaterThan(0);
  });

  it('skips the WorkOS connection lookup when the grant names no connection', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: null };
    state.ssoAuthority = connectionAuthority(['conn-1']);
    state.botSource = sourceOf(subject, target, null);
    state.existingRows = [{ id, launchIssuedAt: issuedAt.toISOString() }];

    const result = await store().register(registerArgs(id, grantId, subject, target, issuedAt));

    expect(result).toMatchObject({ status: 'registered' });
    expect(state.ssoCalls).toEqual([]);
    expect(state.botSourceCalls[0]?.sessionSso).toBeNull();
  });

  it('denies register when the original WorkOS connection is disabled or rotated', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = connectionAuthority(['conn-other']);
    state.botSource = sourceOf(subject, target, 'conn-1');

    const result = await store().register(registerArgs(id, grantId, subject, target, issuedAt));

    expect(result).toEqual({ status: 'invalid_grant' });
    expect(state.audit).toEqual([]);
    expect(state.botSourceCalls[0]?.sessionSso).toEqual(state.ssoAuthority);
  });

  it('rejects register with a retryable error when the original connection authority is unavailable', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = { kind: 'unavailable' };
    state.botSource = sourceOf(subject, target, 'conn-1');

    await expect(
      store().register(registerArgs(id, grantId, subject, target, issuedAt))
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(state.events.indexOf('sso')).toBe(0);
    expect(state.events.indexOf('transaction')).toBeGreaterThan(0);
  });

  it('passes the prefetched original connection authority to inference token issuance', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    const authority = connectionAuthority(['conn-1']);
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = authority;
    state.liveLease = leaseOf(id, grantId, subject, target, 'conn-1', issuedAt);
    state.existingRows = [{ id }];

    const result = await store().issue({
      environment,
      id,
      pepper,
      issuedAt,
      link: linkOf(grantId, subject, target),
    });

    expect(result).toMatchObject({
      outcome: 'issued',
      grant_id: grantId,
      subject,
    });
    expect(state.ssoCalls).toEqual(['conn-1']);
    expect(state.liveCalls).toEqual([
      { authority: null, purpose: undefined, sessionSso: authority },
    ]);
    expect(state.events.indexOf('sso')).toBe(0);
    expect(state.events.indexOf('transaction')).toBeGreaterThan(0);
    expect(state.audit).toHaveLength(1);
  });

  it('skips the WorkOS connection lookup when issuing for a grant with no connection', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: null };
    state.ssoAuthority = connectionAuthority(['conn-1']);
    state.liveLease = leaseOf(id, grantId, subject, target, null, issuedAt);
    state.existingRows = [{ id }];

    const result = await store().issue({
      environment,
      id,
      pepper,
      issuedAt,
      link: linkOf(grantId, subject, target),
    });

    expect(result).toMatchObject({ outcome: 'issued' });
    expect(state.ssoCalls).toEqual([]);
    expect(state.liveCalls[0]?.sessionSso).toBeNull();
  });

  it('denies inference token issuance when the original WorkOS connection is disabled', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = connectionAuthority(['conn-other']);
    state.liveLease = leaseOf(id, grantId, subject, target, 'conn-1', issuedAt);
    state.existingRows = [{ id }];

    const result = await store().issue({
      environment,
      id,
      pepper,
      issuedAt,
      link: linkOf(grantId, subject, target),
    });

    expect(result).toBeNull();
    expect(state.audit).toEqual([]);
    expect(state.liveCalls[0]?.sessionSso).toEqual(state.ssoAuthority);
  });

  it('rejects inference token issuance with a retryable error when the connection authority is unavailable', async () => {
    const issuedAt = new Date(1_800_000_000_000);
    const id = randomUUID();
    const grantId = randomUUID();
    const subject = 'account-1';
    const target = `installation:${randomUUID()}`;
    state.binding = { accountId: subject, orgId: null, ssoConnectionId: 'conn-1' };
    state.ssoAuthority = { kind: 'unavailable' };
    state.liveLease = leaseOf(id, grantId, subject, target, 'conn-1', issuedAt);
    state.existingRows = [{ id }];

    await expect(
      store().issue({
        environment,
        id,
        pepper,
        issuedAt,
        link: linkOf(grantId, subject, target),
      })
    ).rejects.toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '40001',
    });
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

  it('skips binding and authority reads for a personal source without a root grant', async () => {
    const store = automationStore();
    const source = AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:webhook.personal.execute',
      grantId: randomUUID(),
      subject: 'user-1',
      organizationId: null,
      target: 'user/user-1/trigger',
      requestId: randomUUID(),
    });

    await registerAutomation(store, source);

    expect(state.bindingCalls).toEqual([]);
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
