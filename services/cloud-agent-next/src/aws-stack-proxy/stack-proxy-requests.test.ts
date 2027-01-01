import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AWS_EGRESS_CONTROL_TIMEOUT_MS } from '@kilocode/worker-utils/aws-egress';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { AwsScmAdmission } from '../egress/aws-scm-admission.js';
import type { RedeemedScmHeaders } from '../scm-broker/managed-forwarding.js';
import type { RuntimeProxyHandleClaims } from '../runtime-credential-proxy.js';
import { logger } from '../logger.js';
import type { Env } from '../types.js';
import { AwsStackProxy } from './aws-stack-proxy-do.js';
import { answerStackProxyRequest } from './stack-proxy-requests.js';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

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
  it('denies an invalid runtime handle with the stack-proxy status', async () => {
    verifyRuntimeCredentialProxyHandleMock.mockResolvedValueOnce(null);
    const message = {
      type: 'git_sign' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: '11111111-1111-4111-8111-111111111111',
      handle: 'handle-token',
      commit: { base64: VALID_COMMIT_BASE64 },
    };
    const reply = await answerStackProxyRequest({} as Env, grant, message);
    expect(reply).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 401 },
    });
  });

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

  it('maps commit-signing denials per transport and logs only session-level denials', async () => {
    const cases = [
      {
        authorization: { type: 'denied', reason: 'handle_invalid' },
        status: 401,
        logged: true,
      },
      {
        authorization: {
          type: 'denied',
          reason: 'runtime_binding_changed',
          sandboxId: 'sbx_test',
          provider: 'aws-ec2',
        },
        status: 403,
        logged: false,
      },
      {
        authorization: {
          type: 'denied',
          reason: 'quota_exceeded',
          sandboxId: 'sbx_test',
          provider: 'aws-ec2',
        },
        status: 429,
        logged: false,
      },
    ] as const;
    for (const scenario of cases) {
      verifyRuntimeCredentialProxyHandleMock.mockResolvedValueOnce({
        userId: 'user-1',
        sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      } as unknown as RuntimeProxyHandleClaims);
      const env = {
        SANDBOX_SESSION: {
          idFromName: (name: string) => name,
          get: () => ({
            authorizeAwsGitCommitSigning: async () => scenario.authorization,
          }),
        },
      } as unknown as Env;
      const withFields = vi.spyOn(logger, 'withFields');
      const message = {
        type: 'git_sign' as const,
        id: crypto.randomUUID(),
        sandboxId: 'sbx_test',
        allocationId: '11111111-1111-4111-8111-111111111111',
        handle: 'handle-token',
        commit: { base64: VALID_COMMIT_BASE64 },
      };
      const reply = await answerStackProxyRequest(env, grant, message);
      expect(reply).toEqual({
        type: 'git_sign_result',
        id: message.id,
        result: { kind: 'deny', status: scenario.status },
      });
      if (scenario.logged) {
        expect(withFields).toHaveBeenCalledWith(
          expect.objectContaining({
            logTag: 'cloud_agent_git_commit_sign_denied',
            reason: scenario.authorization.reason,
          })
        );
      } else {
        expect(withFields).not.toHaveBeenCalled();
      }
      withFields.mockRestore();
    }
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

  it('forwards authorization and private-token through the shared credential header map', async () => {
    let admitted: unknown;
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: async (_proof: unknown, request: AwsScmAdmission) => {
            admitted = request;
            return { ok: true, authority: { type: 'unmanaged' } };
          },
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
      headers: [
        ['authorization', 'Bearer placeholder'],
        ['private-token', 'placeholder'],
      ] as ['authorization' | 'private-token', string][],
    };
    await answerStackProxyRequest(env, grant, message);
    expect(admitted).toEqual({
      target: { url: message.url, method: message.method },
      authorization: { authorization: 'Bearer placeholder', privateToken: 'placeholder' },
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

describe('AWS stack proxy downstream deadlines', () => {
  const never = <T>(): Promise<T> => new Promise<T>(() => {});
  const managedAdmission = {
    ok: true as const,
    authority: {
      type: 'managed' as const,
      provider: 'github' as const,
      capability: 'repo:read',
      outboundContainerId: 'container-1',
    },
  };
  const scmMessage = (extra?: { body?: { contentType: string; base64: string } }) => ({
    type: 'scm' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    method: 'POST' as const,
    url: 'https://api.github.com/graphql',
    headers: [] as [],
    ...extra,
  });
  const gitSignMessage = () => ({
    type: 'git_sign' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    handle: 'handle-token',
    commit: { base64: VALID_COMMIT_BASE64 },
  });
  const auditMessage = () => ({
    type: 'audit' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    request: {
      requestId: '00000000-0000-4000-8000-000000000010',
      allocationRef: 'aws-ec2/test',
      timestamp: '2026-01-01T00:00:00.000Z',
      method: 'GET',
      hostname: 'api.github.com',
      protocol: 'https:' as const,
      port: 443,
      decision: 'allowed' as const,
    },
  });
  const secretMessage = () => ({
    type: 'secret' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: '11111111-1111-4111-8111-111111111111',
    credential: `kcp1.abc.secret.${'a'.repeat(64)}`,
    method: 'GET' as const,
    url: 'https://api.github.com/',
  });
  const buildGrant: AwsStackProxyGrant = {
    ...grant,
    build: {
      environmentId: '00000000-0000-4000-8000-000000000002',
      buildId: '00000000-0000-4000-8000-000000000003',
    },
  };
  const authorizedSigning = {
    type: 'authorized' as const,
    sandboxId: 'sbx_test',
    provider: 'aws-ec2' as const,
    capability: 'capability',
    outboundContainerId: 'container-1',
  };

  beforeEach(() => {
    vi.useFakeTimers();
    gitTokenRpcAuthMock.mockReset();
    gitTokenRpcAuthMock.mockImplementation(async () => undefined);
    redeemScmCapabilityHeadersMock.mockReset();
    redeemScmCapabilityHeadersMock.mockImplementation(async () => undefined);
    verifyRuntimeCredentialProxyHandleMock.mockReset();
    verifyRuntimeCredentialProxyHandleMock.mockImplementation(async () => null);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('denies an SCM request whose admission RPC never settles at the shared deadline', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: () => never() }),
      },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('denies an SCM request whose token auth RPC never settles and clears base64 first', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: async () => managedAdmission }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    gitTokenRpcAuthMock.mockImplementation(() => never());
    const message = scmMessage({
      body: { contentType: 'application/json', base64: 'e30=' },
    });
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(0);
    expect(gitTokenRpcAuthMock).toHaveBeenCalledTimes(1);
    expect(message.body?.base64).toBe('');
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(redeemScmCapabilityHeadersMock).not.toHaveBeenCalled();
  });

  it('denies an SCM request whose capability redemption RPC never settles', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: async () => managedAdmission }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    redeemScmCapabilityHeadersMock.mockImplementation(() => never());
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('shares one deadline across sequential SCM hops and skips RPCs after expiry', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: () =>
            new Promise(resolve => {
              setTimeout(() => resolve(managedAdmission), 10_000);
            }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    redeemScmCapabilityHeadersMock.mockImplementation(() => never());
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gitTokenRpcAuthMock).toHaveBeenCalledTimes(1);
    expect(redeemScmCapabilityHeadersMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4_999);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('does not start the next SCM RPC when the budget is consumed by the previous hop', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: () =>
            new Promise(resolve => {
              setTimeout(() => resolve(managedAdmission), AWS_EGRESS_CONTROL_TIMEOUT_MS);
            }),
        }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(gitTokenRpcAuthMock).not.toHaveBeenCalled();
    expect(redeemScmCapabilityHeadersMock).not.toHaveBeenCalled();
  });

  it('absorbs late rejections from downstream RPCs that settle after the timeout', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({
          admitAwsScm: () =>
            new Promise((_, reject) => {
              setTimeout(
                () => reject(new Error('late failure')),
                AWS_EGRESS_CONTROL_TIMEOUT_MS + 1
              );
            }),
        }),
      },
    } as unknown as Env;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const message = scmMessage();
      const pending = answerStackProxyRequest(env, grant, message);
      await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS + 1);
      await expect(pending).resolves.toEqual({
        type: 'scm_result',
        id: message.id,
        result: { kind: 'deny', status: 503 },
      });
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('bounds build-grant SCM admission and audit RPCs', async () => {
    const env = {
      ENVIRONMENT_BUILD: {
        getByName: () => ({
          admitAwsBuildScm: () => never(),
          recordAwsBuildEgressAudit: () => never(),
        }),
      },
    } as unknown as Env;
    const scm = scmMessage();
    const audit = auditMessage();
    const scmPending = answerStackProxyRequest(env, buildGrant, scm);
    const auditPending = answerStackProxyRequest(env, buildGrant, audit);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(scmPending).resolves.toEqual({
      type: 'scm_result',
      id: scm.id,
      result: { kind: 'deny', status: 503 },
    });
    await expect(auditPending).resolves.toEqual({
      type: 'audit_result',
      id: audit.id,
      accepted: false,
    });
  });

  it('bounds a hung runtime handle verification RPC and clears commit base64 first', async () => {
    verifyRuntimeCredentialProxyHandleMock.mockImplementation(() => never());
    const message = gitSignMessage();
    const pending = answerStackProxyRequest({} as Env, grant, message);
    await vi.advanceTimersByTimeAsync(0);
    expect(verifyRuntimeCredentialProxyHandleMock).toHaveBeenCalledTimes(1);
    expect(message.commit.base64).toBe('');
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('bounds a hung session authorization RPC', async () => {
    verifyRuntimeCredentialProxyHandleMock.mockResolvedValueOnce({
      userId: 'user-1',
      sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
    } as unknown as RuntimeProxyHandleClaims);
    const env = {
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: () => ({ authorizeAwsGitCommitSigning: () => never() }),
      },
    } as unknown as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('bounds a hung commit signing RPC', async () => {
    verifyRuntimeCredentialProxyHandleMock.mockResolvedValueOnce({
      userId: 'user-1',
      sessionId: 'workspace_00000000-0000-4000-8000-000000000001',
    } as unknown as RuntimeProxyHandleClaims);
    const env = {
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: () => ({ authorizeAwsGitCommitSigning: async () => authorizedSigning }),
      },
      GIT_COMMIT_SIGNER: { signGitCommit: () => never() },
    } as unknown as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('bounds a hung audit RPC', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ recordAwsEgressAudit: () => never() }),
      },
    } as unknown as Env;
    const message = auditMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'audit_result',
      id: message.id,
      accepted: false,
    });
  });

  it('bounds a hung secret resolution RPC and reports it as retryable unavailability', async () => {
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ resolveAwsNetworkSecret: () => never() }),
      },
    } as unknown as Env;
    const message = secretMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await expect(pending).resolves.toEqual({
      type: 'secret_result',
      id: message.id,
      result: { kind: 'unavailable', retryable: true },
    });
  });

  it('caps body decisions, releases slots after timeout, and recovers a healthy request', async () => {
    let hung = true;
    const admitAwsScm = vi.fn(async () =>
      hung ? never<never>() : { ok: true as const, authority: { type: 'unmanaged' as const } }
    );
    const env = {
      SANDBOX_CONTROL: { getByName: () => ({ admitAwsScm }) },
    } as unknown as Env;
    const activeLink = {
      seq: 1,
      instanceId: grant.instanceId,
      protocolVersion: 3,
      connectedAt: 0,
    };
    const storage = new Map<string, unknown>([
      ['active-link', activeLink],
      [`grant:${grant.address}`, grant],
    ]);
    const ctx = {
      id: { name: '11111111-1111-4111-8111-111111111111' },
      storage: {
        get: async (key: string) => storage.get(key),
        list: async ({ prefix = '' }: { prefix?: string } = {}) =>
          new Map([...storage].filter(([key]) => key.startsWith(prefix))),
        put: async (key: string, value: unknown) => {
          storage.set(key, value);
        },
        delete: async (keys: string | string[]) => {
          for (const key of Array.isArray(keys) ? keys : [keys]) storage.delete(key);
        },
      },
    };
    const proxy = new AwsStackProxy(ctx as never, env);
    let attachment: unknown = {
      phase: 'ready',
      seq: activeLink.seq,
      instanceId: activeLink.instanceId,
      protocolVersion: activeLink.protocolVersion,
      snapshotAt: 0,
      acknowledged: true,
    };
    const sent: unknown[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      serializeAttachment: (value: unknown) => {
        attachment = value;
      },
      deserializeAttachment: () => attachment,
      send: (data: string) => sent.push(JSON.parse(data)),
      close: vi.fn(),
    } as unknown as WebSocket;

    const bodyMessages = Array.from({ length: 4 }, () =>
      scmMessage({ body: { contentType: 'application/json', base64: 'e30=' } })
    );
    const pending = bodyMessages.map(message =>
      proxy.webSocketMessage(socket, JSON.stringify(message))
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(admitAwsScm).toHaveBeenCalledTimes(4);
    expect(sent).toEqual([]);

    const refused = scmMessage({ body: { contentType: 'application/json', base64: 'e30=' } });
    await proxy.webSocketMessage(socket, JSON.stringify(refused));
    expect(admitAwsScm).toHaveBeenCalledTimes(4);
    expect(sent).toContainEqual({
      type: 'scm_result',
      id: refused.id,
      result: { kind: 'deny', status: 503 },
    });

    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await Promise.all(pending);
    expect(sent).toHaveLength(5);
    for (const message of bodyMessages) {
      expect(sent).toContainEqual({
        type: 'scm_result',
        id: message.id,
        result: { kind: 'deny', status: 503 },
      });
    }

    hung = false;
    const healthy = scmMessage({ body: { contentType: 'application/json', base64: 'e30=' } });
    const healthyPending = proxy.webSocketMessage(socket, JSON.stringify(healthy));
    await vi.advanceTimersByTimeAsync(0);
    await healthyPending;
    expect(admitAwsScm).toHaveBeenCalledTimes(5);
    expect(sent).toContainEqual({
      type: 'scm_result',
      id: healthy.id,
      result: {
        kind: 'forward',
        headers: [
          ['x-http-method-override', ''],
          ['x-http-method', ''],
          ['x-method-override', ''],
        ],
      },
    });
  });
});
