import { STS_GIT_TOKEN_SERVICE_ROUTES, STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  createUtsFixture,
  FIXTURE_REVOKED_SESSION,
  type FixtureClaims,
  type UtsFixture,
} from '@kilocode/worker-uts-auth/testing';
import {
  GIT_TOKEN_USER_ASSERTION_HEADER,
  INTERNAL_SERVICE_AUTHORIZATION_HEADER,
} from '@kilocode/worker-utils/internal-auth-observation';
import {
  readGitAssertionSigningKey,
  readGitAssertionVerifyingKeys,
  signGitUserAssertion,
  verifyGitUserAssertion,
} from '@kilocode/worker-utils/git-token-assertion';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { admitGitAssertion, type GitAssertionEnv } from './git-assertion-auth';

const PATH = '/internal/gitlab/credentials';
const ORIGIN = 'https://git-token-service.test';
const GRANT_ID = '0b6b2a43-4e55-4d9a-9d5e-9a0f4c7a1d11';
const ORG_ID = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
const SCOPE = 'git-token-service:gitlab.credentials.read';

let stsKey: CryptoKey;
let stsKid: string;
let stsJwks: { keys: Record<string, unknown>[] };
let webSigningKey: Awaited<ReturnType<typeof readGitAssertionSigningKey>>;
let webPublicJwk: Record<string, unknown>;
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

  const webPair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!('privateKey' in webPair)) throw new Error('no web key pair');
  const webPrivate = await crypto.subtle.exportKey('jwk', webPair.privateKey);
  if (
    webPrivate instanceof ArrayBuffer ||
    typeof webPrivate.x !== 'string' ||
    typeof webPrivate.d !== 'string'
  ) {
    throw new Error('no web private key');
  }
  webPublicJwk = { kty: 'OKP', crv: 'Ed25519', kid: 'web-test-key', x: webPrivate.x };
  webSigningKey = await readGitAssertionSigningKey(
    JSON.stringify({ ...webPublicJwk, d: webPrivate.d })
  );
});

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${STS_ISSUERS.development}/.well-known/jwks.json`) return Response.json(stsJwks);
      return new Response(null, { status: 404 });
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stsToken(path: keyof typeof STS_GIT_TOKEN_SERVICE_ROUTES = PATH): Promise<string> {
  const route = STS_GIT_TOKEN_SERVICE_ROUTES[path];
  const now = Math.floor(Date.now() / 1000);
  const encode = (part: object) => b64url(new TextEncoder().encode(JSON.stringify(part)));
  const input = `${encode({ typ: 'at+jwt', kid: stsKid, alg: 'EdDSA' })}.${encode({
    iss: STS_ISSUERS.development,
    exp: now + 300,
    aud: route.audience,
    sub: 'service:web',
    client_id: 'web',
    iat: now,
    jti: crypto.randomUUID(),
    scope: route.scope,
    req: 'web',
    env: 'development',
  })}`;
  const signature = await crypto.subtle.sign('Ed25519', stsKey, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(signature))}`;
}

/** A workflow token as UTS mints it from a `git-forge` grant held for the `web` workload. */
function workflowToken(overrides: Partial<FixtureClaims> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return uts.mint({
    aud: 'git-token-service',
    scope: SCOPE,
    sub: 'user-1',
    client_id: 'kilo-web',
    sid: GRANT_ID,
    act: { sub: 'web' },
    req: 'web',
    workflow_grant: true,
    iat: now,
    exp: now + 300,
    ...overrides,
  });
}

function env(): GitAssertionEnv {
  return {
    STS_ENVIRONMENT: 'development',
    STS_RESOURCE_ORIGIN: ORIGIN,
    WORKER_ENV: 'development',
    UTS_FEED: uts.feed,
    GIT_TOKEN_SERVICE_WEB_ASSERTION_JWKS: JSON.stringify({ keys: [webPublicJwk] }),
  };
}

async function admit(assertion: string) {
  const request = new Request(`${ORIGIN}${PATH}`, {
    method: 'POST',
    headers: {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken()}`,
      [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ credential: 'project-exact', integrationId: GRANT_ID, projectId: '42' }),
  });
  return admitGitAssertion(request, env(), PATH);
}

const FALLBACK_PATH = '/internal/unenrolled/gitlab/credentials';
const WEB_BODY = JSON.stringify({
  credential: 'project-exact',
  integrationId: GRANT_ID,
  projectId: '42',
});

async function webAssertion(
  binding: { fallback?: 'unenrolled'; enrollment?: true } = {}
): Promise<string> {
  return signGitUserAssertion(
    webSigningKey,
    { kiloUserId: 'user-1' },
    { route: PATH, environment: 'development', ...binding },
    new Uint8Array(new TextEncoder().encode(WEB_BODY))
  );
}

async function admitWeb(path: string, assertion: string, unenrolledFallback = false) {
  const request = new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: {
      [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: `Bearer ${await stsToken()}`,
      [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
      'content-type': 'application/json',
    },
    body: WEB_BODY,
  });
  return admitGitAssertion(request, env(), PATH, undefined, { unenrolledFallback });
}

describe('GitLab credential reads with a git-forge workflow token', () => {
  it('admits the workflow token with its grant, subject and tenant', async () => {
    const admission = await admit(await workflowToken({ org: ORG_ID }));
    expect(admission).toMatchObject({
      kind: 'uts',
      actor: { kiloUserId: 'user-1', organizationId: ORG_ID },
      grantId: GRANT_ID,
    });
  });

  it('admits a personal workflow token without an organization', async () => {
    const admission = await admit(await workflowToken());
    expect(admission).toMatchObject({ kind: 'uts', actor: { kiloUserId: 'user-1' } });
    expect(admission.kind === 'uts' && admission.actor.organizationId).toBeUndefined();
  });

  it.each<[string, Partial<FixtureClaims>]>([
    ['a revoked grant', { sid: FIXTURE_REVOKED_SESSION }],
    ['another scope', { scope: 'git-token-service:github-user-authorizations.disconnect' }],
    ['another audience', { aud: 'kilo-api' }],
    [
      'another requesting workload',
      { act: { sub: 'security-auto-analysis' }, req: 'security-auto-analysis' },
    ],
    [
      'a token that is not from a workflow grant',
      { act: undefined, req: undefined, workflow_grant: undefined },
    ],
    ['a missing grant', { sid: undefined }],
    ['a token minted for another client', { client_id: 'kilo-cli' }],
  ])('refuses %s', async (_name, overrides) => {
    const admission = await admit(await workflowToken(overrides));
    expect(admission.kind).toBe('refused');
  });

  it('refuses a token signed by a key UTS does not publish', async () => {
    const now = Math.floor(Date.now() / 1000);
    const forged = await uts.mintWithUnknownKey({
      aud: 'git-token-service',
      scope: SCOPE,
      sub: 'user-1',
      client_id: 'kilo-web',
      sid: GRANT_ID,
      act: { sub: 'web' },
      req: 'web',
      workflow_grant: true,
      iat: now,
      exp: now + 300,
    });
    expect((await admit(forged)).kind).toBe('refused');
  });

  it('refuses revoked or unavailable fresh authority despite having a warm feed', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 1000);
    const bearer = await workflowToken();
    expect((await admit(bearer)).kind).toBe('uts');
    await uts.setRevokedSessions([GRANT_ID]);
    // The feed rejects a changed list with the same signed second as its previous head.
    clock.mockReturnValue(now + 2000);
    const revoked = await admit(bearer);
    expect(revoked.kind).toBe('refused');
    if (revoked.kind === 'refused') expect(revoked.response.status).toBe(401);

    const otherBearer = await workflowToken({ sid: crypto.randomUUID() });
    expect((await admit(otherBearer)).kind).toBe('uts');
    uts.setAvailable(false);
    const unavailable = await admit(otherBearer);
    expect(unavailable.kind).toBe('refused');
    if (unavailable.kind === 'refused') expect(unavailable.response.status).toBe(503);
  });
});

describe('web assertion route-family binding', () => {
  it('admits a canonical assertion on the canonical route', async () => {
    const admission = await admitWeb(PATH, await webAssertion());
    expect(admission).toMatchObject({ kind: 'sts', actor: { kiloUserId: 'user-1' } });
    expect(admission).not.toHaveProperty('enrollment');
  });

  it('verifies a canonical assertion without an enrollment field', async () => {
    const keys = await readGitAssertionVerifyingKeys(JSON.stringify({ keys: [webPublicJwk] }));
    const proof = await verifyGitUserAssertion(await webAssertion(), keys, {
      route: PATH,
      environment: 'development',
    });
    expect(proof).toMatchObject({ actor: { kiloUserId: 'user-1' } });
    expect(proof).not.toHaveProperty('enrollment');
  });

  it('admits a signed enrollment assertion on the canonical route', async () => {
    const admission = await admitWeb(PATH, await webAssertion({ enrollment: true }));
    expect(admission).toMatchObject({
      kind: 'sts',
      actor: { kiloUserId: 'user-1' },
      enrollment: true,
    });
  });

  it('refuses a fallback assertion replayed on the canonical route', async () => {
    const admission = await admitWeb(PATH, await webAssertion({ fallback: 'unenrolled' }));
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });

  it('admits a fallback assertion on the prefixed fallback route', async () => {
    const admission = await admitWeb(
      FALLBACK_PATH,
      await webAssertion({ fallback: 'unenrolled' }),
      true
    );
    expect(admission).toMatchObject({ kind: 'sts', actor: { kiloUserId: 'user-1' } });
  });

  it('refuses a canonical assertion replayed on the prefixed fallback route', async () => {
    const admission = await admitWeb(FALLBACK_PATH, await webAssertion(), true);
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });

  it('refuses an enrollment assertion replayed on the prefixed fallback route', async () => {
    const admission = await admitWeb(FALLBACK_PATH, await webAssertion({ enrollment: true }), true);
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });

  it('refuses an assertion carrying both fallback and enrollment claims', async () => {
    const admission = await admitWeb(
      FALLBACK_PATH,
      await webAssertion({ fallback: 'unenrolled', enrollment: true }),
      true
    );
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });

  it('refuses an enrollment assertion on another route', async () => {
    const path = '/internal/bitbucket/workspace-access-token';
    const assertion = await signGitUserAssertion(
      webSigningKey,
      { kiloUserId: 'user-1' },
      { route: path, environment: 'development', enrollment: true },
      new Uint8Array(new TextEncoder().encode(WEB_BODY))
    );
    const keys = await readGitAssertionVerifyingKeys(JSON.stringify({ keys: [webPublicJwk] }));
    await expect(
      verifyGitUserAssertion(assertion, keys, { route: path, environment: 'development' })
    ).rejects.toThrow('Invalid Git assertion binding');
    const token = await stsToken(path);
    const authorization = ['Bearer', token].join(' ');
    const request = new Request(`${ORIGIN}${path}`, {
      method: 'POST',
      headers: {
        [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: authorization,
        [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
        'content-type': 'application/json',
      },
      body: WEB_BODY,
    });
    const admission = await admitGitAssertion(request, env(), path);
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });
});
