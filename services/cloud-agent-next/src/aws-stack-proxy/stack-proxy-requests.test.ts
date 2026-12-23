import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AWS_EGRESS_CONTROL_TIMEOUT_MS } from '@kilocode/worker-utils/aws-egress';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { RedeemedScmHeaders } from '../scm-broker/managed-forwarding.js';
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
  vi.fn(async (_env: unknown, _handle: string, _ctx?: unknown) => null)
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

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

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

function neverSettling<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function trackSettlement(promise: Promise<unknown>): () => boolean {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );
  return () => settled;
}

const managedAdmission = {
  ok: true as const,
  authority: {
    type: 'managed' as const,
    provider: 'github' as const,
    capability: 'repo:read',
    outboundContainerId: 'container-1',
  },
};

function scmMessage(overrides: { body?: { contentType: string; base64: string } } = {}) {
  return {
    type: 'scm' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: grant.allocationId,
    method: 'POST',
    url: 'https://api.github.com/graphql',
    headers: [] as [],
    ...(overrides.body ? { body: overrides.body } : {}),
  };
}

function gitSignMessage() {
  return {
    type: 'git_sign' as const,
    id: crypto.randomUUID(),
    sandboxId: 'sbx_test',
    allocationId: grant.allocationId,
    handle: 'handle-token',
    commit: { base64: VALID_COMMIT_BASE64 },
  };
}

function gitSignClaims() {
  return { userId: 'user-1', sessionId: 'workspace_test' } as never;
}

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

describe('AWS stack proxy downstream RPC deadlines', () => {
  it('bounds sandbox SCM admission with the shared deadline', async () => {
    vi.useFakeTimers();
    const admitAwsScm = vi.fn(() => neverSettling<never>());
    const env = {
      SANDBOX_CONTROL: { getByName: () => ({ admitAwsScm }) },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(admitAwsScm).toHaveBeenCalledTimes(1);
  });

  it('bounds environment-build SCM admission with the shared deadline', async () => {
    vi.useFakeTimers();
    const admitAwsBuildScm = vi.fn(() => neverSettling<never>());
    const env = {
      ENVIRONMENT_BUILD: { getByName: () => ({ admitAwsBuildScm }) },
    } as unknown as Env;
    const buildGrant: AwsStackProxyGrant = {
      ...grant,
      build: {
        environmentId: '123e4567-e89b-12d3-a456-426614174000',
        buildId: '123e4567-e89b-12d3-a456-426614174001',
      },
    };
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, buildGrant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(admitAwsBuildScm).toHaveBeenCalledTimes(1);
  });

  it('bounds SCM capability redemption RPCs with the shared deadline', async () => {
    vi.useFakeTimers();
    gitTokenRpcAuthMock.mockImplementationOnce(() => neverSettling<undefined>());
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: async () => managedAdmission }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(redeemScmCapabilityHeadersMock).not.toHaveBeenCalled();
  });

  it('bounds capability header redemption with the shared deadline', async () => {
    vi.useFakeTimers();
    redeemScmCapabilityHeadersMock.mockImplementationOnce(() =>
      neverSettling<RedeemedScmHeaders | undefined>()
    );
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: async () => managedAdmission }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(gitTokenRpcAuthMock).toHaveBeenCalledTimes(1);
  });

  it('shares one deadline across a multi-step SCM decision', async () => {
    vi.useFakeTimers();
    const admission = deferred<typeof managedAdmission>();
    gitTokenRpcAuthMock.mockImplementationOnce(() => neverSettling<undefined>());
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: () => admission.promise }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(10_000);
    admission.resolve(managedAdmission);
    await flushMicrotasks();
    expect(gitTokenRpcAuthMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS - 10_000 - 1);
    await flushMicrotasks();
    expect(settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(redeemScmCapabilityHeadersMock).not.toHaveBeenCalled();
  });

  it('stops an SCM pipeline when an earlier step settles after the deadline', async () => {
    vi.useFakeTimers();
    const admission = deferred<typeof managedAdmission>();
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: () => admission.promise }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    admission.resolve(managedAdmission);
    await flushMicrotasks();
    expect(gitTokenRpcAuthMock).not.toHaveBeenCalled();
    expect(redeemScmCapabilityHeadersMock).not.toHaveBeenCalled();
  });

  it('contains a late downstream rejection after the deadline', async () => {
    vi.useFakeTimers();
    const admission = deferred<typeof managedAdmission>();
    const env = {
      SANDBOX_CONTROL: {
        getByName: () => ({ admitAwsScm: () => admission.promise }),
      },
      GIT_TOKEN_SERVICE: { fake: true },
    } as unknown as Env;
    const message = scmMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'scm_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    admission.reject(new Error('stalled downstream failed after deadline'));
    await flushMicrotasks();
    expect(gitTokenRpcAuthMock).not.toHaveBeenCalled();
  });

  it('bounds runtime handle verification for git signing', async () => {
    vi.useFakeTimers();
    verifyRuntimeCredentialProxyHandleMock.mockImplementationOnce(() => neverSettling<null>());
    const env = { RUNTIME_HANDLE_ISSUER: 'legacy' } as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
  });

  it('bounds session signing authorization with the shared deadline', async () => {
    vi.useFakeTimers();
    verifyRuntimeCredentialProxyHandleMock.mockImplementationOnce(async () => gitSignClaims());
    const authorizeAwsGitCommitSigning = vi.fn(() => neverSettling<never>());
    const signGitCommit = vi.fn(() => neverSettling<never>());
    const env = {
      RUNTIME_HANDLE_ISSUER: 'legacy',
      SANDBOX_SESSION: {
        idFromName: () => 'session-id',
        get: () => ({ authorizeAwsGitCommitSigning }),
      },
      GIT_COMMIT_SIGNER: { signGitCommit },
    } as unknown as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(authorizeAwsGitCommitSigning).toHaveBeenCalledTimes(1);
    expect(signGitCommit).not.toHaveBeenCalled();
  });

  it('bounds commit signing with the shared deadline', async () => {
    vi.useFakeTimers();
    verifyRuntimeCredentialProxyHandleMock.mockImplementationOnce(async () => gitSignClaims());
    const signGitCommit = vi.fn(() => neverSettling<never>());
    const env = {
      RUNTIME_HANDLE_ISSUER: 'legacy',
      SANDBOX_SESSION: {
        idFromName: () => 'session-id',
        get: () => ({
          authorizeAwsGitCommitSigning: async () => ({
            type: 'authorized',
            capability: 'capability-1',
            outboundContainerId: 'container-1',
            sandboxId: 'sbx_test',
            provider: 'aws-ec2',
          }),
        }),
      },
      GIT_COMMIT_SIGNER: { signGitCommit },
    } as unknown as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    expect(signGitCommit).toHaveBeenCalledTimes(1);
  });

  it('prevents late session authorization from triggering commit signing', async () => {
    vi.useFakeTimers();
    verifyRuntimeCredentialProxyHandleMock.mockImplementationOnce(async () => gitSignClaims());
    const authorization = deferred<unknown>();
    const signGitCommit = vi.fn(() => neverSettling<never>());
    const env = {
      RUNTIME_HANDLE_ISSUER: 'legacy',
      SANDBOX_SESSION: {
        idFromName: () => 'session-id',
        get: () => ({ authorizeAwsGitCommitSigning: () => authorization.promise }),
      },
      GIT_COMMIT_SIGNER: { signGitCommit },
    } as unknown as Env;
    const message = gitSignMessage();
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'git_sign_result',
      id: message.id,
      result: { kind: 'deny', status: 503 },
    });
    authorization.resolve({
      type: 'authorized',
      capability: 'capability-1',
      outboundContainerId: 'container-1',
      sandboxId: 'sbx_test',
      provider: 'aws-ec2',
    });
    await flushMicrotasks();
    expect(signGitCommit).not.toHaveBeenCalled();
  });

  it('bounds the audit RPC with the shared deadline', async () => {
    vi.useFakeTimers();
    const recordAwsEgressAudit = vi.fn(() => neverSettling<never>());
    const env = {
      SANDBOX_CONTROL: { getByName: () => ({ recordAwsEgressAudit }) },
    } as unknown as Env;
    const message = {
      type: 'audit' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      request: {
        requestId: crypto.randomUUID(),
        allocationRef: grant.allocationRef,
        timestamp: new Date().toISOString(),
        method: 'GET',
        hostname: 'api.example.com',
        protocol: 'https:' as const,
        port: 443,
        decision: 'allowed' as const,
        credentialDecision: 'denied_unknown' as const,
      },
    };
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'audit_result',
      id: message.id,
      accepted: false,
    });
    expect(recordAwsEgressAudit).toHaveBeenCalledTimes(1);
  });

  it('bounds network secret resolution with the shared deadline', async () => {
    vi.useFakeTimers();
    const resolveAwsNetworkSecret = vi.fn(() => neverSettling<never>());
    const env = {
      SANDBOX_CONTROL: { getByName: () => ({ resolveAwsNetworkSecret }) },
    } as unknown as Env;
    const message = {
      type: 'secret' as const,
      id: crypto.randomUUID(),
      sandboxId: 'sbx_test',
      allocationId: grant.allocationId,
      credential: `kcp1.${'a'.repeat(43)}.secret.${'b'.repeat(64)}`,
      method: 'GET',
      url: 'https://api.example.com/v1',
    };
    const pending = answerStackProxyRequest(env, grant, message);
    const settled = trackSettlement(pending);
    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settled()).toBe(true);
    expect(await pending).toEqual({
      type: 'secret_result',
      id: message.id,
      result: { kind: 'unavailable', retryable: true },
    });
    expect(resolveAwsNetworkSecret).toHaveBeenCalledTimes(1);
  });
});

describe('AWS stack proxy body-decision slot recovery', () => {
  class FakeSocket {
    readonly sent: string[] = [];
    readyState = 1;
    private attachment: unknown;

    constructor(attachment: unknown) {
      this.attachment = attachment;
    }

    send(data: string): void {
      this.sent.push(data);
    }

    close(): void {
      this.readyState = 3;
    }

    serializeAttachment(value: unknown): void {
      this.attachment = value;
    }

    deserializeAttachment(): unknown {
      return this.attachment;
    }
  }

  it('releases all body-decision slots at the deadline so healthy sandboxes recover', async () => {
    vi.useFakeTimers();
    const link = {
      phase: 'ready',
      seq: 1,
      instanceId: grant.instanceId,
      protocolVersion: 3,
      snapshotAt: 0,
      acknowledged: true,
    };
    const socket = new FakeSocket(link);
    let stalled = 4;
    const admitAwsScm = vi.fn(() => {
      if (stalled > 0) {
        stalled -= 1;
        return neverSettling<never>();
      }
      return Promise.resolve({ ok: true, authority: { type: 'unmanaged' } });
    });
    const env = {
      SANDBOX_CONTROL: { getByName: () => ({ admitAwsScm }) },
    } as unknown as Env;
    const instance = new AwsStackProxy({} as DurableObjectState, env);
    const internals = instance as unknown as {
      activeLinkCache: unknown;
      grants: Map<string, AwsStackProxyGrant>;
    };
    internals.activeLinkCache = {
      seq: 1,
      instanceId: grant.instanceId,
      protocolVersion: 3,
      connectedAt: 0,
    };
    internals.grants = new Map([[grant.address, grant]]);

    const stalledMessages = Array.from({ length: 4 }, () =>
      scmMessage({ body: { contentType: 'application/json', base64: 'e30=' } })
    );
    let settledCount = 0;
    const stalledRequests = stalledMessages.map(async message => {
      await instance.webSocketMessage(socket as unknown as WebSocket, JSON.stringify(message));
      settledCount += 1;
    });
    await flushMicrotasks();
    expect(stalled).toBe(0);
    expect(settledCount).toBe(0);

    const refusedMessage = scmMessage({
      body: { contentType: 'application/json', base64: 'e30=' },
    });
    await instance.webSocketMessage(socket as unknown as WebSocket, JSON.stringify(refusedMessage));
    expect(JSON.parse(socket.sent[socket.sent.length - 1]!)).toEqual({
      type: 'scm_result',
      id: refusedMessage.id,
      result: { kind: 'deny', status: 503 },
    });

    await vi.advanceTimersByTimeAsync(AWS_EGRESS_CONTROL_TIMEOUT_MS);
    await flushMicrotasks();
    expect(settledCount).toBe(4);
    await Promise.all(stalledRequests);
    for (const message of stalledMessages) {
      expect(
        socket.sent.map(line => JSON.parse(line)).find(reply => reply.id === message.id)
      ).toEqual({
        type: 'scm_result',
        id: message.id,
        result: { kind: 'deny', status: 503 },
      });
    }

    const healthyMessage = scmMessage({
      body: { contentType: 'application/json', base64: 'e30=' },
    });
    await instance.webSocketMessage(socket as unknown as WebSocket, JSON.stringify(healthyMessage));
    expect(JSON.parse(socket.sent[socket.sent.length - 1]!)).toEqual({
      type: 'scm_result',
      id: healthyMessage.id,
      result: {
        kind: 'forward',
        headers: [
          ['x-http-method-override', ''],
          ['x-http-method', ''],
          ['x-method-override', ''],
        ],
      },
    });
    expect(admitAwsScm).toHaveBeenCalledTimes(5);
  });
});
