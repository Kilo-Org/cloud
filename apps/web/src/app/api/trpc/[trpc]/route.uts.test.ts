const mockVerifierState = jest.fn();
const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn<Promise<unknown>, []>();
const mockBrowserSessionSetup = jest.fn();
const mockReadBrowserSession = jest.fn();
const mockSsoDecision = jest.fn();
const mockSetTag = jest.fn();
const mockOrgPendingRead = jest.fn();
/** Account ids whose read runs a real query that fails in the database. */
const mockFailingAccountReads = new Set<string>();
let mockReplicaSelect: typeof db.select | undefined;

jest.mock('@/lib/cloud-agent-next/org-pending-interactions', () => ({
  queryOrgPendingInteractions: (...args: unknown[]) => mockOrgPendingRead(...args),
}));

// The direct route calls below, and the UTS browser-session cookie read, use `headers()`; tRPC and
// the REST wrapper otherwise pass their request.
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

// No browser session unless a case sets one: the anonymous cases reach NextAuth, which finds none.
jest.mock('next-auth', () => ({
  __esModule: true,
  ...jest.requireActual<Record<string, unknown>>('next-auth'),
  getServerSession: () => mockGetServerSession(),
}));

// Reached only by the cases that turn UTS browser sessions on and send their cookie.
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  readBrowserSession: (...args: unknown[]) => mockReadBrowserSession(...args),
  browserSessionSsoDecision: (...args: unknown[]) => mockSsoDecision(...args),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<Record<string, unknown>>('@sentry/nextjs'),
  setTag: (...args: unknown[]) => mockSetTag(...args),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => {
  const actual = jest.requireActual<typeof WebDb>('@kilocode/web-shared/lib/drizzle');
  return {
    ...actual,
    readDb: new Proxy(actual.readDb, {
      get(target, property) {
        if (property === 'select' && mockReplicaSelect !== undefined) return mockReplicaSelect;
        return Reflect.get(target, property, target);
      },
    }),
  };
});

// The account read is real. For a listed id it adds a condition the database rejects, so the
// failure is Drizzle's own query error, carrying the SQL and its parameters (the account id).
jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => {
  const actual = jest.requireActual<typeof FindUserById>(
    '@kilocode/web-shared/lib/user/find-user-by-id'
  );
  const { and, eq, sql } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  const { kilocode_users } = jest.requireActual<typeof DbSchema>('@kilocode/db/schema');
  return {
    ...actual,
    findUserById: (...args: Parameters<typeof actual.findUserById>) => {
      const [userId, fromDb] = args;
      if (!mockFailingAccountReads.has(userId) || fromDb === undefined) {
        return actual.findUserById(...args);
      }
      return fromDb.query.kilocode_users.findFirst({
        where: and(eq(kilocode_users.id, userId), sql`no_such_column = 1`),
      });
    },
  };
});

import { afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET as trpcGet, POST as trpcPost } from './route';
import { GET as resourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import { GET as organizationGet } from '@/app/api/organizations/[id]/route';
import { GET as notificationsGet } from '@/app/api/users/notifications/route';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
} from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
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
  type UtsFixtureScopePolicy,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { KILO_EXTENSION_CLIENT_ID, utsScopeEntry } from '@kilocode/uts-contracts';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { organization_memberships, type User } from '@kilocode/db/schema';
import type * as DbSchema from '@kilocode/db/schema';
import type * as DrizzleOrm from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as WebDb from '@kilocode/web-shared/lib/drizzle';
import {
  directOrganizationMembershipCondition,
  hasEffectiveOrganizationAccess,
} from '@kilocode/worker-utils/organization-membership';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';

let fixture: UtsFixture;
let policyFixture: UtsFixture;
let feed: UtsFixtureFeed;
const originalMode = process.env[KILO_API_BEARER_ACCEPT_ENV];

/** The real registry entry, so its session and client policy is enforced as in production. */
const registeredPolicy: UtsFixtureScopePolicy = (audience, scope) => {
  const entry = utsScopeEntry(scope);
  return entry !== null && entry.audience === audience
    ? {
        requiresSession: entry.requiresSession,
        patEligible: entry.patEligible,
      }
    : null;
};

beforeAll(async () => {
  const scopes = [
    ...Object.values(KILO_API_UTS_SCOPES),
    KILO_API_MCP_READ_SCOPE,
    KILO_API_MCP_CALL_SCOPE,
    KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  ];
  fixture = await createUtsFixture(scopes);
  policyFixture = await createUtsFixture(scopes, registeredPolicy);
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
  mockGetServerSession.mockReset();
  mockGetServerSession.mockResolvedValue(null);
  mockBrowserSessionSetup.mockReset();
  mockReadBrowserSession.mockReset();
  mockSsoDecision.mockReset();
  mockSetTag.mockReset();
  mockFailingAccountReads.clear();
});

afterEach(() => {
  if (originalMode === undefined) delete process.env[KILO_API_BEARER_ACCEPT_ENV];
  else process.env[KILO_API_BEARER_ACCEPT_ENV] = originalMode;
  delete process.env.UTS_BROWSER_SESSIONS;
});

/** A real `/api/trpc` batch GET through `fetchRequestHandler`. */
function trpcBatch(
  paths: string[],
  token: string | null,
  headers: Record<string, string> = {},
  inputs: Record<number, unknown> = {}
): Promise<Response> {
  const input = Object.fromEntries(
    paths.map((_path, index) => [String(index), inputs[index] ?? null])
  );
  const url = new URL(`http://localhost:3000/api/trpc/${paths.join(',')}`);
  url.searchParams.set('batch', '1');
  url.searchParams.set('input', JSON.stringify(input));
  return trpcGet(
    new Request(url, {
      headers: { ...headers, ...(token !== null && { authorization: `Bearer ${token}` }) },
    })
  );
}

/** A real batched POST, for procedures that take input; `inputs` aligns with `paths`. */
function trpcPostBatch(
  paths: string[],
  inputs: unknown[],
  token: string | null
): Promise<Response> {
  const url = new URL(`http://localhost:3000/api/trpc/${paths.join(',')}`);
  url.searchParams.set('batch', '1');
  const body = JSON.stringify(
    Object.fromEntries(paths.map((_path, index) => [String(index), inputs[index]]))
  );
  return trpcPost(
    new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      body,
    })
  );
}

/** Verify the next requests against the real registry policy instead of the permissive fixture. */
function useRegisteredPolicy(): void {
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(policyFixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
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
      httpStatus?: number;
      accountBlocked?: boolean;
      bearerRefusal?: { error: string; scope?: string };
    };
  };
};

describe('organization pending interactions with a scoped bearer', () => {
  const path = 'organizations.cloudAgentNext.getPendingInteractions';
  const responseData = { questions: [{ id: 'question' }], permissions: [] };
  const mobile = {
    scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
    client_id: 'kilo-mobile',
  };
  const mcp = {
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    client_id: 'https://mcp-client.example.com/client.json',
    act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
    req: UTS_TOKEN_EXCHANGE_ACTOR,
  };

  test.each([
    ['mobile user', mobile, 'true', 200],
    ['MCP delegate', mcp, 'true', 200],
    ['unrelated delegate', { ...mcp, act: { sub: 'other-workload' } }, 'true', 403],
    ['disabled organization read', mobile, undefined, 401],
  ] as const)(
    'admits only the exact organization pending read for %s',
    async (_label, claims, enabled, status) => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
        UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT: enabled,
      });
      mockOrgPendingRead.mockReset().mockResolvedValue(responseData);
      try {
        const user = await insertTestUser();
        const organization = await createTestOrganization(
          `pending-${crypto.randomUUID()}`,
          user.id,
          0
        );
        const input = {
          organizationId: organization.id,
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
        };
        const now = Math.floor(Date.now() / 1000);
        const bearer = await fixture.token({
          ...claims,
          sub: user.id,
          org: organization.id,
          sid: crypto.randomUUID(),
          iat: now,
          exp: now + 240,
        });
        const params = new URLSearchParams({ input: JSON.stringify(input) });
        const response = await trpcGet(
          new Request(`http://localhost:3000/api/trpc/${path}?${params.toString()}`, {
            headers: { authorization: `Bearer ${bearer}` },
          })
        );
        expect(response.status).toBe(status);
        if (status === 200) {
          await expect(response.json()).resolves.toEqual({ result: { data: responseData } });
        } else {
          expect(mockOrgPendingRead).not.toHaveBeenCalled();
        }
      } finally {
        env.restore();
      }
    }
  );
});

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

describe('/api/trpc with an MCP exchange token', () => {
  const paths = ['models.preferred', 'models.providerNames'];

  function mcpToken(user: User, claims: Record<string, unknown> = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return fixture.token({
      sub: user.id,
      client_id: 'https://mcp-client.example.com/client.json',
      scope: KILO_API_MCP_READ_SCOPE,
      act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
      req: UTS_TOKEN_EXCHANGE_ACTOR,
      sid: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      ...claims,
    });
  }

  function query(path: string, token: string, organizationId?: string) {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (organizationId !== undefined) headers.set(ORGANIZATION_ID_HEADER, organizationId);
    return trpcGet(new Request(`http://localhost:3000/api/trpc/${path}`, { headers }));
  }

  test.each(paths)('%s answers the MCP actor on a no-input GET', async path => {
    const response = await query(path, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: expect.any(Array) } });
  });

  test.each([
    ['models.list', 403],
    ['user.getMe', 403],
  ])('%s refuses the MCP token', async (path, status) => {
    const response = await query(path, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(status);
    await expect(response.json()).resolves.toHaveProperty('error');
  });

  test('batching alongside an allowed read does not grant another procedure access', async () => {
    const response = await trpcBatch(
      ['models.preferred', 'models.list'],
      await mcpToken(await insertTestUser())
    );

    expect(response.status).toBe(403);
  });

  test.each([
    ['another actor', { act: { sub: 'another-workload' } }],
    [
      'a nested actor',
      { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, act: { sub: 'another-workload' } } },
    ],
    [
      'an unregistered actor client',
      { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, client_id: 'other' } },
    ],
    ['no actor', { act: undefined }],
    ['another requester', { req: 'another-workload' }],
    ['another audience', { aud: 'kilo-mcp' }],
  ])('refuses %s', async (_label, claims) => {
    const response = await query(
      'models.preferred',
      await mcpToken(await insertTestUser(), claims)
    );

    expect(response.status).toBe(403);
  });

  test('refuses a missing or revoked session and a subject revoked by the feed cutoff', async () => {
    const user = await insertTestUser();
    const sid = crypto.randomUUID();
    feed.list.revoked_sids.push(sid);
    const cutoffSubject = await insertTestUser();
    const cutoff = Math.floor(Date.now() / 1000);
    feed.list.revoked_before[cutoffSubject.id] = cutoff;

    for (const token of await Promise.all([
      mcpToken(user, { sid: undefined }),
      mcpToken(user, { sid }),
      mcpToken(cutoffSubject, { iat: cutoff }),
    ])) {
      expect((await query('models.preferred', token)).status).toBe(401);
    }
  });

  test('uses only the signed org and still requires membership', async () => {
    const user = await insertTestUser();
    const outsider = await insertTestUser();
    const org = await createTestOrganization(`mcp-${crypto.randomUUID()}`, user.id, 0);
    const bound = await mcpToken(user, { org: org.id });

    expect((await query('models.preferred', bound, org.id)).status).toBe(200);
    expect((await query('models.preferred', bound, crypto.randomUUID())).status).toBe(403);
    expect((await query('models.preferred', await mcpToken(user), org.id)).status).toBe(403);
    const denied = await query(
      'models.preferred',
      await mcpToken(outsider, { org: org.id }),
      org.id
    );
    expect(denied.status).toBe(403);
  });

  test('a committed membership removal refuses the next request despite replica lag', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization(`mcp-${crypto.randomUUID()}`, user.id, 0);
    const token = await mcpToken(user, { org: org.id });
    const membership = { organizationId: org.id, kiloUserId: user.id };

    expect((await query('models.preferred', token, org.id)).status).toBe(200);
    await db.transaction(
      async replica => {
        expect(await hasEffectiveOrganizationAccess(replica, membership)).toBe(true);
        await db
          .delete(organization_memberships)
          .where(directOrganizationMembershipCondition(membership));
        expect(await hasEffectiveOrganizationAccess(replica, membership)).toBe(true);
        mockReplicaSelect = replica.select.bind(replica);
        try {
          const response = await query('models.preferred', token, org.id);
          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toMatchObject({
            error: { data: { bearerRefusal: { error: 'access_denied' } } },
          });
        } finally {
          mockReplicaSelect = undefined;
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  });

  test('default mode refuses the exchange token and preserves legacy response bytes in additive mode', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const legacy = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    delete process.env[KILO_API_BEARER_ACCEPT_ENV];
    expect((await query('models.preferred', await mcpToken(user))).status).toBe(401);
    const before = await Promise.all(paths.map(path => query(path, legacy)));
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-and-uts-additive';
    const after = await Promise.all(paths.map(path => query(path, legacy)));

    expect(before.map(response => response.status)).toEqual([200, 200]);
    expect(after.map(response => response.status)).toEqual([200, 200]);
    expect(await Promise.all(after.map(response => response.text()))).toEqual(
      await Promise.all(before.map(response => response.text()))
    );
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('/api/trpc with an MCP invoke token', () => {
  function invokeToken(user: User, target: string, claims: Record<string, unknown> = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return fixture.token({
      sub: user.id,
      client_id: 'https://mcp-client.example.com/client.json',
      scope: KILO_API_MCP_CALL_SCOPE,
      act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
      req: UTS_TOKEN_EXCHANGE_ACTOR,
      target,
      sid: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      ...claims,
    });
  }

  function getSingle(path: string, token: string, organizationId?: string) {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (organizationId !== undefined) headers.set(ORGANIZATION_ID_HEADER, organizationId);
    return trpcGet(new Request(`http://localhost:3000/api/trpc/${path}`, { headers }));
  }

  function postSingle(
    path: string,
    input: unknown,
    token: string,
    headers: Record<string, string> = {}
  ) {
    return trpcPost(
      new Request(`http://localhost:3000/api/trpc/${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          ...headers,
        },
        body: JSON.stringify(input),
      })
    );
  }

  test('one ordinary query answers its signed target', async () => {
    const user = await insertTestUser();
    const response = await getSingle('user.getMe', await invokeToken(user, 'user.getMe'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: { id: user.id } } });
  });

  test('one ordinary mutation answers its signed target', async () => {
    const user = await insertTestUser();
    const response = await postSingle(
      'agentProfiles.create',
      { name: `invoke-${crypto.randomUUID()}` },
      await invokeToken(user, 'agentProfiles.create')
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toHaveProperty('result');
  });

  test('a token for another target is refused before the procedure runs', async () => {
    const response = await getSingle(
      'models.list',
      await invokeToken(await insertTestUser(), 'models.providerNames')
    );

    expect(response.status).toBe(403);
  });

  test('a one-entry batch is refused even with a matching target', async () => {
    const response = await trpcBatch(
      ['models.list'],
      await invokeToken(await insertTestUser(), 'models.list')
    );

    expect(response.status).toBe(401);
  });

  test('a method override is refused even with a matching target', async () => {
    const response = await postSingle(
      'models.list',
      {},
      await invokeToken(await insertTestUser(), 'models.list'),
      { 'x-http-method-override': 'GET' }
    );

    expect(response.status).toBe(401);
  });

  test.each([
    'debug.badInputError',
    'kiloChat.getToken',
    'organizations.seatPurchases',
    'user.getAutocompleteMetrics',
    'user.getNotificationHistory',
  ])('a matching target cannot authorize unconsented %s', async path => {
    const response = await getSingle(path, await invokeToken(await insertTestUser(), path));
    expect(response.status).toBe(401);
  });

  test('a temporary account-check failure returns a typed refusal without dispatching the mutation', async () => {
    const user = await insertTestUser();
    mockFailingAccountReads.add(user.id);
    const response = await postSingle(
      'agentProfiles.create',
      { name: 'Not dispatched' },
      await invokeToken(user, 'agentProfiles.create')
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    await expect(response.json()).resolves.toMatchObject({
      error: { data: { bearerRefusal: { error: 'temporarily_unavailable' } } },
    });
  });

  test('an org-bound token refuses a procedure input naming another organization', async () => {
    const user = await insertTestUser();
    const bound = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const other = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const response = await postSingle(
      'agentProfiles.create',
      { name: `invoke-${crypto.randomUUID()}`, organizationId: other.id },
      await invokeToken(user, 'agentProfiles.create', { org: bound.id }),
      { [ORGANIZATION_ID_HEADER]: bound.id }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { data: { bearerRefusal: { error: 'org_mismatch' } } },
    });
  });

  test('an org-bound mutation cannot omit its tenant and a personal token cannot select one', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const path = 'agentProfiles.create';
    const name = `invoke-${crypto.randomUUID()}`;
    const orgToken = await invokeToken(user, path, { org });
    const personalToken = await invokeToken(user, path);
    expect((await postSingle(path, { name }, orgToken)).status).toBe(403);
    expect((await postSingle(path, { name, organizationId: org }, personalToken)).status).toBe(403);
    expect((await postSingle(path, { name, organizationId: org }, orgToken)).status).toBe(200);
    expect(
      (await getSingle('user.getMe', await invokeToken(user, 'user.getMe', { org }))).status
    ).toBe(403);
  });
});

describe('/api/trpc with a UTS token on the Chat model preferences', () => {
  const MODEL = 'anthropic/claude-sonnet-4';

  function callModelPreferences(path: string, input: unknown, token: string): Promise<Response> {
    // None of these procedures takes `null`: an omitted input is what a missing argument sends.
    return trpcPostBatch([path], [input ?? undefined], token);
  }

  test.each([
    ['modelPreferences.get', null, KILO_API_UTS_SCOPES.modelPreferencesRead],
    [
      'modelPreferences.setLastSelected',
      { model: MODEL },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
    ['modelPreferences.clearLastSelected', null, KILO_API_UTS_SCOPES.modelPreferencesWrite],
    ['modelPreferences.addFavorite', { model: MODEL }, KILO_API_UTS_SCOPES.modelPreferencesWrite],
    [
      'modelPreferences.removeFavorite',
      { model: MODEL },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
    [
      'modelPreferences.setFavorites',
      { models: [MODEL] },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
  ] as const)('%s accepts a token carrying its scope', async (path, input, scope) => {
    const user = await insertTestUser();

    const response = await callModelPreferences(
      path,
      input,
      await fixture.token({ sub: user.id, scope, client_id: KILO_EXTENSION_CLIENT_ID })
    );

    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.result).toBeDefined();
    expect(item?.error).toBeUndefined();
  });

  test('refuses a token for another scope on the read and on a write', async () => {
    const user = await insertTestUser();

    const readResponse = await trpcBatch(
      ['modelPreferences.get'],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    );
    expect(readResponse.status).toBe(403);
    const [readItem] = (await readResponse.json()) as BatchItem[];
    expect(readItem?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
    });

    const writeResponse = await trpcPostBatch(
      ['modelPreferences.addFavorite'],
      [{ model: MODEL }],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelPreferencesRead })
    );
    expect(writeResponse.status).toBe(403);
    const [writeItem] = (await writeResponse.json()) as BatchItem[];
    expect(writeItem?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    });
  });

  test('refuses a batch that mixes the model preference read with another scope', async () => {
    const user = await insertTestUser();

    // A read and a write cannot share one HTTP batch, so the read/write pairing is covered by
    // `kiloApiUtsProcedurePolicy`; this proves the route refuses two real scopes in one batch.
    const response = await trpcBatch(
      ['modelPreferences.get', 'user.getMe'],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelPreferencesRead }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(403);
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error?.data?.bearerRefusal)).toEqual([
      { error: 'insufficient_scope' },
      { error: 'insufficient_scope' },
    ]);
  });

  test('uts-only refuses a legacy bearer on a model preference procedure', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })
    );

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${METADATA_URL}"`
    );
  });

  test('legacy-only refuses a UTS bearer on a model preference procedure', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-only';
    const user = await insertTestUser();

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelPreferencesRead })
    );

    expect(response.status).toBe(401);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  describe('under the registered scope policy', () => {
    const LIVE_SID = 'synthetic-live-sid';

    async function extensionReadToken(
      sub: string,
      overrides: Record<string, unknown> = {}
    ): Promise<string> {
      return await policyFixture.token({
        sub,
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: LIVE_SID,
        ...overrides,
      });
    }

    test('accepts the extension client with its read scope and a live session', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(200);
    });

    test('refuses a client the registry does not list', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id, { client_id: 'kilo-cli' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
      });
    });

    test('refuses a token with no session where the registry requires one', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id, { sid: undefined }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(401);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'invalid_token' });
    });

    test('refuses a revoked session', async () => {
      const user = await insertTestUser();
      feed = { list: { ...emptyRevocationList(), revoked_sids: [LIVE_SID] }, available: true };
      useRegisteredPolicy();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(401);
    });

    test('refuses a token for another audience', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id, { aud: 'kilo-gateway' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
      });
    });

    test('refuses a token for another scope', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await extensionReadToken(user.id, {
          scope: KILO_API_UTS_SCOPES.notificationsRead,
        }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
      });
    });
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
  async function legacyToken(user: Parameters<typeof generateApiToken>[0]): Promise<string> {
    return await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  }

  test('a batch under two scopes runs as before while the mode admits legacy', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], await legacyToken(user));

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a JSONL batch runs as before without bearer refusal headers', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe'], await legacyToken(user), JSONL);

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.text()).toContain(user.id);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('uts-only refuses a batch under two scopes with a typed 401, no sign-out', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'uts-only';
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], await legacyToken(user));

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

    const response = await trpcBatch(['user.getProfileLinks'], await legacyToken(user));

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
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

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
      scopes_supported: Object.values(KILO_API_UTS_SCOPES).filter(
        scope => scope !== KILO_API_UTS_SCOPES.permissionPolicyRead
      ),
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

/** The plain batch and the stock streaming link's request. */
const FORMATS: [string, Record<string, string>][] = [
  ['JSON', {}],
  ['JSONL', JSONL],
];

/**
 * A request-level context refusal: one error per call in a plain batch, and the single standard
 * error body for a JSONL request (what `httpBatchStreamLink` reads on a non-2xx answer). The raw
 * text is returned too, for leak checks.
 */
async function contextRefusal(
  response: Response,
  format: Record<string, string>
): Promise<{ text: string; errors: BatchItem['error'][] }> {
  const text = await response.text();
  const body: unknown = JSON.parse(text);
  expect(Array.isArray(body)).toBe(format !== JSONL);
  const items = (Array.isArray(body) ? body : [body]) as BatchItem[];
  return { text, errors: items.map(item => item.error) };
}

const UTS_SESSION_COOKIE = `${browserSessionCookieNames('development').session}=fixture-handle`;

/** A UTS browser session read that reached `active` for `subject`. */
function activeBrowserSession(subject: string, binding = 'fixture-binding') {
  return {
    status: 'active',
    handle: 'fixture-handle',
    binding,
    session: {
      subject,
      session_id: 'fixture-session',
      auth_time: 0,
      amr: ['pwd'],
      idle_expires_at: 0,
      expires_at: 0,
    },
  };
}

describe('a selected UTS browser session beside a valid NextAuth session', () => {
  let user: User;

  beforeEach(async () => {
    process.env.UTS_BROWSER_SESSIONS = 'on';
    user = await insertTestUser();
    // A NextAuth session that would authenticate this browser if it were ever consulted.
    mockGetServerSession.mockResolvedValue({ kiloUserId: user.id, webSessionPepper: null });
    mockBrowserSessionSetup.mockReturnValue({});
  });

  function cookieBatch(format: Record<string, string>, cookie = UTS_SESSION_COOKIE) {
    mockHeaders.mockResolvedValue(new Headers({ cookie }));
    return trpcBatch(['user.getMe'], null, { cookie, ...format });
  }

  test('the NextAuth fixture alone authenticates the request', async () => {
    const response = await cookieBatch({}, 'theme=dark; next-auth.session-token=test-session');

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(user.id);
    expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
  });

  test.each(FORMATS)(
    '%s: an unchecked session keeps its 503, Retry-After and no-store',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue({
        status: 'unavailable',
        reason: 'fixture',
        retryAfterSeconds: 7,
      });

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('7');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(errors[0]?.data?.bearerRefusal).toBeUndefined();
      expect(text).not.toContain(user.id);
      // One read, no NextAuth answer and no second context creation.
      expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
      expect(mockGetServerSession).not.toHaveBeenCalled();
      expect(mockVerifierState).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: an authorization denial keeps its 403 and no-store, never a sign-out',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue(
        activeBrowserSession(user.id, browserSessionPepperBinding(user.web_session_pepper ?? null))
      );
      mockSsoDecision.mockResolvedValue({ decision: 'refuse', reason: 'fixture' });

      const response = await cookieBatch(format);

      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBeNull();
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['FORBIDDEN']);
      expect(errors[0]?.data?.httpStatus).toBe(403);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(errors[0]?.data?.accountBlocked).toBeUndefined();
      expect(text).not.toContain(user.id);
      expect(mockSsoDecision).toHaveBeenCalledTimes(1);
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: a deployment without its setup answers 503 with Retry-After',
    async (_label, format) => {
      mockBrowserSessionSetup.mockReturnValue(null);

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(mockReadBrowserSession).not.toHaveBeenCalled();
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: a failed account read answers 503 without SQL, parameters or the raw error',
    async (_label, format) => {
      const subject = crypto.randomUUID();
      mockFailingAccountReads.add(subject);
      mockReadBrowserSession.mockResolvedValue(activeBrowserSession(subject));

      const response = await cookieBatch(format);

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['SERVICE_UNAVAILABLE']);
      for (const leaked of ['Failed query', 'no_such_column', 'kilocode_users', subject]) {
        expect(text).not.toContain(leaked);
      }
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  test.each(FORMATS)(
    '%s: an ended session keeps its 401 and no-store, a sign-out, never the NextAuth user',
    async (_label, format) => {
      mockReadBrowserSession.mockResolvedValue({ status: 'ended' });

      const response = await cookieBatch(format);

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('retry-after')).toBeNull();
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.data?.code)).toEqual(['UNAUTHORIZED']);
      // The cause is unchanged: an ended cookie asks to sign in, as it did before.
      expect(errors[0]?.data?.authRequired).toBe(true);
      expect(text).not.toContain(user.id);
      expect(mockReadBrowserSession).toHaveBeenCalledTimes(1);
      expect(mockGetServerSession).not.toHaveBeenCalled();
    }
  );

  describe('GET /api/users/notifications', () => {
    function cookieRequest() {
      const request = new NextRequest('http://localhost:3000/api/users/notifications', {
        headers: { cookie: UTS_SESSION_COOKIE },
      });
      mockHeaders.mockResolvedValue(request.headers);
      return request;
    }

    test('a rejected session cookie keeps its 401, not a re-sign-in notice', async () => {
      mockReadBrowserSession.mockResolvedValue({ status: 'ended' });

      const response = await notificationsGet(cookieRequest());

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body: unknown = await response.json();
      expect(body).not.toHaveProperty('notifications');
      expect(mockGetServerSession).not.toHaveBeenCalled();
    });

    test('an unchecked session keeps its 503 and Retry-After', async () => {
      mockReadBrowserSession.mockResolvedValue({
        status: 'unavailable',
        reason: 'fixture',
        retryAfterSeconds: 7,
      });

      const response = await notificationsGet(cookieRequest());

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('7');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(mockGetServerSession).not.toHaveBeenCalled();
    });
  });
});

describe('/api/trpc when the account read fails after a verified UTS token', () => {
  test.each(FORMATS)(
    '%s: answers the typed 503 without SQL, parameters or the raw error',
    async (_label, format) => {
      const subject = crypto.randomUUID();
      mockFailingAccountReads.add(subject);

      const response = await trpcBatch(
        ['user.getMe'],
        await fixture.token({ sub: subject }),
        format
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('60');
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors.map(error => error?.message)).toEqual(['Bearer credential refused']);
      expect(errors[0]?.data?.bearerRefusal).toEqual({ error: 'temporarily_unavailable' });
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      for (const leaked of ['Failed query', 'no_such_column', 'kilocode_users', subject]) {
        expect(text).not.toContain(leaked);
      }
    }
  );
});

describe('request telemetry', () => {
  test('a verified UTS token sets no raw userId tag, and its procedure still runs', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(user.id);
    expect(mockSetTag).not.toHaveBeenCalledWith('userId', expect.anything());
  });

  test('a legacy token keeps its userId tag', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await trpcBatch(['user.getMe'], token);

    expect(response.status).toBe(200);
    expect(mockSetTag).toHaveBeenCalledWith('userId', user.id);
  });
});

describe('a legacy token with an audience the route does not accept', () => {
  /** A legacy user token as `generateApiToken` issues it, with an `aud` claim. */
  function legacyTokenWithAudience(user: User, aud: string | string[]): string {
    return jwt.sign(
      {
        env: process.env.NODE_ENV,
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        version: KILO_TOKEN_VERSION,
        aud,
      },
      getEnvVariable('NEXTAUTH_SECRET'),
      { algorithm: 'HS256', expiresIn: 3600 }
    );
  }

  const legacyUser = () => insertTestUser({ api_token_pepper: crypto.randomUUID() });

  describe.each([
    ['the default mode', 'legacy-only'],
    ['legacy-and-uts', 'legacy-and-uts'],
  ])('%s', (_mode, mode) => {
    beforeEach(() => {
      process.env[KILO_API_BEARER_ACCEPT_ENV] = mode;
    });

    // The JSONL half of this contract is a stream-level 200 with a per-call 401, so its stock
    // client proof lives in `route.uts-jsonl-client.test.ts`; the plain batch stays a real 401.
    test('JSON: a wrong audience keeps the sign-in refusal, never a bearer refusal', async () => {
      const user = await legacyUser();

      const response = await trpcBatch(
        ['user.getMe'],
        legacyTokenWithAudience(user, 'kilo-gateway')
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      const { errors } = await contextRefusal(response, {});
      expect(errors.map(error => error?.data?.code)).toEqual(['UNAUTHORIZED']);
      expect(errors[0]?.data?.authRequired).toBe(true);
      expect(errors[0]?.data?.bearerRefusal).toBeUndefined();
      expect(mockVerifierState).not.toHaveBeenCalled();
    });

    test('notifications answer a wrong audience with the re-sign-in notice', async () => {
      const user = await legacyUser();
      const request = new NextRequest('http://localhost:3000/api/users/notifications', {
        headers: { authorization: `Bearer ${legacyTokenWithAudience(user, 'kilo-gateway')}` },
      });
      mockHeaders.mockResolvedValue(request.headers);

      const response = await notificationsGet(request);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        notifications: [expect.objectContaining({ id: expect.stringMatching(/^reauthenticate-/) })],
      });
    });
  });

  test('the default mode still admits a multi-audience token', async () => {
    process.env[KILO_API_BEARER_ACCEPT_ENV] = 'legacy-only';
    const user = await legacyUser();

    const response = await trpcBatch(
      ['user.getMe'],
      legacyTokenWithAudience(user, ['kilo-api', 'kilo-gateway'])
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(user.id);
  });

  test.each(FORMATS)(
    '%s: legacy-and-uts refuses a multi-audience token with a typed 401, no sign-out',
    async (_label, format) => {
      const user = await legacyUser();

      const response = await trpcBatch(
        ['user.getMe'],
        legacyTokenWithAudience(user, ['kilo-api', 'kilo-gateway']),
        format
      );

      expect(response.status).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
      const { text, errors } = await contextRefusal(response, format);
      expect(errors[0]?.data?.authRequired).toBeUndefined();
      expect(errors[0]?.data?.bearerRefusal).toEqual({ error: 'invalid_token' });
      expect(text).not.toContain(user.id);
      expect(mockVerifierState).not.toHaveBeenCalled();
    }
  );

  test('notifications send the typed 401 for a multi-audience token under legacy-and-uts', async () => {
    const user = await legacyUser();
    const token = legacyTokenWithAudience(user, ['kilo-api', 'kilo-gateway']);
    const request = new NextRequest('http://localhost:3000/api/users/notifications', {
      headers: { authorization: `Bearer ${token}` },
    });
    mockHeaders.mockResolvedValue(request.headers);

    const response = await notificationsGet(request);

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await response.json();
    expect(body).not.toHaveProperty('notifications');
  });
});
