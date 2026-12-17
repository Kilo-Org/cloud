import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClient from '../../src/db/client';
import { workSources } from '../../src/workflow-grants/work-source-store';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

/**
 * workSources.create() runs its pre-transaction reads on one connection: a dead handle never
 * triggers the account fallback or authority RPCs, and a live handle starts its independent
 * authority lookups concurrently before the transaction opens.
 */

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const CONNECTION_ID = 'conn_live';

const mocks = vi.hoisted(() => ({
  withIdentityStore: vi.fn(),
  liveHandleAuthorityTarget: vi.fn(),
  handleAccountId: vi.fn(),
  admitWorkflowAuthorizer: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, withIdentityStore: mocks.withIdentityStore };
});

vi.mock('../../src/sso-authority/prefetch', () => ({
  liveHandleAuthorityTarget: mocks.liveHandleAuthorityTarget,
  handleAccountId: mocks.handleAccountId,
  workSourceChain: vi.fn(),
}));

vi.mock('../../src/workflow-grants/store', () => ({
  admitWorkflowAuthorizer: mocks.admitWorkflowAuthorizer,
  insertWorkflowGrant: vi.fn(),
  revokeWorkflowGrant: vi.fn(),
}));

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

function input(overrides: Record<string, unknown> = {}) {
  return {
    environment: 'development' as const,
    handleHash: new Uint8Array(32).fill(1),
    assertion: {
      jti: '33333333-3333-4333-8333-333333333333',
      jkt: new Uint8Array(32).fill(2),
      expiresAt: new Date(Date.now() + 300_000),
    },
    purpose: 'code-review',
    requestingWorkload: 'kilo-code-review-worker',
    scopes: ['cloud-agent-next:review-session.start'],
    orgId: ORG_ID,
    source: 'installation' as const,
    subjectAudience: 'code-review',
    target: 'installation/example',
    principal: 'session' as const,
    ...overrides,
  };
}

function okOrgs() {
  return {
    outcome: 'ok' as const,
    organizations: [
      { id: ORG_ID, name: 'Acme', role: 'owner' as const, ssoEnforcement: 'off' as const },
    ],
  };
}

describe('workSources.create pre-transaction prefetch', () => {
  const connections: string[] = [];
  let txCalls = 0;

  beforeEach(() => {
    connections.length = 0;
    txCalls = 0;
    for (const mock of Object.values(mocks)) mock.mockReset();
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => await work({}),
      transaction: async (work: (tx: unknown) => Promise<unknown>) => {
        txCalls++;
        return await work({});
      },
    };
    mocks.withIdentityStore.mockImplementation(
      async (
        connectionString: string,
        _context: unknown,
        work: (store: unknown) => Promise<unknown>
      ) => {
        connections.push(connectionString);
        return await work(store);
      }
    );
    mocks.admitWorkflowAuthorizer.mockResolvedValue({ outcome: 'invalid_session' });
  });

  it('uses one connection and skips fallback queries and RPCs for a dead handle', async () => {
    mocks.liveHandleAuthorityTarget.mockResolvedValue(null);
    const orgs = vi.fn<OrgsDirectory>(async () => okOrgs());
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' }));
    const ports: AuthorityPorts = { orgs, sso };

    const result = await workSources(
      'postgres://one',
      { waitUntil: () => undefined },
      ports
    ).create(input() as never);

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(connections).toEqual(['postgres://one']);
    expect(txCalls).toBe(1);
    expect(mocks.handleAccountId).not.toHaveBeenCalled();
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
    expect(mocks.admitWorkflowAuthorizer).toHaveBeenCalledTimes(1);
  });

  it('starts independent authority lookups concurrently on a live handle', async () => {
    mocks.liveHandleAuthorityTarget.mockResolvedValue({
      accountId: ACCOUNT_ID,
      connection: CONNECTION_ID,
      organization: 'workos_org_1',
    });
    const orgAnswers: Deferred<Awaited<ReturnType<OrgsDirectory>>>[] = [];
    const ssoAnswers: Deferred<Awaited<ReturnType<SsoAuthority>>>[] = [];
    const orgs = vi.fn<OrgsDirectory>(() => {
      const answer = deferred<Awaited<ReturnType<OrgsDirectory>>>();
      orgAnswers.push(answer);
      return answer.promise;
    });
    const sso = vi.fn<SsoAuthority>(() => {
      const answer = deferred<Awaited<ReturnType<SsoAuthority>>>();
      ssoAnswers.push(answer);
      return answer.promise;
    });

    const pending = workSources(
      'postgres://two',
      { waitUntil: () => undefined },
      { orgs, sso }
    ).create(input({ principal: 'webhook_bot' }) as never);

    await flush();
    expect(orgs).toHaveBeenCalledTimes(2);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(txCalls).toBe(0);

    orgAnswers.forEach(answer => answer.resolve(okOrgs()));
    ssoAnswers.forEach(answer => answer.resolve({ outcome: 'not_found' }));

    expect(await pending).toEqual({ outcome: 'invalid_session' });
    expect(connections).toEqual(['postgres://two']);
    expect(txCalls).toBe(1);
    expect(mocks.handleAccountId).not.toHaveBeenCalled();
  });

  it('skips optional SSO and bot membership lookups when not needed', async () => {
    mocks.liveHandleAuthorityTarget.mockResolvedValue({
      accountId: ACCOUNT_ID,
      connection: null,
      organization: null,
    });
    const orgs = vi.fn<OrgsDirectory>(async () => okOrgs());
    const sso = vi.fn<SsoAuthority>(async () => ({ outcome: 'not_found' }));

    const result = await workSources(
      'postgres://three',
      { waitUntil: () => undefined },
      { orgs, sso }
    ).create(input({ principal: 'session' }) as never);

    expect(result).toEqual({ outcome: 'invalid_session' });
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).not.toHaveBeenCalled();
    expect(connections).toEqual(['postgres://three']);
  });
});
