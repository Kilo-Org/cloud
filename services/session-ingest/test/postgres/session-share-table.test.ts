import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return {
    ...actual,
    getWorkerDb: vi.fn(),
  };
});

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import { testSts } from '../../src/sts-test-fixture';
import {
  resolveSessionShareToken,
  revokeSessionShareGenerations,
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
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: testSts({ SESSION_SHARE_JWT_SECRET: SECRET, NEXTAUTH_SECRET: SECRET }),
    SESSION_SHARE_TOKEN_MIN_IAT: '0',
    HYPERDRIVE: { connectionString: process.env.POSTGRES_URL ?? '' },
  };
}

async function tokenFor(publicId: string, native = false): Promise<string> {
  return signSessionShareToken(
    makeEnv(),
    {
      sessionId: SESSION_ID,
      publicId,
      include_new_messages: false,
      ...(native ? { nativePublication: true as const } : {}),
    },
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
    google_user_name text,
    blocked_at timestamptz,
    blocked_reason text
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
});

beforeEach(async () => {
  await client.db.execute(sql`DELETE FROM shared_cloud_agent_sessions`);
  await client.db.execute(sql`DELETE FROM cli_sessions_v2`);
  await client.db.execute(sql`DELETE FROM cloud_agent_worktrees`);
  await client.db.execute(sql`DELETE FROM kilocode_users`);
  await client.db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_name) VALUES (${USER_ID}, 'Shared owner')
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
  vi.clearAllMocks();
});

describe('shared_cloud_agent_sessions share lookup', () => {
  it('resolves a live hosted share with no cli_sessions_v2 row', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);

    const resolved = await resolveSessionShareToken(
      makeEnv(),
      await tokenFor(LIVE_PUBLIC_ID, true),
      {
        now: () => NOW,
      }
    );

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
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
    ).resolves.toBeNull();
  });

  it('does not resolve a backfilled row for a token without the native marker', async () => {
    await insertShared(LIVE_PUBLIC_ID, null);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID), { now: () => NOW })
    ).resolves.toBeNull();
  });

  it('does not resolve the old token after a rotation, but resolves the new one', async () => {
    const rotatedAt = NOW.toISOString();
    await insertShared(LIVE_PUBLIC_ID, rotatedAt);
    await insertShared(ROTATED_PUBLIC_ID, null);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
    ).resolves.toBeNull();
    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(ROTATED_PUBLIC_ID, true), {
        now: () => NOW,
      })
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
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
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
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
    ).resolves.toBeNull();

    await client.db.execute(sql`
      DELETE FROM organization_memberships WHERE organization_id = ${organizationId}::uuid
    `);
    await client.db.execute(sql`DELETE FROM organizations WHERE id = ${organizationId}::uuid`);
  });

  it('deletes live and previously revoked share rows on session deletion but preserves unrelated rows', async () => {
    const unrelatedPublicId = '44444444-4444-4444-8444-444444444444';
    const unrelatedSessionId = 'ses_abcdefghijklmnopqrstuvwxyz';
    await insertShared(LIVE_PUBLIC_ID, null);
    await insertShared(ROTATED_PUBLIC_ID, '2026-08-18T10:00:00.000Z');
    await client.db.execute(sql`
      INSERT INTO shared_cloud_agent_sessions
        (public_id, kilo_user_id, organization_id, session_id, cloud_agent_session_id, created_at, revoked_at)
      VALUES
        (${unrelatedPublicId}::uuid, ${USER_ID}, NULL, ${unrelatedSessionId}, ${CLOUD_SESSION_ID}, now(), NULL)
    `);
    await client.db.transaction(async tx => {
      await revokeSessionShareGenerations(tx, {
        kiloUserId: USER_ID,
        sessionIds: [SESSION_ID],
      });
    });

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
    ).resolves.toBeNull();
    const result = await client.db.execute(sql`
      SELECT public_id FROM shared_cloud_agent_sessions
      WHERE kilo_user_id = ${USER_ID}
      ORDER BY public_id
    `);
    expect(result.rows).toEqual([{ public_id: unrelatedPublicId }]);
  });

  it.each([
    ['blocked_at', sql`UPDATE kilocode_users SET blocked_at = now() WHERE id = ${USER_ID}`],
    [
      'blocked_reason',
      sql`UPDATE kilocode_users SET blocked_reason = 'erasure-disabled' WHERE id = ${USER_ID}`,
    ],
    ['missing owner', sql`DELETE FROM kilocode_users WHERE id = ${USER_ID}`],
  ])('does not resolve a hosted share for a %s owner', async (_label, mutateOwner) => {
    await insertShared(LIVE_PUBLIC_ID, null);
    await client.db.execute(mutateOwner);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(LIVE_PUBLIC_ID, true), { now: () => NOW })
    ).resolves.toBeNull();
  });

  it.each([
    ['blocked_at', sql`UPDATE kilocode_users SET blocked_at = now() WHERE id = ${USER_ID}`],
    [
      'blocked_reason',
      sql`UPDATE kilocode_users SET blocked_reason = 'erasure-disabled' WHERE id = ${USER_ID}`,
    ],
    ['missing owner', sql`DELETE FROM kilocode_users WHERE id = ${USER_ID}`],
  ])('does not resolve a legacy share for a %s owner', async (_label, mutateOwner) => {
    const legacyPublicId = '55555555-5555-4555-8555-555555555555';
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2
        (session_id, kilo_user_id, organization_id, cloud_agent_session_id, title, public_id, created_at)
      VALUES
        (${SESSION_ID}, ${USER_ID}, NULL, NULL, 'Legacy title', ${legacyPublicId}::uuid, now())
    `);
    await client.db.execute(mutateOwner);

    await expect(
      resolveSessionShareToken(makeEnv(), await tokenFor(legacyPublicId), { now: () => NOW })
    ).resolves.toBeNull();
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
