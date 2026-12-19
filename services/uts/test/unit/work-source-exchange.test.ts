import {
  UTS_ENDPOINTS,
  UTS_EXCHANGE_POLICY,
  type WorkGrantExchangeRule,
} from '@kilocode/uts-contracts';
import { beforeEach, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { exchangeWorkSource } from '../../src/workflow-grants/work-source';
import { workSources, type WorkSources } from '../../src/workflow-grants/work-source-store';

const state = vi.hoisted(() => ({
  connections: 0,
  transactions: 0,
  inTransaction: false,
  authorityCalls: 0,
  membershipCalls: 0,
  validateCalls: 0,
  resolveCalls: 0,
  auditWrites: 0,
  selects: 0,
  selectsInTransaction: 0,
  results: [] as unknown[][],
}));

vi.mock('../../src/db/client', () => {
  const db = {
    select: () => {
      state.selects++;
      if (state.inTransaction) state.selectsInTransaction++;
      const rows = state.results.shift() ?? [];
      const chain: Record<string, unknown> = {};
      chain.from = () => chain;
      chain.innerJoin = () => chain;
      chain.leftJoin = () => chain;
      chain.where = () => chain;
      chain.limit = async () => rows;
      chain.for = async () => rows;
      chain.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject);
      return chain;
    },
    execute: async () => ({ rows: [{ locked: true }] }),
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => await work(db),
    transaction: async (work: (db: unknown) => Promise<unknown>) => {
      state.transactions++;
      state.inTransaction = true;
      try {
        return await work(db);
      } finally {
        state.inTransaction = false;
      }
    },
  };
  return {
    withIdentityStore: async (
      _connectionString: string,
      _context: unknown,
      work: (store: unknown) => Promise<unknown>
    ) => {
      state.connections++;
      return await work(store);
    },
  };
});

vi.mock('../../src/sso-authority/ports', () => ({
  resolveOrgAuthorityOrNull: async () => {
    if (state.inTransaction) throw new Error('authority read inside a transaction');
    state.authorityCalls++;
    return {
      kind: 'member',
      organization: { id: 'org', role: 'owner' },
      sso: { kind: 'not_checked' },
      authorityVersion: 7,
    };
  },
  orgMembershipOf: async () => {
    if (state.inTransaction) throw new Error('membership read inside a transaction');
    state.membershipCalls++;
    return { kind: 'ok', organization: { id: 'org', role: 'owner' }, authorityVersion: 8 };
  },
  ssoAuthorityForConnection: async () => ({ kind: 'absent' }),
}));

vi.mock('../../src/sso-authority/prefetch', () => ({
  workSourceChain: async () => [],
  handleAccountId: async () => null,
  liveHandleAuthorityTarget: async () => null,
}));

vi.mock('../../src/subjects/selected-sso', () => ({
  authorityAnswerFenced: async () => false,
  membershipAuthorityFenced: async () => false,
  orgAuthorityIsMember: () => true,
  orgAuthorityRole: () => 'owner',
  orgAuthorityUnavailable: () => {
    throw new Error('authority unavailable');
  },
  selectedOrgAuthorityIsCurrent: () => true,
  subjectAuthorityHeld: async () => false,
  assertAuthorityFence: async () => undefined,
}));

vi.mock('../../src/subjects/authority-locks', () => ({
  lockSubject: async () => undefined,
  tryLockSubjectShared: async () => true,
}));

vi.mock('../../src/audit/write', () => ({
  writeAuditEvent: async () => {
    state.auditWrites++;
    return 'audit-event';
  },
}));

vi.mock('../../src/revocation/store', () => ({
  liveFeedEntries: async () => [],
}));

vi.mock('../../src/workflow-grants/store', () => ({
  admitWorkflowAuthorizer: async () => ({ outcome: 'invalid_session' }),
  insertWorkflowGrant: async () => ({ outcome: 'invalid_session' }),
  revokeWorkflowGrant: async () => undefined,
}));

const environment = 'development' as const;
const account = 'account-1';
const organization = '11111111-1111-4111-8111-111111111111';
const parentGrant = '22222222-2222-4222-8222-222222222222';
const childGrant = '33333333-3333-4333-8333-333333333333';
const rootTarget = 'security-config:44444444-4444-4444-8444-444444444444';
const runTarget = `finding:55555555-5555-4555-8555-555555555555:${'a'.repeat(64)}`;

function securityRule(): WorkGrantExchangeRule {
  const rule = UTS_EXCHANGE_POLICY['security-auto-analysis']?.find(
    entry =>
      entry.source !== 'access_token' &&
      entry.targetScope === 'cloud-agent-next:security-analysis.control'
  );
  if (rule === undefined || rule.source === 'access_token')
    throw new Error('Missing security rule');
  return rule as WorkGrantExchangeRule;
}

const childRow = {
  target: runTarget,
  orgId: organization,
  authorizer: account,
  createdAt: '2026-01-01T00:00:00Z',
  principal: 'security_actor',
  parentGrantId: parentGrant,
  root: rootTarget,
  ssoConnectionId: null,
  ssoOrganizationId: null,
};

const parentRow = {
  target: rootTarget,
  orgId: organization,
  authorizer: account,
  createdAt: '2026-01-01T00:00:00Z',
  principal: 'security_actor',
  parentGrantId: null,
  root: null,
  ssoConnectionId: null,
  ssoOrganizationId: null,
};

beforeEach(() => {
  state.connections = 0;
  state.transactions = 0;
  state.inTransaction = false;
  state.authorityCalls = 0;
  state.membershipCalls = 0;
  state.validateCalls = 0;
  state.resolveCalls = 0;
  state.auditWrites = 0;
  state.selects = 0;
  state.selectsInTransaction = 0;
  state.results = [];
});

it('exchanges a derived source over one connection and transaction', async () => {
  state.results = [
    [childRow], // preflight child
    [parentRow], // preflight root ancestor
    [], // prepared holds
    [parentRow], // locked parent FOR SHARE
    [childRow], // locked child FOR SHARE
    [{ id: account }], // effective subject eligibility
  ];
  const store = workSources(
    'postgres://test',
    { waitUntil: () => undefined },
    {
      orgs: async () => {
        state.membershipCalls++;
        return { outcome: 'ok', organizations: [] };
      },
      sso: async () => ({ outcome: 'retry' }),
    }
  );

  const result = await store.exchange({
    environment,
    grantId: childGrant,
    actor: 'security-auto-analysis',
    rule: securityRule(),
    target: runTarget,
    resolvedSubject: null,
    linkValidated: false,
    validateLink: async () => {
      if (state.inTransaction) throw new Error('link validation inside a transaction');
      state.validateCalls++;
      return 'valid';
    },
    resolvePrincipal: async () => {
      if (state.inTransaction) throw new Error('principal resolution inside a transaction');
      state.resolveCalls++;
      return { status: 'resolved', subject: account };
    },
  });

  expect(result).toMatchObject({
    outcome: 'issued',
    subject_id: account,
    org_id: organization,
    parent_grant_id: parentGrant,
  });
  expect(state.connections).toBe(1);
  expect(state.transactions).toBe(1);
  expect(state.authorityCalls).toBe(1);
  expect(state.membershipCalls).toBe(0);
  expect(state.validateCalls).toBe(1);
  expect(state.resolveCalls).toBe(1);
  expect(state.selectsInTransaction).toBe(3);
  expect(state.auditWrites).toBe(1);
});

it('runs one store exchange pass while driving link and principal callbacks', async () => {
  const rule = securityRule();
  const validateLink = vi.fn(async () => 'valid' as const);
  const resolvePrincipal = vi.fn(async () => ({ status: 'resolved' as const, subject: account }));
  const exchange = vi.fn<WorkSources['exchange']>(async input => {
    if (input.validateLink !== undefined && input.resolvePrincipal !== undefined) {
      await input.validateLink({
        grant_id: parentGrant,
        root: rootTarget,
        org: organization,
        target: runTarget,
        scope: rule.targetScope,
      });
      await input.resolvePrincipal({
        org: organization,
        target: runTarget.split(':', 2).join(':'),
        grant_id: childGrant,
      });
      return {
        outcome: 'issued',
        token_id: '66666666-6666-4666-8666-666666666666',
        subject_id: account,
        org_id: organization,
        parent_grant_id: parentGrant,
      };
    }
    if (!input.linkValidated) {
      return {
        outcome: 'validate_link',
        parent_grant_id: parentGrant,
        root: rootTarget,
        org_id: organization,
      };
    }
    if (input.resolvedSubject === null)
      return { outcome: 'resolve_principal', org_id: organization };
    return {
      outcome: 'issued',
      token_id: '66666666-6666-4666-8666-666666666666',
      subject_id: input.resolvedSubject,
      org_id: organization,
      parent_grant_id: parentGrant,
    };
  });
  const nowSeconds = Math.floor(Date.now() / 1000);
  const response = await exchangeWorkSource({
    config: {
      environment,
      endpoints: UTS_ENDPOINTS.development,
    } as UtsConfig,
    now: nowSeconds,
    clock: () => nowSeconds * 1000,
    maximumLifetime: 300,
    actor: 'security-auto-analysis',
    rule,
    grantId: childGrant,
    target: runTarget,
    service: {
      store: {
        create: vi.fn(),
        findRoot: vi.fn(),
        derive: vi.fn(),
        exchange,
        revoke: vi.fn(),
      } as WorkSources,
      validateLink,
      resolvePrincipal,
    },
    sign: async () => ({ status: 'signed', tokens: ['signed.token'] }),
  });

  expect(response.status).toBe(200);
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(validateLink).toHaveBeenCalledTimes(1);
  expect(resolvePrincipal).toHaveBeenCalledTimes(1);
});
