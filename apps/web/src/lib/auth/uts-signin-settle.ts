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
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { webCopySubject } from '@kilocode/web-shared/lib/uts-bff/account-import-marker';
import { readUserAuthorityVersion } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

/** The result of pushing one account's current mirror snapshot to UTS. */
export type MirrorSettlement =
  | { outcome: 'ready'; accountId: string }
  | { outcome: 'retry' }
  | { outcome: 'refused'; reason: string };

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

/** Whether the organization that claims the account's primary email domain requires SSO. */
export async function ssoRequiredFor(userId: string) {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(users.id, userId),
    columns: { google_user_email: true },
  });
  const domain = user && getLowerDomainFromEmail(getDeliveredEmailAddress(user.google_user_email));
  return !!domain && (await resolveSsoAuthorityForDomain(domain)).status === 'required';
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
  const ready = () =>
    db.transaction(
      async tx => {
        const user = await tx.query.kilocode_users.findFirst({
          where: and(eq(users.id, subject), webCopySubject(users.id, users.is_bot)),
          columns: {
            blocked_at: true,
            blocked_reason: true,
            updated_at: true,
            account_deletion_requested_at: true,
          },
        });
        if (!user || isBlockedAccount(user) || hasPendingDeletionRequest(user)) return false;
        const version = await readUserAuthorityVersion(tx, subject);
        if (
          version?.deleted ||
          version?.mailboxUnconfirmed ||
          (version?.version ?? Date.parse(user.updated_at)) !== snapshot.source_version ||
          (await pendingAuthority(tx, subject))
        )
          return false;
        const domain = getLowerDomainFromEmail(snapshot.primary_email);
        if (domain === null) return false;
        const policy = await resolveSsoAuthorityForDomain(domain, tx);
        if (snapshot.sso_authority === null) return policy.status === 'not_required';
        const sso = snapshot.sso_authority;
        if (policy.status !== 'required' || policy.sourceOrganizationId !== sso.app_organization_id)
          return false;
        const members = organization_memberships;
        const membership = await tx.query.organization_memberships.findFirst({
          where: and(
            eq(members.organization_id, sso.app_organization_id),
            eq(members.kilo_user_id, subject)
          ),
          columns: { role: true },
        });
        return membership?.role === sso.role;
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  if (!(await ready())) return { outcome: 'retry' };
  const operator = webMirrorAccountOperator();
  if (!operator) return { outcome: 'retry' };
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
  return (await ready()) ? { outcome: 'ready', accountId: subject } : { outcome: 'retry' };
}
