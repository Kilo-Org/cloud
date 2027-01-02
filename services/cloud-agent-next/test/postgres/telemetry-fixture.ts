import { randomUUID } from 'node:crypto';
import { createDrizzleClient, getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { eq } from 'drizzle-orm';
import { cli_sessions_v2, cloud_agent_sessions, kilocode_users } from '@kilocode/db/schema';

export function requirePostgresUrl(): string {
  const url = process.env.POSTGRES_URL;
  if (!url) throw new Error('Set POSTGRES_URL to a migrated test database');
  return url;
}

export const uniqueKiloSessionId = () => `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
export const uniqueMessageId = () => `msg_${randomUUID().replace(/-/g, '')}`;
export const uniqueSessionId = (plane: 'agent' | 'workspace') => `${plane}_${randomUUID()}`;

export function createTelemetryFixture() {
  let connectionString: string;
  let reader: WorkerDb;
  let writer: ReturnType<typeof createDrizzleClient>;
  let originUserId: string;
  const trackedSessionIds: string[] = [];

  async function setup(): Promise<void> {
    connectionString = requirePostgresUrl();
    reader = getWorkerDb(connectionString);
    writer = createDrizzleClient({ connectionString, ssl: false });
    originUserId = `oauth/test-origin-${randomUUID()}`;
    await writer.db.insert(kilocode_users).values({
      id: originUserId,
      google_user_email: `origin-${randomUUID()}@example.test`,
      google_user_name: 'Origin fixture',
      google_user_image_url: '',
      stripe_customer_id: '',
      api_token_pepper: null,
    });
  }

  async function insertOrigin(
    cloudAgentSessionId: string,
    kiloSessionId: string,
    createdOnPlatform: string
  ): Promise<void> {
    await writer.db.insert(cli_sessions_v2).values({
      session_id: kiloSessionId,
      kilo_user_id: originUserId,
      cloud_agent_session_id: cloudAgentSessionId,
      created_on_platform: createdOnPlatform,
    });
  }

  function trackSession(sessionId: string): void {
    trackedSessionIds.push(sessionId);
  }

  async function insertSession(
    sessionId: string,
    createdAt: string,
    createdOnPlatform?: string
  ): Promise<string> {
    trackSession(sessionId);
    const initialMessageId = uniqueMessageId();
    const kiloSessionId = uniqueKiloSessionId();
    await writer.db.insert(cloud_agent_sessions).values({
      cloud_agent_session_id: sessionId,
      kilo_session_id: kiloSessionId,
      initial_message_id: initialMessageId,
      created_at: createdAt,
    });
    if (createdOnPlatform !== undefined) {
      await insertOrigin(sessionId, kiloSessionId, createdOnPlatform);
    }
    return initialMessageId;
  }

  async function cleanupTrackedSessions(): Promise<void> {
    const ids = trackedSessionIds.splice(0);
    if (ids.length === 0) return;
    for (const id of ids) {
      await writer.db
        .delete(cloud_agent_sessions)
        .where(eq(cloud_agent_sessions.cloud_agent_session_id, id));
    }
  }

  async function teardown(): Promise<void> {
    await writer.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, originUserId));
    await writer.db.delete(kilocode_users).where(eq(kilocode_users.id, originUserId));
    await writer.pool.end();
    const readerPool = (reader as unknown as { $client?: { end: () => Promise<void> } }).$client;
    await readerPool?.end();
  }

  return {
    setup,
    insertOrigin,
    trackSession,
    insertSession,
    cleanupTrackedSessions,
    teardown,
    get connectionString() {
      return connectionString;
    },
    get reader() {
      return reader;
    },
    get writer() {
      return writer;
    },
    get originUserId() {
      return originUserId;
    },
  };
}

export type TelemetryFixture = ReturnType<typeof createTelemetryFixture>;
