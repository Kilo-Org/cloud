import { and, eq, isNull, ne } from 'drizzle-orm';
import {
  kilocode_users as users,
  organization_memberships,
  uts_web_authority_intents,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import type { WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import { resolveSsoAuthorityForDomain } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { webCopySubject } from '@kilocode/web-shared/lib/uts-bff/account-import-marker';
import {
  loadWebAccountMirror,
  type WebMirrorSnapshotResult,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import {
  enqueueUserAuthority,
  holdsWebAuthority,
  readUserAuthorityVersion,
  userAuthorityActor,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { deletionFenceVerdict } from '@/lib/user/deletion-queue/deletion-identity-fence';

/** The result of pushing one account's current mirror snapshot to UTS. */
export type MirrorSettlement =
  | { outcome: 'ready'; accountId: string }
  | { outcome: 'retry' }
  | { outcome: 'refused'; reason: string };

/** Every answer a settlement can give; `answerFor` may add the caller's own. */
export type MirrorAnswer =
  | MirrorSettlement
  | { outcome: 'sso_required' }
  | { outcome: 'mailbox_unverified'; reason: string };

export async function pendingAuthority(executor: DrizzleConnection, subject: string) {
  const intent = await executor.query.uts_web_authority_intents.findFirst({
    where: eq(uts_web_authority_intents.subject, subject),
    columns: { intent_id: true },
  });
  if (intent) return true;
  const effects = uts_web_authority_outbox;
  const pending = await executor.query.uts_web_authority_outbox.findFirst({
    where: and(
      eq(effects.stream, 'user'),
      eq(effects.subject, subject),
      ne(effects.kind, 'membership'),
      isNull(effects.dead_reason)
    ),
    columns: { operation_id: true },
  });
  return pending !== undefined;
}

/** Whether the organization that claims the address's domain requires SSO. */
export async function ssoRequiredForEmail(email: string) {
  const domain = getLowerDomainFromEmail(getDeliveredEmailAddress(email));
  return !!domain && (await resolveSsoAuthorityForDomain(domain)).status === 'required';
}

/** The caller's source read, after its own proof refresh; a refusal stops the settlement. */
type MirrorRead =
  | WebMirrorSnapshotResult
  | { outcome: 'retry' }
  | { outcome: 'refused'; reason: string };

/**
 * Settles one account's mirror copy: the owner's own status, the SSO its domain requires, the
 * copy's deferrals, the active snapshot, and the delivery that confirms it. `load` lets a caller
 * improve a refusal before it counts (a live mailbox proof); `answerFor` answers for the snapshot
 * only that caller can judge (a passkey credential, a sign-in identity), and `null` delivers it.
 */
export async function settleMirror<A extends { outcome: string } = never>(input: {
  subject: string;
  /** Whether an SSO-required domain answers before the copy. */
  sso: boolean;
  /** The identity the delivered snapshot must still carry. */
  expected?: { provider: string; subject: string };
  load?: () => Promise<MirrorRead>;
  answerFor?: (snapshot: Exclude<WebMirrorImportRequest, { status: 'deleted' }>) => A | null;
  /** Answers the mailbox step a caller names; `null` refuses the address as any other refusal. */
  mailboxStep?: (source: {
    outcome: 'unverified_primary_email';
    reason: string;
  }) => MirrorAnswer | null | Promise<MirrorAnswer | null>;
}): Promise<MirrorAnswer | A> {
  const owner = await db.query.kilocode_users.findFirst({
    where: eq(users.id, input.subject),
    columns: { google_user_email: true, blocked_at: true, blocked_reason: true },
  });
  if (owner) {
    if (isGoneOrDeletingBlockedReason(owner.blocked_reason))
      return { outcome: 'refused', reason: 'account_deleted' };
    if (isBlockedAccount(owner)) return { outcome: 'refused', reason: 'account_blocked' };
    if (input.sso && (await ssoRequiredForEmail(owner.google_user_email)))
      return { outcome: 'sso_required' };
  }
  const source = input.load ? await input.load() : await loadWebAccountMirror(input.subject);
  if (source.outcome === 'retry' || source.outcome === 'refused') return source;
  if (source.outcome === 'temporarily_unavailable' || source.outcome === 'budget_exhausted')
    return { outcome: 'retry' };
  if (source.outcome === 'unsupported_snapshot' && source.reason === 'authority_effect_pending')
    return { outcome: 'retry' };
  if (source.outcome !== 'snapshot') {
    // This sign-in proves the identity but not the account's primary mailbox: one email
    // confirmation finishes the move, so it is a step, not a refusal.
    if (source.outcome === 'unverified_primary_email' && input.mailboxStep) {
      const answer = await input.mailboxStep(source);
      if (answer !== null) return answer;
    }
    return { outcome: 'refused', reason: source.reason };
  }
  const snapshot = source.snapshot;
  // The authority version can mark the account deleted before its row carries the reason.
  if (snapshot.status !== 'active')
    return { outcome: 'refused', reason: `account_${snapshot.status}` };
  const answer = input.answerFor?.(snapshot) ?? null;
  if (answer !== null) return answer;
  return deliverSnapshot(input.subject, snapshot, input.expected);
}

/**
 * Delivers one snapshot once the account still matches it, then confirms the account did not
 * change under the delivery. A retry answer means the caller may repeat the whole resolve.
 */
export async function deliverSnapshot(
  subject: string,
  snapshot: WebMirrorImportRequest,
  expected?: { provider: string; subject: string }
): Promise<MirrorSettlement> {
  if (snapshot.status === 'deleted') return { outcome: 'refused', reason: 'account_deleted' };
  // The snapshot must still carry the identity this request proved, not merely an account id.
  if (
    expected &&
    !snapshot.verified_identities.some(
      row => row.provider === expected.provider && row.provider_subject === expected.subject
    )
  )
    return { outcome: 'refused', reason: 'method_not_in_snapshot' };
  // Each check reads in one snapshot: the account, its authority, its SSO policy, and the deletion
  // fence (an enqueued deletion request sets no column on the user row; only the fence sees it), so
  // a deletion requested while UTS imports the copy refuses the post-delivery check as well.
  const ready = () =>
    db.transaction(
      async (tx): Promise<'ready' | 'retry' | 'deletion_requested'> => {
        const user = await tx.query.kilocode_users.findFirst({
          where: and(eq(users.id, subject), webCopySubject(users.id, users.is_bot)),
          columns: {
            blocked_at: true,
            blocked_reason: true,
            updated_at: true,
            account_deletion_requested_at: true,
          },
        });
        if (!user || isBlockedAccount(user) || hasPendingDeletionRequest(user)) return 'retry';
        const fence = await deletionFenceVerdict({
          email: snapshot.primary_email,
          userId: subject,
          executor: tx,
        });
        if (fence === 'unavailable') return 'retry';
        if (fence === 'active') return 'deletion_requested';
        const version = await readUserAuthorityVersion(tx, subject);
        if (
          version?.deleted ||
          version?.mailboxUnconfirmed ||
          (version?.version ?? Date.parse(user.updated_at)) !== snapshot.source_version ||
          (await pendingAuthority(tx, subject))
        )
          return 'retry';
        const domain = getLowerDomainFromEmail(snapshot.primary_email);
        if (domain === null) return 'retry';
        const policy = await resolveSsoAuthorityForDomain(domain, tx);
        if (snapshot.sso_authority === null)
          return policy.status === 'not_required' ? 'ready' : 'retry';
        const sso = snapshot.sso_authority;
        if (policy.status !== 'required' || policy.sourceOrganizationId !== sso.app_organization_id)
          return 'retry';
        const members = organization_memberships;
        const membership = await tx.query.organization_memberships.findFirst({
          where: and(
            eq(members.organization_id, sso.app_organization_id),
            eq(members.kilo_user_id, subject)
          ),
          columns: { role: true },
        });
        return membership?.role === sso.role ? 'ready' : 'retry';
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  const settle = (state: 'retry' | 'deletion_requested'): MirrorSettlement =>
    state === 'deletion_requested'
      ? { outcome: 'refused', reason: 'account_deletion_requested' }
      : { outcome: 'retry' };
  const operator = webMirrorAccountOperator();
  if (!operator) return { outcome: 'retry' };
  // A sign-out, deletion request, or authority change between the snapshot and the copy must
  // refuse the delivery before it lands; the same check after it confirms nothing moved under it.
  const before = await ready();
  if (before !== 'ready') return settle(before);
  const { result } = await operator.deliverAccountImport(snapshot);
  if (
    result.outcome === 'unavailable' ||
    result.outcome === 'budget_exhausted' ||
    result.outcome === 'retry_later' ||
    (result.outcome === 'refused' && result.error === 'stale')
  )
    return { outcome: 'retry' };
  if (result.outcome !== 'imported' && result.outcome !== 'already_imported')
    return {
      outcome: 'refused',
      reason: result.outcome === 'refused' ? result.error : result.outcome,
    };
  const after = await ready();
  if (after === 'deletion_requested') {
    // The copy already landed active in UTS, which would let the next sign-in resolve there
    // without asking Web. Serialize on the user row with cancelPendingDeletionRequest and re-check
    // the deletion fence before enqueuing the block, so a concurrent cancellation cannot be
    // overtaken by a late block.
    await withWebAuthorityWriter(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, subject)).for('update');
      const stillActive =
        (await deletionFenceVerdict({
          email: snapshot.primary_email,
          userId: subject,
          executor: tx,
        })) === 'active';
      if (stillActive && !(await holdsWebAuthority(tx, subject))) {
        await enqueueUserAuthority(tx, subject, {
          kind: 'revoke',
          body: { actor: userAuthorityActor(null, 'account-deletion'), reason: 'access_block' },
        });
      }
    });
  }
  return after === 'ready' ? { outcome: 'ready', accountId: subject } : settle(after);
}
