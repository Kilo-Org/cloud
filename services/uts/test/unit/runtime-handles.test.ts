import {
  UTS_RUNTIME_HANDLE_ALG,
  UTS_RUNTIME_HANDLE_TYP,
  UTS_SANDBOX_WORKLOAD,
} from '@kilocode/uts-contracts';
import { base64url } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import type { LocalCredentialDeps } from '../../src/local-credentials/request';
import type * as RuntimeHandleStoreModule from '../../src/local-credentials/runtime-handle-store';
import { handleRuntimeHandleRequest } from '../../src/local-credentials/runtime-handles';
import type * as SsoAuthorityPorts from '../../src/sso-authority/ports';
import type * as SsoAuthorityPrefetch from '../../src/sso-authority/prefetch';

const mocks = vi.hoisted(() => ({
  createIdentityStoreSession: vi.fn(),
  withIdentityStore: vi.fn(),
  sandboxSessionBinding: vi.fn(),
  resolveOrgAuthorityOrNull: vi.fn(),
  issueRuntimeHandle: vi.fn(),
  readRuntimeHandleForVerify: vi.fn(),
  recheckRuntimeHandle: vi.fn(),
  runtimeHandleClaims: vi.fn(),
}));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    createIdentityStoreSession: mocks.createIdentityStoreSession,
    withIdentityStore: mocks.withIdentityStore,
  };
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
    readRuntimeHandleForVerify: mocks.readRuntimeHandleForVerify,
    recheckRuntimeHandle: mocks.recheckRuntimeHandle,
    runtimeHandleClaims: mocks.runtimeHandleClaims,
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
  new Request('https://example.test/internal/runtime-handles', {
    method: 'POST',
    headers: { Authorization: 'caller' },
    body: JSON.stringify(body),
  });

const verify = (body: unknown) =>
  new Request('https://example.test/internal/runtime-handles/verify', {
    method: 'POST',
    headers: { Authorization: 'caller' },
    body: JSON.stringify(body),
  });

const credential = `${base64url.encode(
  JSON.stringify({ typ: UTS_RUNTIME_HANDLE_TYP, alg: UTS_RUNTIME_HANDLE_ALG })
)}.${base64url.encode(JSON.stringify({ sub: 'test' }))}.${base64url.encode(
  new Uint8Array(32).fill(1)
)}`;

describe('handleRuntimeHandleRequest identity-store connection lifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.held = false;
    state.connections = 0;
    state.releases = 0;
    state.transactions = 0;
    mocks.createIdentityStoreSession.mockImplementation(() => session());
    mocks.withIdentityStore.mockImplementation(
      async (
        _connectionString: string,
        _context: ExecutionContext,
        work: (store: IdentityStore) => Promise<unknown>
      ) => await work(fakeStore)
    );
    mocks.sandboxSessionBinding.mockResolvedValue({ accountId: ACCOUNT, orgId: ORG });
    mocks.resolveOrgAuthorityOrNull.mockResolvedValue({
      kind: 'member',
      organization: { id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
      authorityVersion: 7,
    });
    mocks.issueRuntimeHandle.mockResolvedValue({
      claims: { ...binding, aud: 'cloud-agent-next:runtime-credential-proxy', userId: ACCOUNT },
      reused: false,
    });
    mocks.readRuntimeHandleForVerify.mockResolvedValue({
      binding,
      accountId: ACCOUNT,
      orgId: ORG,
    });
    mocks.recheckRuntimeHandle.mockResolvedValue({ sub: 'test' });
    mocks.runtimeHandleClaims.mockReturnValue({ sub: 'test' });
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

  it('releases the lookup connection before the organization authority RPC on verify', async () => {
    let heldDuringAuthority: boolean | undefined;
    mocks.resolveOrgAuthorityOrNull.mockImplementation(async () => {
      heldDuringAuthority = state.held;
      return {
        kind: 'member',
        organization: { id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' },
        sso: { kind: 'not_checked' },
        authorityVersion: 7,
      };
    });

    const handlerDeps = deps();
    const response = await handleRuntimeHandleRequest(verify({ credential }), handlerDeps);

    expect(response.status).toBe(200);
    expect(mocks.resolveOrgAuthorityOrNull).toHaveBeenCalledWith(handlerDeps.ports, ACCOUNT, ORG);
    expect(heldDuringAuthority).toBe(false);
    expect(state.releases).toBe(1);
    expect(state.connections).toBe(2);
    expect(mocks.readRuntimeHandleForVerify).toHaveBeenCalledWith({}, expect.any(Buffer), false);
  });

  it('reuses one verify connection for personal and expiryOnly handles without an authority RPC', async () => {
    mocks.readRuntimeHandleForVerify.mockResolvedValue({
      binding,
      accountId: ACCOUNT,
      orgId: null,
    });
    const personal = await handleRuntimeHandleRequest(verify({ credential }), deps());
    expect(personal.status).toBe(200);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.recheckRuntimeHandle).not.toHaveBeenCalled();
    expect(state.releases).toBe(0);
    expect(state.connections).toBe(1);

    state.held = false;
    state.connections = 0;
    mocks.readRuntimeHandleForVerify.mockResolvedValue({
      binding,
      accountId: ACCOUNT,
      orgId: ORG,
    });
    const expiryOnly = await handleRuntimeHandleRequest(
      verify({ credential, expiryOnly: true }),
      deps()
    );
    expect(expiryOnly.status).toBe(200);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.recheckRuntimeHandle).not.toHaveBeenCalled();
    expect(state.releases).toBe(0);
    expect(state.connections).toBe(1);
  });

  it('returns 403 without a second verify connection for definitive authority refusals', async () => {
    for (const authority of [
      { kind: 'not_member' as const },
      {
        kind: 'member' as const,
        organization: { id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'required' },
        sso: { kind: 'not_checked' as const },
      },
    ]) {
      state.held = false;
      state.connections = 0;
      state.releases = 0;
      mocks.resolveOrgAuthorityOrNull.mockResolvedValueOnce(authority);
      const response = await handleRuntimeHandleRequest(verify({ credential }), deps());
      expect(response.status).toBe(403);
      expect(state.connections).toBe(1);
      expect(state.releases).toBe(1);
      expect(mocks.recheckRuntimeHandle).not.toHaveBeenCalled();
    }
  });

  it('logs verify org authority failures without raw messages or identifiers', async () => {
    const rawMessage = `upstream connection failure for ${ACCOUNT} in ${ORG}`;
    mocks.resolveOrgAuthorityOrNull.mockRejectedValue(new Error(rawMessage));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(verify({ credential }), deps());

    expect(response.status).toBe(503);
    expect(state.connections).toBe(1);
    expect(state.releases).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawMessage);
    expect(line).not.toContain(ACCOUNT);
    expect(line).not.toContain(ORG);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'verify',
      stage: 'org_authority',
      error: 'Error',
    });
  });

  it('returns 403 without starting a write transaction when the sandbox binding is missing', async () => {
    mocks.sandboxSessionBinding.mockResolvedValue(null);

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(403);
    expect(mocks.resolveOrgAuthorityOrNull).not.toHaveBeenCalled();
    expect(mocks.issueRuntimeHandle).not.toHaveBeenCalled();
    expect(state.transactions).toBe(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs IdentityStoreError attribution when the binding lookup fails', async () => {
    mocks.sandboxSessionBinding.mockRejectedValue(
      new IdentityStoreError('retryable', {
        sqlState: '08006',
        constraint: undefined,
        table: undefined,
        systemCode: 'ECONNREFUSED',
      })
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(mocks.issueRuntimeHandle).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'issue',
      stage: 'binding_lookup',
      error: 'IdentityStoreError',
      failure: 'retryable',
      sqlState: '08006',
      systemCode: 'ECONNREFUSED',
    });
  });

  it('logs IdentityStoreError attribution when issuing the runtime handle fails', async () => {
    mocks.issueRuntimeHandle.mockRejectedValue(
      new IdentityStoreError('permanent', {
        sqlState: '23505',
        constraint: 'runtime_handles_credential_hash_key',
        table: 'runtime_handles',
        systemCode: undefined,
      })
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'issue',
      stage: 'issue_handle',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '23505',
      constraint: 'runtime_handles_credential_hash_key',
      table: 'runtime_handles',
    });
  });

  it('logs org authority failures without raw error messages or identifiers', async () => {
    const rawMessage = `upstream connection failure for ${ACCOUNT} in ${ORG}`;
    mocks.resolveOrgAuthorityOrNull.mockRejectedValue(new Error(rawMessage));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(503);
    expect(state.releases).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawMessage);
    expect(line).not.toContain(ACCOUNT);
    expect(line).not.toContain(ORG);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'issue',
      stage: 'org_authority',
      error: 'Error',
    });
  });

  it('logs unknown attribution for non-Error failures without raw values', async () => {
    const rawValue = 'connection detail that must not be logged';
    mocks.createIdentityStoreSession.mockImplementation(() => {
      throw rawValue;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(issue({ binding }), deps());

    expect(response.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawValue);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'issue',
      stage: 'binding_lookup',
      error: 'unknown',
    });
  });

  it('logs verify-path handle failures with verify operation attribution', async () => {
    mocks.readRuntimeHandleForVerify.mockRejectedValue(
      new IdentityStoreError('permanent', {
        sqlState: '42501',
        constraint: undefined,
        table: 'runtime_handles',
        systemCode: undefined,
      })
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(verify({ credential }), deps());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(mocks.readRuntimeHandleForVerify).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'verify',
      stage: 'verify_handle',
      error: 'IdentityStoreError',
      failure: 'permanent',
      sqlState: '42501',
      table: 'runtime_handles',
    });
  });

  it('logs verify-path store connection failures with verify operation attribution', async () => {
    const rawMessage = 'upstream connection failure';
    mocks.createIdentityStoreSession.mockImplementation(() => {
      throw new Error(rawMessage);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await handleRuntimeHandleRequest(verify({ credential }), deps());

    expect(response.status).toBe(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0]?.[0]);
    expect(line).not.toContain(rawMessage);
    expect(JSON.parse(line)).toEqual({
      event: 'uts.local_credentials.runtime_handle_failed',
      operation: 'verify',
      stage: 'verify_handle',
      error: 'Error',
    });
  });
});
