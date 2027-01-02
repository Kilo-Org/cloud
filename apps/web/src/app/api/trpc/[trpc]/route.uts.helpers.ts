export const mockVerifierState = jest.fn();
export const mockHeaders = jest.fn<Promise<Headers>, []>();
export const mockBrowserSessionSetup = jest.fn();
export const mockReadBrowserSession = jest.fn();
export const mockSsoDecision = jest.fn();
export const mockSetTag = jest.fn();
export const mockWidgetPrincipal = jest.fn<Promise<HomeWidgetPrincipal>, []>();
export const mockGrantLiveness = jest.fn();
let mockDeadlineMs: number | undefined;
export const mockOrgPendingRead = jest.fn();
/** Account ids whose read runs a real query that fails in the database. */
export const mockFailingAccountReads = new Set<string>();
let mockReplicaSelect: typeof drizzleDb.select | undefined;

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
    findUserWithSsoAuthority: (userId: string, connection?: typeof drizzleDb) => Promise<unknown>;
  }>('@kilocode/web-shared/lib/uts-bff/user-sso-authority');
  const { and, eq, sql } = jest.requireActual<typeof DrizzleOrm>('drizzle-orm');
  const { kilocode_users } = jest.requireActual<typeof DbSchema>('@kilocode/db/schema');
  return {
    ...actual,
    findUserWithSsoAuthority: (userId: string, fromDb?: typeof drizzleDb) => {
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
export const mockGenerateApiToken = jest.fn();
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

export const mockPage = jest.fn();
jest.mock('@/lib/session-ingest-client', () => ({
  ...jest.requireActual('@/lib/session-ingest-client'),
  fetchSessionMessagesPage: (...args: unknown[]) => mockPage(...args),
}));
export const mockSessionIngestCredential = jest.fn();
jest.mock('@/lib/auth/interactive-session-ingest', () => ({
  ...jest.requireActual('@/lib/auth/interactive-session-ingest'),
  sessionIngestUserCredential: (...args: unknown[]) => mockSessionIngestCredential(...args),
}));
import { afterEach, beforeAll, beforeEach } from '@jest/globals';
import { GET as trpcGet, POST as trpcPost } from './route';
import type { HomeWidgetPrincipal } from '@/lib/auth/home-widget-uts-receiver';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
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
import type { db as drizzleDb } from '@kilocode/web-shared/lib/drizzle';
import type * as WebDb from '@kilocode/web-shared/lib/drizzle';
import type * as DbSchema from '@kilocode/db/schema';
import type * as DrizzleOrm from 'drizzle-orm';
import type * as EventService from '@kilocode/event-service';
import type * as FindUserById from '@kilocode/web-shared/lib/user/find-user-by-id';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import { rootRouter } from '@/routers/root-router';
import { collectCatalogLeaves } from '@/scripts/mcp-catalog/catalog';

export let fixture: UtsFixture;
export let policyFixture: UtsFixture;
export let feed: UtsFixtureFeed;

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

export function setFeed(next: UtsFixtureFeed): void {
  feed = next;
}

export function setMockReplicaSelect(next: typeof drizzleDb.select | undefined): void {
  mockReplicaSelect = next;
}

export function setMockDeadlineMs(next: number | undefined): void {
  mockDeadlineMs = next;
}

/** Registers the fixture initialization and per-test mock reset for one test file. */
export function installRouteUtsLifecycle(): void {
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
}

/** A real `/api/trpc` batch GET through `fetchRequestHandler`. */
export function trpcBatch(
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
export function trpcMutation(path: string, token: string | null): Promise<Response> {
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
export function trpcPostBatch(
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
export function useRegisteredPolicy(): void {
  mockVerifierState.mockReturnValue({
    status: 'ready',
    verifier: createKiloApiUserVerifier(policyFixture.transport(feed)),
    issuer: UTS_FIXTURE_ISSUER,
    resource: UTS_FIXTURE_RESOURCE,
    prewarmFeedToken: () => {},
  });
}
export function getSingle(path: string, token: string, input?: unknown) {
  const headers = new Headers({ authorization: `Bearer ${token}` });
  const url = new URL(`http://localhost:3000/api/trpc/${path}`);
  if (input !== undefined) url.searchParams.set('input', JSON.stringify(input));
  return trpcGet(new Request(url, { headers }));
}

export function postSingle(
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
export const JSONL = { 'trpc-accept': 'application/jsonl' };

export const METADATA_URL = `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`;

export type BatchItem = {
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

export const procedureKinds = new Map(
  collectCatalogLeaves(rootRouter).map(leaf => [leaf.path, leaf.type])
);
