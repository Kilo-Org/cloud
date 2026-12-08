import { describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  backingTokenGrantScope,
  createRuntimeProxyGrant,
  issueRuntimeCredentialProxyHandle,
  matchesRuntimeProxyGrant,
  sameRuntimeProxyGrantFence,
  runtimeProxyGrantSchema,
  runtimeCredentialProxyBaseUrl,
  runtimeCredentialProxyFacadeBaseUrl,
  runtimeCredentialProxyUpstream,
  verifyRuntimeCredentialProxyHandle,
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
import {
  buildVercelCredentialNetworkPolicy,
  findMatchingCredentialInjectionRule,
} from './sandbox-control/vercel-network-policy.js';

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

  it('mediates descendant POSTs in Vercel without injecting a raw bearer or expanding child reads', () => {
    const root = 'ses_12345678901234567890123456';
    const child = 'ses_abcdefghijklmnopqrstuvwxyz';
    const base = 'https://worker.example.test/runtime';
    const handle = 'opaque-handle';
    const policy = buildVercelCredentialNetworkPolicy({
      rootSessionIds: [root],
      runtimeProxy: {
        targets: { backendBaseUrl: base, providerBaseUrl: base, sessionIngestBaseUrl: base },
        members: [{ sessionId: 'agent_proxy', kiloSessionId: root, handle }],
      },
    });
    const rules = policy.injectionRules ?? [];
    for (const path of ['/api/session', `/api/session/${child}/ingest`]) {
      const rule = findMatchingCredentialInjectionRule(rules, {
        url: new URL(`${base}${path}`),
        method: 'POST',
        headers: new Headers({ Authorization: `Bearer ${handle}` }),
      });
      expect(rule?.headers.authorization).toBe(`Bearer ${handle}`);
    }
    for (const [method, path] of [
      ['GET', `/api/session/${child}/export`],
      ['GET', `/api/session/${child}/ingest`],
      ['PUT', `/api/session/${child}/ingest`],
      ['POST', '/internal/cloud-agent/v1/session'],
    ]) {
      expect(
        findMatchingCredentialInjectionRule(rules, {
          url: new URL(`${base}${path}`),
          method,
          headers: new Headers({ Authorization: `Bearer ${handle}` }),
        })
      ).toBeUndefined();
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
