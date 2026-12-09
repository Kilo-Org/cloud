import { STS_GIT_TOKEN_SERVICE_ROUTES, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  createUtsFixture,
  type FixtureClaims,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockAdmitsInteractiveOrganizationCredential = vi.hoisted(() => vi.fn());

vi.mock('@kilocode/worker-utils/organization-sso', async importOriginal => ({
  ...(await importOriginal<typeof OrganizationSsoModule>()),
  admitsInteractiveOrganizationCredential: mockAdmitsInteractiveOrganizationCredential,
}));

import type * as OrganizationSsoModule from '@kilocode/worker-utils/organization-sso';
import { admitGitAssertion, type GitAssertionEnv } from './git-assertion-auth';

const PATH = '/internal/bitbucket/repositories';
const ROUTE = STS_GIT_TOKEN_SERVICE_ROUTES[PATH];
const ORIGIN = 'https://git-token-service.test';
const ORG_ID = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
const SCOPE = 'git-token-service:bitbucket.repositories.read';

let stsKey: CryptoKey;
let stsKid: string;
let stsJwks: { keys: Record<string, unknown>[] };
let uts: UtsFixture;

const b64url = (bytes: Uint8Array) =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in pair)) throw new Error('no key pair');
  stsKey = pair.privateKey;
  const exported = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (!('x' in exported) || typeof exported.x !== 'string') throw new Error('no public key');
  stsKid = 'sts-test-key';
  stsJwks = {
    keys: [{ kty: 'OKP', crv: 'Ed25519', x: exported.x, kid: stsKid, alg: 'EdDSA', use: 'sig' }],
  };
  uts = await createUtsFixture('development');
});

beforeEach(() => {
  mockAdmitsInteractiveOrganizationCredential.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${STS_ISSUERS.staging}/.well-known/jwks.json`) return Response.json(stsJwks);
      return new Response(null, { status: 404 });
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stsToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object) => b64url(new TextEncoder().encode(JSON.stringify(part)));
  const input = `${encode({ typ: 'at+jwt', kid: stsKid, alg: 'EdDSA' })}.${encode({
    iss: STS_ISSUERS.staging,
    exp: now + 300,
    aud: ROUTE.audience,
    sub: 'service:web',
    client_id: 'web',
    iat: now,
    jti: crypto.randomUUID(),
    scope: ROUTE.scope,
    req: 'web',
    env: 'staging',
  })}`;
  const signature = await crypto.subtle.sign('Ed25519', stsKey, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

/** The interactive browser proof: an organization-bound UTS user token with no delegation. */
function interactiveToken(overrides: Partial<FixtureClaims> = {}): Promise<string> {
  return uts.mint({
    aud: 'git-token-service',
    scope: SCOPE,
    sub: 'user-1',
    client_id: 'kilo-web',
    sid: crypto.randomUUID(),
    org: ORG_ID,
    ...overrides,
  });
}

function env(): GitAssertionEnv {
  return {
    INTERNAL_CREDENTIAL_ACCEPT: 'sts-only',
    STS_ENVIRONMENT: 'staging',
    STS_RESOURCE_ORIGIN: ORIGIN,
    WORKER_ENV: 'development',
    UTS_FEED: uts.feed,
    HYPERDRIVE: { connectionString: 'postgres://synthetic' },
  };
}

async function admit(assertion: string) {
  const request = new Request(`${ORIGIN}${PATH}`, {
    method: 'POST',
    headers: {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken()}`,
      [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
    },
  });
  return admitGitAssertion(request, env(), PATH);
}

describe('Bitbucket repository reads with an interactive UTS token', () => {
  it('refuses an interactive organization token the live SSO policy does not admit', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockResolvedValue(false);

    const admission = await admit(await interactiveToken());

    expect(admission).toMatchObject({ kind: 'refused' });
    if (admission.kind !== 'refused') throw new Error('expected a refusal');
    expect(admission.response.status).toBe(403);
    expect(await admission.response.json()).toEqual({ error: 'sso_required' });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG_ID,
      amr: undefined,
      tokenOrganizationId: ORG_ID,
    });
  });

  it('admits an interactive organization token that signed in through SSO', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockResolvedValue(true);

    const admission = await admit(await interactiveToken({ amr: ['sso'] }));

    expect(admission).toMatchObject({
      kind: 'uts',
      actor: { kiloUserId: 'user-1', organizationId: ORG_ID },
      grantId: null,
    });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenCalledWith(expect.anything(), {
      organizationId: ORG_ID,
      amr: ['sso'],
      tokenOrganizationId: ORG_ID,
    });
  });

  it('refuses a mismatched sso_org, admits a matching sso_org, and keeps legacy undefined admitted', async () => {
    mockAdmitsInteractiveOrganizationCredential.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
    );

    const mismatched = await admit(
      await interactiveToken({ amr: ['sso'], sso_org: 'org_other' })
    );
    expect(mismatched).toMatchObject({ kind: 'refused' });
    if (mismatched.kind === 'refused') expect(mismatched.response.status).toBe(403);
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORG_ID,
        amr: ['sso'],
        tokenOrganizationId: ORG_ID,
        ssoOrganizationId: 'org_other',
      }
    );

    const matching = await admit(
      await interactiveToken({ amr: ['sso'], sso_org: 'org_target' })
    );
    expect(matching).toMatchObject({ kind: 'uts' });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORG_ID,
        amr: ['sso'],
        tokenOrganizationId: ORG_ID,
        ssoOrganizationId: 'org_target',
      }
    );

    const legacy = await admit(await interactiveToken({ amr: ['sso'] }));
    expect(legacy).toMatchObject({ kind: 'uts' });
    expect(mockAdmitsInteractiveOrganizationCredential).toHaveBeenLastCalledWith(
      expect.anything(),
      {
        organizationId: ORG_ID,
        amr: ['sso'],
        tokenOrganizationId: ORG_ID,
      }
    );
  });
});
