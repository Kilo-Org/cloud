import { createHash } from 'node:crypto';
import { KILO_API_UTS_SCOPES, KILO_CLI_CLIENT_ID, type UtsOrgRole } from '@kilocode/uts-contracts';
import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { browserSessions, subjectOperations } from '../db/schema';
import {
  browserSessionProofMatches,
  proofMatches,
  type OrgAuthority,
  type OrgAuthorityAnswer,
  type OrgMembership,
} from '../sso-authority/ports';
import { tryLockSubjectShared, tryLockSubjectsShared } from './authority-locks';

export function isCliOrgPermissionPolicy(
  clientId: string,
  orgId: string | null,
  scopes: readonly string[]
) {
  return (
    clientId === KILO_CLI_CLIENT_ID &&
    orgId !== null &&
    scopes.includes(KILO_API_UTS_SCOPES.permissionPolicyRead)
  );
}

type OrgRef = { connection: string | null; organization: string | null };
type Proof = OrgRef & { activation: string | null };

export function orgProofMatches<T extends Proof>(
  proof: T | null | undefined,
  expected: Proof
): proof is T {
  return (
    proof != null &&
    proof.connection === expected.connection &&
    proof.organization === expected.organization &&
    proof.activation === expected.activation
  );
}

export function cliOrgProofMatches(
  cli: { connection: string; organization: string },
  proof: OrgRef | null | undefined
): boolean {
  return (
    proof != null && proof.connection === cli.connection && proof.organization === cli.organization
  );
}

export function orgAuthorityIsCurrent(
  clientId: string,
  orgId: string | null,
  scopes: readonly string[],
  answer: OrgAuthorityAnswer | null,
  proof: OrgRef
): boolean {
  return isCliOrgPermissionPolicy(clientId, orgId, scopes)
    ? cliOrgAuthorityIsCurrent(answer, proof)
    : selectedOrgAuthorityIsCurrent(answer, proof);
}

/** A stored WorkOS proof: the connection and organization a grant or session signed in through. */
export type OrgProof = {
  connection: string;
  organization: string;
  activation: string;
};

/**
 * A live authority read failed. A gated action refuses and the caller retries: it never falls back
 * to a stale membership, a weaker policy or an absent proof.
 */
export function orgAuthorityUnavailable(): never {
  throw new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/**
 * Whether the live membership admits the bot or principal a workflow token acts as: an active
 * membership with a role the grant may name. A read that cannot answer refuses to retry.
 */
export function membershipAdmits(membership: OrgMembership | null): boolean {
  if (membership === null) return false;
  if (membership.kind === 'unavailable') orgAuthorityUnavailable();
  return (
    membership.kind === 'ok' &&
    (membership.organization.role === 'owner' || membership.organization.role === 'member')
  );
}

/**
 * Whether a prepared user hold fences the subject right now: the subject's shared advisory lock is
 * held for the statement, so a hold either committed before this read (it answers true) or waits
 * for it. An exclusive holder also answers true, because an authority change is in progress. This
 * is the zero-mirror fence a selected-organization answer reads.
 */
export async function subjectAuthorityHeld(tx: UtsDb, subject: string): Promise<boolean> {
  return authorityFenced(tx, subject, undefined);
}

/**
 * Batched form of {@link authorityFenced}: acquires every distinct subject's shared advisory lock
 * in one statement, then probes the prepared holds and, where any verified answer carries an
 * `authorityVersion`, newer subject operations in a second statement so it sees a fresh
 * `READ COMMITTED` snapshot after all locks are held. A contended lock refuses without table
 * reads. `authorityVersions` must already collapse duplicate subjects to their minimum version.
 */
export async function subjectsAuthorityFenced(
  tx: UtsDb,
  subjects: readonly string[],
  authorityVersions: ReadonlyMap<string, number> = new Map()
): Promise<boolean> {
  const distinct = [...new Set(subjects)];
  if (distinct.length === 0) return false;
  if (!(await tryLockSubjectsShared(tx, distinct))) return true;
  const subjectsSql = sql.join(
    distinct.map(subject => sql`${subject}`),
    sql`, `
  );
  const holds = sql`EXISTS (
    SELECT 1 FROM uts.authority_holds
    WHERE subject IN (${subjectsSql}) AND state = 'prepared'
  )`;
  const versions = distinct.flatMap(subject => {
    const version = authorityVersions.get(subject);
    return version === undefined ? [] : [{ subject, version }];
  });
  const probe =
    versions.length === 0
      ? holds
      : sql`${holds} OR EXISTS (
          SELECT 1 FROM uts.subject_operations AS so
          JOIN (VALUES ${sql.join(
            versions.map(entry => sql`(${entry.subject}::text, ${String(entry.version)}::bigint)`),
            sql`, `
          )}) AS v(target, version)
            ON so.target = v.target AND so.source_version > v.version
        )`;
  const { rows } = await tx.execute<{ fenced: boolean }>(sql`
    SELECT (${probe}) AS fenced
  `);
  return rows[0]?.fenced === true;
}

/** The `authorityVersion` carried by a prefetched answer, when one was checked. */
export function authorityAnswerVersion(answer: OrgAuthorityAnswer | null): number | undefined {
  return answer === null || answer.kind === 'unavailable' ? undefined : answer.authorityVersion;
}

/** The newer-operation predicate for an already locked subject. */
export function authorityVersionFenceSql(
  subject: string | SQL,
  authorityVersion: number | undefined
): SQL<boolean> {
  if (authorityVersion === undefined) return sql<boolean>`false`;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM uts.subject_operations
    WHERE target = ${subject} AND source_version > ${String(authorityVersion)}::bigint
  )`;
}

export { preparedHoldAccountMaskSql } from './predicates';

/** The prepared-hold predicate for an already locked subject. */
export function preparedHoldSql(subject: string | SQL): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM uts.authority_holds
    WHERE subject = ${subject} AND state = 'prepared'
  )`;
}

/** The prepared-hold (and optional newer-operation) predicate for an already locked subject. */
export function authorityFenceSql(
  subject: string | SQL,
  authorityVersion: number | undefined
): SQL<boolean> {
  const preparedHold = preparedHoldSql(subject);
  if (authorityVersion === undefined) return preparedHold;
  return sql<boolean>`(${preparedHold} OR ${authorityVersionFenceSql(subject, authorityVersion)})`;
}

/**
 * The subject's shared advisory lock, followed by its prepared hold and, when an
 * `authorityVersion` is present, the newer-operation check. The lock is a separate statement so
 * the table read takes a fresh `READ COMMITTED` snapshot strictly after acquiring it; both table
 * probes then run in one round trip. A contended lock refuses without reading either table. A
 * caller that already holds the shared subject lock in this transaction passes `subjectLocked`
 * and still runs the probes in their own statement.
 */
async function authorityFenced(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined,
  subjectLocked = false
): Promise<boolean> {
  if (!subjectLocked && !(await tryLockSubjectShared(tx, subject))) return true;
  const { rows } = await tx.execute<{ fenced: boolean }>(sql`
    SELECT (${authorityFenceSql(subject, authorityVersion)}) AS fenced
  `);
  return rows[0]?.fenced === true;
}

/**
 * How the subject's own hold fences a statement right now: `temporary` while a hold transaction
 * holds the subject's shared lock, or a prepared hold masked an otherwise active account; `held`
 * for any other prepared hold, which still makes the subject's grants not current; `fenced` when
 * the caller's `authorityVersion` has been superseded by a newer subject operation; `null` when
 * clear. The lock is a separate statement so the hold and version probes take a fresh
 * `READ COMMITTED` snapshot strictly after it, and both probes run in the one query. A `temporary`
 * hold clears without the account being blocked, so a caller answers a retryable 503 instead of
 * the terminal refusal that would make a client delete its credentials.
 */
export async function subjectHoldState(
  tx: UtsDb,
  subject: string,
  authorityVersion?: number
): Promise<'temporary' | 'held' | 'fenced' | null> {
  if (!(await tryLockSubjectShared(tx, subject))) return 'temporary';
  const versionFenced = authorityVersionFenceSql(subject, authorityVersion);
  const { rows } = await tx.execute<{
    savedStatus: string | null;
    hasHold: boolean;
    versionFenced: boolean;
  }>(sql`
    SELECT
      h.saved_status AS "savedStatus",
      (h.intent_id IS NOT NULL) AS "hasHold",
      ${versionFenced} AS "versionFenced"
    FROM (SELECT 1) AS probe
    LEFT JOIN uts.authority_holds AS h
      ON h.subject = ${subject} AND h.state = 'prepared'
  `);
  const row = rows[0];
  if (row === undefined) return null;
  if (row.hasHold) return row.savedStatus === 'active' ? 'temporary' : 'held';
  return row.versionFenced ? 'fenced' : null;
}

/**
 * The subject's own hold, under its shared advisory lock. Web's organization authority hold no
 * longer fences a live read: UTS reads Web's current answer, which is already applied or not.
 */
export async function lockSelectedOrgAuthority(
  tx: UtsDb,
  subject: string,
  answer?: OrgAuthorityAnswer | null
) {
  await assertAuthorityFence(tx, subject, answer ?? null);
}

/**
 * The versioned fence for a prefetched org-authority answer, checked inside the transaction
 * after the subject lock: the prepared-hold check, plus — when Web answered with its
 * user-stream `authorityVersion` (opt-in header `1`) — a refuse-retryable if any
 * `subject_operations` row for this subject committed at a newer `source_version` than the
 * snapshot the answer was read from. Such a row is a membership/hold/credential change the
 * prefetched answer cannot have seen, so minting on it can mint for a removed member; the
 * caller re-prefetches and observes the new state. `authorityVersion === undefined` means no
 * answer: `stsOrgsDirectory` refuses a Web answer that carries no version. Pure DB read:
 * never a network call inside a transaction.
 */
export async function assertAuthorityFence(
  tx: UtsDb,
  subject: string,
  answer: OrgAuthorityAnswer | null,
  options: { subjectLocked?: boolean } = {}
) {
  if (
    await authorityFenced(
      tx,
      subject,
      answer === null || answer.kind === 'unavailable' ? undefined : answer.authorityVersion,
      options.subjectLocked === true
    )
  ) {
    orgAuthorityUnavailable();
  }
}

/** The version half of the fence alone, for callers holding a membership read's version. */
export async function assertAuthorityVersionFence(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined
) {
  if (await authorityVersionFenced(tx, subject, authorityVersion)) orgAuthorityUnavailable();
}

/**
 * The full fence for a caller holding only a membership read's `authorityVersion` (no
 * `OrgAuthorityAnswer`): the prepared-hold check under the shared subject lock, plus the
 * version check. Throws retryable, exactly as `assertAuthorityFence` does.
 */
export async function assertMembershipAuthorityFence(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined
) {
  if (await authorityFenced(tx, subject, authorityVersion)) orgAuthorityUnavailable();
}

/**
 * The read-only form of `assertMembershipAuthorityFence`: `true` when the subject is held or a
 * newer subject operation fences the membership read's version. Never throws.
 */
export async function membershipAuthorityFenced(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined
): Promise<boolean> {
  return authorityFenced(tx, subject, authorityVersion);
}

async function authorityVersionFenced(
  tx: UtsDb,
  subject: string,
  authorityVersion: number | undefined
): Promise<boolean> {
  if (authorityVersion === undefined) return false;
  const [newer] = await tx
    .select({ operationId: subjectOperations.operationId })
    .from(subjectOperations)
    .where(
      and(
        eq(subjectOperations.target, subject),
        gt(subjectOperations.sourceVersion, String(authorityVersion))
      )
    )
    .limit(1);
  return newer !== undefined;
}

/**
 * Whether a prefetched answer is fenced by a newer subject operation, for read-only callers
 * that answer `false`/`not current` instead of throwing retryable.
 */
export async function authorityAnswerFenced(
  tx: UtsDb,
  subject: string,
  answer: OrgAuthorityAnswer | null
): Promise<boolean> {
  return authorityVersionFenced(
    tx,
    subject,
    answer === null || answer.kind === 'unavailable' ? undefined : answer.authorityVersion
  );
}

/**
 * The local activation marker a selected-organization SSO flow binds to its browser session and
 * its grants. It is derived from the session and the organization, so the flow's start can verify
 * the value the preflight answered without reading a mirror row or keeping server state.
 */
export function localSsoActivation(sessionId: string, orgId: string): string {
  const bytes = createHash('sha256')
    .update(`kilo-uts-cli-org-sso:${sessionId.toLowerCase()}:${orgId.toLowerCase()}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The selected organization's SSO requirement for the account, from the hoisted answer. A failed
 * read refuses; a missing membership is `not_member`; any other organization is `open` unless its
 * policy requires SSO.
 */
export function selectedOrgSsoRequirement(
  answer: OrgAuthorityAnswer | null
): 'not_member' | 'open' | 'required' {
  if (answer === null) return 'open';
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer.kind === 'not_member') return 'not_member';
  return answer.organization.ssoEnforcement === 'required' ? 'required' : 'open';
}

/**
 * The authority for a row whose organization the transaction itself learned. A `null` answer
 * means the pre-transaction read found no organization; when the bound row names one, that
 * earlier miss proves nothing, so the caller retries instead of minting against an unmetered org.
 */
export function authorityForBoundRow(
  orgId: string | null,
  answer: OrgAuthorityAnswer | null
): OrgAuthorityAnswer | null {
  if (orgId !== null && answer === null) orgAuthorityUnavailable();
  return answer;
}

/**
 * The live authority a proof must name, where the answer admits the account and the organization
 * requires SSO. Null means no proof is needed: no organization, no membership requirement, or an
 * open policy.
 */
function requiredSsoOf(answer: OrgAuthorityAnswer | null): OrgAuthority | null {
  if (answer === null) return null;
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer.kind === 'not_member') return null;
  if (answer.organization.ssoEnforcement !== 'required') return null;
  return answer.sso.kind === 'not_checked' ? null : answer.sso;
}

/**
 * The live authority a proof must name for this answer: a policy that requires SSO always names
 * one, and a caller that asked for the authority even under an optional or off policy (a selected
 * organization scope) names it too. Null means the read was skipped: a checked answer with
 * `{ kind: 'absent' }` is returned as-is, so a proof comparison against it always refuses.
 */
function enforcedSsoOf(answer: OrgAuthorityAnswer | null): OrgAuthority | null {
  if (answer === null) return null;
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer.kind === 'not_member') return null;
  if (answer.sso.kind !== 'not_checked') return answer.sso;
  return answer.organization.ssoEnforcement === 'required' ? { kind: 'absent' } : null;
}

/**
 * Whether the selected organization still permits the account and, where it requires SSO or the
 * caller's scope carries the organization's proof, whether `proof` names its live authority.
 */
export function selectedOrgAuthorityIsCurrent(
  answer: OrgAuthorityAnswer | null,
  proof: { connection: string | null; organization: string | null }
): boolean {
  const requirement = selectedOrgSsoRequirement(answer);
  if (requirement === 'not_member') return false;
  const sso = enforcedSsoOf(answer);
  return sso === null || proofMatches(sso, proof);
}

/**
 * Whether a stored grant's organization authority still holds, with the role its scopes are gated
 * on. `null` names no organization, which needs no membership.
 */
export function storedOrgAuthority(
  answer: OrgAuthorityAnswer | null,
  proof: { connection: string | null; organization: string | null }
): { allowed: boolean; role: UtsOrgRole | null } {
  if (answer === null) return { allowed: true, role: null };
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer.kind === 'not_member') return { allowed: false, role: null };
  return {
    allowed: selectedOrgAuthorityIsCurrent(answer, proof),
    role: answer.organization.role,
  };
}

/** Whether the account holds an active membership, the fact an org-bound grant is bound to. */
export function orgAuthorityIsMember(answer: OrgAuthorityAnswer | null): boolean {
  if (answer === null) return true;
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  return answer.kind === 'member';
}

/** The account's effective role, which an organization-bound scope is gated on. */
export function orgAuthorityRole(answer: OrgAuthorityAnswer | null): UtsOrgRole | null {
  if (answer === null) return null;
  if (answer.kind === 'unavailable') orgAuthorityUnavailable();
  return answer.kind === 'member' ? answer.organization.role : null;
}

export type CliOrgAuthority =
  | { kind: 'not_member' }
  | { kind: 'open' }
  | {
      kind: 'required';
      connection: string;
      organization: string;
      /** The policy source that owns the connection, which a flow records as its organization. */
      appOrganizationId: string;
    }
  | { kind: 'invalid_sso' };

/**
 * The organization authority a CLI permission-policy request needs. A required organization must
 * name exactly one connection and hold a verified domain; otherwise the app refuses the grant
 * rather than guessing which provider to trust.
 */
export function selectedCliOrgAuthority(answer: OrgAuthorityAnswer | null): CliOrgAuthority {
  const requirement = selectedOrgSsoRequirement(answer);
  if (requirement !== 'required') return { kind: requirement };
  const live = requiredSsoOf(answer);
  if (
    live === null ||
    live.kind !== 'ok' ||
    live.workosConnectionIds.length !== 1 ||
    live.verifiedDomains.length === 0
  ) {
    return { kind: 'invalid_sso' };
  }
  const [connection] = live.workosConnectionIds;
  return {
    kind: 'required',
    connection,
    organization: live.workosOrganizationId,
    appOrganizationId: live.appOrganizationId,
  };
}

/**
 * Whether a CLI permission-policy grant still holds the authority it was issued under: the app
 * issued it only for exactly one live connection with a verified domain, so a second connection
 * (or a lost domain) invalidates the grant even though the stored proof still names a live one.
 */
export function cliOrgAuthorityIsCurrent(
  answer: OrgAuthorityAnswer | null,
  proof: { connection: string | null; organization: string | null }
): boolean {
  const selected = selectedCliOrgAuthority(answer);
  if (selected.kind !== 'required') return selected.kind === 'open';
  return cliOrgProofMatches(selected, proof);
}

/**
 * Whether the WorkOS connection a proof was originally minted under is still live. `undefined`
 * means the caller did not resolve it (the check is skipped, for callers that hold no authority
 * port); a resolved-but-absent or failed read for a proof that names a connection refuses as
 * retryable, never as a silent pass, and a proof naming no connection needs no check.
 */
export function originalConnectionLive(
  sessionSso: OrgAuthority | null | undefined,
  proof: { connection: string | null; organization: string | null }
): boolean {
  if (proof.connection === null || sessionSso === undefined) return true;
  if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
  return proofMatches(sessionSso, proof);
}

/**
 * The session SSO authority an exchange should check against a stored proof. An `ok` or
 * `unavailable` session answer is kept (the latter stays retryable inside
 * `originalConnectionLive`); any other non-live answer falls back to an organization-resolved
 * authority that proves a live connection.
 */
export function effectiveSessionSso(
  sessionSso: OrgAuthority | null | undefined,
  authority: OrgAuthorityAnswer | null
): OrgAuthority | null | undefined {
  if (sessionSso?.kind === 'ok' || sessionSso?.kind === 'unavailable') return sessionSso;
  if (authority?.kind === 'member' && authority.sso.kind === 'ok') return authority.sso;
  return sessionSso;
}

/**
 * Whether a live browser session admits the account to the selected organization. A membership
 * that no longer holds admits nobody; an organization that does not require SSO admits the member
 * on the caller's membership check alone; a required one admits only a session whose SSO proof
 * names the organization's live authority, so an SSO sign-in for another organization does not
 * count.
 */
export function browserSessionSatisfiesOrgSso(
  answer: OrgAuthorityAnswer | null,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null }
): boolean {
  const requirement = selectedOrgSsoRequirement(answer);
  if (requirement !== 'required') return requirement === 'open';
  const sso = requiredSsoOf(answer);
  return sso !== null && browserSessionProofMatches(sso, session);
}

/**
 * Whether an already share-locked browser session row admits the account to the selected
 * organization. Same decision as {@link browserSessionSatisfiesOrgSsoById}, for a caller that
 * read and locked the session row itself within the same transaction.
 */
export function browserSessionSatisfiesOrgSsoLocked(
  answer: OrgAuthorityAnswer | null,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null }
): boolean {
  const requirement = selectedOrgSsoRequirement(answer);
  if (requirement !== 'required') return requirement === 'open';
  const sso = requiredSsoOf(answer);
  return sso !== null && browserSessionProofMatches(sso, session);
}

/**
 * The same browser-session check for a caller that holds only the session id: the session row is
 * UTS's own, so it is read here and its proof compared with the organization's live authority.
 */
export async function browserSessionSatisfiesOrgSsoById(
  tx: UtsDb,
  answer: OrgAuthorityAnswer | null,
  browserSessionId: string,
  accountId: string
): Promise<boolean> {
  const requirement = selectedOrgSsoRequirement(answer);
  if (requirement !== 'required') return requirement === 'open';
  const sso = requiredSsoOf(answer);
  if (sso === null) return false;
  const [session] = await tx
    .select({
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, browserSessionId),
        eq(browserSessions.accountId, accountId),
        eq(browserSessions.status, 'active'),
        sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`
      )
    )
    .for('share', { noWait: true });
  return session !== undefined && browserSessionProofMatches(sso, session);
}

/**
 * The SSO proof a live browser session carries, where the organization admits it. The session row
 * is UTS's own; a failed read answers null. The activation marker binds the flow to the session
 * and to the grant it creates. A connection the mirror never saw leaves the session's marker null
 * (its flow could name no mirror row to pin), so the session's own derived marker stands in; the
 * session still has to prove the organization's live connection and WorkOS organization.
 */
export async function selectedOrgSsoFromBrowser(
  tx: UtsDb,
  answer: OrgAuthorityAnswer | null,
  browserSessionId: string,
  subject: string,
  authTime: string,
  orgId: string
): Promise<OrgProof | null> {
  if (answer?.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer?.kind === 'not_member') return null;
  const [proof] = await tx
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      activation: browserSessions.selectedSsoActivation,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, browserSessionId),
        eq(browserSessions.accountId, subject),
        eq(browserSessions.status, 'active'),
        sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`,
        sql`date_trunc('milliseconds', ${browserSessions.authTime}) = ${authTime}::timestamptz`,
        sql`'sso' = any(${browserSessions.amr})`
      )
    )
    .for('share', { noWait: true });
  if (!proof || proof.connection === null || proof.organization === null) return null;
  const sso = enforcedSsoOf(answer);
  if (sso !== null && !proofMatches(sso, proof)) return null;
  return {
    connection: proof.connection,
    organization: proof.organization,
    activation: proof.activation ?? localSsoActivation(browserSessionId, orgId),
  };
}

/**
 * The SSO proof an already share-locked browser session row carries, where the organization
 * admits it. Same decision as {@link selectedOrgSsoFromBrowser}, for a caller that read and
 * locked the row itself: the auth-time match and `sso` AMR are checked here instead of in the
 * row's WHERE clause.
 */
export function selectedOrgSsoFromLockedBrowserSession(
  answer: OrgAuthorityAnswer | null,
  browserSessionId: string,
  orgId: string,
  session: {
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
    selectedSsoActivation: string | null;
    authTimeMatches: boolean;
    amr: readonly string[];
  }
): OrgProof | null {
  if (answer?.kind === 'unavailable') orgAuthorityUnavailable();
  if (answer?.kind === 'not_member') return null;
  if (!session.authTimeMatches || !session.amr.includes('sso')) return null;
  if (session.ssoConnectionId === null || session.ssoOrganizationId === null) return null;
  const proof = {
    connection: session.ssoConnectionId,
    organization: session.ssoOrganizationId,
    activation: session.selectedSsoActivation,
  };
  const sso = enforcedSsoOf(answer);
  if (sso !== null && !proofMatches(sso, proof)) return null;
  return {
    connection: proof.connection,
    organization: proof.organization,
    activation: proof.activation ?? localSsoActivation(browserSessionId, orgId),
  };
}
