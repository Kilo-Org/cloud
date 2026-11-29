const mockVerifierState = jest.fn();
const mockHeaders = jest.fn<Promise<Headers>, []>();

// Only the direct route call below reads `headers()`; tRPC and the REST wrapper pass their request.
jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

// The verifier is real; only its transport is local (`uts-fixture.helper`).
jest.mock('@kilocode/web-shared/lib/user/kilo-api-uts-transport', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/user/kilo-api-uts-transport'
  ),
  kiloApiUserVerifier: () => mockVerifierState(),
}));

// No browser session: the anonymous cases reach NextAuth, which finds none.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: async () => null,
}));

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET as trpcGet } from './route';
import { GET as resourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import { GET as organizationGet } from '@/app/api/organizations/[id]/route';
import { GET as notificationsGet } from '@/app/api/users/notifications/route';
import {
  KILO_API_BEARER_ACCEPT_ENV,
  KILO_API_UTS_SCOPES,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { createKiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
  type UtsFixture,
  type UtsFixtureFeed,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';

let fixture: UtsFixture;
let feed: UtsFixtureFeed;
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

beforeAll(async () => {
  fixture = await createUtsFixture(Object.values(KILO_API_UTS_SCOPES));
});

beforeEach(() => {
  process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts';
  feed = { list: emptyRevocationList(), available: true };
  mockHeaders.mockReset();
  // The shared discovery check reads the request headers again; keep them available to it.
  mockHeaders.mockResolvedValue(new Headers());
  mockVerifierState.mockReset();
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(fixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
});

/** A real `/api/trpc` batch GET through `fetchRequestHandler`. */
function trpcBatch(
  paths: string[],
  token: string | null,
  headers: Record<string, string> = {}
): Promise<Response> {
  const input = Object.fromEntries(paths.map((_path, index) => [String(index), null]));
  const url = new URL(`http://localhost:3000/api/trpc/${paths.join(',')}`);
  url.searchParams.set('batch', '1');
  url.searchParams.set('input', JSON.stringify(input));
  return trpcGet(
    new Request(url, {
      headers: { ...headers, ...(token !== null && { authorization: `Bearer ${token}` }) },
    })
  );
}

/** `httpBatchStreamLink`'s request: the JSONL adapter answers before any procedure settles. */
const JSONL = { 'trpc-accept': 'application/jsonl' };

const METADATA_URL = `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`;

type BatchItem = {
  result?: { data: unknown };
  error?: {
    message?: string;
    data?: {
      code?: string;
      authRequired?: boolean;
      bearerRefusal?: { error: string; scope?: string };
    };
  };
};

describe('/api/trpc with a UTS token', () => {
  test('an approved procedure answers for the token subject', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    expect(JSON.stringify(item?.result?.data)).toContain(user.id);
  });

  test('a batch under two scopes is refused with 403 and the scope challenge', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], token);

    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error?.data?.bearerRefusal)).toEqual([
      { error: 'insufficient_scope' },
      { error: 'insufficient_scope' },
    ]);
  });

  test('an organization-bound token on a personal procedure names org_mismatch', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);

    const response = await trpcBatch(
      ['user.getMe'],
      await fixture.token({ sub: user.id, org: organization.id })
    );

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.message).toBe('Bearer credential refused');
    expect(item?.error?.data?.code).toBe('FORBIDDEN');
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'org_mismatch' });
    expect(item?.error?.data?.authRequired).toBeUndefined();
  });

  test('a token for another scope names the scope the procedure requires', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.notificationsRead,
    });

    const response = await trpcBatch(['user.getMe'], token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('an unreachable feed answers 503 with Retry-After and no sign-out', async () => {
    const user = await insertTestUser();
    feed.available = false;

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.authRequired).toBeUndefined();
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'temporarily_unavailable' });
  });

  test('a JSONL batch keeps the refusal status, Retry-After and no-store', async () => {
    const user = await insertTestUser();
    feed.available = false;

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }), JSONL);

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // A refusal never becomes an AuthContextError, so no client signs out on it. The body's
    // concrete serialization belongs to the adapter, not to this route's metadata.
    expect(await response.text()).not.toContain('"authRequired":true');
  });
});

describe('/api/trpc without any credential', () => {
  test('an opted-in procedure adds the discovery challenge to its 401', async () => {
    const response = await trpcBatch(['user.getMe'], null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.authRequired).toBe(true);
    expect(item?.error?.data?.bearerRefusal).toBeUndefined();
  });

  test('a JSONL batch adds the same challenge', async () => {
    const response = await trpcBatch(['user.getMe'], null, JSONL);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test.each([
    ['the default mode', 'legacy-only', 'user.getMe'],
    ['a procedure that did not opt in', 'legacy-and-uts', 'user.getProfileLinks'],
  ])('%s keeps the 401 without a challenge', async (_label, mode, path) => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;

    const response = await trpcBatch([path], null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('/api/trpc with a legacy token', () => {
  function legacyToken(user: Parameters<typeof generateApiToken>[0]): string {
    return generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  }

  test('a batch under two scopes runs as before while the mode admits legacy', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], legacyToken(user));

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a JSONL batch runs as before without bearer refusal headers', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe'], legacyToken(user), JSONL);

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.text()).toContain(user.id);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('uts-only refuses a batch under two scopes with a typed 401, no sign-out', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], legacyToken(user));

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error?.data?.authRequired)).toEqual([undefined, undefined]);
  });

  test('uts-only leaves a batch of unlisted procedures on the legacy bearer', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['models.preferred'], legacyToken(user));

    expect(response.status).toBe(200);
  });
});

describe('GET /api/users/notifications with a UTS token', () => {
  test('a verified token without an account gets the typed 401, not a re-sign-in notice', async () => {
    const token = await fixture.token({
      sub: crypto.randomUUID(),
      scope: KILO_API_UTS_SCOPES.notificationsRead,
    });

    const request = new NextRequest('http://localhost:3000/api/users/notifications', {
      headers: { authorization: `Bearer ${token}` },
    });
    mockHeaders.mockResolvedValueOnce(request.headers);

    const response = await notificationsGet(request);

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
  });
});

describe('GET /api/users/notifications without any credential', () => {
  function anonymousRequest() {
    const request = new NextRequest('http://localhost:3000/api/users/notifications');
    mockHeaders.mockResolvedValue(request.headers);
    return request;
  }

  test('an opted-in request forwards the discovery challenge, not a re-sign-in notice', async () => {
    const response = await notificationsGet(anonymousRequest());

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await response.json();
    expect(body).not.toHaveProperty('notifications');
  });

  test('the default mode keeps the ordinary re-sign-in notice', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-only';

    const response = await notificationsGet(anonymousRequest());

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    const body: unknown = await response.json();
    expect(body).toEqual({
      notifications: [expect.objectContaining({ id: expect.stringMatching(/^reauthenticate-/) })],
    });
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('GET /api/organizations/[id] through handleTRPCRequest', () => {
  function organizationRequest(id: string, token: string | null) {
    return organizationGet(
      new NextRequest(`http://localhost:3000/api/organizations/${id}`, {
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id }) }
    );
  }

  test('a request without any credential gets the discovery challenge', async () => {
    const response = await organizationRequest(crypto.randomUUID(), null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a member token bound to the organization reads it with organizations.read', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: organization.id,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(200);
  });

  test('a personal token is refused on the org-scoped route even for a member', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a legacy token keeps its membership check on the org-scoped route', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('an unreachable feed answers 503 with Retry-After unchanged', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    feed.available = false;
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: organization.id,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('a token bound to another organization gets 403', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: crypto.randomUUID(),
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(403);
  });
});

describe('Kilo API protected-resource metadata', () => {
  test('advertises only this verifier issuer, canonical resource and eligible scopes', async () => {
    const response = await resourceMetadata();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: UTS_FIXTURE_RESOURCE,
      authorization_servers: [UTS_FIXTURE_ISSUER],
      scopes_supported: Object.values(KILO_API_UTS_SCOPES),
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo API',
    });
  });

  test.each(['legacy-only', 'disabled', 'unknown'])(
    'mode %s does not publish metadata',
    async mode => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;

      const response = await resourceMetadata();

      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockVerifierState).not.toHaveBeenCalled();
    }
  );

  test('does not publish metadata for an unavailable verifier configuration', async () => {
    mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'fixture configuration' });

    expect((await resourceMetadata()).status).toBe(404);
  });
});
