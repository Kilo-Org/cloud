import { Buffer } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { RedeemedScmHeaders } from '../scm-broker/managed-forwarding.js';
import type { RuntimeProxyHandleClaims } from '../runtime-credential-proxy.js';
import type { Env } from '../types.js';
import { answerStackProxyRequest } from './stack-proxy-requests.js';

const gitTokenRpcAuthMock = vi.hoisted(() =>
  vi.fn(async (_env: unknown, _route: string, _ctx?: unknown) => undefined)
);
const redeemScmCapabilityHeadersMock = vi.hoisted(() =>
  vi.fn(
    async (
      _request: { contentType?: string; body?: Uint8Array },
      _service: unknown,
      _authority: unknown,
      _containerId: unknown,
      _auth: unknown
    ): Promise<RedeemedScmHeaders | undefined> => undefined
  )
);
const verifyRuntimeCredentialProxyHandleMock = vi.hoisted(() =>
  vi.fn(
    async (
      _env: unknown,
      _handle: string,
      _ctx?: unknown
    ): Promise<RuntimeProxyHandleClaims | null> => null
  )
);

vi.mock('../services/git-token-rpc-auth.js', () => ({ gitTokenRpcAuth: gitTokenRpcAuthMock }));
vi.mock('../scm-broker/managed-forwarding.js', () => ({
  redeemScmCapabilityHeaders: redeemScmCapabilityHeadersMock,
}));
vi.mock(import('../runtime-credential-proxy.js'), async importOriginal => ({
  ...(await importOriginal()),
  verifyRuntimeCredentialProxyHandle: verifyRuntimeCredentialProxyHandleMock,
}));

const VALID_COMMIT_BASE64 =
  'dHJlZSAwMTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5CmF1dGhvciBUZXN0IDx0QGV4YW1wbGUuY29tPiAxNzAwMDAwMDAwICswMDAwCmNvbW1pdHRlciBUZXN0IDx0QGV4YW1wbGUuY29tPiAxNzAwMDAwMDAwICswMDAwCgptZXNzYWdlCg==';

const grant: AwsStackProxyGrant = {
  address: '10.84.1.20',
  instanceId: 'i-0123456789abcdef0',
  sandboxId: 'sbx_test',
  allocationId: '11111111-1111-4111-8111-111111111111',
  allocationRef: 'aws-ec2/test',
  audit: false,
  interceptedHosts: [],
};

describe('AWS stack proxy signing request', () => {
  it('answers a refusal when the signing handler throws', async () => {
    const throwingGrant: AwsStackProxyGrant = { ...grant };
    Object.defineProperty(throwingGrant, 'build', {
      get() {
        throw new Error('unexpected grant shape');
      },
    });
    const id = crypto.randomUUID();
    const reply = await answerStackProxyRequest({} as Env, throwingGrant, {
      type: 'git_sign',
      id,
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: 'dHJlZQ==' },
    });
    expect(reply).toEqual({ type: 'git_sign_result', id, result: { kind: 'deny', status: 503 } });
  });

  it('rejects malformed commit base64 before validation or authorization', async () => {
    for (const malformed of [
      `${VALID_COMMIT_BASE64}!`,
      'ab-_',
      'AA=',
      'AA=A',
      '====',
      'e30\v',
      'AA\u012bA',
    ]) {
      verifyRuntimeCredentialProxyHandleMock.mockClear();
      const message = {
        type: 'git_sign' as const,
        id: crypto.randomUUID(),
        sandboxId: 'sbx_test',
        allocationId: '11111111-1111-4111-8111-111111111111',
        handle: 'handle-token',
        commit: { base64: malformed },
      };
      const reply = await answerStackProxyRequest({} as Env, grant, message);
      expect(reply).toEqual({
        type: 'git_sign_result',
        id: message.id,
        result: { kind: 'deny', status: 400 },
      });
      expect(message.commit.base64).toBe(malformed);
      expect(verifyRuntimeCredentialProxyHandleMock).not.toHaveBeenCalled();
    }
  });

  it('clears commit base64 before the first downstream RPC', async () => {
    const message = {
      type: 'git_sign' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: VALID_COMMIT_BASE64 },
    };
    verifyRuntimeCredentialProxyHandleMock.mockClear();
    verifyRuntimeCredentialProxyHandleMock.mockImplementationOnce(async () => {
      expect(message.commit.base64).toBe('');
      return null;
    });
    const reply = await answerStackProxyRequest({} as Env, grant, message);
    expect(verifyRuntimeCredentialProxyHandleMock).toHaveBeenCalledTimes(1);
    expect(message.commit.base64).toBe('');
    expect(reply).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 401 },
    });
  });

  it.each([
    ['quota_exceeded', 429],
    ['signing_unavailable', 503],
    ['capability_invalid', 403],
  ])('answers a signer refusal of %s with %i', async (reason, status) => {
    verifyRuntimeCredentialProxyHandleMock.mockResolvedValueOnce({
      userId: 'user-1',
      sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
    } as unknown as RuntimeProxyHandleClaims);
    const env = {
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: () => ({
          authorizeAwsGitCommitSigning: async () => ({
            type: 'authorized',
            sandboxId: 'sbx_test',
            provider: 'aws-ec2',
            capability: 'capability',
            outboundContainerId: 'container-1',
          }),
        }),
      },
      GIT_COMMIT_SIGNER: { signGitCommit: async () => ({ success: false, reason }) },
    } as unknown as Env;
    const id = crypto.randomUUID();
    const reply = await answerStackProxyRequest(env, grant, {
      type: 'git_sign',
      id,
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: VALID_COMMIT_BASE64 },
    });
    expect(reply).toEqual({ type: 'git_sign_result', id, result: { kind: 'deny', status } });
  });

  it('denies when the deployment runtime handle issuer is invalid', async () => {
    verifyRuntimeCredentialProxyHandleMock.mockClear();
    const message = {
      type: 'git_sign' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: VALID_COMMIT_BASE64 },
    };
    const reply = await answerStackProxyRequest(
      { RUNTIME_HANDLE_ISSUER: 'invalid' } as Env,
      grant,
      message
    );
    expect(reply).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 401 },
    });
    expect(verifyRuntimeCredentialProxyHandleMock).not.toHaveBeenCalled();
  });
});

describe('AWS stack proxy SCM request', () => {
  it('forwards the execution context to gitTokenRpcAuth and clears body base64', async () => {
    gitTokenRpcAuthMock.mockClear();
    redeemScmCapabilityHeadersMock.mockClear();
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: 'repo:read',
              outboundContainerId: 'container-1',
            },
          }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const ctx = { waitUntil: vi.fn() };
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [],
      body: { contentType: 'application/json', base64: 'e30=' },
    };
    gitTokenRpcAuthMock.mockImplementationOnce(async () => {
      expect(message.body.base64).toBe('');
      return undefined;
    });
    redeemScmCapabilityHeadersMock.mockImplementationOnce(async request => {
      expect(message.body.base64).toBe('');
      expect(Array.from(request.body ?? [])).toEqual([123, 125]);
      return undefined;
    });
    const reply = await answerStackProxyRequest(env, grant, message, ctx);
    expect(gitTokenRpcAuthMock).toHaveBeenCalledWith(env, 'redeemGitHubSessionCapability', ctx);
    expect(message.body.base64).toBe('');
    expect(redeemScmCapabilityHeadersMock).toHaveBeenCalledWith(
      {
        method: 'POST',
        url: 'https://api.github.com/graphql',
        contentType: 'application/json',
        body: expect.any(Uint8Array),
      },
      env.GIT_TOKEN_SERVICE,
      { provider: 'github', capability: 'repo:read' },
      'container-1',
      undefined
    );
    const forwardedBody = redeemScmCapabilityHeadersMock.mock.calls[0]?.[0].body;
    expect(Array.from(forwardedBody ?? [])).toEqual([123, 125]);
    expect(reply).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 502 },
    });
  });

  it('decodes managed SCM bodies through the fallback when Uint8Array.fromBase64 is unavailable', async () => {
    gitTokenRpcAuthMock.mockClear();
    redeemScmCapabilityHeadersMock.mockClear();
    const original = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
    Object.defineProperty(Uint8Array, 'fromBase64', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      const env = {
        SANDBOX_CONTROL: {
          getByName: () => ({
            admitAwsScm: async () => ({
              ok: true,
              authority: {
                type: 'managed',
                provider: 'github',
                capability: 'repo:read',
                outboundContainerId: 'container-1',
              },
            }),
          }),
        },
        GIT_TOKEN_SERVICE: { fake: true },
      } as unknown as Env;
      const message = {
        type: 'scm' as const,
        id: crypto.randomUUID(),
        sandboxId: 'sbx_test',
        allocationId: '11111111-1111-4111-8111-111111111111',
        method: 'POST',
        url: 'https://api.github.com/graphql',
        headers: [],
        body: { contentType: 'application/json', base64: 'e3\n0' },
      };
      const reply = await answerStackProxyRequest(env, grant, message);
      const forwardedBody = redeemScmCapabilityHeadersMock.mock.calls[0]?.[0].body;
      expect(forwardedBody).toBeInstanceOf(Uint8Array);
      expect(forwardedBody?.byteOffset).toBe(0);
      expect(forwardedBody?.buffer.byteLength).toBe(forwardedBody?.byteLength);
      expect(Array.from(forwardedBody ?? [])).toEqual([123, 125]);
      expect(message.body.base64).toBe('');
      expect(reply).toEqual({
        type: 'scm_result',
        id: message.id,
        result: { kind: 'deny', status: 502 },
      });
    } finally {
      if (original === undefined) delete (Uint8Array as { fromBase64?: unknown }).fromBase64;
      else Object.defineProperty(Uint8Array, 'fromBase64', original);
    }
  });

  it('rejects malformed commit base64 through the fallback when Uint8Array.fromBase64 is unavailable', async () => {
    const original = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
    Object.defineProperty(Uint8Array, 'fromBase64', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    try {
      for (const malformed of ['ab-_', 'AA=', 'AA=A', '====', 'e30\v', 'AA\u012bA']) {
        verifyRuntimeCredentialProxyHandleMock.mockClear();
        const message = {
          type: 'git_sign' as const,
          id: crypto.randomUUID(),
          sandboxId: 'sbx_test',
          allocationId: '11111111-1111-4111-8111-111111111111',
          handle: 'handle-token',
          commit: { base64: malformed },
        };
        const reply = await answerStackProxyRequest({} as Env, grant, message);
        expect(reply).toEqual({
          type: 'git_sign_result',
          id: message.id,
          result: { kind: 'deny', status: 400 },
        });
        expect(verifyRuntimeCredentialProxyHandleMock).not.toHaveBeenCalled();
      }
    } finally {
      if (original === undefined) delete (Uint8Array as { fromBase64?: unknown }).fromBase64;
      else Object.defineProperty(Uint8Array, 'fromBase64', original);
    }
  });

  it('accepts unpadded base64 with ASCII whitespace in managed SCM bodies', async () => {
    gitTokenRpcAuthMock.mockClear();
    redeemScmCapabilityHeadersMock.mockClear();
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: 'repo:read',
              outboundContainerId: 'container-1',
            },
          }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [],
      body: { contentType: 'application/json', base64: 'e3\n0' },
    };
    const reply = await answerStackProxyRequest(env, grant, message);
    expect(redeemScmCapabilityHeadersMock).toHaveBeenCalledWith(
      {
        method: 'POST',
        url: 'https://api.github.com/graphql',
        contentType: 'application/json',
        body: expect.any(Uint8Array),
      },
      env.GIT_TOKEN_SERVICE,
      { provider: 'github', capability: 'repo:read' },
      'container-1',
      undefined
    );
    const forwardedBody = redeemScmCapabilityHeadersMock.mock.calls[0]?.[0].body;
    expect(Array.from(forwardedBody ?? [])).toEqual([123, 125]);
    expect(reply).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 502 },
    });
  });

  it('clears method-override headers on an unmanaged grant-backed forward', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({ ok: true, authority: { type: 'unmanaged' } }),
        }),
      },
    } as unknown as Env;
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'GET',
      url: 'https://github.com/o/r.git/info/refs',
      headers: [['authorization', 'Bearer placeholder']] as ['authorization', string][],
    };
    expect(await answerStackProxyRequest(env, grant, message)).toEqual({
      type: 'scm_result',
      id: message.id,
      result: {
        kind: 'forward',
        headers: [
          ['authorization', 'Bearer placeholder'],
          ['x-http-method-override', ''],
          ['x-http-method', ''],
          ['x-method-override', ''],
        ],
      },
    });
  });

  it('clears method-override headers on a public SCM download forward', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({
            ok: true,
            authority: { type: 'unmanaged', exception: 'public-scm-download' },
          }),
        }),
      },
    } as unknown as Env;
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'GET',
      url: 'https://gitlab.com/gitlab-org/cli/-/releases/v1.124.0/downloads/glab.deb',
      headers: [] as [],
    };
    expect(await answerStackProxyRequest(env, grant, message)).toEqual({
      type: 'scm_result',
      id: message.id,
      result: {
        kind: 'forward',
        headers: [
          ['cookie', ''],
          ['job-token', ''],
          ['deploy-token', ''],
          ['x-gitlab-static-object-token', ''],
          ['x-http-method-override', ''],
          ['x-http-method', ''],
          ['x-method-override', ''],
        ],
      },
    });
  });

  it('clears method-override headers and drops non-empty override values on a managed forward', async () => {
    gitTokenRpcAuthMock.mockClear();
    redeemScmCapabilityHeadersMock.mockClear();
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: 'repo:read',
              outboundContainerId: 'container-1',
            },
          }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    redeemScmCapabilityHeadersMock.mockResolvedValueOnce({
      headers: {
        authorization: 'token real',
        'x-http-method-override': 'DELETE',
        'x-http-method': 'PATCH',
        'x-method-override': 'PUT',
        'x-custom': 'keep',
      },
      removePrivateToken: false,
    });
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'GET',
      url: 'https://github.com/o/r.git/info/refs',
      headers: [] as [],
    };
    expect(await answerStackProxyRequest(env, grant, message)).toEqual({
      type: 'scm_result',
      id: message.id,
      result: {
        kind: 'forward',
        headers: [
          ['authorization', 'token real'],
          ['x-custom', 'keep'],
          ['x-http-method-override', ''],
          ['x-http-method', ''],
          ['x-method-override', ''],
        ],
      },
    });
  });

  it('decodes multi-kilobyte managed SCM bodies directly without atob and releases base64', async () => {
    gitTokenRpcAuthMock.mockClear();
    redeemScmCapabilityHeadersMock.mockClear();
    const raw = new Uint8Array(16 * 1024);
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 31) & 0xff;
    const base64 = Buffer.from(raw).toString('base64');
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async () => ({
            ok: true,
            authority: {
              type: 'managed',
              provider: 'github',
              capability: 'repo:read',
              outboundContainerId: 'container-1',
            },
          }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = {
      type: 'scm' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      method: 'POST',
      url: 'https://api.github.com/graphql',
      headers: [],
      body: { contentType: 'application/octet-stream', base64 },
    };
    const atobSpy = vi.spyOn(globalThis, 'atob');
    try {
      await answerStackProxyRequest(env, grant, message);
      expect(atobSpy).not.toHaveBeenCalled();
    } finally {
      atobSpy.mockRestore();
    }
    const forwardedBody = redeemScmCapabilityHeadersMock.mock.calls[0]?.[0].body;
    expect(forwardedBody).toBeInstanceOf(Uint8Array);
    expect(Object.getPrototypeOf(forwardedBody)).toBe(Uint8Array.prototype);
    expect(forwardedBody?.byteOffset).toBe(0);
    expect(forwardedBody?.buffer.byteLength).toBe(raw.byteLength);
    expect(forwardedBody).toEqual(raw);
    expect(message.body.base64).toBe('');
  });
});
