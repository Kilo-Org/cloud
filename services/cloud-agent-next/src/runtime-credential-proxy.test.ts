import { describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  RuntimeHandleClaimsSchema,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  type RuntimeHandleClaims,
} from '@kilocode/uts-contracts';
import * as localCredentials from './uts-local-credentials.js';
import {
  backingTokenGrantScope,
  createRuntimeProxyGrant,
  forwardableUtsRuntimeHandleProof,
  invalidateUtsRuntimeHandleVerification,
  issueRuntimeCredentialProxyHandle,
  matchesRuntimeProxyGrant,
  sameRuntimeProxyGrantFence,
  runtimeProxyGrantSchema,
  runtimeCredentialProxyBaseUrl,
  runtimeCredentialProxyFacadeBaseUrl,
  runtimeCredentialProxyUpstream,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleExpiresAt,
  verifyRuntimeCredentialProxyHandleWithProof,
  verifyUtsRuntimeHandleProof,
  verifiedUtsRuntimeHandleSchema,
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

describe('runtime credential proxy', () => {
  it('matches a stored grant to the live fence for both binding planes', () => {
    const now = Date.now();
    const base = {
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'workspace_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained' as const,
      allocationId: 'allocation_1',
      leaseExpiresAt: now + 60_000,
      state: 'active' as const,
    };
    const legacy = createRuntimeProxyGrant({
      ...base,
      plane: 'legacy',
      instanceGeneration: 3,
    });
    expect(
      sameRuntimeProxyGrantFence(legacy, {
        plane: 'legacy',
        allocationId: 'allocation_1',
        instanceGeneration: 3,
      })
    ).toBe(true);
    expect(
      sameRuntimeProxyGrantFence(legacy, {
        plane: 'legacy',
        allocationId: 'allocation_1',
        instanceGeneration: 4,
      })
    ).toBe(false);
    expect(
      sameRuntimeProxyGrantFence(legacy, {
        plane: 'control',
        allocationId: 'allocation_1',
        connectionId: 'connection_1',
        providerInstanceId: 'provider_1',
        wrapperInstanceId: 'wrapper_1',
      })
    ).toBe(false);

    const control = createRuntimeProxyGrant({
      ...base,
      plane: 'control',
      providerInstanceId: 'provider_1',
      connectionId: 'connection_1',
      wrapperInstanceId: 'wrapper_1',
    });
    const fence = {
      plane: 'control' as const,
      allocationId: 'allocation_1',
      connectionId: 'connection_1',
      providerInstanceId: 'provider_1',
      wrapperInstanceId: 'wrapper_1',
    };
    expect(sameRuntimeProxyGrantFence(control, fence)).toBe(true);
    // A reconnect keeps the allocation but names a new wrapper instance.
    expect(
      sameRuntimeProxyGrantFence(control, {
        ...fence,
        wrapperInstanceId: 'wrapper_2',
      })
    ).toBe(false);
  });

  it('issues a bounded strict handle for an active runtime proxy grant', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const now = Date.now();
    const grant = createRuntimeProxyGrant({
      plane: 'legacy',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'contained',
      allocationId: 'allocation_1',
      instanceGeneration: 1,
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
    if (grant.plane !== 'legacy' || grant.version !== 3) {
      throw new Error('Expected legacy v3 grant');
    }
    expect(
      claims &&
        matchesRuntimeProxyGrant(grant, claims, {
          authorizationId: grant.authorizationId,
          sessionId: grant.sessionId,
          kiloSessionId: grant.kiloSessionId,
          userId: grant.userId,
          fence: {
            plane: 'legacy',
            allocationId: grant.allocationId,
            instanceGeneration: grant.instanceGeneration,
          },
          now,
        })
    ).toBe(true);
    await expect(verifyRuntimeCredentialProxyHandle(env, `${handle}x`)).resolves.toBeNull();
  });

  it('rejects a different signing algorithm without resolving the runtime signing key', async () => {
    const get = vi.fn(async () => 'fixture-runtime-signing-key');
    const env = { NEXTAUTH_SECRET: { get } };
    const token = jwt.sign({ sub: 'fixture' }, 'fixture-signing-key', { algorithm: 'HS384' });

    await expect(verifyRuntimeCredentialProxyHandle(env, token)).resolves.toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects expired, unsigned, non-HS256, and unknown claims', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const expired = createRuntimeProxyGrant({
      plane: 'legacy',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      mode: 'direct',
      allocationId: 'allocation_1',
      instanceGeneration: 1,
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
    ).resolves.toBeNull();
  });

  it('keeps control and legacy runtime grant fences disjoint and decodes v1 as legacy only', async () => {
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
    if (control.plane !== 'control') throw new Error('Expected control grant');
    const claims = await verifyRuntimeCredentialProxyHandle(
      env,
      await issueRuntimeCredentialProxyHandle(env, control, undefined, undefined, true)
    );
    expect(claims).not.toBeNull();
    expect(
      claims &&
        matchesRuntimeProxyGrant(control, claims, {
          authorizationId: control.authorizationId,
          sessionId: control.sessionId,
          kiloSessionId: control.kiloSessionId,
          userId: control.userId,
          fence: {
            plane: 'legacy',
            allocationId: control.allocationId,
            instanceGeneration: 1,
          },
          now,
        })
    ).toBe(false);
    const {
      providerInstanceId: _providerInstanceId,
      connectionId: _connectionId,
      wrapperInstanceId: _wrapperInstanceId,
      plane: _plane,
      ...common
    } = control;
    const legacyV1 = runtimeProxyGrantSchema.parse({
      ...common,
      version: 1,
      generation: 1,
      wrapperRunId: 'run_1',
      wrapperConnectionId: 'connection_1',
    });
    expect(legacyV1.plane).toBe('legacy');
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
    if (control.plane !== 'control') throw new Error('Expected control grant');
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

  it('matches a readable legacy v2 grant against a physical-only fence by allocation', async () => {
    const env = { NEXTAUTH_SECRET: 'test-secret' } as never;
    const now = Date.now();
    const legacyV2 = runtimeProxyGrantSchema.parse({
      version: 2,
      plane: 'legacy',
      grantId: '33333333-3333-4333-8333-333333333333',
      authorizationId: '11111111-1111-4111-8111-111111111111',
      sessionId: 'agent_1',
      kiloSessionId: 'kilo_1',
      userId: 'user_1',
      nonce: 'a'.repeat(43),
      mode: 'contained',
      allocationId: 'allocation_1',
      generation: 5,
      wrapperRunId: 'run_1',
      wrapperConnectionId: 'connection_1',
      leaseExpiresAt: now + 60_000,
      state: 'active',
      issuedAt: now,
    });
    const claims = await verifyRuntimeCredentialProxyHandle(
      env,
      await issueRuntimeCredentialProxyHandle(env, legacyV2, undefined, undefined, true)
    );
    if (!claims) throw new Error('Expected legacy v2 handle claims');
    const context = {
      authorizationId: legacyV2.authorizationId,
      sessionId: legacyV2.sessionId,
      kiloSessionId: legacyV2.kiloSessionId,
      userId: legacyV2.userId,
      now,
    };
    expect(
      matchesRuntimeProxyGrant(legacyV2, claims, {
        ...context,
        fence: { plane: 'legacy', allocationId: 'allocation_1', instanceGeneration: 5 },
      })
    ).toBe(true);
    expect(
      matchesRuntimeProxyGrant(legacyV2, claims, {
        ...context,
        fence: { plane: 'legacy', allocationId: 'allocation_2', instanceGeneration: 5 },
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

function utsRuntimeFixture(overrides: Partial<RuntimeHandleClaims> = {}): {
  handle: string;
  claims: RuntimeHandleClaims;
} {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const claims = RuntimeHandleClaimsSchema.parse({
    aud: UTS_RUNTIME_HANDLE_AUDIENCE,
    grantId: crypto.randomUUID(),
    sessionId: 'agent_uts',
    authorizationId: crypto.randomUUID(),
    allocationId: 'allocation_uts',
    kiloSessionId: 'kilo_uts',
    nonce: 'a'.repeat(43),
    mode: 'contained',
    fence: { plane: 'legacy', instanceGeneration: 1 },
    iat: nowSeconds,
    exp: nowSeconds + 300,
    userId: 'user_uts',
    ...overrides,
  });
  const header = Buffer.from(
    JSON.stringify({ typ: 'uts-runtime-handle', alg: 'UTS-opaque' })
  ).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return { handle: `${header}.${payload}.fixture`, claims };
}

describe('UTS runtime handle verification cache', () => {
  it('coalesces concurrent verifications and reuses a bounded positive cache entry', async () => {
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const release = Promise.withResolvers<void>();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async () => {
        await release.promise;
        return { status: 'ok', body: claims };
      });
    try {
      const concurrent = Array.from({ length: 8 }, () =>
        verifyRuntimeCredentialProxyHandle(env, handle)
      );
      await Promise.resolve();
      release.resolve();
      const results = await Promise.all(concurrent);
      expect(results.every(result => result?.exp === claims.exp)).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);

      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toMatchObject({
        exp: claims.exp,
      });
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
  });

  it('wakes a coalesced waiter promptly once the owning verification settles', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const release = Promise.withResolvers<void>();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(async () => {
        await release.promise;
        return { status: 'ok', body: claims };
      });
    try {
      const owner = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      let waiterResolved = false;
      const waiter = verifyRuntimeCredentialProxyHandle(env, handle).then(result => {
        waiterResolved = true;
        return result;
      });
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);

      release.resolve();
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2);
      expect(waiterResolved).toBe(true);

      await expect(owner).resolves.toMatchObject({ exp: claims.exp });
      await expect(waiter).resolves.toMatchObject({ exp: claims.exp });
    } finally {
      release.resolve();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('never reuses an expiry-only result for full verification', async () => {
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, handle)).resolves.toBe(
        claims.exp * 1000
      );
      expect(request).toHaveBeenCalledTimes(1);

      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.not.toBeNull();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
    }
  });

  it('lets a full verification satisfy an expiry-only check', async () => {
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.not.toBeNull();
      expect(request).toHaveBeenCalledTimes(1);

      await expect(verifyRuntimeCredentialProxyHandleExpiresAt(env, handle)).resolves.toBe(
        claims.exp * 1000
      );
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
  });

  it('clamps a full verification cache entry to the handle expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    const env = {} as never;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const { handle, claims } = utsRuntimeFixture({ iat: nowSeconds, exp: nowSeconds + 2 });
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.not.toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3_000);
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not cache denied or unavailable results', async () => {
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null })
      .mockResolvedValueOnce({ status: 'unavailable', dispatched: true })
      .mockResolvedValueOnce({ status: 'ok', body: claims });
    try {
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.toBeNull();
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).rejects.toThrow(
        'Runtime handle verification unavailable'
      );
      await expect(verifyRuntimeCredentialProxyHandle(env, handle)).resolves.not.toBeNull();
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      request.mockRestore();
    }
  });

  it('evicts on invalidation, blocks in-flight cache fill, and rejects stale proofs', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const release = Promise.withResolvers<void>();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(async () => {
        await release.promise;
        return { status: 'ok', body: claims };
      })
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      const inFlight = verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      await Promise.resolve();
      invalidateUtsRuntimeHandleVerification({ grantId: claims.grantId });
      release.resolve();
      const verified = await inFlight;
      expect(verified?.claims).toMatchObject({ exp: claims.exp });
      expect(verified?.proof).toBeDefined();

      vi.advanceTimersByTime(1);
      await verifyRuntimeCredentialProxyHandle(env, handle);
      expect(request).toHaveBeenCalledTimes(2);

      const fresh = await verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      expect(fresh?.proof).toBeDefined();
      expect(
        verifyUtsRuntimeHandleProof({ handle, proof: fresh?.proof, issuer: 'uts' })
      ).toMatchObject({ exp: claims.exp });

      vi.advanceTimersByTime(1);
      invalidateUtsRuntimeHandleVerification({ handle });
      expect(
        verifyUtsRuntimeHandleProof({ handle, proof: fresh?.proof, issuer: 'uts' })
      ).toBeNull();

      vi.advanceTimersByTime(1);
      const afterInvalidation = await verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      expect(afterInvalidation?.proof).toBeDefined();
      expect(
        verifyUtsRuntimeHandleProof({ handle, proof: afterInvalidation?.proof, issuer: 'uts' })
      ).toMatchObject({ exp: claims.exp });
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('evicts the least recently used verification beyond the 1,024-entry bound', async () => {
    const env = {} as never;
    const handles = Array.from({ length: 1_025 }, () => utsRuntimeFixture());
    const claimsByHandle = new Map(handles.map(entry => [entry.handle, entry.claims]));
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async (_env, _path, _scope, body) => ({
        status: 'ok' as const,
        body: claimsByHandle.get((body as { credential: string }).credential),
      }));
    try {
      for (const entry of handles) {
        await verifyRuntimeCredentialProxyHandle(env, entry.handle);
      }
      expect(request).toHaveBeenCalledTimes(1_025);
      await verifyRuntimeCredentialProxyHandle(env, handles[0].handle);
      expect(request).toHaveBeenCalledTimes(1_026);
    } finally {
      request.mockRestore();
    }
  });

  it('shares verification cache across distinct env instances for the same UTS origin', async () => {
    const envA = {} as never;
    const envB = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      await expect(verifyRuntimeCredentialProxyHandle(envA, handle)).resolves.not.toBeNull();
      await expect(verifyRuntimeCredentialProxyHandle(envB, handle)).resolves.not.toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
    } finally {
      request.mockRestore();
    }
  });

  it('starts a fresh flight after invalidation and stamps the proof at dispatch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T12:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const firstRelease = Promise.withResolvers<void>();
    const startedAt = Date.now();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(async () => {
        await firstRelease.promise;
        return { status: 'ok', body: claims };
      })
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      const inFlight = verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      await Promise.resolve();
      vi.advanceTimersByTime(5);
      invalidateUtsRuntimeHandleVerification({ handle });
      const postInvalidation = verifyRuntimeCredentialProxyHandle(env, handle);
      // The post-invalidation caller must not join the pre-invalidation flight.
      expect(request).toHaveBeenCalledTimes(2);
      await expect(postInvalidation).resolves.not.toBeNull();

      vi.advanceTimersByTime(15);
      firstRelease.resolve();
      const verified = await inFlight;
      expect(verified?.proof).toBeDefined();
      expect(verified?.proof?.verifiedAt).toBe(startedAt);

      // Across isolates the proof is rejected because the invalidation happened after dispatch.
      const staleProof = {
        ...verified!.proof!,
        isolateId: undefined,
        invalidationSeq: undefined,
      };
      expect(verifiedUtsRuntimeHandleSchema.safeParse(staleProof).success).toBe(true);
      expect(verifiedUtsRuntimeHandleSchema.parse(staleProof).verifiedAt).toBe(startedAt);
      expect(verifyUtsRuntimeHandleProof({ handle, proof: staleProof, issuer: 'uts' })).toBeNull();
      // A proof stamped after the invalidation still verifies, so the rejection is not a schema
      // or freshness failure.
      expect(
        verifyUtsRuntimeHandleProof({
          handle,
          proof: { ...staleProof, verifiedAt: Date.now() },
          issuer: 'uts',
        })
      ).toMatchObject({ exp: claims.exp });
    } finally {
      firstRelease.resolve();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('fails closed when invalidation capacity evicts a recent record', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-02T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const release = Promise.withResolvers<void>();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(async () => {
        await release.promise;
        return { status: 'ok', body: claims };
      })
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      const inFlight = verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      await Promise.resolve();
      for (let index = 0; index < 1_026; index += 1) {
        invalidateUtsRuntimeHandleVerification({ handle: `other-${index}` });
      }
      release.resolve();
      const verified = await inFlight;
      expect(verified?.proof).toBeDefined();

      const staleProof = {
        ...verified!.proof!,
        isolateId: undefined,
        invalidationSeq: undefined,
      };
      expect(verifiedUtsRuntimeHandleSchema.safeParse(staleProof).success).toBe(true);
      expect(verifyUtsRuntimeHandleProof({ handle, proof: staleProof, issuer: 'uts' })).toBeNull();
      expect(
        verifyUtsRuntimeHandleProof({
          handle,
          proof: { ...staleProof, verifiedAt: Date.now() + 1 },
          issuer: 'uts',
        })
      ).toMatchObject({ exp: claims.exp });

      await verifyRuntimeCredentialProxyHandle(env, handle);
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('takes over an abandoned in-flight owner after its heartbeat stops', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-03T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ status: 'ok', body: claims });
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as never);
    try {
      const owner = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      const waiter = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_550);
      await expect(waiter).resolves.toMatchObject({ exp: claims.exp });
      expect(request).toHaveBeenCalledTimes(2);

      first.resolve({ status: 'ok', body: claims });
      await expect(owner).resolves.toMatchObject({ exp: claims.exp });
    } finally {
      interval.mockRestore();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('keeps the takeover flight after the superseded owner settles', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-03T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const second =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as never);
    try {
      const owner = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      const waiter = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_550);
      expect(request).toHaveBeenCalledTimes(2);

      first.resolve({ status: 'ok', body: claims });
      await expect(owner).resolves.toMatchObject({ exp: claims.exp });

      const lateJoin = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      expect(request).toHaveBeenCalledTimes(2);

      second.resolve({ status: 'ok', body: claims });
      await expect(waiter).resolves.toMatchObject({ exp: claims.exp });
      await vi.advanceTimersByTimeAsync(30);
      await expect(lateJoin).resolves.toMatchObject({ exp: claims.exp });
    } finally {
      first.resolve({ status: 'ok', body: claims });
      second.resolve({ status: 'ok', body: claims });
      interval.mockRestore();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('bounds a waiter that takes over an abandoned verification', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-04T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const second =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => 0) as never);
    try {
      const owner = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      const waiter = verifyRuntimeCredentialProxyHandle(env, handle);
      const rejection = expect(waiter).rejects.toThrow('Runtime handle verification timed out');
      await vi.advanceTimersByTimeAsync(1_550);
      expect(request).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(8_500);
      await rejection;

      first.resolve({ status: 'ok', body: claims });
      second.resolve({ status: 'ok', body: claims });
      await expect(owner).resolves.toMatchObject({ exp: claims.exp });
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      first.resolve({ status: 'ok', body: claims });
      second.resolve({ status: 'ok', body: claims });
      interval.mockRestore();
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('rejects a waiter after the maximum verification wait', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-04T00:00:00.000Z'));
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const first =
      Promise.withResolvers<
        Awaited<ReturnType<typeof localCredentials.requestUtsLocalCredential>>
      >();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      const owner = verifyRuntimeCredentialProxyHandle(env, handle);
      await Promise.resolve();
      const waiter = verifyRuntimeCredentialProxyHandle(env, handle);
      const rejection = expect(waiter).rejects.toThrow('Runtime handle verification timed out');
      await vi.advanceTimersByTimeAsync(10_100);
      await rejection;

      first.resolve({ status: 'ok', body: claims });
      await expect(owner).resolves.toMatchObject({ exp: claims.exp });
    } finally {
      request.mockRestore();
      vi.useRealTimers();
    }
  });

  it('drops a UTS proof this isolate rejected before forwarding it to a peer', async () => {
    const env = {} as never;
    const { handle, claims } = utsRuntimeFixture();
    const request = vi
      .spyOn(localCredentials, 'requestUtsLocalCredential')
      .mockResolvedValue({ status: 'ok', body: claims });
    try {
      const verified = await verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      expect(verified?.proof).toBeDefined();
      expect(
        forwardableUtsRuntimeHandleProof({ handle, proof: verified?.proof, issuer: 'uts' })
      ).toBe(verified?.proof);
      expect(
        forwardableUtsRuntimeHandleProof({ handle, proof: verified?.proof, issuer: 'legacy' })
      ).toBeUndefined();

      invalidateUtsRuntimeHandleVerification({ handle });
      expect(
        forwardableUtsRuntimeHandleProof({ handle, proof: verified?.proof, issuer: 'uts' })
      ).toBeUndefined();

      const fresh = await verifyRuntimeCredentialProxyHandleWithProof(env, handle);
      expect(fresh?.proof).toBeDefined();
      expect(forwardableUtsRuntimeHandleProof({ handle, proof: fresh?.proof, issuer: 'uts' })).toBe(
        fresh?.proof
      );
    } finally {
      request.mockRestore();
    }
  });
});
