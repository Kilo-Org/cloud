import { createExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DispatchPushInput } from '@kilocode/notifications';
import * as dbClient from '@kilocode/db/client';
import type { WorkerDb } from '@kilocode/db/client';
import { drizzle } from 'drizzle-orm/pg-proxy';

import { NotificationsService } from '../index';

// Every id the reads bind carries `secret`, so a leaked database message would show it.
const USER_ID = 'usr_secret_id';
const SESSION_ID = 'ses_secret_id';
const ORGANIZATION_ID = 'org_secret_id';

// The session row is organization-bound, so the membership read runs after it.
function setupService(
  failingTable: 'cli_sessions_v2' | 'organization_memberships' | 'user_notification_preferences'
) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = drizzle(async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes(`from "${failingTable}"`)) throw new Error('connection reset');
    if (sql.includes('from "cli_sessions_v2"')) {
      return {
        rows: [
          sql.includes('"pr_url"')
            ? ['Title', ORGANIZATION_ID, null, null, null]
            : ['Title', ORGANIZATION_ID, null, null],
        ],
      };
    }
    if (sql.includes('from "user_notification_preferences"')) {
      return { rows: [] };
    }
    if (sql.includes('from "organization_memberships"')) {
      return { rows: [{ id: 'membership_1' }] };
    }
    throw new Error('unexpected query');
  });
  vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(db as unknown as WorkerDb);
  const dispatched: DispatchPushInput[] = [];
  const serviceEnv = {
    WORKER_ENV: 'production',
    HYPERDRIVE: { connectionString: 'postgres://test' },
    NOTIFICATION_CHANNEL_DO: {
      idFromName: (userId: string) => userId,
      get: () => ({
        dispatchPush: async (input: DispatchPushInput) => {
          dispatched.push(input);
          return { kind: 'no_tokens' };
        },
      }),
    },
  };
  const service = new NotificationsService(createExecutionContext(), serviceEnv as never);
  return { service, queries, dispatched };
}

describe('session notification RPC database failures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'sendAgentSessionNotification',
      'cli_sessions_v2',
      'session_lookup',
      (service: NotificationsService): Promise<unknown> =>
        service.sendAgentSessionNotification({
          userId: USER_ID,
          cliSessionId: SESSION_ID,
          notificationId: 'note_1',
          message: 'Please look',
        }),
    ],
    [
      'sendAgentSessionNotification',
      'organization_memberships',
      'organization_access_lookup',
      (service: NotificationsService): Promise<unknown> =>
        service.sendAgentSessionNotification({
          userId: USER_ID,
          cliSessionId: SESSION_ID,
          notificationId: 'note_1',
          message: 'Please look',
        }),
    ],
    [
      'sendCloudAgentSessionNotification',
      'cli_sessions_v2',
      'session_lookup',
      (service: NotificationsService): Promise<unknown> =>
        service.sendCloudAgentSessionNotification({
          userId: USER_ID,
          cliSessionId: SESSION_ID,
          executionId: 'exec_1',
          status: 'completed',
          body: 'Done',
        }),
    ],
    [
      'sendSessionReadyNotification',
      'organization_memberships',
      'organization_access_lookup',
      (service: NotificationsService): Promise<unknown> =>
        service.sendSessionReadyNotification({ userId: USER_ID, cliSessionId: SESSION_ID }),
    ],
  ] as const)(
    '%s rejects a failed %s read with only a fixed label',
    async (_rpc, failingTable, stage, call) => {
      const { service, queries, dispatched } = setupService(failingTable);

      const failure = await call(service).then(
        () => null,
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(Error);
      const error = failure instanceof Error ? failure : new Error('missing rejection');
      expect(error.message).toBe(`notifications_${stage}_failed (DrizzleQueryError)`);
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain(
        'secret'
      );
      // The failing read did bind the ids, so the label is what kept them out.
      // Preference reads can finish after the failing read now that the two
      // run concurrently, so locate the query by table rather than by position.
      const failingQuery = queries.find(query => query.sql.includes(`from "${failingTable}"`));
      expect(failingQuery?.sql).toContain(`from "${failingTable}"`);
      expect(JSON.stringify(failingQuery?.params)).toContain('secret');
      expect(dispatched).toEqual([]);
    }
  );

  it.each([
    [
      'sendCloudAgentSessionNotification',
      (service: NotificationsService): Promise<unknown> =>
        service.sendCloudAgentSessionNotification({
          userId: USER_ID,
          cliSessionId: SESSION_ID,
          executionId: 'exec_1',
          status: 'completed',
          body: 'Done',
        }),
    ],
    [
      'sendSessionReadyNotification',
      (service: NotificationsService): Promise<unknown> =>
        service.sendSessionReadyNotification({ userId: USER_ID, cliSessionId: SESSION_ID }),
    ],
  ] as const)(
    '%s fails closed on a failed preference read with a bounded, secret-free warning',
    async (_rpc, call) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { service, queries, dispatched } = setupService('user_notification_preferences');

      await expect(call(service)).resolves.toEqual({
        dispatched: false,
        reason: 'dispatch_failed',
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('cloud_agent_session_push_preference_lookup_failed', {
        event: 'cloud_agent_session_push_preference_lookup_failed',
        stage: 'preference_lookup',
        errorClass: 'DrizzleQueryError',
        error: 'notifications_preference_lookup_failed (DrizzleQueryError)',
      });
      const serialized = JSON.stringify(warnSpy.mock.calls);
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('connection reset');
      expect(
        queries.some(query => query.sql.includes('from "user_notification_preferences"'))
      ).toBe(true);
      expect(dispatched).toEqual([]);
    }
  );
});
