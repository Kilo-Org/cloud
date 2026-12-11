import { describe, expect, it } from 'vitest';
import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import type { VercelSandboxNetworkPolicy } from '../agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import { RUNTIME_PROXY_ORIGIN_HEADER } from '../runtime-credential-proxy-origin.js';
import { createControlPlaneCredential } from './managed-credential.js';
import { buildControlNetworkPolicy, type SessionCredentialGrant } from './session-credentials.js';
import {
  buildVercelCredentialNetworkPolicy,
  buildVercelTransformNetworkPolicy,
  findMatchingCredentialInjectionRule,
  openVercelEgress,
  type VercelCredentialPolicyInput,
} from './vercel-network-policy.js';

const root = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const otherRoot = 'ses_bbbbbbbbbbbbbbbbbbbbbbbbbb';
const child = 'ses_cccccccccccccccccccccccccc';
const sessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const sandboxId = 'ses-abcdef';
const targets = {
  backendBaseUrl: 'https://worker.example.com',
  providerBaseUrl: 'https://worker.example.com',
  sessionIngestBaseUrl: 'https://worker.example.com',
};

function grant(scopeId: string): SessionCredentialGrant {
  return {
    version: 1,
    containmentEnabled: true,
    scopeId,
    sandboxId,
    directory: `/workspace/${scopeId}`,
    userId: 'user-1',
    provider: 'vercel',
    members: [{ sessionId, kiloSessionId: root }],
    kilo: {
      alias: createControlPlaneCredential(sandboxId, 'kilo'),
      token: 'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln',
      targets,
      runtimeProxy: { targets, members: [{ sessionId, kiloSessionId: root, handle: scopeId }] },
      capabilities: {},
    },
    preparedAt: 1_000,
    expiresAt: 61_000,
  };
}

function matchingTransform(policy: VercelSandboxNetworkPolicy, request: Request) {
  const url = new URL(request.url);
  return (policy.allow[url.hostname] ?? policy.allow['*'] ?? [])
    .filter(rule => 'match' in rule)
    .find(({ match }) => {
      if (match.method && !match.method.includes(request.method)) return false;
      if (match.path) {
        if ('exact' in match.path && url.pathname !== match.path.exact) return false;
        if ('startsWith' in match.path && !url.pathname.startsWith(match.path.startsWith))
          return false;
      }
      return match.headers.every(
        ({ key, value }) => request.headers.get(key.exact) === value.exact
      );
    });
}

function applyPolicy(policy: VercelSandboxNetworkPolicy, request: Request): Request {
  const headers = new Headers(request.headers);
  for (const transform of matchingTransform(policy, request)?.transform ?? []) {
    for (const [key, value] of Object.entries(transform.headers)) headers.set(key, value);
  }
  return new Request(request, { headers });
}

function request(url: string, method: string, authorization: string): Request {
  return new Request(url, {
    method,
    headers: { Authorization: authorization, Host: 'forged.example.com' },
  });
}

describe('provider organization catalog', () => {
  const input: VercelCredentialPolicyInput = {
    originProof: 'synthetic-origin-proof',
    rootSessionIds: [root],
    organizationId: 'org-1',
    runtimeProxy: {
      targets,
      members: [{ sessionId, kiloSessionId: root, handle: 'member-handle' }],
    },
  };

  it.each(['/api/openrouter', '/api/gateway', '/api/openrouter/api', '/api/gateway/api'])(
    'adds proof to the supported %s organization catalog',
    prefix => {
      const policy = buildVercelCredentialNetworkPolicy(input);
      const transformed = buildVercelTransformNetworkPolicy(
        policy.allowedDomains,
        policy.injectionRules
      );
      const url = `${targets.providerBaseUrl}${prefix}/organizations/org-1/models`;
      const result = applyPolicy(transformed, request(url, 'GET', 'Bearer member-handle'));
      expect(result.headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(input.originProof);
      for (const [pathname, method] of [
        [`${prefix}/organizations/org-2/models`, 'GET'],
        [`${prefix}/organizations/org-1/models`, 'POST'],
      ]) {
        const denied = applyPolicy(
          transformed,
          request(`${targets.providerBaseUrl}${pathname}`, method, 'Bearer member-handle')
        );
        expect(denied.headers.has(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(false);
      }
    }
  );

  it('allows only the session organization catalog', () => {
    const policy = buildVercelCredentialNetworkPolicy(input);
    const exactPaths = policy.injectionRules.flatMap(rule =>
      rule.match.path && 'exact' in rule.match.path ? [rule.match.path.exact] : []
    );
    expect(exactPaths).toContain('/api/openrouter/organizations/org-1/models');
    expect(exactPaths).toContain('/api/gateway/organizations/org-1/models');
    expect(exactPaths).not.toContain('/api/openrouter/organizations/org-2/models');
    const rule = policy.injectionRules.find(
      candidate =>
        candidate.match.path &&
        'exact' in candidate.match.path &&
        candidate.match.path.exact === '/api/openrouter/organizations/org-1/models'
    );
    expect(rule?.match.method).toEqual(['GET']);
  });
});

describe('Vercel ordered transform conversion', () => {
  const inputs: Array<[string, VercelCredentialPolicyInput]> = [
    [
      'runtime facade',
      {
        rootSessionIds: [root, otherRoot],
        organizationId: 'org-1',
        runtimeProxy: {
          targets,
          members: [{ sessionId, kiloSessionId: root, handle: 'member-handle' }],
          handles: ['adopted-handle'],
        },
      },
    ],
  ];

  it.each(inputs)('preserves every ordered %s rule and all request dimensions', (_name, input) => {
    const original = buildVercelCredentialNetworkPolicy(input);
    const policy = buildVercelTransformNetworkPolicy(
      original.allowedDomains,
      original.injectionRules
    );
    expect(Object.keys(policy)).toEqual(['allow']);
    expect(original.allowedDomains).not.toContain('*');
    expect(policy.allow['*']).toBeUndefined();
    for (const domain of original.allowedDomains) {
      expect(policy.allow[domain]).toEqual(
        original.injectionRules
          .filter(rule => rule.domain === domain)
          .map(({ match, headers }) => ({ match, transform: [{ headers }] }))
      );
    }
    for (const rule of original.injectionRules) {
      const path = rule.match.path;
      const pathname = path ? ('exact' in path ? path.exact : `${path.startsWith}child`) : '/';
      for (const method of ['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
        for (const query of [
          '',
          '?input=%7B%22test%22%3Atrue%7D&batch=1',
          '?service=git-upload-pack',
        ]) {
          for (const authorization of [rule.match.headers[0].value.exact, 'Bearer forged']) {
            const candidate = request(
              `https://${rule.domain}${pathname}${query}`,
              method,
              authorization
            );
            const expected = findMatchingCredentialInjectionRule(original.injectionRules, {
              url: new URL(candidate.url),
              method,
              headers: candidate.headers,
            });
            const result = applyPolicy(policy, candidate);
            const expectedHeaders = new Headers(candidate.headers);
            for (const [key, value] of Object.entries(expected?.headers ?? {}))
              expectedHeaders.set(key, value);
            expect([...result.headers]).toEqual([...expectedHeaders]);
            expect(result.url).toBe(candidate.url);
          }
        }
      }
    }
  });
});

describe('Vercel egress default', () => {
  it('adds the open wildcard last and keeps every other entry', () => {
    const rule = {
      match: { headers: [], method: ['GET'] },
      transform: [{ headers: { authorization: 'Bearer handle' } }],
    };
    const policy: VercelSandboxNetworkPolicy = {
      allow: { 'a.example.com': [rule], 'b.example.com': [] },
    };
    const open = openVercelEgress(policy);
    expect(Object.keys(open.allow)).toEqual(['a.example.com', 'b.example.com', '*']);
    expect(open.allow['a.example.com']).toEqual([rule]);
    expect(open.allow['*']).toEqual([]);
    expect(policy.allow['*']).toBeUndefined();
  });
});

describe('contained Vercel modern policy composition', () => {
  it.each(['single', 'multiple', 'empty'])(
    'builds one modern request shape for %s grants without forwarding',
    kind => {
      const grants =
        kind === 'empty'
          ? []
          : kind === 'multiple'
            ? [grant('first'), grant('second')]
            : [grant('kilo')];
      const policy = buildControlNetworkPolicy(grants);
      expect(Object.keys(policy)).toEqual(['allow']);
      expect(Object.keys(policy.allow).at(-1)).toBe('*');
      expect(policy.allow['*']).toEqual([]);
      expect(JSON.stringify(policy)).not.toContain('forwardURL');
      if (kind === 'empty') expect(policy).toEqual({ allow: { '*': [] } });
      for (const value of grants) {
        expect(
          matchingTransform(
            policy,
            request('https://worker.example.com/api/profile', 'GET', `Bearer ${value.scopeId}`)
          )
        ).toBeDefined();
        expect(JSON.stringify(policy)).not.toContain(value.kilo.token);
      }
    }
  );

  it('keeps facade handles opaque, limits root reads and preserves delegated child POSTs', () => {
    const value = grant('member-handle');
    const policy = buildControlNetworkPolicy([value]);
    for (const [method, path] of [
      ['GET', '/api/profile'],
      ['POST', '/api/gateway/v1/responses'],
      ['POST', '/api/session'],
      ['POST', `/api/session/${child}/ingest`],
      ['GET', `/api/session/${root}/export`],
      ['POST', `/api/session/${root}/title`],
      ['POST', '/api/exa/search'],
    ]) {
      const candidate = request(
        `https://worker.example.com${path}?batch=1`,
        method,
        'Bearer member-handle'
      );
      expect(matchingTransform(policy, candidate)).toBeDefined();
      const result = applyPolicy(policy, candidate);
      expect(result.headers.get('authorization')).toBe('Bearer member-handle');
      expect(result.headers.get('host')).toBe('worker.example.com');
      expect(result.url).toBe(candidate.url);
    }
    for (const [method, path] of [
      ['GET', `/api/session/${child}/export`],
      ['PUT', `/api/session/${child}/ingest`],
      ['GET', '/api/profile/child'],
      ['DELETE', '/api/profile'],
      ['POST', '/api/trpc/session.create'],
      ['POST', '/internal/cloud-agent/v1/session'],
    ]) {
      expect(
        matchingTransform(
          policy,
          request(`https://worker.example.com${path}`, method, 'Bearer member-handle')
        )
      ).toBeUndefined();
    }
    for (const authorization of [
      'Bearer forged-handle',
      `Bearer ${value.kilo.alias}`,
      'token member-handle',
    ]) {
      expect(
        matchingTransform(
          policy,
          request('https://worker.example.com/api/profile', 'GET', authorization)
        )
      ).toBeUndefined();
    }
    expect(JSON.stringify(policy)).not.toContain(value.kilo.token);
  });

  it('retains accepted handles for every root without sharing unadopted handles', () => {
    const value = grant('member-handle');
    value.members.push({
      sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
      kiloSessionId: otherRoot,
    });
    const policy = buildControlNetworkPolicy(
      [value],
      new Map([[value.scopeId, ['adopted-handle']]])
    );
    const url = `https://worker.example.com/api/session/${otherRoot}/export`;
    expect(matchingTransform(policy, request(url, 'GET', 'Bearer adopted-handle'))).toBeDefined();
    expect(matchingTransform(policy, request(url, 'GET', 'Bearer member-handle'))).toBeUndefined();
  });
});

describe('Vercel runtime proxy origin proof', () => {
  it('injects the sandbox proof with facade and Session Sync credentials', () => {
    const policy = buildControlNetworkPolicy([grant('kilo')], undefined, {}, 'proof-1');
    const transforms = (policy.allow['worker.example.com'] ?? []).filter(
      rule => 'transform' in rule
    );
    expect(transforms.length).toBeGreaterThan(0);
    for (const rule of transforms) {
      expect(rule.transform[0]?.headers[RUNTIME_PROXY_ORIGIN_HEADER]).toBe('proof-1');
    }
    const sessionSync = request(
      `${CLOUD_AGENT_SESSION_SYNC_ORIGIN}/v1/sessions`,
      'GET',
      'Bearer kilo'
    );
    sessionSync.headers.set(RUNTIME_PROXY_ORIGIN_HEADER, 'forged');
    expect(matchingTransform(policy, sessionSync)).toBeDefined();
    expect(applyPolicy(policy, sessionSync).headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(
      'proof-1'
    );
  });

  it('does not add the header without a proof', () => {
    const policy = buildControlNetworkPolicy([grant('kilo')]);
    expect(JSON.stringify(policy)).not.toContain(RUNTIME_PROXY_ORIGIN_HEADER);
  });
});

describe('personal commit signing injection rule', () => {
  const member = { sessionId, kiloSessionId: root, handle: 'member-handle' };

  function gitSignRules(input: VercelCredentialPolicyInput) {
    const policy = buildVercelCredentialNetworkPolicy(input);
    return policy.injectionRules.filter(rule => {
      const path = rule.match.path;
      return path !== undefined && 'exact' in path && path.exact.endsWith('/api/git-sign');
    });
  }

  it('is absent while the workspace holds no signing identity', () => {
    expect(
      gitSignRules({ rootSessionIds: [root], runtimeProxy: { targets, members: [member] } })
    ).toHaveLength(0);
  });

  it('is one exact POST rule, injected with the origin proof', () => {
    const input: VercelCredentialPolicyInput = {
      originProof: 'synthetic-origin-proof',
      rootSessionIds: [root],
      gitSigning: true,
      runtimeProxy: { targets, members: [member] },
    };
    const policy = buildVercelCredentialNetworkPolicy(input);
    const rules = gitSignRules(input);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      match: { method: ['POST'], path: { exact: '/api/git-sign' } },
      headers: {
        authorization: 'Bearer member-handle',
        [RUNTIME_PROXY_ORIGIN_HEADER]: 'synthetic-origin-proof',
      },
    });
    const transformed = buildVercelTransformNetworkPolicy(
      policy.allowedDomains,
      policy.injectionRules
    );
    const post = applyPolicy(
      transformed,
      request(`${targets.backendBaseUrl}/api/git-sign`, 'POST', 'Bearer member-handle')
    );
    expect(post.headers.get(RUNTIME_PROXY_ORIGIN_HEADER)).toBe('synthetic-origin-proof');
    const get = applyPolicy(
      transformed,
      request(`${targets.backendBaseUrl}/api/git-sign`, 'GET', 'Bearer member-handle')
    );
    expect(get.headers.has(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(false);
    const foreign = applyPolicy(
      transformed,
      request(`${targets.backendBaseUrl}/api/git-sign`, 'POST', 'Bearer other-handle')
    );
    expect(foreign.headers.has(RUNTIME_PROXY_ORIGIN_HEADER)).toBe(false);
  });

  it('uses the deployment path prefix of the facade', () => {
    const prefixedTargets = {
      backendBaseUrl: 'https://worker.example.com/preview/kilo',
      providerBaseUrl: 'https://worker.example.com/preview/kilo',
      sessionIngestBaseUrl: 'https://worker.example.com/preview/kilo',
    };
    const input: VercelCredentialPolicyInput = {
      originProof: 'synthetic-origin-proof',
      rootSessionIds: [root],
      gitSigning: true,
      runtimeProxy: { targets: prefixedTargets, members: [member] },
    };
    const rules = gitSignRules(input);
    expect(rules).toHaveLength(1);
    expect(rules[0]?.match.path).toEqual({ exact: '/preview/kilo/api/git-sign' });
  });
});
