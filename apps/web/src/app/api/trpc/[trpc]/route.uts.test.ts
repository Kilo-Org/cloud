const mockVerifierState = jest.fn();
const mockHeaders = jest.fn<Promise<Headers>, []>();
const mockGetServerSession = jest.fn<Promise<unknown>, []>();
const mockBrowserSessionSetup = jest.fn();
const mockReadBrowserSession = jest.fn();
const mockSsoDecision = jest.fn();
const mockSetTag = jest.fn();
const mockWidgetPrincipal = jest.fn<Promise<HomeWidgetPrincipal>, []>();
const mockGrantLiveness = jest.fn();
let mockDeadlineMs: number | undefined;
const mockOrgPendingRead = jest.fn();
/** Account ids whose read runs a real query that fails in the database. */
const mockFailingAccountReads = new Set<string>();
let mockReplicaSelect: typeof db.select | undefined;

jest.mock('@/lib/cloud-agent-next/org-pending-interactions', () => ({
  queryOrgPendingInteractions: (...args: unknown[]) => mockOrgPendingRead(...args),
}));

// Keep review ownership, retry state and operation-key replay real. No fixture calls a review worker.
jest.mock('@/lib/code-reviews/dispatch/dispatch-pending-reviews', () => ({
  tryDispatchPendingReviews: jest.fn(),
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

// Reached only by the cases that turn UTS browser sessions on and send their cookie.
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session'
  ),
  browserSessionSetup: () => mockBrowserSessionSetup(),
  existingBrowserSessionSetup: () => mockBrowserSessionSetup(),
  readBrowserSession: (...args: unknown[]) => mockReadBrowserSession(...args),
  readBrowserSessionForRequest: (...args: unknown[]) => mockReadBrowserSession(...args),
  browserSessionSsoDecision: (...args: unknown[]) => mockSsoDecision(...args),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  SESSION_INGEST_WORKER_URL: 'http://127.0.0.1:8800',
}));

// The widget credential's own checks are not under test; its route and the database are real.
jest.mock('@/lib/auth/home-widget-credential', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/lib/auth/home-widget-credential'),
  authenticateHomeWidget: () => mockWidgetPrincipal(),
}));

// UTS's grant liveness answer; a test decides it. Nothing here reaches UTS.
jest.mock('@kilocode/web-shared/lib/uts-bff/grant-liveness', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/uts-bff/grant-liveness'),
  utsGrantLiveness: (...args: unknown[]) => mockGrantLiveness(...args),
}));

// A test may shorten request deadlines; the deadline logic itself is real.
jest.mock('@kilocode/event-service', () => {
  const actual = jest.requireActual<typeof EventService>('@kilocode/event-service');
  return {
    ...actual,
    withDeadline: (...[ms, ...rest]: Parameters<typeof actual.withDeadline>) =>
      actual.withDeadline(mockDeadlineMs ?? ms, ...rest),
  };
});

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

jest.mock('@kilocode/web-shared/lib/uts-bff/user-sso-authority', () => {
  const actual = jest.requireActual<{
    findUserWithSsoAuthority: (userId: string, connection?: typeof db) => Promise<unknown>;
  }>('@kilocode/web-shared/lib/uts-bff/user-sso-authority');
  const { and, eq, sql } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  const { kilocode_users } = jest.requireActual<typeof DbSchema>('@kilocode/db/schema');
  return {
    ...actual,
    findUserWithSsoAuthority: (userId: string, fromDb?: typeof db) => {
      if (!mockFailingAccountReads.has(userId) || fromDb === undefined) {
        return actual.findUserWithSsoAuthority(userId, fromDb);
      }
      return fromDb.query.kilocode_users.findFirst({
        where: and(eq(kilocode_users.id, userId), sql`no_such_column = 1`),
      });
    },
  };
});

// Counts server-side legacy token mints; the mint itself stays real.
const mockGenerateApiToken = jest.fn();
jest.mock('@/lib/auth/kilo-token-signing', () => {
  const actual = jest.requireActual<typeof KiloTokenSigning>('@/lib/auth/kilo-token-signing');
  return {
    ...actual,
    generateApiToken: (...args: Parameters<typeof actual.generateApiToken>) => {
      mockGenerateApiToken(...args);
      return actual.generateApiToken(...args);
    },
  };
});

const mockPage = jest.fn();
jest.mock('@/lib/session-ingest-client', () => ({
  ...jest.requireActual('@/lib/session-ingest-client'),
  fetchSessionMessagesPage: (...args: unknown[]) => mockPage(...args),
}));
const mockSessionIngestCredential = jest.fn();
jest.mock('@/lib/auth/interactive-session-ingest', () => ({
  ...jest.requireActual('@/lib/auth/interactive-session-ingest'),
  sessionIngestUserCredential: (...args: unknown[]) => mockSessionIngestCredential(...args),
}));
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET as trpcGet, POST as trpcPost } from './route';
import { GET as resourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import { GET as organizationGet } from '@/app/api/organizations/[id]/route';
import { GET as notificationsGet } from '@/app/api/users/notifications/route';
import { POST as widgetPushToken } from '@/app/api/mobile/widgets/push-token/route';
import { lockActivityToken } from '@/lib/activity-token-lock';
import { getAgentConfig } from '@/lib/agent-config/db/agent-configs';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import { widgetRetirementSession } from '@/lib/activity-token-store';
import { GRANT_LIVENESS_DEADLINE_MS, lockPushToken } from '@/lib/delivery-registration-owners';
import type { HomeWidgetPrincipal } from '@/lib/auth/home-widget-uts-receiver';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
} from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  KILO_API_UTS_SCOPES,
  type KiloApiUtsScope,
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
import {
  KILO_CLI_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type * as WebDb from '@kilocode/web-shared/lib/drizzle';
import {
  auto_top_up_configs,
  cli_sessions_v2,
  cliSessions,
  cloud_agent_code_reviews,
  credit_transactions,
  organization_memberships,
  user_activity_tokens,
  user_push_tokens,
} from '@kilocode/db/schema';
import {
  directOrganizationMembershipCondition,
  hasEffectiveOrganizationAccess,
} from '@kilocode/worker-utils/organization-membership';
import { eq, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  browserSessionCookieNames,
  browserSessionPepperBinding,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { platform_integrations, type User } from '@kilocode/db/schema';
import type * as DbSchema from '@kilocode/db/schema';
import type * as DrizzleOrm from 'drizzle-orm';
import type * as EventService from '@kilocode/event-service';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import jwt from 'jsonwebtoken';
import { rootRouter } from '@/routers/root-router';
import { collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';
import { UTS_SCOPE_SAMPLES } from '@/lib/trpc/first-party-uts-procedures.fixture';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { invalidatePaymentMethodInfoCache } from '@/lib/stripePaymentMethodInfo';
import type Stripe from 'stripe';
import { Client } from 'pg';

let fixture: UtsFixture;
let policyFixture: UtsFixture;
let feed: UtsFixtureFeed;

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
  ];
  fixture = await createUtsFixture(scopes);
  policyFixture = await createUtsFixture(scopes, registeredPolicy);
});

beforeEach(() => {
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
  mockSessionIngestCredential.mockReset();
  mockSessionIngestCredential.mockResolvedValue('session-ingest-fixture-user');
  mockBrowserSessionSetup.mockReset();
  mockReadBrowserSession.mockReset();
  mockSsoDecision.mockReset();
  mockSetTag.mockReset();
  mockFailingAccountReads.clear();
});

afterEach(() => {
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

/** A real `/api/trpc` batch POST through `fetchRequestHandler`, for a mutation procedure. */
function trpcMutation(path: string, token: string | null): Promise<Response> {
  const url = new URL(`http://localhost:3000/api/trpc/${path}`);
  url.searchParams.set('batch', '1');
  return trpcPost(
    new Request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token !== null && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ '0': null }),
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
function getSingle(path: string, token: string, input?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const url = new URL(`http://localhost:3000/api/trpc/${path}`);
  if (input !== undefined) url.searchParams.set('input', JSON.stringify(input));
  return trpcGet(new Request(url, { headers }));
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

const procedureKinds = new Map(
  collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf.type])
);

test.each(UTS_SCOPE_SAMPLES)(
  '%s admits its procedure and rejects another scope',
  async (scope, path) => {
    useRegisteredPolicy();
    const subject = crypto.randomUUID();
    // Stop at the post-verification account lookup. Some procedures have real side effects.
    mockFailingAccountReads.add(subject);
    const claims = { sub: subject, client_id: KILO_MOBILE_CLIENT_ID, sid: crypto.randomUUID() };
    const call = (token: string) =>
      procedureKinds.get(path) === 'mutation'
        ? trpcPostBatch([path], [null], token)
        : trpcBatch([path], token);
    const allowed = await call(await policyFixture.token({ ...claims, scope }));
    expect(allowed.status).toBe(503);
    expect(allowed.headers.get('retry-after')).not.toBeNull();
    const wrong =
      scope === KILO_API_UTS_SCOPES.profileRead
        ? KILO_API_UTS_SCOPES.modelsRead
        : KILO_API_UTS_SCOPES.profileRead;
    const refused = await call(await policyFixture.token({ ...claims, scope: wrong }));
    expect(refused.status).toBe(403);
    const [item] = (await refused.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
  }
);

test.each([
  'autoRouting.customRouterDecide',
  'autoRouting.customRouterEvalPlan',
  'autoRouting.customRouterEvalCase',
  'autoRouting.customRouterEvalResult',
])(
  '%s refuses a mobile auto-routing write token at the gate and mints no Worker credential',
  async path => {
    useRegisteredPolicy();
    const subject = crypto.randomUUID();
    // An admitted token stops at the post-verification account lookup (503); the gate
    // refusal (403) therefore precedes the handler that mints the Worker credential.
    mockFailingAccountReads.add(subject);
    mockGenerateApiToken.mockClear();
    const scope = KILO_API_UTS_SCOPES.autoRoutingWrite;
    const tokenFor = (clientId: string) =>
      policyFixture.token({ sub: subject, client_id: clientId, sid: crypto.randomUUID(), scope });
    const refused = await trpcPostBatch([path], [null], await tokenFor(KILO_MOBILE_CLIENT_ID));
    expect(refused.status).toBe(403);
    const [item] = (await refused.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    for (const clientId of [KILO_CLI_CLIENT_ID, 'kilo-web']) {
      const admitted = await trpcPostBatch([path], [null], await tokenFor(clientId));
      expect(admitted.status).toBe(503);
    }
    // A settings write in the same batch does not widen the proxy back to mobile.
    const mixed = await trpcPostBatch(
      ['autoRouting.createCustomRouter', path],
      [null, null],
      await tokenFor(KILO_MOBILE_CLIENT_ID)
    );
    expect(mixed.status).toBe(403);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  }
);

test('an undeclared procedure refuses a signed UTS bearer without running it', async () => {
  const user = await insertTestUser();
  const token = await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.profileRead });
  const response = await trpcBatch(['user.getPaidCreditPolicy'], token);
  expect(response.status).toBe(401);
  expect(mockVerifierState).not.toHaveBeenCalled();
});

test('retired legacy KWF internal bot tRPC bearers are refused before account lookup', async () => {
  useRegisteredPolicy();
  const subject = 'bot-internal-kwf-factory-control';
  const payer = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
  // If a retired KWF grant still admitted these routes, verification would pass and reach
  // `findUserById`, returning 503 instead of refusing at the UTS bearer gate.
  mockFailingAccountReads.add(subject);

  const usageToken = await policyFixture.token({
    sub: subject,
    org: payer,
    scope: KILO_API_UTS_SCOPES.usageAnalyticsSelfRead,
    bot_user: true,
    client_id: 'kwf-dashboard',
    req: 'kwf-dashboard',
  });
  mockVerifierState.mockClear();
  const usageUrl = new URL('http://localhost:3000/api/trpc/usageAnalytics.getTable');
  usageUrl.searchParams.set('input', JSON.stringify({ organizationId: payer, viewAs: 'self' }));
  const usageResponse = await trpcGet(
    new Request(usageUrl, { headers: { authorization: `Bearer ${usageToken}` } })
  );
  expect(usageResponse.status).toBe(403);
  const usageBody = (await usageResponse.json()) as BatchItem;
  expect(usageBody?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.billingRead,
  });

  const dispatchToken = await policyFixture.token({
    sub: subject,
    org: payer,
    scope: KILO_API_UTS_SCOPES.codeReviewsDispatch,
    bot_user: true,
    client_id: 'kwf-drain-webhook',
    req: 'kwf-drain-webhook',
  });
  const dispatchResponse = await trpcPost(
    new Request('http://localhost:3000/api/trpc/codeReviews.retrigger', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${dispatchToken}`,
      },
      body: JSON.stringify({ reviewId: crypto.randomUUID() }),
    })
  );
  expect(dispatchResponse.status).toBe(403);
  const dispatchBody = (await dispatchResponse.json()) as BatchItem;
  expect(dispatchBody?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.codeReviewsWrite,
  });
});

test('organization members list admits organizations.read and refuses another scope', async () => {
  useRegisteredPolicy();
  const member = await insertTestUser();
  const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, member.id, 0);
  const claims = { sub: member.id, client_id: KILO_MOBILE_CLIENT_ID, sid: crypto.randomUUID() };
  const input = { organizationId: organization.id };

  const allowed = await trpcBatch(
    ['organizations.members.listPublic'],
    await policyFixture.token({ ...claims, scope: KILO_API_UTS_SCOPES.organizationsRead }),
    {},
    { 0: input }
  );
  expect(allowed.status).toBe(200);
  const [item] = (await allowed.json()) as BatchItem[];
  expect(item?.error).toBeUndefined();
  expect(JSON.stringify(item?.result?.data)).toContain(member.id);

  const refused = await trpcBatch(
    ['organizations.members.listPublic'],
    await policyFixture.token({ ...claims, scope: KILO_API_UTS_SCOPES.profileRead }),
    {},
    { 0: input }
  );
  expect(refused.status).toBe(403);
  const [refusedItem] = (await refused.json()) as BatchItem[];
  expect(refusedItem?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.organizationsRead,
  });
});

test('hosted organization inventory distinguishes a nonmember from an invalid sign-in', async () => {
  useRegisteredPolicy();
  const member = await insertTestUser();
  const nonmember = await insertTestUser();
  const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, member.id, 0);
  const token = await policyFixture.token({
    sub: nonmember.id,
    client_id: KILO_CLI_CLIENT_ID,
    sid: crypto.randomUUID(),
    scope: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
  });
  const url = new URL(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.listGitHubRepositories'
  );
  url.searchParams.set('input', JSON.stringify({ organizationId: organization.id }));

  const request = (bearer: string) =>
    trpcGet(new Request(url, { headers: { authorization: `Bearer ${bearer}` } }));
  const denied = await request(token);
  expect(denied.status).toBe(403);
  await expect(denied.json()).resolves.toMatchObject({
    error: { data: { code: 'FORBIDDEN' } },
  });
  expect((await request(`${token}x`)).status).toBe(401);
});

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
    ['disabled organization read', mobile, undefined, 200],
    ['mobile read without an organization', { ...mobile, org: undefined }, 'true', 401],
    ['disabled read without an organization', { ...mobile, org: undefined }, undefined, 401],
  ] as const)(
    'admits only the exact organization pending read for %s',
    async (_label, claims, enabled, status) => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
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
          sub: user.id,
          org: organization.id,
          ...claims,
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

const storedTool = {
  kind: 'found',
  source: { version: 'v1' },
  revision: 1,
  part: { output: 'complete stored output' },
};
const toolLookup = { messageId: 'msg_1', partId: 'prt_1', callId: 'call_1' };

describe('/api/trpc managed personal sessions', () => {
  const origin = 'https://cloud-agent-next.kilosessions.ai';
  const cloud = 'workspace_00000000-0000-4000-8000-000000000002';
  const kilo = 'ses_uts_route_forward_01';
  const runtimePath = 'cloudAgentNext.getSession';
  const hydratePath = 'cloudAgentNext.getSessionMessagesPage';
  const readScope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
  const hydrateScope = KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate;
  let owner: User;
  let upstream: jest.SpiedFunction<typeof fetch>;

  beforeAll(async () => {
    owner = await insertTestUser();
    await db.insert(cli_sessions_v2).values({
      session_id: kilo,
      kilo_user_id: owner.id,
      title: 'UTS route forwarding',
      created_on_platform: 'cli',
      cloud_agent_session_id: cloud,
    });
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, kilo));
  });

  beforeEach(() => {
    useRegisteredPolicy();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CLOUD_AGENT_NEXT_API_URL: origin,
    });
    upstream = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const { pathname } = new URL(String(input));
      switch (pathname) {
        case '/trpc/getSession':
          return Response.json({
            result: {
              data: {
                sessionId: cloud,
                userId: owner.id,
                execution: null,
                timestamp: 1,
                version: 1,
                latestEventId: 11,
              },
            },
          });
        case '/trpc/getPreparationAttempts':
          return Response.json({ result: { data: [] } });
        case '/trpc/getSessionMessagesPage':
          return Response.json({ result: { data: null } });
        case '/trpc/getSessionToolPartDetail':
          return Response.json({ result: { data: storedTool } });
        default:
          throw new Error('Unexpected forwarding request');
      }
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function historyToken(user: User, scope: KiloApiUtsScope, clientId = KILO_MOBILE_CLIENT_ID) {
    return policyFixture.token({
      sub: user.id,
      scope,
      client_id: clientId,
      sid: crypto.randomUUID(),
    });
  }

  function forwardedPaths(token: string): string[] {
    return upstream.mock.calls.map(([input, init]) => {
      const request = new Request(input, init);
      expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
      const url = new URL(request.url);
      return `${url.origin}${url.pathname}`;
    });
  }

  test('forwards the mobile write bearer and sole-session guard on a personal worktree delete', async () => {
    const token = await policyFixture.token({
      sub: owner.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: crypto.randomUUID(),
    });
    const guarded = {
      worktreeId: `worktree_${crypto.randomUUID()}`,
      onlyIfSoleSessionId: 'ses_12345678901234567890123456',
    };
    const result = {
      success: true,
      deletedSessionIds: [guarded.onlyIfSoleSessionId],
      cleanup: 'pending',
    };
    upstream.mockResolvedValueOnce(Response.json({ result: { data: result } }));

    const response = await trpcPostBatch(
      ['cliSessionsV2.deleteWorktree'],
      [{ ...guarded, organizationId: null }],
      token
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{ result: { data: result } }]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const request = new Request(...upstream.mock.calls[0]);
    expect(request.url).toBe(`${origin}/trpc/deleteWorktree`);
    expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    await expect(request.json()).resolves.toEqual(guarded);
  });

  test('forwards the signed mobile bearer for personal runtime and first page', async () => {
    const token = await historyToken(owner, readScope);
    mockPage.mockReset();
    mockPage.mockResolvedValue({
      kiloSessionId: kilo,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      sessionMetadata: null,
    });
    const response = await trpcBatch(
      ['cliSessionsV2.getWithRuntimeState', 'cliSessionsV2.getSessionMessagesPage', runtimePath],
      token,
      {},
      { 0: { session_id: kilo }, 1: { session_id: kilo }, 2: { cloudAgentSessionId: cloud } }
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(cloud);
    expect(body).toContain('"watermarkEventId":11');
    expect(forwardedPaths(token).sort()).toEqual([
      `${origin}/trpc/getPreparationAttempts`,
      `${origin}/trpc/getSession`,
      `${origin}/trpc/getSession`,
      `${origin}/trpc/getSession`,
    ]);
  });

  test.each([
    ['a mobile personal token', KILO_MOBILE_CLIENT_ID, false],
    ['an org-bound extension token', KILO_EXTENSION_CLIENT_ID, true],
  ] as const)(
    'forwards %s for an organization session runtime state',
    async (_label, clientId, bound) => {
      const organization = await createTestOrganization(
        `runtime-${crypto.randomUUID()}`,
        owner.id,
        0
      );
      const sessionId = `ses_uts_org_runtime_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: owner.id,
        organization_id: organization.id,
        title: 'UTS organization runtime forwarding',
        created_on_platform: 'cloud-agent',
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      });
      try {
        const token = await policyFixture.token({
          sub: owner.id,
          scope: readScope,
          client_id: clientId,
          sid: crypto.randomUUID(),
          ...(bound && { org: organization.id }),
        });
        const response = await trpcBatch(
          ['cliSessionsV2.getWithRuntimeState'],
          token,
          {},
          { 0: { session_id: sessionId } }
        );
        expect(response.status).toBe(200);
        const [item] = (await response.json()) as BatchItem[];
        expect(item?.result?.data).toMatchObject({
          organization_id: organization.id,
          runtimeState: { sessionId: cloud },
        });
        expect(forwardedPaths(token)).toEqual([`${origin}/trpc/getSession`]);
        for (const [input, init] of upstream.mock.calls) {
          const request = new Request(input, init);
          expect(request.headers.has('x-internal-api-key')).toBe(false);
          expect(request.headers.get('x-kilocode-organizationid')).toBe(organization.id);
        }
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    }
  );

  test('reads a personal tool part with the owning mobile hydration grant', async () => {
    const path = 'cloudAgentNext.getSessionToolPartDetail';
    const input = { sessionId: cloud, ...toolLookup };
    const bearer = await historyToken(owner, hydrateScope);
    const response = await trpcBatch([path], bearer, {}, { 0: input });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ result: { data: storedTool } }]);
    expect(forwardedPaths(bearer)).toEqual([`${origin}/trpc/getSessionToolPartDetail`]);
    upstream.mockClear();
    const other = await historyToken(await insertTestUser(), hydrateScope);
    expect((await trpcBatch([path], other, {}, { 0: input })).status).toBe(403);
    expect(
      (await trpcBatch([path], await historyToken(owner, readScope), {}, { 0: input })).status
    ).toBe(403);
    expect((await trpcBatch([path], null, {}, { 0: input })).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  test('forwards the separately scoped mobile bearer for personal history hydration', async () => {
    const token = await historyToken(owner, hydrateScope);
    const response = await trpcBatch([hydratePath], token, {}, { 0: { sessionId: cloud } });
    expect(response.status).toBe(200);
    expect(forwardedPaths(token)).toEqual([`${origin}/trpc/getSessionMessagesPage`]);
  });

  test.each([
    [runtimePath, readScope, { cloudAgentSessionId: cloud }],
    [hydratePath, hydrateScope, { sessionId: cloud }],
  ] as const)('refuses an unlisted client on %s', async (path, scope, input) => {
    const token = await historyToken(owner, scope, 'kilo-web');
    const response = await trpcBatch([path], token, {}, { 0: input });
    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
    expect(upstream).not.toHaveBeenCalled();
  });

  test.each([['uts', 403, 'FORBIDDEN']] as const)(
    'refuses non-owner runtime reads with the %s selector before forwarding',
    async (_mode, status, code) => {
      const otherUser = await insertTestUser();
      const token = await historyToken(otherUser, readScope);
      const response = await trpcBatch(
        [runtimePath],
        token,
        {},
        { 0: { cloudAgentSessionId: cloud } }
      );
      expect(response.status).toBe(status);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe(code);
      expect(upstream).not.toHaveBeenCalled();
    }
  );
});

describe('/api/trpc managed organization history', () => {
  const origin = 'https://cloud-agent-next.kilosessions.ai';
  const cloud = 'workspace_00000000-0000-4000-8000-000000000003';
  const kilo = 'ses_uts_route_org_history_01';
  const path = 'organizations.cloudAgentNext.getSessionMessagesPage';
  const readScope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
  const orgHydrateScope = KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate;
  const offersPath = 'organizations.cloudAgentNext.getSandboxSelectionOptions';
  const detailPath = 'organizations.cloudAgentNext.getSessionToolPartDetail';
  const capabilities = {
    enabled: true,
    options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
  };
  let owner: User;
  let organization: { id: string };
  let upstream: jest.SpiedFunction<typeof fetch>;

  beforeAll(async () => {
    owner = await insertTestUser();
    organization = await createTestOrganization(`org-history-${crypto.randomUUID()}`, owner.id, 0);
    await db.insert(cli_sessions_v2).values({
      session_id: kilo,
      kilo_user_id: owner.id,
      organization_id: organization.id,
      title: 'UTS organization history forwarding',
      created_on_platform: 'cloud-agent',
      cloud_agent_session_id: cloud,
    });
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, owner.id));
  });

  beforeEach(() => {
    useRegisteredPolicy();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CLOUD_AGENT_NEXT_API_URL: origin,
    });
    upstream = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/trpc/getSessionMessagesPage') {
        return Response.json({ result: { data: null } });
      }
      if (pathname === '/trpc/getSessionToolPartDetail') {
        return Response.json({ result: { data: storedTool } });
      }
      if (pathname === '/trpc/getSandboxSelectionOptions') {
        return Response.json({ result: { data: capabilities } });
      }
      throw new Error('Unexpected forwarding request');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function token(scope: KiloApiUtsScope, bound: boolean) {
    return policyFixture.token({
      sub: owner.id,
      scope,
      client_id: KILO_EXTENSION_CLIENT_ID,
      sid: crypto.randomUUID(),
      ...(bound && { org: organization.id }),
    });
  }

  function mobileToken(scope: KiloApiUtsScope, org?: string, sub = owner.id) {
    return policyFixture.token({
      sub,
      scope,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: crypto.randomUUID(),
      ...(org && { org }),
    });
  }

  function expectForwarded(bearer: string, procedure: string, input: object) {
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    const request = new Request(url, init);
    expect(request.headers.get('authorization') === `Bearer ${bearer}`).toBe(true);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.redirect).toBe('error');
    const target = new URL(request.url);
    expect(target.origin + target.pathname).toBe(`${origin}/trpc/${procedure}`);
    expect(JSON.parse(target.searchParams.get('input') ?? '{}')).toEqual(input);
  }

  test.each([
    [detailPath, orgHydrateScope, { sessionId: cloud, ...toolLookup }, storedTool],
    [offersPath, readScope, { capability: 'review', repositoryType: 'github' }, capabilities],
    [
      offersPath,
      readScope,
      { repositoryType: 'github', repositoryFullName: 'org/repo' },
      capabilities,
    ],
  ] as const)(
    'forwards only a tenant-bound mobile grant on %s',
    async (procedure, scope, fields, data) => {
      const organizationId = organization.id;
      const input = { organizationId, ...fields };
      for (const org of [undefined, crypto.randomUUID()]) {
        const denied = await trpcBatch(
          [procedure],
          await mobileToken(scope, org),
          {},
          { 0: input }
        );
        expect(denied.status).toBe(403);
      }
      expect(upstream).not.toHaveBeenCalled();
      const bearer = await mobileToken(scope, organizationId);
      const response = await trpcBatch([procedure], bearer, {}, { 0: input });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([{ result: { data } }]);
      if (procedure === detailPath) {
        expectForwarded(bearer, 'getSessionToolPartDetail', input);
      } else {
        expectForwarded(bearer, 'getSandboxSelectionOptions', {
          kilocodeOrganizationId: organizationId,
          ...fields,
        });
      }
    }
  );

  test('a personal mobile grant cannot read its own organization tool part', async () => {
    const bearer = await mobileToken(KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate);
    const response = await trpcBatch(
      ['cloudAgentNext.getSessionToolPartDetail'],
      bearer,
      {},
      { 0: { sessionId: cloud, ...toolLookup } }
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  test.each(['patchReviewConfig', 'saveReviewConfig'])(
    'checks live review offers before a mobile %s',
    async method => {
      const { id: organizationId } = await createTestOrganization(
        `review-${crypto.randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const member = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: member.id,
        role: 'member',
      });
      const procedure = `organizations.reviewAgent.${method}`;
      const input = {
        organizationId,
        platform: 'github',
        ...(method === 'saveReviewConfig' && {
          reviewStyle: 'balanced',
          focusAreas: [],
          modelSlug: 'anthropic/claude-sonnet-5',
        }),
        sandboxAllocation: 'aws-ec2-4g',
      };
      const scope = KILO_API_UTS_SCOPES.codeReviewsWrite;
      const bearer = await mobileToken(scope, organizationId);
      for (const org of [undefined, organization.id]) {
        const denied = await trpcPostBatch([procedure], [input], await mobileToken(scope, org));
        expect(denied.status).toBe(403);
      }
      const memberToken = await mobileToken(scope, organizationId, member.id);
      expect((await trpcPostBatch([procedure], [input], memberToken)).status).toBe(401);
      expect(await getAgentConfig(organizationId, 'code_review', 'github')).toBeNull();
      expect(upstream).not.toHaveBeenCalled();
      const result = await trpcPostBatch([procedure], [input], bearer);
      expect(result.status).toBe(200);
      expectForwarded(bearer, 'getSandboxSelectionOptions', {
        kilocodeOrganizationId: organizationId,
        repositoryType: 'github',
        capability: 'review',
      });
      const refused = await trpcPostBatch(
        [procedure],
        [{ ...input, sandboxAllocation: 'aws-ec2-8g' }],
        bearer
      );
      expect(refused.status).toBe(400);
      const stored = async () =>
        (await getAgentConfig(organizationId, 'code_review', 'github'))?.config;
      const before = await stored();
      expect(before).toMatchObject({ sandbox_allocation: 'aws-ec2-4g' });

      upstream.mockClear();
      const personal = await mobileToken(scope);
      const clear = { ...input, sandboxAllocation: null };
      expect((await trpcPostBatch([procedure], [clear], personal)).status).toBe(403);
      expect(await stored()).toEqual(before);

      const omitted = {
        organizationId,
        platform: 'github',
        reviewStyle: 'strict',
        focusAreas: [],
        modelSlug: 'anthropic/claude-sonnet-5',
      };
      const response = await trpcPostBatch([procedure], [omitted], personal);
      if (method === 'patchReviewConfig') {
        expect(response.status).toBe(200);
        expect(await stored()).toMatchObject({
          review_style: 'strict',
          sandbox_allocation: 'aws-ec2-4g',
        });
      } else {
        expect(response.status).toBe(403);
        expect(await stored()).toEqual(before);
      }

      expect((await trpcPostBatch([procedure], [clear], bearer)).status).toBe(200);
      expect(await stored()).toMatchObject({ sandbox_allocation: null });
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  test('forwards an organization-bound extension grant under its organization hydration scope', async () => {
    const bearer = await token(orgHydrateScope, true);
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [input, init] = upstream.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.headers.get('authorization')).toBe(`Bearer ${bearer}`);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.redirect).toBe('error');
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`${origin}/trpc/getSessionMessagesPage`);
    const forwarded = JSON.parse(url.searchParams.get('input') ?? '{}') as Record<string, unknown>;
    expect(forwarded).toMatchObject({
      sessionId: cloud,
      organizationId: organization.id,
    });
  });

  test('refuses the passive read scope on the organization hydration procedure', async () => {
    const bearer = await token(readScope, true);
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: orgHydrateScope,
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  test('refuses an organization grant whose signed organization differs from the request', async () => {
    const bearer = await policyFixture.token({
      sub: owner.id,
      scope: orgHydrateScope,
      client_id: KILO_EXTENSION_CLIENT_ID,
      sid: crypto.randomUUID(),
      org: '77777777-7777-4777-8777-777777777777',
    });
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });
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

  test('returns the personal billing batch without unrelated ledger or configuration columns', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 8_000_000,
      microdollars_used: 4_000_000,
      auto_top_up_enabled: false,
    });
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization(
      `billing-batch-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const principalId = crypto.randomUUID();
    const refundId = crypto.randomUUID();
    const paymentMethodId = `pm_billing_batch_${crypto.randomUUID()}`;
    await db.insert(credit_transactions).values([
      {
        id: principalId,
        kilo_user_id: user.id,
        amount_microdollars: 10_000_000,
        expiration_baseline_microdollars_used: 3_000_000,
        consumed_microdollars: 3_000_000,
        retired_microdollars: 2_000_000,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        source_transaction_id: crypto.randomUUID(),
        is_free: false,
        description: 'Restored credits',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-01-01T10:00:00.000Z',
      },
      {
        id: refundId,
        kilo_user_id: user.id,
        amount_microdollars: -2_000_000,
        expiration_baseline_microdollars_used: 3_000_000,
        is_free: false,
        description: 'Refund adjustment',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-01-02T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        organization_id: organization.id,
        amount_microdollars: 99_000_000,
        is_free: false,
        description: 'Organization credits',
        created_at: '2026-01-03T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: otherUser.id,
        amount_microdollars: 88_000_000,
        is_free: false,
        description: 'Other user credits',
        created_at: '2026-01-04T10:00:00.000Z',
      },
    ]);
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: paymentMethodId,
      amount_cents: 2000,
    });

    const client = await getStripeClient();
    const retrievedPaymentMethod = {
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>;
    const retrieveSpy = jest
      .spyOn(client.paymentMethods, 'retrieve')
      .mockResolvedValue(retrievedPaymentMethod);
    const queries: string[] = [];
    const originalQuery = Client.prototype.query as unknown as (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) => unknown;
    const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) {
      const [config] = args;
      if (typeof config === 'string') queries.push(config);
      else if (config && typeof config === 'object' && 'text' in config) {
        if (typeof config.text === 'string') queries.push(config.text);
      }
      return originalQuery.apply(this, args);
    } as unknown as typeof Client.prototype.query);

    try {
      const legacy = await generateApiToken(user, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const response = await trpcBatch(
        ['user.getCreditBlocks', 'user.getAutoTopUpPaymentMethod'],
        legacy,
        {},
        { 0: {}, 1: null }
      );
      expect(response.status).toBe(200);
      const items = (await response.json()) as BatchItem[];
      expect(items.map(item => item.result?.data)).toEqual([
        {
          creditBlocks: [
            {
              id: principalId,
              effective_date: '2026-01-01 10:00:00+00',
              expiry_date: '2027-01-01 00:00:00+00',
              amount_mUsd: 10_000_000,
              balance_mUsd: 4_000_000,
              is_free: false,
            },
          ],
          deductions: [
            {
              id: refundId,
              date: '2026-01-02 10:00:00+00',
              description: 'Refund adjustment',
              amount_mUsd: -2_000_000,
              kind: 'deduction',
              expiry: null,
              reason: 'usage',
              planName: null,
              purchase: null,
            },
          ],
          totalBalance_mUsd: 4_000_000,
          isFirstPurchase: true,
          autoTopUpEnabled: false,
        },
        {
          enabled: false,
          amountCents: 2000,
          paymentMethod: {
            type: 'card',
            last4: '4242',
            brand: 'visa',
            linkEmail: null,
            stripePaymentMethodId: paymentMethodId,
          },
        },
      ]);

      const ledgerQueries = queries.filter(text => /credit_transactions/.test(text));
      expect(ledgerQueries.length).toBeGreaterThan(0);
      for (const text of ledgerQueries) {
        expect(text).not.toContain('stripe_payment_id');
        expect(text).not.toContain('coinbase_credit_block_id');
        expect(text).not.toContain('refund_principal_microdollars');
        expect(text).not.toContain('original_baseline_microdollars_used');
        expect(text).not.toContain('check_category_uniqueness');
      }
      const configQueries = queries.filter(text => /auto_top_up_configs/.test(text));
      expect(configQueries.length).toBeGreaterThan(0);
      for (const text of configQueries) {
        expect(text).not.toContain('threshold_cents');
        expect(text).not.toContain('disabled_reason');
        expect(text).not.toContain('last_auto_top_up_at');
        expect(text).not.toContain('owned_by_organization_id');
      }

      const utsToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.billingRead,
      });
      const refused = await trpcBatch(
        ['user.getCreditBlocks', 'user.getAutoTopUpPaymentMethod'],
        utsToken,
        {},
        { 0: {}, 1: null }
      );
      expect(refused.status).not.toBe(200);
      const refusedItems = (await refused.json()) as BatchItem[];
      expect(refusedItems.every(item => item.result === undefined)).toBe(true);
    } finally {
      querySpy.mockRestore();
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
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

  test('a token without the Cloud Agent read scope is refused with that scope', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.profileRead });

    const response = await trpcBatch(['cloudAgentNext.getSession'], token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });
  });

  test('a signed-organization read token reaches an organization procedure', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      org: organization.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      sid: crypto.randomUUID(),
    });

    const response = await trpcBatch(['organizations.cloudAgentNext.getSession'], token);

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).not.toEqual({ error: 'org_mismatch' });
  });

  test('an org-bound extension token searches only its own organization sessions', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`bound-${crypto.randomUUID()}`, user.id, 0);
    const other = await createTestOrganization(`bound-${crypto.randomUUID()}`, user.id, 0);
    const title = `Bound search ${crypto.randomUUID()}`;
    const organizationSession = `ses_uts_bound_org_${crypto.randomUUID()}`;
    const personalSession = `ses_uts_bound_personal_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values([
      {
        session_id: organizationSession,
        kilo_user_id: user.id,
        organization_id: organization.id,
        title,
        created_on_platform: 'cli',
      },
      { session_id: personalSession, kilo_user_id: user.id, title, created_on_platform: 'cli' },
    ]);
    try {
      const token = await fixture.token({
        sub: user.id,
        org: organization.id,
        client_id: KILO_EXTENSION_CLIENT_ID,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        sid: crypto.randomUUID(),
      });

      const own = await trpcBatch(
        ['cliSessionsV2.search'],
        token,
        {},
        { 0: { search_string: title } }
      );
      expect(own.status).toBe(200);
      const body = await own.text();
      expect(body).toContain(organizationSession);
      expect(body).not.toContain(personalSession);

      for (const organizationId of [other.id, null]) {
        const refused = await trpcBatch(
          ['cliSessionsV2.search'],
          token,
          {},
          { 0: { search_string: title, organizationId } }
        );
        expect(refused.status).toBe(403);
        expect(await refused.text()).not.toContain(personalSession);
      }
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    }
  });

  test('the extension picker returns only the repositories of its authorized owner', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization(`picker-${crypto.randomUUID()}`, user.id, 0);
    const otherOrganization = await createTestOrganization(
      `picker-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const fresh = new Date().toISOString();
    await db.insert(platform_integrations).values(
      [
        { owned_by_user_id: user.id, name: 'personal' },
        { owned_by_user_id: otherUser.id, name: 'other-personal' },
        { owned_by_organization_id: organization.id, name: 'organization' },
        { owned_by_organization_id: otherOrganization.id, name: 'other-organization' },
      ].map(({ name, ...owner }, index) => ({
        ...owner,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        github_connection_role: 'workflow' as const,
        platform_installation_id: `picker-${name}`,
        repositories_synced_at: fresh,
        repositories: [{ id: index + 1, name, full_name: `fixture/${name}`, private: true }],
      }))
    );

    const claims = {
      sub: user.id,
      client_id: KILO_EXTENSION_CLIENT_ID,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      sid: crypto.randomUUID(),
    };
    const personal = await fixture.token(claims);
    const organizationToken = await fixture.token({ ...claims, org: organization.id });
    const personalPath = ['cloudAgentNext.listGitHubRepositories'];
    const orgPath = ['organizations.cloudAgentNext.listGitHubRepositories'];

    const personalResponse = await trpcBatch(personalPath, personal, {}, { 0: {} });
    expect(personalResponse.status).toBe(200);
    expect(await personalResponse.json()).toMatchObject([
      { result: { data: { repositories: [{ fullName: 'fixture/personal' }] } } },
    ]);

    const organizationResponse = await trpcBatch(
      orgPath,
      organizationToken,
      {},
      { 0: { organizationId: organization.id } }
    );
    expect(organizationResponse.status).toBe(200);
    expect(await organizationResponse.json()).toMatchObject([
      { result: { data: { repositories: [{ fullName: 'fixture/organization' }] } } },
    ]);
    // The single unbatched GET shape is also the CLI's hosted picker; a session grant keeps its own
    // policy there instead of the CLI's account-wide repository grant.
    const unbatched = new URL(`http://localhost:3000/api/trpc/${orgPath[0]}`);
    unbatched.searchParams.set('input', JSON.stringify({ organizationId: organization.id }));
    const unbatchedResponse = await trpcGet(
      new Request(unbatched, { headers: { authorization: `Bearer ${organizationToken}` } })
    );
    expect(unbatchedResponse.status).toBe(200);

    expect(
      (await trpcBatch(orgPath, personal, {}, { 0: { organizationId: organization.id } })).status
    ).toBe(403);
    expect(
      (
        await trpcBatch(
          orgPath,
          organizationToken,
          {},
          {
            0: { organizationId: otherOrganization.id },
          }
        )
      ).status
    ).toBe(403);
  });

  test('a read token cannot reach a Cloud Agent write procedure', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await trpcMutation('cloudAgentNext.sendMessage', token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    });
  });

  test.each(['cloudAgentNext.prepareSession', 'organizations.cloudAgentNext.prepareSession'])(
    'requires a write token before validating %s input',
    async path => {
      const user = await insertTestUser();
      const readToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      });
      const writeToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      });
      expect((await trpcMutation(path, readToken)).status).toBe(403);
      expect((await trpcMutation(path, writeToken)).status).toBe(400);
    }
  );

  test.each([
    KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  ])('refuses a %s bearer without a grant before minting any ticket', async scope => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id, scope });
    const fetch = jest.spyOn(globalThis, 'fetch');
    try {
      const response = await trpcMutation('activeSessions.createWebTicket', token);
      expect(response.status).toBe(401);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  test.each([
    [KILO_API_UTS_SCOPES.cloudAgentSessionsRead, 'web-subscription-ticket'],
    [KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, 'web-ticket'],
  ])(
    'carries the verified %s grant into the signed %s mint and checks its binding',
    async (scope, ticketPath) => {
      const user = await insertTestUser();
      const sid = crypto.randomUUID();
      // Every UTS token minted from a grant carries `auth_time`; the mint must carry
      // only the revocation fields into the relay claim.
      const token = await fixture.token({
        sub: user.id,
        scope,
        sid,
        auth_time: Math.floor(Date.now() / 1000),
        client_id: KILO_EXTENSION_CLIENT_ID,
      });
      const { iat, exp } = jwt.decode(token) as { iat: number; exp: number };
      const ticketExpiresAt = Math.floor(Date.now() / 1000) + 30;
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          Response.json({ ticket: 'fixture', expiresAt: ticketExpiresAt, scope: 'account', sid })
        )
        .mockResolvedValueOnce(
          Response.json({
            ticket: 'fixture',
            expiresAt: ticketExpiresAt,
            scope: 'account',
            sid: crypto.randomUUID(),
          })
        );
      try {
        const response = await trpcMutation('activeSessions.createWebTicket', token);
        expect(response.status).toBe(200);
        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe(`http://127.0.0.1:8800/api/user/${ticketPath}`);
        const bearer =
          new Headers(init?.headers).get('authorization')?.slice('Bearer '.length) ?? '';
        expect(jwt.decode(bearer)).toMatchObject({
          aud: 'session-ingest',
          tokenPurpose: 'internal-service',
        });
        expect((jwt.decode(bearer) as { relayGrant?: unknown }).relayGrant).toEqual({
          sid,
          issuedAt: iat,
          expiresAt: exp,
        });
        // A ticket bound to another grant is never handed to the caller.
        expect((await trpcMutation('activeSessions.createWebTicket', token)).status).toBe(502);
      } finally {
        fetch.mockRestore();
      }
    }
  );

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

describe('cliSessionsV2.delete with a rate-limited browser credential', () => {
  const sessionId = 'ses_credential_rate_limit_01';

  test('answers the retryable 503 with Retry-After and sends no delete', async () => {
    const user = await insertTestUser();
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: user.id,
      created_on_platform: 'cli',
    });
    // The credential helper is replaced at this seam to simulate its rate-limited
    // answer; the helper's own suite covers the mapping from the issuer's 429.
    mockSessionIngestCredential.mockRejectedValueOnce(
      new SessionIngestCredentialUnavailableError('mint', 'rate_limited', 34)
    );
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      const token = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      });

      const response = await trpcPostBatch(
        ['cliSessionsV2.delete'],
        [{ session_id: sessionId }],
        token
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('34');
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe('SERVICE_UNAVAILABLE');
      expect(item?.error?.message).toBe('Session Ingest authorization is unavailable');
      expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContainEqual(
        expect.stringContaining(`/api/session/${sessionId}`)
      );
    } finally {
      fetchSpy.mockRestore();
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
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

  test('admits the exchange token and preserves legacy response bytes', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const legacy = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    expect((await query('models.preferred', await mcpToken(user))).status).toBe(200);
    const before = await Promise.all(paths.map(path => query(path, legacy)));
    const after = await Promise.all(paths.map(path => query(path, legacy)));

    expect(before.map(response => response.status)).toEqual([200, 200]);
    expect(after.map(response => response.status)).toEqual([200, 200]);
    expect(await Promise.all(after.map(response => response.text()))).toEqual(
      await Promise.all(before.map(response => response.text()))
    );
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
    'kiloclaw.getGoogleSetupCommand',
    'organizations.kiloclaw.getGoogleSetupCommand',
    'dolthub.getInstallationCredentials',
    'kiloPass.getChurnkeyAuthHash',
    'kiloclaw.readFile',
    'organizations.kiloclaw.readFile',
  ])('a matching target cannot authorize guarded %s', async path => {
    const response = await getSingle(path, await invokeToken(await insertTestUser(), path));
    expect(response.status).toBe(401);
  });

  test.each([
    'user.resetAPIKey',
    'gitlab.regenerateWebhookSecret',
    'organizations.reviewAgent.rotateGitLabWebhookSecret',
    'kiloPass.getCustomerPortalUrl',
    'kiloclaw.createBillingPortalSession',
    'kiloclaw.getCustomerPortalUrl',
    'organizations.subscription.getCustomerPortalUrl',
    'kiloclaw.writeFile',
    'kiloclaw.destroy',
    'kiloPass.cancelSubscription',
    'organizations.kiloclaw.writeFile',
  ])('a matching target cannot authorize guarded %s', async path => {
    const user = await insertTestUser();
    const response = await postSingle(path, {}, await invokeToken(user, path));
    expect(response.status).toBe(401);
  });

  test.each(['user.getNotificationHistory'])(
    '%s accepts its signed target and refuses a different one',
    async path => {
      const user = await insertTestUser();
      expect((await getSingle(path, await invokeToken(user, path), {})).status).toBe(200);
      expect((await getSingle(path, await invokeToken(user, 'user.getMe'), {})).status).toBe(403);
    }
  );

  test('a resource-keyed review reaches its resolver for either grant tenant', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const path = 'codeReviews.retrigger';
    const input = { reviewId: crypto.randomUUID() };
    for (const claims of [{}, { org }]) {
      const response = await postSingle(path, input, await invokeToken(user, path, claims));
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: 'Code review not found' },
      });
    }
  });

  test('an organization grant reads only reviews owned by its organization', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const personalReview = crypto.randomUUID();
    const organizationReview = crypto.randomUUID();
    const common = {
      repo_full_name: 'example/repo',
      pr_number: 1,
      pr_url: 'https://github.com/example/repo/pull/1',
      pr_title: 'Review fixture',
      pr_author: 'fixture',
      base_ref: 'main',
      head_ref: 'feature',
      head_sha: 'test-sha',
    };
    await db.insert(cloud_agent_code_reviews).values([
      { ...common, id: personalReview, owned_by_user_id: user.id },
      { ...common, id: organizationReview, owned_by_organization_id: org },
    ]);
    const path = 'codeReviews.getSessionMessages';
    const token = await invokeToken(user, path, { org });

    const refused = await getSingle(path, token, { reviewId: personalReview });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({
      error: { message: 'Organization does not match the credential' },
    });

    const allowed = await getSingle(path, token, { reviewId: organizationReview });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toMatchObject({
      result: { data: { success: true, entries: [] } },
    });
  });

  test('an organization grant cannot move a personal CLI session', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const sessionId = crypto.randomUUID();
    await db.insert(cliSessions).values({
      session_id: sessionId,
      kilo_user_id: user.id,
      title: 'Personal session',
    });

    const path = 'cliSessions.update';
    const response = await postSingle(
      path,
      { session_id: sessionId, organization_id: org },
      await invokeToken(user, path, { org })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Organization does not match the credential' },
    });
    const [stored] = await db
      .select({ organization_id: cliSessions.organization_id })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, sessionId));
    expect(stored).toEqual({ organization_id: null });
  });

  test.each(['cliSessions.create', 'cliSessions.createV2'])(
    '%s cannot link an organization session to a personal parent',
    async path => {
      const user = await insertTestUser();
      const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
      const sessionId = crypto.randomUUID();
      await db.insert(cliSessions).values({
        session_id: sessionId,
        kilo_user_id: user.id,
        title: 'Personal parent',
      });

      const response = await postSingle(
        path,
        { parent_session_id: sessionId, organization_id: org, created_on_platform: 'cli' },
        await invokeToken(user, path, { org })
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: 'Organization does not match the credential' },
      });
    }
  );

  test.each(['user.updateProfile', 'user.markWelcomeFormCompleted', 'organizations.create'])(
    'an organization grant cannot dispatch personal %s',
    async path => {
      const user = await insertTestUser();
      const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
      const response = await postSingle(path, {}, await invokeToken(user, path, { org }));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { data: { bearerRefusal: { error: 'org_mismatch' } } },
      });
    }
  );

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

describe('/api/trpc with a Kilo MCP read token', () => {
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

  test.each(paths)('%s answers the Kilo MCP actor', async path => {
    const response = await query(path, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: expect.any(Array) } });
  });

  test('a batch of both reads answers', async () => {
    const response = await trpcBatch(paths, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(200);
  });

  test.each(['models.list', 'user.getMe', 'debug.badInputError'])(
    '%s refuses the token',
    async path => {
      const response = await query(path, await mcpToken(await insertTestUser()));

      expect(response.status).toBe(403);
    }
  );

  test('an expired token on an unlisted procedure keeps its 401', async () => {
    const iat = Math.floor(Date.now() / 1000) - 600;
    const token = await mcpToken(await insertTestUser(), { iat, exp: iat + 300 });

    expect((await query('models.selectorList', token)).status).toBe(401);
  });

  test('a first-party mutation refuses the MCP read token without running it', async () => {
    const response = await trpcPostBatch(
      ['agentProfiles.create'],
      [{ name: `mcp-${crypto.randomUUID()}` }],
      await mcpToken(await insertTestUser())
    );

    expect(response.status).toBe(403);
  });

  test('a mutation refuses the token without running it', async () => {
    const user = await insertTestUser();
    const response = await trpcPostBatch(
      ['modelPreferences.setLastSelected'],
      [{ model: 'anthropic/claude-sonnet-4' }],
      await mcpToken(user)
    );

    expect(response.status).toBe(403);
  });

  test.each([
    ['models.preferred', 'models.list'],
    ['models.providerNames', 'user.getMe'],
  ])('a batch of %s beside %s is refused whole', async (...batch) => {
    const response = await trpcBatch(batch, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(403);
  });

  test.each([
    ['another actor', { act: { sub: 'another-workload' } }],
    [
      'a nested actor',
      { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, act: { sub: 'another-workload' } } },
    ],
    ['an actor client', { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, client_id: 'other' } }],
    ['no actor', { act: undefined }],
    ['another requester', { req: 'another-workload' }],
    ['no requester', { req: undefined }],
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

  test('uses only the signed organization and still requires membership', async () => {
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
          expect((await query('models.preferred', token, org.id)).status).toBe(403);
        } finally {
          mockReplicaSelect = undefined;
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  });

  test('admits the token and leaves legacy responses unchanged', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const legacy = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    expect((await query('models.preferred', await mcpToken(user))).status).toBe(200);
    const before = await Promise.all(paths.map(path => query(path, legacy)));
    const after = await Promise.all(paths.map(path => query(path, legacy)));

    expect(before.map(response => response.status)).toEqual([200, 200]);
    expect(after.map(response => response.status)).toEqual([200, 200]);
    expect(await Promise.all(after.map(response => response.text()))).toEqual(
      await Promise.all(before.map(response => response.text()))
    );
  });
});

describe('/api/trpc with a UTS token on the Chat model preferences', () => {
  const MODEL = 'anthropic/claude-sonnet-4';

  function callModelPreferences(path: string, input: unknown, token: string): Promise<Response> {
    // None of these procedures takes `null`: an omitted input is what a missing argument sends.
    return trpcPostBatch([path], [input ?? undefined], token);
  }

  test.each([
    ['modelPreferences.get', null, KILO_API_UTS_SCOPES.modelsRead],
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
      await fixture.token({
        sub: user.id,
        scope,
        client_id:
          scope === KILO_API_UTS_SCOPES.modelsRead
            ? KILO_MOBILE_CLIENT_ID
            : KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      })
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
      scope: KILO_API_UTS_SCOPES.modelsRead,
    });

    const writeResponse = await trpcPostBatch(
      ['modelPreferences.addFavorite'],
      [{ model: MODEL }],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelsRead })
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
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelsRead }),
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

  test('admits a legacy bearer on a model preference procedure', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('verifies a UTS bearer on a model preference procedure', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: 'synthetic-live-sid',
      }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(200);
    expect(mockVerifierState).toHaveBeenCalled();
  });

  describe('under the registered scope policy', () => {
    const LIVE_SID = 'synthetic-live-sid';

    async function mobileReadToken(
      sub: string,
      overrides: Record<string, unknown> = {}
    ): Promise<string> {
      return await policyFixture.token({
        sub,
        scope: KILO_API_UTS_SCOPES.modelsRead,
        client_id: KILO_MOBILE_CLIENT_ID,
        sid: LIVE_SID,
        ...overrides,
      });
    }

    test('accepts the mobile client with its read scope and a live session', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id),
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
        await mobileReadToken(user.id, { client_id: 'kilo-cli' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
      });
    });

    test('refuses a token with no session where the registry requires one', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, { sid: undefined }),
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
        await mobileReadToken(user.id),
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
        await mobileReadToken(user.id, { aud: 'kilo-gateway' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
      });
    });

    test('refuses a token for another scope', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, {
          scope: KILO_API_UTS_SCOPES.notificationsRead,
        }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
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

  test('a procedure that did not opt in keeps the 401 without a challenge', async () => {
    const response = await trpcBatch(['user.getPaidCreditPolicy'], null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('/api/trpc with a legacy token', () => {
  async function legacyToken(user: Parameters<typeof generateApiToken>[0]): Promise<string> {
    return await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  }

  test('a batch under two scopes runs on the legacy bearer', async () => {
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

  test('a batch under two scopes keeps the legacy bearer, with no bearer refusal', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], await legacyToken(user));

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error)).toEqual([undefined, undefined]);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('leaves a batch of unlisted procedures on the legacy bearer', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getPaidCreditPolicy'], await legacyToken(user));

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
        scope => utsScopeEntry(scope)?.issuance === 'grant'
      ),
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo API',
    });
  });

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

  test('an unscoped browser cookie cannot authenticate the request', async () => {
    const response = await cookieBatch({}, 'theme=dark; next-auth.session-token=test-session');

    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain(user.id);
    expect(mockGetServerSession).not.toHaveBeenCalled();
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

  describe('a legacy audience refusal keeps the sign-in contract', () => {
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

  test.each(FORMATS)('%s: a multi-audience token keeps the legacy path', async (_label, format) => {
    const user = await legacyUser();

    const response = await trpcBatch(
      ['user.getMe'],
      legacyTokenWithAudience(user, ['kilo-api', 'kilo-gateway']),
      format
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(await response.text()).toContain(user.id);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('/api/trpc delivery registrations under a mobile UTS grant', () => {
  const SID = 'synthetic-mobile-sid';

  function mobileToken(sub: string, overrides: Record<string, unknown> = {}): Promise<string> {
    return policyFixture.token({
      sub,
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: SID,
      ...overrides,
    });
  }

  async function data(response: Response): Promise<unknown> {
    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    return item?.result?.data;
  }

  const mutate = (path: string, input: unknown, token: string) =>
    trpcPostBatch([path], [input], token);
  const query = (path: string, input: unknown, token: string) =>
    trpcBatch([path], token, {}, { 0: input });

  const pushOwners = (token: string) =>
    db
      .select({ userId: user_push_tokens.user_id })
      .from(user_push_tokens)
      .where(eq(user_push_tokens.token, token));
  const activityOwners = (token: string) =>
    db
      .select({ userId: user_activity_tokens.user_id })
      .from(user_activity_tokens)
      .where(eq(user_activity_tokens.token, token));

  type Lookup = {
    expo: { id: string; updatedAt: string } | null;
    activity: { id: string; updatedAt: string; token: string }[];
  };

  async function registerBoth(token: string, push: string, activity: string): Promise<void> {
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));
    await data(
      await mutate(
        'user.registerActivityToken',
        { token: activity, kind: 'ios_push_to_start', platform: 'ios', organizationId: null },
        token
      )
    );
  }

  beforeEach(() => {
    useRegisteredPolicy();
    mockGrantLiveness.mockReset();
    mockGrantLiveness.mockResolvedValue(null);
  });

  test('a live mobile session looks up, registers and retires its own registrations', async () => {
    const user = await insertTestUser();
    const token = await mobileToken(user.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(token, push, activity);
    expect(await data(await query('user.getMyPushTokens', undefined, token))).toEqual([
      expect.objectContaining({ token: push }),
    ]);
    const lookup = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        token
      )
    )) as Lookup;
    expect(lookup.expo).not.toBeNull();
    expect(lookup.activity.map(row => row.token)).toEqual([activity]);

    expect(
      await data(
        await mutate(
          'user.unregisterActivityToken',
          { registrations: lookup.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
          token
        )
      )
    ).toEqual({ success: true, pendingRegistrationIds: [] });
    expect(
      await data(await mutate('user.unregisterPushToken', { registration: lookup.expo }, token))
    ).toEqual({ success: true, pendingRegistrationIds: [] });
    expect(await pushOwners(push)).toEqual([]);
    expect(await activityOwners(activity)).toEqual([]);
  });

  test('a retirement keeps a registration renewed after the lookup', async () => {
    const user = await insertTestUser();
    const token = await mobileToken(user.id);
    const push = `push-${crypto.randomUUID()}`;
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));
    const { expo } = (await data(
      await query('user.lookupDeliveryRegistrations', { expoToken: push }, token)
    )) as Lookup;
    await data(await mutate('user.registerPushToken', { token: push, platform: 'ios' }, token));

    expect(
      await data(await mutate('user.unregisterPushToken', { registration: expo }, token))
    ).toEqual({ success: false, pendingRegistrationIds: [expo?.id] });
    expect(await pushOwners(push)).toEqual([{ userId: user.id }]);
  });

  test("another account can neither see nor retire nor claim a user's registrations", async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const ownerToken = await mobileToken(owner.id);
    const otherToken = await mobileToken(other.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');
    await registerBoth(ownerToken, push, activity);
    const owned = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        ownerToken
      )
    )) as Lookup;

    expect(
      await data(
        await query(
          'user.lookupDeliveryRegistrations',
          { expoToken: push, activityTokens: [activity] },
          otherToken
        )
      )
    ).toEqual({ expo: null, activity: [] });
    expect(await data(await query('user.getMyPushTokens', undefined, otherToken))).toEqual([]);
    await data(
      await mutate(
        'user.unregisterActivityToken',
        { registrations: owned.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
        otherToken
      )
    );
    await data(await mutate('user.unregisterPushToken', { registration: owned.expo }, otherToken));
    expect((await mutate('user.unregisterPushToken', { token: push }, otherToken)).status).toBe(
      400
    );
    expect(
      (await mutate('user.unregisterActivityToken', { token: activity }, otherToken)).status
    ).toBe(400);
    const claim = await mutate(
      'user.registerPushToken',
      { token: push, platform: 'ios' },
      otherToken
    );
    const [claimItem] = (await claim.json()) as BatchItem[];
    expect(claimItem?.error?.data?.code).toBe('CONFLICT');
    const activityClaim = await mutate(
      'user.registerActivityToken',
      { token: activity, kind: 'ios_push_to_start', platform: 'ios', organizationId: null },
      otherToken
    );
    const [activityClaimItem] = (await activityClaim.json()) as BatchItem[];
    expect(activityClaimItem?.error?.data?.code).toBe('CONFLICT');

    expect(await pushOwners(push)).toEqual([{ userId: owner.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: owner.id }]);
  });

  test('a re-registration keeps one row and an account switch moves the token after release', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    const firstToken = await mobileToken(first.id);
    const secondToken = await mobileToken(second.id);
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(firstToken, push, activity);
    await registerBoth(firstToken, push, activity);
    expect(await pushOwners(push)).toEqual([{ userId: first.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: first.id }]);

    expect((await mutate('user.unregisterPushToken', { token: push }, firstToken)).status).toBe(
      400
    );
    expect(
      (await mutate('user.unregisterActivityToken', { token: activity }, firstToken)).status
    ).toBe(400);
    expect(await pushOwners(push)).toEqual([{ userId: first.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: first.id }]);
    const owned = (await data(
      await query(
        'user.lookupDeliveryRegistrations',
        { expoToken: push, activityTokens: [activity] },
        firstToken
      )
    )) as Lookup;
    await data(await mutate('user.unregisterPushToken', { registration: owned.expo }, firstToken));
    await data(
      await mutate(
        'user.unregisterActivityToken',
        { registrations: owned.activity.map(({ id, updatedAt }) => ({ id, updatedAt })) },
        firstToken
      )
    );
    await registerBoth(secondToken, push, activity);

    expect(await pushOwners(push)).toEqual([{ userId: second.id }]);
    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
  });

  test.each([
    ['another client', { client_id: 'kilo-cli' }, 403],
    ['no session', { sid: undefined }, 401],
    ['another scope', { scope: KILO_API_UTS_SCOPES.profileRead }, 403],
    ['an organization binding', { org: 'org-synthetic' }, 403],
  ])('refuses a token with %s and registers nothing', async (_label, overrides, status) => {
    const user = await insertTestUser();
    const push = `push-${crypto.randomUUID()}`;

    const response = await mutate(
      'user.registerPushToken',
      { token: push, platform: 'ios' },
      await mobileToken(user.id, overrides)
    );

    expect(response.status).toBe(status);
    expect(await pushOwners(push)).toEqual([]);
  });

  test('refuses an unknown signer, an unsigned token and a revoked session without effect', async () => {
    const user = await insertTestUser();
    const push = `push-${crypto.randomUUID()}`;
    const valid = await mobileToken(user.id);
    const [, payload] = valid.split('.');
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).toString('base64url')}.${payload}.`;
    const foreign = await policyFixture.foreignToken({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.deliveryManage,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: SID,
    });
    const input = { token: push, platform: 'ios' };

    expect((await mutate('user.registerPushToken', input, foreign)).status).toBe(401);
    expect((await mutate('user.registerPushToken', input, unsigned)).status).toBe(401);
    feed = { list: { ...emptyRevocationList(), revoked_sids: [SID] }, available: true };
    useRegisteredPolicy();
    expect((await mutate('user.registerPushToken', input, valid)).status).toBe(401);
    expect(await pushOwners(push)).toEqual([]);
  });

  async function ownSession(userId: string): Promise<string> {
    const sessionId = `ses_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values({ session_id: sessionId, kilo_user_id: userId });
    return sessionId;
  }
  const sessionCard = (activity: string, sessionId: string) => ({
    token: activity,
    kind: 'android_session_ongoing',
    platform: 'android',
    organizationId: null,
    sessionId,
  });
  const deviceCard = (activity: string) => ({
    token: activity,
    kind: 'android_ongoing',
    platform: 'android',
    organizationId: null,
  });
  const ownerIds = async (activity: string) =>
    [...new Set((await activityOwners(activity)).map(row => row.userId))].sort();

  test('refuses a token another account holds in a different session', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const activity = crypto.randomUUID().replaceAll('-', '');
    await data(
      await mutate('user.registerActivityToken', deviceCard(activity), await mobileToken(owner.id))
    );

    const response = await mutate(
      'user.registerActivityToken',
      sessionCard(activity, await ownSession(other.id)),
      await mobileToken(other.id)
    );

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([{ userId: owner.id }]);
  });

  test('refuses a token another account holds under a legacy spelling', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const activity = crypto.randomUUID().replaceAll('-', '');
    await db.insert(user_activity_tokens).values({
      user_id: owner.id,
      token: activity.toUpperCase(),
      kind: 'android_ongoing',
      platform: 'android',
      organization_id: null,
    });

    const response = await mutate(
      'user.registerActivityToken',
      sessionCard(activity, await ownSession(other.id)),
      await mobileToken(other.id)
    );

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([]);
    expect(await activityOwners(activity.toUpperCase())).toEqual([{ userId: owner.id }]);
  });

  test('one account registers its token for the device and several sessions', async () => {
    const owner = await insertTestUser();
    const token = await mobileToken(owner.id);
    const activity = crypto.randomUUID().replaceAll('-', '');

    await data(await mutate('user.registerActivityToken', deviceCard(activity), token));
    for (const sessionId of [await ownSession(owner.id), await ownSession(owner.id)]) {
      await data(
        await mutate('user.registerActivityToken', sessionCard(activity, sessionId), token)
      );
    }

    expect(await activityOwners(activity)).toEqual([
      { userId: owner.id },
      { userId: owner.id },
      { userId: owner.id },
    ]);
  });

  test('a legacy bearer still registers a token another account holds in a different session', async () => {
    const first = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const second = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const activity = crypto.randomUUID().replaceAll('-', '');
    const legacy = (user: typeof first) =>
      generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    await data(
      await mutate('user.registerActivityToken', deviceCard(activity), await legacy(first))
    );
    await data(
      await mutate(
        'user.registerActivityToken',
        sessionCard(activity, await ownSession(second.id)),
        await legacy(second)
      )
    );

    expect(await ownerIds(activity)).toEqual([first.id, second.id].sort());
  });

  test('two accounts racing a first registration in different sessions never both succeed', async () => {
    for (let round = 0; round < 8; round += 1) {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstInput = deviceCard(activity);
      const secondInput = sessionCard(activity, await ownSession(second.id));
      const [firstToken, secondToken] = [await mobileToken(first.id), await mobileToken(second.id)];

      const outcomes = await Promise.all(
        [
          mutate('user.registerActivityToken', firstInput, firstToken),
          mutate('user.registerActivityToken', secondInput, secondToken),
        ].map(async request => {
          const [item] = (await (await request).json()) as BatchItem[];
          return item?.error?.data?.code ?? 'OK';
        })
      );

      expect(outcomes.sort()).toEqual(['CONFLICT', 'OK']);
      expect(await ownerIds(activity)).toHaveLength(1);
    }
  });

  describe('beside the home widget registration', () => {
    const widgetRegister = (
      userId: string,
      widgetToken: string,
      overrides: Record<string, unknown> = {},
      principalOverrides: {
        grantId?: string | null;
        grantRevision?: number | null;
        grantExpiresAt?: number | null;
      } = {}
    ): Promise<Response> => {
      mockWidgetPrincipal.mockResolvedValue({
        userId,
        organizationId: null,
        grantId: null,
        grantRevision: null,
        grantExpiresAt: null,
        ...principalOverrides,
      });
      return widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true, ...overrides }),
        })
      );
    };
    const hexToken = () => crypto.randomUUID().replaceAll('-', '');
    const rowState = (token: string) =>
      db
        .select({
          userId: user_activity_tokens.user_id,
          token: user_activity_tokens.token,
          kind: user_activity_tokens.kind,
          platform: user_activity_tokens.platform,
          organizationId: user_activity_tokens.organization_id,
          sessionId: user_activity_tokens.session_id,
          utsSid: user_activity_tokens.uts_sid,
          grantId: user_activity_tokens.grant_id,
          grantRevision: user_activity_tokens.grant_revision,
          grantExpiresAt: user_activity_tokens.grant_expires_at,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
          supersededAt: user_activity_tokens.superseded_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.token, token));

    test("a widget write refuses a token another account follows a session with, and the owner's renewal still succeeds", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const ownerToken = await mobileToken(owner.id);
      const card = sessionCard(activity, await ownSession(owner.id));
      await data(await mutate('user.registerActivityToken', card, ownerToken));

      expect((await widgetRegister(other.id, activity)).status).toBe(409);

      expect(await ownerIds(activity)).toEqual([owner.id]);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'android_session_ongoing',
          platform: 'android',
          organizationId: null,
          sessionId: card.sessionId,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      await data(await mutate('user.registerActivityToken', card, ownerToken));
    });

    test('a widget write refuses a token another account holds under a legacy spelling', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect((await widgetRegister(other.id, activity)).status).toBe(409);
      expect((await widgetRegister(other.id, activity, { sequence: 1 })).status).toBe(409);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await ownerIds(activity)).toEqual([]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a widget write stores a legacy uppercase spelling in canonical form', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();

      expect((await widgetRegister(owner.id, activity.toUpperCase())).status).toBe(200);
      expect(await ownerIds(activity)).toEqual([owner.id]);
      expect(await ownerIds(activity.toUpperCase())).toEqual([]);
    });

    test('a widget disable removes a row stored under a legacy spelling', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
      });

      expect((await widgetRegister(owner.id, activity, { enabled: false })).status).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([]);
      expect(await ownerIds(activity)).toEqual([]);
    });

    test('a widget write folds duplicate legacy spellings for one installation', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect((await widgetRegister(owner.id, activity)).status).toBe(200);
      const rows = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity }]);
    });

    test('a sequenced widget write folds duplicate legacy spellings for one installation', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect((await widgetRegister(owner.id, activity, { sequence: 1 })).status).toBe(200);
      const rows = await db
        .select({ token: user_activity_tokens.token })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity }]);
    });

    test('a sequenced widget disable folds duplicate legacy spellings into one tombstone', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (await widgetRegister(owner.id, activity, { enabled: false, sequence: 1 })).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([{ token: activity, retiredAt: expect.any(String) }]);
    });

    test('a grant-bound widget still retires when a legacy duplicate holds a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: grantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          grantId: user_activity_tokens.grant_id,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([
        {
          token: activity,
          grantId,
          operationSequence: 2,
          retiredAt: expect.any(String),
        },
      ]);
    });

    test('a newer widget grant still claims when an older grant duplicate holds a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const olderGrantId = crypto.randomUUID();
      const newerGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: olderGrantId,
          grant_revision: 1,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: newerGrantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { enabled: true, sequence: 2 },
            { grantId: newerGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await db
        .select({
          token: user_activity_tokens.token,
          grantId: user_activity_tokens.grant_id,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, owner.id));
      expect(rows).toEqual([
        {
          token: activity,
          grantId: newerGrantId,
          operationSequence: 2,
          retiredAt: null,
        },
      ]);
    });

    test('a legacy widget claim refuses a retired row owned by a grant even with a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 1,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect((await widgetRegister(owner.id, activity, { sequence: 5 })).status).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a stale widget grant claim refuses a retired row owned by another grant with a higher sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const staleGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 1,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { sequence: 5 },
            { grantId: staleGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a widget claim refuses a retired row from the same grant at the same sequence', async () => {
      const owner = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_widget',
        platform: 'ios',
        organization_id: null,
        session_id: widgetRetirementSession(owner.id),
        grant_id: grantId,
        grant_revision: 3,
        grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
        operation_sequence: 2,
        retired_at: '2026-11-28T00:00:01.000Z',
      });

      expect(
        (
          await widgetRegister(
            owner.id,
            activity,
            { sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      const [row] = await rowState(activity);
      expect(row).toMatchObject({
        grantId,
        operationSequence: 2,
        retiredAt: expect.any(String),
      });
    });

    test("a sequenced widget disable leaves another account's session activity untouched and records its retirement", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const sessionId = await ownSession(owner.id);
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity.toUpperCase(),
        kind: 'ios_session_activity',
        platform: 'ios',
        organization_id: null,
        session_id: sessionId,
        uts_sid: SID,
      });

      expect(
        (await widgetRegister(other.id, activity, { enabled: false, sequence: 1 })).status
      ).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_session_activity',
          platform: 'ios',
          organizationId: null,
          sessionId,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: widgetRetirementSession(other.id),
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 1,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a widget disable beside another account's session keeps its ordering through another account's write and cleanup", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const later = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_session_activity',
        platform: 'ios',
        organization_id: null,
        session_id: await ownSession(owner.id),
      });

      expect(
        (await widgetRegister(other.id, activity, { enabled: false, sequence: 5 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      const laterGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      expect(
        (
          await widgetRegister(
            later.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: laterGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);

      const before = await rowState(activity);
      expect(before).toHaveLength(2);
      expect(before).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: widgetRetirementSession(other.id),
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 5,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          }),
          expect.objectContaining({
            userId: later.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId: laterGrantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          }),
        ])
      );

      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, later.id));
      expect(
        (await widgetRegister(other.id, activity, { enabled: true, sequence: 4 })).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 5,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a sequenced widget disable retires only its own widget row beside another account's Live Activity", async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const otherGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organization_id: null,
          uts_sid: SID,
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: otherGrantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: otherGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await ownerIds(activity.toUpperCase())).toEqual([owner.id]);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: SID,
          supersededAt: null,
        },
      ]);
      const otherRows = await db
        .select({
          token: user_activity_tokens.token,
          operationSequence: user_activity_tokens.operation_sequence,
          retiredAt: user_activity_tokens.retired_at,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.user_id, other.id));
      expect(otherRows).toEqual([
        { token: activity, operationSequence: 2, retiredAt: expect.any(String) },
      ]);
    });

    test('a grant-bound widget disable folds a legacy duplicate beside another account activity', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity,
          kind: 'ios_session_activity',
          platform: 'ios',
          organization_id: null,
          session_id: await ownSession(owner.id),
        },
        {
          user_id: other.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          operation_sequence: 50,
          updated_at: '2026-11-28T00:00:02.000Z',
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: grantId,
          grant_revision: 3,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
          updated_at: '2026-11-28T00:00:01.000Z',
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([]);
      const rows = await rowState(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            userId: owner.id,
            token: activity,
            kind: 'ios_session_activity',
            platform: 'ios',
            organizationId: null,
            sessionId: expect.any(String),
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 0,
            retiredAt: null,
            utsSid: null,
            supersededAt: null,
          },
          {
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          },
        ])
      );
    });

    test('a sequenced widget disable keeps its retirement ordering when another account holds the token', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      const rows = await rowState(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            userId: owner.id,
            token: activity,
            kind: 'ios_activity',
            platform: 'ios',
            organizationId: null,
            sessionId: null,
            grantId: null,
            grantRevision: null,
            grantExpiresAt: null,
            operationSequence: 0,
            retiredAt: null,
            utsSid: null,
            supersededAt: null,
          },
          {
            userId: other.id,
            token: activity,
            kind: 'ios_widget',
            platform: 'ios',
            organizationId: null,
            sessionId: expect.any(String),
            grantId,
            grantRevision: 3,
            grantExpiresAt: expect.any(String),
            operationSequence: 2,
            retiredAt: expect.any(String),
            utsSid: null,
            supersededAt: null,
          },
        ])
      );

      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: true, sequence: 1 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('two accounts disabling the same token beside a session-null row both record their retirements', async () => {
      const owner = await insertTestUser();
      const first = await insertTestUser();
      const second = await insertTestUser();
      const activity = hexToken();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      const firstGrantId = crypto.randomUUID();
      const secondGrantId = crypto.randomUUID();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      const principal = (grantId: string) => ({
        grantId,
        grantRevision: 3,
        grantExpiresAt,
      });
      expect(
        (
          await widgetRegister(
            first.id,
            activity,
            { enabled: false, sequence: 2 },
            principal(firstGrantId)
          )
        ).status
      ).toBe(200);
      expect(
        (
          await widgetRegister(
            second.id,
            activity,
            { enabled: false, sequence: 2 },
            principal(secondGrantId)
          )
        ).status
      ).toBe(200);

      const rows = await rowState(activity);
      expect(rows.filter(row => row.kind !== 'ios_widget')).toEqual([
        {
          userId: owner.id,
          token: activity,
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
      const widgets = rows.filter(row => row.kind === 'ios_widget');
      expect(widgets).toHaveLength(2);
      expect(widgets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: first.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: expect.any(String),
            grantId: firstGrantId,
            grantRevision: 3,
            operationSequence: 2,
            retiredAt: expect.any(String),
          }),
          expect.objectContaining({
            userId: second.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: expect.any(String),
            grantId: secondGrantId,
            grantRevision: 3,
            operationSequence: 2,
            retiredAt: expect.any(String),
          }),
        ])
      );
      expect(new Set(widgets.map(row => row.sessionId)).size).toBe(2);
    });

    test("another account's widget retirement session stays intact when a widget enables", async () => {
      const owner = await insertTestUser();
      const retired = await insertTestUser();
      const enabled = await insertTestUser();
      const activity = hexToken();
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (await widgetRegister(retired.id, activity, { enabled: false, sequence: 5 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect((await widgetRegister(enabled.id, activity)).status).toBe(200);

      expect(await rowState(activity)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            userId: retired.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: widgetRetirementSession(retired.id),
            operationSequence: 5,
            retiredAt: expect.any(String),
          }),
          expect.objectContaining({
            userId: enabled.id,
            token: activity,
            kind: 'ios_widget',
            sessionId: null,
            operationSequence: 0,
            retiredAt: null,
          }),
        ])
      );
      expect(await rowState(activity)).toHaveLength(2);
    });

    test("a widget operation keeps another account's active widget row and its own retirement ordering", async () => {
      const owner = await insertTestUser();
      const retiring = await insertTestUser();
      const active = await insertTestUser();
      const activity = hexToken();
      const activeGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values({
        user_id: owner.id,
        token: activity,
        kind: 'ios_activity',
        platform: 'ios',
        organization_id: null,
      });

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: false, sequence: 2 })).status
      ).toBe(200);
      await db.delete(user_activity_tokens).where(eq(user_activity_tokens.user_id, owner.id));
      expect(
        (
          await widgetRegister(
            active.id,
            activity,
            { enabled: true, sequence: 1 },
            { grantId: activeGrantId, grantRevision: 5, grantExpiresAt }
          )
        ).status
      ).toBe(200);

      const before = await rowState(activity);
      expect(before).toHaveLength(2);
      const activeBefore = before.find(row => row.userId === active.id);
      expect(activeBefore).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: null,
        grantId: activeGrantId,
        grantRevision: 5,
        operationSequence: 1,
        retiredAt: null,
      });
      expect(before.find(row => row.userId === retiring.id)).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: widgetRetirementSession(retiring.id),
        grantId: null,
        grantRevision: null,
        operationSequence: 2,
        retiredAt: expect.any(String),
      });

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: true, sequence: 3 })).status
      ).toBe(409);
      expect(await rowState(activity)).toEqual(before);

      expect(
        (await widgetRegister(retiring.id, activity, { enabled: false, sequence: 4 })).status
      ).toBe(200);
      const after = await rowState(activity);
      expect(after).toHaveLength(2);
      expect(after.find(row => row.userId === active.id)).toEqual(activeBefore);
      expect(after.find(row => row.userId === retiring.id)).toMatchObject({
        token: activity,
        kind: 'ios_widget',
        sessionId: widgetRetirementSession(retiring.id),
        grantId: null,
        grantRevision: null,
        operationSequence: 4,
        retiredAt: expect.any(String),
      });
    });

    test('a grant-bound widget disable retires a legacy widget row beside another account activity', async () => {
      const owner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      const grantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organization_id: null,
        },
        {
          user_id: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
        },
      ]);

      expect(
        (
          await widgetRegister(
            other.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([
        {
          userId: owner.id,
          token: activity.toUpperCase(),
          kind: 'ios_activity',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: null,
          grantRevision: null,
          grantExpiresAt: null,
          operationSequence: 0,
          retiredAt: null,
          utsSid: null,
          supersededAt: null,
        },
      ]);
      expect(await rowState(activity)).toEqual([
        {
          userId: other.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test('a newer grant disable supersedes its legacy retirement row and the active installation row', async () => {
      const retiring = await insertTestUser();
      const active = await insertTestUser();
      const activity = hexToken();
      const activeGrantId = crypto.randomUUID();
      const retiringGrantId = crypto.randomUUID();
      const grantExpiresAt = Math.floor(Date.now() / 1000) + 3600;
      await db.insert(user_activity_tokens).values([
        {
          user_id: retiring.id,
          token: activity.toUpperCase(),
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          session_id: widgetRetirementSession(retiring.id),
          operation_sequence: 1,
          retired_at: '2026-11-28T00:00:01.000Z',
        },
        {
          user_id: active.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organization_id: null,
          grant_id: activeGrantId,
          grant_revision: 2,
          grant_expires_at: new Date(grantExpiresAt * 1000).toISOString(),
          operation_sequence: 1,
        },
      ]);

      expect(
        (
          await widgetRegister(
            retiring.id,
            activity,
            { enabled: false, sequence: 2 },
            { grantId: retiringGrantId, grantRevision: 3, grantExpiresAt }
          )
        ).status
      ).toBe(200);
      expect(await rowState(activity.toUpperCase())).toEqual([]);
      expect(await rowState(activity)).toEqual([
        {
          userId: retiring.id,
          token: activity,
          kind: 'ios_widget',
          platform: 'ios',
          organizationId: null,
          sessionId: null,
          grantId: retiringGrantId,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          operationSequence: 2,
          retiredAt: expect.any(String),
          utsSid: null,
          supersededAt: null,
        },
      ]);
    });

    test("a scoped Live Activity registration refuses a token another account's widget holds", async () => {
      const widgetOwner = await insertTestUser();
      const other = await insertTestUser();
      const activity = hexToken();
      expect((await widgetRegister(widgetOwner.id, activity)).status).toBe(200);

      const response = await mutate(
        'user.registerActivityToken',
        sessionCard(activity, await ownSession(other.id)),
        await mobileToken(other.id)
      );

      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe('CONFLICT');
      expect(await ownerIds(activity)).toEqual([widgetOwner.id]);
      expect((await widgetRegister(widgetOwner.id, activity)).status).toBe(200);
    });

    test('a widget write that outlasts its deadline waiting for the token rebinds nothing', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = hexToken();
      expect((await widgetRegister(first.id, widgetToken)).status).toBe(200);

      let release!: () => void;
      const released = new Promise<void>(resolve => {
        release = resolve;
      });
      let locked!: () => void;
      const holding = new Promise<void>(resolve => {
        locked = resolve;
      });
      const holder = db.transaction(async tx => {
        await lockActivityToken(tx, widgetToken);
        locked();
        await released;
      });
      await holding;
      mockDeadlineMs = 300;
      try {
        expect((await widgetRegister(second.id, widgetToken)).status).toBe(504);
      } finally {
        mockDeadlineMs = undefined;
        release();
      }
      await holder;
      // Queued behind the abandoned write, so it runs once that write has finished.
      await db.transaction(tx => lockActivityToken(tx, widgetToken));

      expect(await ownerIds(widgetToken)).toEqual([first.id]);
    });

    test('a widget token still moves to the account that now holds the widget', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = hexToken();

      expect((await widgetRegister(first.id, widgetToken)).status).toBe(200);
      expect((await widgetRegister(second.id, widgetToken)).status).toBe(200);

      expect(await ownerIds(widgetToken)).toEqual([second.id]);
    });
  });

  describe('stamped with the verified grant', () => {
    const SID_A = 'a1a1a1a1-0000-4000-8000-000000000001';
    const SID_A2 = 'a1a1a1a1-0000-4000-8000-000000000002';
    const SID_B = 'b2b2b2b2-0000-4000-8000-000000000001';

    type Registration = { id: string; updatedAt: string };
    const pushRow = (token: string) =>
      db
        .select({ userId: user_push_tokens.user_id, utsSid: user_push_tokens.uts_sid })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.token, token));
    const activityRowsOf = (token: string) =>
      db
        .select({
          userId: user_activity_tokens.user_id,
          utsSid: user_activity_tokens.uts_sid,
          sessionId: user_activity_tokens.session_id,
        })
        .from(user_activity_tokens)
        .where(eq(user_activity_tokens.token, token));
    const pushInput = (token: string) => ({ token, platform: 'android' });
    async function registration(response: Response): Promise<Registration> {
      const body = (await data(response)) as { success: boolean; registration: Registration };
      expect(body.success).toBe(true);
      return body.registration;
    }
    async function errorCode(response: Response): Promise<string | undefined> {
      const [item] = (await response.json()) as BatchItem[];
      return item?.error?.data?.code;
    }

    test('a scoped write records its own sid and returns the version a guarded retire takes', async () => {
      const user = await insertTestUser();
      const token = await mobileToken(user.id, { sid: SID_A });
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');

      const pushVersion = await registration(
        await mutate('user.registerPushToken', pushInput(push), token)
      );
      const activityVersion = await registration(
        await mutate('user.registerActivityToken', deviceCard(activity), token)
      );

      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
      expect(await activityRowsOf(activity)).toEqual([
        { userId: user.id, utsSid: SID_A, sessionId: null },
      ]);
      expect(
        await data(
          await mutate('user.unregisterActivityToken', { registrations: [activityVersion] }, token)
        )
      ).toEqual({ success: true, pendingRegistrationIds: [] });
      expect(
        await data(await mutate('user.unregisterPushToken', { registration: pushVersion }, token))
      ).toEqual({ success: true, pendingRegistrationIds: [] });
      expect(await pushRow(push)).toEqual([]);
      expect(await activityRowsOf(activity)).toEqual([]);
      expect(mockGrantLiveness).not.toHaveBeenCalled();
    });

    test('records the sid lowercased, as UTS answers it', async () => {
      const user = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;

      await registration(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A.toUpperCase() })
        )
      );

      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
    });

    test('a legacy write records no sid, and a newer grant of the same account replaces the sid', async () => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const legacy = await generateApiToken(user, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const push = `push-${crypto.randomUUID()}`;

      await data(await mutate('user.registerPushToken', pushInput(push), legacy));
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: null }]);
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A })
        )
      );
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A }]);
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(user.id, { sid: SID_A2 })
        )
      );
      expect(await pushRow(push)).toEqual([{ userId: user.id, utsSid: SID_A2 }]);
      expect(mockGrantLiveness).not.toHaveBeenCalled();
    });

    test('after the old account signs out, a new account takes over exactly its own registrations', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const firstToken = await mobileToken(first.id, { sid: SID_A });
      const secondToken = await mobileToken(second.id, { sid: SID_B });
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstSession = await ownSession(first.id);
      await data(await mutate('user.registerPushToken', pushInput(push), firstToken));
      await data(await mutate('user.registerActivityToken', deviceCard(activity), firstToken));
      await data(
        await mutate('user.registerActivityToken', sessionCard(activity, firstSession), firstToken)
      );
      // The first account's grant ended: UTS answers none of its pairs live.
      mockGrantLiveness.mockResolvedValue(new Set());

      await registration(await mutate('user.registerPushToken', pushInput(push), secondToken));
      await registration(
        await mutate('user.registerActivityToken', deviceCard(activity), secondToken)
      );

      expect(mockGrantLiveness).toHaveBeenCalledWith(
        [{ user_id: first.id, sid: SID_A }],
        expect.any(AbortSignal)
      );
      expect(await pushRow(push)).toEqual([{ userId: second.id, utsSid: SID_B }]);
      const rows = await activityRowsOf(activity);
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        expect.arrayContaining([
          { userId: second.id, utsSid: SID_B, sessionId: null },
          // The old account's followed session stays its own: never handed to the new account.
          { userId: first.id, utsSid: SID_A, sessionId: firstSession },
        ])
      );
    });

    test.each([
      ['while the old grant is live', 'live', 'CONFLICT'],
      ['while UTS cannot answer', 'outage', 'SERVICE_UNAVAILABLE'],
    ] as const)('refuses a takeover %s and changes nothing', async (_label, answer, code) => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      const activity = crypto.randomUUID().replaceAll('-', '');
      const firstToken = await mobileToken(first.id, { sid: SID_A });
      await data(await mutate('user.registerPushToken', pushInput(push), firstToken));
      await data(await mutate('user.registerActivityToken', deviceCard(activity), firstToken));
      mockGrantLiveness.mockResolvedValue(
        answer === 'live' ? new Set([`${first.id}\u0000${SID_A}`]) : null
      );
      const secondToken = await mobileToken(second.id, { sid: SID_B });

      expect(
        await errorCode(await mutate('user.registerPushToken', pushInput(push), secondToken))
      ).toBe(code);
      expect(
        await errorCode(
          await mutate('user.registerActivityToken', deviceCard(activity), secondToken)
        )
      ).toBe(code);

      expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
      expect(await activityRowsOf(activity)).toEqual([
        { userId: first.id, utsSid: SID_A, sessionId: null },
      ]);
    });

    test('refuses a takeover of a legacy or widget row without asking UTS', async () => {
      const legacyOwner = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const widgetOwner = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      const widgetToken = crypto.randomUUID().replaceAll('-', '');
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await generateApiToken(legacyOwner, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays })
        )
      );
      mockWidgetPrincipal.mockResolvedValue({
        userId: widgetOwner.id,
        organizationId: null,
        grantId: null,
        grantRevision: null,
        grantExpiresAt: null,
      });
      const widget = await widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true }),
        })
      );
      expect(widget.status).toBe(200);
      const secondToken = await mobileToken(second.id, { sid: SID_B });

      expect(
        await errorCode(await mutate('user.registerPushToken', pushInput(push), secondToken))
      ).toBe('CONFLICT');
      expect(
        await errorCode(
          await mutate(
            'user.registerActivityToken',
            sessionCard(widgetToken, await ownSession(second.id)),
            secondToken
          )
        )
      ).toBe('CONFLICT');
      expect(mockGrantLiveness).not.toHaveBeenCalled();
      expect(await pushRow(push)).toEqual([{ userId: legacyOwner.id, utsSid: null }]);
    });

    test('a grant-bound widget row keeps its widget grant, never takes a delivery SID, and is never taken over', async () => {
      const widgetOwner = await insertTestUser();
      const second = await insertTestUser();
      const widgetToken = crypto.randomUUID().replaceAll('-', '');
      const widgetGrant = crypto.randomUUID();
      const widgetExpiry = Math.floor(Date.now() / 1000) + 3600;
      mockWidgetPrincipal.mockResolvedValue({
        userId: widgetOwner.id,
        organizationId: null,
        grantId: widgetGrant,
        grantRevision: 3,
        grantExpiresAt: widgetExpiry,
      });
      const widget = await widgetPushToken(
        new NextRequest('http://localhost:3000/api/mobile/widgets/push-token', {
          method: 'POST',
          headers: { authorization: 'Bearer synthetic-widget-credential' },
          body: JSON.stringify({ token: widgetToken, enabled: true, sequence: 1 }),
        })
      );
      expect(widget.status).toBe(200);
      const widgetRow = () =>
        db
          .select({
            userId: user_activity_tokens.user_id,
            kind: user_activity_tokens.kind,
            grantId: user_activity_tokens.grant_id,
            grantRevision: user_activity_tokens.grant_revision,
            grantExpiresAt: user_activity_tokens.grant_expires_at,
            utsSid: user_activity_tokens.uts_sid,
          })
          .from(user_activity_tokens)
          .where(eq(user_activity_tokens.token, widgetToken));
      const bound = [
        {
          userId: widgetOwner.id,
          kind: 'ios_widget',
          grantId: widgetGrant,
          grantRevision: 3,
          grantExpiresAt: expect.any(String),
          utsSid: null,
        },
      ];
      expect(await widgetRow()).toEqual(bound);

      expect(
        await errorCode(
          await mutate(
            'user.registerActivityToken',
            sessionCard(widgetToken, await ownSession(second.id)),
            await mobileToken(second.id, { sid: SID_B })
          )
        )
      ).toBe('CONFLICT');
      expect(mockGrantLiveness).not.toHaveBeenCalled();
      expect(await widgetRow()).toEqual(bound);
    });

    test('refuses a takeover when the old row changed after UTS was asked', async () => {
      const first = await insertTestUser();
      const second = await insertTestUser();
      const push = `push-${crypto.randomUUID()}`;
      await data(
        await mutate(
          'user.registerPushToken',
          pushInput(push),
          await mobileToken(first.id, { sid: SID_A })
        )
      );
      // The old owner renews its row between the check and the write.
      mockGrantLiveness.mockImplementation(async () => {
        await db
          .update(user_push_tokens)
          .set({ updated_at: sql`now() + interval '1 second'` })
          .where(eq(user_push_tokens.token, push));
        return new Set();
      });

      const response = await mutate(
        'user.registerPushToken',
        pushInput(push),
        await mobileToken(second.id, { sid: SID_B })
      );

      expect(await errorCode(response)).toBe('CONFLICT');
      expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
    });

    describe('decided inside the token lock', () => {
      const lockKey = (kind: 'push' | 'activity', token: string) =>
        `${kind === 'push' ? 'user-push-token' : 'user-activity-token'}:${token}`;
      const lockToken = (
        kind: 'push' | 'activity',
        tx: Parameters<typeof lockPushToken>[0],
        token: string
      ) => (kind === 'push' ? lockPushToken(tx, token) : lockActivityToken(tx, token));
      /** Whether a transaction other than the caller's holds the token lock right now. */
      async function tokenLockHeld(kind: 'push' | 'activity', token: string): Promise<boolean> {
        const { rows } = await db.transaction(tx =>
          tx.execute<{ free: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey(kind, token)}, 0)) AS free`
          )
        );
        return rows[0]?.free === false;
      }
      /** Whether a request is queued behind the token lock. */
      async function tokenLockAwaited(kind: 'push' | 'activity', token: string): Promise<boolean> {
        const { rows } = await db.execute<{ waiting: boolean }>(
          sql`SELECT EXISTS (
            SELECT 1 FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${lockKey(kind, token)}, 0)
          ) AS waiting`
        );
        return rows[0]?.waiting === true;
      }
      /**
       * Holds the token lock in another transaction, runs `during(tx)` inside it, starts `request`,
       * waits until that request is queued behind the lock (or already answered without it), runs
       * `whileQueued`, then releases the lock.
       */
      async function behindHeldLock(
        kind: 'push' | 'activity',
        token: string,
        request: () => Promise<Response>,
        whileQueued: () => void,
        during?: (tx: Parameters<typeof lockPushToken>[0]) => Promise<unknown>
      ): Promise<Response> {
        const release = Promise.withResolvers<void>();
        const holding = Promise.withResolvers<void>();
        const holder = db.transaction(async tx => {
          await lockToken(kind, tx, token);
          await during?.(tx);
          holding.resolve();
          await release.promise;
        });
        await holding.promise;
        let answered = false;
        const pending = request().finally(() => {
          answered = true;
        });
        while (!answered && !(await tokenLockAwaited(kind, token))) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        whileQueued();
        release.resolve();
        await holder;
        return pending;
      }

      test.each(['push', 'activity'] as const)(
        'a %s takeover reads the rows under the lock before asking UTS, so a sign-out that lands while it waits is honored',
        async kind => {
          const first = await insertTestUser();
          const second = await insertTestUser();
          const token = `${kind}-${crypto.randomUUID()}`;
          const input = kind === 'push' ? pushInput(token) : deviceCard(token);
          const procedure =
            kind === 'push' ? 'user.registerPushToken' : 'user.registerActivityToken';
          await data(await mutate(procedure, input, await mobileToken(first.id, { sid: SID_A })));
          const secondToken = await mobileToken(second.id, { sid: SID_B });
          // The old grant is live until the old account signs out.
          let signedOut = false;
          const lockHeldWhenAsked: boolean[] = [];
          mockGrantLiveness.mockImplementation(async () => {
            lockHeldWhenAsked.push(await tokenLockHeld(kind, token));
            return signedOut ? new Set() : new Set([`${first.id}\u0000${SID_A}`]);
          });

          const response = await behindHeldLock(
            kind,
            token,
            () => mutate(procedure, input, secondToken),
            () => {
              // The sign-out lands after any read made before the lock, and before the lock.
              signedOut = true;
            }
          );

          await registration(response);
          expect(lockHeldWhenAsked).toEqual([false]);
          const owners =
            kind === 'push'
              ? await pushRow(token)
              : (await activityRowsOf(token)).map(({ userId, utsSid }) => ({ userId, utsSid }));
          expect(owners).toEqual([{ userId: second.id, utsSid: SID_B }]);
        }
      );

      test('a takeover never applies a not-live answer about a grant the row no longer holds', async () => {
        const first = await insertTestUser();
        const second = await insertTestUser();
        const push = `push-${crypto.randomUUID()}`;
        await data(
          await mutate(
            'user.registerPushToken',
            pushInput(push),
            await mobileToken(first.id, { sid: SID_A })
          )
        );
        // SID_A has ended; the old account's newer grant SID_A2 is live.
        mockGrantLiveness.mockImplementation(
          async (pairs: { user_id: string; sid: string }[]) =>
            new Set(
              pairs
                .filter(pair => pair.sid === SID_A2)
                .map(pair => `${pair.user_id}\u0000${pair.sid}`)
            )
        );

        const response = await behindHeldLock(
          'push',
          push,
          async () =>
            mutate(
              'user.registerPushToken',
              pushInput(push),
              await mobileToken(second.id, { sid: SID_B })
            ),
          () => {},
          // The old account re-registers under its newer grant while the takeover waits.
          tx =>
            tx
              .update(user_push_tokens)
              .set({ uts_sid: SID_A2, updated_at: sql`now()` })
              .where(eq(user_push_tokens.token, push))
        );

        expect(await errorCode(response)).toBe('CONFLICT');
        expect(mockGrantLiveness.mock.calls.map(([pairs]) => pairs)).toEqual([
          [{ user_id: first.id, sid: SID_A2 }],
        ]);
        expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A2 }]);
      });

      test(
        'a takeover UTS does not answer within the deadline is refused, changes nothing and frees the lock',
        async () => {
          const first = await insertTestUser();
          const second = await insertTestUser();
          const push = `push-${crypto.randomUUID()}`;
          await data(
            await mutate(
              'user.registerPushToken',
              pushInput(push),
              await mobileToken(first.id, { sid: SID_A })
            )
          );
          let aborted = false;
          mockGrantLiveness.mockImplementation(
            (_pairs: unknown, signal: AbortSignal) =>
              new Promise(resolve =>
                signal.addEventListener('abort', () => {
                  aborted = true;
                  // An answer after the deadline is never applied.
                  resolve(new Set());
                })
              )
          );

          const response = await mutate(
            'user.registerPushToken',
            pushInput(push),
            await mobileToken(second.id, { sid: SID_B })
          );

          expect(await errorCode(response)).toBe('SERVICE_UNAVAILABLE');
          expect(aborted).toBe(true);
          expect(await pushRow(push)).toEqual([{ userId: first.id, utsSid: SID_A }]);
          expect(await tokenLockHeld('push', push)).toBe(false);
        },
        GRANT_LIVENESS_DEADLINE_MS + 10_000
      );
    });
  });

  test("a legacy bearer still takes over another account's activity token", async () => {
    const first = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const second = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const activity = crypto.randomUUID().replaceAll('-', '');
    const input = {
      token: activity,
      kind: 'android_ongoing',
      platform: 'android',
      organizationId: null,
    };
    const legacy = (user: typeof first) =>
      generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    await data(await mutate('user.registerActivityToken', input, await legacy(first)));
    await data(await mutate('user.registerActivityToken', input, await legacy(second)));

    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
    const scoped = await mutate('user.registerActivityToken', input, await mobileToken(first.id));
    const [item] = (await scoped.json()) as BatchItem[];
    expect(item?.error?.data?.code).toBe('CONFLICT');
    expect(await activityOwners(activity)).toEqual([{ userId: second.id }]);
  });

  test('a legacy bearer keeps registering and retiring as before', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    const push = `push-${crypto.randomUUID()}`;
    const activity = crypto.randomUUID().replaceAll('-', '');

    await registerBoth(token, push, activity);
    expect(await pushOwners(push)).toEqual([{ userId: user.id }]);
    await data(await mutate('user.unregisterPushToken', { token: push }, token));
    await data(await mutate('user.unregisterActivityToken', { token: activity }, token));

    expect(await pushOwners(push)).toEqual([]);
    expect(await activityOwners(activity)).toEqual([]);
  });
});
