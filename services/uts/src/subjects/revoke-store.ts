import {
  isServiceAccountUserId,
  reasonAllowed,
  UTS_BOT_KEY_FLAGGED_GRACE_HOURS,
} from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNull, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { writeAuditEvent, writeAuditEvents } from '../audit/write';
import {
  endBrowserSessionGrants,
  endBrowserSessionRows,
  endBrowserSessionsOf,
  endDeviceGrantsOf,
  liveBrowserSessionFeedEntries,
} from '../bff/session-end';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorizationCodes,
  browserSessions,
  ciTrustPolicies,
  credentialRemovalFences,
  deviceSessions,
  emailCodes,
  EMAIL_SIGN_IN_PURPOSES,
  gatePasses,
  oidcTrustPolicies,
  orgBotKeys,
  personalAccessTokens,
  revocations,
  sandboxGrants,
  signInMethods,
  subjectTombstones,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import { type FeedMode, revokeThirdPartyFamilies } from '../grants/end';
import { grantFeedExpiry, type FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { base64url } from '../token/credentials';
import { lockSubject } from './authority-locks';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import type { OperationInput, OperationRow } from './store';

type Reason = NonNullable<typeof personalAccessTokens.$inferSelect.revokeReason>;

/**
 * The OpenID Shared Signals receiver (src/ssf/) ends a subject's sessions under its own workload
 * and reason. The `/internal/` routes admit the `web` workload alone, so no HTTPS caller can name
 * this workload, and the reason is in no `UTS_SUBJECT_OPERATIONS` list, so no outbox can send it.
 */
export const SSF_SIGNAL = { workload: 'ssf', reason: 'ssf_signal', actor: 'system:ssf' } as const;

function operationAllowed({ workload, operation, reason }: OperationInput): boolean {
  if (workload !== SSF_SIGNAL.workload) return reasonAllowed(operation, reason);
  return (
    reason === SSF_SIGNAL.reason &&
    (operation === 'end-browser-sessions' || operation === 'end-device-sessions')
  );
}

const now = sql`now()`;
const emailAmr = sql`ARRAY['email_link', 'email_code']::uts.auth_method[]`;
const ssoAmr = sql`ARRAY['sso']::uts.auth_method[]`;

export function emailProvenPass(gatePassId: SQLWrapper) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${gatePasses} AS gp
    WHERE gp.id = ${gatePassId}
      AND (
        EXISTS (
          SELECT 1 FROM ${browserSessions} AS bs
          WHERE bs.id = gp.browser_session_id AND bs.amr && ${emailAmr}
        )
        OR EXISTS (
          SELECT 1 FROM ${deviceSessions} AS ds
          WHERE ds.id = gp.device_session_id AND ds.amr && ${emailAmr}
        )
      )
  )`;
}

function organizationSsoPass(gatePassId: SQLWrapper, organizationId: string) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${gatePasses} AS gp
    WHERE gp.id = ${gatePassId}
      AND (
        EXISTS (
          SELECT 1 FROM ${browserSessions} AS bs
          WHERE bs.id = gp.browser_session_id
            AND bs.amr @> ${ssoAmr}
            AND bs.sso_organization_id = ${organizationId}
        )
        OR EXISTS (
          SELECT 1 FROM ${deviceSessions} AS ds
          WHERE ds.id = gp.device_session_id
            AND ds.amr @> ${ssoAmr}
            AND ds.sso_organization_id = ${organizationId}
        )
      )
  )`;
}

const operationNames = {
  revoke: 'revoke',
  unblock: 'unblock',
  'end-browser-sessions': 'end_browser_sessions',
  'end-device-sessions': 'end_device_sessions',
  'revoke-api-credentials': 'revoke_api_credentials',
} as const;

function audit(
  tx: UtsDb,
  input: OperationInput,
  event: string,
  classUid: number,
  activityId: number,
  attributes: Record<string, unknown>
) {
  return writeAuditEvent(tx, {
    environment: input.environment,
    type: `ai.kilo.uts.${event}`,
    classUid,
    activityId,
    accountId: input.subject,
    actor: { kind: 'workload', id: input.workload },
    outcome: 'success',
    attributes: {
      operationId: input.operationId,
      reason: input.reason,
      requestedBy: input.actor,
      sourceVersion: input.sourceVersion,
      ...attributes,
    },
  });
}

/**
 * Which of the subject's credentials a revocation reaches: only those an email-proven gate pass
 * created (`proof`), only those bound to one organization (`orgId`), or every one.
 */
type CredentialScope = { proof?: 'email'; orgId?: string };

/** When a bot key flagged now stops, unless an admin keeps it: 7 days, as UTC ISO text. */
export const botKeyStopsAt = sql<string>`to_char((now() + make_interval(hours => ${UTS_BOT_KEY_FLAGGED_GRACE_HOURS})) AT TIME ZONE 'UTC',
  'YYYY-MM-DD"T"HH24:MI:SS"Z"')`;

async function revokePatRows(
  tx: UtsDb,
  subject: string,
  reason: Reason,
  environment: string | undefined,
  { proof, orgId }: CredentialScope
) {
  const p = personalAccessTokens;
  const ended = await tx
    .update(p)
    .set({ status: 'revoked', revokedAt: now, revokeReason: reason })
    .where(
      and(
        eq(p.accountId, subject),
        eq(p.status, 'active'),
        orgId === undefined ? undefined : eq(p.orgId, orgId),
        proof === 'email' ? emailProvenPass(p.gatePassId) : undefined
      )
    )
    .returning({ id: p.id, hash: p.tokenHash });
  if (environment !== undefined && ended.length)
    await writeAuditEvents(
      tx,
      ended.map(({ id, hash }) => ({
        environment,
        accountId: subject,
        type: 'ai.kilo.uts.pat.revoked',
        classUid: 6003,
        activityId: 4,
        outcome: 'success',
        actor: { kind: 'system', id: 'uts' },
        attributes: {
          patId: id,
          patRef: base64url(hash).slice(0, 8),
          reason,
          ...(orgId === undefined ? {} : { org: orgId }),
        },
      }))
    );
  return ended;
}

/**
 * Revokes the matching PATs and writes their audits without publishing their feed entries yet,
 * so a caller holding other non-revocation writes can defer the feed row to the end of its
 * transaction. Returns the revoked PAT ids.
 */
export async function revokePatsDeferred(
  tx: UtsDb,
  subject: string,
  reason: Reason,
  environment?: string,
  scope: CredentialScope = {}
): Promise<string[]> {
  return (await revokePatRows(tx, subject, reason, environment, scope)).map(row => row.id);
}

export async function revokePats(
  tx: UtsDb,
  subject: string,
  reason: Reason,
  environment?: string,
  scope: CredentialScope = {}
) {
  const ended = await revokePatRows(tx, subject, reason, environment, scope);
  if (ended.length)
    await tx.execute(
      sql`INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    SELECT 'pat', id, now() + interval '15 minutes'
    FROM unnest(${sql.param(ended.map(row => row.id))}::text[]) AS ids(id)
    ON CONFLICT (kind, subject_id) DO NOTHING`
    );
  return ended.length;
}

export async function flagBotKeys(
  tx: UtsDb,
  subject: string,
  environment: string,
  reason: string,
  { proof, orgId }: CredentialScope = {}
) {
  const keys = orgBotKeys;
  const flagged = await tx
    .update(keys)
    .set({ status: 'flagged', flaggedAt: now, keptBy: null, keptAt: null })
    .where(
      and(
        eq(keys.createdBy, subject),
        // Org-owned service-account bot keys survive their creator's departure.
        isNull(keys.botUserId),
        // A key an admin kept after an earlier flag still authenticates, so a later removal,
        // block or demotion of its creator re-flags it for a fresh review window.
        inArray(keys.status, ['active', 'kept']),
        orgId === undefined ? undefined : eq(keys.orgId, orgId),
        proof === 'email' ? emailProvenPass(keys.gatePassId) : undefined
      )
    )
    .returning({
      id: keys.id,
      org: keys.orgId,
      tokenHash: keys.tokenHash,
      stopsAt: botKeyStopsAt,
    });
  if (!flagged.length) return 0;
  await writeAuditEvents(
    tx,
    flagged.map(({ id, org, tokenHash, stopsAt }) => ({
      environment,
      accountId: subject,
      type: 'ai.kilo.uts.bot_key.flagged',
      classUid: 6003,
      activityId: 3,
      outcome: 'success',
      actor: { kind: 'system', id: 'uts' },
      attributes: {
        botKeyId: id,
        botKeyRef: base64url(tokenHash).slice(0, 8),
        org,
        reason,
        stopsAt,
      },
    }))
  );
  return flagged.length;
}

export async function revokeCiTrustPolicies(tx: UtsDb, subject: string, proofScope?: 'email') {
  const ci = ciTrustPolicies;
  const { rowCount } = await tx
    .update(ci)
    .set({ status: 'revoked', revokedAt: now, updatedAt: now })
    .where(
      and(
        eq(ci.accountId, subject),
        eq(ci.status, 'active'),
        proofScope === 'email' ? emailProvenPass(ci.gatePassId) : undefined
      )
    );
  return rowCount;
}

/**
 * Ends a managed service account's delegated third-party OAuth state. The service account has no
 * `uts.accounts` row, and these rows name it through `service_account_id` rather than `account_id`.
 * Consent-derived families end before their consents to satisfy the deferred consent guard.
 */
export async function revokeServiceAccountDelegatedOAuth(
  tx: UtsDb,
  subject: string,
  reason: Reason,
  feedOut: string[],
  orgId?: string
) {
  const families = thirdPartyGrantFamilies;
  const directFamilies = await tx
    .update(families)
    .set({ status: 'revoked', revokedAt: now, revokeReason: reason })
    .where(
      and(
        eq(families.serviceAccountId, subject),
        eq(families.status, 'active'),
        orgId === undefined ? undefined : eq(families.orgId, orgId)
      )
    )
    .returning({ id: families.id });
  feedOut.push(...directFamilies.map(row => row.id));

  const consents = thirdPartyConsents;
  const consentMatches = and(
    eq(consents.serviceAccountId, subject),
    eq(consents.status, 'active'),
    orgId === undefined ? undefined : eq(consents.orgId, orgId)
  );
  const doomedConsents = await tx.select({ id: consents.id }).from(consents).where(consentMatches);
  let consentFamilies: { id: string }[] = [];
  if (doomedConsents.length !== 0) {
    consentFamilies = await tx
      .update(families)
      .set({ status: 'revoked', revokedAt: now, revokeReason: reason })
      .where(
        and(
          inArray(
            families.consentId,
            doomedConsents.map(row => row.id)
          ),
          eq(families.status, 'active')
        )
      )
      .returning({ id: families.id });
    feedOut.push(...consentFamilies.map(row => row.id));
  }
  const revokedConsents = await tx
    .update(consents)
    .set({ status: 'revoked', revokedAt: now })
    .where(consentMatches)
    .returning({ id: consents.id });

  const codes = authorizationCodes;
  const removedCodes = await tx
    .delete(codes)
    .where(
      and(
        eq(codes.serviceAccountId, subject),
        eq(codes.status, 'issued'),
        orgId === undefined ? undefined : eq(codes.orgId, orgId)
      )
    );
  return {
    families: directFamilies.length + consentFamilies.length,
    consents: revokedConsents.length,
    authorizationCodes: removedCodes.rowCount ?? 0,
  };
}

/** Revokes active workload OIDC trust policies bound to a managed service account. */
export async function revokeServiceAccountOidcTrustPolicies(
  tx: UtsDb,
  subject: string,
  orgId?: string
): Promise<string[]> {
  const policies = oidcTrustPolicies;
  const revoked = await tx
    .update(policies)
    .set({ status: 'revoked', revokedAt: now, revokedBy: 'system:uts' })
    .where(
      and(
        eq(policies.botUserId, subject),
        eq(policies.status, 'active'),
        orgId === undefined ? undefined : eq(policies.orgId, orgId)
      )
    )
    .returning({ id: policies.id });
  return revoked.map(row => row.id);
}

/**
 * Revokes every non-revoked organization bot key bound to a managed service account, writes its
 * lifecycle audit evidence, and returns the key ids for the caller's deferred feed write.
 */
export async function revokeServiceAccountBotKeys(
  tx: UtsDb,
  subject: string,
  environment: string,
  reason: string,
  { orgId }: CredentialScope = {}
): Promise<string[]> {
  const keys = orgBotKeys;
  const revoked = await tx
    .update(keys)
    .set({ status: 'revoked', revokedAt: now, revokedBy: 'system:uts' })
    .where(
      and(
        eq(keys.botUserId, subject),
        sql`${keys.status} <> 'revoked'`,
        orgId === undefined ? undefined : eq(keys.orgId, orgId)
      )
    )
    .returning({ id: keys.id, org: keys.orgId, tokenHash: keys.tokenHash });
  if (revoked.length === 0) return [];
  await writeAuditEvents(
    tx,
    revoked.map(({ id, org, tokenHash }) => ({
      environment,
      accountId: subject,
      type: 'ai.kilo.uts.bot_key.revoked',
      classUid: 6003,
      activityId: 4,
      outcome: 'success',
      actor: { kind: 'system' as const, id: 'uts' },
      attributes: {
        botKeyId: id,
        botKeyRef: base64url(tokenHash).slice(0, 8),
        org,
        reason,
      },
    }))
  );
  return revoked.map(row => row.id);
}

export async function publishBotKeyRevocations(tx: UtsDb, ids: readonly string[]) {
  if (ids.length === 0) return;
  await tx.execute(sql`
    INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    SELECT 'bot_key', id, now() + interval '15 minutes'
    FROM unnest(${sql.param(ids)}::text[]) AS ids(id)
    ON CONFLICT (kind, subject_id) DO NOTHING
  `);
}

/**
 * The active third-party consents a mailbox session approved, or every active consent when no
 * proof scope is given. When an organization is named, active consents approved through that
 * organization's SSO session stay active. `/authorize` approves a client that holds an active
 * consent without asking again, so a consent planted through the old mailbox would otherwise send
 * the new owner's later sign-in code to that client.
 */
export async function revokeThirdPartyConsents(
  tx: UtsDb,
  subject: string,
  proofScope?: 'email',
  feedMode: FeedMode = 'credential',
  preserveSsoOrganizationId: string | null = null
) {
  const consent = thirdPartyConsents;
  const matches = and(
    eq(consent.accountId, subject),
    eq(consent.status, 'active'),
    proofScope === 'email' ? emailProvenPass(consent.gatePassId) : undefined,
    preserveSsoOrganizationId === null
      ? undefined
      : sql`NOT (${organizationSsoPass(consent.gatePassId, preserveSsoOrganizationId)})`
  );
  // End every active family derived from a consent being revoked first: the deferred
  // `third_party_consents_require_family_revocation` trigger otherwise aborts the whole
  // mailbox move at commit when a non-email session reused the consent.
  const doomed = await tx.select({ id: consent.id }).from(consent).where(matches);
  if (doomed.length !== 0) {
    await revokeThirdPartyFamilies(
      tx,
      inArray(
        thirdPartyGrantFamilies.consentId,
        doomed.map(row => row.id)
      ),
      'scim_mailbox_move',
      feedMode
    );
  }
  const { rowCount } = await tx
    .update(consent)
    .set({ status: 'revoked', revokedAt: now })
    .where(matches);
  return rowCount ?? 0;
}

/**
 * Consume pending sign-in codes and links for the given addresses, so a code minted for an
 * address the account is moving away from cannot be redeemed by whoever holds the address
 * next. The privilege check mirrors `consumeSignInEmailCodes`.
 */
export async function consumeSignInEmailCodesForAddresses(tx: UtsDb, addresses: readonly string[]) {
  if (addresses.length === 0) return 0;
  const privilege = await tx.execute<{ allowed: boolean }>(
    sql`SELECT has_column_privilege(current_user, 'uts.email_codes', 'status', 'UPDATE') AS allowed`
  );
  // Fail closed: a login that cannot consume sign-in codes (uts_import before its grant) must
  // abort retryably instead of reporting a revocation that leaves live codes redeemable.
  if (!privilege.rows[0]?.allowed) rejectAuthorityEffect('40001');
  const c = emailCodes;
  const { rowCount } = await tx
    .update(c)
    .set({ status: 'consumed', consumedAt: now })
    .where(
      and(
        inArray(c.purpose, EMAIL_SIGN_IN_PURPOSES),
        inArray(c.status, ['pending', 'exhausted']),
        inArray(c.email, [...addresses])
      )
    );
  return rowCount ?? 0;
}

export async function revokeEmailCredentials(tx: UtsDb, subject: string, environment: string) {
  const reason = 'scim_mailbox_move';
  return {
    revokedEmailPats: await revokePats(tx, subject, reason, environment, { proof: 'email' }),
    flaggedEmailBotKeys: await flagBotKeys(tx, subject, environment, reason, { proof: 'email' }),
    revokedEmailCiTrustPolicies: await revokeCiTrustPolicies(tx, subject, 'email'),
    revokedEmailConsents: await revokeThirdPartyConsents(tx, subject, 'email'),
  };
}

/**
 * The sign-in codes and links still open for an address the account signs in with. A sign-in
 * code names no account (its `account_id` is null) until it is used, so ending the account's
 * sessions leaves them redeemable for up to their ten minutes; a reset or recovery consumes them.
 */
async function consumeSignInEmailCodes(tx: UtsDb, subject: string) {
  const privilege = await tx.execute<{ allowed: boolean }>(
    sql`SELECT has_column_privilege(current_user, 'uts.email_codes', 'status', 'UPDATE') AS allowed`
  );
  if (!privilege.rows[0]?.allowed) rejectAuthorityEffect('40001');
  const c = emailCodes;
  const m = signInMethods;
  const { rowCount } = await tx
    .update(c)
    .set({ status: 'consumed', consumedAt: now })
    .where(
      and(
        inArray(c.purpose, EMAIL_SIGN_IN_PURPOSES),
        inArray(c.status, ['pending', 'exhausted']),
        sql`${c.email} IN (
          SELECT ${m.verifiedEmail} FROM ${m}
          WHERE ${m.accountId} = ${subject} AND ${m.provider} = 'email'
          UNION SELECT ${accounts.primaryEmail} FROM ${accounts} WHERE ${accounts.id} = ${subject}
        )`
      )
    );
  return rowCount ?? 0;
}

export async function revokeEverything(
  tx: UtsDb,
  subject: string,
  reason: Reason,
  keepMinutes: number,
  context: {
    environment: string;
    auditPats?: boolean;
    botKeyReason?: string;
    consumeEmailCodes?: boolean;
  },
  feedMode: FeedMode = 'credential'
) {
  const { environment, auditPats, botKeyReason = reason } = context;
  // Feed writes acquire the singleton `uts.revocation_feed_meta` row lock through the revocations
  // triggers. Collect the explicit feed entries here and write them only after every other
  // mutation and audit in this transaction has run, keeping that global lock short-lived.
  const grantFeedIds: string[] = [];
  const thirdPartyFeedIds: string[] = [];
  const patIds: string[] = [];
  const botKeyFeedIds: string[] = [];
  const serviceAccount = isServiceAccountUserId(subject);

  const browserSessionGrants = await endBrowserSessionGrants(
    tx,
    subject,
    reason,
    feedMode,
    grantFeedIds
  );
  const devices = await endDeviceGrantsOf(tx, subject, reason, feedMode, 'all', grantFeedIds);
  const thirdPartyFamilies = (
    await revokeThirdPartyFamilies(
      tx,
      eq(thirdPartyGrantFamilies.accountId, subject),
      reason,
      feedMode,
      thirdPartyFeedIds
    )
  ).length;
  let delegatedFamilies = 0;
  let delegatedConsents = 0;
  let delegatedCodes = 0;
  let oidcPolicies = 0;
  let serviceAccountBotKeys = 0;
  if (serviceAccount) {
    const delegated = await revokeServiceAccountDelegatedOAuth(
      tx,
      subject,
      reason,
      thirdPartyFeedIds
    );
    delegatedFamilies = delegated.families;
    delegatedConsents = delegated.consents;
    delegatedCodes = delegated.authorizationCodes;
    const oidcPolicyIds = await revokeServiceAccountOidcTrustPolicies(tx, subject);
    oidcPolicies = oidcPolicyIds.length;
    grantFeedIds.push(...oidcPolicyIds);
    const keyIds = await revokeServiceAccountBotKeys(tx, subject, environment, botKeyReason);
    serviceAccountBotKeys = keyIds.length;
    botKeyFeedIds.push(...keyIds);
  }
  patIds.push(
    ...(await revokePatsDeferred(tx, subject, reason, auditPats ? environment : undefined))
  );
  const pats = patIds.length;
  const flaggedBotKeys = await flagBotKeys(tx, subject, environment, botKeyReason);
  const policies = await revokeCiTrustPolicies(tx, subject);
  const c = authorizationCodes;
  const removed = await tx.delete(c).where(and(eq(c.accountId, subject), eq(c.status, 'issued')));
  const signInCodes =
    context.consumeEmailCodes === false ? 0 : await consumeSignInEmailCodes(tx, subject);
  const consent = thirdPartyConsents;
  const activeConsents = and(eq(consent.accountId, subject), eq(consent.status, 'active'));
  // Erasure cascades to consents. Updating them first queues a deferred check whose family
  // lookup needs columns the restricted mirror role cannot read.
  const consents =
    reason === 'account_deleted'
      ? await tx.$count(consent, activeConsents)
      : (await tx.update(consent).set({ status: 'revoked', revokedAt: now }).where(activeConsents))
          .rowCount;

  // Deferred revocation-feed writes: explicit entries first, then the statements whose triggers
  // publish entries for browser sessions and sandbox grants, and finally the subject row and
  // account cutoff.
  const feedParts: SQL[] = [];
  if (grantFeedIds.length !== 0)
    feedParts.push(sql`
      SELECT 'grant'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(grantFeedIds)}::text[]) AS ids(id)`);
  if (thirdPartyFeedIds.length !== 0)
    feedParts.push(sql`
      SELECT 'third_party_family'::uts.revocation_kind, id, ${grantFeedExpiry}
      FROM unnest(${sql.param(thirdPartyFeedIds)}::text[]) AS ids(id)`);
  if (patIds.length !== 0)
    feedParts.push(sql`
      SELECT 'pat'::uts.revocation_kind, id, now() + interval '15 minutes'
      FROM unnest(${sql.param(patIds)}::text[]) AS ids(id)`);
  if (botKeyFeedIds.length !== 0)
    feedParts.push(sql`
      SELECT 'bot_key'::uts.revocation_kind, id, now() + interval '15 minutes'
      FROM unnest(${sql.param(botKeyFeedIds)}::text[]) AS ids(id)`);
  if (feedParts.length !== 0)
    await tx.execute(sql`
      INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
      ${sql.join(feedParts, sql` UNION ALL `)}
      ON CONFLICT (kind, subject_id) DO NOTHING
    `);
  const browserSessions = (await endBrowserSessionRows(tx, subject, reason)) + browserSessionGrants;
  const s = sandboxGrants;
  const sandboxes = await tx
    .update(s)
    .set({ status: 'ended', endedAt: now })
    .where(and(eq(s.accountId, subject), eq(s.status, 'active')));
  const r = revocations;
  // The deferred account fence guard compares every accounts update of this transaction with the
  // final subject row, so a second revocation in the same transaction keeps the first cutoff.
  const {
    rows: [{ cutoff }],
  } = await tx.execute<{ cutoff: string }>(sql`
    INSERT INTO ${r} (kind, subject_id, revoked_before, feed_expires_at)
    VALUES ('subject', ${subject}, clock_timestamp(), now() + make_interval(mins => ${keepMinutes}))
    ON CONFLICT (kind, subject_id) DO UPDATE SET
      revoked_before = CASE WHEN ${r.revokedAt} = now() THEN ${r.revokedBefore}
        ELSE greatest(${r.revokedBefore}, excluded.revoked_before) END,
      revoked_at = now(),
      feed_expires_at = greatest(${r.feedExpiresAt}, excluded.feed_expires_at)
    RETURNING revoked_before::text AS cutoff
  `);
  await tx
    .update(accounts)
    .set({ revokedBefore: cutoff, updatedAt: now })
    .where(eq(accounts.id, subject));
  return {
    browserSessions,
    ...devices,
    thirdPartyFamilies: thirdPartyFamilies + delegatedFamilies,
    pats,
    flaggedBotKeys,
    ciTrustPolicies: policies,
    oidcTrustPolicies: oidcPolicies,
    serviceAccountBotKeys,
    sandboxGrants: sandboxes.rowCount,
    authorizationCodes: (removed.rowCount ?? 0) + delegatedCodes,
    signInCodes,
    consents: (consents ?? 0) + delegatedConsents,
  };
}

// Copy narrows credential proof under the subject lock, never while a hold is prepared.
export async function revokeForMirrorNarrowing(
  tx: UtsDb,
  input: Omit<OperationInput, 'operation' | 'reason'>
) {
  const operation = { ...input, operation: 'revoke', reason: 'account_recovery' } as const;
  const counts = await revokeEverything(
    tx,
    input.subject,
    operation.reason,
    70,
    { environment: input.environment },
    'conservative'
  );
  await audit(tx, operation, 'subject.revoked', 3001, 99, counts);
  const entries = await feedEntriesOfTransaction(tx);
  await recordOperation(
    tx,
    input.operationId,
    operation.operation,
    input.subject,
    input.sourceVersion,
    entries
  );
}

export function blockInFeed(tx: UtsDb, subject: string, keepMinutes: number) {
  const r = revocations;
  return tx.execute(sql`
    INSERT INTO ${r} (kind, subject_id, feed_expires_at)
    VALUES ('blocked_account', ${subject}, now() + make_interval(mins => ${keepMinutes}))
    ON CONFLICT (kind, subject_id) DO UPDATE SET
      revoked_at = now(),
      feed_expires_at = greatest(${r.feedExpiresAt}, excluded.feed_expires_at)
  `);
}

async function applyUnheld(
  tx: UtsDb,
  input: OperationInput,
  operationId: string,
  feedMode: FeedMode
): Promise<OperationRow> {
  const { operation, subject, reason, sourceVersion } = input;
  const dbOperation = operationNames[operation];
  const a = accounts;
  const target = eq(a.id, subject);
  if (operation === 'unblock') {
    const [account] = await tx
      .select({ recovery: a.credentialRecoveryRequired })
      .from(a)
      .where(target);
    if (account?.recovery) return { outcome: 'refused', error: 'credential_recovery_required' };
  }
  const repeated = await repeatedOperation(tx, operationId, dbOperation, subject, sourceVersion);
  if (repeated !== null) {
    if (reason === 'account_deleted')
      await tx.delete(credentialRemovalFences).where(eq(credentialRemovalFences.subject, subject));
    let feedEntries = repeated;
    if (repeated.some(entry => entry.kind === 'blocked_account')) {
      // Do not republish a historical block entry after the account was later unblocked: once the
      // feed's shorter unblock marker expires, replaying the old block would re-block an active
      // account.
      const [current] = await tx.select({ status: a.status }).from(a).where(target);
      if (current?.status === 'active') {
        feedEntries = repeated.filter(entry => entry.kind !== 'blocked_account');
      }
    }
    return { outcome: 'already_applied', feedEntries };
  }
  const [account] = await tx
    .select({
      status: a.status,
      version: a.statusVersion,
      importVersion: a.credentialImportVersion,
      wait: sql<number>`CASE WHEN ${a.blockedAt} > now() - interval '60 seconds'
      THEN least(60, greatest(1, ceil(60 - extract(epoch FROM now() - ${a.blockedAt}))::integer)) ELSE 0 END`,
    })
    .from(a)
    .where(target)
    .for('update');
  const tombstones = subjectTombstones;
  const version = String(sourceVersion);
  const tombstone = sql`
    INSERT INTO ${tombstones} (subject, operation, reason, source_version, operation_id)
    VALUES (${subject}, ${dbOperation}, ${reason}, ${version}, ${operationId})
  `;
  let counts: Record<string, unknown> = {};
  if (!account) {
    if (isServiceAccountUserId(subject) && operation === 'revoke') {
      const block = reason === 'access_block';
      const revokeReason = block
        ? 'account_blocked'
        : reason === 'account_reset'
          ? 'account_reset'
          : 'account_recovery';
      const keep = 70;
      counts = await revokeEverything(
        tx,
        subject,
        revokeReason,
        keep,
        { environment: input.environment, botKeyReason: reason },
        feedMode
      );
      if (block) await blockInFeed(tx, subject, keep);
      const feedEntries = await feedEntriesOfTransaction(tx);
      await audit(tx, input, 'subject.revoked', 3001, 99, counts);
      await recordOperation(tx, operationId, dbOperation, subject, sourceVersion, feedEntries);
      return { outcome: 'applied', feedEntries };
    }
    if (isServiceAccountUserId(subject) && operation === 'revoke-api-credentials') {
      const pats = await revokePats(tx, subject, 'staff_api_reset');
      const keyIds = await revokeServiceAccountBotKeys(
        tx,
        subject,
        input.environment,
        'staff_api_reset'
      );
      await publishBotKeyRevocations(tx, keyIds);
      counts = { pats, ...(keyIds.length === 0 ? {} : { botKeys: keyIds.length }) };
      const changed = pats > 0 || keyIds.length > 0;
      const feedEntries = await feedEntriesOfTransaction(tx);
      if (changed) await audit(tx, input, 'api_credentials.revoked', 6003, 4, counts);
      await recordOperation(tx, operationId, dbOperation, subject, sourceVersion, feedEntries);
      return { outcome: changed ? 'applied' : 'already_applied', feedEntries };
    }
    const [deleted] = await tx
      .select({ subject: tombstones.subject })
      .from(tombstones)
      .where(and(eq(tombstones.subject, subject), eq(tombstones.reason, 'account_deleted')))
      .limit(1);
    if (deleted && operation === 'unblock') return { outcome: 'refused', error: 'account_deleted' };
    if (!deleted) {
      await tx.execute(tombstone);
      await audit(tx, input, 'subject.tombstoned', 3001, 99, { operation: dbOperation });
    }
    await recordOperation(tx, operationId, dbOperation, subject, sourceVersion, []);
    if (reason === 'account_deleted')
      await tx.delete(credentialRemovalFences).where(eq(credentialRemovalFences.subject, subject));
    return {
      outcome: deleted && reason === 'account_deleted' ? 'already_applied' : 'no_subject',
      feedEntries: [],
    };
  }
  const r = revocations;
  const stale =
    BigInt(account.version) > BigInt(version) ||
    (input.workload === 'web' &&
      account.importVersion !== null &&
      BigInt(account.importVersion) > BigInt(version));
  let changed: boolean;
  let event: string;
  let classUid = 3001;
  let activityId = 99;
  switch (operation) {
    case 'unblock': {
      event = 'subject.unblocked';
      changed = !stale && account.status === 'blocked';
      if (changed) {
        if (account.wait > 0) return { outcome: 'retry_later', retryAfterSeconds: account.wait };
        await tx
          .update(a)
          .set({ status: 'active', blockedAt: null, statusVersion: version, updatedAt: now })
          .where(target);
        await tx.execute(sql`
          INSERT INTO ${r} (kind, subject_id, feed_expires_at)
          VALUES ('unblocked_account', ${subject}, now() + interval '20 minutes')
          ON CONFLICT (kind, subject_id) DO UPDATE SET
            revoked_at = now(), feed_expires_at = excluded.feed_expires_at
        `);
        await tx
          .update(r)
          .set({ feedExpiresAt: sql`now() + interval '10 minutes'` })
          .where(
            and(eq(r.kind, 'blocked_account'), eq(r.subjectId, subject), gt(r.feedExpiresAt, now))
          );
      }
      break;
    }
    case 'revoke': {
      event = 'subject.revoked';
      changed = reason !== 'access_block' || (!stale && account.status !== 'blocked');
      if (changed) {
        const deleting = reason === 'account_deleted';
        const block = reason === 'access_block';
        const revokeReason = block
          ? 'account_blocked'
          : reason === 'account_reset'
            ? 'account_reset'
            : deleting
              ? 'account_deleted'
              : 'account_recovery';
        const keep = deleting ? 1440 : 70;
        counts = await revokeEverything(
          tx,
          subject,
          revokeReason,
          keep,
          { environment: input.environment, botKeyReason: reason },
          feedMode
        );
        if (block)
          await tx
            .update(a)
            .set({ status: 'blocked', blockedAt: now, updatedAt: now })
            .where(target);
        if (block || deleting) await blockInFeed(tx, subject, keep);
      }
      break;
    }
    case 'end-browser-sessions': {
      event = 'browser_sessions.ended';
      classUid = 3002;
      activityId = 2;
      const browserReason =
        reason === SSF_SIGNAL.reason
          ? 'session_ended'
          : reason === 'sign_out' ||
              reason === 'workos_relink' ||
              reason === 'scim_mailbox_move' ||
              reason === 'apple_consent_revoked'
            ? reason
            : 'staff_signout';
      const count = await endBrowserSessionsOf(tx, subject, browserReason, feedMode);
      counts = { browserSessions: count };
      changed = count > 0;
      break;
    }
    case 'end-device-sessions': {
      event = 'device_sessions.ended';
      classUid = 3002;
      activityId = 2;
      const ended = await endDeviceGrantsOf(
        tx,
        subject,
        reason === SSF_SIGNAL.reason ? 'session_ended' : 'apple_consent_revoked',
        feedMode
      );
      counts = ended;
      changed = ended.deviceGrants > 0 || ended.deviceCodes > 0 || ended.authorizationCodes > 0;
      break;
    }
    case 'revoke-api-credentials': {
      event = 'api_credentials.revoked';
      classUid = 6003;
      activityId = 4;
      const count = await revokePats(tx, subject, 'staff_api_reset');
      let botKeys = 0;
      if (isServiceAccountUserId(subject)) {
        const keyIds = await revokeServiceAccountBotKeys(
          tx,
          subject,
          input.environment,
          'staff_api_reset'
        );
        await publishBotKeyRevocations(tx, keyIds);
        botKeys = keyIds.length;
      }
      counts = { pats: count, ...(botKeys === 0 ? {} : { botKeys }) };
      changed = count > 0 || botKeys > 0;
      break;
    }
  }
  if (!stale && (reason === 'access_block' || reason === 'access_unblock')) {
    await tx
      .update(a)
      .set({ statusVersion: version })
      .where(and(target, sql`${a.statusVersion} < ${version}::bigint`));
  }
  const feedEntries = await feedEntriesOfTransaction(tx);
  if (operation === 'end-browser-sessions') {
    const seen = new Set(feedEntries.map(entry => `${entry.kind}\0${entry.id}`));
    for (const entry of await liveBrowserSessionFeedEntries(tx, subject)) {
      if (!seen.has(`${entry.kind}\0${entry.id}`)) feedEntries.push(entry);
    }
  }
  if (reason === 'account_deleted') {
    await tx.execute(tombstone);
    await tx.delete(a).where(target);
    await tx.delete(credentialRemovalFences).where(eq(credentialRemovalFences.subject, subject));
  }
  if (changed) await audit(tx, input, event, classUid, activityId, counts);
  else if (
    !stale &&
    (reason === 'access_block' || reason === 'access_unblock') &&
    BigInt(account.version) < BigInt(version)
  )
    await audit(tx, input, 'subject.status_version_advanced', classUid, activityId, {});
  await recordOperation(tx, operationId, dbOperation, subject, sourceVersion, feedEntries);
  return { outcome: changed ? 'applied' : 'already_applied', feedEntries };
}

export async function applySubjectOperation(
  tx: UtsDb,
  input: OperationInput,
  feedMode: FeedMode = 'credential'
): Promise<OperationRow> {
  if (!operationAllowed(input)) rejectAuthorityEffect('22023');
  // A generic web account-deleted revoke never deletes a reserved UTS-native or bot account:
  // those identities are provisioned and retired by their own flows, not by a Web mirror.
  if (
    input.reason === 'account_deleted' &&
    (input.subject.startsWith('uts_') || /^bot-/.test(input.subject))
  )
    rejectAuthorityEffect('22023');
  const { subject, workload, operation, reason, actor, sourceVersion } = input;
  const operationId = input.operationId.toLowerCase();
  await lockSubject(tx, subject);
  const effect = await beginAuthorityEffect(tx, {
    operationId,
    subject,
    workload,
    kind: operation,
    body: { operation_id: operationId, subject, reason, actor, source_version: sourceVersion },
    mirrorReconciliation: input.mirrorReconciliation,
  });
  if (effect.kind === 'replay')
    return effect.outcome === 'refused'
      ? {
          outcome: 'refused',
          error:
            effect.error === 'account_deleted' ? 'account_deleted' : 'credential_recovery_required',
        }
      : { outcome: effect.outcome, feedEntries: effect.feedEntries };
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);
  const result = await applyUnheld(tx, { ...input, operationId }, operationId, feedMode);
  if (effect.kind === 'held') {
    const feedEntries: FeedEntry[] = 'feedEntries' in result ? result.feedEntries : [];
    await settleAuthorityEffect(tx, {
      subject,
      operationId,
      effectKind: operation,
      hold: effect,
      result: {
        outcome: result.outcome,
        error: 'error' in result ? result.error : null,
        feedEntries,
      },
    });
  }
  return result;
}
