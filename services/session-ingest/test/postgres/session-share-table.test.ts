import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import { testSts } from '../../src/sts-test-fixture';
import {
  resolveSessionShareToken,
  signSessionShareToken,
  type SessionShareTokenEnv,
} from '../../src/services/session-share-token';

const SECRET = 'session-share-secret-for-tests-32-bytes';
const USER_ID = 'oauth/shared-session-owner';
const SESSION_ID = 'ses_12345678901234567890123456';
const CLOUD_SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const LIVE_PUBLIC_ID = '11111111-1111-4111-8111-111111111111';
const ROTATED_PUBLIC_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-08-19T10:00:00.000Z');

let client: ReturnType<typeof createDrizzleClient>;

function makeEnv(): SessionShareTokenEnv {
  return {
    STS: testSts({ SESSION_SHARE_JWT_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }),
    SESSION_SHARE_TOKEN_MIN_IAT: '0',
    HYPERDRIVE: { connectionString: process.env.POSTGRES_URL ?? '' },
  };
}

async function tokenFor(publicId: string): Promise<string> {
  return signSessionShareToken(
    makeEnv(),
    { sessionId: SESSION_ID, publicId, include_new_messages: false },
    { now: () => NOW }
  );
}

async function insertShared(publicId: string, revokedAt: string | null) {
  await client.db.execute(sql`
    INSERT INTO shared_cloud_agent_sessions
      (public_id, kilo_user_id, organization_id, session_id, cloud_agent_session_id, created_at, revoked_at)
    VALUES
      (${publicId}::uuid, ${USER_ID}, NULL, ${SESSION_ID}, ${CLOUD_SESSION_ID}, now(), ${revokedAt})
  `);
}

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The session share tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  await client.db.execute(sql`CREATE TEMP TABLE kilocode_users (
    id text PRIMARY KEY,
    google_user_name text
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE organizations (
    id uuid PRIMARY KEY,
    parent_organization_id uuid,
    deleted_at timestamptz
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE organization_memberships (
    id uuid PRIMARY KEY,
    organization_id uuid NOT NULL,
    kilo_user_id text NOT NULL,
    role text NOT NULL
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE cli_sessions_v2 (
    session_id text NOT NULL,
    kilo_user_id text NOT NULL,
    organization_id uuid,
    cloud_agent_session_id text,
    title text,
    git_url text,
    git_branch text,
    public_id uuid,
    created_at timestamptz NOT NULL
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE shared_cloud_agent_sessions (
    public_id uuid PRIMARY KEY,
    kilo_user_id text NOT NULL,
    organization_id uuid,
    session_id text NOT NULL,
    cloud_agent_session_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE cloud_agent_worktrees (
    worktree_id text PRIMARY KEY,
    kilo_user_id text NOT NULL,
    organization_id uuid,
    deletion_started_at timestamptz,
    deletion_completed_at timestamptz,
    git_url text,
    git_branch text,
    session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
  )`);
  await client.db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_name) VALUES (${USER_ID}, 'Shared owner')
  `);
});

beforeEach(async () => {
  await client.db.execute(sql`DELETE FROM shared_cloud_agent_sessions`);
  await client.db.execute(sql`DELETE FROM cli_sessions_v2`);
  await client.db.execute(sql`DELETE FROM cloud_agent_worktrees`);
});

afterAll(async () => {
  vi.clearAllMocks();
});

describe('shared_cloud_agent_sessions share lookup', () => {
  it('resolves a live hosted share with no cli_sessions_v2 row', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);

    const resolved = await resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), {
      now: () => NOW,
    });

    expect(resolved).toMatchObject({
      sessionId: SESSION_ID,
      publicId: LIVE_PUBLIC_ID,
      kiloUserId: USER_ID,
      organizationId: null,
      ownerName: 'Shared owner',
      hosted: true,
      cloudAgentSessionId: CLOUD_SESSION_ID,
      includeNewMessages: false,
      syncRevision: null,
    });
  });

  it('does not resolve a revoked share', async () => {
    await insertShared(LIVE_PUBLIC_ID, NOW.toISOString());

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
  });

  it('does not resolve the old token after a rotation, but resolves the new one', async () => {
    const rotatedAt = NOW.toISOString();
    await insertShared(LIVE_PUBLIC_ID, rotatedAt);
    await insertShared(ROTATED_PUBLIC_ID, null);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(ROTATED_PUBLIC_ID), { now: () => NOW })
    ).resolves.toMatchObject({ publicId: ROTATED_PUBLIC_ID, hosted: true });
  });

  it('still resolves a legacy cli_sessions_v2 generation', async () => {
    const legacyPublicId = '33333333-3333-4333-8333-333333333333';
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2
        (session_id, kilo_user_id, organization_id, cloud_agent_session_id, title, public_id, created_at)
      VALUES
        (${SESSION_ID}, ${USER_ID}, NULL, NULL, 'Legacy title', ${legacyPublicId}::uuid, now())
    `);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(legacyPublicId), { now: () => NOW })
    ).resolves.toMatchObject({
      title: 'Legacy title',
      hosted: false,
      cloudAgentSessionId: null,
    });
  });
});
