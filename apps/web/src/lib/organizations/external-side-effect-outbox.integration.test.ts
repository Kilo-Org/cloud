import { randomUUID } from 'node:crypto';
import { describe, test, expect, jest } from '@jest/globals';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  external_side_effect_outbox,
  organization_invitations,
  type ExternalSideEffectOutboxRow,
  type NewExternalSideEffectOutboxRow,
} from '@kilocode/db/schema';
import {
  INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
  cleanupInviteEmailOutbox,
  reclaimStaleBotIdentityLinkPurges,
  reclaimStaleInviteEmails,
  reclaimStaleKFactoryOrganizationErasures,
  reclaimStaleWebhookTriggerErasures,
  revokeInviteEmail,
  type SideEffectOutboxDatabase,
} from '@kilocode/db/external-side-effect-outbox';

const LIVE_EXPIRES_AT = '2030-01-01T00:00:00.000Z';
const CLAIMED_AT = '2025-01-02T00:00:00.000Z';
const NEXT_ATTEMPT_AT = '2025-01-03T00:00:00.000Z';
const DELIVERED_AT = '2025-01-04T00:00:00.000Z';
const STALE_WINDOW_MS = INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS;
const CLOCK_SKEW_MS = 60 * 60 * 1000;

type OutboxOperation = ExternalSideEffectOutboxRow['operation'];
type OutboxStatus = ExternalSideEffectOutboxRow['status'];
type ReclaimStaleRows = (
  database: SideEffectOutboxDatabase
) => Promise<ExternalSideEffectOutboxRow[]>;

type ReclaimFixtureSpec = {
  key: string;
  operation: OutboxOperation;
  status: OutboxStatus;
  claimedOffsetFromCutoffMs: number | null;
  attempts: number;
  nextAttemptAt: string | null;
  deliveredAt: string | null;
  lastError: string | null;
};

const RECLAIM_CASES: ReadonlyArray<{ operation: OutboxOperation; reclaim: ReclaimStaleRows }> = [
  { operation: 'send_org_invite_email', reclaim: reclaimStaleInviteEmails },
  { operation: 'purge_bot_identity_links', reclaim: reclaimStaleBotIdentityLinkPurges },
  { operation: 'purge_webhook_triggers', reclaim: reclaimStaleWebhookTriggerErasures },
  { operation: 'purge_kfactory_organization', reclaim: reclaimStaleKFactoryOrganizationErasures },
];
const OUTBOX_OPERATIONS: OutboxOperation[] = RECLAIM_CASES.map(({ operation }) => operation);

function payloadForOperation(operation: OutboxOperation, invitationId: string) {
  switch (operation) {
    case 'send_org_invite_email':
      return {
        invitationId,
        to: `invite-${invitationId}@example.com`,
        organizationName: 'Test Org',
        inviterName: 'Test Inviter',
        acceptInviteUrl: `https://example.com/accept/${invitationId}`,
      };
    case 'purge_bot_identity_links':
      return { userId: randomUUID() };
    case 'purge_webhook_triggers':
      return {
        userId: randomUUID(),
        personalTriggerIds: [`personal-${invitationId}`],
        organizationTriggers: [
          { triggerId: `organization-${invitationId}`, organizationId: randomUUID() },
        ],
      };
    case 'purge_kfactory_organization':
      return { organizationId: randomUUID() };
  }
}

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

describe.each(RECLAIM_CASES)('$operation stale reclaim', ({ operation, reclaim }) => {
  test.each([
    { label: 'ahead of', offsetMs: CLOCK_SKEW_MS },
    { label: 'behind', offsetMs: -CLOCK_SKEW_MS },
  ])(
    'reclaims stale sending rows on the database clock when the application clock runs $label the database clock',
    async ({ offsetMs }) => {
      const realNow = Date.now();
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(realNow + offsetMs);
      const rollback = new Error('rollback transaction');

      try {
        await db.transaction(async tx => {
          await tx.execute(
            sql`CREATE TEMP TABLE external_side_effect_outbox (LIKE public.external_side_effect_outbox INCLUDING ALL) ON COMMIT DROP`
          );

          const claimedAtSql = (offsetFromCutoffMs: number) =>
            sql`now() - (${STALE_WINDOW_MS - offsetFromCutoffMs} * interval '1 millisecond')`;

          const targetFixtures: ReclaimFixtureSpec[] = [
            {
              key: 'stale-at-cutoff',
              operation,
              status: 'sending',
              claimedOffsetFromCutoffMs: 0,
              attempts: 3,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'stale-at-cutoff-error',
            },
            {
              key: 'stale-before-cutoff',
              operation,
              status: 'sending',
              claimedOffsetFromCutoffMs: -60 * 1000,
              attempts: 4,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'stale-before-cutoff-error',
            },
            {
              key: 'fresh-after-cutoff',
              operation,
              status: 'sending',
              claimedOffsetFromCutoffMs: 1,
              attempts: 2,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'fresh-after-cutoff-error',
            },
            {
              key: 'sending-null-claim',
              operation,
              status: 'sending',
              claimedOffsetFromCutoffMs: null,
              attempts: 2,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'sending-null-claim-error',
            },
            {
              key: 'pending-stale-claim',
              operation,
              status: 'pending',
              claimedOffsetFromCutoffMs: 0,
              attempts: 5,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'pending-stale-claim-error',
            },
            {
              key: 'delivered-stale-claim',
              operation,
              status: 'delivered',
              claimedOffsetFromCutoffMs: 0,
              attempts: 1,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: DELIVERED_AT,
              lastError: 'delivered-stale-claim-error',
            },
            {
              key: 'failed-stale-claim',
              operation,
              status: 'failed',
              claimedOffsetFromCutoffMs: 0,
              attempts: 6,
              nextAttemptAt: NEXT_ATTEMPT_AT,
              deliveredAt: null,
              lastError: 'failed-stale-claim-error',
            },
          ];

          const otherOperationFixtures: ReclaimFixtureSpec[] = OUTBOX_OPERATIONS.filter(
            otherOperation => otherOperation !== operation
          ).map((otherOperation, index) => ({
            key: `other-operation-${otherOperation}`,
            operation: otherOperation,
            status: 'sending',
            claimedOffsetFromCutoffMs: -60 * 1000,
            attempts: index + 1,
            nextAttemptAt: NEXT_ATTEMPT_AT,
            deliveredAt: null,
            lastError: `other-operation-${otherOperation}-error`,
          }));

          const insertedFixtures: { key: string; id: string }[] = [];
          for (const fixture of [...targetFixtures, ...otherOperationFixtures]) {
            const invitationId = randomUUID();
            const [inserted] = await tx
              .insert(external_side_effect_outbox)
              .values({
                operation: fixture.operation,
                invitation_id: invitationId,
                payload: payloadForOperation(fixture.operation, invitationId),
                status: fixture.status,
                attempts: fixture.attempts,
                next_attempt_at: fixture.nextAttemptAt,
                claimed_at:
                  fixture.claimedOffsetFromCutoffMs === null
                    ? null
                    : claimedAtSql(fixture.claimedOffsetFromCutoffMs),
                delivered_at: fixture.deliveredAt,
                last_error: fixture.lastError,
              })
              .returning({ id: external_side_effect_outbox.id });
            if (!inserted) throw new Error('expected inserted outbox fixture row');
            insertedFixtures.push({ key: fixture.key, id: inserted.id });
          }

          const beforeRows = await tx
            .select()
            .from(external_side_effect_outbox)
            .orderBy(asc(external_side_effect_outbox.id));
          expect(beforeRows).toHaveLength(insertedFixtures.length);

          const expectedReclaimedIds = insertedFixtures
            .filter(({ key }) => key === 'stale-at-cutoff' || key === 'stale-before-cutoff')
            .map(({ id }) => id)
            .sort();

          const reclaimed = await reclaim(tx);
          expect(reclaimed).toHaveLength(expectedReclaimedIds.length);
          expect(reclaimed.map(row => row.id).sort()).toEqual(expectedReclaimedIds);
          for (const row of reclaimed) {
            expect(row.status).toBe('pending');
            expect(row.claimed_at).toBeNull();
          }

          const afterRows = await tx.select().from(external_side_effect_outbox);
          expect(afterRows).toHaveLength(beforeRows.length);
          const afterById = new Map(afterRows.map(row => [row.id, row]));
          const expectedReclaimedIdSet = new Set(expectedReclaimedIds);
          for (const before of beforeRows) {
            const after = afterById.get(before.id);
            if (!after) throw new Error('expected outbox fixture row after reclaim');
            if (expectedReclaimedIdSet.has(before.id)) {
              expect(after).toEqual({ ...before, status: 'pending', claimed_at: null });
            } else {
              expect(after).toEqual(before);
            }
          }

          throw rollback;
        });
      } catch (error) {
        if (error !== rollback) throw error;
      } finally {
        nowSpy.mockRestore();
      }
    }
  );
});
