import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_ACCESS_TOKEN_TYPE,
  UTS_SCOPE_REGISTRY,
  WORKLOAD_OIDC_CLIENT_ID,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { FEED_HEAD_TYPE, UTS_FEED_KID_PREFIX } from '@kilocode/verify';
import { describe, expect, it, vi } from 'vitest';
import { createKiloMcpUts, type KiloMcpUtsDeployment } from './reader';

const utsContractsCalls = vi.hoisted(() => ({ grantScopeScans: 0 }));

vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    utsGrantScopesForAudience: (audience: string) => {
      utsContractsCalls.grantScopeScans += 1;
      return actual.utsGrantScopesForAudience(audience);
    },
  };
});

const unavailable = async (): Promise<never> => {
  throw new Error('must not be called');
};

const developmentResource = resourceOriginOf('development', KILO_MCP_AUDIENCE);
if (developmentResource === null) throw new Error('development MCP resource must be registered');

const deployment: KiloMcpUtsDeployment = {
  environment: 'development',
  issuer: 'http://localhost:8790',
  resource: developmentResource,
  sources: {
    jwks: unavailable,
    revocation: { head: unavailable, list: unavailable, lists: unavailable },
  },
  scopeRegistry: () => null,
  delegation: unavailable,
};

const reader = createKiloMcpUts();

async function reasonFor(url: string) {
  const decision = await reader.read(
    'not-a-scoped-token',
    new Request(url, { method: 'POST' }),
    deployment,
    () => {}
  );
  return decision.kind === 'refused' ? decision.reason : decision.kind;
}

function b64url(input: Uint8Array | string): string {
  return Buffer.from(input).toString('base64url');
}

function signEd25519Jwt(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): string {
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = sign(null, Buffer.from(signingInput), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

describe('UTS reader resource match', () => {
  it('accepts the resource with a query string and refuses other paths or origins', async () => {
    // Past the resource check the unscoped token is refused for its scope, not its resource.
    expect(await reasonFor('http://localhost:8815/mcp?codemode=false')).toBe('scope_unregistered');
    expect(await reasonFor('http://localhost:8815/mcp/extra?codemode=false')).toBe('resource');
    expect(await reasonFor('https://evil.example/mcp?codemode=false')).toBe('resource');
  });
});

describe('UTS reader deployment resource', () => {
  it('validates requests and forwards auth from the supplied deployment resource', async () => {
    const resource = 'https://mcp.example.test/mcp';
    const custom: KiloMcpUtsDeployment = { ...deployment, resource };
    const decision = await reader.read(
      'not-a-scoped-token',
      new Request(`${resource}?codemode=false`, { method: 'POST' }),
      custom,
      () => {}
    );
    expect(decision).toMatchObject({ kind: 'refused', reason: 'scope_unregistered' });

    const forwarded = reader.forwardedAuth(
      {
        credential: 'uts',
        kiloUserId: 'user-1',
        organizationId: 'org-1',
        clientId: 'kilo-cli',
        subjectToken: 'token',
        tokenId: 'jti',
        expiresAt: 4102444800,
        sid: 'sid',
        catalogScope: KILO_MCP_CATALOG_READ_SCOPE,
      },
      custom,
      () => {}
    );
    expect(forwarded).toMatchObject({
      credential: 'uts',
      kiloUserId: 'user-1',
      organizationId: 'org-1',
      clientId: 'kilo-cli',
      catalogScope: KILO_MCP_CATALOG_READ_SCOPE,
    });
  });
});

describe('UTS reader workload-oidc service account admission', () => {
  const issuer = 'https://issuer.example.test';
  const tokenKeys = generateKeyPairSync('ed25519');
  const feedKeys = generateKeyPairSync('ed25519');
  const tokenKid = 'uts-token-00-k1';
  const feedKid = `${UTS_FEED_KID_PREFIX}1`;
  const tokenJwk = {
    ...(tokenKeys.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: tokenKid,
    alg: 'EdDSA',
    use: 'sig',
  };
  const feedJwk = {
    ...(feedKeys.publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
    kid: feedKid,
    alg: 'EdDSA',
    use: 'sig',
  };
  const now = Math.floor(Date.now() / 1000);
  const listBytes = new Uint8Array(
    new TextEncoder().encode(
      JSON.stringify({
        revoked_before: {},
        revoked_sids: [],
        revoked_kids: [],
        revoked_pat_ids: [],
        blocked_accounts: [],
      })
    )
  );
  const listHash = createHash('sha256').update(listBytes).digest('base64url');
  const headJws = signEd25519Jwt(
    feedKeys.privateKey,
    { alg: 'EdDSA', kid: feedKid, typ: FEED_HEAD_TYPE },
    { iat: now, list_hash: listHash }
  );

  const signedDeployment: KiloMcpUtsDeployment = {
    environment: 'development',
    issuer,
    resource: developmentResource,
    sources: {
      jwks: async () => ({
        body: { keys: [tokenJwk, feedJwk] },
        age: 0,
        oldestAge: 0,
      }),
      revocation: {
        head: async () => ({ head: headJws, list: listBytes }),
        list: async () => listBytes,
        lists: unavailable,
      },
    },
    scopeRegistry: scope => UTS_SCOPE_REGISTRY[scope] ?? null,
    delegation: unavailable,
  };
  const signedReader = createKiloMcpUts();

  const mint = (claims: Record<string, unknown>) =>
    signEd25519Jwt(
      tokenKeys.privateKey,
      { alg: 'EdDSA', kid: tokenKid, typ: UTS_ACCESS_TOKEN_TYPE },
      {
        iss: issuer,
        env: 'development',
        aud: KILO_MCP_AUDIENCE,
        scope: KILO_MCP_CATALOG_READ_SCOPE,
        client_id: WORKLOAD_OIDC_CLIENT_ID,
        sid: '11111111-1111-4111-8111-111111111112',
        iat: now,
        exp: now + 300,
        jti: crypto.randomUUID(),
        amr: ['oidc'],
        ...claims,
      }
    );

  it('admits org-bound bot-sa-* workload-oidc tokens and refuses personal or non-bot subjects', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const botSub = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const validRead = await signedReader.read(
      mint({ sub: botSub, org: orgId }),
      new Request('http://localhost:8815/mcp', { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(validRead.kind).toBe('accepted');
    if (validRead.kind === 'accepted') {
      expect(validRead.props.clientId).toBe(WORKLOAD_OIDC_CLIENT_ID);
      expect(validRead.props.organizationId).toBe(orgId);
      expect(validRead.props.catalogScope).toBe(KILO_MCP_CATALOG_READ_SCOPE);
    }

    const validInvoke = await signedReader.read(
      mint({ sub: botSub, org: orgId, scope: KILO_MCP_CATALOG_INVOKE_SCOPE }),
      new Request('http://localhost:8815/mcp', { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(validInvoke.kind).toBe('accepted');

    const noOrg = await signedReader.read(
      mint({ sub: botSub }),
      new Request('http://localhost:8815/mcp', { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(noOrg).toMatchObject({ kind: 'refused', reason: 'client_not_allowed' });

    const humanSub = await signedReader.read(
      mint({ sub: 'user-human-123', org: orgId }),
      new Request('http://localhost:8815/mcp', { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(humanSub).toMatchObject({ kind: 'refused', reason: 'client_not_allowed' });

    for (const malformedSub of [
      'bot-sa-not-a-uuid',
      'bot-sa-22222222-2222-4222-8222-22222222222',
      `bot-sa-${botSub.slice('bot-sa-'.length).replace('2', 'A')}`,
    ]) {
      const malformed = await signedReader.read(
        mint({ sub: malformedSub, org: orgId }),
        new Request(signedDeployment.resource, { method: 'POST' }),
        signedDeployment,
        () => {}
      );
      expect(malformed).toMatchObject({ kind: 'refused', reason: 'client_not_allowed' });
    }

    const cimdClientId = 'https://client.example.com/oauth/client.json';
    const validCimd = await signedReader.read(
      mint({ sub: 'user-human-123', client_id: cimdClientId }),
      new Request(signedDeployment.resource, { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(validCimd).toMatchObject({ kind: 'accepted' });
    if (validCimd.kind === 'accepted') {
      expect(validCimd.props.clientId).toBe(cimdClientId);
    }

    for (const malformedClientId of [
      'https://client.example.com:8443/oauth/client.json',
      'https://client.example.com/oauth/client.json?',
      'https://client.example.com/oauth/client.json#',
      'https://client.example.com/oauth/client.json?x=1',
      'https://CLIENT.example.com/oauth/client.json',
    ]) {
      const malformedClient = await signedReader.read(
        mint({ sub: 'user-human-123', client_id: malformedClientId }),
        new Request(signedDeployment.resource, { method: 'POST' }),
        signedDeployment,
        () => {}
      );
      expect(malformedClient).toMatchObject({ kind: 'refused', reason: 'client_not_allowed' });
    }

    const pendingClaims = {
      sub: 'user-human-123',
      client_id: cimdClientId,
      scope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      org: orgId,
    };
    const pendingAccepted = await signedReader.read(
      mint(pendingClaims),
      new Request(signedDeployment.resource, { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(pendingAccepted.kind).toBe('accepted');
    if (pendingAccepted.kind === 'accepted') {
      expect(pendingAccepted.props.catalogScope).toBe(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE);
    }

    const pendingWithoutOrg = await signedReader.read(
      mint({ ...pendingClaims, org: undefined }),
      new Request(signedDeployment.resource, { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(pendingWithoutOrg).toMatchObject({
      kind: 'refused',
      reason: 'organization_required',
    });
  });

  it('decodes the bearer once and scans the grant-scope registry only at module load', async () => {
    const orgId = '11111111-1111-4111-8111-111111111111';
    const botSub = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const warm = await signedReader.read(
      mint({ sub: botSub, org: orgId }),
      new Request(signedDeployment.resource, { method: 'POST' }),
      signedDeployment,
      () => {}
    );
    expect(warm.kind).toBe('accepted');

    const token = mint({ sub: botSub, org: orgId });
    const request = new Request(signedDeployment.resource, { method: 'POST' });
    const scansBefore = utsContractsCalls.grantScopeScans;
    const parseSpy = vi.spyOn(JSON, 'parse');
    const decision = await signedReader.read(token, request, signedDeployment, () => {});
    const parseCount = parseSpy.mock.calls.length;
    parseSpy.mockRestore();

    expect(decision.kind).toBe('accepted');
    expect(parseCount).toBe(2);
    expect(utsContractsCalls.grantScopeScans - scansBefore).toBe(0);
  });
});
