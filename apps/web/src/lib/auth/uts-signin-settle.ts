import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users as users,
  organization_memberships,
  organization_sso_domains,
  organizations,
  user_deletion_requests,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import type { AccountImportContinuityRead, WebMirrorImportRequest } from '@kilocode/uts-contracts';
import { runAfterResponse } from '@/lib/after-response';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import {
  ASCII_SSO_DOMAIN,
  domainAuthorityFromClaims,
  resolveSsoAuthorityForDomain,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { hasPendingWorkosRestorationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  ACTIVE_DELETION_REQUEST_STATUSES,
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { isGoneOrDeletingBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { webMirrorAccountOperator } from '@kilocode/web-shared/lib/uts-bff/account-operator';
import { acknowledgeImmediateUtsAccountImport } from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import { webCopySubject } from '@kilocode/web-shared/lib/uts-bff/account-import-marker';
import {
  loadWebAccountMirror,
  type WebMirrorSnapshotResult,
} from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import type { UtsImportContinuityReader } from '@kilocode/web-shared/lib/uts-bff/account-import-provider-registration';
import {
  enqueueUserAuthority,
  holdsWebAuthority,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  deletionFenceVerdict,
  precomputeDeletionEmailHmac,
  type PrecomputedDeletionHmac,
} from '@/lib/user/deletion-queue/deletion-identity-fence';
import { normalizeDeletionEmail } from '@/lib/user/deletion-queue/deletion-intake';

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
  /** Optional request-scoped continuity reader shared with signup planning. */
  readContinuity?: UtsImportContinuityReader;
  /**
   * Registration evidence signup planning already read back. Passed into the first
   * snapshot read so a qualifying account is built once, qualified; the lazy reader and
   * its post-network re-read still run when no evidence was resolved ahead.
   */
  continuityRegistrations?: Extract<
    AccountImportContinuityRead,
    { status: 'read' }
  >['registrations'];
  answerFor?: (snapshot: Exclude<WebMirrorImportRequest, { status: 'deleted' }>) => A | null;
  /** Answers the mailbox step a caller names; `null` refuses the address as any other refusal. */
  mailboxStep?: (source: {
    outcome: 'unverified_primary_email';
    reason: string;
  }) => MirrorAnswer | null | Promise<MirrorAnswer | null>;
  /**
   * When true, `deliverSnapshot` accepts a missing `organization_memberships` row if a live,
   * unexpired, unaccepted WorkOS restoration invitation newer than any removal tombstone exists
   * for the snapshot's SSO organization.
   */
  allowPendingWorkosRestorationInvite?: boolean;
}): Promise<MirrorAnswer | A> {
  // The default load is read-only, so start it beside the owner query below and let the
  // two overlap. A caller's custom load is only referenced here, never invoked until
  // the owner and SSO checks pass, so its proof refresh still waits for them.
  const mirror =
    input.load ??
    loadWebAccountMirror(input.subject, input.readContinuity, input.continuityRegistrations);
  if (typeof mirror !== 'function') void mirror.catch(() => undefined);
  // One statement reads the owner and, when this caller answers SSO before the copy, the
  // live claims on its address's domain. The lateral is guarded to ASCII domains (PostgreSQL
  // `lower()` matches JavaScript `toLowerCase()` there) and skips `gmail.com`, which the
  // shared policy never requires through this pre-check; a non-ASCII or invalid domain
  // falls back to the canonical resolver below, preserving its exact answer.
  const ownerDomainSql = sql<
    string | null
  >`substring(btrim(lower(${users.google_user_email})) from '@([^@]*)$')`;
  const { rows: ownerRows } = await db.execute<{
    google_user_email: string;
    blocked_at: string | null;
    blocked_reason: string | null;
    sso_domain: string | null;
    sso_claims: SsoAuthorityRow[] | null;
  }>(sql`
    SELECT
      ${users.google_user_email} AS google_user_email,
      ${users.blocked_at}::text AS blocked_at,
      ${users.blocked_reason} AS blocked_reason,
      ${input.sso ? sql`(${ownerDomainSql})` : sql`NULL::text`} AS sso_domain,
      ${input.sso ? sql`ssoClaims.claims` : sql`NULL::jsonb`} AS sso_claims
    FROM ${users}
    ${
      input.sso
        ? sql`LEFT JOIN LATERAL (
          SELECT jsonb_agg(jsonb_build_object(
            'id', ${organizations.id},
            'domain', ${organization_sso_domains.domain},
            'matchedDomain', lower(${organization_sso_domains.domain}),
            'parentOrganizationId', ${organizations.parent_organization_id},
            'workosOrganizationId', ${organizations.external_org_id}
          )) AS claims
          FROM ${organization_sso_domains}
          INNER JOIN ${organizations}
            ON ${organizations.id} = ${organization_sso_domains.organization_id}
          WHERE ${organization_sso_domains.domain} = (${ownerDomainSql})
            AND (${ownerDomainSql}) ~ '^[a-z0-9.-]+$'
            AND ${organizations.deleted_at} IS NULL
        ) AS ssoClaims ON true`
        : sql``
    }
    WHERE ${users.id} = ${input.subject}
    LIMIT 1
  `);
  const owner = ownerRows[0];
  if (owner) {
    if (isGoneOrDeletingBlockedReason(owner.blocked_reason))
      return { outcome: 'refused', reason: 'account_deleted' };
    if (isBlockedAccount(owner)) return { outcome: 'refused', reason: 'account_blocked' };
    if (input.sso) {
      const domain = getLowerDomainFromEmail(getDeliveredEmailAddress(owner.google_user_email));
      const normalizedDomain = domain === null ? null : normalizeSsoDomain(domain);
      // Trust the inline lateral only when PostgreSQL derived the exact same ASCII domain
      // as JS (guards U+212A Kelvin-sign folding and non-space whitespace differences).
      const ssoRequired =
        normalizedDomain !== null &&
        normalizedDomain === domain &&
        owner.sso_domain === normalizedDomain &&
        ASCII_SSO_DOMAIN.test(normalizedDomain)
          ? domainAuthorityFromClaims(
              normalizedDomain,
              (owner.sso_claims ?? []).filter(claim => claim.matchedDomain === normalizedDomain)
            ).status === 'required'
          : await ssoRequiredForEmail(owner.google_user_email);
      if (ssoRequired) return { outcome: 'sso_required' };
    }
  }
  // Start the deletion-fence HMAC beside the mirror load instead of after it: the verdict
  // re-checks the normalized address against the snapshot, so an owner address that differs
  // only by delivery normalization still folds to the same fence. The precompute never
  // rejects, so an early refusal below cannot leave an unhandled rejection.
  const pendingBeforeHmac = owner
    ? precomputeDeletionEmailHmac(owner.google_user_email)
    : undefined;
  const source = await (typeof mirror === 'function' ? mirror() : mirror);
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
  return deliverSnapshot(
    input.subject,
    snapshot,
    input.expected,
    pendingBeforeHmac,
    input.allowPendingWorkosRestorationInvite === true
  );
}

/**
 * Delivers one snapshot once the account still matches it, then confirms the account did not
 * change under the delivery. A retry answer means the caller may repeat the whole resolve.
 */
export async function deliverSnapshot(
  subject: string,
  snapshot: WebMirrorImportRequest,
  expected?: { provider: string; subject: string },
  pendingBeforeHmac?: Promise<PrecomputedDeletionHmac>,
  allowPendingWorkosRestorationInvite = false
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
  const ssoOrgId = snapshot.sso_authority?.app_organization_id ?? null;
  const authorityOn = webAuthorityEnabled();
  const domain = getLowerDomainFromEmail(snapshot.primary_email);
  const normalizedDomain = domain === null ? null : normalizeSsoDomain(domain);
  const inlineSsoDomain =
    normalizedDomain !== null && ASCII_SSO_DOMAIN.test(normalizedDomain) ? normalizedDomain : null;

  // Precompute the deletion-fence HMAC outside each snapshot read so periodic STS secret
  // revalidation never blocks inside a check or the locked compensation writer, while
  // recomputing fresh after delivery so a key rotation mid-delivery is never missed.
  const evaluateReady = async (
    executor: DrizzleConnection,
    hmac: Awaited<ReturnType<typeof precomputeDeletionEmailHmac>>,
    txForFallback?: Parameters<typeof resolveSsoAuthorityForDomain>[1]
  ): Promise<'ready' | 'retry' | 'deletion_requested'> => {
    // Single statement reads user + deletion fence + authority version + pending authority +
    // SSO claims + optional SSO membership in one MVCC snapshot (replaces 6 serial queries per
    // check, 12 per delivery, plus BEGIN/COMMIT on the ASCII fast path).
    const { rows } = await executor.execute<{
      google_user_email: string;
      normalized_email: string | null;
      blocked_at: string | null;
      blocked_reason: string | null;
      updated_at: string;
      account_deletion_requested_at: string | null;
      deletion_active: boolean;
      auth_version: string | number | null;
      auth_deleted: boolean | null;
      auth_mailbox_unconfirmed: boolean | null;
      pending_authority: boolean;
      membership_role: string | null;
      sso_claims: SsoAuthorityRow[] | null;
    }>(sql`
      SELECT
        ${users.google_user_email} AS google_user_email,
        ${users.normalized_email} AS normalized_email,
        ${users.blocked_at}::text AS blocked_at,
        ${users.blocked_reason} AS blocked_reason,
        ${users.updated_at}::text AS updated_at,
        ${users.account_deletion_requested_at}::text AS account_deletion_requested_at,
        ${
          hmac.ok
            ? sql`EXISTS (
                SELECT 1 FROM ${user_deletion_requests}
                WHERE ${inArray(user_deletion_requests.status, ACTIVE_DELETION_REQUEST_STATUSES)}
                  AND (${user_deletion_requests.target_email_hmac} = ${hmac.hmac}
                    OR ${user_deletion_requests.user_id} = ${subject})
              )`
            : sql`false`
        } AS deletion_active,
        ${authorityOn ? uts_web_authority_versions.source_version : sql`NULL::bigint`} AS auth_version,
        ${authorityOn ? uts_web_authority_versions.deleted : sql`NULL::boolean`} AS auth_deleted,
        ${authorityOn ? uts_web_authority_versions.mailbox_unconfirmed : sql`NULL::boolean`} AS auth_mailbox_unconfirmed,
        (
          EXISTS (
            SELECT 1 FROM ${uts_web_authority_intents}
            WHERE ${uts_web_authority_intents.subject} = ${subject}
          )
          OR EXISTS (
            SELECT 1 FROM ${uts_web_authority_outbox}
            WHERE ${uts_web_authority_outbox.stream} = 'user'
              AND ${uts_web_authority_outbox.subject} = ${subject}
              AND ${uts_web_authority_outbox.kind} <> 'membership'
              AND ${uts_web_authority_outbox.dead_reason} IS NULL
          )
        ) AS pending_authority,
        ${
          ssoOrgId === null
            ? sql`NULL::text`
            : sql`(
                SELECT ${organization_memberships.role}
                FROM ${organization_memberships}
                WHERE ${organization_memberships.organization_id} = ${ssoOrgId}
                  AND ${organization_memberships.kilo_user_id} = ${subject}
                LIMIT 1
              )`
        } AS membership_role,
        ${
          inlineSsoDomain === null
            ? sql`NULL::jsonb`
            : sql`(
                SELECT jsonb_agg(jsonb_build_object(
                  'id', ${organizations.id},
                  'domain', ${organization_sso_domains.domain},
                  'matchedDomain', lower(${organization_sso_domains.domain}),
                  'parentOrganizationId', ${organizations.parent_organization_id},
                  'workosOrganizationId', ${organizations.external_org_id}
                ))
                FROM ${organization_sso_domains}
                INNER JOIN ${organizations}
                  ON ${organizations.id} = ${organization_sso_domains.organization_id}
                WHERE ${organization_sso_domains.domain} = ${inlineSsoDomain}
                  AND ${organizations.deleted_at} IS NULL
              )`
        } AS sso_claims
      FROM ${users}
      ${
        authorityOn
          ? sql`LEFT JOIN ${uts_web_authority_versions}
              ON ${uts_web_authority_versions.stream} = 'user'
              AND ${uts_web_authority_versions.subject} = ${users.id}`
          : sql``
      }
      WHERE ${users.id} = ${subject}
        AND ${webCopySubject(users.id, users.is_bot)}
      LIMIT 1
    `);
    const row = rows[0];
    if (!row || isBlockedAccount(row) || hasPendingDeletionRequest(row)) return 'retry';
    // The fence rode this snapshot's SELECT above (same MVCC snapshot), so its answer is read
    // here instead of spending a second query. A credential verdict keeps its exact meaning:
    // unavailable retries, clear proceeds.
    if (!hmac.ok) {
      if (hmac.verdict === 'unavailable') return 'retry';
    } else if (row.deletion_active) return 'deletion_requested';
    const authVersion = row.auth_version === null ? null : Number(row.auth_version);
    if (
      row.auth_deleted ||
      row.auth_mailbox_unconfirmed ||
      (authVersion ?? Date.parse(row.updated_at)) !== snapshot.source_version ||
      row.pending_authority
    )
      return 'retry';
    if (domain === null) return 'retry';
    const policy: SsoDomainAuthority =
      inlineSsoDomain !== null
        ? domainAuthorityFromClaims(
            inlineSsoDomain,
            (row.sso_claims ?? []).filter(claim => claim.matchedDomain === inlineSsoDomain)
          )
        : await resolveSsoAuthorityForDomain(domain, txForFallback);
    if (snapshot.sso_authority === null)
      return policy.status === 'not_required' ? 'ready' : 'retry';
    const sso = snapshot.sso_authority;
    if (policy.status !== 'required' || policy.sourceOrganizationId !== sso.app_organization_id)
      return 'retry';
    if (row.membership_role === sso.role) return 'ready';
    if (allowPendingWorkosRestorationInvite && row.membership_role === null) {
      const hasInvite = await hasPendingWorkosRestorationInvite(
        sso.app_organization_id,
        {
          id: subject,
          email: row.google_user_email,
          normalizedEmail: row.normalized_email,
        },
        txForFallback
      );
      return hasInvite ? 'ready' : 'retry';
    }
    return 'retry';
  };
  // A single PostgreSQL SELECT already reads one MVCC snapshot; skip BEGIN/COMMIT on the
  // ASCII fast path (saving 4 round-trips per delivery) and retain REPEATABLE READ only when
  // the non-ASCII fallback or restoration-invite check must execute a second statement.
  const ready = (hmac: Awaited<ReturnType<typeof precomputeDeletionEmailHmac>>) =>
    inlineSsoDomain !== null && !allowPendingWorkosRestorationInvite
      ? evaluateReady(db, hmac)
      : db.transaction(tx => evaluateReady(tx, hmac, tx), {
          isolationLevel: 'repeatable read',
          accessMode: 'read only',
        });

  const settle = (state: 'retry' | 'deletion_requested'): MirrorSettlement =>
    state === 'deletion_requested'
      ? { outcome: 'refused', reason: 'account_deletion_requested' }
      : { outcome: 'retry' };
  const operator = webMirrorAccountOperator();
  if (!operator) return { outcome: 'retry' };
  // A sign-out, deletion request, or authority change between the snapshot and the copy must
  // refuse the delivery before it lands; the same check after it confirms nothing moved under it.
  const pendingHmac = pendingBeforeHmac ? await pendingBeforeHmac : undefined;
  const beforeHmac =
    pendingHmac &&
    (!pendingHmac.ok ||
      pendingHmac.normalizedEmail === normalizeDeletionEmail(snapshot.primary_email))
      ? pendingHmac
      : await precomputeDeletionEmailHmac(snapshot.primary_email);
  const before = await ready(beforeHmac);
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
  const postDeliveryHmac = await precomputeDeletionEmailHmac(snapshot.primary_email);
  const after = await ready(postDeliveryHmac);
  if (after === 'deletion_requested') {
    // The copy already landed active in UTS, which would let the next sign-in resolve there
    // without asking Web. Serialize on the user row with cancelPendingDeletionRequest and re-check
    // the deletion fence before enqueuing the block, so a concurrent cancellation cannot be
    // overtaken by a late block.
    const compensationHmac = await precomputeDeletionEmailHmac(snapshot.primary_email);
    await withWebAuthorityWriter(async tx => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, subject)).for('update');
      const stillActive =
        (await deletionFenceVerdict({
          email: snapshot.primary_email,
          userId: subject,
          executor: tx,
          precomputed: compensationHmac,
        })) === 'active';
      if (stillActive && !(await holdsWebAuthority(tx, subject))) {
        await enqueueUserAuthority(tx, subject, {
          kind: 'revoke',
          body: { actor: userAuthorityActor(null, 'account-deletion'), reason: 'access_block' },
        });
      }
    });
  }
  if (after === 'ready') {
    // The import landed and the post-delivery snapshot still matches it, so the pending
    // exact-version outbox row is already satisfied. Ack errors are swallowed: the cron
    // drain remains the backstop and re-delivers harmlessly. The ack runs after the
    // response so it never holds the sign-in; only its scheduling is awaited.
    await runAfterResponse(async () => {
      await acknowledgeImmediateUtsAccountImport(subject, snapshot.source_version).catch(
        () => undefined
      );
    });
    return { outcome: 'ready', accountId: subject };
  }
  return settle(after);
}
