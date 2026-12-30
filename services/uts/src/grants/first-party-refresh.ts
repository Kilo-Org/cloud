import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_CLI_CLIENT_ID,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  type UtsOrgRole,
  type UtsOrgsListItem,
} from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { refreshGrants } from '../db/schema';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityForBoundRow,
  cliOrgAuthorityIsCurrent,
  cliOrgProofMatches,
  isCliOrgPermissionPolicy,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  originalConnectionLive,
  selectedCliOrgAuthority,
  selectedOrgAuthorityIsCurrent,
  storedOrgAuthority,
  subjectHoldState,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from '../token/denied-audit';
import { accessTokenLifetimeSeconds } from '../token/mint';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  personalGrantSsoDecision,
  type PersonalGrantSso,
} from './personal-sso';
import { FIRST_PARTY_REFRESH_LIFETIMES } from './refresh-lifetimes';
import {
  consumeProof,
  readFirstPartyRefresh,
  selectTokenScopes,
  type InvalidScopeReason,
  type RefreshInvalidScopeReason,
} from './refresh-queries';
import type {
  FirstPartyRefreshInput,
  FirstPartyRefreshResult,
  IntrospectInput,
  IntrospectResult,
} from './store';

/**
 * The narrow scopes `kilo-cli` can mint silently for an organization using its primary
 * account-scoped DPoP refresh grant:
 * - `kilo-api:permission-policy.read`: read-only org policy scope for an authenticated `kilo-cli`
 *   primary grant (`profile.read` + `gateway:inference`). Cannot be stored on an account-scoped
 *   grant directly because it is an `org_member` scope.
 * - `kilo-api:profile.read`: read-only org balance/profile scope, already held by the primary grant
 *   (no RFC 6749 §6 scope widening).
 * - `session-sync:grants.exchange` and `kilo-api:cloud-agent.sessions.read`: admitted only
 *   when the primary grant already holds the requested scope (no RFC 6749 §6 scope widening).
 * Enterprise SSO-enforced organizations require the primary grant to carry `'sso'` AMR and the
 * organization's exact live single-connection WorkOS proof; grants without matching proof return
 * `interaction_required` so strict single-connection WorkOS proof is never bypassed.
 */
const CLI_SILENT_ORG_SCOPES: ReadonlyArray<string> = [
  KILO_API_UTS_SCOPES.permissionPolicyRead,
  KILO_API_PROFILE_READ_SCOPE,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
];

/**
 * The narrow scopes `kilo-mobile` can mint silently for an organization using its primary
 * account-scoped DPoP refresh grant. Every scope must already be held by the primary grant (no
 * RFC 6749 §6 scope widening), never includes `kilo-api:cloud-agent.pending-interactions.read`
 * (which keeps its dedicated selected-organization policy), and never admits child grants.
 * Enterprise SSO-enforced organizations require `'sso'` AMR and live WorkOS proof matching the
 * organization; grants without matching proof or misconfigured SSO policies return non-terminal
 * `interaction_required` so the client keeps its healthy personal grant.
 */
export const MOBILE_SILENT_ORG_SCOPES: ReadonlyArray<string> = [
  KILO_API_UTS_SCOPES.autoRoutingRead,
  KILO_API_UTS_SCOPES.autoRoutingWrite,
  KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
  KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate,
  KILO_API_UTS_SCOPES.codeReviewsWrite,
];

/** Refresh and every use of a silent-org delegation require the same live membership and proof. */
export function mobileSilentOrgAuthority(
  orgId: string,
  authority: OrgAuthorityAnswer | null,
  amr: readonly string[],
  proof: { connection: string | null; organization: string | null }
): UtsOrgsListItem | 'org_denied' | 'interaction_required' {
  if (authority === null || authority.kind === 'unavailable') orgAuthorityUnavailable();
  if (
    authority.kind !== 'member' ||
    authority.organization.id.toLowerCase() !== orgId.toLowerCase()
  ) {
    return 'org_denied';
  }
  if (
    authority.organization.ssoEnforcement === 'required' &&
    (!amr.includes('sso') || !selectedOrgAuthorityIsCurrent(authority, proof))
  ) {
    // A missing or mismatched proof must not invalidate the healthy personal grant.
    return 'interaction_required';
  }
  return authority.organization;
}

type GrantAuthorityState = {
  storedAllowed: boolean;
  role: UtsOrgRole | null;
  cliPolicy: boolean;
  cliCurrent: boolean;
};

/**
 * Evaluates a grant's stored organization authority and CLI single-connection predicate once on
 * the locked grant row. A mobile organization-pending scope requires its proof even under an
 * optional policy, its own rule that `selectedOrgAuthorityIsCurrent` enforces directly. The
 * early refusal uses the CLI predicate when the grant is a CLI permission-policy grant and the
 * stored authority otherwise, while callers that later need the role or the stricter stored check
 * reuse the same result.
 */
function grantAuthorityState(
  source: {
    orgId: string | null;
    clientId: string;
    scopes: readonly string[];
    selectedSsoConnection: string | null;
    selectedSsoOrganization: string | null;
  },
  authority: OrgAuthorityAnswer | null
): GrantAuthorityState {
  const proof = {
    connection: source.selectedSsoConnection,
    organization: source.selectedSsoOrganization,
  };
  const mobileOrgPending =
    source.clientId === KILO_MOBILE_CLIENT_ID &&
    source.scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE);
  let storedAllowed: boolean;
  let role: UtsOrgRole | null;
  if (mobileOrgPending) {
    storedAllowed = selectedOrgAuthorityIsCurrent(authority, proof);
    role = orgAuthorityRole(authority);
  } else {
    const stored = storedOrgAuthority(authority, proof);
    storedAllowed = stored.allowed;
    role = stored.role;
  }
  const cliPolicy = isCliOrgPermissionPolicy(source.clientId, source.orgId, source.scopes);
  return {
    storedAllowed,
    role,
    cliPolicy,
    cliCurrent: cliPolicy ? cliOrgAuthorityIsCurrent(authority, proof) : false,
  };
}

/**
 * Non-blocking lock upgrade from the refresh's shared row lock to the `FOR NO KEY UPDATE` lock an
 * opportunistic metadata write needs. A blocking upgrade conflicts with a concurrent refresh or
 * introspection holding `FOR SHARE` (deadlocking with `40P01` when both upgrade) and waits on a
 * revocation; `SKIP LOCKED` returns no row while any conflicting lock is held, so the caller skips
 * the optional metadata write without failing the refresh or refusal.
 */
async function tryUpgradeGrantLock(tx: UtsDb, grantId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: refreshGrants.id })
    .from(refreshGrants)
    .where(eq(refreshGrants.id, grantId))
    .for('no key update', { skipLocked: true });
  return row !== undefined;
}

export async function refreshFirstParty(
  tx: UtsDb,
  input: FirstPartyRefreshInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<FirstPartyRefreshResult> {
  // Every grant, personal ones included, is read under a bounded 500 ms shared row lock:
  // concurrent first-party refreshes and introspections only read the grant and proceed in
  // parallel, while a concurrent revocation still conflicts with FOR SHARE. A revocation commits
  // in milliseconds and the waiting read then sees its committed row (a revoked grant answers
  // `invalid_grant`); a stalled transaction aborts at the bound with retryable `55P03`. Liveness
  // decided from an unlocked snapshot could still mint after a revocation commits.
  const grant = await readFirstPartyRefresh(tx, input.tokenHash, 'share');
  // The proof check runs on the locked grant row before every other refusal: a grant whose
  // organization authority changed is refused before hold and liveness answers hide it. Evaluate
  // the stored authority and CLI single-connection predicate once here and reuse the result for
  // the later role-gated scope selection.
  let authorityState: GrantAuthorityState | undefined;
  if (grant && grant.clientId === input.clientId) {
    authorityForBoundRow(grant.orgId, authority);
    if (grant.orgId !== null) {
      authorityState = grantAuthorityState(grant, authority);
      if (!(authorityState.cliPolicy ? authorityState.cliCurrent : authorityState.storedAllowed))
        return { outcome: 'invalid_grant' };
    }
  }
  // The grant's own identity and liveness are checked first, from the same snapshot as
  // `accountHeld`: a revoked or expired grant stays terminal even while a prepared hold masks the
  // account, and a replayed or stolen proof is refused before any hold answer hides it.
  if (!grant || grant.id !== input.grantId || grant.clientId !== input.clientId) {
    return { outcome: 'invalid_grant' };
  }
  if (!grant.grantLive) return { outcome: 'invalid_grant' };
  if (!grant.jkt.equals(input.proof.jkt)) {
    // The denied-audit claim updates the grant row; take the non-blocking lock upgrade first so
    // a concurrent refresh or introspection holding FOR SHARE never deadlocks the refusal. When
    // the upgrade is skipped because another transaction holds the row, still write the denial
    // and drop only the throttle claim: overlapping mismatches must not silently lose the audit.
    if (
      !(await tryUpgradeGrantLock(tx, grant.id)) ||
      (await claimDeniedAudit(tx, 'first_party', grant.id))
    ) {
      await writeAuditEvent(tx, {
        environment: input.environment,
        type: 'ai.kilo.uts.token.denied',
        classUid: 6003,
        activityId: 1,
        outcome: 'denied',
        outcomeDetail: 'dpop key mismatch',
        accountId: grant.accountId,
        attributes: {
          grantType: 'refresh_token',
          clientId: await auditClientId(grant.clientId),
          grantId: grant.id,
        },
      });
    }
    return { outcome: 'dpop_mismatch' };
  }
  // `accountHeld` came from the read's snapshot, so an abort that commits right after cannot turn
  // this answer into a false terminal refusal. The subject's user-stream fence covers a hold whose
  // transaction is still open: it takes only the shared subject lock and reads this database, so
  // no network call waits here. A hold that masks an otherwise active account clears without the
  // account being blocked, so the client retries instead of deleting its credentials; any other
  // prepared hold still makes the subject's grants not current.
  if (grant.accountHeld) return { outcome: 'temporarily_unavailable' };
  const requestedOrgId = input.requestedOrgId ?? null;
  // Fence org-bound grants and silent-org mints alike: a personal grant presenting a requested
  // organization mints from that prefetched requested-org answer, so it needs the same version
  // check as a grant already bound to an organization. The check runs only here, after
  // `subjectHoldState` acquired the shared subject lock (every non-acquiring outcome returned
  // above): a membership removal takes that lock exclusively, so it either committed before
  // this read — its newer subject operation fences the answer — or waits for this transaction.
  // Read before the lock, the check could pass and the removal could still commit a newer
  // operation before the mint under READ COMMITTED, because a silent-org mint's personal grant
  // row is not one the removal blocks on. No proof consumption, grant write or mint precedes it.
  // Hold answers keep precedence over a superseded version, and a masked active account still
  // answers terminal `invalid_grant`, so only an active unheld subject reaches the retryable throw.
  const versionFence =
    grant.orgId !== null || requestedOrgId !== null
      ? authority === null || authority.kind === 'unavailable'
        ? undefined
        : authority.authorityVersion
      : undefined;
  const hold = await subjectHoldState(tx, grant.accountId, versionFence);
  if (hold === 'temporary') return { outcome: 'temporarily_unavailable' };
  if (hold === 'held' || !grant.accountActive) return { outcome: 'invalid_grant' };
  if (hold === 'fenced') orgAuthorityUnavailable();
  // A personal grant has no organization authority of its own to re-check, so its stored SSO
  // proof is checked here instead (src/grants/personal-sso.ts): after the grant proved live and
  // its key matched, before the proof is consumed, exactly where the organization-bound checks
  // above run. The full decision (original connection AND primary-email domain) runs on EVERY
  // use, including a silent organization mint: an open requested organization must not be
  // minted past a domain-SSO mandate the grant does not prove. A dead original connection is
  // terminal; a domain-SSO refusal on a silent-org mint answers `interaction_required`, never
  // the terminal `invalid_grant` that would make the client discard its personal grant. Same
  // rule as the home-widget exchange (which maps it to `org_denied`).
  if (grant.orgId === null) {
    const proof = {
      connection: grant.selectedSsoConnection,
      organization: grant.selectedSsoOrganization,
    };
    const decision = personalGrantSsoDecision(personal, proof, {
      flow: 'first_party_refresh',
      clientKind: 'first_party',
      grantId: grant.id,
    });
    if (!decision.ok) {
      if (decision.reason === 'domain_sso' && requestedOrgId !== null)
        return { outcome: 'interaction_required' };
      return { outcome: 'invalid_grant' };
    }
  } else if (
    !originalConnectionLive(sessionSso, {
      connection: grant.selectedSsoConnection,
      organization: grant.selectedSsoOrganization,
    })
  ) {
    // An organization-bound grant keeps its original WorkOS connection check even where the
    // organization does not require SSO: disabling that connection revokes the grant.
    return { outcome: 'invalid_grant' };
  }

  if (!(await consumeProof(tx, input.proof))) return { outcome: 'dpop_replay' };
  // An org-bound grant repeating its own org id takes the normal org-bound refresh path; asking
  // for a different org id on an org-bound grant is refused below.
  const silentOrgId =
    requestedOrgId !== null &&
    (grant.orgId === null || grant.orgId.toLowerCase() !== requestedOrgId.toLowerCase())
      ? requestedOrgId
      : null;
  const invalidScope = (reason: RefreshInvalidScopeReason) => input.onInvalidScope?.(reason);
  const scopeSelectionObserver = (reason: InvalidScopeReason) => input.onInvalidScope?.(reason);
  let mintedOrgId = grant.orgId;
  let mintedOrgRole: UtsOrgRole | null = null;
  let chosen:
    | { outcome: 'ok'; scopes: string[]; audiences: string[] }
    | { outcome: 'invalid_scope' | 'invalid_target' };
  if (silentOrgId !== null) {
    if (grant.orgId !== null || grant.parentId !== null) {
      return { outcome: 'invalid_request' };
    }
    if (grant.clientId === KILO_CLI_CLIENT_ID) {
      if (
        !grant.scopes.includes(KILO_API_PROFILE_READ_SCOPE) ||
        !grant.scopes.includes(KILO_GATEWAY_INFERENCE_SCOPE)
      ) {
        invalidScope('silent_org_grant_missing_prereq');
        return { outcome: 'invalid_scope' };
      }
      const allowedSilentScopes = [
        KILO_API_UTS_SCOPES.permissionPolicyRead,
        KILO_API_PROFILE_READ_SCOPE,
        ...(grant.scopes.includes(SESSION_SYNC_GRANTS_EXCHANGE_SCOPE)
          ? [SESSION_SYNC_GRANTS_EXCHANGE_SCOPE]
          : []),
        ...(grant.scopes.includes(KILO_API_UTS_SCOPES.cloudAgentSessionsRead)
          ? [KILO_API_UTS_SCOPES.cloudAgentSessionsRead]
          : []),
      ];
      if (input.scopes === null || input.scopes.length === 0) {
        invalidScope('silent_org_scope_required');
        return { outcome: 'invalid_scope' };
      }
      if (input.scopes.some(scope => !CLI_SILENT_ORG_SCOPES.includes(scope))) {
        invalidScope('silent_org_scope_not_allowed');
        return { outcome: 'invalid_scope' };
      }
      if (input.scopes.some(scope => !allowedSilentScopes.includes(scope))) {
        invalidScope('silent_org_scope_not_granted');
        return { outcome: 'invalid_scope' };
      }
      const cli = selectedCliOrgAuthority(authority);
      if (cli.kind === 'not_member') return { outcome: 'org_denied' };
      // Never answer terminal `invalid_grant` for an organization-side SSO misconfiguration; that
      // would make `kilo-cli` discard its healthy personal refresh grant.
      if (cli.kind === 'invalid_sso') {
        return { outcome: 'interaction_required' };
      }
      // An SSO-enforced organization requires strict single-connection WorkOS proof. A personal
      // grant minted through that exact connection already carries it (stamped from the approving
      // browser session and re-checked for liveness above); non-SSO grants or proofs for another
      // organization continue to answer `interaction_required`.
      if (
        cli.kind === 'required' &&
        (!grant.amr.includes('sso') ||
          !cliOrgProofMatches(cli, {
            connection: grant.selectedSsoConnection,
            organization: grant.selectedSsoOrganization,
          }))
      ) {
        return { outcome: 'interaction_required' };
      }
      if (authority === null || authority.kind !== 'member') return { outcome: 'org_denied' };
      mintedOrgId = authority.organization.id;
      mintedOrgRole = authority.organization.role;
      chosen = selectTokenScopes(allowedSilentScopes, input, mintedOrgRole, scopeSelectionObserver);
      if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
    } else if (grant.clientId === KILO_MOBILE_CLIENT_ID) {
      if (!grant.scopes.includes(KILO_API_PROFILE_READ_SCOPE)) {
        invalidScope('silent_org_grant_missing_prereq');
        return { outcome: 'invalid_scope' };
      }
      const allowedSilentScopes = MOBILE_SILENT_ORG_SCOPES.filter(scope =>
        grant.scopes.includes(scope)
      );
      if (input.scopes === null || input.scopes.length === 0) {
        invalidScope('silent_org_scope_required');
        return { outcome: 'invalid_scope' };
      }
      if (input.scopes.some(scope => !allowedSilentScopes.includes(scope))) {
        invalidScope('silent_org_scope_not_granted');
        return { outcome: 'invalid_scope' };
      }
      const org = mobileSilentOrgAuthority(silentOrgId, authority, grant.amr, {
        connection: grant.selectedSsoConnection,
        organization: grant.selectedSsoOrganization,
      });
      if (typeof org === 'string') return { outcome: org };
      mintedOrgId = org.id;
      mintedOrgRole = org.role;
      chosen = selectTokenScopes(allowedSilentScopes, input, mintedOrgRole, scopeSelectionObserver);
      if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
    } else {
      return { outcome: 'invalid_request' };
    }
  } else {
    const state = (authorityState ??= grantAuthorityState(grant, authority));
    if (!state.storedAllowed) return { outcome: 'invalid_grant' };
    if (state.cliPolicy && !state.cliCurrent) return { outcome: 'invalid_grant' };
    mintedOrgRole = state.role;
    chosen = selectTokenScopes(grant.scopes, input, mintedOrgRole, scopeSelectionObserver);
    if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
  }

  // Last-use and idle-window renewal is opportunistic; only the shared read is required for a
  // refresh. One writable CTE upgrades the row with a non-blocking `SKIP LOCKED` lock, touches
  // the grant when its hourly throttle allows, and marks the device session seen. When another
  // transaction holds a conflicting row lock the `locked` set is empty and both updates skip
  // without blocking or deadlocking on the shared lock.
  if (grant.due) {
    await tx.execute(sql`
      WITH locked AS MATERIALIZED (
        SELECT id FROM uts.refresh_grants
        WHERE id = ${grant.id}
        FOR NO KEY UPDATE SKIP LOCKED
      ),
      touched_grant AS (
        UPDATE uts.refresh_grants AS g
        SET
          last_used_at = now(),
          idle_expires_at = least(
            g.expires_at,
            now() + CASE g.client_class
              WHEN 'desktop' THEN make_interval(days => ${FIRST_PARTY_REFRESH_LIFETIMES.desktop.idleDays})
              ELSE make_interval(days => ${FIRST_PARTY_REFRESH_LIFETIMES.mobile.idleDays})
            END
          )
        WHERE g.id IN (SELECT id FROM locked)
          AND g.last_used_at < now() - interval '1 hour'
      ),
      touched_session AS (
        UPDATE uts.device_sessions AS d
        SET last_seen_at = now()
        WHERE d.id = ${grant.deviceSessionId}
          AND EXISTS (SELECT 1 FROM locked)
      )
      SELECT 1
    `);
  }

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeAuditEvent(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.token.issued',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId: grant.accountId,
    attributes: {
      grantType: 'refresh_token',
      clientId: await auditClientId(grant.clientId),
      clientKind: 'first_party',
      grantId: grant.id,
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: chosen.scopes.map(scope => String(accessTokenLifetimeSeconds(scope))),
      org: mintedOrgId,
      ...(silentOrgId !== null ? { silentOrgMint: true } : {}),
    },
  });
  return {
    outcome: 'issued',
    subjectId: grant.accountId,
    orgId: mintedOrgId,
    // Emit the device session's real SSO organization even on a silent cross-organization
    // mint, so the token carries true provenance instead of an `amr`-only admission.
    ssoOrganizationId: grant.ssoOrganizationId,
    orgRole: mintedOrgRole,
    authTime: new Date(grant.authTime),
    amr: grant.amr,
    scopes: chosen.scopes,
    tokenIds,
    grantExpiresAt: new Date(grant.expiresAt),
    ...(silentOrgId !== null && grant.at !== undefined ? { mintTime: new Date(grant.at) } : {}),
    ...(grant.parentId === null ? {} : { isChildGrant: true as const }),
    ...(grant.revision === null ? {} : { grantRevision: Number(grant.revision) }),
  };
}

export async function introspectRefresh(
  tx: UtsDb,
  input: IntrospectInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<IntrospectResult> {
  // Shared bounded read: a concurrent revocation commits in milliseconds and is read as
  // `inactive`; a stalled transaction aborts at the bound with retryable `55P03`.
  const grant = await readFirstPartyRefresh(tx, input.tokenHash, 'share', {
    clientId: input.clientId,
    jkt: input.proof.jkt,
  });
  // The read already filtered by client and DPoP key before locking; check liveness and proof
  // before the hold answer so an ended grant or mismatched key stays terminal during a hold.
  if (grant === undefined) return { outcome: 'inactive' };
  authorityForBoundRow(grant.orgId, authority);
  let authorityState: GrantAuthorityState | undefined;
  if (grant.orgId !== null) {
    authorityState = grantAuthorityState(grant, authority);
    if (!(authorityState.cliPolicy ? authorityState.cliCurrent : authorityState.storedAllowed))
      return { outcome: 'inactive' };
  }
  if (!grant.grantLive) return { outcome: 'inactive' };
  // The same prepared-hold fence refreshFirstParty reads, from the same single snapshot, so
  // introspection and refresh agree during a credential removal hold: a hold that masks an
  // otherwise active account clears on its own, so the caller retries instead of discarding the
  // token; any other prepared hold keeps the terminal answer.
  if (grant.accountHeld) return { outcome: 'temporarily_unavailable' };
  const hold = await subjectHoldState(tx, grant.accountId);
  if (hold === 'temporary') return { outcome: 'temporarily_unavailable' };
  if (hold === 'held' || !grant.accountActive) return { outcome: 'inactive' };
  const proof = {
    connection: grant.selectedSsoConnection,
    organization: grant.selectedSsoOrganization,
  };
  const state = (authorityState ??= grantAuthorityState(grant, authority));
  if (!state.storedAllowed || (state.cliPolicy && !state.cliCurrent))
    return { outcome: 'inactive' };
  if (grant.orgId === null) {
    if (
      !personalGrantSsoAllows(personal, proof, {
        flow: 'introspection',
        clientKind: 'first_party',
        grantId: grant.id,
      })
    )
      return { outcome: 'inactive' };
  } else if (!originalConnectionLive(sessionSso, proof)) {
    return { outcome: 'inactive' };
  }
  if (!(await consumeProof(tx, input.proof))) return { outcome: 'dpop_replay' };
  return {
    outcome: 'active',
    kind: 'first_party',
    grantId: grant.id,
    subjectId: grant.accountId,
    scopes: grant.scopes,
    issuedAt: new Date(grant.createdAt),
    expiresAt: new Date(grant.deadline),
  };
}
