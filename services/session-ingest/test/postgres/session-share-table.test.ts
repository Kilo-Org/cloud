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

async function insertLegacyGeneration(publicId: string | null) {
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2
      (session_id, kilo_user_id, organization_id, cloud_agent_session_id, title, public_id, created_at)
    VALUES
      (${SESSION_ID}, ${USER_ID}, NULL, ${CLOUD_SESSION_ID}, 'Legacy title', ${publicId}::uuid, now())
  `);
}

async function shareRowRevoked(publicId: string): Promise<boolean> {
  const result = await client.db.execute(sql`
    SELECT revoked_at FROM shared_cloud_agent_sessions WHERE public_id = ${publicId}::uuid
  `);
  const [row] = result.rows as { revoked_at: string | null }[];
  return row?.revoked_at !== null && row?.revoked_at !== undefined;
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
  await client.db.execute(sql`CREATE TEMP TABLE cli_session_retirements (
    kilo_user_id text NOT NULL,
    session_id text NOT NULL,
    erase_root_session_id text,
    erase_after timestamptz
  )`);
  await client.db.execute(sql`CREATE TEMP TABLE operation_ledgers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kilo_user_id text NOT NULL,
    domain text NOT NULL,
    intent text NOT NULL,
    operation_key text NOT NULL,
    organization_id text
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

  it('does not revive a backfilled share after the legacy generation is cleared', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);
    await insertLegacyGeneration(null);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
    await expect(shareRowRevoked(LIVE_PUBLIC_ID)).resolves.toBe(true);
  });

  it('does not revive a backfilled share after the legacy generation rotates', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);
    await insertLegacyGeneration(ROTATED_PUBLIC_ID);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
    await expect(shareRowRevoked(LIVE_PUBLIC_ID)).resolves.toBe(true);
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

  it('keeps an organization share revoked after the removed member rejoins', async () => {
    const organizationId = '44444444-4444-4444-8444-444444444444';
    const membershipId = crypto.randomUUID();
    await client.db.execute(sql`
      INSERT INTO organizations (id) VALUES (${organizationId}::uuid)
    `);
    await client.db.execute(sql`
      INSERT INTO organization_memberships (id, organization_id, kilo_user_id, role)
      VALUES (${membershipId}::uuid, ${organizationId}::uuid, ${USER_ID}, 'member')
    `);
    await client.db.execute(sql`
      INSERT INTO shared_cloud_agent_sessions
        (public_id, kilo_user_id, organization_id, session_id, cloud_agent_session_id, created_at, revoked_at)
      VALUES
        (${LIVE_PUBLIC_ID}::uuid, ${USER_ID}, ${organizationId}::uuid, ${SESSION_ID}, ${CLOUD_SESSION_ID}, now(), NULL)
    `);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toMatchObject({ publicId: LIVE_PUBLIC_ID, organizationId });

    // The removal transaction revokes the share row and clears the membership; a later rejoin
    // must not restore the link.
    await client.db.execute(sql`
      UPDATE shared_cloud_agent_sessions SET revoked_at = now()
      WHERE organization_id = ${organizationId}::uuid
    `);
    await client.db.execute(sql`
      DELETE FROM organization_memberships WHERE organization_id = ${organizationId}::uuid
    `);
    await client.db.execute(sql`
      INSERT INTO organization_memberships (id, organization_id, kilo_user_id, role)
      VALUES (${crypto.randomUUID()}::uuid, ${organizationId}::uuid, ${USER_ID}, 'member')
    `);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();

    await client.db.execute(sql`
      DELETE FROM organization_memberships WHERE organization_id = ${organizationId}::uuid
    `);
    await client.db.execute(sql`DELETE FROM organizations WHERE id = ${organizationId}::uuid`);
  });

  it('does not revive a revoked backfilled share after the session is deleted', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);
    // The user rotated the legacy generation, then deleted the session before anyone opened the
    // old link. No legacy row remains, so the retirement record is the deletion fence.
    await insertLegacyGeneration(ROTATED_PUBLIC_ID);
    await client.db.execute(sql`
      DELETE FROM cli_sessions_v2 WHERE session_id = ${SESSION_ID} AND kilo_user_id = ${USER_ID}
    `);
    await client.db.execute(sql`
      INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id, erase_after)
      VALUES (${USER_ID}, ${SESSION_ID}, ${SESSION_ID}, now())
    `);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
    await expect(shareRowRevoked(LIVE_PUBLIC_ID)).resolves.toBe(true);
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
