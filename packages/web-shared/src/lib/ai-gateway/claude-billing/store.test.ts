import { describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { claude_billing_connections } from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';
import {
  activateClaudeBillingGrant,
  clearClaudeBillingRefusal,
  getClaudeBillingConnection,
  insertClaudeBillingProfile,
  markClaudeBillingUnavailable,
  recordClaudeBillingRefusal,
} from './store';
import { claudeBillingRefusalCodeFor, isClaudeBillingConnectionDead } from './refusal';
import {
  getCachedClaudeBillingServedModelIds,
  invalidateClaudeBillingEligibilityCache,
} from '../connection-eligibility-cache';

describe('Claude billing refusal transitions', () => {
  it('records spend limits without disabling the connection and clears them after success', async () => {
    const user = await insertTestUser();
    const connectedAt = '2026-01-01T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: `uprof_${user.id}`,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });
    await recordClaudeBillingRefusal(
      `uprof_${user.id}`,
      'linked_organization_spend_limit_reached',
      connectedAt
    );
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({
      status: 'connected',
      last_refusal_code: 'linked_organization_spend_limit_reached',
    });
    await clearClaudeBillingRefusal(`uprof_${user.id}`, connectedAt);
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ status: 'connected', last_refusal_code: null });
  });

  it('does not let an old refusal disable a newly reconnected owner', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: '2026-02-01T00:00:00Z',
    });
    await markClaudeBillingUnavailable(
      profileId,
      'user_profile_not_billable',
      '2026-01-01T00:00:00Z'
    );
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ status: 'connected', last_refusal_code: null });
    await markClaudeBillingUnavailable(
      profileId,
      'user_profile_not_billable',
      '2026-02-01T00:00:00Z'
    );
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({
      status: 'billing_unavailable',
      last_refusal_code: 'user_profile_not_billable',
    });
    await clearClaudeBillingRefusal(profileId, '2026-02-01T00:00:00Z');
    expect(
      await db
        .select()
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.user_profile_id, profileId))
    ).toEqual([
      expect.objectContaining({
        status: 'billing_unavailable',
        last_refusal_code: 'user_profile_not_billable',
      }),
    ]);
  });

  it('leaves an already-null refusal row untouched and still clears a recorded refusal', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-06-01T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });
    const rowVersion = async () => {
      const { rows } = await db.execute<{ xmin: string }>(sql`
        SELECT xmin::text AS xmin
        FROM claude_billing_connections
        WHERE user_profile_id = ${profileId}
      `);
      return rows[0]?.xmin;
    };

    const beforeNoop = await rowVersion();
    await clearClaudeBillingRefusal(profileId, connectedAt);
    expect(await rowVersion()).toBe(beforeNoop);

    await db
      .update(claude_billing_connections)
      .set({ last_refusal_at: new Date().toISOString() })
      .where(eq(claude_billing_connections.user_profile_id, profileId));
    const beforeClear = await rowVersion();
    await clearClaudeBillingRefusal(profileId, connectedAt);
    expect(await rowVersion()).not.toBe(beforeClear);
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ last_refusal_code: null, last_refusal_at: null });
  });

  it('keeps updated_at on refusal bookkeeping so an approval in flight stays valid', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-03-01T00:00:00Z';
    const [inserted] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: profileId,
        created_by: user.id,
        status: 'connected',
        connected_at: connectedAt,
      })
      .returning({ updated_at: claude_billing_connections.updated_at });

    await recordClaudeBillingRefusal(profileId, 'billing_error', connectedAt);
    await clearClaudeBillingRefusal(profileId, connectedAt);
    await markClaudeBillingUnavailable(profileId, 'user_profile_not_billable', connectedAt);

    const [row] = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.user_profile_id, profileId));
    expect(row).toMatchObject({
      status: 'billing_unavailable',
      last_refusal_code: 'user_profile_not_billable',
    });
    expect(row.updated_at).toBe(inserted.updated_at);
  });

  it('keeps a specific refusal when a status-only refusal of the same class follows', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-04-01T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });

    await recordClaudeBillingRefusal(
      profileId,
      'linked_organization_spend_limit_reached',
      connectedAt
    );
    await recordClaudeBillingRefusal(profileId, 'billing_error', connectedAt);

    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({
      status: 'connected',
      last_refusal_code: 'linked_organization_spend_limit_reached',
    });
  });

  it('records a status-only refusal that has no specific code behind it', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-04-02T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });

    await recordClaudeBillingRefusal(profileId, 'permission_error', connectedAt);

    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ status: 'connected', last_refusal_code: 'permission_error' });
  });

  it('replaces a status-only refusal with a specific one and with a refusal of another class', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-04-03T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });
    const lastRefusalCode = async () =>
      (await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id }))
        ?.last_refusal_code;

    await recordClaudeBillingRefusal(profileId, 'billing_error', connectedAt);
    await recordClaudeBillingRefusal(
      profileId,
      'linked_organization_billing_unavailable',
      connectedAt
    );
    expect(await lastRefusalCode()).toBe('linked_organization_billing_unavailable');

    await recordClaudeBillingRefusal(profileId, 'permission_error', connectedAt);
    expect(await lastRefusalCode()).toBe('permission_error');

    await clearClaudeBillingRefusal(profileId, connectedAt);
    expect(await lastRefusalCode()).toBeNull();
  });

  it('defers eligibility cache invalidation to the owner of a caller transaction', async () => {
    const user = await insertTestUser();
    const [row] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: `uprof_tx_cache_${user.id}`,
        created_by: user.id,
        status: 'pending',
      })
      .returning({ id: claude_billing_connections.id });
    const owner = { kind: 'personal' as const, kiloUserId: user.id };
    const cacheOwnerKey = `claude-tx-cache-${user.id}`;
    const load = jest.fn(async () => new Set(['model']));
    invalidateClaudeBillingEligibilityCache();
    await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);

    await db.transaction(async tx => {
      await activateClaudeBillingGrant(owner, row.id, user.id, tx);
      await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);
      expect(load).toHaveBeenCalledTimes(1);
    });

    invalidateClaudeBillingEligibilityCache();
    await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);
    expect(load).toHaveBeenCalledTimes(2);

    await activateClaudeBillingGrant(owner, row.id, user.id);
    await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('invalidates eligibility after freeing an owner row when a root insert later fails', async () => {
    const ownerUser = await insertTestUser();
    const otherUser = await insertTestUser();
    await db.insert(claude_billing_connections).values([
      {
        kilo_user_id: ownerUser.id,
        user_profile_id: `uprof_owner_${ownerUser.id}`,
        created_by: ownerUser.id,
        status: 'connected',
        connected_at: '2026-06-01T00:00:00Z',
      },
      {
        kilo_user_id: otherUser.id,
        user_profile_id: `uprof_other_${otherUser.id}`,
        created_by: otherUser.id,
        status: 'connected',
        connected_at: '2026-06-01T00:00:00Z',
      },
    ]);
    const owner = { kind: 'personal' as const, kiloUserId: ownerUser.id };
    const cacheOwnerKey = `claude-root-insert-cache-${ownerUser.id}`;
    const load = jest.fn(async () => new Set(['model']));
    invalidateClaudeBillingEligibilityCache();
    await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);

    await expect(
      insertClaudeBillingProfile(owner, `uprof_other_${otherUser.id}`, ownerUser.id)
    ).rejects.toThrow('Claude user profile belongs to another scope');

    await getCachedClaudeBillingServedModelIds(cacheOwnerKey, ['model'], load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: ownerUser.id })
    ).toMatchObject({ status: 'removed' });
  });

  it('writes a refusal on the caller transaction and loses it when that transaction rolls back', async () => {
    const user = await insertTestUser();
    const profileId = `uprof_${user.id}`;
    const connectedAt = '2026-05-01T00:00:00Z';
    await db.insert(claude_billing_connections).values({
      kilo_user_id: user.id,
      user_profile_id: profileId,
      created_by: user.id,
      status: 'connected',
      connected_at: connectedAt,
    });
    await recordClaudeBillingRefusal(profileId, 'permission_error', connectedAt);

    await expect(
      db.transaction(async tx => {
        await recordClaudeBillingRefusal(profileId, 'billing_error', connectedAt, tx);
        const inTransaction = await getClaudeBillingConnection(
          { kind: 'personal', kiloUserId: user.id },
          tx
        );
        expect(inTransaction?.last_refusal_code).toBe('billing_error');
        throw new Error('roll back the refusal');
      })
    ).rejects.toThrow('roll back the refusal');

    const committed = await getClaudeBillingConnection({
      kind: 'personal',
      kiloUserId: user.id,
    });
    expect(committed?.last_refusal_code).toBe('permission_error');
  });

  it.each([
    [403, { error: { message: 'model access denied' } }, 'permission_error', false],
    [
      403,
      { error: { type: 'invalid_request_error', code: 'permission_error' } },
      'permission_error',
      false,
    ],
    [
      403,
      { error: { type: 'permission_error', details: { error_code: 'user_profile_not_billable' } } },
      'user_profile_not_billable',
      true,
    ],
    [
      403,
      {
        error: {
          type: 'permission_error',
          details: { error_code: 'user_profile_billing_not_authorized' },
        },
      },
      'user_profile_billing_not_authorized',
      true,
    ],
    [
      402,
      {
        error: {
          type: 'billing_error',
          details: { error_code: 'linked_organization_billing_unavailable' },
        },
      },
      'linked_organization_billing_unavailable',
      false,
    ],
    [
      402,
      { error: { type: 'billing_error', details: { error_code: 'linked_organization_limit' } } },
      'billing_error',
      false,
    ],
    [
      403,
      { error: { type: 'permission_error', details: { error_code: 'organization_not_allowed' } } },
      'permission_error',
      false,
    ],
    [402, { error: { code: 'billing_error' } }, 'billing_error', false],
    [
      402,
      { error: { details: { error_code: 'linked_organization_spend_limit_reached' } } },
      'linked_organization_spend_limit_reached',
      false,
    ],
  ] as const)('handles a refusal over either API (%s)', (status, body, code, terminal) => {
    expect(claudeBillingRefusalCodeFor(status, body)).toBe(code);
    expect(isClaudeBillingConnectionDead(code)).toBe(terminal);
  });
});
