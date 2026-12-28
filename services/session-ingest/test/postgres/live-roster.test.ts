import { createDrizzleClient, getWorkerDb, type DrizzleClient } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  claimLiveRoster,
  clearLiveRosterOrganizationClaims,
  LIVE_ROSTER_LEASE_MS,
  readInterruptFence,
  readLiveRoster,
  releaseLiveRoster,
} from '../../src/services/live-roster';

const nonce = crypto.randomUUID().replaceAll('-', '');
const owner = `oauth/live-roster-${nonce}`;
const peer = `oauth/live-roster-peer-${nonce}`;
const organizationA = crypto.randomUUID();
const organizationB = crypto.randomUUID();
const childOrganization = crypto.randomUUID();
const combinedOrganization = crypto.randomUUID();
const personalSession = `ses_personal_${nonce}`;
const orgASession = `ses_org_a_${nonce}`;
const orgBSession = `ses_org_b_${nonce}`;
const childSession = `ses_child_org_${nonce}`;
const peerSession = `ses_peer_${nonce}`;
const combinedKeepSession = `ses_combined_keep_${nonce}`;
const combinedDropSession = `ses_combined_drop_${nonce}`;

let connectionString: string;
let client: DrizzleClient;

function workerDb() {
  return getWorkerDb(connectionString);
}

async function fenceOf(sessionId: string) {
  const [row] = await client.db
    .select({ fence: cli_sessions_v2.live_roster_fence })
    .from(cli_sessions_v2)
    .where(eq(cli_sessions_v2.session_id, sessionId));
  return row?.fence ?? null;
}

async function claim(sessionIds: string[], organizationId: string | null, incarnation: string) {
  return claimLiveRoster(workerDb(), {
    kiloUserId: owner,
    organizationId,
    incarnation,
    sessionIds,
  });
}

async function read(organizationId: string | null) {
  return readLiveRoster(workerDb(), { kiloUserId: owner, organizationId });
}

/** End a live lease without an authorizing write, as a crashed socket would. */
async function expireLease(sessionId: string) {
  await client.db
    .update(cli_sessions_v2)
    .set({ live_roster_lease_expires_at: sql`now() - interval '1 second'` })
    .where(eq(cli_sessions_v2.session_id, sessionId));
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
    VALUES (${owner}, ${`live-roster-${nonce}@example.invalid`}, 'Live Roster', '', ${`cus_roster_${nonce}`}, 'live-roster-pepper'),
           (${peer}, ${`live-roster-peer-${nonce}@example.invalid`}, 'Live Roster Peer', '', ${`cus_peer_${nonce}`}, 'live-roster-peer-pepper')
  `);
  await client.db.execute(sql`
    INSERT INTO organizations (id, name, created_by_kilo_user_id, parent_organization_id)
    VALUES (${organizationA}, 'Live Roster A', ${owner}, NULL),
           (${organizationB}, 'Live Roster B', ${owner}, NULL),
           (${childOrganization}, 'Live Roster Child of A', ${owner}, ${organizationA}),
           (${combinedOrganization}, 'Live Roster Combined', ${owner}, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${organizationA}, ${owner}, 'owner'),
           (${organizationB}, ${owner}, 'owner'),
           (${combinedOrganization}, ${owner}, 'owner')
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, organization_id, title)
    VALUES (${personalSession}, ${owner}, NULL, 'Personal'),
           (${orgASession}, ${owner}, ${organizationA}, 'Org A'),
           (${orgBSession}, ${owner}, ${organizationB}, 'Org B'),
           (${childSession}, ${owner}, ${childOrganization}, 'Child of Org A'),
           (${peerSession}, ${peer}, NULL, 'Peer'),
           (${combinedKeepSession}, ${owner}, ${combinedOrganization}, 'Combined Keep'),
           (${combinedDropSession}, ${owner}, ${combinedOrganization}, 'Combined Drop')
  `);
});

afterAll(async () => {
  if (!client) return;
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, owner));
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, peer));
  await client.db.execute(
    sql`DELETE FROM organizations WHERE id IN (${organizationA}, ${organizationB}, ${childOrganization}, ${combinedOrganization})`
  );
  await client.db.execute(sql`DELETE FROM kilocode_users WHERE id IN (${owner}, ${peer})`);
  await client.pool.end();
});

describe('live roster claim', () => {
  it('claims only the exact tenant and a live membership, never another owner', async () => {
    const result = await claim(
      [personalSession, orgASession, orgBSession, peerSession],
      organizationA,
      'conn-org-a'
    );
    // Personal and org B are a different tenant; peer is another owner.
    expect(result.claimed.map(row => row.sessionId)).toEqual([orgASession]);
    expect(result.refused).toEqual([personalSession, orgBSession, peerSession]);

    const roster = await read(organizationA);
    expect(roster.map(row => row.sessionId)).toEqual([orgASession]);
    expect(roster[0]).toMatchObject({
      organizationId: organizationA,
      title: 'Org A',
      connectionId: 'conn-org-a',
    });
  });

  it('reads personal and one organization independently, never across tenants', async () => {
    expect(
      (await claim([personalSession], null, 'conn-personal')).claimed.map(row => row.sessionId)
    ).toEqual([personalSession]);
    expect((await read(null)).map(row => row.sessionId)).toEqual([personalSession]);
    expect((await read(organizationA)).map(row => row.sessionId)).toEqual([orgASession]);
    expect(await read(organizationB)).toEqual([]);
  });

  it('renews the same incarnation without dropping the claim', async () => {
    const before = await fenceOf(personalSession);
    const renewed = await claim([personalSession], null, 'conn-personal');
    expect(renewed.claimed).toEqual([{ sessionId: personalSession, fence: before }]);
    expect(await fenceOf(personalSession)).toBe(before);
    expect((await read(null)).map(row => row.sessionId)).toEqual([personalSession]);
  });
});

describe('live roster invalidation', () => {
  it('an A -> B -> A tenant move re-mints twice and rejects the original claim', async () => {
    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: organizationB })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    const afterFirst = await fenceOf(personalSession);
    await client.db
      .update(cli_sessions_v2)
      .set({ organization_id: null })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    const afterSecond = await fenceOf(personalSession);

    expect(afterFirst).not.toBeNull();
    expect(afterSecond).not.toBeNull();
    expect(afterSecond).not.toBe(afterFirst);
    // The original personal claim recorded the first fence, so it is not live
    // even though its lease has not expired.
    expect(await read(null)).toEqual([]);
    expect((await claim([personalSession], null, 'conn-personal')).refused).toEqual([
      personalSession,
    ]);

    // Once the old lease ends, a fresh claim records the current fence and is
    // live again.
    await expireLease(personalSession);
    expect((await claim([personalSession], null, 'conn-personal')).refused).toEqual([
      personalSession,
    ]);
    expect(
      (await claim([personalSession], null, 'conn-personal-2')).claimed.map(row => row.sessionId)
    ).toEqual([personalSession]);
    const roster = await read(null);
    expect(roster.map(row => row.sessionId)).toEqual([personalSession]);
    expect(roster[0].connectionId).toBe('conn-personal-2');
  });

  it('a non-authorizing update does not invalidate the claim', async () => {
    await client.db
      .update(cli_sessions_v2)
      .set({ title: 'Renamed' })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    expect((await read(null)).map(row => row.sessionId)).toEqual([personalSession]);
  });

  it('a deleted and recreated session cannot satisfy the old claim', async () => {
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, personalSession));
    await client.db.insert(cli_sessions_v2).values({
      session_id: personalSession,
      kilo_user_id: owner,
      organization_id: null,
      title: 'Recreated',
    });

    expect(await read(null)).toEqual([]);
    expect(
      (await claim([personalSession], null, 'conn-recreated')).claimed.map(row => row.sessionId)
    ).toEqual([personalSession]);
  });

  it('a stale close cannot retire the replacement claim', async () => {
    // The replacement claims while the original lease is still live: it is
    // refused, not stolen.
    const stolen = await claim([personalSession], null, 'conn-thief');
    expect(stolen.refused).toEqual([personalSession]);

    // Let the lease expire, then the replacement claims.
    await client.db
      .update(cli_sessions_v2)
      .set({ live_roster_lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    expect(
      (await claim([personalSession], null, 'conn-replacement')).claimed.map(row => row.sessionId)
    ).toEqual([personalSession]);

    // The stale close names the original incarnation; it releases nothing.
    const released = await releaseLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: null,
      incarnation: 'conn-recreated',
      sessionIds: [personalSession],
    });
    expect(released).toBe(0);
    expect((await read(null)).map(row => row.connectionId)).toEqual(['conn-replacement']);

    // A parked original heartbeat that resumes after the replacement cannot
    // re-claim: the live lease belongs to the replacement incarnation.
    expect((await claim([personalSession], null, 'conn-recreated')).refused).toEqual([
      personalSession,
    ]);
    expect((await read(null)).map(row => row.connectionId)).toEqual(['conn-replacement']);
  });

  it('an expired un-renewed claim is not live', async () => {
    await client.db
      .update(cli_sessions_v2)
      .set({ live_roster_lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(cli_sessions_v2.session_id, personalSession));
    expect(await read(null)).toEqual([]);
    expect(LIVE_ROSTER_LEASE_MS).toBeGreaterThan(0);
  });

  it('rejects the old selection when the same socket releases and reclaims a session', async () => {
    const incarnation = 'conn-replacement';
    await claim([personalSession], null, incarnation);
    const [selection] = await read(null);
    if (!selection) throw new Error('Expected the original claim');
    await releaseLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: null,
      incarnation,
      sessionIds: [personalSession],
    });
    await claim([personalSession], null, incarnation);
    const [replacement] = await read(null);
    if (!replacement) throw new Error('Expected the replacement claim');
    expect(replacement.connectionId).toBe(selection.connectionId);
    await expect(readInterruptFence(workerDb(), owner, selection)).resolves.toBeNull();
    await expect(readInterruptFence(workerDb(), owner, replacement)).resolves.not.toBeNull();
  });

  it('lost membership stops the read; clearing on removal prevents a re-add revival', async () => {
    await expireLease(orgASession);
    expect(
      (await claim([orgASession], organizationA, 'conn-membership')).claimed.map(
        row => row.sessionId
      )
    ).toEqual([orgASession]);
    expect((await read(organizationA)).map(row => row.sessionId)).toEqual([orgASession]);

    await client.db.execute(
      sql`DELETE FROM organization_memberships WHERE organization_id = ${organizationA} AND kilo_user_id = ${owner}`
    );
    expect(await read(organizationA)).toEqual([]);

    // The invalidation route clears the claim with the membership loss, so a
    // re-add inside the lease window cannot revive the pre-removal claim.
    const cleared = await clearLiveRosterOrganizationClaims(workerDb(), {
      kiloUserId: owner,
      organizationId: organizationA,
    });
    expect(cleared).toBe(1);
    await client.db.execute(
      sql`INSERT INTO organization_memberships (organization_id, kilo_user_id, role) VALUES (${organizationA}, ${owner}, 'owner')`
    );
    expect(await read(organizationA)).toEqual([]);
  });
});

describe('live roster correctness invariants', () => {
  it('preserves session recency across a claim, renewal, release and organization cleanup', async () => {
    const sessionId = `ses_recency_${nonce}`;
    const updatedAt = '2000-01-01T00:00:00.000Z';
    await client.db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: owner,
      organization_id: organizationB,
      title: 'Inactive session',
      updated_at: updatedAt,
      live_roster_fence: null,
    });
    await claim([sessionId], organizationB, 'conn-recency');
    await claim([sessionId], organizationB, 'conn-recency');
    await releaseLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: organizationB,
      incarnation: 'conn-recency',
      sessionIds: [sessionId],
    });
    await claim([sessionId], organizationB, 'conn-recency');
    await clearLiveRosterOrganizationClaims(workerDb(), {
      kiloUserId: owner,
      organizationId: organizationB,
    });
    const [row] = await client.db
      .select({ updatedAt: cli_sessions_v2.updated_at })
      .from(cli_sessions_v2)
      .where(eq(cli_sessions_v2.session_id, sessionId));
    expect(row && new Date(row.updatedAt).toISOString()).toBe(updatedAt);
  });

  it('fences parent and child claims while unrelated claims stay visible and renew', async () => {
    const incarnation = 'conn-parent-removal';
    await expireLease(orgASession);
    await expireLease(orgBSession);
    await expireLease(personalSession);
    await claim([orgASession], organizationA, incarnation);
    await claim([childSession], childOrganization, incarnation);
    const unrelated = await claim([orgBSession], organizationB, incarnation);
    await claim([personalSession], null, incarnation);
    expect((await read(organizationA)).map(row => row.sessionId)).toContain(orgASession);
    expect((await read(childOrganization)).map(row => row.sessionId)).toContain(childSession);
    expect(unrelated.claimed).toEqual([{ sessionId: orgBSession, fence: expect.any(String) }]);

    await clearLiveRosterOrganizationClaims(workerDb(), {
      kiloUserId: owner,
      organizationId: organizationA,
      allSessions: true,
    });

    await expect(read(organizationA)).resolves.toEqual([]);
    await expect(read(childOrganization)).resolves.toEqual([]);
    expect((await read(null)).map(row => row.sessionId)).toContain(personalSession);
    expect(
      (await read(organizationB)).map(({ sessionId, fence }) => ({ sessionId, fence }))
    ).toEqual(unrelated.claimed);
    await expect(claim([orgBSession], organizationB, incarnation)).resolves.toEqual(unrelated);
  });

  it('claims and releases in one call, with claiming taking precedence over release', async () => {
    const incarnation = 'conn-combined';
    const readCombined = () =>
      readLiveRoster(workerDb(), { kiloUserId: owner, organizationId: combinedOrganization });
    const initial = await claimLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: combinedOrganization,
      incarnation,
      sessionIds: [combinedKeepSession, combinedDropSession],
    });
    expect(initial.claimed.map(row => row.sessionId).sort()).toEqual(
      [combinedKeepSession, combinedDropSession].sort()
    );

    const overlap = await claimLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: combinedOrganization,
      incarnation,
      sessionIds: [combinedKeepSession, combinedDropSession],
      releaseSessionIds: [combinedKeepSession, combinedDropSession],
    });
    expect(overlap.claimed.map(row => row.sessionId).sort()).toEqual(
      [combinedKeepSession, combinedDropSession].sort()
    );
    expect((await readCombined()).map(row => row.sessionId).sort()).toEqual(
      [combinedKeepSession, combinedDropSession].sort()
    );

    const droppedFence = await fenceOf(combinedDropSession);
    const dropped = await claimLiveRoster(workerDb(), {
      kiloUserId: owner,
      organizationId: combinedOrganization,
      incarnation,
      sessionIds: [combinedKeepSession],
      releaseSessionIds: [combinedDropSession],
    });
    expect(dropped.claimed.map(row => row.sessionId)).toEqual([combinedKeepSession]);
    expect((await readCombined()).map(row => row.sessionId)).toEqual([combinedKeepSession]);
    expect(await fenceOf(combinedDropSession)).not.toBe(droppedFence);
  });

  it('never returns a claim whose recorded fence is NULL', async () => {
    await client.db
      .update(cli_sessions_v2)
      .set({
        live_roster_fence: null,
        live_roster_claim_incarnation: 'conn-null-fence',
        live_roster_claim_fence: null,
        live_roster_lease_expires_at: sql`now() + interval '30 seconds'`,
      })
      .where(
        and(eq(cli_sessions_v2.session_id, orgBSession), eq(cli_sessions_v2.kilo_user_id, owner))
      );
    expect(await read(organizationB)).toEqual([]);
  });
});
