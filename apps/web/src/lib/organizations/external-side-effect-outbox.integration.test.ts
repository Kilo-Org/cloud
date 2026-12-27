import { randomUUID } from 'node:crypto';
import { describe, test, expect } from '@jest/globals';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  external_side_effect_outbox,
  organization_invitations,
  type NewExternalSideEffectOutboxRow,
} from '@kilocode/db/schema';
import {
  cleanupInviteEmailOutbox,
  revokeInviteEmail,
} from '@kilocode/db/external-side-effect-outbox';

const LIVE_EXPIRES_AT = '2030-01-01T00:00:00.000Z';
const CLAIMED_AT = '2025-01-02T00:00:00.000Z';
const NEXT_ATTEMPT_AT = '2025-01-03T00:00:00.000Z';
const DELIVERED_AT = '2025-01-04T00:00:00.000Z';

describe('cleanupInviteEmailOutbox operation scoping', () => {
  test('leaves non-invite purge rows unchanged while cleaning up invite rows', async () => {
    const rollback = new Error('rollback transaction');
    const purgeInvitationIds: string[] = [];

    try {
      await db.transaction(async tx => {
        const insertLiveInvitation = async (label: string) => {
          const invitationId = randomUUID();
          await tx.insert(organization_invitations).values({
            id: invitationId,
            organization_id: randomUUID(),
            email: `${label}@example.com`,
            role: 'member',
            invited_by: 'test',
            expires_at: LIVE_EXPIRES_AT,
          });
          return invitationId;
        };

        const botLiveInvitationId = await insertLiveInvitation('purge-bot-live');
        const webhookLiveInvitationId = await insertLiveInvitation('purge-webhook-live');
        const inviteLiveInvitationId = await insertLiveInvitation('invite-live');

        const botTerminalId = randomUUID();
        const botUnredactedTerminalId = botLiveInvitationId;
        const botPendingId = randomUUID();
        const webhookTerminalId = randomUUID();
        const webhookUnredactedTerminalId = webhookLiveInvitationId;
        const webhookPendingId = randomUUID();
        purgeInvitationIds.push(
          botTerminalId,
          botUnredactedTerminalId,
          botPendingId,
          webhookTerminalId,
          webhookUnredactedTerminalId,
          webhookPendingId
        );

        const botPayload = (userId = randomUUID()) => ({ userId });
        const webhookPayload = () => ({
          userId: randomUUID(),
          personalTriggerIds: ['trigger-1'],
          organizationTriggers: [{ triggerId: 'trigger-2', organizationId: randomUUID() }],
        });

        const deletedInviteId = randomUUID();
        const redactedInviteId = inviteLiveInvitationId;
        const failedInviteId = randomUUID();

        const rows: NewExternalSideEffectOutboxRow[] = [
          // Non-invite purge rows that a cleanup missing its operation filter would
          // delete, redact, or fail respectively.
          {
            operation: 'purge_bot_identity_links',
            invitation_id: botTerminalId,
            payload: botPayload(),
            status: 'delivered',
            attempts: 3,
            next_attempt_at: NEXT_ATTEMPT_AT,
            claimed_at: CLAIMED_AT,
            delivered_at: DELIVERED_AT,
            last_error: 'bot-terminal-error',
          },
          {
            operation: 'purge_bot_identity_links',
            invitation_id: botUnredactedTerminalId,
            payload: botPayload(),
            status: 'failed',
            attempts: 2,
            next_attempt_at: NEXT_ATTEMPT_AT,
            claimed_at: CLAIMED_AT,
            last_error: null,
          },
          {
            operation: 'purge_bot_identity_links',
            invitation_id: botPendingId,
            payload: botPayload(),
            status: 'pending',
            attempts: 1,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'bot-pending-error',
          },
          {
            operation: 'purge_webhook_triggers',
            invitation_id: webhookTerminalId,
            payload: webhookPayload(),
            status: 'failed',
            attempts: 4,
            next_attempt_at: NEXT_ATTEMPT_AT,
            claimed_at: CLAIMED_AT,
            last_error: 'webhook-terminal-error',
          },
          {
            operation: 'purge_webhook_triggers',
            invitation_id: webhookUnredactedTerminalId,
            payload: webhookPayload(),
            status: 'delivered',
            attempts: 2,
            next_attempt_at: NEXT_ATTEMPT_AT,
            claimed_at: CLAIMED_AT,
            delivered_at: DELIVERED_AT,
            last_error: null,
          },
          {
            operation: 'purge_webhook_triggers',
            invitation_id: webhookPendingId,
            payload: webhookPayload(),
            status: 'pending',
            attempts: 1,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'webhook-pending-error',
          },
          // Invite-email control rows that must be deleted, redacted, and failed.
          {
            operation: 'send_org_invite_email',
            invitation_id: deletedInviteId,
            payload: {
              invitationId: deletedInviteId,
              redacted: true,
            },
            status: 'delivered',
            attempts: 1,
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: redactedInviteId,
            payload: {
              invitationId: redactedInviteId,
              to: 'invite-redacted@example.com',
              organizationName: 'Test Org',
              inviterName: 'Test Inviter',
              acceptInviteUrl: 'https://example.com/accept/redacted',
            },
            status: 'delivered',
            attempts: 1,
            delivered_at: DELIVERED_AT,
            last_error: 'legacy invite error',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: failedInviteId,
            payload: {
              invitationId: failedInviteId,
              to: 'invite-failed@example.com',
              organizationName: 'Test Org',
              inviterName: 'Test Inviter',
              acceptInviteUrl: 'https://example.com/accept/failed',
            },
            status: 'pending',
            attempts: 1,
            next_attempt_at: NEXT_ATTEMPT_AT,
          },
        ];

        // The unredacted terminal purge rows reference live invitations so the
        // delete step does not remove them before the redact step runs.
        await tx.insert(external_side_effect_outbox).values(rows);

        const purgeRowsBefore = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(inArray(external_side_effect_outbox.invitation_id, purgeInvitationIds))
          .orderBy(asc(external_side_effect_outbox.id));
        expect(purgeRowsBefore).toHaveLength(6);

        const result = await cleanupInviteEmailOutbox(tx, 5000);
        expect(result.deleted).toBeGreaterThanOrEqual(1);
        expect(result.redacted).toBeGreaterThanOrEqual(1);
        expect(result.failed).toBeGreaterThanOrEqual(1);

        const purgeRowsAfter = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(inArray(external_side_effect_outbox.invitation_id, purgeInvitationIds))
          .orderBy(asc(external_side_effect_outbox.id));
        expect(purgeRowsAfter).toEqual(purgeRowsBefore);

        const deletedRows = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, deletedInviteId));
        expect(deletedRows).toHaveLength(0);

        const [redactedRow] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, redactedInviteId));
        expect(redactedRow.status).toBe('delivered');
        expect(redactedRow.payload).toEqual({
          invitationId: redactedInviteId,
          redacted: true,
        });
        expect(redactedRow.last_error).toBeNull();

        const [failedRow] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, failedInviteId));
        expect(failedRow.status).toBe('failed');
        expect(failedRow.claimed_at).toBeNull();
        expect(failedRow.next_attempt_at).toBeNull();
        expect(failedRow.last_error).toBe('expired_or_accepted');
        expect(failedRow.payload).toEqual({
          invitationId: failedInviteId,
          redacted: true,
        });

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});

describe('cleanupInviteEmailOutbox live failed rows', () => {
  test('redacts live failed invite rows and clears legacy errors without touching live pending rows', async () => {
    const rollback = new Error('rollback transaction');

    try {
      await db.transaction(async tx => {
        const insertLiveInvitation = async (label: string) => {
          const invitationId = randomUUID();
          await tx.insert(organization_invitations).values({
            id: invitationId,
            organization_id: randomUUID(),
            email: `${label}@example.com`,
            role: 'member',
            invited_by: 'test',
            expires_at: LIVE_EXPIRES_AT,
          });
          return invitationId;
        };

        const unredactedFailedInvitationId = await insertLiveInvitation('failed-unredacted');
        const alreadyRedactedFailedInvitationId = await insertLiveInvitation('failed-redacted');
        const livePendingInvitationId = await insertLiveInvitation('pending-live');

        const legacyPayload = (invitationId: string, label: string) => ({
          invitationId,
          to: `${label}@example.com`,
          organizationName: 'Test Org',
          inviterName: 'Test Inviter',
          acceptInviteUrl: `https://example.com/accept/${invitationId}`,
        });

        await tx.insert(external_side_effect_outbox).values([
          {
            operation: 'send_org_invite_email',
            invitation_id: unredactedFailedInvitationId,
            payload: legacyPayload(unredactedFailedInvitationId, 'failed-unredacted'),
            status: 'failed',
            attempts: 3,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            delivered_at: DELIVERED_AT,
            last_error: 'legacy failed invite error',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: alreadyRedactedFailedInvitationId,
            payload: {
              invitationId: alreadyRedactedFailedInvitationId,
              redacted: true,
            },
            status: 'failed',
            attempts: 2,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'legacy error on redacted row',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: livePendingInvitationId,
            payload: legacyPayload(livePendingInvitationId, 'pending-live'),
            status: 'pending',
            attempts: 1,
            next_attempt_at: NEXT_ATTEMPT_AT,
            claimed_at: CLAIMED_AT,
          },
        ]);

        const loadRow = async (invitationId: string) => {
          const [row] = await tx
            .select()
            .from(external_side_effect_outbox)
            .where(eq(external_side_effect_outbox.invitation_id, invitationId));
          return row;
        };

        const unredactedBefore = await loadRow(unredactedFailedInvitationId);
        const alreadyRedactedBefore = await loadRow(alreadyRedactedFailedInvitationId);
        const livePendingBefore = await loadRow(livePendingInvitationId);

        const result = await cleanupInviteEmailOutbox(tx, 5000);
        expect(result.redacted).toBeGreaterThanOrEqual(2);

        const unredactedAfter = await loadRow(unredactedFailedInvitationId);
        expect(unredactedAfter).toEqual({
          ...unredactedBefore,
          payload: {
            invitationId: unredactedFailedInvitationId,
            redacted: true,
          },
          last_error: null,
        });
        expect(unredactedAfter.status).toBe('failed');
        expect(unredactedAfter.attempts).toBe(unredactedBefore.attempts);
        expect(unredactedAfter.delivered_at).toEqual(unredactedBefore.delivered_at);
        expect(unredactedAfter.claimed_at).toEqual(unredactedBefore.claimed_at);
        expect(unredactedAfter.next_attempt_at).toEqual(unredactedBefore.next_attempt_at);

        const alreadyRedactedAfter = await loadRow(alreadyRedactedFailedInvitationId);
        expect(alreadyRedactedAfter).toEqual({
          ...alreadyRedactedBefore,
          last_error: null,
        });

        const livePendingAfter = await loadRow(livePendingInvitationId);
        expect(livePendingAfter).toEqual(livePendingBefore);

        expect(await loadRow(unredactedFailedInvitationId)).toEqual(unredactedAfter);
        expect(await loadRow(alreadyRedactedFailedInvitationId)).toEqual(alreadyRedactedAfter);
        expect(await loadRow(livePendingInvitationId)).toEqual(livePendingBefore);

        const repeatResult = await cleanupInviteEmailOutbox(tx, 5000);
        expect(repeatResult).toEqual({ deleted: 0, redacted: 0, failed: 0 });
        expect(await loadRow(unredactedFailedInvitationId)).toEqual(unredactedAfter);
        expect(await loadRow(alreadyRedactedFailedInvitationId)).toEqual(alreadyRedactedAfter);
        expect(await loadRow(livePendingInvitationId)).toEqual(livePendingBefore);

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});

describe('revokeInviteEmail', () => {
  test('redacts delivered invite history by default and keeps active-only history', async () => {
    const rollback = new Error('rollback transaction');

    try {
      await db.transaction(async tx => {
        const deliveredInvitationId = randomUUID();
        const activeOnlyInvitationId = randomUUID();
        const nonInviteInvitationId = randomUUID();
        const legacyPayload = (invitationId: string) => ({
          invitationId,
          to: 'legacy-invitee@example.com',
          organizationName: 'Test Org',
          inviterName: 'Test Inviter',
          acceptInviteUrl: `https://example.com/accept/${invitationId}`,
        });

        await tx.insert(external_side_effect_outbox).values([
          {
            operation: 'send_org_invite_email',
            invitation_id: deliveredInvitationId,
            payload: legacyPayload(deliveredInvitationId),
            status: 'delivered',
            attempts: 2,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: activeOnlyInvitationId,
            payload: legacyPayload(activeOnlyInvitationId),
            status: 'delivered',
            attempts: 1,
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'purge_bot_identity_links',
            invitation_id: nonInviteInvitationId,
            payload: { userId: randomUUID() },
            status: 'delivered',
            attempts: 1,
            delivered_at: DELIVERED_AT,
          },
        ]);

        const [deliveredBefore] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(
            and(
              eq(external_side_effect_outbox.invitation_id, deliveredInvitationId),
              eq(external_side_effect_outbox.operation, 'send_org_invite_email')
            )
          );
        const [nonInviteBefore] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(
            and(
              eq(external_side_effect_outbox.invitation_id, nonInviteInvitationId),
              eq(external_side_effect_outbox.operation, 'purge_bot_identity_links')
            )
          );
        const [activeOnlyBefore] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, activeOnlyInvitationId));

        const revoked = await revokeInviteEmail(tx, deliveredInvitationId);
        expect(revoked).toHaveLength(1);

        const [revokedRow] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(
            and(
              eq(external_side_effect_outbox.invitation_id, deliveredInvitationId),
              eq(external_side_effect_outbox.operation, 'send_org_invite_email')
            )
          );
        expect(revokedRow.status).toBe('failed');
        expect(revokedRow.last_error).toBe('revoked');
        expect(revokedRow.payload).toEqual({
          invitationId: deliveredInvitationId,
          redacted: true,
        });
        expect(revokedRow.claimed_at).toBeNull();
        expect(revokedRow.next_attempt_at).toBeNull();
        expect(revokedRow.delivered_at).toBe(deliveredBefore.delivered_at);
        expect(revokedRow.attempts).toBe(deliveredBefore.attempts);

        const [activeOnlyAfter] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, activeOnlyInvitationId));
        expect(activeOnlyAfter).toEqual(activeOnlyBefore);

        const [nonInviteAfter] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(
            and(
              eq(external_side_effect_outbox.invitation_id, nonInviteInvitationId),
              eq(external_side_effect_outbox.operation, 'purge_bot_identity_links')
            )
          );
        expect(nonInviteAfter).toEqual(nonInviteBefore);

        const activeOnlyRevoked = await revokeInviteEmail(tx, activeOnlyInvitationId, {
          onlyActive: true,
        });
        expect(activeOnlyRevoked).toHaveLength(0);

        const [activeOnlyStillDelivered] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(eq(external_side_effect_outbox.invitation_id, activeOnlyInvitationId));
        expect(activeOnlyStillDelivered).toEqual(activeOnlyBefore);

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});
