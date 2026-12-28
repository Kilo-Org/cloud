/**
 * @jest-environment node
 *
 * A scoped complete snapshot must succeed on legacy reads when Session Sync is intentionally
 * unconfigured: the hosted phase is skipped, not treated as an incomplete read.
 */
/* eslint-disable import/first -- the fakes must be installed before the module under test loads */

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  SESSION_INGEST_WORKER_URL: 'https://session-ingest.test',
}));

jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: async () => 'test-token',
}));

jest.mock('@/lib/session-ingest-web-request', () => ({
  assertSessionIngestWebDestination: () => {},
  sessionIngestWebRequest: async (path: string) => ({
    url: `https://session-ingest.test${path}`,
    init: {
      headers: {
        Authorization: 'Bearer test-token',
        'x-kilo-service-authorization': 'Bearer fixture-sts-service',
      },
      redirect: 'error' as const,
    },
  }),
}));

const hostedState = { configured: false };
jest.mock('@/lib/cloud-agent/session-sync-summaries', () => ({
  hostedSummariesConfigured: () => hostedState.configured,
}));

const readHostedSessionCandidates = jest.fn();
jest.mock('./cloud-agent/hosted-session-rows', () => ({
  readHostedSessionCandidates: (...args: Parameters<typeof readHostedSessionCandidates>) =>
    readHostedSessionCandidates(...args),
}));

jest.mock('@/lib/bounded-service-fetch', () => ({
  ...jest.requireActual('@/lib/bounded-service-fetch'),
  fetchWithinBudget: async () => Response.json({ sessions: [] }),
}));

const chain: Record<string, jest.Mock> = {
  from: jest.fn((): unknown => chain),
  leftJoin: jest.fn((): unknown => chain),
  leftJoinLateral: jest.fn((): unknown => chain),
  where: jest.fn((): unknown => chain),
  orderBy: jest.fn((): unknown => chain),
  limit: jest.fn(async () => []),
};
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return { select: () => chain };
  },
}));

jest.mock('@/lib/session-associated-pr', () => {
  const actual = jest.requireActual('@/lib/session-associated-pr');
  return { ...actual, formatAssociatedPr: () => null };
});

import { listActiveSessions } from './active-sessions-list';

beforeEach(() => {
  hostedState.configured = false;
  readHostedSessionCandidates.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('listActiveSessions without Session Sync', () => {
  it('answers a complete snapshot from legacy reads', async () => {
    await expect(
      listActiveSessions({
        userId: 'user-1',
        organizationId: null,
        includeCloudAgentSessions: true,
        requireCompleteSnapshot: true,
      })
    ).resolves.toEqual({ sessions: [] });
    expect(readHostedSessionCandidates).not.toHaveBeenCalled();
  });

  it('rejects a complete snapshot when a configured hosted read fails', async () => {
    hostedState.configured = true;
    readHostedSessionCandidates.mockResolvedValue({ ok: false, candidates: [] });

    await expect(
      listActiveSessions({
        userId: 'user-1',
        organizationId: null,
        includeCloudAgentSessions: true,
        requireCompleteSnapshot: true,
      })
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });
});
