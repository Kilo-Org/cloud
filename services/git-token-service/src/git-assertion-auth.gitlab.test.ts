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
  signGitUserAssertion,
  type GitTokenRoute,
} from '@kilocode/worker-utils/git-token-assertion';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { admitGitAssertion, gitServiceReceiver, type GitAssertionEnv } from './git-assertion-auth';
import {
  createEd25519KeyPair,
  signStsTestToken,
  stsTestJwks,
  type Ed25519TestKeyPair,
} from './sts-test-fixture';

const PATH = '/internal/gitlab/credentials';
const ROUTE = STS_GIT_TOKEN_SERVICE_ROUTES[PATH];
const ORIGIN = 'https://git-token-service.test';
const GRANT_ID = '0b6b2a43-4e55-4d9a-9d5e-9a0f4c7a1d11';
const ORG_ID = '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f';
const SCOPE = 'git-token-service:gitlab.credentials.read';

let stsKey: Ed25519TestKeyPair;
let stsJwks: { keys: Record<string, unknown>[] };
let webSigningKey: Awaited<ReturnType<typeof readGitAssertionSigningKey>>;
let webPublicJwk: Record<string, unknown>;
let uts: UtsFixture;

beforeAll(async () => {
  stsKey = await createEd25519KeyPair();
  stsJwks = stsTestJwks(stsKey.publicJwk, 'sts-test-key');
  uts = await createUtsFixture('development');

  const webKey = await createEd25519KeyPair();
  webPublicJwk = { ...webKey.publicJwk, kid: 'web-test-key' };
  webSigningKey = await readGitAssertionSigningKey(
    JSON.stringify({ ...webKey.privateJwk, kid: 'web-test-key' })
  );
});

beforeEach(async () => {
  await uts.setRevokedSessions([]);
  uts.setAvailable(true);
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

function stsToken(): Promise<string> {
  return signStsTestToken({
    privateKey: stsKey.pair.privateKey,
    kid: 'sts-test-key',
    audience: ROUTE.audience,
    scope: ROUTE.scope,
  });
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

async function webAssertion(fallback?: 'unenrolled'): Promise<string> {
  return signGitUserAssertion(
    webSigningKey,
    { kiloUserId: 'user-1' },
    { route: PATH, environment: 'development', ...(fallback === undefined ? {} : { fallback }) },
    new Uint8Array(new TextEncoder().encode(WEB_BODY))
  );
}

function observedFeed() {
  let calls = 0;
  const feed: typeof uts.feed = {
    head: (options, auth) => {
      calls++;
      return uts.feed.head(options, auth);
    },
    list: (listHash, auth) => {
      calls++;
      return uts.feed.list(listHash, auth);
    },
    bootstrap: (options, auth) => {
      calls++;
      return uts.feed.bootstrap(options, auth);
    },
    jwks: (options, auth) => {
      calls++;
      return uts.feed.jwks(options, auth);
    },
  };
  return { feed, calls: () => calls };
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
  });

  it('refuses a fallback assertion replayed on the canonical route', async () => {
    const admission = await admitWeb(PATH, await webAssertion('unenrolled'));
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });

  it('admits a fallback assertion on the prefixed fallback route', async () => {
    const admission = await admitWeb(FALLBACK_PATH, await webAssertion('unenrolled'), true);
    expect(admission).toMatchObject({ kind: 'sts', actor: { kiloUserId: 'user-1' } });
  });

  it('refuses a canonical assertion replayed on the prefixed fallback route', async () => {
    const admission = await admitWeb(FALLBACK_PATH, await webAssertion(), true);
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response.status).toBe(401);
  });
});

describe('concurrent STS and UTS verification', () => {
  function requestWith(assertion: string, stsAuthorization = true) {
    return new Request(`${ORIGIN}${PATH}`, {
      method: 'POST',
      headers: {
        ...(stsAuthorization
          ? { [INTERNAL_SERVICE_AUTHORIZATION_HEADER]: 'Bearer synthetic-sts-token' }
          : {}),
        [GIT_TOKEN_USER_ASSERTION_HEADER]: assertion,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        credential: 'project-exact',
        integrationId: GRANT_ID,
        projectId: '42',
      }),
    });
  }

  it('starts UTS verification while STS admission is still pending', async () => {
    const observed = observedFeed();
    let releaseSts!: () => void;
    const sts = vi.spyOn(gitServiceReceiver, 'admitSts').mockImplementation(
      (_request, _env, _route, options) =>
        new Promise<Response | null>(resolve => {
          releaseSts = () => {
            options.onStsVerified?.('web');
            resolve(null);
          };
        })
    );
    const pending = admitGitAssertion(
      requestWith(await workflowToken()),
      { ...env(), UTS_FEED: observed.feed },
      PATH
    );
    await vi.waitFor(() => expect(observed.calls()).toBeGreaterThan(0), { timeout: 2_000 });
    releaseSts();
    await expect(pending).resolves.toMatchObject({ kind: 'uts', grantId: GRANT_ID });
    expect(sts).toHaveBeenCalledOnce();
  });

  it('keeps an STS refusal ahead of the speculative UTS decision', async () => {
    const observed = observedFeed();
    const stsRefusal = Response.json({ error: 'sts_refused' }, { status: 403 });
    let releaseSts!: () => void;
    vi.spyOn(gitServiceReceiver, 'admitSts').mockImplementation(
      () =>
        new Promise<Response | null>(resolve => {
          releaseSts = () => resolve(stsRefusal);
        })
    );
    const pending = admitGitAssertion(
      requestWith(await workflowToken()),
      { ...env(), UTS_FEED: observed.feed },
      PATH
    );
    await vi.waitFor(() => expect(observed.calls()).toBeGreaterThan(0), { timeout: 2_000 });
    releaseSts();
    const admission = await pending;
    expect(admission.kind).toBe('refused');
    if (admission.kind === 'refused') expect(admission.response).toBe(stsRefusal);
  });

  it('does not start UTS verification without an STS authorization header', async () => {
    const observed = observedFeed();
    vi.spyOn(gitServiceReceiver, 'admitSts').mockResolvedValue(
      Response.json({ error: 'unauthorized' }, { status: 401 })
    );
    const admission = await admitGitAssertion(
      requestWith(await workflowToken(), false),
      { ...env(), WORKER_ENV: 'production', UTS_FEED: observed.feed },
      PATH
    );
    expect(admission).toMatchObject({ kind: 'refused' });
    expect(observed.calls()).toBe(0);
  });

  it('does not start UTS verification for an unknown route', async () => {
    const observed = observedFeed();
    vi.spyOn(gitServiceReceiver, 'admitSts').mockImplementation(
      async (_request, _env, _route, options) => {
        options.onStsVerified?.('web');
        return null;
      }
    );
    const admission = await admitGitAssertion(
      requestWith(await workflowToken()),
      { ...env(), UTS_FEED: observed.feed },
      FALLBACK_PATH as GitTokenRoute
    );
    expect(admission).toMatchObject({ kind: 'refused' });
    expect(observed.calls()).toBe(0);
  });
});
