import { describe, expect, it, jest } from '@jest/globals';
import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  byok_api_keys,
  claude_billing_connection_grants,
  claude_billing_connections,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  activateClaudeBillingGrant,
  type ClaudeBillingShareError,
  claudeBillingEffectiveConnection,
  describeClaudeBillingSharing,
  getClaudeBillingConnection,
  getGrantedClaudeBillingConnection,
  insertClaudeBillingProfile,
  loadClaudeBillingSharingScopes,
  removeClaudeBillingGrant,
  removeUserClaudeBillingGrants,
  shareClaudeBillingConnection,
  type ClaudeBillingOwner,
} from './store';
import { claudeBillingOwnerMatches } from './owner';

async function connectedPayer(kiloUserId: string | null, organizationId: string | null = null) {
  const [row] = await db
    .insert(claude_billing_connections)
    .values({
      kilo_user_id: kiloUserId,
      organization_id: organizationId,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      connection_id: `ocon_${crypto.randomUUID()}`,
      status: 'connected',
      connected_at: new Date().toISOString(),
      created_by: kiloUserId ?? 'fixture',
    })
    .returning();
  if (!row) throw new Error('Missing payer fixture');
  return row;
}

async function activeGrants(payerConnectionId: string) {
  return await db
    .select()
    .from(claude_billing_connection_grants)
    .where(
      and(
        eq(claude_billing_connection_grants.payer_connection_id, payerConnectionId),
        isNull(claude_billing_connection_grants.removed_at)
      )
    );
}

async function lookupWithStatementCount(owner: ClaudeBillingOwner) {
  const execute = jest.spyOn(db, 'execute');
  const select = jest.spyOn(db, 'select');
  try {
    const result = await getGrantedClaudeBillingConnection(owner);
    return { result, statements: execute.mock.calls.length + select.mock.calls.length };
  } finally {
    execute.mockRestore();
    select.mockRestore();
  }
}

describe('Claude billing grants', () => {
  it('shares one payer between a personal and an organization scope', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude grants', user.id, 0);
    const payer = await connectedPayer(user.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await shareClaudeBillingConnection(personal, organizationOwner, user.id);

    await expect(
      Promise.all([
        getGrantedClaudeBillingConnection(personal),
        getGrantedClaudeBillingConnection(organizationOwner),
      ])
    ).resolves.toEqual([
      expect.objectContaining({ connection: expect.objectContaining({ id: payer.id }) }),
      expect.objectContaining({ connection: expect.objectContaining({ id: payer.id }) }),
    ]);
    await expect(activeGrants(payer.id)).resolves.toHaveLength(2);

    await removeClaudeBillingGrant(organizationOwner);

    await expect(
      Promise.all([
        getGrantedClaudeBillingConnection(organizationOwner),
        getGrantedClaudeBillingConnection(personal),
      ])
    ).resolves.toEqual([
      null,
      expect.objectContaining({ connection: expect.objectContaining({ id: payer.id }) }),
    ]);
  });

  it('shares an organization-first link back to personal and deletes only the personal Anthropic key', async () => {
    const user = await insertTestUser();
    const orgA = await createTestOrganization('Org First Alpha', user.id, 0);
    const orgB = await createTestOrganization('Org First Beta', user.id, 0);
    const [sharedFirstPayer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: orgA.id,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        connection_id: `ocon_${crypto.randomUUID()}`,
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!sharedFirstPayer) throw new Error('Missing shared-first payer fixture');
    await db.insert(byok_api_keys).values([
      {
        kilo_user_id: user.id,
        organization_id: null,
        provider_id: 'anthropic',
        created_by: user.id,
      },
      {
        kilo_user_id: null,
        organization_id: orgA.id,
        provider_id: 'anthropic',
        created_by: user.id,
      },
    ]);

    const sharedA: ClaudeBillingOwner = { kind: 'organization', organizationId: orgA.id };
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const sharedB: ClaudeBillingOwner = { kind: 'organization', organizationId: orgB.id };

    await shareClaudeBillingConnection(sharedA, personal, user.id);
    await shareClaudeBillingConnection(personal, sharedB, user.id);

    await expect(
      Promise.all([
        getGrantedClaudeBillingConnection(sharedA),
        getGrantedClaudeBillingConnection(personal),
        getGrantedClaudeBillingConnection(sharedB),
      ])
    ).resolves.toEqual([
      expect.objectContaining({ connection: expect.objectContaining({ id: sharedFirstPayer.id }) }),
      expect.objectContaining({ connection: expect.objectContaining({ id: sharedFirstPayer.id }) }),
      expect.objectContaining({ connection: expect.objectContaining({ id: sharedFirstPayer.id }) }),
    ]);

    const remainingKeys = await db
      .select()
      .from(byok_api_keys)
      .where(eq(byok_api_keys.created_by, user.id));
    expect(remainingKeys).toEqual([
      expect.objectContaining({ organization_id: orgA.id, kilo_user_id: null }),
    ]);
  });

  it('reassigns payer columns on initial-scope removal so the freed scope can link a second Claude account', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude multi account', user.id, 0);
    const firstPayer = await connectedPayer(user.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await shareClaudeBillingConnection(personal, organizationOwner, user.id);
    await expect(removeClaudeBillingGrant(personal)).resolves.toBeNull();

    const secondProfile = await insertClaudeBillingProfile(
      personal,
      `uprof_second_${crypto.randomUUID()}`,
      user.id
    );
    await db
      .update(claude_billing_connections)
      .set({
        status: 'connected',
        connection_id: `ocon_${crypto.randomUUID()}`,
        connected_at: new Date().toISOString(),
      })
      .where(eq(claude_billing_connections.id, secondProfile.id));

    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: firstPayer.id, status: 'connected' },
    });
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toMatchObject({
      connection: { id: secondProfile.id, status: 'connected' },
    });

    const personalChoices = await describeClaudeBillingSharing(user.id, personal, true, null);
    expect(personalChoices.shareableLinks).toEqual([
      expect.objectContaining({
        payerId: firstPayer.id,
        label: 'Claude multi account',
        source: { organizationId: organization.id },
      }),
    ]);
  });

  it('prevents another organization admin from sharing the organization payer they did not link', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const organization = await createTestOrganization('Claude admin boundary', alice.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    const [alicePayer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: organization.id,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        connection_id: `ocon_${crypto.randomUUID()}`,
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: alice.id,
      })
      .returning();
    if (!alicePayer) throw new Error('Missing Alice organization payer');

    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };
    const bobPersonal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: bob.id };

    await expect(
      shareClaudeBillingConnection(organizationOwner, bobPersonal, bob.id)
    ).rejects.toMatchObject({
      reason: 'source_forbidden',
    } satisfies Partial<ClaudeBillingShareError>);

    const bobSharing = await describeClaudeBillingSharing(bob.id, bobPersonal, true, null);
    expect(bobSharing.shareableLinks).toEqual([]);
  });

  it('forbids a former connector with a personal grant from sharing a payer reconnected by another admin', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const organization = await createTestOrganization('Claude reconnected payer', alice.id, 0);
    const targetPersonal = await createTestOrganization(
      'Claude reconnected target one',
      alice.id,
      0
    );
    const targetOrganization = await createTestOrganization(
      'Claude reconnected target two',
      alice.id,
      0
    );
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    const payer = await connectedPayer(null, organization.id);
    await db
      .update(claude_billing_connections)
      .set({ created_by: alice.id })
      .where(eq(claude_billing_connections.id, payer.id));
    await db.insert(claude_billing_connection_grants).values([
      {
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: alice.id,
      },
      {
        payer_connection_id: payer.id,
        kilo_user_id: alice.id,
        organization_id: null,
        created_by: alice.id,
      },
    ]);
    // Another organization admin reconnects the shared payer; Alice keeps her
    // personal grant but is no longer the connector.
    await db
      .update(claude_billing_connections)
      .set({ created_by: bob.id })
      .where(eq(claude_billing_connections.id, payer.id));

    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: alice.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };
    const targetPersonalOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: targetPersonal.id,
    };
    const targetOrganizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: targetOrganization.id,
    };

    await expect(
      shareClaudeBillingConnection(personal, targetPersonalOwner, alice.id)
    ).rejects.toMatchObject({
      reason: 'source_forbidden',
    } satisfies Partial<ClaudeBillingShareError>);
    await expect(
      shareClaudeBillingConnection(organizationOwner, targetOrganizationOwner, alice.id)
    ).rejects.toMatchObject({
      reason: 'source_forbidden',
    } satisfies Partial<ClaudeBillingShareError>);
    await expect(getGrantedClaudeBillingConnection(targetPersonalOwner)).resolves.toBeNull();
    await expect(getGrantedClaudeBillingConnection(targetOrganizationOwner)).resolves.toBeNull();

    const alicePersonalSharing = await describeClaudeBillingSharing(alice.id, personal, true, null);
    expect(alicePersonalSharing.shareableLinks).toEqual([]);
    const aliceOrganizationSharing = await describeClaudeBillingSharing(
      alice.id,
      organizationOwner,
      true,
      null
    );
    expect(aliceOrganizationSharing.shareableLinks).toEqual([]);

    const bobPersonal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: bob.id };
    const bobSharing = await describeClaudeBillingSharing(bob.id, bobPersonal, true, null);
    expect(bobSharing.shareableLinks).toEqual([
      expect.objectContaining({
        payerId: payer.id,
        source: { organizationId: organization.id },
      }),
    ]);

    await expect(
      shareClaudeBillingConnection(organizationOwner, targetPersonalOwner, bob.id)
    ).resolves.toMatchObject({ id: payer.id });
    await expect(getGrantedClaudeBillingConnection(targetPersonalOwner)).resolves.toMatchObject({
      connection: { id: payer.id },
    });
  });

  it('refuses a share authorized only by a grant that names both a person and an organization', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const organization = await createTestOrganization('Claude legacy member grant', alice.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    // The connection belongs to the organization and records Alice as its
    // connector, so Bob must show a grant of his own to share it.
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: organization.id,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        connection_id: `ocon_${crypto.randomUUID()}`,
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: alice.id,
      })
      .returning();
    if (!payer) throw new Error('Missing Alice organization payer');
    await db.insert(claude_billing_connection_grants).values([
      {
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: alice.id,
      },
      {
        payer_connection_id: payer.id,
        kilo_user_id: bob.id,
        organization_id: organization.id,
        created_by: alice.id,
      },
    ]);
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };
    const bobPersonal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: bob.id };

    await expect(
      shareClaudeBillingConnection(organizationOwner, bobPersonal, bob.id)
    ).rejects.toMatchObject({
      reason: 'source_forbidden',
    } satisfies Partial<ClaudeBillingShareError>);
    await expect(getGrantedClaudeBillingConnection(bobPersonal)).resolves.toBeNull();
  });

  it('refuses to replace a scope that uses another payer', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude occupied', user.id, 0);
    const personalPayer = await connectedPayer(user.id);
    const organizationPayer = await connectedPayer(null, organization.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await expect(
      shareClaudeBillingConnection(personal, organizationOwner, user.id)
    ).rejects.toMatchObject({
      reason: 'target_connected',
    } satisfies Partial<ClaudeBillingShareError>);
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: organizationPayer.id },
    });
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toMatchObject({
      connection: { id: personalPayer.id },
    });
  });

  it('hands a payer only to a scope Kilo still offers', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude retired scope', user.id, 0);
    const payer = await connectedPayer(null, organization.id);
    await db.insert(claude_billing_connection_grants).values([
      {
        payer_connection_id: payer.id,
        kilo_user_id: user.id,
        organization_id: organization.id,
        created_by: user.id,
      },
      {
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: user.id,
      },
    ]);
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await expect(removeClaudeBillingGrant(organizationOwner)).resolves.toEqual({
      id: payer.id,
      userProfileId: payer.user_profile_id,
    });
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toBeNull();
  });

  it('retires a pending target row that holds only a grant naming both a person and an organization', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude pending legacy grant', user.id, 0);
    const payer = await connectedPayer(user.id);
    const [pendingTarget] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: organization.id,
        user_profile_id: `uprof_pending_${crypto.randomUUID()}`,
        // Synthetic: a Pending row that carries the retirement columns, so the
        // retirement write must clear them and not only flip the status.
        connection_id: `ocon_${crypto.randomUUID()}`,
        connected_at: new Date().toISOString(),
        last_refusal_code: 'linked_organization_spend_limit_reached',
        last_refusal_at: new Date().toISOString(),
        status: 'pending',
        created_by: user.id,
      })
      .returning();
    if (!pendingTarget) throw new Error('Missing pending target fixture');
    await db.insert(claude_billing_connection_grants).values([
      // The organization's own grant, which the share moves to the payer it
      // shares, so only the retired member grant is left on the pending row.
      {
        payer_connection_id: pendingTarget.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: user.id,
      },
      {
        payer_connection_id: pendingTarget.id,
        kilo_user_id: user.id,
        organization_id: organization.id,
        created_by: user.id,
      },
    ]);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await shareClaudeBillingConnection(personal, organizationOwner, user.id);

    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id },
    });
    await expect(
      db
        .select()
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.id, pendingTarget.id))
    ).resolves.toEqual([
      expect.objectContaining({
        status: 'removed',
        connection_id: null,
        connected_at: null,
        last_refusal_code: null,
        last_refusal_at: null,
      }),
    ]);
  });

  it('retires a pending target row with the full retirement column set when sharing over it', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude pending target', user.id, 0);
    const payer = await connectedPayer(user.id);
    const [pendingTarget] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: organization.id,
        user_profile_id: `uprof_pending_${crypto.randomUUID()}`,
        // Synthetic: a Pending row that somehow carries the retirement columns.
        // The retirement write must clear them, not only flip the status.
        connection_id: `ocon_${crypto.randomUUID()}`,
        connected_at: new Date().toISOString(),
        last_refusal_code: 'linked_organization_spend_limit_reached',
        last_refusal_at: new Date().toISOString(),
        status: 'pending',
        created_by: user.id,
      })
      .returning();
    if (!pendingTarget) throw new Error('Missing pending target fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await shareClaudeBillingConnection(personal, organizationOwner, user.id);

    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id },
    });
    await expect(
      db
        .select()
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.id, pendingTarget.id))
    ).resolves.toEqual([
      expect.objectContaining({
        status: 'removed',
        connection_id: null,
        connected_at: null,
        last_refusal_code: null,
        last_refusal_at: null,
      }),
    ]);
  });

  it('preserves a removed target profile row across grant removal and user erasure', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude preserved removed', user.id, 0);
    const [removedTarget] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: organization.id,
        user_profile_id: `uprof_old_${crypto.randomUUID()}`,
        status: 'removed',
        created_by: user.id,
      })
      .returning();
    if (!removedTarget) throw new Error('Missing removed target fixture');
    const payer = await connectedPayer(user.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await shareClaudeBillingConnection(personal, organizationOwner, user.id);
    await removeClaudeBillingGrant(personal);
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: {
        id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
      },
    });

    await removeUserClaudeBillingGrants(user.id, db);
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: {
        id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
      },
    });
    const retainedOldRows = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.id, removedTarget.id));
    expect(retainedOldRows).toHaveLength(1);
  });

  it('resolves every granted connection lookup path in a single SQL statement', async () => {
    const emptyUser = await insertTestUser();
    await expect(
      lookupWithStatementCount({ kind: 'personal', kiloUserId: emptyUser.id })
    ).resolves.toEqual({ result: null, statements: 1 });

    const legacyUser = await insertTestUser();
    const legacyPayer = await connectedPayer(legacyUser.id);
    const legacy = await lookupWithStatementCount({
      kind: 'personal',
      kiloUserId: legacyUser.id,
    });
    expect(legacy.statements).toBe(1);
    expect(legacy.result).toMatchObject({
      connection: { id: legacyPayer.id, kilo_user_id: legacyUser.id },
      grant: {
        kilo_user_id: legacyUser.id,
        organization_id: null,
        created_by: legacyUser.id,
      },
    });
    await expect(
      getClaudeBillingConnection({ kind: 'personal', kiloUserId: legacyUser.id })
    ).resolves.toEqual(legacy.result?.connection);

    const grantUser = await insertTestUser();
    const grantOrganization = await createTestOrganization(
      'Claude single query grant',
      grantUser.id,
      0
    );
    const grantPayer = await connectedPayer(grantUser.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: grantPayer.id,
      kilo_user_id: null,
      organization_id: grantOrganization.id,
      created_by: grantUser.id,
    });
    const active = await lookupWithStatementCount({
      kind: 'organization',
      organizationId: grantOrganization.id,
    });
    expect(active.statements).toBe(1);
    expect(active.result).toMatchObject({
      connection: { id: grantPayer.id, kilo_user_id: grantUser.id },
      grant: {
        kilo_user_id: null,
        organization_id: grantOrganization.id,
        created_by: grantUser.id,
      },
    });
    await expect(
      getClaudeBillingConnection({ kind: 'personal', kiloUserId: grantUser.id })
    ).resolves.toEqual(active.result?.connection);

    const precedenceUser = await insertTestUser();
    const precedenceOrganization = await createTestOrganization(
      'Claude single query precedence',
      precedenceUser.id,
      0
    );
    const sharedPayer = await connectedPayer(precedenceUser.id);
    const legacyOrganizationPayer = await connectedPayer(null, precedenceOrganization.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: sharedPayer.id,
      kilo_user_id: null,
      organization_id: precedenceOrganization.id,
      created_by: precedenceUser.id,
    });
    const precedence = await lookupWithStatementCount({
      kind: 'organization',
      organizationId: precedenceOrganization.id,
    });
    expect(precedence.statements).toBe(1);
    expect(precedence.result).toMatchObject({
      connection: { id: sharedPayer.id },
      grant: { organization_id: precedenceOrganization.id },
    });
    expect(precedence.result?.connection.id).not.toBe(legacyOrganizationPayer.id);

    const revokedUser = await insertTestUser();
    const revokedPayer = await connectedPayer(revokedUser.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: revokedPayer.id,
      kilo_user_id: revokedUser.id,
      organization_id: null,
      created_by: revokedUser.id,
      removed_at: new Date().toISOString(),
    });
    await expect(
      lookupWithStatementCount({ kind: 'personal', kiloUserId: revokedUser.id })
    ).resolves.toEqual({ result: null, statements: 1 });

    const multiUser = await insertTestUser();
    const [removedPayer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: multiUser.id,
        organization_id: null,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        status: 'removed',
        created_by: multiUser.id,
      })
      .returning();
    if (!removedPayer) throw new Error('Missing removed payer fixture');
    const activePayer = await connectedPayer(multiUser.id);
    const multi = await lookupWithStatementCount({
      kind: 'personal',
      kiloUserId: multiUser.id,
    });
    expect(multi.statements).toBe(1);
    expect(multi.result?.connection.id).toBe(activePayer.id);

    const retiredUser = await insertTestUser();
    const retiredOrganization = await createTestOrganization(
      'Claude retired grant fallback',
      retiredUser.id,
      0
    );
    const retiredPayer = await connectedPayer(retiredUser.id);
    const fallbackPayer = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: retiredUser.id,
        organization_id: null,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        status: 'removed',
        created_by: retiredUser.id,
      })
      .returning()
      .then(rows => rows[0]);
    if (!fallbackPayer) throw new Error('Missing fallback payer fixture');
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: retiredPayer.id,
      kilo_user_id: retiredUser.id,
      organization_id: retiredOrganization.id,
      created_by: retiredUser.id,
    });
    await expect(
      lookupWithStatementCount({ kind: 'personal', kiloUserId: retiredUser.id })
    ).resolves.toEqual({ result: null, statements: 1 });

    const revokedFirstUser = await insertTestUser();
    const revokedFirstPayer = await connectedPayer(revokedFirstUser.id);
    const revokedFallbackPayer = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: revokedFirstUser.id,
        organization_id: null,
        user_profile_id: `uprof_${crypto.randomUUID()}`,
        status: 'removed',
        created_by: revokedFirstUser.id,
      })
      .returning()
      .then(rows => rows[0]);
    if (!revokedFallbackPayer) throw new Error('Missing revoked fallback payer fixture');
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: revokedFirstPayer.id,
      kilo_user_id: revokedFirstUser.id,
      organization_id: null,
      created_by: revokedFirstUser.id,
      removed_at: new Date().toISOString(),
    });
    await expect(
      lookupWithStatementCount({ kind: 'personal', kiloUserId: revokedFirstUser.id })
    ).resolves.toEqual({ result: null, statements: 1 });
  });

  it('loads parent and child sharing scopes in one statement with inherited manage access', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const parent = await createTestOrganization('Sharing Scope Parent', owner.id, 0);
    const memberOrg = await createTestOrganization('Sharing Scope Member Org', member.id, 0);
    const child = await createTestOrganization('Sharing Scope Child', member.id, 0);
    const memberChild = await createTestOrganization('Sharing Scope Member Child', member.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: memberOrg.id,
      kilo_user_id: owner.id,
      role: 'member',
    });
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: memberOrg.id })
      .where(eq(organizations.id, memberChild.id));
    const execute = jest.spyOn(db, 'execute');
    try {
      const scopes = await loadClaudeBillingSharingScopes(owner.id);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(new Set(scopes.visibleOrgIds)).toEqual(new Set([parent.id, memberOrg.id, child.id]));
      expect(new Set(scopes.managedOrgIds)).toEqual(new Set([parent.id, child.id]));
      expect(scopes.orgNames.get(parent.id)).toBe('Sharing Scope Parent');
      expect(scopes.orgNames.get(child.id)).toBe('Sharing Scope Child');
      expect(scopes.orgNames.has(memberChild.id)).toBe(false);
    } finally {
      execute.mockRestore();
    }
  });

  it('keeps the connector on the payer row apart from the person who wrote the grant', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const organization = await createTestOrganization('Claude grant audit', alice.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    const payer = await connectedPayer(alice.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: payer.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: bob.id,
    });
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    const granted = await getGrantedClaudeBillingConnection(organizationOwner);
    expect(granted).toMatchObject({
      connection: { id: payer.id, created_by: alice.id, kilo_user_id: alice.id },
      grant: { created_by: bob.id, kilo_user_id: null, organization_id: organization.id },
    });
    if (!granted) throw new Error('Missing resolved grant fixture');
    expect(claudeBillingOwnerMatches(granted.connection, organizationOwner)).toBe(false);
    expect(claudeBillingEffectiveConnection(granted)).toMatchObject({
      id: payer.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: bob.id,
    });
  });

  it('projects the organization grant connector from the payer row creator, not the grant writer', async () => {
    const payerCreator = await insertTestUser();
    const grantCreator = await insertTestUser();
    const organization = await createTestOrganization('Claude grant connector', payerCreator.id, 0);
    const payer = await connectedPayer(null, organization.id);
    await db
      .update(claude_billing_connections)
      .set({ created_by: payerCreator.id })
      .where(eq(claude_billing_connections.id, payer.id));
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: payer.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: grantCreator.id,
    });
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };
    const grantConnector = (createdBy: string) =>
      db
        .update(claude_billing_connection_grants)
        .set({ created_by: createdBy })
        .where(eq(claude_billing_connection_grants.payer_connection_id, payer.id));

    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'present' },
    });

    // The grant writer does not determine the connector while the payer's own connector is live.
    await grantConnector(`missing-${crypto.randomUUID()}`);
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'present' },
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, grantCreator.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'present' },
    });

    // Erasing the payer's own connector turns it gone even with an active grant writer.
    await db
      .update(kilocode_users)
      .set({ blocked_reason: null })
      .where(eq(kilocode_users.id, grantCreator.id));
    await grantConnector(grantCreator.id);
    await db
      .update(kilocode_users)
      .set({ google_user_email: '   ' })
      .where(eq(kilocode_users.id, payerCreator.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'gone' },
    });

    await db
      .update(kilocode_users)
      .set({
        google_user_email: payerCreator.google_user_email,
        blocked_reason: createSoftDeletedBlockedReason(),
      })
      .where(eq(kilocode_users.id, payerCreator.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'gone' },
    });
  });

  it('projects the connector joins only for an organization owner', async () => {
    const user = await insertTestUser();
    await connectedPayer(user.id);
    const organization = await createTestOrganization('Claude connector scoping', user.id, 0);
    const payer = await connectedPayer(null, organization.id);
    await db
      .update(claude_billing_connections)
      .set({ created_by: user.id })
      .where(eq(claude_billing_connections.id, payer.id));
    const execute = jest.spyOn(db, 'execute');
    try {
      const personal = await getGrantedClaudeBillingConnection({
        kind: 'personal',
        kiloUserId: user.id,
      });
      expect(personal).not.toBeNull();
      expect(personal).not.toHaveProperty('connector');

      const organizationGrant = await getGrantedClaudeBillingConnection({
        kind: 'organization',
        organizationId: organization.id,
      });
      expect(organizationGrant).toMatchObject({ connector: { kind: 'present' } });

      const dialect = new PgDialect();
      const personalSql = dialect.sqlToQuery(execute.mock.calls[0][0] as SQL).sql;
      const organizationSql = dialect.sqlToQuery(execute.mock.calls[1][0] as SQL).sql;
      expect(personalSql).not.toContain('kilocode_users AS connector_user');
      expect(organizationSql).toContain(
        'ON connector_user.id = claude_billing_connections.created_by'
      );
      expect(organizationSql).not.toContain(
        'ON connector_user.id = claude_billing_connection_grants.created_by'
      );
    } finally {
      execute.mockRestore();
    }
  });

  it('activates grants with a single upsert and reactivates removed rows in place', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization('Claude grant upsert', user.id, 0);
    const payer = await connectedPayer(user.id);
    const replacementPayer = await connectedPayer(otherUser.id);
    const organizationPayer = await connectedPayer(null, organization.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };
    const removedAt = new Date().toISOString();
    const [personalGrant] = await db
      .insert(claude_billing_connection_grants)
      .values({
        payer_connection_id: payer.id,
        kilo_user_id: user.id,
        organization_id: null,
        created_by: otherUser.id,
        removed_at: removedAt,
      })
      .returning();
    const [organizationGrant] = await db
      .insert(claude_billing_connection_grants)
      .values({
        payer_connection_id: organizationPayer.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: otherUser.id,
        removed_at: removedAt,
      })
      .returning();
    if (!personalGrant || !organizationGrant) throw new Error('Missing grant fixtures');

    const insert = jest.spyOn(db, 'insert');
    const update = jest.spyOn(db, 'update');
    try {
      await activateClaudeBillingGrant(personal, replacementPayer.id, user.id);
      await activateClaudeBillingGrant(organizationOwner, organizationPayer.id, user.id);
      expect(insert).toHaveBeenCalledTimes(2);
      expect(update).not.toHaveBeenCalled();
    } finally {
      insert.mockRestore();
      update.mockRestore();
    }

    const [reactivatedPersonal] = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.id, personalGrant.id));
    expect(reactivatedPersonal).toMatchObject({
      id: personalGrant.id,
      created_at: personalGrant.created_at,
      payer_connection_id: replacementPayer.id,
      kilo_user_id: user.id,
      organization_id: null,
      created_by: user.id,
      removed_at: null,
    });
    const [reactivatedOrganization] = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.id, organizationGrant.id));
    expect(reactivatedOrganization).toMatchObject({
      id: organizationGrant.id,
      created_at: organizationGrant.created_at,
      payer_connection_id: organizationPayer.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: user.id,
      removed_at: null,
    });
  });

  it('leaves a legacy organization member grant untouched when activating owner grants', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization('Claude legacy grant upsert', user.id, 0);
    const payer = await connectedPayer(user.id);
    const [legacyGrant] = await db
      .insert(claude_billing_connection_grants)
      .values({
        payer_connection_id: payer.id,
        kilo_user_id: user.id,
        organization_id: organization.id,
        created_by: otherUser.id,
      })
      .returning();
    if (!legacyGrant) throw new Error('Missing legacy grant fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await activateClaudeBillingGrant(personal, payer.id, user.id);
    await activateClaudeBillingGrant(organizationOwner, payer.id, user.id);

    const [storedLegacy] = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.id, legacyGrant.id));
    expect(storedLegacy).toEqual(legacyGrant);
    await expect(activeGrants(payer.id)).resolves.toHaveLength(3);
  });

  it('returns the shared connection without rereading the target grant', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization('Claude share no reread', user.id, 0);
    const payer = await connectedPayer(user.id);
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id.toUpperCase(),
    };
    const executeStatements: SQL[] = [];
    const trackedDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === 'transaction') {
          return (work: (tx: DrizzleTransaction) => Promise<unknown>) =>
            target.transaction(async tx => {
              const trackedTx = new Proxy(tx, {
                get(txTarget, txProperty) {
                  if (txProperty === 'execute') {
                    return (query: SQL) => {
                      executeStatements.push(query);
                      return txTarget.execute(query);
                    };
                  }
                  const value = Reflect.get(txTarget, txProperty, txTarget);
                  return typeof value === 'function' ? value.bind(txTarget) : value;
                },
              });
              return await work(trackedTx);
            });
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const shared = await shareClaudeBillingConnection(
      personal,
      organizationOwner,
      user.id,
      trackedDb
    );

    const dialect = new PgDialect();
    const statements = executeStatements.map(query => dialect.sqlToQuery(query).sql);
    expect(statements.filter(query => query.includes('active_grant AS MATERIALIZED'))).toHaveLength(
      3
    );
    expect(statements.filter(query => query.includes('pg_advisory_xact_lock'))).toHaveLength(1);
    expect(statements).toHaveLength(4);
    expect(shared).toMatchObject({
      id: payer.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: user.id,
    });
    await expect(activeGrants(payer.id)).resolves.toContainEqual(
      expect.objectContaining({
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: organization.id,
        created_by: user.id,
      })
    );
  });

  it('projects the legacy organization payer connector from the payer row creator', async () => {
    const connector = await insertTestUser();
    const organization = await createTestOrganization('Claude fallback connector', connector.id, 0);
    const payer = await connectedPayer(null, organization.id);
    await db
      .update(claude_billing_connections)
      .set({ created_by: connector.id })
      .where(eq(claude_billing_connections.id, payer.id));
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: organization.id,
    };

    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id },
      grant: { created_by: connector.id },
      connector: { kind: 'present' },
    });

    await db
      .update(claude_billing_connections)
      .set({ created_by: `missing-${crypto.randomUUID()}` })
      .where(eq(claude_billing_connections.id, payer.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id },
      connector: { kind: 'gone' },
    });

    await db
      .update(claude_billing_connections)
      .set({ created_by: connector.id })
      .where(eq(claude_billing_connections.id, payer.id));
    await db
      .update(kilocode_users)
      .set({ google_user_email: '   ' })
      .where(eq(kilocode_users.id, connector.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'gone' },
    });

    await db
      .update(kilocode_users)
      .set({
        google_user_email: connector.google_user_email,
        blocked_reason: createSoftDeletedBlockedReason(),
      })
      .where(eq(kilocode_users.id, connector.id));
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connector: { kind: 'gone' },
    });
  });
});
