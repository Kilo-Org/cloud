import {
  createDrizzleClient,
  getWorkerDb,
  type DrizzleClient,
} from '@kilocode/db/client';
import { cli_session_live_owners, cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimLiveOwners,
  liveOwnerRegistrationEnabled,
  readLiveOwnerSlots,
  releaseLiveOwners,
} from '../../src/services/live-owner-slot';

const nonce = crypto.randomUUID().replaceAll('-', '');
const owner = `oauth/live-owner-${nonce}`;
const peer = `oauth/live-owner-peer-${nonce}`;
const organizationId = crypto.randomUUID();
const personalSession = `ses_personal_${nonce}`;
const organizationSession = `ses_org_${nonce}`;
const otherOwnersSession = `ses_peer_${nonce}`;

let connectionString: string;
let client: DrizzleClient;

function workerDb() {
  return getWorkerDb(connectionString);
}

async function maybeSlot(sessionId: string, kiloUserId = owner) {
  const [row] = await client.db
    .select()
    .from(cli_session_live_owners)
    .where(
      and(
        eq(cli_session_live_owners.kilo_user_id, kiloUserId),
        eq(cli_session_live_owners.session_id, sessionId)
      )
    );
  return row;
}

async function slot(sessionId: string, kiloUserId = owner) {
  const row = await maybeSlot(sessionId, kiloUserId);
  if (!row) throw new Error(`Expected a live-owner slot for ${sessionId}`);
  return row;
}

beforeAll(async () => {
  connectionString = process.env.POSTGRES_URL ?? '';
  if (
    !connectionString ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local test database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 2 }, ssl: false });
  await client.db.execute(sql`
    INSERT INTO kilocode_users (id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id, api_token_pepper)
    VALUES (${owner}, ${`live-owner-${nonce}@example.invalid`}, 'Live Owner', '', ${`cus_live_${nonce}`}, 'live-owner-pepper'),
           (${peer}, ${`live-peer-${nonce}@example.invalid`}, 'Live Peer', '', ${`cus_peer_${nonce}`}, 'live-peer-pepper')
  `);
  await client.db.execute(sql`
    INSERT INTO organizations (id, name, created_by_kilo_user_id)
    VALUES (${organizationId}, 'Live Owner Org', ${owner})
  `);
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${organizationId}, ${owner}, 'owner')
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, organization_id)
    VALUES (${personalSession}, ${owner}, NULL),
           (${organizationSession}, ${owner}, ${organizationId}),
           (${otherOwnersSession}, ${peer}, NULL)
  `);
});

afterAll(async () => {
  if (!client) return;
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, owner));
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, peer));
  await client.db.execute(sql`DELETE FROM organizations WHERE id = ${organizationId}`);
  await client.db.execute(sql`DELETE FROM kilocode_users WHERE id IN (${owner}, ${peer})`);
  await client.pool.end();
});

describe('live-owner slot registration selector', () => {
  it('registers only for the exact on value', () => {
    expect(liveOwnerRegistrationEnabled({})).toBe(false);
    expect(
      liveOwnerRegistrationEnabled({ SESSION_INGEST_LIVE_OWNER_REGISTRATION: 'off' })
    ).toBe(false);
    expect(
      liveOwnerRegistrationEnabled({ SESSION_INGEST_LIVE_OWNER_REGISTRATION: 'legacy-and-uts' })
    ).toBe(false);
    expect(liveOwnerRegistrationEnabled({ SESSION_INGEST_LIVE_OWNER_REGISTRATION: 'on' })).toBe(
      true
    );
  });
});

describe('live-owner slot writer', () => {
  it('registers personal and organization sessions with the row tenant and lineage', async () => {
    const result = await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-a',
      socketFamily: 'cli-legacy',
      sessionIds: [personalSession, organizationSession],
    });

    expect(result).toEqual({ registered: [personalSession, organizationSession], refused: [] });
    const personal = await slot(personalSession);
    expect(personal).toMatchObject({
      organization_id: null,
      connection_incarnation: 'connection-a',
      socket_family: 'cli-legacy',
      lineage_parent_session_id: null,
      released_at: null,
    });
    expect(personal.incarnation > 0n).toBe(true);
    expect(personal.authority_generation > 0n).toBe(true);
    expect(personal.lineage_revision > 0n).toBe(true);
    expect(personal.owner_generation > 0n).toBe(true);
    const organization = await slot(organizationSession);
    expect(organization.organization_id).toBe(organizationId);
  });

  it('renews the same connection without advancing the owner generation', async () => {
    const before = await slot(personalSession);
    const result = await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-a',
      socketFamily: 'cli-legacy',
      sessionIds: [personalSession],
    });
    expect(result.registered).toEqual([personalSession]);
    const after = await slot(personalSession);
    expect(after.owner_generation).toBe(before.owner_generation);
    expect(after.incarnation).toBe(before.incarnation);
    expect(after.lease_expires_at >= before.lease_expires_at).toBe(true);
  });

  it('replaces ownership monotonically and cannot be released by the stale connection', async () => {
    const before = await slot(personalSession);
    await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-b',
      socketFamily: 'cli-legacy',
      sessionIds: [personalSession],
    });
    const replaced = await slot(personalSession);
    expect(replaced.connection_incarnation).toBe('connection-b');
    expect(replaced.owner_generation > before.owner_generation).toBe(true);

    expect(
      await releaseLiveOwners(workerDb(), {
        kiloUserId: owner,
        connectionIncarnation: 'connection-a',
        sessionIds: [personalSession],
      })
    ).toBe(0);
    expect((await slot(personalSession)).released_at).toBeNull();

    expect(
      await releaseLiveOwners(workerDb(), {
        kiloUserId: owner,
        connectionIncarnation: 'connection-b',
        sessionIds: [personalSession],
      })
    ).toBe(1);
    expect((await slot(personalSession)).released_at).not.toBeNull();
  });

  it('advances authority on an observed tenant change and lineage on an observed lineage change', async () => {
    await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-c',
      socketFamily: 'cli-legacy',
      sessionIds: [organizationSession],
    });
    const before = await slot(organizationSession);

    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: null })
      .where(eq(cli_sessions_v2.session_id, organizationSession));
    await client.db
      .update(cli_sessions_v2)
      .set({ parent_session_id: personalSession })
      .where(eq(cli_sessions_v2.session_id, organizationSession));

    await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-c',
      socketFamily: 'cli-legacy',
      sessionIds: [organizationSession],
    });
    const after = await slot(organizationSession);
    expect(after.organization_id).toBeNull();
    expect(after.authority_generation > before.authority_generation).toBe(true);
    expect(after.lineage_revision > before.lineage_revision).toBe(true);
    expect(after.lineage_parent_session_id).toBe(personalSession);
    expect(after.owner_generation).toBe(before.owner_generation);
  });

  it('refuses foreign, unknown and removed-membership sessions', async () => {
    await client.db.execute(sql`
      DELETE FROM organization_memberships
      WHERE organization_id = ${organizationId} AND kilo_user_id = ${owner}
    `);
    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: organizationId })
      .where(eq(cli_sessions_v2.session_id, organizationSession));

    const result = await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-d',
      socketFamily: 'cli-legacy',
      sessionIds: [organizationSession, otherOwnersSession, `ses_missing_${nonce}`],
    });
    expect(result.registered).toEqual([]);
    expect(result.refused).toEqual(
      expect.arrayContaining([organizationSession, otherOwnersSession, `ses_missing_${nonce}`])
    );
  });

  it('gives a deleted and recreated session a new incarnation', async () => {
    const before = await slot(personalSession);
    await client.db
      .delete(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, personalSession));
    expect(await maybeSlot(personalSession)).toBeUndefined();
    await client.db
      .insert(cli_sessions_v2)
      .values({ session_id: personalSession, kilo_user_id: owner });

    await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-e',
      socketFamily: 'cli-legacy',
      sessionIds: [personalSession],
    });
    const recreated = await slot(personalSession);
    expect(recreated.incarnation > before.incarnation).toBe(true);
  });

  it('reads only live slots whose tenant and lineage still match the row', async () => {
    await claimLiveOwners(workerDb(), {
      kiloUserId: owner,
      connectionIncarnation: 'connection-f',
      socketFamily: 'cli-legacy',
      sessionIds: [personalSession],
    });

    const personal = await readLiveOwnerSlots(workerDb(), {
      kiloUserId: owner,
      organizationId: null,
    });
    expect(personal.map(row => row.sessionId)).toContain(personalSession);
    expect(personal.map(row => row.sessionId)).not.toContain(organizationSession);

    // The row moved to a tenant the slot did not observe; it is no longer
    // live-ownership evidence for the old tenant.
    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: organizationId })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    const stale = await readLiveOwnerSlots(workerDb(), { kiloUserId: owner });
    expect(stale.map(row => row.sessionId)).not.toContain(personalSession);
  });
});
