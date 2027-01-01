import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Buffer } from 'node:buffer';
import jwt from 'jsonwebtoken';
import { RuntimeHandleClaimsSchema } from '@kilocode/uts-contracts';
import * as localCredentials from './uts-local-credentials.js';
import { logger } from './logger.js';
import {
  backingTokenGrantScope,
  createRuntimeProxyGrant,
  invalidateUtsRuntimeHandleVerificationCache,
  issueRuntimeCredentialProxyHandle,
  matchesRuntimeProxyGrant,
  resolveRuntimeHandleIssuer,
  RuntimeHandleVerificationUnavailable,
  runtimeProxyClaimsMatchFence,
  sameRuntimeProxyGrantFence,
  runtimeHandleVerificationMethod,
  runtimeProxyGrantSchema,
  runtimeCredentialProxyBaseUrl,
  runtimeCredentialProxyFacadeBaseUrl,
  resolveGitCommitSigningDenial,
  runtimeCredentialProxyUpstream,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleExpiresAt,
  type RuntimeProxyFence,
} from './runtime-credential-proxy.js';
import {
  classifyRuntimeCredentialProxyPath,
  EXA_PROXY_PATHS,
  inferRuntimeCredentialProxyRoute,
  resolveRuntimeCredentialProxyRoute,
  resolveRuntimeCredentialProxyScopedIngestRoute,
  type RuntimeCredentialProxyRoute,
} from './kilo/runtime-credential-proxy-routes.js';

type ControlFence = Extract<RuntimeProxyFence, { plane: 'control' }>;

const targets = {
  backendBaseUrl: 'https://backend.example.test/base',
  providerBaseUrl: 'https://provider.example.test/api/openrouter',
  sessionIngestBaseUrl: 'https://ingest.example.test',
};

describe('backingTokenGrantScope', () => {
  it('keeps a draining Worker-signed handle off the UTS grant', () => {
    expect(backingTokenGrantScope('legacy', 'kilo-gateway:inference')).toBeNull();
  });

  it('keeps the grant for UTS handles and for callers without an admitted issuer', () => {
    expect(backingTokenGrantScope('uts', 'kilo-gateway:inference')).toBe('kilo-gateway:inference');
    expect(backingTokenGrantScope(undefined, 'kilo-gateway:inference')).toBe(
      'kilo-gateway:inference'
    );
  });
});

describe('runtime handle issuer policy', () => {
  const utsHandle = `${Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url')}.e30.fixture`;
  const workerHandle = jwt.sign({ sub: 'worker' }, 'secret', { algorithm: 'HS256' });

  it('resolves the deployment issuer and fails closed on an invalid selector', () => {
    expect(resolveRuntimeHandleIssuer(undefined)).toBe('legacy');
    expect(resolveRuntimeHandleIssuer('')).toBe('legacy');
    expect(resolveRuntimeHandleIssuer('legacy')).toBe('legacy');
    expect(resolveRuntimeHandleIssuer('uts')).toBe('uts');
    expect(resolveRuntimeHandleIssuer('future')).toBeNull();
    expect(resolveRuntimeHandleIssuer('future', 'legacy')).toBeNull();
    expect(resolveRuntimeHandleIssuer('future', 'uts')).toBeNull();
    expect(resolveRuntimeHandleIssuer(undefined, 'uts')).toBe('uts');
    expect(resolveRuntimeHandleIssuer('uts', null)).toBeNull();
  });

  it('maps every issuer and handle shape to one verification method', () => {
    expect(runtimeHandleVerificationMethod('uts', utsHandle)).toBe('uts');
    expect(runtimeHandleVerificationMethod('uts', workerHandle)).toBe('legacy');
    expect(runtimeHandleVerificationMethod('legacy', workerHandle)).toBe('legacy');
    expect(runtimeHandleVerificationMethod('legacy', utsHandle)).toBeNull();
    expect(runtimeHandleVerificationMethod(null, workerHandle)).toBeNull();
    expect(runtimeHandleVerificationMethod(null, utsHandle)).toBeNull();
  });
});

describe('runtime credential proxy', () => {
  it('matches a stored control grant to the live fence', () => {
    const now = Date.now();
    const control = createRuntimeProxyGrant({
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'workspace_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
      leaseExpiresAt: now + 60_000,
      state: 'active',
      plane: 'control',
    });
    const fence: ControlFence = {
      plane: 'control',
      allocationId: 'allocation_1',
      connectionId: 'connection_1',
      providerInstanceId: 'provider_1',
      wrapperInstanceId: 'wrapper_1',
    };
    expect(sameRuntimeProxyGrantFence(control, fence)).toBe(true);
    expect(sameRuntimeProxyGrantFence(control, { ...fence, connectionId: 'connection_2' })).toBe(
      true
    );
    expect(
      sameRuntimeProxyGrantFence(control, { ...fence, providerInstanceId: 'provider_2' })
    ).toBe(false);
    // A reconnect names a new wrapper instance.
    expect(sameRuntimeProxyGrantFence(control, { ...fence, wrapperInstanceId: 'wrapper_2' })).toBe(
      false
    );
    expect(sameRuntimeProxyGrantFence(control, { ...fence, allocationId: 'allocation_2' })).toBe(
      false
    );
  });

  it('issues a bounded strict handle for an active runtime proxy grant', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const now = Date.now();
    const grant = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
      leaseExpiresAt: now + 60_000,
      state: 'active',
    });
    const handle = await issueRuntimeCredentialProxyHandle(env, grant, undefined, undefined, true);

    const claims = await verifyRuntimeCredentialProxyHandle(env, handle);
    expect(claims).toMatchObject({
      aud: 'cloud-agent-next:runtime-credential-proxy',
      grantId: grant.grantId,
      authorizationId: grant.authorizationId,
      sessionId: grant.sessionId,
      kiloSessionId: grant.kiloSessionId,
      userId: grant.userId,
      nonce: grant.nonce,
      exp: Math.floor(grant.leaseExpiresAt / 1000),
    });
    expect(claims?.iat).toBeGreaterThan(0);
    expect(
      claims &&
        matchesRuntimeProxyGrant(grant, claims, {
          authorizationId: grant.authorizationId,
          sessionId: grant.sessionId,
          kiloSessionId: grant.kiloSessionId,
          userId: grant.userId,
          fence: {
            plane: 'control',
            allocationId: grant.allocationId,
            providerInstanceId: grant.providerInstanceId,
            connectionId: grant.connectionId,
            wrapperInstanceId: grant.wrapperInstanceId,
          },
          now,
        })
    ).toBe(true);
    await expect(verifyRuntimeCredentialProxyHandle(env, `${handle}x`)).resolves.toBeNull();
  });

  it('rejects a different signing algorithm without resolving the runtime signing key', async () => {
    const get = vi.fn(async () => 'fixture-runtime-signing-key');
    const env = { NEXTAUTH_SECRET: { get } };
    const token = jwt.sign({ sub: 'fixture' }, 'fixture-signing-key', { algorithm: 'HS512' });

    await expect(verifyRuntimeCredentialProxyHandle(env, token)).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects expired, unsigned, non-HS256, and unknown claims', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const expired = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'direct',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
      leaseExpiresAt: Date.now() - 1,
      state: 'active',
    });
    await expect(issueRuntimeCredentialProxyHandle(env, expired)).rejects.toThrow('has expired');
    await expect(
      verifyRuntimeCredentialProxyHandle(env, 'eyJhbGciOiJub25lIn0.e30.')
    ).resolves.toBeNull();
    const claims = {
      aud: 'cloud-agent-next:runtime-credential-proxy',
      grantId: '11111111-1111-4111-8111-111111111111',
      authorizationId: '22222222-2222-4222-8222-222222222222',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      nonce: 'a'.repeat(43),
      iat: Math.floor(Date.now() / 1000) - 60,
      exp: Math.floor(Date.now() / 1000) - 1,
    };
    await expect(
      verifyRuntimeCredentialProxyHandle(
        env,
        jwt.sign(claims, 'test-secret', { algorithm: 'HS256' })
      )
    ).resolves.toBeNull();
    await expect(
      verifyRuntimeCredentialProxyHandle(
        env,
        jwt.sign({ ...claims, exp: claims.iat + 120, extra: true }, 'test-secret', {
          algorithm: 'HS256',
        })
      )
    ).resolves.toBeNull();
    await expect(
      verifyRuntimeCredentialProxyHandle(
        env,
        jwt.sign({ ...claims, exp: claims.iat + 120 }, 'test-secret', { algorithm: 'HS384' })
      )
    ).resolves.toMatchObject({ grantId: claims.grantId, sessionId: claims.sessionId });
    await expect(
      verifyRuntimeCredentialProxyHandle(
        env,
        jwt.sign({ ...claims, exp: claims.iat + 120 }, 'test-secret', { algorithm: 'HS512' })
      )
    ).resolves.toBeNull();
  });

  it('rejects legacy-plane runtime grants and accepts only strict control grants', async () => {
    const now = Date.now();
    const control = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
      leaseExpiresAt: now + 60_000,
      state: 'active',
    });
    expect(runtimeProxyGrantSchema.parse(control)).toEqual(control);
    const {
      providerInstanceId: _providerInstanceId,
      connectionId: _connectionId,
      wrapperInstanceId: _wrapperInstanceId,
      plane: _plane,
      ...common
    } = control;
    for (const legacy of [
      {
        ...common,
        version: 1,
        plane: 'legacy',
        generation: 1,
        wrapperRunId: 'run_1',
        wrapperConnectionId: 'connection_1',
      },
      {
        ...common,
        version: 2,
        plane: 'legacy',
        generation: 1,
        wrapperRunId: 'run_1',
        wrapperConnectionId: 'connection_1',
      },
      { ...common, version: 3, plane: 'legacy', instanceGeneration: 1 },
    ]) {
      expect(runtimeProxyGrantSchema.safeParse(legacy).success).toBe(false);
    }
  });

  it('keeps a control grant valid when only the connection changes', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const now = Date.now();
    const control = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained',
      allocationId: 'allocation_1',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
      leaseExpiresAt: now + 60_000,
      state: 'active',
    });
    const claims = await verifyRuntimeCredentialProxyHandle(
      env,
      await issueRuntimeCredentialProxyHandle(env, control, undefined, undefined, true)
    );
    if (!claims) throw new Error('Expected control handle claims');
    const context = {
      authorizationId: control.authorizationId,
      sessionId: control.sessionId,
      kiloSessionId: control.kiloSessionId,
      userId: control.userId,
      now,
    };
    const fence = (overrides: Partial<ControlFence> = {}): ControlFence => ({
      plane: 'control',
      allocationId: control.allocationId,
      providerInstanceId: control.providerInstanceId,
      connectionId: 'connection_2',
      wrapperInstanceId: control.wrapperInstanceId,
      ...overrides,
    });

    expect(matchesRuntimeProxyGrant(control, claims, { ...context, fence: fence() })).toBe(true);
    expect(
      matchesRuntimeProxyGrant(control, claims, {
        ...context,
        fence: fence({ wrapperInstanceId: 'wrapper_2' }),
      })
    ).toBe(false);
    expect(
      matchesRuntimeProxyGrant(control, claims, {
        ...context,
        fence: fence({ allocationId: 'allocation_2' }),
      })
    ).toBe(false);
    expect(
      matchesRuntimeProxyGrant(control, claims, {
        ...context,
        fence: fence({ providerInstanceId: 'provider_2' }),
      })
    ).toBe(false);
  });

  it('uses the upstream auth plane for the attestation audience', () => {
    const audience = (route: RuntimeCredentialProxyRoute, pathname: string) =>
      classifyRuntimeCredentialProxyPath(route, pathname)?.audience;
    expect(audience('backend', '/api/user')).toBe('kilo-api');
    expect(audience('ingest', '/api/session')).toBe('session-ingest');
    expect(audience('exa', '/api/exa/search')).toBe('kilo-gateway');
    for (const pathname of [
      '/api/openrouter/organizations/org_1/models',
      '/api/gateway/organizations/org_1/models',
    ]) {
      expect(audience('provider', pathname)).toBe('kilo-api');
    }
    for (const pathname of [
      '/api/openrouter/models',
      '/api/openrouter/models/validate',
      '/api/openrouter/chat/completions',
      '/api/gateway/v1/chat/completions',
    ]) {
      expect(audience('provider', pathname)).toBe('kilo-gateway');
    }
  });

  it('maps only exact method-scoped provider, backend, and ingest routes', () => {
    expect(runtimeCredentialProxyBaseUrl('https://worker.example.test/root/')).toBe(
      'https://worker.example.test/root/api/runtime-credential-proxy'
    );
    expect(
      runtimeCredentialProxyUpstream(
        targets,
        'provider',
        'POST',
        'api/openrouter/chat/completions',
        '?stream=true',
        'agent_1'
      )?.toString()
    ).toBe('https://provider.example.test/api/openrouter/chat/completions?stream=true');
    expect(
      runtimeCredentialProxyUpstream(
        targets,
        'backend',
        'GET',
        'api/user',
        '',
        'agent_1'
      )?.toString()
    ).toBe('https://backend.example.test/base/api/user');
    expect(
      runtimeCredentialProxyUpstream(
        targets,
        'ingest',
        'POST',
        'api/session/agent_1/ingest',
        '',
        'agent_1'
      )?.toString()
    ).toBe('https://ingest.example.test/api/session/agent_1/ingest');
    expect(
      runtimeCredentialProxyUpstream(targets, 'backend', 'GET', 'trpc/admin', '', 'agent_1')
    ).toBeNull();
    expect(
      runtimeCredentialProxyUpstream(
        targets,
        'ingest',
        'POST',
        'api/session/other/ingest',
        '',
        'agent_1'
      )
    ).toBeNull();
  });

  it('forwards only allowlisted Exa POST routes through the backend target', () => {
    for (const path of EXA_PROXY_PATHS) {
      expect(inferRuntimeCredentialProxyRoute(path)).toBe('exa');
      expect(
        runtimeCredentialProxyUpstream(
          targets,
          'exa',
          'POST',
          path.replace(/^\//, ''),
          '',
          'agent_1'
        )?.toString()
      ).toBe(`https://backend.example.test/base${path}`);
    }
    for (const [method, path] of [
      ['GET', '/api/exa/search'],
      ['GET', '/api/exa/contents'],
      ['POST', '/api/exa/search/extra'],
      ['POST', '/api/exa/unknown'],
      ['POST', '/api/exa'],
    ] as const) {
      expect(
        resolveRuntimeCredentialProxyRoute({
          targets,
          route: 'exa',
          method,
          pathname: path,
          search: '',
          kiloSessionId: 'kilo_1',
        })
      ).toBeNull();
    }
  });

  it.each([
    ['origin', 'https://worker.example.test', 'https://worker.example.test'],
    ['safe prefix', 'https://worker.example.test/runtime', 'https://worker.example.test/runtime'],
    [
      'trailing slash',
      'https://worker.example.test/runtime/',
      'https://worker.example.test/runtime',
    ],
    ['api prefix', 'https://worker.example.test/runtime/api', null],
    ['non-default port', 'https://worker.example.test:8443/runtime', null],
    ['HTTP', 'http://worker.example.test/runtime', null],
    [
      'local docker host with port',
      'http://host.docker.internal:11694',
      'http://host.docker.internal:11694',
    ],
    ['local loopback with port', 'http://localhost:8794', 'http://localhost:8794'],
    ['local loopback https with port', 'https://127.0.0.1:8794', 'https://127.0.0.1:8794'],
    ['local credentials', 'http://user@localhost:8794', null],
    ['credentials', 'https://user@worker.example.test/runtime', null],
    ['query', 'https://worker.example.test/runtime?next=x', null],
    ['fragment', 'https://worker.example.test/runtime#next', null],
    ['traversal', 'https://worker.example.test/runtime/../other', null],
    ['encoded traversal', 'https://worker.example.test/runtime/%252e%252e/other', null],
  ])('accepts only a safe facade %s', (_name, workerUrl, expected) => {
    expect(runtimeCredentialProxyFacadeBaseUrl(workerUrl)).toBe(expected);
  });

  it('keeps raw credentials root-only while allowing exact scoped descendant POST routes', () => {
    const root = 'ses_12345678901234567890123456';
    const child = 'ses_abcdefghijklmnopqrstuvwxyz';
    const input = {
      targets,
      route: 'ingest' as const,
      method: 'POST',
      pathname: `/api/session/${child}/ingest`,
      search: '?v=2',
      kiloSessionId: root,
      contentType: 'application/json',
    };
    expect(resolveRuntimeCredentialProxyRoute(input)).toBeNull();
    expect(resolveRuntimeCredentialProxyScopedIngestRoute(input)?.toString()).toBe(
      `https://ingest.example.test/api/session/${child}/ingest?v=2`
    );
    for (const parentSessionId of [undefined, root, child]) {
      const bootstrap = {
        ...input,
        pathname: '/api/session',
        bodyText: JSON.stringify({ sessionId: child, parentSessionId }),
      };
      expect(resolveRuntimeCredentialProxyRoute(bootstrap)).toBeNull();
      expect(resolveRuntimeCredentialProxyScopedIngestRoute(bootstrap)).not.toBeNull();
    }
    for (const pathname of [
      `/api/session/${child}/export`,
      `/api/session/${child}/title`,
      `/api/session/${child}/ingest/`,
      `/api/session/${child}%2fother/ingest`,
      `/api/session/${child}%252fother/ingest`,
      `/api/session/${child}/../ingest`,
      `/api/session/${child}\\other/ingest`,
      '/internal/cloud-agent/v1/session',
      '/api/session/other/ingest',
      `/api/session/${root}/ingest`,
    ]) {
      expect(resolveRuntimeCredentialProxyScopedIngestRoute({ ...input, pathname })).toBeNull();
    }
    for (const method of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
      expect(resolveRuntimeCredentialProxyScopedIngestRoute({ ...input, method })).toBeNull();
    }
    for (const bodyText of [
      JSON.stringify({ sessionId: root }),
      JSON.stringify({ sessionId: child, extra: true }),
      JSON.stringify({ sessionId: child, parentSessionId: 'unrelated' }),
      JSON.stringify({ sessionId: 'other' }),
      '{}',
      '[]',
      '{',
      ' '.repeat(8193),
    ]) {
      expect(
        resolveRuntimeCredentialProxyScopedIngestRoute({
          ...input,
          pathname: '/api/session',
          bodyText,
        })
      ).toBeNull();
    }
  });

  it('requires exact identity and strict JSON for session creation', () => {
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'ingest',
        method: 'POST',
        pathname: '/api/session',
        search: '',
        kiloSessionId: 'kilo_1',
        contentType: 'application/json; charset=utf-8',
        bodyText: '{"sessionId":"kilo_1"}',
      })?.toString()
    ).toBe('https://ingest.example.test/api/session');
    for (const body of [
      '{}',
      '{"sessionId":"other"}',
      '{"sessionId":"kilo_1","extra":true}',
      '[]',
    ]) {
      expect(
        resolveRuntimeCredentialProxyRoute({
          targets,
          route: 'ingest',
          method: 'POST',
          pathname: '/api/session',
          search: '',
          kiloSessionId: 'kilo_1',
          contentType: 'application/json',
          bodyText: body,
        })
      ).toBeNull();
    }
  });

  it('fails closed for ambiguous paths and mismatched organization routes', () => {
    for (const pathname of [
      '/api/openrouter',
      '/chat/completions',
      '/api/organizations/allowed/models',
      '/api/openrouter/unknown',
      '/api/openrouter/chat%2fcompletions',
      '/api/openrouter/chat%252fcompletions',
      '/api/openrouter/../chat/completions',
    ]) {
      expect(
        resolveRuntimeCredentialProxyRoute({
          targets,
          route: 'provider',
          method: 'POST',
          pathname,
          search: '',
          kiloSessionId: 'kilo_1',
        })
      ).toBeNull();
    }
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'provider',
        method: 'POST',
        pathname: '/api/gateway/chat/completions',
        search: '',
        kiloSessionId: 'kilo_1',
      })?.toString()
    ).toBe('https://provider.example.test/api/openrouter/chat/completions');
    for (const base of ['https://backend.example.test/api', 'http://127.0.0.1:4300/api/']) {
      expect(
        resolveRuntimeCredentialProxyRoute({
          targets: { ...targets, providerBaseUrl: base },
          route: 'provider',
          method: 'POST',
          pathname: '/api/openrouter/chat/completions',
          search: '?stream=true',
          kiloSessionId: 'kilo_1',
        })?.toString()
      ).toBe(`${base.replace(/\/$/, '')}/openrouter/chat/completions?stream=true`);
    }
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets: { ...targets, providerBaseUrl: 'https://api.kilo.ai' },
        route: 'provider',
        method: 'POST',
        pathname: '/api/gateway/v1/chat/completions',
        search: '',
        kiloSessionId: 'kilo_1',
      })?.toString()
    ).toBe('https://api.kilo.ai/api/gateway/v1/chat/completions');
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'provider',
        method: 'POST',
        pathname: '/api/gateway/v1/responses',
        search: '',
        kiloSessionId: 'kilo_1',
      })?.toString()
    ).toBe('https://provider.example.test/api/openrouter/v1/responses');
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'provider',
        method: 'GET',
        pathname: '/api/gateway/v1/chat/completions',
        search: '',
        kiloSessionId: 'kilo_1',
      })
    ).toBeNull();
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets: { ...targets, providerBaseUrl: 'https://api.kilo.ai' },
        route: 'provider',
        method: 'POST',
        pathname: '/api/openrouter/chat/completions',
        search: '?stream=true',
        kiloSessionId: 'kilo_1',
      })?.toString()
    ).toBe('https://api.kilo.ai/api/gateway/chat/completions?stream=true');
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'backend',
        method: 'GET',
        pathname: '/api/organizations/other/models',
        search: '',
        kiloSessionId: 'kilo_1',
        organizationId: 'allowed',
      })
    ).toBeNull();
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets,
        route: 'provider',
        method: 'POST',
        pathname: '/api/openrouter/embeddings',
        search: '',
        kiloSessionId: 'kilo_1',
      })?.toString()
    ).toBe('https://provider.example.test/api/openrouter/embeddings');
    expect(
      resolveRuntimeCredentialProxyRoute({
        targets: { ...targets, providerBaseUrl: 'ftp://provider.example.test/api/openrouter' },
        route: 'provider',
        method: 'POST',
        pathname: '/api/openrouter/embeddings',
        search: '',
        kiloSessionId: 'kilo_1',
      })
    ).toBeNull();
  });
});

type UtsVerifyResult = Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>;

function utsHandleClaims(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: 'cloud-agent-next:runtime-credential-proxy',
    grantId: '11111111-1111-4111-8111-111111111111',
    authorizationId: '22222222-2222-4222-8222-222222222222',
    sessionId: 'agent_uts',
    kiloSessionId: 'kilo_uts',
    userId: 'user_uts',
    nonce: 'a'.repeat(43),
    mode: 'contained',
    allocationId: 'allocation_uts',
    fence: {
      plane: 'control',
      connectionId: 'connection_uts',
      connectionOrdinal: 0,
      providerInstanceId: 'provider_uts',
      wrapperInstanceId: 'wrapper_uts',
    },
    iat: now - 1,
    exp: now + 120,
    ...overrides,
  };
}

function utsOpaqueHandle(claims: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.fixture`;
}

describe('resolveGitCommitSigningDenial', () => {
  it('maps denial reasons per transport and suppresses sandbox duplicate logs', () => {
    expect(
      resolveGitCommitSigningDenial({
        type: 'denied',
        reason: 'quota_exceeded',
        sandboxId: 'sbx_test',
        provider: 'aws-ec2',
      })
    ).toEqual({ status: 429, shouldLog: false });
    expect(
      resolveGitCommitSigningDenial({
        type: 'denied',
        reason: 'runtime_binding_changed',
        sandboxId: 'sbx_test',
        provider: 'aws-ec2',
      })
    ).toEqual({ status: 403, shouldLog: false });
    expect(
      resolveGitCommitSigningDenial({ type: 'denied', reason: 'handle_invalid', sandboxId: 'sbx' })
    ).toEqual({ status: 401, shouldLog: true });
    expect(
      resolveGitCommitSigningDenial(
        { type: 'denied', reason: 'handle_invalid', sandboxId: 'sbx' },
        403
      )
    ).toEqual({ status: 403, shouldLog: true });
  });
});

describe('runtimeProxyClaimsMatchFence', () => {
  const fence: RuntimeProxyFence = {
    plane: 'control',
    allocationId: 'allocation_uts',
    providerInstanceId: 'provider_uts',
    connectionId: 'connection_uts',
    connectionOrdinal: 0,
    wrapperInstanceId: 'wrapper_uts',
  };

  it('matches a verified UTS handle only when the control fence and connection ordinal agree', () => {
    const claims = RuntimeHandleClaimsSchema.parse(utsHandleClaims());
    expect(runtimeProxyClaimsMatchFence(claims, fence)).toBe(true);
    expect(runtimeProxyClaimsMatchFence(claims, { ...fence, connectionOrdinal: 1 })).toBe(false);
    expect(
      runtimeProxyClaimsMatchFence(claims, { ...fence, wrapperInstanceId: 'wrapper_other' })
    ).toBe(false);
  });

  it('keeps legacy matching for fences without a connection ordinal', () => {
    const claims = RuntimeHandleClaimsSchema.parse(utsHandleClaims());
    const legacyFence: RuntimeProxyFence = {
      plane: 'control',
      allocationId: fence.allocationId,
      providerInstanceId: fence.providerInstanceId,
      connectionId: fence.connectionId,
      wrapperInstanceId: fence.wrapperInstanceId,
    };
    expect(runtimeProxyClaimsMatchFence(claims, legacyFence)).toBe(true);
  });
});

describe('runtime proxy fence bounds', () => {
  it('bounds identifiers to the shared UTS contract length', () => {
    const max = 'a'.repeat(256);
    const grant = {
      version: 2,
      plane: 'control',
      grantId: '11111111-1111-4111-8111-111111111111',
      authorizationId: '22222222-2222-4222-8222-222222222222',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      nonce: 'a'.repeat(43),
      mode: 'contained',
      allocationId: 'allocation_1',
      leaseExpiresAt: 1_000,
      state: 'active',
      providerInstanceId: max,
      connectionId: max,
      wrapperInstanceId: max,
    };
    expect(runtimeProxyGrantSchema.safeParse(grant).success).toBe(true);
    expect(runtimeProxyGrantSchema.safeParse({ ...grant, connectionId: `${max}a` }).success).toBe(
      false
    );
  });
});

describe('UTS runtime handle verification cache', () => {
  const env = { ENVIRONMENT: 'development' } as never;

  beforeEach(() => {
    invalidateUtsRuntimeHandleVerificationCache();
  });

  afterEach(() => {
    invalidateUtsRuntimeHandleVerificationCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('denies the first request after a revocation written by another isolate', async () => {
    const claims = utsHandleClaims();
    const handle = utsOpaqueHandle(claims);
    vi.spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'ok', body: claims })
      .mockResolvedValueOnce({ status: 'denied', error: 'access_denied', description: null });

    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toEqual(claims);
    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
  });

  it('coalesces concurrent requests within one context', async () => {
    const request = vi.spyOn(localCredentials, 'requestUtsLocalCredential');
    const ctx = { waitUntil() {} };
    const otherClaims = utsHandleClaims({ sessionId: 'agent_concurrent' });
    const otherHandle = utsOpaqueHandle(otherClaims);
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    request.mockImplementationOnce(
      () => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve))
    );
    const first = verifyRuntimeCredentialProxyHandle(env, otherHandle, ctx);
    const second = verifyRuntimeCredentialProxyHandle(env, otherHandle, ctx);
    expect(request).toHaveBeenCalledTimes(1);
    resolvers[0]?.({ status: 'ok', body: otherClaims });
    await expect(Promise.all([first, second])).resolves.toEqual([otherClaims, otherClaims]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('does not coalesce concurrent verifications without a shared execution context', async () => {
    const claims = utsHandleClaims({ sessionId: 'agent_no_context' });
    const handle = utsOpaqueHandle(claims);
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(() => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve)));

    const first = verifyRuntimeCredentialProxyHandle(env, handle);
    const second = verifyRuntimeCredentialProxyHandle(env, handle);
    expect(request).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ status: 'ok', body: claims });
    resolvers[0]?.({ status: 'ok', body: claims });
    await expect(Promise.all([first, second])).resolves.toEqual([claims, claims]);
  });

  it('isolates expiryOnly from full verification and never caches denied or unavailable outcomes', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = utsHandleClaims({ iat: now - 120, exp: now - 1 });
    const handle = utsOpaqueHandle(expired);
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: expired });

    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, handle)).resolves.toBe(
      (now - 1) * 1000
    );
    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[3]).toEqual({ credential: handle, expiryOnly: true });
    expect(request.mock.calls[1]?.[3]).toEqual({ credential: handle });

    const deniedHandle = utsOpaqueHandle(utsHandleClaims({ sessionId: 'agent_denied' }));
    request.mockResolvedValue({ status: 'denied', error: 'access_denied', description: null });
    await expect(verifyRuntimeCredentialProxyHandle(env, deniedHandle)).resolves.toBeNull();
    await expect(verifyRuntimeCredentialProxyHandle(env, deniedHandle)).resolves.toBeNull();
    expect(request).toHaveBeenCalledTimes(4);

    const unavailableHandle = utsOpaqueHandle(utsHandleClaims({ sessionId: 'agent_unavailable' }));
    request.mockResolvedValue({ status: 'unavailable' });
    await expect(verifyRuntimeCredentialProxyHandle(env, unavailableHandle)).rejects.toThrow(
      RuntimeHandleVerificationUnavailable
    );
    await expect(verifyRuntimeCredentialProxyHandle(env, unavailableHandle)).rejects.toThrow(
      RuntimeHandleVerificationUnavailable
    );
    expect(request).toHaveBeenCalledTimes(6);
  });

  it('caches expiryOnly for 15s', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const expiredNow = Math.floor(Date.now() / 1000);
    const expired = utsHandleClaims({ iat: expiredNow - 120, exp: expiredNow - 1 });
    const expiredHandle = utsOpaqueHandle(expired);
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: expired });
    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, expiredHandle)).resolves.toBe(
      (expiredNow - 1) * 1000
    );
    vi.advanceTimersByTime(14_000);
    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, expiredHandle)).resolves.toBe(
      (expiredNow - 1) * 1000
    );
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, expiredHandle)).resolves.toBe(
      (expiredNow - 1) * 1000
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('invalidates only the targeted cached handle and keeps unrelated handles cached', async () => {
    const firstClaims = utsHandleClaims({ sessionId: 'agent_targeted_a' });
    const secondClaims = utsHandleClaims({ sessionId: 'agent_targeted_b' });
    const firstHandle = utsOpaqueHandle(firstClaims);
    const secondHandle = utsOpaqueHandle(secondClaims);
    const byHandle = new Map([
      [firstHandle, firstClaims],
      [secondHandle, secondClaims],
    ]);
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, _path, _scope, body) => {
        const credential = (body as { credential: string }).credential;
        return { status: 'ok', body: byHandle.get(credential) };
      });

    const readExpiry = (handle: string) => verifyRuntimeCredentialProxyHandleExpiresAt(env, handle);

    await expect(readExpiry(firstHandle)).resolves.toBe(firstClaims.exp * 1000);
    await expect(readExpiry(secondHandle)).resolves.toBe(secondClaims.exp * 1000);
    expect(request).toHaveBeenCalledTimes(2);

    invalidateUtsRuntimeHandleVerificationCache({ handle: firstHandle });
    await expect(readExpiry(firstHandle)).resolves.toBe(firstClaims.exp * 1000);
    expect(request).toHaveBeenCalledTimes(3);
    await expect(readExpiry(secondHandle)).resolves.toBe(secondClaims.exp * 1000);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('drops an abandoned in-flight verification after its TTL instead of joining it', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const claims = utsHandleClaims({ sessionId: 'agent_inflight_ttl' });
    const handle = utsOpaqueHandle(claims);
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(() => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve)));
    const ctx = { waitUntil() {} };

    const abandoned = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(20_000);
    const fresh = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ status: 'ok', body: claims });
    await expect(fresh).resolves.toEqual(claims);
    resolvers[0]?.({ status: 'ok', body: claims });
    await expect(abandoned).resolves.toEqual(claims);
  });

  it('bounds abandoned in-flight entries to 512 and evicts the oldest', async () => {
    const claims = utsHandleClaims({ sessionId: 'agent_inflight_bound' });
    const handle = utsOpaqueHandle(claims);
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(() => new Promise<UtsVerifyResult>(() => {}));
    const contexts = Array.from({ length: 512 }, () => ({ waitUntil() {} }));

    for (const ctx of contexts) void verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(512);
    void verifyRuntimeCredentialProxyHandle(env, handle, { waitUntil() {} });
    expect(request).toHaveBeenCalledTimes(513);
    void verifyRuntimeCredentialProxyHandle(env, handle, contexts[0]!);
    expect(request).toHaveBeenCalledTimes(514);
  });

  it('evicts the least recently used entry beyond 512 cached handles', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const entries = Array.from({ length: 513 }, (_, index) => {
      const claims = utsHandleClaims({ sessionId: `agent_lru_${index}` });
      return { claims, handle: utsOpaqueHandle(claims) };
    });
    const byHandle = new Map(entries.map(entry => [entry.handle, entry.claims]));
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, _path, _scope, body) => {
        const credential = (body as { credential: string }).credential;
        return { status: 'ok', body: byHandle.get(credential) };
      });

    for (const index of Array.from({ length: 512 }, (_, i) => i)) {
      await verifyRuntimeCredentialProxyHandleExpiresAt(env, entries[index]!.handle);
    }
    expect(request).toHaveBeenCalledTimes(512);
    await verifyRuntimeCredentialProxyHandleExpiresAt(env, entries[0]!.handle);
    expect(request).toHaveBeenCalledTimes(512);

    await verifyRuntimeCredentialProxyHandleExpiresAt(env, entries[512]!.handle);
    expect(request).toHaveBeenCalledTimes(513);
    await verifyRuntimeCredentialProxyHandleExpiresAt(env, entries[0]!.handle);
    expect(request).toHaveBeenCalledTimes(513);
    await verifyRuntimeCredentialProxyHandleExpiresAt(env, entries[1]!.handle);
    expect(request).toHaveBeenCalledTimes(514);
  });

  it('never joins a verification that started before an invalidation by handle or session', async () => {
    const stale = utsHandleClaims({ sessionId: 'agent_invalidate', userId: 'stale' });
    const fresh = utsHandleClaims({ sessionId: 'agent_invalidate', userId: 'fresh' });
    const handle = utsOpaqueHandle(stale);
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(() => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve)));

    const ctx = { waitUntil() {} };
    const first = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(1);
    invalidateUtsRuntimeHandleVerificationCache({ handle });
    const second = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ status: 'ok', body: fresh });
    await expect(second).resolves.toEqual(fresh);
    resolvers[0]?.({ status: 'ok', body: stale });
    await expect(first).resolves.toEqual(stale);

    invalidateUtsRuntimeHandleVerificationCache({ sessionId: 'agent_invalidate' });
    const third = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(3);
    resolvers[2]?.({ status: 'ok', body: fresh });
    await expect(third).resolves.toEqual(fresh);

    invalidateUtsRuntimeHandleVerificationCache();
    const fourth = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(4);
    resolvers[3]?.({ status: 'ok', body: fresh });
    await expect(fourth).resolves.toEqual(fresh);
  });

  it('does not join a pre-invalidation request for a handle without readable session claims', async () => {
    const claims = utsHandleClaims({ sessionId: 'agent_opaque' });
    const header = Buffer.from(
      JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
    ).toString('base64url');
    const handle = `${header}.${Buffer.from('opaque').toString('base64url')}.fixture`;
    const stale = { ...claims, userId: 'stale' };
    const fresh = { ...claims, userId: 'fresh' };
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(() => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve)));

    const ctx = { waitUntil() {} };
    const first = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(1);
    invalidateUtsRuntimeHandleVerificationCache({ sessionId: 'agent_opaque' });
    const second = verifyRuntimeCredentialProxyHandle(env, handle, ctx);
    expect(request).toHaveBeenCalledTimes(2);
    resolvers[1]?.({ status: 'ok', body: fresh });
    await expect(second).resolves.toEqual(fresh);
    resolvers[0]?.({ status: 'ok', body: stale });
    await expect(first).resolves.toEqual(stale);
  });

  it('isolates cached expiries by environment and in-flight coalescing by execution context', async () => {
    const claims = utsHandleClaims({ sessionId: 'agent_env' });
    const handle = utsOpaqueHandle(claims);
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    const production = { ENVIRONMENT: 'production' } as never;
    const development = { ENVIRONMENT: 'development' } as never;

    for (const environment of [production, development, production, development]) {
      await expect(verifyRuntimeCredentialProxyHandleExpiresAt(environment, handle)).resolves.toBe(
        claims.exp * 1000
      );
    }
    expect(request).toHaveBeenCalledTimes(2);

    const ctxClaims = utsHandleClaims({ sessionId: 'agent_context' });
    const ctxHandle = utsOpaqueHandle(ctxClaims);
    const resolvers: Array<(value: UtsVerifyResult) => void> = [];
    request.mockImplementation(
      () => new Promise<UtsVerifyResult>(resolve => resolvers.push(resolve))
    );
    const ctxA = { waitUntil() {} };
    const ctxB = { waitUntil() {} };
    const first = verifyRuntimeCredentialProxyHandle(production, ctxHandle, ctxA);
    const second = verifyRuntimeCredentialProxyHandle(production, ctxHandle, ctxB);
    expect(request).toHaveBeenCalledTimes(4);
    resolvers[0]?.({ status: 'ok', body: ctxClaims });
    resolvers[1]?.({ status: 'ok', body: ctxClaims });
    await expect(Promise.all([first, second])).resolves.toEqual([ctxClaims, ctxClaims]);

    const sameContextClaims = utsHandleClaims({ sessionId: 'agent_same_context' });
    const sameContextHandle = utsOpaqueHandle(sameContextClaims);
    const third = verifyRuntimeCredentialProxyHandle(production, sameContextHandle, ctxA);
    const fourth = verifyRuntimeCredentialProxyHandle(production, sameContextHandle, ctxA);
    expect(request).toHaveBeenCalledTimes(5);
    resolvers[2]?.({ status: 'ok', body: sameContextClaims });
    await expect(Promise.all([third, fourth])).resolves.toEqual([
      sameContextClaims,
      sameContextClaims,
    ]);
  });
});

describe('legacy runtime handle secret read failures', () => {
  async function legacyHandle(): Promise<string> {
    const grant = createRuntimeProxyGrant({
      plane: 'control',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_secret_read',
      kiloSessionId: 'kilo_secret_read',
      userId: 'user_secret_read',
      mode: 'contained',
      allocationId: 'allocation_secret_read',
      providerInstanceId: 'provider_secret_read',
      connectionId: 'connection_secret_read',
      wrapperInstanceId: 'wrapper_secret_read',
      leaseExpiresAt: Date.now() + 60_000,
      state: 'active',
    });
    return issueRuntimeCredentialProxyHandle(
      { NEXTAUTH_SECRET: 'fixture-runtime-signing-key' } as never,
      grant
    );
  }

  function captureRuntimeHandleLogs() {
    const fields: Record<string, unknown>[] = [];
    const warnings: string[] = [];
    vi.spyOn(logger, 'withFields').mockImplementation(record => {
      fields.push(record as Record<string, unknown>);
      return logger;
    });
    vi.spyOn(logger, 'warn').mockImplementation(() => {
      warnings.push('warn');
    });
    return { fields, warnings };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('attributes an unclassified secret read failure without logging the handle', async () => {
    const handle = await legacyHandle();
    const { fields, warnings } = captureRuntimeHandleLogs();
    const env = {
      ENVIRONMENT: 'development',
      NEXTAUTH_SECRET: {
        get: vi.fn(async () => {
          throw new Error('secret store unavailable');
        }),
      },
    } as never;

    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
    expect(fields).toEqual([
      expect.objectContaining({
        logTag: 'runtime_handle_secret_read_failed',
        operation: 'verify',
        secretReason: 'unclassified',
        retryable: false,
        errorClass: 'Error',
        error: expect.stringContaining('secret store unavailable'),
      }),
    ]);
    expect(warnings).toHaveLength(1);
    expect(JSON.stringify({ fields, warnings })).not.toContain(handle);
  });

  it('attributes a non-retryable missing secret for verify and expiry without throwing', async () => {
    const handle = await legacyHandle();
    const { fields } = captureRuntimeHandleLogs();
    const env = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        getBundle: vi.fn(async () => ({
          status: 'ok',
          workload: 'cloud-agent-next',
          environment: 'production',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-11-27T00:00:00.000Z',
          secrets: {},
          missing: ['NEXTAUTH_SECRET'],
        })),
      },
    } as never;

    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, handle)).resolves.toBeNull();
    expect(fields).toEqual([
      expect.objectContaining({
        logTag: 'runtime_handle_secret_read_failed',
        operation: 'verify',
        secretReason: 'missing',
        retryable: false,
        errorClass: 'SecretUnavailableError',
      }),
      expect.objectContaining({
        logTag: 'runtime_handle_secret_read_failed',
        operation: 'verify_expiry',
        secretReason: 'missing',
        retryable: false,
        errorClass: 'SecretUnavailableError',
      }),
    ]);
  });

  it('surfaces retryable secret store outages as RuntimeHandleVerificationUnavailable', async () => {
    const handle = await legacyHandle();
    const { fields } = captureRuntimeHandleLogs();
    const env = {
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      STS: {
        getBundle: vi.fn(async () => ({
          status: 'unavailable',
          reason: 'internal',
          retryAfterSeconds: 30,
        })),
      },
    } as never;

    await expect(verifyRuntimeCredentialProxyHandle(env, handle)).rejects.toThrow(
      RuntimeHandleVerificationUnavailable
    );
    await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, handle)).rejects.toThrow(
      RuntimeHandleVerificationUnavailable
    );
    expect(fields).toEqual([
      expect.objectContaining({
        logTag: 'runtime_handle_secret_read_failed',
        operation: 'verify',
        secretReason: 'unavailable',
        retryable: true,
        errorClass: 'SecretUnavailableError',
      }),
      expect.objectContaining({
        logTag: 'runtime_handle_secret_read_failed',
        operation: 'verify_expiry',
        secretReason: 'unavailable',
        retryable: true,
        errorClass: 'SecretUnavailableError',
      }),
    ]);
  });
});
