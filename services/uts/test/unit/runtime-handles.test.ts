import { UTS_SANDBOX_WORKLOAD } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { IdentityStore } from '../../src/db/client';
import type { LocalCredentialDeps } from '../../src/local-credentials/request';
import type * as RuntimeHandleStoreModule from '../../src/local-credentials/runtime-handle-store';
import { handleRuntimeHandleRequest } from '../../src/local-credentials/runtime-handles';
import type * as SsoAuthorityPorts from '../../src/sso-authority/ports';
import type * as SsoAuthorityPrefetch from '../../src/sso-authority/prefetch';

const mocks = vi.hoisted(() => ({
  createIdentityStoreSession: vi.fn(),
  sandboxSessionBinding: vi.fn(),
  resolveOrgAuthorityOrNull: vi.fn(),
  issueRuntimeHandle: vi.fn(),
  verifyRuntimeHandle: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return { ...actual, createIdentityStoreSession: mocks.createIdentityStoreSession };
});

vi.mock('../../src/sso-authority/prefetch', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPrefetch>();
  return { ...actual, sandboxSessionBinding: mocks.sandboxSessionBinding };
});

vi.mock('../../src/sso-authority/ports', async importOriginal => {
  const actual = await importOriginal<typeof SsoAuthorityPorts>();
  return { ...actual, resolveOrgAuthorityOrNull: mocks.resolveOrgAuthorityOrNull };
});

vi.mock('../../src/local-credentials/runtime-handle-store', async importOriginal => {
  const actual = await importOriginal<typeof RuntimeHandleStoreModule>();
  return {
    ...actual,
    issueRuntimeHandle: mocks.issueRuntimeHandle,
    verifyRuntimeHandle: mocks.verifyRuntimeHandle,
  };
});

const ACCOUNT = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';

const binding = {
  grantId: '44444444-4444-4444-8444-444444444444',
  sessionId: 'agent_runtime_handles_test',
  sandboxSessionKey: 'agent_runtime_handles_test:0',
  authorizationId: '55555555-5555-4555-8555-555555555555',
  allocationId: 'allocation-1',
  kiloSessionId: 'ses_runtime_handles_test',
  nonce: 'A'.repeat(43),
  mode: 'contained',
  fence: {
    plane: 'control',
    providerInstanceId: 'provider-1',
    wrapperInstanceId: 'wrapper-1',
    connectionId: 'connection-1',
    connectionOrdinal: 1,
  },
  iat: 1_800_000_000,
  exp: 1_800_003_600,
} as const;

const state = {
  held: false,
  connections: 0,
  releases: 0,
  transactions: 0,
};

const fakeStore = {
  drizzle: async (work: (db: object) => Promise<unknown>) => work({}),
  transaction: async (work: (tx: object) => Promise<unknown>) => {
    state.transactions++;
    return work({});
  },
} as unknown as IdentityStore;

function session() {
  return {
    scope: async <Result>(work: () => Promise<Result>) => await work(),
    access: async <Result>(work: (store: IdentityStore) => Promise<Result>) => {
      if (!state.held) {
        state.held = true;
        state.connections++;
      }
      return await work(fakeStore);
    },
    track: <Result>(work: Promise<Result>) => work,
    release: () => {
      state.held = false;
      state.releases++;
    },
  };
}

function deps(): LocalCredentialDeps {
  return {
    config: { environment: 'development' } as LocalCredentialDeps['config'],
    context: {} as ExecutionContext,
    callers: async () => ({ status: 'verified', workload: UTS_SANDBOX_WORKLOAD }),
    connectionString: 'postgres://unused',
    ports: {
      orgs: async () => ({ outcome: 'ok', organizations: [] }),
      sso: async () => ({ outcome: 'not_found' }),
    },
  };
}

const issue = (body: unknown) =>
  new Request('https://issuer.test/internal/runtime-handles', {
    method: 'POST',
    headers: { Authorization: 'Bearer caller' },
    body: JSON.stringify(body),
  });

describe('handleRuntimeHandleRequest identity-store connection lifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.held = false;
    state.connections = 0;
    state.releases = 0;
    state.transactions = 0;
    mocks.createIdentityStoreSession.mockImplementation(() => session());
    mocks.sandboxSessionBinding.mockResolvedValue({ accountId: ACCOUNT, orgId: ORG });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue({ kind: 'not_member' });
    mocks.issueRuntimeHandle.mockResolvedValue({
      claims: { ...binding, aud: 'cloud-agent-next:runtime-credential-proxy', userId: ACCOUNT },
      reused: false,
    });
  });

  it('releases the lookup connection before the organization authority RPC', async () => {
    let heldDuringAuthority: boolean | undefined;
    mocks.resolveOrgAuthorityOrNull.mockImplementation(async () => {
      heldDuringAuthority = state.held;
      return { kind: 'not_member' };
    });

    const handlerDeps = deps();
    const response = await handleRuntimeHandleRequest(issue({ binding }), handlerDeps);

    expect(response.status).toBe(200);
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledWith(handlerDeps.ports, ACCOUNT, ORG);
    expect(heldDuringAuthority).toBe(false);
    expect(state.releases).toBe(1);
    expect(state.connections).toBe(2);
    expect(state.transactions).toBe(1);
  });

  it('reuses one connection for a personal grant without an authority RPC', async () => {
    mocks.sandboxSessionBinding.mockResolvedValue({ accountId: ACCOUNT, orgId: null });

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(200);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(state.releases).toBe(0);
    expect(state.connections).toBe(1);
    expect(state.transactions).toBe(1);
  });

  it('returns 403 without starting a write transaction when the sandbox binding is missing', async () => {
    mocks.sandboxSessionBinding.mockResolvedValue(null);

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(403);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.issueRuntimeHandle).not.toHaveBeenCalled();
    expect(state.transactions).toBe(0);
  });
});
