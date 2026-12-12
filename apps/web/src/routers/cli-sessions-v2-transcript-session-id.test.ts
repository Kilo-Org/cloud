/**
 * Transcript reads by session id must answer NOT_FOUND when no owned row matches and the id
 * cannot name a Session Sync session. This suite enables the hosted-summary lookup the way
 * production does and drives all three reads through the real access check, so a validation error
 * in the lookup cannot come back as a server error. An owned row keeps its older, non-`ses` id and
 * still loads through the stored-id reader.
 */
/* eslint-disable import/first -- the fakes must be installed before the router modules load */

const mockServiceSenderHeaders = jest.fn();

jest.mock('@/lib/web-config.server', () => {
  const actual = jest.requireActual('@/lib/web-config.server') as Record<string, unknown>;
  return { ...actual, SESSION_SYNC_WORKER_URL: 'http://127.0.0.1:11917' };
});

jest.mock('@kilocode/web-shared/lib/service-sender-auth', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/service-sender-auth') as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    serviceSenderHeaders: (...args: unknown[]) => mockServiceSenderHeaders(...args),
  };
});

jest.mock('@/lib/session-ingest-client', () => {
  const actual = jest.requireActual('@/lib/session-ingest-client') as Record<string, unknown>;
  return {
    ...actual,
    fetchSessionSnapshot: jest.fn(),
    fetchSessionMessagesPage: jest.fn(),
    fetchSessionDiff: jest.fn(),
  };
});

jest.mock('@/lib/auth/interactive-session-ingest', () => {
  const actual = jest.requireActual('@/lib/auth/interactive-session-ingest') as Record<
    string,
    unknown
  >;
  return {
    ...actual,
    sessionIngestUserCredential: jest.fn(async () => 'test-session-ingest-credential'),
  };
});

import { eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { cli_sessions_v2, type User } from '@kilocode/db/schema';
import { createCallerForUser } from '@/routers/test-utils';
import { hostedSummariesConfigured } from '@/lib/cloud-agent/session-sync-summaries';
import {
  fetchSessionDiff,
  fetchSessionMessagesPage,
  fetchSessionSnapshot,
} from '@/lib/session-ingest-client';

/** A Cloud Agent workspace id: a valid stored-id shape, but not a Session Sync session id. */
const UNMATCHED_FOREIGN_ID = 'workspace_11111111-1111-4111-8111-111111111111';
/** An older stored id, kept by a row created before the `ses_` shape was issued. */
const STORED_LEGACY_ID = 'legacy-session-1';

let user: User;
const originalRuntimeEnv = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};

function restoreRuntimeEnv(): void {
  for (const [name, value] of Object.entries(originalRuntimeEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

beforeAll(async () => {
  user = await insertTestUser({
    google_user_email: 'cli-sessions-transcript-id@example.com',
    google_user_name: 'Transcript Session Id User',
  });
});

beforeEach(() => {
  // A loopback sender URL is allowed only outside Vercel, and the summary sender must mint.
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  mockServiceSenderHeaders.mockResolvedValue({ Authorization: 'Bearer test-token' });
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.mocked(fetchSessionSnapshot).mockReset();
  jest.mocked(fetchSessionMessagesPage).mockReset();
  jest.mocked(fetchSessionDiff).mockReset();
});

afterEach(async () => {
  await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
  jest.restoreAllMocks();
});

afterAll(restoreRuntimeEnv);

type Caller = Awaited<ReturnType<typeof createCallerForUser>>;

describe('transcript reads with the hosted summary lookup enabled', () => {
  it('enables the hosted summary lookup for this suite', () => {
    expect(hostedSummariesConfigured()).toBe(true);
  });

  it.each([
    [
      'getSessionMessages',
      (caller: Caller, sessionId: string) =>
        caller.cliSessionsV2.getSessionMessages({ session_id: sessionId }),
    ],
    [
      'getSessionMessagesPage',
      (caller: Caller, sessionId: string) =>
        caller.cliSessionsV2.getSessionMessagesPage({ session_id: sessionId, limit: 50 }),
    ],
    [
      'getSessionDiff',
      (caller: Caller, sessionId: string) =>
        caller.cliSessionsV2.getSessionDiff({ session_id: sessionId }),
    ],
  ] as const)(
    '%s answers NOT_FOUND for an unmatched id that is not a Session Sync session id',
    async (_name, read) => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      const caller = await createCallerForUser(user.id);

      await expect(read(caller, UNMATCHED_FOREIGN_ID)).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      expect(fetchSpy).not.toHaveBeenCalled();
    }
  );

  it('opens an owned session whose stored id is not ses-prefixed', async () => {
    await db.insert(cli_sessions_v2).values({
      session_id: STORED_LEGACY_ID,
      kilo_user_id: user.id,
      created_on_platform: 'cloud-agent',
    });
    jest.mocked(fetchSessionSnapshot).mockResolvedValue({
      info: { id: STORED_LEGACY_ID },
      messages: [],
    });
    jest.mocked(fetchSessionMessagesPage).mockResolvedValue({
      kiloSessionId: STORED_LEGACY_ID,
      history: null,
    });
    jest.mocked(fetchSessionDiff).mockResolvedValue({ kind: 'value', files: [] });
    const caller = await createCallerForUser(user.id);

    await expect(
      caller.cliSessionsV2.getSessionMessages({ session_id: STORED_LEGACY_ID })
    ).resolves.toEqual({ info: { id: STORED_LEGACY_ID }, messages: [] });
    await expect(
      caller.cliSessionsV2.getSessionMessagesPage({ session_id: STORED_LEGACY_ID, limit: 50 })
    ).resolves.toMatchObject({ kiloSessionId: STORED_LEGACY_ID, history: null });
    await expect(
      caller.cliSessionsV2.getSessionDiff({ session_id: STORED_LEGACY_ID })
    ).resolves.toEqual({ kind: 'files', files: [] });

    expect(fetchSessionSnapshot).toHaveBeenCalledWith(STORED_LEGACY_ID, expect.anything());
    expect(fetchSessionMessagesPage).toHaveBeenCalledWith(
      STORED_LEGACY_ID,
      expect.anything(),
      expect.anything()
    );
    expect(fetchSessionDiff).toHaveBeenCalledWith(STORED_LEGACY_ID, user.id);
    expect(mockServiceSenderHeaders).not.toHaveBeenCalled();
  });
});
