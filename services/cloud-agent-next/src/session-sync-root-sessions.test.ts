import { beforeEach, describe, expect, it, vi } from 'vitest';

const pgResults = vi.hoisted(() => ({ rows: [] as unknown[][], error: null as Error | null }));
const warn = vi.hoisted(() => vi.fn());
const summaries = vi.hoisted(() => ({ value: [] as unknown[], fail: false }));

vi.mock('./db/pg.js', () => ({
  getPgDb: () => ({
    select: () => {
      if (pgResults.error !== null) throw pgResults.error;
      const rows = pgResults.rows.shift() ?? [];
      const chain: Record<string, unknown> = {
        from: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        then: (resolve: (value: unknown) => unknown) => resolve(rows),
      };
      return chain;
    },
  }),
}));

vi.mock('@kilocode/worker-utils/sts-sender', () => ({
  readStsToken: async () => ({ kind: 'token', token: 'summary-token' }),
}));

vi.mock('@kilocode/worker-utils/session-sync-internal-client', () => ({
  createSessionSyncInternalClient: () => ({
    listSessionSummaries: async () =>
      summaries.fail
        ? { ok: false, code: 'transport_error' }
        : { ok: true, value: { summaries: summaries.value, nextCursor: null } },
  }),
}));

vi.mock('./logger.js', () => ({
  logger: {
    withFields: (fields: unknown) => ({
      warn: (message: string) => warn({ fields, message }),
      error: (message: string) => warn({ fields, message }),
    }),
  },
}));

import { listHostedRootSessions } from './session-sync-root-sessions.js';

const env = {
  SESSION_SYNC: { fetch: async () => Response.json({}) },
  STS: { mintTokens: async () => ({ status: 'unavailable' }) },
  HYPERDRIVE: { connectionString: 'postgres://fixture' },
} as never;

const USER_ID = 'user-1';
const SESSION_ID = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const CLOUD_ID = 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function summary() {
  return {
    sessionID: SESSION_ID,
    tenant: { type: 'user', id: USER_ID },
    title: 'Hosted chat',
    status: 'idle',
    statusUpdatedAt: null,
    createdAt: 1,
    updatedAt: 2,
    lastActivityAt: 2,
    cloudAgentSessionId: CLOUD_ID,
    createdOnPlatform: 'cloud-agent-web',
  };
}

beforeEach(() => {
  pgResults.rows = [];
  pgResults.error = null;
  warn.mockReset();
  summaries.value = [summary()];
  summaries.fail = false;
});

describe('listHostedRootSessions discovery', () => {
  it('drops an unsafe repository URL and an invalid branch from the retired row', async () => {
    pgResults.rows = [
      [],
      [
        {
          sessionId: SESSION_ID,
          profileId: 'profile-1',
          gitUrl: 'javascript:alert(1)',
          gitBranch: 'bad\u0001branch',
        },
      ],
    ];

    const page = await listHostedRootSessions(env, undefined, {
      userId: USER_ID,
      organizationId: null,
      limit: 100,
    });

    expect(page?.items).toHaveLength(1);
    expect(page?.items[0]).toMatchObject({
      gitUrl: null,
      gitBranch: null,
      profileId: 'profile-1',
    });
  });

  it('answers unavailable and logs a fixed reason when discovery fails', async () => {
    pgResults.error = new Error(`password=secret user=${USER_ID}`);

    await expect(
      listHostedRootSessions(env, undefined, {
        userId: USER_ID,
        organizationId: null,
        limit: 100,
      })
    ).resolves.toBeNull();

    const logged = warn.mock.calls.map(call => JSON.stringify(call[0])).join('\n');
    expect(logged).toContain('discovery_failed');
    expect(logged).not.toContain(USER_ID);
    expect(logged).not.toContain('password');
  });
});
