import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_DEVICE_CODE_LIFETIME_SECONDS,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { auditClientId } from '../../audit/write';
import { recentSignInInterval } from '../../bff/session-queries';
import type { UtsDb } from '../../db/client';
import {
  accounts,
  browserSessions,
  deviceCodes,
  gatePasses,
  passkeyCredentials,
  stepUps,
  thirdPartyClients,
} from '../../db/schema';
import { codeIssuanceAllowed, grantIssuanceAllowed } from '../../grants/limits';
import { personalSsoFromBrowser } from '../../grants/personal-sso';
import { grantAuthority } from '../../grants/refresh-queries';
import {
  createThirdPartyFamily,
  storedAuthorizationDetails,
} from '../../grants/third-party-family';
import { identifyClient } from '../../oauth/clients';
import { accountOnlyRefusal, clientScopeRefusal, orgScopeRefusal } from '../../scopes/policy';
import { grantConsent } from '../../third-party/consent-store';
import { hasEmailAmr } from '../../subjects/email-amr';
import { type GrantConsentResult, declaresDeviceGrant } from '../../third-party/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../sso-authority/ports';
import {
  browserSessionSatisfiesOrgSso,
  isCliOrgPermissionPolicy,
  orgAuthorityIsMember,
  orgAuthorityRole,
  selectedCliOrgAuthority,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
  type OrgProof,
} from '../../subjects/selected-sso';
import { bytes, col, lockAccount, requireInputs } from '../identity-settlement';
import { auditSessionGateRefusal, liveBrowserSession } from '../passkey/store';
import { checkUserCode, clientNetwork } from '../rate-store';
import type {
  DeviceCodeCreated,
  DeviceCodeInput,
  DeviceCodeRead,
  DeviceDecision,
  DeviceDecisionInput,
  DeviceEntrySession,
  UserCodeEntry,
} from '../store';
import { writeSignInAudit, writeSignInNotice } from '../store-effects';
import { DeviceAuthorityPrefetchMissing, effectiveDeviceSessionSso } from './exchange-store';

const now = sql<string>`now()`;
const c = deviceCodes;

export async function createDeviceCode(
  tx: UtsDb,
  input: DeviceCodeInput
): Promise<DeviceCodeCreated> {
  const { userAgent, clientIp, asn, country, city } = input.network;
  // One writer network's pending-code cap is one decision. The transaction-scoped advisory lock
  // is keyed by that network, so concurrent starts from it count and insert one at a time
  // instead of each passing the cap before the other inserted. A start without a connecting
  // address shares the unknown-network bucket (its generated writer is null), never no cap.
  const writer = clientIp === null ? null : clientNetwork(clientIp, 32);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${writer ?? sql`'0.0.0.0/32'`}::text, 0))`
  );
  if (
    (await tx.$count(
      c,
      and(
        writer === null ? isNull(c.clientIp) : eq(c.anonymousWriter, writer),
        eq(c.status, 'pending'),
        gt(c.expiresAt, now)
      )
    )) >= 5
  )
    return { outcome: 'too_many_pending' };
  const serializedDetails =
    input.authorizationDetails == null ? null : JSON.stringify(input.authorizationDetails);
  const {
    rows: [created],
  } = await tx.execute<{ expires_at: string; poll_interval_seconds: number }>(sql`
    insert into ${c} (${col(c.deviceCodeHash)}, ${col(c.userCodeHash)}, ${col(c.clientId)}, ${col(c.scopes)},
      ${col(c.orgId)}, ${col(c.expiresAt)}, ${col(c.userAgent)}, ${col(c.clientIp)}, ${col(c.asn)}, ${col(c.country)}, ${col(c.city)},
      ${col(c.resources)}, ${col(c.authorizationDetails)})
    values (${bytes(input.deviceCodeHash)}, ${bytes(input.userCodeHash)}, ${input.clientId}, ${sql.param(input.scopes)}::uts.scope_set,
      ${input.orgId}, now() + make_interval(secs => ${UTS_DEVICE_CODE_LIFETIME_SECONDS}), ${userAgent}, ${clientIp}, ${asn}, ${country}, ${city},
      ${sql.param(input.resources ?? null)}::text[], ${serializedDetails}::jsonb)
    on conflict on constraint device_codes_user_code_hash_key do nothing
    returning ${c.expiresAt}, ${c.pollIntervalSeconds}
  `);
  if (!created) return { outcome: 'user_code_taken' };
  return {
    outcome: 'created',
    expiresAt: new Date(created.expires_at),
    interval: created.poll_interval_seconds,
  };
}

function pendingUserCode(hash: Uint8Array) {
  return and(eq(c.userCodeHash, bytes(hash)), eq(c.status, 'pending'), gt(c.expiresAt, now));
}

/**
 * The gate step-up a device approval accepts: this session's, completed within the shared Tier B
 * re-authentication interval and unexpired. The approval page and the decision read the same
 * predicate, so the page never offers an approval, or a recovery that is not needed, for a
 * session the decision disagrees with.
 */
export function freshGateStepUp(accountId: string, browserSessionId: string) {
  const s = stepUps;
  return sql`${s.accountId} = ${accountId} and ${s.browserSessionId} = ${browserSessionId}
    and ${s.purpose} = 'gate' and ${s.completedAt} > now() - ${recentSignInInterval}
    and ${s.expiresAt} > now()`;
}

/**
 * The two facts the approval page and the entry page read of the account and its session: a
 * passkey for this relying party, and a gate step-up of this session inside the decision's window.
 */
async function approvalContext(
  tx: UtsDb,
  session: { accountId: string; id: string },
  rpId: string
): Promise<{ hasPasskey: boolean; hasFreshStepUp: boolean }> {
  const p = passkeyCredentials;
  const s = stepUps;
  const {
    rows: [context],
  } = await tx.execute<{ has_passkey: boolean; has_fresh_step_up: boolean }>(sql`
    select exists (select 1 from ${p} where ${p.accountId} = ${session.accountId} and ${p.rpId} = ${rpId}) as has_passkey,
      exists (select 1 from ${s} where ${freshGateStepUp(session.accountId, session.id)}) as has_fresh_step_up
  `);
  return { hasPasskey: context.has_passkey, hasFreshStepUp: context.has_fresh_step_up };
}

/**
 * The live session of `/device`'s entry page, with what a sign-in start from it needs before a
 * code is entered: the address whose domain SSO signs in, and its approval state (passkey and
 * fresh step-up), so a session that cannot approve is routed to sign-in before any code is typed.
 */
export async function readDeviceEntrySession(
  tx: UtsDb,
  sessionTokenHash: Uint8Array,
  rpId: string,
  sessionSso?: OrgAuthority | null
): Promise<DeviceEntrySession | null> {
  const live = await liveBrowserSession(tx, sessionTokenHash, sessionSso);
  if (!live) return null;
  if (live.email === null) throw new Error('live browser session has no account email');
  // The entry page is a passive GET: it never renews the session's idle deadline, which only
  // an origin-checked POST statement of the flow that follows may extend.
  const approval = await approvalContext(tx, live, rpId);
  return {
    accountId: live.accountId,
    sessionId: live.id,
    accountEmail: live.email,
    recent: live.recent,
    sso: live.ssoConnectionId !== null,
    approval,
  };
}

export async function readDeviceCode(
  tx: UtsDb,
  entry: UserCodeEntry,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<DeviceCodeRead> {
  const effectiveSso = effectiveDeviceSessionSso(sessionSso, authority);
  const live = await liveBrowserSession(tx, entry.sessionTokenHash, effectiveSso);
  if (!live) return { outcome: 'no_session' };
  const result = await checkUserCode(tx, live.accountId, entry.clientIp, async () =>
    tx
      .select({
        id: c.id,
        clientId: c.clientId,
        scopes: c.scopes,
        orgId: c.orgId,
        authorizationDetails: c.authorizationDetails,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        userAgent: c.userAgent,
        country: c.country,
        city: c.city,
        accountEmail: accounts.primaryEmail,
      })
      .from(c)
      .innerJoin(accounts, and(eq(accounts.id, live.accountId), eq(accounts.status, 'active')))
      .where(pendingUserCode(entry.userCodeHash))
  );
  if (result.outcome !== 'found') return { outcome: result.outcome };
  const { id: deviceCodeId, authorizationDetails: rawAuthorizationDetails, ...code } = result.row;
  if (code.accountEmail === null) throw new Error('pending device code has no account email');
  const context = await approvalContext(tx, live, entry.rpId);
  const organization =
    code.orgId === null
      ? undefined
      : (() => {
          // The page would judge an organization it never read. The caller resolves the live
          // authority outside the transaction and renders the page again.
          if (authority === null) {
            throw new DeviceAuthorityPrefetchMissing(live.accountId, code.orgId, false);
          }
          return organizationOf(
            { clientId: code.clientId, orgId: code.orgId, scopes: code.scopes },
            authority,
            live
          );
        })();
  const view = {
    ...code,
    deviceCodeId,
    accountId: live.accountId,
    accountEmail: code.accountEmail,
    createdAt: new Date(code.createdAt),
    expiresAt: new Date(code.expiresAt),
    recent: live.recent,
    sso: live.ssoConnectionId !== null,
    hasPasskey: context.hasPasskey,
    hasFreshStepUp: context.hasFreshStepUp,
    sessionId: live.id,
    ...(organization === undefined ? {} : { organization }),
    ...storedAuthorizationDetails(rawAuthorizationDetails),
  };
  return identifyClient(code.clientId).kind === 'third_party'
    ? { ...view, outcome: 'pending_third_party' }
    : { ...view, outcome: 'pending' };
}

/**
 * The organization eligibility predicate the approval page and the decision share: membership, the
 * member's role for the requested scopes, the organization's required SSO satisfaction and, for
 * `kilo-cli`'s permission-policy grant only, the same strict authority `/authorize` checks. The
 * selected-organization SSO recovery is offered only for an eligible role and a requirement the
 * selected-organization flow can satisfy. A failed authority read refuses through
 * `selectedOrgSsoRequirement`, which the page answers as a retryable failure.
 */
export function organizationEligibility(
  code: { clientId: string; orgId: string; scopes: readonly string[] },
  authority: OrgAuthorityAnswer,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null }
) {
  const requirement = selectedOrgSsoRequirement(authority);
  const member = orgAuthorityIsMember(authority);
  const role = orgAuthorityRole(authority);
  const roleAllowed =
    member && orgScopeRefusal(code.scopes, code.orgId, role, utsScopeEntry) === null;
  const ssoSatisfied = browserSessionSatisfiesOrgSso(authority, session);
  const cli = isCliOrgPermissionPolicy(code.clientId, code.orgId, code.scopes)
    ? selectedCliOrgAuthority(authority)
    : null;
  const cliValid = cli === null || (cli.kind !== 'not_member' && cli.kind !== 'invalid_sso');
  // The selected-organization flow completes only for one live connection with a verified
  // domain, whether or not the scope is the CLI permission policy.
  const recovery = selectedCliOrgAuthority(authority);
  return {
    requirement,
    member,
    roleAllowed,
    ssoSatisfied,
    cli,
    eligible: roleAllowed && ssoSatisfied && cliValid,
    canStartSso:
      roleAllowed && requirement === 'required' && !ssoSatisfied && recovery.kind === 'required',
  };
}

/** What the approval page shows of the code's organization. */
function organizationOf(
  code: { clientId: string; orgId: string; scopes: readonly string[] },
  authority: OrgAuthorityAnswer,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null }
) {
  const eligibility = organizationEligibility(code, authority, session);
  return {
    id: code.orgId,
    name: authority.kind === 'member' ? authority.organization.name : null,
    member: eligibility.member,
    roleDenied: eligibility.member && !eligibility.roleAllowed,
    ssoRequired: eligibility.requirement === 'required',
    eligible: eligibility.eligible,
    canStartSso: eligibility.canStartSso,
  };
}

export async function decideDeviceCode(
  tx: UtsDb,
  input: DeviceDecisionInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null
): Promise<DeviceDecision> {
  const { environment, sessionTokenHash, userCodeHash, source, approve, clientIp } = input;
  requireInputs(environment, sessionTokenHash, userCodeHash, source, approve);
  // The page names the row it rendered: the hash alone would decide a newer row that reused the
  // same short code after this one expired or was cleaned up.
  const expected = and(pendingUserCode(userCodeHash), eq(c.id, input.deviceCodeId));
  const effectiveSso = effectiveDeviceSessionSso(sessionSso, authority);
  const initial = await liveBrowserSession(tx, sessionTokenHash, effectiveSso);
  if (!initial) return 'no_session';
  await lockAccount(tx, initial.accountId);
  const b = browserSessions;
  const [locked] = await tx
    .select({ reason: b.revokeReason })
    .from(b)
    .where(eq(b.id, initial.id))
    .for('no key update');
  const live = await liveBrowserSession(tx, sessionTokenHash, effectiveSso);
  if (!live || live.id !== initial.id || live.accountId !== initial.accountId) {
    if (approve && locked?.reason === 'scim_mailbox_move' && hasEmailAmr(initial.amr)) {
      const denied = await tx
        .update(c)
        .set({ status: 'denied', accountId: initial.accountId, deniedAt: now })
        .where(
          and(
            expected,
            input.thirdParty === undefined ? sql`${c.clientId} NOT LIKE 'https://%'` : undefined
          )
        )
        .returning({ id: c.id, clientId: c.clientId });
      for (const row of denied) {
        await writeSignInAudit(
          tx,
          environment,
          'ai.kilo.uts.device_code.denied',
          3002,
          99,
          'success',
          'scim_mailbox_move',
          initial.accountId,
          {
            clientId: await auditClientId(row.clientId),
            deviceCodeId: row.id,
            sessionId: initial.id,
          }
        );
      }
    }
    return 'no_session';
  }
  const checked = await checkUserCode(tx, live.accountId, clientIp, async () =>
    tx.select({ id: c.id }).from(c).where(expected)
  );
  if (checked.outcome !== 'found') return checked.outcome;
  const [code] = await tx
    .select({
      id: c.id,
      clientId: c.clientId,
      scopes: c.scopes,
      orgId: c.orgId,
      resources: c.resources,
      authorizationDetails: c.authorizationDetails,
      country: c.country,
      city: c.city,
    })
    .from(c)
    .where(and(pendingUserCode(userCodeHash), eq(c.id, checked.row.id)))
    .for('update');
  if (!code) return 'unknown_code';
  const thirdParty = identifyClient(code.clientId).kind === 'third_party';
  if (thirdParty && input.thirdParty === undefined) return 'client_denied';
  if (!thirdParty && input.thirdParty !== undefined) return 'client_denied';
  const accountId = live.accountId;
  const clientId = await auditClientId(code.clientId);
  const attributes = { clientId, deviceCodeId: code.id, sessionId: live.id };
  if (!approve) {
    await tx.update(c).set({ status: 'denied', accountId, deniedAt: now }).where(eq(c.id, code.id));
    await writeSignInAudit(
      tx,
      environment,
      'ai.kilo.uts.device_code.denied',
      3002,
      99,
      'success',
      null,
      accountId,
      attributes
    );
    return 'denied';
  }
  // Only an approval reads the organization's authority: a denial never needs it.
  if (code.orgId !== null && authority === null) {
    throw new DeviceAuthorityPrefetchMissing(live.accountId, code.orgId, false);
  }
  const s = stepUps;
  const [step] = await tx
    .select({ time: s.completedAt })
    .from(s)
    .where(freshGateStepUp(accountId, live.id))
    .orderBy(desc(s.completedAt))
    .limit(1);
  const checks = [];
  if (source === 'typed' && live.recent) checks.push('recent_sign_in');
  if (step) checks.push('passkey');
  if (checks.length === 0) {
    await auditSessionGateRefusal(
      tx,
      environment,
      live,
      'device_approve',
      source === 'typed'
        ? 'sign-in or passkey check required'
        : 'passkey check required for a linked code'
    );
    return 'gate_required';
  }
  if (!thirdParty && !(await codeIssuanceAllowed(tx, accountId, code.clientId))) {
    return 'rate_limited';
  }
  let consent: GrantConsentResult | undefined;
  const orgId = input.thirdParty === undefined ? code.orgId : input.thirdParty.orgId;
  let selectedSso: OrgProof | null =
    orgId === null ? personalSsoFromBrowser(live, effectiveSso) : null;
  if (thirdParty && input.thirdParty !== undefined) {
    const { orgId, consent: ticked, scopes } = input.thirdParty;
    // The authority prefetch ran only if the pending code was visible before this transaction;
    // a code that appeared since resolves the selected organization once and retries.
    if (orgId !== null && authority === null) {
      throw new DeviceAuthorityPrefetchMissing(
        accountId,
        orgId,
        ticked.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)
      );
    }
    const [client] = await tx
      .select({ id: thirdPartyClients.clientId })
      .from(thirdPartyClients)
      .where(
        and(
          eq(thirdPartyClients.clientId, code.clientId),
          eq(thirdPartyClients.status, 'active'),
          gt(thirdPartyClients.cacheExpiresAt, now),
          declaresDeviceGrant
        )
      )
      .for('share');
    if (
      !client ||
      clientScopeRefusal(code.scopes, { kind: 'third_party', clientId: code.clientId }, scopes) !==
        null
    ) {
      return 'client_denied';
    }
    if (!(await codeIssuanceAllowed(tx, accountId, code.clientId))) return 'rate_limited';
    if (
      ticked.length !== code.scopes.length ||
      !code.scopes.every(scope => ticked.includes(scope))
    ) {
      return 'consent_required';
    }
    const granted = await grantAuthority(tx, accountId, authority);
    if (
      !granted.active ||
      !browserSessionSatisfiesOrgSso(authority, live) ||
      orgScopeRefusal(code.scopes, orgId, granted.role, scopes) !== null ||
      accountOnlyRefusal(code.scopes, orgId, scopes) !== null
    ) {
      return 'org_denied';
    }
    if (orgId !== null) {
      selectedSso = await selectedOrgSsoFromBrowser(
        tx,
        authority,
        live.id,
        accountId,
        new Date(live.authTime).toISOString(),
        orgId
      );
      // A required organization must leave a proof the redemption and refresh can re-check.
      if (selectedSso === null && selectedOrgSsoRequirement(authority) === 'required') {
        return 'org_denied';
      }
    }
    if (!(await grantIssuanceAllowed(tx, accountId, code.clientId))) return 'grant_limit';
    // The device approval proved the organization above (its required SSO proof and the
    // redemption's own re-check). Persist the device code's RFC 8707 `resources` on the consent and
    // require explicit review whenever RFC 9396 `authorization_details` are present.
    consent = await grantConsent(
      tx,
      {
        environment,
        sessionTokenHash,
        clientId: code.clientId,
        orgId,
        scopes: code.scopes,
        ...(code.resources !== null ? { resources: code.resources } : {}),
        ...(code.authorizationDetails !== null ? { requiresReview: true } : {}),
      },
      authority,
      sessionSso
    );
    if (consent.outcome !== 'granted') {
      return consent.outcome === 'unknown_client' ? 'client_denied' : consent.outcome;
    }
  } else if (code.orgId !== null) {
    // A first-party code may name the organization its grant acts in (`org`). Approving it
    // proves the live membership, the member's role for the requested scopes, the organization's
    // required SSO and, for `kilo-cli`'s permission-policy grant only, the same strict authority
    // `/authorize` checks. A required SSO proof stays on the code so redemption and refresh
    // re-check the same organization; an optional policy keeps the approving session's live WorkOS
    // SSO proof when it signed in through one, so disabling that connection still revokes the
    // grant, while a non-SSO session stores none.
    if (authority === null) throw new DeviceAuthorityPrefetchMissing(accountId, code.orgId, false);
    const eligibility = organizationEligibility(
      { clientId: code.clientId, orgId: code.orgId, scopes: code.scopes },
      authority,
      live
    );
    const granted = await grantAuthority(tx, accountId, authority);
    if (!granted.active || !eligibility.eligible) {
      return 'org_denied';
    }
    if (eligibility.requirement === 'required') {
      selectedSso = await selectedOrgSsoFromBrowser(
        tx,
        authority,
        live.id,
        accountId,
        new Date(live.authTime).toISOString(),
        code.orgId
      );
      if (selectedSso === null) return 'org_denied';
      const cli = eligibility.cli;
      if (
        cli?.kind === 'required' &&
        (selectedSso.connection !== cli.connection || selectedSso.organization !== cli.organization)
      ) {
        return 'org_denied';
      }
    } else {
      // An optional organization still records the approving session's live WorkOS SSO proof,
      // including one for another organization, so exchange and refresh can re-check its
      // original connection; a non-SSO session stores none.
      selectedSso = personalSsoFromBrowser(live, effectiveSso);
    }
  }
  if (!thirdParty && !(await grantIssuanceAllowed(tx, accountId, code.clientId)))
    return 'grant_limit';

  const g = gatePasses;
  const {
    rows: [pass],
  } = await tx.execute<{ id: string }>(sql`
    insert into ${g} (${col(g.accountId)}, ${col(g.browserSessionId)}, ${col(g.tier)}, ${col(g.action)},
      ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.status)}, ${col(g.consumedAt)})
    values (${accountId}, ${live.id}, 'b', 'device_approve', ${sql.param(checks)}::uts.gate_check[],
      now() + ${recentSignInInterval}, 'consumed', now()) returning ${g.id}
  `);
  const amr = [...live.amr, ...(step ? ['passkey'] : []), 'device_grant'];
  const [approved] = await tx
    .update(c)
    .set({
      status: 'approved',
      accountId,
      gatePassId: pass.id,
      approvedAt: now,
      approvalSource: source,
      authTime: sql`greatest(${live.authTime}::timestamptz, ${step?.time ?? null}::timestamptz)`,
      // `greatest` ignores a null: a passkey step-up proves the user after a silent sign-in too.
      provenAuthTime: sql`greatest(${live.provenAuthTime}::timestamptz, ${step?.time ?? null}::timestamptz)`,
      amr: sql`array(select distinct method from unnest(${sql.param(amr)}::uts.auth_method[]) method order by method)`,
      ...(input.thirdParty === undefined && selectedSso !== null
        ? {
            selectedSsoConnection: selectedSso.connection,
            selectedSsoOrganization: selectedSso.organization,
            selectedSsoActivation: selectedSso.activation,
          }
        : {}),
    })
    .where(eq(c.id, code.id))
    .returning({ authTime: sql<string>`${c.authTime}` });
  if (consent?.outcome === 'granted' && input.thirdParty !== undefined) {
    // The family carries the approving session's proof so redemption and refresh can re-check it.
    const ssoProof = consent.selectedSso ?? selectedSso;
    await createThirdPartyFamily(tx, {
      refreshable: true,
      id: code.id,
      accountId,
      clientId: code.clientId,
      consentId: consent.consentId,
      scopes: code.scopes,
      orgId,
      authTime: orgId !== null && ssoProof !== null ? live.authTime : approved.authTime,
      amr,
      selectedSsoBrowserSessionId: ssoProof === null ? null : live.id,
      selectedSsoConnection: ssoProof?.connection ?? null,
      selectedSsoOrganization: ssoProof?.organization ?? null,
      ssoOrganizationId: live.ssoOrganizationId,
      ...storedAuthorizationDetails(code.authorizationDetails),
    });
  }
  const auditId = await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.device_code.approved',
    3002,
    99,
    'success',
    null,
    accountId,
    {
      ...attributes,
      gatePassId: pass.id,
      gateChecks: checks,
      ...(consent?.outcome === 'granted' && { consentId: consent.consentId, grantId: code.id }),
      scopes: code.scopes,
      deviceCountry: code.country,
    }
  );
  await writeSignInNotice(
    tx,
    accountId,
    'device_sign_in_approved',
    {
      clientId,
      ...(code.country === null ? {} : { country: code.country }),
      ...(code.city === null ? {} : { city: code.city }),
    },
    auditId
  );
  return 'approved';
}
