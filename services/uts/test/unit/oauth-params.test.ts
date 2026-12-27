import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_ENDPOINT_PATHS,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_GATEWAY_PROFILE_PATH,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
  KILO_EXTENSION_RELEASE_REDIRECT_URIS,
  UTS_ACR_AAL1,
  UTS_ACR_AAL2,
  UTS_ENDPOINTS,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
  UTS_RESOURCE_ORIGINS,
  UTS_SCOPE_REGISTRY,
  UTS_THIRD_PARTY_OAUTH_DOCS_URL,
  audienceOfResource,
  gatewayEndpointResource,
  isKiloExtensionRedirect,
  isKiloExtensionReleaseRedirect,
  protectedResourceMetadataFor,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  clientServedIn,
  identifyClient,
  isRegisteredRedirect,
  resolveWebRedirect,
} from '../../src/oauth/clients';
import {
  acrRequestOf,
  audiencesOfResources,
  paramsOf,
  parseScopes,
  readForm,
  resourceTargetMismatch,
  targetMismatch,
} from '../../src/oauth/params';
import { s256Challenge } from '../../src/oauth/pkce';
import {
  firstPartyRefreshToken,
  firstPartyRefreshTokenOfExchange,
  grantIdOfCode,
  grantIdOfFirstPartyRefreshToken,
  isRandomCredential,
  randomCredential,
} from '../../src/token/credentials';

const work = vi.hoisted(() => ({
  audienceOfResource: 0,
  endpointScopesOfResource: 0,
  audienceOfScope: 0,
}));

vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    audienceOfResource: (...args: Parameters<typeof actual.audienceOfResource>) => {
      work.audienceOfResource++;
      return actual.audienceOfResource(...args);
    },
    endpointScopesOfResource: (...args: Parameters<typeof actual.endpointScopesOfResource>) => {
      work.endpointScopesOfResource++;
      return actual.endpointScopesOfResource(...args);
    },
    audienceOfScope: (...args: Parameters<typeof actual.audienceOfScope>) => {
      work.audienceOfScope++;
      return actual.audienceOfScope(...args);
    },
  };
});

describe('request parameters', () => {
  it('read acr_values as the weakest offered level, unmet when none is offered, invalid when malformed', () => {
    expect(acrRequestOf(UTS_ACR_AAL2)).toEqual({ status: 'required', acr: UTS_ACR_AAL2 });
    // Any listed level satisfies the request, so the weakest one UTS offers applies.
    expect(acrRequestOf(`${UTS_ACR_AAL2} ${UTS_ACR_AAL1}`)).toEqual({
      status: 'required',
      acr: UTS_ACR_AAL1,
    });
    expect(acrRequestOf(`urn:example:acr:gold ${UTS_ACR_AAL2}`)).toEqual({
      status: 'required',
      acr: UTS_ACR_AAL2,
    });
    expect(acrRequestOf('urn:example:acr:gold urn:mace:incommon:iap:silver')).toEqual({
      status: 'unmet',
    });
    for (const malformed of [
      `${UTS_ACR_AAL2}  ${UTS_ACR_AAL1}`,
      ` ${UTS_ACR_AAL2}`,
      `${UTS_ACR_AAL2} ${UTS_ACR_AAL2}`,
      `${UTS_ACR_AAL2}\t${UTS_ACR_AAL1}`,
      'urn:example:"quoted"',
      'urn:example:back\\slash',
      `urn:example:${'x'.repeat(1024)}`,
    ]) {
      expect(acrRequestOf(malformed), malformed).toEqual({ status: 'invalid' });
    }
  });

  it('treat an empty value as absent and refuse a repeated parameter', () => {
    const params = paramsOf(new URLSearchParams('a=1&b=&c=1&c=2&r=x&r=y&r='));
    expect(params.one('a')).toEqual({ status: 'present', value: '1' });
    expect(params.one('b')).toEqual({ status: 'absent' });
    expect(params.one('missing')).toEqual({ status: 'absent' });
    expect(params.one('c')).toEqual({ status: 'repeated' });
    expect(params.all('r')).toEqual(['x', 'y']);
  });

  it('read only a form body of at most 16 KiB', async () => {
    const form = (body: string, contentType = 'application/x-www-form-urlencoded') =>
      readForm(
        new Request('http://localhost/token', {
          method: 'POST',
          body,
          headers: { 'Content-Type': contentType },
        })
      );
    expect(await form('grant_type=refresh_token')).toMatchObject({ status: 'ok' });
    expect(
      await form('grant_type=refresh_token', 'application/x-www-form-urlencoded; charset=UTF-8')
    ).toMatchObject({ status: 'ok' });
    expect(await form('{}', 'application/json')).toMatchObject({ status: 'invalid' });
    expect(await form(`a=${'x'.repeat(16 * 1024)}`)).toMatchObject({ status: 'invalid' });
  });

  it('cancel a body without a Content-Length once it passes 16 KiB, without reading the rest', async () => {
    const chunk = new TextEncoder().encode(`a=${'x'.repeat(4094)}`);
    let pulled = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = new Request('http://localhost/token', {
      method: 'POST',
      body: endless,
      duplex: 'half',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    } as RequestInit);
    expect(request.headers.get('Content-Length')).toBeNull();
    expect(await readForm(request)).toEqual({
      status: 'invalid',
      description: 'the body is too large',
    });
    expect(cancelled).toBe(true);
    // Four 4 KiB chunks fit; the fifth passes the limit, and the stream is cancelled there.
    expect(pulled).toBeLessThanOrEqual(6);
  });

  it('count UTF-8 bytes, not characters, against the 16 KiB limit', async () => {
    // 6,000 characters of 3 UTF-8 bytes each: under 16 Ki characters, over 16 KiB.
    const body = new TextEncoder().encode(`a=${'€'.repeat(6000)}`);
    const request = new Request('http://localhost/token', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body);
          controller.close();
        },
      }),
      duplex: 'half',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    } as RequestInit);
    expect(await readForm(request)).toMatchObject({ status: 'invalid' });
  });

  it('parse a scope list of UTS scopes, each once, up to the limit', () => {
    expect(parseScopes('gateway:models.read mcp:tools.call', 8)).toEqual([
      'gateway:models.read',
      'mcp:tools.call',
    ]);
    expect(parseScopes('gateway:models.read gateway:models.read', 8)).toBeNull();
    expect(parseScopes('gateway:models.read  mcp:tools.call', 8)).toBeNull();
    expect(parseScopes('Gateway:models', 8)).toBeNull();
    expect(parseScopes('a:b c:d', 1)).toBeNull();
  });

  it('map resource indicators to audiences and find a mismatch with the scopes', () => {
    expect(
      audiencesOfResources(['urn:kilo:service:gateway', 'urn:kilo:service:gateway'], 'development')
    ).toEqual(['gateway']);
    expect(audiencesOfResources(['https://gateway.example.com'], 'development')).toBeNull();
    expect(
      audiencesOfResources(
        Array.from({ length: 9 }, (_, index) => `urn:kilo:service:s${index}`),
        'development'
      )
    ).toBeNull();
    expect(targetMismatch(['gateway:models.read'], ['gateway'])).toBe(false);
    expect(targetMismatch(['gateway:models.read'], ['gateway', 'mcp'])).toBe(true);
    expect(targetMismatch(['gateway:models.read', 'mcp:tools.call'], ['gateway'])).toBe(true);
  });

  it('accept OIDC scopes with the advertised issuer resource but not other mismatches', () => {
    expect(targetMismatch([UTS_OPENID_SCOPE], ['uts'])).toBe(false);
    expect(targetMismatch([UTS_OPENID_EMAIL_SCOPE], ['uts'])).toBe(false);
    expect(targetMismatch([UTS_OPENID_SCOPE], ['gateway'])).toBe(true);
    expect(targetMismatch([KILO_GATEWAY_INFERENCE_SCOPE], ['uts'])).toBe(true);

    expect(
      resourceTargetMismatch(
        [UTS_OPENID_EMAIL_SCOPE],
        ['https://uts.kiloapps.io', 'urn:kilo:service:uts'],
        'production'
      )
    ).toBe(false);
    expect(
      resourceTargetMismatch([UTS_OPENID_SCOPE], [UTS_ENDPOINTS.development.issuer], 'development')
    ).toBe(false);
    expect(
      resourceTargetMismatch([UTS_OPENID_EMAIL_SCOPE], ['https://ai-gateway.kilo.ai'], 'production')
    ).toBe(true);
    expect(
      resourceTargetMismatch(
        [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        ['https://ai-gateway.kilo.ai'],
        'production'
      )
    ).toBe(false);
    expect(
      resourceTargetMismatch(
        [UTS_OPENID_EMAIL_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
        ['https://uts.kiloapps.io'],
        'production'
      )
    ).toBe(true);
  });

  it('parse each unique resource once and stop once distinct audiences exceed the cap', () => {
    work.audienceOfResource = 0;
    expect(
      audiencesOfResources(['urn:kilo:service:gateway', 'urn:kilo:service:gateway'], 'development')
    ).toEqual(['gateway']);
    expect(work.audienceOfResource).toBe(1);

    work.audienceOfResource = 0;
    const many = Array.from({ length: 20 }, (_, index) => `urn:kilo:service:s${index}`);
    expect(audiencesOfResources(many, 'development')).toBeNull();
    expect(work.audienceOfResource).toBeLessThanOrEqual(9);
  });

  it('resolve target audiences in linear work without repeated audience lookups', () => {
    work.audienceOfScope = 0;
    expect(
      targetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE, UTS_OPENID_SCOPE],
        [KILO_GATEWAY_AUDIENCE]
      )
    ).toBe(false);
    expect(work.audienceOfScope).toBe(1);
  });

  it('parse each unique resource at most once during target validation', () => {
    work.audienceOfScope = 0;
    work.audienceOfResource = 0;
    work.endpointScopesOfResource = 0;
    const origin = 'https://ai-gateway.kilo.ai';
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE],
        Array.from({ length: 8 }, () => origin),
        'production'
      )
    ).toBe(false);
    expect(work.audienceOfScope).toBe(2);
    expect(work.audienceOfResource).toBe(1);
    expect(work.endpointScopesOfResource).toBe(1);
  });

  it('reject a requested scope that no resource admits even when every resource admits another', () => {
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE],
        ['https://ai-gateway.kilo.ai/api/v1/chat/completions'],
        'production'
      )
    ).toBe(true);
  });

  it.each([
    ['production', 'https://app.kilo.ai', 'https://uts.kiloapps.io'],
    ['development', 'http://localhost:3000', 'http://localhost:8800'],
  ] as const)(
    'accept in %s only its own Kilo API origin and issuer, exactly',
    (environment, apiOrigin, issuer) => {
      expect(audienceOfResource(apiOrigin, environment)).toBe('kilo-api');
      expect(audienceOfResource(issuer, environment)).toBe('uts');
      expect(audienceOfResource('urn:kilo:service:kilo-api', environment)).toBe('kilo-api');
      for (const changed of [
        `${apiOrigin}/`,
        `${apiOrigin}/api/profile`,
        `${apiOrigin}?a=b`,
        `${apiOrigin}#x`,
        apiOrigin.toUpperCase(),
        `${issuer}/`,
        `${apiOrigin}.example.com`,
      ]) {
        expect(audienceOfResource(changed, environment)).toBeNull();
      }
      for (const [other, origins] of Object.entries(UTS_RESOURCE_ORIGINS)) {
        if (other === environment) continue;
        for (const origin of Object.keys(origins)) {
          if (!Object.hasOwn(UTS_RESOURCE_ORIGINS[environment], origin)) {
            expect(audienceOfResource(origin, environment)).toBeNull();
          }
        }
      }
    }
  );

  it.each([
    ['https://auto-routing.kiloapps.io', 'auto-routing'],
    ['https://ai-attribution.kiloapps.io', 'ai-attribution'],
    ['https://session-sync.kiloapps.io', 'session-sync'],
    ['https://notifications.kiloapps.io', 'notifications'],
    ['https://events.kiloapps.io', 'event-service'],
    ['https://chat.kiloapps.io', 'kilo-chat'],
    ['https://ingest.kilosessions.ai', 'session-ingest'],
    ['https://user-data-export.kilosessions.ai', 'user-data-export'],
    ['https://git-token-service.kilosessions.ai', 'git-token-service'],
    ['https://cloud-agent-next.kilosessions.ai', 'cloud-agent-next'],
  ] as const)('map the production origin %s to %s and refuse it elsewhere', (origin, audience) => {
    expect(audienceOfResource(origin, 'production')).toBe(audience);
    expect(audienceOfResource(origin, 'development')).toBeNull();
  });

  it('derive the event-service production origin from the shared STS contract', async () => {
    const mockedOrigin = 'https://events.rehearsal.kiloapps.io';
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, EVENT_SERVICE_PRODUCTION_ORIGIN: mockedOrigin };
    });
    try {
      const contracts = await import('../../../../packages/uts-contracts/src/oauth');
      expect(contracts.UTS_RESOURCE_ORIGINS.production[mockedOrigin]).toBe('event-service');
      expect(contracts.audienceOfResource(mockedOrigin, 'production')).toBe('event-service');
      expect(
        contracts.UTS_RESOURCE_ORIGINS.production['https://events.kiloapps.io']
      ).toBeUndefined();
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('derive the session-ingest production origin from the shared STS contract', async () => {
    const mockedOrigin = 'https://ingest.rehearsal.kilosessions.ai';
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, SESSION_INGEST_PRODUCTION_ORIGIN: mockedOrigin };
    });
    try {
      const contracts = await import('../../../../packages/uts-contracts/src/oauth');
      expect(contracts.UTS_RESOURCE_ORIGINS.production[mockedOrigin]).toBe('session-ingest');
      expect(contracts.audienceOfResource(mockedOrigin, 'production')).toBe('session-ingest');
      expect(
        contracts.UTS_RESOURCE_ORIGINS.production['https://ingest.kilosessions.ai']
      ).toBeUndefined();
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });
  it.each([
    ['http://localhost:3000', 'kilo-api'],
    ['http://localhost:8800', 'uts'],
    ['http://localhost:8810', 'auto-routing'],
    ['http://localhost:8787', 'ai-attribution'],
    ['http://localhost:8817', 'session-sync'],
    ['http://localhost:8804', 'notifications'],
    ['http://localhost:8809', 'event-service'],
    ['http://localhost:8808', 'kilo-chat'],
    ['http://localhost:8821', 'session-ingest'],
    ['http://localhost:8818', 'user-data-export'],
    ['http://localhost:8802', 'git-token-service'],
    ['http://localhost:8794', 'cloud-agent-next'],
  ] as const)('map the loopback origin %s to %s in development only', (origin, audience) => {
    expect(audienceOfResource(origin, 'development')).toBe(audience);
    expect(audienceOfResource(origin, 'production')).toBeNull();
  });

  it.each([
    ['production', 'https://ai-gateway.kilo.ai'],
    ['development', 'http://localhost:3010'],
  ] as const)(
    'map the one AI gateway origin of %s to kilo-gateway, and refuse every other gateway host',
    (environment, origin) => {
      expect(audienceOfResource(origin, environment)).toBe('kilo-gateway');
      expect(resourceOriginOf(environment, 'kilo-gateway')).toBe(origin);
      expect(
        Object.entries(UTS_RESOURCE_ORIGINS[environment]).filter(
          ([, audience]) => audience === 'kilo-gateway'
        )
      ).toEqual([[origin, 'kilo-gateway']]);
      for (const other of [
        // The web app's rewrites and the client's legacy base reach the gateway, but they are
        // not its resource: a token names the gateway's own origin whatever host relayed it.
        'https://app.kilo.ai/api/gateway',
        'https://api.kilo.ai',
        'https://api.kilo.ai/api/gateway/v1',
        `${origin}/api/v1`,
        `${origin}/`,
        origin.toUpperCase(),
      ]) {
        expect(audienceOfResource(other, environment)).toBeNull();
      }
      for (const [elsewhere, origins] of Object.entries(UTS_RESOURCE_ORIGINS)) {
        if (elsewhere !== environment) expect(Object.hasOwn(origins, origin)).toBe(false);
      }
    }
  );

  it('accept an AI gateway endpoint URL as the resource of its inference scope, exactly', () => {
    for (const [environment, origin] of [
      ['production', 'https://ai-gateway.kilo.ai'],
      ['development', 'http://localhost:3010'],
    ] as const) {
      for (const path of KILO_GATEWAY_ENDPOINT_PATHS) {
        const resource = `${origin}${path}`;
        expect(gatewayEndpointResource(environment, path)).toBe(resource);
        expect(audiencesOfResources([resource], environment)).toEqual([KILO_GATEWAY_AUDIENCE]);
        expect(targetMismatch([KILO_GATEWAY_INFERENCE_SCOPE], [KILO_GATEWAY_AUDIENCE])).toBe(false);
      }
      for (const unregistered of [
        `${origin}/api/v1/chat`,
        `${origin}/api/v1/chat/completions/`,
        `${origin}${KILO_GATEWAY_ENDPOINT_PATHS[0]}?stream=true`,
      ]) {
        expect(audiencesOfResources([unregistered], environment)).toBeNull();
      }
    }
  });

  it('hold exactly the agreed origins, loopback in development only', () => {
    expect(UTS_RESOURCE_ORIGINS).toEqual({
      production: {
        'https://app.kilo.ai': 'kilo-api',
        'https://uts.kiloapps.io': 'uts',
        'https://auto-routing.kiloapps.io': 'auto-routing',
        'https://ai-attribution.kiloapps.io': 'ai-attribution',
        'https://session-sync.kiloapps.io': 'session-sync',
        'https://notifications.kiloapps.io': 'notifications',
        'https://events.kiloapps.io': 'event-service',
        'https://latency.kiloapps.io': 'latency-ingest',
        'https://chat.kiloapps.io': 'kilo-chat',
        'https://ingest.kilosessions.ai': 'session-ingest',
        'https://user-data-export.kilosessions.ai': 'user-data-export',
        'https://git-token-service.kilosessions.ai': 'git-token-service',
        'https://cloud-agent-next.kilosessions.ai': 'cloud-agent-next',
        'https://mcp.kiloapps.io/mcp': 'kilo-mcp',
        'https://pages.kiloapps.io': 'pages',
        'https://pages-dev.kiloapps.io': 'pages-dev',
        'https://ai-gateway.kilo.ai': 'kilo-gateway',
        'https://sts.kilo-sts.dev': 'sts',
        'https://internal-read-proxy.kiloapps.io': 'internal-read-proxy',
      },
      development: {
        'http://localhost:3000': 'kilo-api',
        'http://localhost:3010': 'kilo-gateway',
        'http://localhost:8800': 'uts',
        'http://localhost:8810': 'auto-routing',
        'http://localhost:8787': 'ai-attribution',
        'http://localhost:8817': 'session-sync',
        'http://localhost:8804': 'notifications',
        'http://localhost:8809': 'event-service',
        'http://localhost:8816': 'latency-ingest',
        'http://localhost:8808': 'kilo-chat',
        'http://localhost:8821': 'session-ingest',
        'http://localhost:8818': 'user-data-export',
        'http://localhost:8802': 'git-token-service',
        'http://localhost:8794': 'cloud-agent-next',
        'http://localhost:8815/mcp': 'kilo-mcp',
        'http://localhost:8825': 'sts',
        'http://localhost:8828': 'internal-read-proxy',
      },
    });
    // Kilo MCP's resource is the one entry with a path: its MCP endpoint, matched exactly.
    for (const origin of Object.keys(UTS_RESOURCE_ORIGINS.production)) {
      expect(origin).toMatch(/^https:\/\/[a-z0-9.-]+(\/mcp)?$/);
    }
    for (const origin of Object.keys(UTS_RESOURCE_ORIGINS.development)) {
      expect(origin).toMatch(/^http:\/\/localhost:\d+(\/mcp)?$/);
    }
  });

  it('refuse prototype keys and other loopback forms', () => {
    for (const environment of ['production', 'development'] as const) {
      for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        expect(audienceOfResource(key, environment)).toBeNull();
      }
    }
    for (const loopback of [
      'http://localhost:3001',
      'http://127.0.0.1:3000',
      'https://localhost:3000',
      'http://127.0.0.1:8787',
    ]) {
      expect(audienceOfResource(loopback, 'development')).toBeNull();
    }
  });

  it('name the resource origin in its RFC 9728 metadata, from the origin table only', () => {
    expect(protectedResourceMetadataFor('development', 'kilo-api', 'Kilo API')).toEqual({
      resource: 'http://localhost:3000',
      authorization_servers: ['http://localhost:8800'],
      scopes_supported: Object.entries(UTS_SCOPE_REGISTRY)
        .filter(([scope, entry]) => scope.startsWith('kilo-api:') && entry.issuance === 'grant')
        .map(([scope]) => scope),
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo API',
    });
    expect(protectedResourceMetadataFor('production', 'kilo-api', 'Kilo API')?.resource).toBe(
      'https://app.kilo.ai'
    );
    expect(protectedResourceMetadataFor('production', 'event-service', 'Kilo events')).toEqual({
      resource: 'https://events.kiloapps.io',
      authorization_servers: ['https://uts.kiloapps.io'],
      scopes_supported: ['event-service:events.subscribe'],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo events',
    });
    expect(protectedResourceMetadataFor('production', 'gateway', 'Kilo gateway')).toBeNull();
    expect(protectedResourceMetadataFor('development', 'kilo-gateway', 'Kilo AI gateway')).toEqual({
      resource: 'http://localhost:3010',
      authorization_servers: ['http://localhost:8800'],
      scopes_supported: [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo AI gateway',
      resource_documentation: UTS_THIRD_PARTY_OAUTH_DOCS_URL,
    });
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE],
        [`https://ai-gateway.kilo.ai${KILO_GATEWAY_PROFILE_PATH}`],
        'production'
      )
    ).toBe(true);
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_PROFILE_READ_SCOPE],
        ['https://ai-gateway.kilo.ai/api/v1/chat/completions'],
        'production'
      )
    ).toBe(true);
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_PROFILE_READ_SCOPE],
        [`https://ai-gateway.kilo.ai${KILO_GATEWAY_PROFILE_PATH}`],
        'production'
      )
    ).toBe(false);
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE],
        ['https://ai-gateway.kilo.ai'],
        'production'
      )
    ).toBe(false);
    expect(
      resourceTargetMismatch(
        [KILO_GATEWAY_INFERENCE_SCOPE, KILO_GATEWAY_PROFILE_READ_SCOPE],
        ['urn:kilo:service:kilo-gateway'],
        'production'
      )
    ).toBe(false);
    expect(protectedResourceMetadataFor('production', 'kilo-mcp', 'Kilo MCP')).toEqual({
      resource: 'https://mcp.kiloapps.io/mcp',
      authorization_servers: ['https://uts.kiloapps.io'],
      scopes_supported: [
        'kilo-mcp:catalog.read',
        'kilo-mcp:catalog.invoke',
        'kilo-mcp:cloud-agent.pending-interactions.read',
      ],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo MCP',
    });
    for (const near of [
      'https://mcp.kiloapps.io',
      'https://mcp.kiloapps.io/mcp/',
      'https://mcp.kiloapps.io/mcp/tools',
      'https://mcp.kiloapps.io/mcpx',
    ]) {
      expect(audienceOfResource(near, 'production')).toBeNull();
    }
  });
});

type WebClient = Extract<UtsContracts.UtsFirstPartyClient, { kind: 'confidential_web' }>;

function webClient(
  redirectUris: Partial<Record<UtsContracts.UtsEnvironment, readonly string[]>> = {}
): WebClient {
  return {
    kind: 'confidential_web',
    clientId: 'test-web',
    name: 'Test web',
    tokenEndpointAuthMethod: 'private_key_jwt',
    redirectUris: {
      production: redirectUris.production ?? [],
      development: redirectUris.development ?? [],
    },
  };
}

describe('resolveWebRedirect', () => {
  const productionCallback = 'https://example.test/api/auth/uts/callback';
  const secondProductionCallback = 'https://preview.example.test/api/auth/uts/callback';
  const developmentCallback = 'http://127.0.0.1:3000/api/auth/uts/callback';

  function redirectParam(query: string) {
    return paramsOf(new URLSearchParams(query)).one('redirect_uri');
  }

  it('require an omitted redirect_uri when the environment has no registered URI', () => {
    const client = webClient({ development: [developmentCallback] });
    expect(resolveWebRedirect(client, 'production', redirectParam(''))).toEqual({
      status: 'required',
    });
    expect(resolveWebRedirect(webClient(), 'development', redirectParam(''))).toEqual({
      status: 'required',
    });
  });

  it('resolve an omitted redirect_uri only when the environment has exactly one registered URI', () => {
    const client = webClient({
      production: [productionCallback],
      development: [developmentCallback],
    });
    expect(resolveWebRedirect(client, 'production', redirectParam(''))).toEqual({
      status: 'resolved',
      redirectUri: productionCallback,
    });
    expect(resolveWebRedirect(client, 'development', redirectParam(''))).toEqual({
      status: 'resolved',
      redirectUri: developmentCallback,
    });
  });

  it('require an omitted redirect_uri when the environment has multiple registered URIs', () => {
    const client = webClient({
      production: [productionCallback, secondProductionCallback],
      development: [developmentCallback],
    });
    expect(resolveWebRedirect(client, 'production', redirectParam(''))).toEqual({
      status: 'required',
    });
    // Multiple URIs in another environment do not affect the omitted parameter here.
    expect(resolveWebRedirect(client, 'development', redirectParam(''))).toEqual({
      status: 'resolved',
      redirectUri: developmentCallback,
    });
  });

  it('require a repeated redirect_uri regardless of how many URIs are registered', () => {
    const repeated = redirectParam(
      `redirect_uri=${productionCallback}&redirect_uri=${secondProductionCallback}`
    );
    for (const client of [
      webClient(),
      webClient({ production: [productionCallback] }),
      webClient({ production: [productionCallback, secondProductionCallback] }),
    ]) {
      expect(resolveWebRedirect(client, 'production', repeated)).toEqual({ status: 'required' });
    }
  });

  it('resolve only registered explicit redirect_uri values, with loopback allowed in development only', () => {
    const client = webClient({
      production: [productionCallback],
      development: [developmentCallback],
    });
    const loopback = 'http://127.0.0.1:4000/api/auth/uts/callback';

    expect(
      resolveWebRedirect(client, 'production', redirectParam(`redirect_uri=${productionCallback}`))
    ).toEqual({ status: 'resolved', redirectUri: productionCallback });
    expect(
      resolveWebRedirect(
        client,
        'development',
        redirectParam(`redirect_uri=${developmentCallback}`)
      )
    ).toEqual({ status: 'resolved', redirectUri: developmentCallback });
    expect(
      resolveWebRedirect(client, 'development', redirectParam(`redirect_uri=${loopback}`))
    ).toEqual({ status: 'resolved', redirectUri: loopback });
    expect(
      resolveWebRedirect(client, 'production', redirectParam(`redirect_uri=${developmentCallback}`))
    ).toEqual({ status: 'unregistered' });
    expect(
      resolveWebRedirect(client, 'production', redirectParam(`redirect_uri=${loopback}`))
    ).toEqual({ status: 'unregistered' });
    expect(
      resolveWebRedirect(
        client,
        'production',
        redirectParam(`redirect_uri=${secondProductionCallback}`)
      )
    ).toEqual({ status: 'unregistered' });
  });
});

describe('clients', () => {
  it('know the CLI as a desktop client, the mobile app as a mobile client and a metadata URL as a third-party client', () => {
    expect(identifyClient('kilo-cli')).toMatchObject({
      kind: 'first_party',
      client: { clientClass: 'desktop', deviceGrant: true },
    });
    expect(identifyClient('kilo-mobile')).toMatchObject({
      kind: 'first_party',
      client: { clientClass: 'mobile', deviceGrant: false },
    });
    expect(identifyClient('https://client.example.com/oauth/metadata.json')).toEqual({
      kind: 'third_party',
      clientId: 'https://client.example.com/oauth/metadata.json',
    });
    expect(identifyClient('https://client.example.com')).toEqual({ kind: 'unknown' });
    expect(identifyClient('http://client.example.com/metadata')).toEqual({ kind: 'unknown' });
    expect(identifyClient('__proto__')).toEqual({ kind: 'unknown' });
  });

  it('register kilo-pi as a desktop device-grant client on the CLI loopback callback', () => {
    const identity = identifyClient('kilo-pi');
    if (identity.kind !== 'first_party') throw new Error('kilo-pi is first-party');
    expect(identity.client).toMatchObject({
      clientClass: 'desktop',
      deviceGrant: true,
      attestation: 'none',
    });
    expect(isRegisteredRedirect(identity.client, 'http://127.0.0.1:4200/callback')).toBe(true);
    expect(isRegisteredRedirect(identity.client, 'http://127.0.0.1:4200/other')).toBe(false);
  });

  it('allow the CLI any loopback port on its callback path, and nothing else', () => {
    const identity = identifyClient('kilo-cli');
    if (identity.kind !== 'first_party') throw new Error('kilo-cli is first-party');
    const allowed = (uri: string) => isRegisteredRedirect(identity.client, uri);
    expect(allowed('http://127.0.0.1:4100/callback')).toBe(true);
    expect(allowed('http://[::1]:61000/callback')).toBe(true);
    expect(allowed('http://localhost:4100/callback')).toBe(false);
    expect(allowed('http://127.0.0.1/callback')).toBe(false);
    expect(allowed('https://127.0.0.1:4100/callback')).toBe(false);
    expect(allowed('http://127.0.0.1:4100/other')).toBe(false);
    expect(allowed('http://127.0.0.1:4100/callback?next=x')).toBe(false);
    expect(allowed('http://user@127.0.0.1:4100/callback')).toBe(false);
    expect(allowed('http://127.0.0.1:4100/a/../callback')).toBe(false);
    expect(allowed('not a url')).toBe(false);
  });

  it('allow the mobile app exactly its private-use-scheme redirect', () => {
    const identity = identifyClient('kilo-mobile');
    if (identity.kind !== 'first_party') throw new Error('kilo-mobile is first-party');
    const allowed = (uri: string) => isRegisteredRedirect(identity.client, uri);
    expect(allowed('com.kilocode.kiloapp:/oauth/callback')).toBe(true);
    expect(allowed('com.kilocode.kiloapp://oauth/callback')).toBe(false);
    expect(allowed('com.kilocode.kiloapp:/oauth/callback?x=1')).toBe(false);
    expect(allowed('com.kilocode.kiloapp:/oauth/other')).toBe(false);
    expect(allowed('kiloapp:/oauth/callback')).toBe(false);
    expect(allowed('http://127.0.0.1:4100/callback')).toBe(false);
  });

  it('admits only enrolled extension callbacks and only in development', () => {
    const identity = identifyClient('kilo-extension');
    if (identity.kind !== 'first_party') throw new Error('kilo-extension is first-party');
    const chrome = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
    const firefox =
      'https://0123456789abcdef0123456789abcdef01234567.extensions.allizom.org/kilo-account';
    const extensionRedirectUris = [chrome, firefox];
    const config = {
      environment: 'development' as const,
      extensionRedirectUris,
    };
    expect(identity.client).toMatchObject({ clientClass: 'desktop', deviceGrant: false });
    for (const redirect of extensionRedirectUris) {
      expect(isRegisteredRedirect(identity.client, redirect, config)).toBe(true);
      expect(isRegisteredRedirect(identity.client, redirect)).toBe(false);
      expect(
        isRegisteredRedirect(identity.client, redirect, { ...config, environment: 'production' })
      ).toBe(false);
      expect(isRegisteredRedirect(identity.client, `${redirect}/`, config)).toBe(false);
      expect(isRegisteredRedirect(identity.client, `${redirect}?x=1`, config)).toBe(false);
    }
    expect(isRegisteredRedirect(identity.client, chrome.replace('abcd', 'bbbb'), config)).toBe(
      false
    );
  });

  it('registers the released extension builds in production without a switch', () => {
    const identity = identifyClient('kilo-extension');
    if (identity.kind !== 'first_party') throw new Error('kilo-extension is first-party');
    expect(KILO_EXTENSION_RELEASE_REDIRECT_URIS).toHaveLength(2);
    for (const redirect of KILO_EXTENSION_RELEASE_REDIRECT_URIS) {
      expect(isKiloExtensionRedirect(redirect)).toBe(true);
      expect(isKiloExtensionReleaseRedirect(redirect)).toBe(true);
      expect(isRegisteredRedirect(identity.client, redirect)).toBe(false);
      for (const environment of ['production', 'development'] as const) {
        expect(
          isRegisteredRedirect(identity.client, redirect, {
            environment,
          })
        ).toBe(environment === 'production');
        // The local list never adds a released callback, and production admits it regardless.
        expect(
          isRegisteredRedirect(identity.client, redirect, {
            environment,
            extensionRedirectUris: KILO_EXTENSION_RELEASE_REDIRECT_URIS,
          })
        ).toBe(environment === 'production');
      }
    }
    const [release] = KILO_EXTENSION_RELEASE_REDIRECT_URIS;
    if (release === undefined) throw new Error('a released Chrome callback is pinned');
    expect(isKiloExtensionRedirect(`${release}/`)).toBe(false);
    for (const near of [`${release}/`, `${release}?x=1`, release.replace('kilo-account', 'x')]) {
      expect(
        isRegisteredRedirect(identity.client, near, {
          environment: 'production',
        })
      ).toBe(false);
    }
  });

  it('serve the mobile app, which needs device attestation, only where the policy allows it', () => {
    const mobile = identifyClient('kilo-mobile');
    const cli = identifyClient('kilo-cli');
    if (mobile.kind !== 'first_party' || cli.kind !== 'first_party') throw new Error('first-party');
    expect(clientServedIn(mobile.client, 'verified')).toBe(true);
    expect(clientServedIn(mobile.client, 'unattested_development')).toBe(true);
    expect(clientServedIn(mobile.client, 'refused')).toBe(false);
    expect(clientServedIn(cli.client, 'refused')).toBe(true);
  });
});

describe('credentials', () => {
  it('name the grant in a first-party refresh token and nowhere else', () => {
    const grantId = crypto.randomUUID();
    const token = firstPartyRefreshToken(grantId, randomCredential());
    expect(token).toMatch(/^kilo_rt_[A-Za-z0-9_-]{65}$/);
    expect(grantIdOfFirstPartyRefreshToken(token)).toBe(grantId);
    expect(grantIdOfFirstPartyRefreshToken(randomCredential())).toBeNull();
    expect(grantIdOfFirstPartyRefreshToken(`${token}x`)).toBeNull();
    // 22 base64url characters that are not the canonical encoding of 16 bytes.
    const noncanonical = `kilo_rt_${'_'.repeat(22)}${'A'.repeat(43)}`;
    expect(grantIdOfFirstPartyRefreshToken(noncanonical)).toBeNull();
    const noncanonicalSecret = `${token.slice(0, -1)}B`;
    expect(grantIdOfFirstPartyRefreshToken(noncanonicalSecret)).toBeNull();
    expect(() => firstPartyRefreshToken(grantId, 'B'.repeat(43))).toThrow();
  });

  it('make 32-byte random values that do not repeat', () => {
    const first = randomCredential();
    expect(isRandomCredential(first)).toBe(true);
    expect(first).not.toBe(randomCredential());
    expect(isRandomCredential(`${first}A`)).toBe(false);
  });

  it('derive one version 8 grant id per code', async () => {
    const code = randomCredential();
    const grantId = await grantIdOfCode(code);
    expect(grantId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(await grantIdOfCode(code)).toBe(grantId);
    expect(await grantIdOfCode(randomCredential())).not.toBe(grantId);
    expect(
      grantIdOfFirstPartyRefreshToken(firstPartyRefreshToken(grantId, randomCredential()))
    ).toBe(grantId);
  });

  it('derive one first-party refresh token per code and verifier, naming the code grant', async () => {
    const code = randomCredential();
    const verifier = randomCredential();
    const grantId = await grantIdOfCode(code);
    const token = await firstPartyRefreshTokenOfExchange(grantId, code, verifier);
    expect(token).toMatch(/^kilo_rt_[A-Za-z0-9_-]{65}$/);
    expect(grantIdOfFirstPartyRefreshToken(token)).toBe(grantId);
    expect(await firstPartyRefreshTokenOfExchange(grantId, code, verifier)).toBe(token);
    expect(await firstPartyRefreshTokenOfExchange(grantId, code, randomCredential())).not.toBe(
      token
    );
    const otherCode = randomCredential();
    expect(
      (await firstPartyRefreshTokenOfExchange(grantId, otherCode, verifier)).slice(-43)
    ).not.toBe(token.slice(-43));
  });

  it('compute the RFC 7636 S256 challenge (appendix B)', async () => {
    expect(await s256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    );
  });
});
