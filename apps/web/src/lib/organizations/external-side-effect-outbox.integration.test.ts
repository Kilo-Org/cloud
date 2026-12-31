import { randomUUID } from 'node:crypto';
import { describe, test, expect, jest } from '@jest/globals';
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  external_side_effect_outbox,
  organization_invitations,
  type ExternalSideEffectOutboxOperation,
  type ExternalSideEffectOutboxPayload,
  type ExternalSideEffectOutboxRow,
  type NewExternalSideEffectOutboxRow,
  type WebhookTriggerErasureOutboxPayload,
} from '@kilocode/db/schema';
import {
  claimDueKFactoryOrganizationErasures,
  cleanupInviteEmailOutbox,
  deleteWebhookTriggerErasure,
  enqueueWebhookTriggerErasure,
  INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS,
  INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
  KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
  rearmFailedKFactoryOrganizationErasures,
  reclaimStaleBotIdentityLinkPurges,
  reclaimStaleInviteEmails,
  reclaimStaleKFactoryOrganizationErasures,
  reclaimStaleWebhookTriggerErasures,
  revokeInviteEmail,
  webhookTriggerErasureOutboxId,
  type SideEffectOutboxDatabase,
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

describe('cleanupInviteEmailOutbox bounded sweeps', () => {
  test('bounds delete, redact, and fail sweeps independently to the positive limit', async () => {
    const rollback = new Error('rollback transaction');

    try {
      await db.transaction(async tx => {
        await tx.execute(
          sql`CREATE TEMP TABLE external_side_effect_outbox (LIKE public.external_side_effect_outbox INCLUDING ALL) ON COMMIT DROP`
        );
        await tx.execute(
          sql`CREATE TEMP TABLE organization_invitations (LIKE public.organization_invitations INCLUDING ALL) ON COMMIT DROP`
        );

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

        const invitePayload = (invitationId: string, to: string) => ({
          invitationId,
          to,
          organizationName: 'Test Org',
          inviterName: 'Test Inviter',
          acceptInviteUrl: `https://example.com/accept/${invitationId}`,
        });

        const deletableInvitationIds = [randomUUID(), randomUUID(), randomUUID()];
        const redactableInvitationIds = [
          await insertLiveInvitation('redactable-one'),
          await insertLiveInvitation('redactable-two'),
          await insertLiveInvitation('redactable-three'),
        ];
        const failableInvitationIds = [randomUUID(), randomUUID(), randomUUID()];

        const createdAt = (second: number) =>
          `2020-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;

        const rows: NewExternalSideEffectOutboxRow[] = [
          {
            operation: 'send_org_invite_email',
            invitation_id: deletableInvitationIds[0],
            payload: { invitationId: deletableInvitationIds[0], redacted: true },
            status: 'delivered',
            attempts: 1,
            created_at: createdAt(1),
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: redactableInvitationIds[0],
            payload: invitePayload(redactableInvitationIds[0], 'redactable-one@example.com'),
            status: 'delivered',
            attempts: 1,
            created_at: createdAt(2),
            delivered_at: DELIVERED_AT,
            last_error: 'legacy error one',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: failableInvitationIds[0],
            payload: invitePayload(failableInvitationIds[0], 'failable-one@example.com'),
            status: 'pending',
            attempts: 1,
            created_at: createdAt(3),
            next_attempt_at: NEXT_ATTEMPT_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: deletableInvitationIds[1],
            payload: { invitationId: deletableInvitationIds[1], redacted: true },
            status: 'delivered',
            attempts: 1,
            created_at: createdAt(4),
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: redactableInvitationIds[1],
            payload: invitePayload(redactableInvitationIds[1], 'redactable-two@example.com'),
            status: 'failed',
            attempts: 1,
            created_at: createdAt(5),
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'legacy error two',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: failableInvitationIds[1],
            payload: invitePayload(failableInvitationIds[1], 'failable-two@example.com'),
            status: 'pending',
            attempts: 1,
            created_at: createdAt(6),
            next_attempt_at: NEXT_ATTEMPT_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: deletableInvitationIds[2],
            payload: { invitationId: deletableInvitationIds[2], redacted: true },
            status: 'delivered',
            attempts: 1,
            created_at: createdAt(7),
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: redactableInvitationIds[2],
            payload: invitePayload(redactableInvitationIds[2], 'redactable-three@example.com'),
            status: 'delivered',
            attempts: 1,
            created_at: createdAt(8),
            delivered_at: DELIVERED_AT,
            last_error: 'legacy error four',
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: failableInvitationIds[2],
            payload: invitePayload(failableInvitationIds[2], 'failable-three@example.com'),
            status: 'pending',
            attempts: 1,
            created_at: createdAt(9),
            next_attempt_at: NEXT_ATTEMPT_AT,
          },
        ];

        await tx.insert(external_side_effect_outbox).values(rows);

        const loadRow = async (invitationId: string) => {
          const [row] = await tx
            .select()
            .from(external_side_effect_outbox)
            .where(eq(external_side_effect_outbox.invitation_id, invitationId));
          return row;
        };

        const firstSweep = await cleanupInviteEmailOutbox(tx, 2);
        expect(firstSweep).toEqual({ deleted: 2, redacted: 2, failed: 2 });

        expect(await loadRow(deletableInvitationIds[0])).toBeUndefined();
        expect(await loadRow(deletableInvitationIds[1])).toBeUndefined();
        const remainingDeletable = await loadRow(deletableInvitationIds[2]);
        expect(remainingDeletable).toMatchObject({
          status: 'delivered',
          last_error: null,
        });
        expect(new Date(remainingDeletable.delivered_at!).toISOString()).toBe(DELIVERED_AT);

        for (const invitationId of redactableInvitationIds.slice(0, 2)) {
          const redactedRow = await loadRow(invitationId);
          expect(redactedRow.payload).toEqual({ invitationId, redacted: true });
          expect(redactedRow.last_error).toBeNull();
        }
        const remainingRedactable = await loadRow(redactableInvitationIds[2]);
        expect(remainingRedactable.payload).toEqual(
          invitePayload(redactableInvitationIds[2], 'redactable-three@example.com')
        );
        expect(remainingRedactable.last_error).toBe('legacy error four');

        for (const invitationId of failableInvitationIds.slice(0, 2)) {
          const failedRow = await loadRow(invitationId);
          expect(failedRow).toMatchObject({
            status: 'failed',
            claimed_at: null,
            next_attempt_at: null,
            last_error: 'expired_or_accepted',
            payload: { invitationId, redacted: true },
          });
        }
        const remainingFailable = await loadRow(failableInvitationIds[2]);
        expect(remainingFailable).toMatchObject({
          status: 'pending',
          last_error: null,
          payload: invitePayload(failableInvitationIds[2], 'failable-three@example.com'),
        });
        expect(new Date(remainingFailable.next_attempt_at!).toISOString()).toBe(NEXT_ATTEMPT_AT);

        const secondSweep = await cleanupInviteEmailOutbox(tx, 2);
        expect(secondSweep).toEqual({ deleted: 2, redacted: 1, failed: 1 });

        expect(await loadRow(failableInvitationIds[0])).toBeUndefined();
        expect(await loadRow(failableInvitationIds[1])).toBeUndefined();
        const remainingDeletableAfterSecond = await loadRow(deletableInvitationIds[2]);
        expect(remainingDeletableAfterSecond).toMatchObject({
          status: 'delivered',
          last_error: null,
        });
        expect(new Date(remainingDeletableAfterSecond.delivered_at!).toISOString()).toBe(
          DELIVERED_AT
        );
        const redactedLast = await loadRow(redactableInvitationIds[2]);
        expect(redactedLast.payload).toEqual({
          invitationId: redactableInvitationIds[2],
          redacted: true,
        });
        expect(redactedLast.last_error).toBeNull();
        const failedLast = await loadRow(failableInvitationIds[2]);
        expect(failedLast).toMatchObject({
          status: 'failed',
          claimed_at: null,
          next_attempt_at: null,
          last_error: 'expired_or_accepted',
          payload: { invitationId: failableInvitationIds[2], redacted: true },
        });

        const thirdSweep = await cleanupInviteEmailOutbox(tx, 2);
        expect(thirdSweep).toEqual({ deleted: 2, redacted: 0, failed: 0 });
        expect(await loadRow(deletableInvitationIds[2])).toBeUndefined();
        expect(await loadRow(failableInvitationIds[2])).toBeUndefined();

        const fourthSweep = await cleanupInviteEmailOutbox(tx, 2);
        expect(fourthSweep).toEqual({ deleted: 0, redacted: 0, failed: 0 });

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

describe('claimDueKFactoryOrganizationErasures operation scoping', () => {
  test('claims only due pending organization erasure rows and leaves other operations unchanged', async () => {
    const rollback = new Error('rollback transaction');

    try {
      await db.transaction(async tx => {
        await tx.execute(
          sql`CREATE TEMP TABLE external_side_effect_outbox (LIKE public.external_side_effect_outbox INCLUDING ALL) ON COMMIT DROP`
        );

        const createdAt = (second: number) =>
          `2020-01-01T00:00:${String(second).padStart(2, '0')}.000Z`;
        const erasurePayload = () => ({ organizationId: randomUUID() });

        const futureErasureId = randomUUID();
        const sendingErasureId = randomUUID();
        const deliveredErasureId = randomUUID();
        const unrelatedInviteId = randomUUID();
        const unrelatedPurgeId = randomUUID();
        const eligibleFirstId = randomUUID();
        const eligibleSecondId = randomUUID();

        await tx.insert(external_side_effect_outbox).values([
          {
            operation: 'purge_kfactory_organization',
            invitation_id: futureErasureId,
            payload: erasurePayload(),
            status: 'pending',
            created_at: createdAt(0),
            next_attempt_at: '2030-01-01T00:00:00.000Z',
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: sendingErasureId,
            payload: erasurePayload(),
            status: 'sending',
            created_at: createdAt(1),
            claimed_at: CLAIMED_AT,
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: deliveredErasureId,
            payload: erasurePayload(),
            status: 'delivered',
            created_at: createdAt(2),
            delivered_at: DELIVERED_AT,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: unrelatedInviteId,
            payload: {
              invitationId: unrelatedInviteId,
              to: 'pending-invite@example.com',
              organizationName: 'Test Org',
              inviterName: 'Test Inviter',
              acceptInviteUrl: 'https://example.com/accept/pending-invite',
            },
            status: 'pending',
            created_at: createdAt(3),
            next_attempt_at: '2020-01-01T00:00:00.000Z',
          },
          {
            operation: 'purge_bot_identity_links',
            invitation_id: unrelatedPurgeId,
            payload: { userId: randomUUID() },
            status: 'pending',
            created_at: createdAt(4),
            next_attempt_at: '2020-01-01T00:00:00.000Z',
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: eligibleFirstId,
            payload: erasurePayload(),
            status: 'pending',
            attempts: 2,
            created_at: createdAt(5),
            next_attempt_at: null,
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: eligibleSecondId,
            payload: erasurePayload(),
            status: 'pending',
            attempts: 1,
            created_at: createdAt(6),
            next_attempt_at: '2020-01-01T00:00:00.000Z',
          },
        ]);

        const loadRows = async () =>
          new Map(
            (
              await tx
                .select()
                .from(external_side_effect_outbox)
                .orderBy(asc(external_side_effect_outbox.id))
            ).map(row => [row.id, row] as const)
          );
        const findIdByInvitationId = async (invitationId: string) => {
          const rows = await loadRows();
          for (const row of rows.values()) {
            if (row.invitation_id === invitationId) return row.id;
          }
          throw new Error(`row not found for invitation ${invitationId}`);
        };

        const futureErasureRowId = await findIdByInvitationId(futureErasureId);
        const sendingErasureRowId = await findIdByInvitationId(sendingErasureId);
        const deliveredErasureRowId = await findIdByInvitationId(deliveredErasureId);
        const unrelatedInviteRowId = await findIdByInvitationId(unrelatedInviteId);
        const unrelatedPurgeRowId = await findIdByInvitationId(unrelatedPurgeId);
        const eligibleFirstRowId = await findIdByInvitationId(eligibleFirstId);
        const eligibleSecondRowId = await findIdByInvitationId(eligibleSecondId);
        const before = await loadRows();

        const firstClaim = await claimDueKFactoryOrganizationErasures(tx, 1);
        expect(firstClaim).toHaveLength(1);
        expect(firstClaim[0].id).toBe(eligibleFirstRowId);
        expect(firstClaim[0].status).toBe('sending');
        expect(firstClaim[0].claimed_at).not.toBeNull();

        const afterFirstClaim = await loadRows();
        expect(afterFirstClaim.get(eligibleFirstRowId)).toMatchObject({
          status: 'sending',
          attempts: 2,
        });
        expect(afterFirstClaim.get(eligibleFirstRowId)!.claimed_at).not.toBeNull();
        for (const unchangedId of [
          futureErasureRowId,
          sendingErasureRowId,
          deliveredErasureRowId,
          unrelatedInviteRowId,
          unrelatedPurgeRowId,
          eligibleSecondRowId,
        ]) {
          expect(afterFirstClaim.get(unchangedId)).toEqual(before.get(unchangedId));
        }

        const secondClaim = await claimDueKFactoryOrganizationErasures(tx, 5);
        expect(secondClaim).toHaveLength(1);
        expect(secondClaim[0].id).toBe(eligibleSecondRowId);
        expect(secondClaim[0].status).toBe('sending');
        expect(secondClaim[0].claimed_at).not.toBeNull();

        const afterSecondClaim = await loadRows();
        for (const unchangedId of [
          futureErasureRowId,
          sendingErasureRowId,
          deliveredErasureRowId,
          unrelatedInviteRowId,
          unrelatedPurgeRowId,
        ]) {
          expect(afterSecondClaim.get(unchangedId)).toEqual(before.get(unchangedId));
        }

        expect(await claimDueKFactoryOrganizationErasures(tx, 5)).toEqual([]);

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});

describe('rearmFailedKFactoryOrganizationErasures operation scoping', () => {
  test('rearms only failed non-malformed organization erasure rows and leaves other rows unchanged', async () => {
    const rollback = new Error('rollback transaction');

    try {
      await db.transaction(async tx => {
        await tx.execute(
          sql`CREATE TEMP TABLE external_side_effect_outbox (LIKE public.external_side_effect_outbox INCLUDING ALL) ON COMMIT DROP`
        );

        const erasurePayload = () => ({ organizationId: randomUUID() });
        const ids = {
          eligibleNullError: randomUUID(),
          eligibleTransientError: randomUUID(),
          malformed: randomUUID(),
          otherInviteError: randomUUID(),
          otherPurgeError: randomUUID(),
          pendingErasure: randomUUID(),
          sendingErasure: randomUUID(),
          deliveredErasure: randomUUID(),
        };

        await tx.insert(external_side_effect_outbox).values([
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.eligibleNullError,
            payload: erasurePayload(),
            status: 'failed',
            attempts: 3,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: null,
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.eligibleTransientError,
            payload: erasurePayload(),
            status: 'failed',
            attempts: 4,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'transient-failure',
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.malformed,
            payload: erasurePayload(),
            status: 'failed',
            attempts: 5,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
          },
          {
            operation: 'send_org_invite_email',
            invitation_id: ids.otherInviteError,
            payload: {
              invitationId: ids.otherInviteError,
              to: 'failed-invite@example.com',
              organizationName: 'Test Org',
              inviterName: 'Test Inviter',
              acceptInviteUrl: 'https://example.com/accept/failed-invite',
            },
            status: 'failed',
            attempts: 2,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: null,
          },
          {
            operation: 'purge_bot_identity_links',
            invitation_id: ids.otherPurgeError,
            payload: { userId: randomUUID() },
            status: 'failed',
            attempts: 2,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'transient-failure',
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.pendingErasure,
            payload: erasurePayload(),
            status: 'pending',
            attempts: 1,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: null,
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.sendingErasure,
            payload: erasurePayload(),
            status: 'sending',
            attempts: 1,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: null,
          },
          {
            operation: 'purge_kfactory_organization',
            invitation_id: ids.deliveredErasure,
            payload: erasurePayload(),
            status: 'delivered',
            attempts: 1,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            delivered_at: DELIVERED_AT,
            last_error: null,
          },
        ]);

        const loadRows = async () =>
          new Map(
            (
              await tx
                .select()
                .from(external_side_effect_outbox)
                .orderBy(asc(external_side_effect_outbox.id))
            ).map(row => [row.invitation_id, row] as const)
          );
        const before = await loadRows();
        const beforeMs = Date.now();
        const rearmed = await rearmFailedKFactoryOrganizationErasures(tx);
        const afterMs = Date.now();

        expect(rearmed.map(row => row.invitation_id).sort()).toEqual(
          [ids.eligibleNullError, ids.eligibleTransientError].sort()
        );

        const after = await loadRows();
        for (const invitationId of [ids.eligibleNullError, ids.eligibleTransientError]) {
          const row = after.get(invitationId)!;
          expect(row).toEqual({
            ...before.get(invitationId)!,
            status: 'pending',
            attempts: 0,
            claimed_at: null,
            next_attempt_at: row.next_attempt_at,
          });
          const nextAttemptMs = new Date(row.next_attempt_at!).getTime();
          expect(nextAttemptMs).toBeGreaterThanOrEqual(
            beforeMs + INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS - 60_000
          );
          expect(nextAttemptMs).toBeLessThanOrEqual(
            afterMs + INVITE_EMAIL_OUTBOX_MAX_RETRY_BACKOFF_MS + 60_000
          );
        }

        for (const invitationId of [
          ids.malformed,
          ids.otherInviteError,
          ids.otherPurgeError,
          ids.pendingErasure,
          ids.sendingErasure,
          ids.deliveredErasure,
        ]) {
          expect(after.get(invitationId)).toEqual(before.get(invitationId));
        }

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});

const CLOCK_SKEW_MS = 60 * 60 * 1000;

const STALE_RECLAIM_OPERATIONS: readonly ExternalSideEffectOutboxOperation[] = [
  'send_org_invite_email',
  'purge_bot_identity_links',
  'purge_webhook_triggers',
  'purge_kfactory_organization',
];

type StaleReclaimCase = {
  name: string;
  operation: ExternalSideEffectOutboxOperation;
  reclaim: (database: SideEffectOutboxDatabase) => Promise<ExternalSideEffectOutboxRow[]>;
};

const STALE_RECLAIM_CASES: StaleReclaimCase[] = [
  {
    name: 'invite email',
    operation: 'send_org_invite_email',
    reclaim: reclaimStaleInviteEmails,
  },
  {
    name: 'bot identity link purge',
    operation: 'purge_bot_identity_links',
    reclaim: reclaimStaleBotIdentityLinkPurges,
  },
  {
    name: 'webhook trigger erasure',
    operation: 'purge_webhook_triggers',
    reclaim: reclaimStaleWebhookTriggerErasures,
  },
  {
    name: 'KFactory organization erasure',
    operation: 'purge_kfactory_organization',
    reclaim: reclaimStaleKFactoryOrganizationErasures,
  },
];

function staleReclaimPayload(
  operation: ExternalSideEffectOutboxOperation,
  invitationId: string
): ExternalSideEffectOutboxPayload {
  switch (operation) {
    case 'send_org_invite_email':
      return { invitationId, redacted: true };
    case 'purge_bot_identity_links':
      return { userId: randomUUID() };
    case 'purge_webhook_triggers':
      return {
        userId: randomUUID(),
        personalTriggerIds: [randomUUID()],
        organizationTriggers: [{ triggerId: randomUUID(), organizationId: randomUUID() }],
      };
    case 'purge_kfactory_organization':
      return { organizationId: randomUUID() };
  }
  throw new Error(`Unexpected external side effect operation: ${String(operation)}`);
}

async function withSkewedApplicationClock<T>(nowMs: number, run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers({
    now: nowMs,
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'requestAnimationFrame',
      'cancelAnimationFrame',
      'requestIdleCallback',
      'cancelIdleCallback',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  try {
    return await run();
  } finally {
    jest.useRealTimers();
  }
}

type ClaimedAtKind = 'just-before-cutoff' | 'exactly-at-cutoff' | 'just-after-cutoff' | 'null';

type StaleReclaimFixture = {
  key: string;
  claimedAt: ClaimedAtKind;
  row: NewExternalSideEffectOutboxRow;
};

describe('stale-reclaim-database-clock', () => {
  for (const skew of [
    { label: 'ahead of', offsetMs: CLOCK_SKEW_MS },
    { label: 'behind', offsetMs: -CLOCK_SKEW_MS },
  ]) {
    for (const reclaimCase of STALE_RECLAIM_CASES) {
      test(`reclaims ${reclaimCase.name} rows using the database clock with application time ${skew.label} it`, async () => {
        const rollback = new Error('rollback transaction');

        try {
          await db.transaction(async tx => {
            await tx.execute(
              sql`CREATE TEMP TABLE external_side_effect_outbox (LIKE public.external_side_effect_outbox INCLUDING ALL) ON COMMIT DROP`
            );

            const { rows: nowRows } = await tx.execute<{ now: string }>(sql`SELECT now() AS now`);
            const databaseNow = nowRows[0]?.now;
            if (!databaseNow) throw new Error('database clock unavailable');
            const databaseNowMs = new Date(databaseNow).getTime();
            if (!Number.isFinite(databaseNowMs)) {
              throw new Error('database clock did not parse to a valid timestamp');
            }

            const otherOperations = STALE_RECLAIM_OPERATIONS.filter(
              operation => operation !== reclaimCase.operation
            );
            const invitationIds = {
              justOlder: randomUUID(),
              exactCutoff: randomUUID(),
              justNewer: randomUUID(),
              nullClaim: randomUUID(),
              pendingStale: randomUUID(),
              deliveredStale: randomUUID(),
              failedStale: randomUUID(),
              otherOperations: new Map(
                otherOperations.map(operation => [operation, randomUUID()] as const)
              ),
            };

            const fixtures: StaleReclaimFixture[] = [
              {
                key: 'just-older',
                claimedAt: 'just-before-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.justOlder,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.justOlder),
                  status: 'sending',
                  attempts: 2,
                  next_attempt_at: NEXT_ATTEMPT_AT,
                  last_error: 'stale-just-older',
                },
              },
              {
                key: 'exactly-at-cutoff',
                claimedAt: 'exactly-at-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.exactCutoff,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.exactCutoff),
                  status: 'sending',
                  attempts: 3,
                  next_attempt_at: NEXT_ATTEMPT_AT,
                  last_error: null,
                },
              },
              {
                key: 'just-newer',
                claimedAt: 'just-after-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.justNewer,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.justNewer),
                  status: 'sending',
                  attempts: 4,
                  next_attempt_at: NEXT_ATTEMPT_AT,
                  last_error: 'fresh-claim',
                },
              },
              {
                key: 'null-claim',
                claimedAt: 'null',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.nullClaim,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.nullClaim),
                  status: 'sending',
                  attempts: 5,
                  next_attempt_at: NEXT_ATTEMPT_AT,
                  last_error: 'null-claim',
                },
              },
              {
                key: 'pending-stale-claim',
                claimedAt: 'just-before-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.pendingStale,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.pendingStale),
                  status: 'pending',
                  attempts: 1,
                  next_attempt_at: NEXT_ATTEMPT_AT,
                  last_error: 'pending-stale-claim',
                },
              },
              {
                key: 'delivered-stale-claim',
                claimedAt: 'just-before-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.deliveredStale,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.deliveredStale),
                  status: 'delivered',
                  attempts: 1,
                  delivered_at: DELIVERED_AT,
                  last_error: 'delivered-stale-claim',
                },
              },
              {
                key: 'failed-stale-claim',
                claimedAt: 'just-before-cutoff',
                row: {
                  operation: reclaimCase.operation,
                  invitation_id: invitationIds.failedStale,
                  payload: staleReclaimPayload(reclaimCase.operation, invitationIds.failedStale),
                  status: 'failed',
                  attempts: 8,
                  next_attempt_at: null,
                  last_error: 'failed-stale-claim',
                },
              },
              ...otherOperations.map((operation, index) => {
                const invitationId = invitationIds.otherOperations.get(operation);
                if (!invitationId) throw new Error(`missing fixture id for ${operation}`);
                return {
                  key: `other-${operation}`,
                  claimedAt: 'just-before-cutoff' as const,
                  row: {
                    operation,
                    invitation_id: invitationId,
                    payload: staleReclaimPayload(operation, invitationId),
                    status: 'sending' as const,
                    attempts: index + 1,
                    next_attempt_at: NEXT_ATTEMPT_AT,
                    last_error: `other-${operation}`,
                  },
                };
              }),
            ];

            await tx
              .insert(external_side_effect_outbox)
              .values(fixtures.map(fixture => fixture.row));

            const updateClaimedAt = async (
              claimedAt: Exclude<ClaimedAtKind, 'null'>,
              value: SQL
            ) => {
              const ids = fixtures
                .filter(fixture => fixture.claimedAt === claimedAt)
                .map(fixture => fixture.row.invitation_id);
              if (ids.length === 0) return;
              await tx
                .update(external_side_effect_outbox)
                .set({ claimed_at: value })
                .where(inArray(external_side_effect_outbox.invitation_id, ids));
            };

            await updateClaimedAt(
              'just-before-cutoff',
              sql`now() - (${INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS} * interval '1 millisecond') - interval '1 millisecond'`
            );
            await updateClaimedAt(
              'exactly-at-cutoff',
              sql`now() - (${INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS} * interval '1 millisecond')`
            );
            await updateClaimedAt(
              'just-after-cutoff',
              sql`now() - (${INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS} * interval '1 millisecond') + interval '1 millisecond'`
            );

            const loadRows = async () => {
              const rows = await tx
                .select()
                .from(external_side_effect_outbox)
                .orderBy(asc(external_side_effect_outbox.id));
              return new Map(rows.map(row => [row.invitation_id, row] as const));
            };
            const keyByInvitationId = new Map(
              fixtures.map(fixture => [fixture.row.invitation_id, fixture.key] as const)
            );
            const before = await loadRows();
            expect(before.size).toBe(fixtures.length);

            const reclaimed = await withSkewedApplicationClock(databaseNowMs + skew.offsetMs, () =>
              reclaimCase.reclaim(tx)
            );

            const expectedReclaimedKeys = ['just-older', 'exactly-at-cutoff'];
            const reclaimedKeys = reclaimed.map(
              row => keyByInvitationId.get(row.invitation_id) ?? row.invitation_id
            );
            expect(reclaimedKeys.sort()).toEqual([...expectedReclaimedKeys].sort());

            const after = await loadRows();
            expect(after.size).toBe(fixtures.length);

            for (const returnedRow of reclaimed) {
              expect(after.get(returnedRow.invitation_id)).toEqual(returnedRow);
            }

            for (const fixture of fixtures) {
              const beforeRow = before.get(fixture.row.invitation_id);
              const afterRow = after.get(fixture.row.invitation_id);
              if (!beforeRow || !afterRow) {
                throw new Error(`missing fixture row for ${fixture.key}`);
              }
              if (expectedReclaimedKeys.includes(fixture.key)) {
                expect(afterRow).toEqual({
                  ...beforeRow,
                  status: 'pending',
                  claimed_at: null,
                });
              } else {
                expect(afterRow).toEqual(beforeRow);
              }
            }

            throw rollback;
          });
        } catch (error) {
          if (error !== rollback) throw error;
        } finally {
          jest.useRealTimers();
        }
      });
    }
  }
});

describe('webhook trigger erasure outbox merging', () => {
  test('keeps an in-flight claim while merging new trigger work and fences its delete', async () => {
    const rollback = new Error('rollback transaction');
    try {
      await db.transaction(async tx => {
        const userId = randomUUID();
        const firstPersonal = `personal-${randomUUID()}`;
        const secondPersonal = `personal-${randomUUID()}`;
        const firstPersonalRowId = randomUUID();
        const secondPersonalRowId = randomUUID();
        const firstOrganizationId = randomUUID();
        const secondOrganizationId = randomUUID();
        const sharedTriggerId = `org-${randomUUID()}`;
        const firstOrganizationTrigger = {
          triggerId: sharedTriggerId,
          organizationId: firstOrganizationId,
          rowId: randomUUID(),
        };
        const secondOrganizationTrigger = {
          triggerId: sharedTriggerId,
          organizationId: secondOrganizationId,
          rowId: randomUUID(),
        };
        await enqueueWebhookTriggerErasure(tx, {
          userId,
          personalTriggerIds: [firstPersonal],
          personalTriggerRowIds: { [firstPersonal]: firstPersonalRowId },
          organizationTriggers: [firstOrganizationTrigger],
          organizationCreatorDetach: {
            organizationIds: [firstOrganizationId],
            createdBefore: '2026-01-01T00:00:00.000Z',
          },
        });
        const [claimed] = await tx
          .update(external_side_effect_outbox)
          .set({
            status: 'sending',
            attempts: 2,
            claimed_at: CLAIMED_AT,
            next_attempt_at: NEXT_ATTEMPT_AT,
            last_error: 'previous attempt',
          })
          .where(
            eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(userId))
          )
          .returning();

        await enqueueWebhookTriggerErasure(tx, {
          userId,
          personalTriggerIds: [secondPersonal],
          personalTriggerRowIds: { [secondPersonal]: secondPersonalRowId },
          organizationTriggers: [secondOrganizationTrigger],
          organizationCreatorDetach: {
            organizationIds: [secondOrganizationId],
            createdBefore: '2026-01-02T00:00:00.000Z',
          },
        });

        const [merged] = await tx
          .select()
          .from(external_side_effect_outbox)
          .where(
            eq(external_side_effect_outbox.invitation_id, webhookTriggerErasureOutboxId(userId))
          );
        const mergedData = merged!.payload as WebhookTriggerErasureOutboxPayload;
        expect(merged).toMatchObject({
          id: claimed!.id,
          status: 'sending',
          attempts: 2,
          claimed_at: claimed!.claimed_at,
          next_attempt_at: claimed!.next_attempt_at,
          last_error: 'previous attempt',
        });
        expect(new Date(merged!.claimed_at!).toISOString()).toBe(CLAIMED_AT);
        expect(new Date(merged!.next_attempt_at!).toISOString()).toBe(NEXT_ATTEMPT_AT);
        expect([...mergedData.personalTriggerIds].sort()).toEqual(
          [firstPersonal, secondPersonal].sort()
        );
        expect(mergedData.personalTriggerRowIds).toEqual({
          [firstPersonal]: firstPersonalRowId,
          [secondPersonal]: secondPersonalRowId,
        });
        const organizationSortKey = (entry: { organizationId: string; triggerId: string }) =>
          `${entry.organizationId}:${entry.triggerId}`;
        expect(
          [...mergedData.organizationTriggers].sort((a, b) =>
            organizationSortKey(a).localeCompare(organizationSortKey(b))
          )
        ).toEqual(
          [firstOrganizationTrigger, secondOrganizationTrigger].sort((a, b) =>
            organizationSortKey(a).localeCompare(organizationSortKey(b))
          )
        );
        expect([...(mergedData.organizationCreatorDetach?.organizationIds ?? [])].sort()).toEqual(
          [firstOrganizationId, secondOrganizationId].sort()
        );
        expect(mergedData.organizationCreatorDetach?.createdBefore).toBeDefined();
        expect(new Date(mergedData.organizationCreatorDetach!.createdBefore).toISOString()).toBe(
          '2026-01-02T00:00:00.000Z'
        );

        const staleDeleted = await deleteWebhookTriggerErasure(tx, userId, {
          id: claimed!.id,
          claimedAt: CLAIMED_AT,
          expectedMarkerData: claimed!.payload as typeof mergedData,
        });
        expect(staleDeleted).toBe(false);
        const wrongClaimDeleted = await deleteWebhookTriggerErasure(tx, userId, {
          id: claimed!.id,
          claimedAt: '2025-01-05T00:00:00.000Z',
          expectedMarkerData: mergedData,
        });
        expect(wrongClaimDeleted).toBe(false);
        const deleted = await deleteWebhookTriggerErasure(tx, userId, {
          id: claimed!.id,
          claimedAt: CLAIMED_AT,
          expectedMarkerData: mergedData,
        });
        expect(deleted).toBe(true);

        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  });
});
