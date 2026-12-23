/**
 * @jest-environment node
 *
 * A replay that ends in a non-OK answer is one terminal outcome. The complete-
 * snapshot branch throws an `ActiveSessionsReadError` after the response branch
 * has already recorded the failure; the catch must not record a second one.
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

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    select: () => {
      throw new Error('the failure branch must not fall through to a database read');
    },
  },
}));

jest.mock('@/lib/session-associated-pr', () => {
  const { z } = jest.requireActual('zod');
  const actual = jest.requireActual('@/lib/session-associated-pr');
  return {
    sessionAssociatedPr: actual.sessionAssociatedPr,
    associatedPrSchema: z.object({}).passthrough(),
    formatAssociatedPr: () => null,
  };
});

import { listActiveSessions } from './active-sessions-list';

function connectFailure() {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    }),
  });
}

describe('active sessions replay outcomes', () => {
  it('records exactly one procedure error for a non-OK complete-snapshot replay', async () => {
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(connectFailure())
      .mockResolvedValueOnce(new Response('upstream unavailable', { status: 503 }));
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      await expect(
        listActiveSessions({
          userId: 'user-1',
          organizationId: null,
          includeCloudAgentSessions: false,
          requireCompleteSnapshot: true,
        })
      ).rejects.toBeInstanceOf(Error);

      const lines = log.mock.calls
        .map(call => {
          try {
            return JSON.parse(String(call[0])) as Record<string, unknown>;
          } catch {
            return undefined;
          }
        })
        .filter((line): line is Record<string, unknown> => line?.type === 'worker_connect_retry');
      const procedure = lines.filter(line => line.event === 'procedure');
      expect(procedure).toHaveLength(1);
      expect(procedure[0]).toMatchObject({
        destination: 'session-ingest',
        procedure: 'active_sessions_list',
        outcome: 'error',
        errorKind: 'transport',
        statusClass: '5xx',
      });
      expect(lines).toContainEqual(expect.objectContaining({ event: 'dispatch' }));
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'transport', outcome: 'response', statusClass: '5xx' })
      );
    } finally {
      log.mockRestore();
      fetchMock.mockRestore();
    }
  });
});
