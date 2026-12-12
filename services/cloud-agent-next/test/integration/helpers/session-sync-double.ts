/**
 * In-memory `SESSION_SYNC` and `STS` doubles for the Workers-runtime integration suite.
 *
 * `wrangler.test.jsonc` binds no Session Sync service, no STS broker and no Postgres database, so
 * the real `/kilo/session` reader is otherwise refused before it reads its tenant. This double
 * keeps that reader exercisable: it serves one tenant's summary page from the facade Durable
 * Object's own storage and records every list request, so a test can prove which tenant the
 * facade asked for. Only the tenant list route is modeled; every other route answers 501.
 */
import type {
  SessionSummary,
  SessionSyncTenant,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import type { Env } from '../../../src/types.js';

export const TEST_SESSION_SYNC_SUMMARIES_KEY = 'test:session-sync:summaries';
export const TEST_SESSION_SYNC_REQUESTS_KEY = 'test:session-sync:requests';

type StorageLike = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;

/** One recorded summary list request, in the order the facade made them. */
export type TestSessionSyncListRequest = {
  tenant: SessionSyncTenant;
  cloudAgentOnly: boolean;
};

const LIST_PATH = /^\/internal\/users\/[^/]+\/sessions\/list$/;

export async function writeTestSessionSyncSummaries(
  storage: StorageLike,
  summaries: readonly SessionSummary[]
): Promise<void> {
  await storage.put(TEST_SESSION_SYNC_SUMMARIES_KEY, [...summaries]);
}

export async function readTestSessionSyncRequests(
  storage: StorageLike
): Promise<TestSessionSyncListRequest[]> {
  return (await storage.get<TestSessionSyncListRequest[]>(TEST_SESSION_SYNC_REQUESTS_KEY)) ?? [];
}

export function clearTestSessionSyncState(storage: StorageLike): Promise<void> {
  return storage.delete([TEST_SESSION_SYNC_SUMMARIES_KEY, TEST_SESSION_SYNC_REQUESTS_KEY]);
}

function sameTenant(left: SessionSyncTenant, right: SessionSyncTenant): boolean {
  return left.type === right.type && left.id === right.id;
}

export function createTestSessionSyncDouble(storage: StorageLike): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method !== 'POST' || !LIST_PATH.test(url.pathname)) {
        return new Response('SESSION_SYNC route is not modeled by the integration test double', {
          status: 501,
        });
      }
      const body = (await request.json()) as {
        tenant?: SessionSyncTenant;
        cloudAgentOnly?: boolean;
      };
      if (body.tenant === undefined) {
        return new Response('tenant is required', { status: 400 });
      }
      const requests = await readTestSessionSyncRequests(storage);
      requests.push({ tenant: body.tenant, cloudAgentOnly: body.cloudAgentOnly === true });
      await storage.put(TEST_SESSION_SYNC_REQUESTS_KEY, requests);
      const summaries =
        (await storage.get<SessionSummary[]>(TEST_SESSION_SYNC_SUMMARIES_KEY)) ?? [];
      return Response.json({
        summaries: summaries.filter(summary => sameTenant(summary.tenant, body.tenant)),
        nextCursor: null,
      });
    },
    connect: () => {
      throw new Error('connect is not implemented on the test SESSION_SYNC double');
    },
  } as unknown as Fetcher;
}

/**
 * The STS broker as the facade uses it: one issued summary token per requested audience. The
 * tenant read only sends the token, so the token value never leaves this fixture.
 */
export function createTestStsDouble(): NonNullable<Env['STS']> {
  return {
    async mintTokens(request) {
      return {
        status: 'ok',
        tokens: request.tokens.map(entry => ({
          status: 'issued' as const,
          audience: entry.audience,
          scope: entry.scope,
          token: 'test-session-sync-summaries-token',
          jti: 'test-session-sync-summaries-jti',
          expiresAt: Math.floor(Date.now() / 1000) + 600,
        })),
      };
    },
    async getBundle() {
      throw new Error('getBundle is not modeled by the integration test double');
    },
  } as NonNullable<Env['STS']>;
}
