import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { auditClientId } from '../../audit/write';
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
import { grantAuthority } from '../../grants/refresh-queries';
import { createThirdPartyFamily } from '../../grants/third-party-family';
import { identifyClient } from '../../oauth/clients';
import { accountOnlyRefusal, clientScopeRefusal, orgScopeRefusal } from '../../scopes/policy';
import { grantConsent } from '../../third-party/consent-store';
import { type GrantConsentResult, declaresDeviceGrant } from '../../third-party/store';
import type { OrgAuthorityAnswer } from '../../sso-authority/ports';
import {
  browserSessionSatisfiesOrgSso,
  isCliOrgPermissionPolicy,
  orgAuthorityIsMember,
  selectedCliOrgAuthority,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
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
  UserCodeEntry,
} from '../store';
import { writeSignInAudit, writeSignInNotice } from '../store-effects';

const now = sql<string>`now()`;
const c = deviceCodes;

export async function createDeviceCode(
  tx: UtsDb,
  input: DeviceCodeInput
): Promise<DeviceCodeCreated> {
  const { userAgent, clientIp, asn, country, city } = input.network;
  if (clientIp !== null) {
    // One writer network's pending-code cap is one decision. The transaction-scoped advisory lock
    // is keyed by that network, so concurrent starts from it count and insert one at a time
    // instead of each passing the cap before the other inserted.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${clientNetwork(clientIp, 32)}::text, 0))`
    );
    if (
      (await tx.$count(
        c,
        and(
          eq(c.anonymousWriter, clientNetwork(clientIp, 32)),
          eq(c.status, 'pending'),
          gt(c.expiresAt, now)
        )
      )) >= 5
    )
      return { outcome: 'too_many_pending' };
  }
  const {
    rows: [created],
  } = await tx.execute<{ expires_at: string; poll_interval_seconds: number }>(sql`
    insert into ${c} (${col(c.deviceCodeHash)}, ${col(c.userCodeHash)}, ${col(c.clientId)}, ${col(c.scopes)},
      ${col(c.orgId)}, ${col(c.expiresAt)}, ${col(c.userAgent)}, ${col(c.clientIp)}, ${col(c.asn)}, ${col(c.country)}, ${col(c.city)})
    values (${bytes(input.deviceCodeHash)}, ${bytes(input.userCodeHash)}, ${input.clientId}, ${sql.param(input.scopes)}::uts.scope_set,
      ${input.orgId}, now() + interval '10 minutes', ${userAgent}, ${clientIp}, ${asn}, ${country}, ${city})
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
 * The gate step-up a device approval accepts: this session's, completed within 10 minutes and
 * unexpired. The approval page and the decision read the same predicate, so the page never
 * offers an approval, or a recovery that is not needed, for a session the decision disagrees with.
 */
function freshGateStepUp(accountId: string, browserSessionId: string) {
  const s = stepUps;
  return sql`${s.accountId} = ${accountId} and ${s.browserSessionId} = ${browserSessionId}
    and ${s.purpose} = 'gate' and ${s.completedAt} > now() - interval '10 minutes'
    and ${s.expiresAt} > now()`;
}

export async function readDeviceCode(
  tx: UtsDb,
  entry: UserCodeEntry,
  authority: OrgAuthorityAnswer | null
): Promise<DeviceCodeRead> {
  const live = await liveBrowserSession(tx, entry.sessionTokenHash);
  if (!live) return { outcome: 'no_session' };
  const result = await checkUserCode(tx, live.accountId, entry.clientIp, async () =>
    tx
      .select({
        id: c.id,
        clientId: c.clientId,
        scopes: c.scopes,
        orgId: c.orgId,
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
  const { id: deviceCodeId, ...code } = result.row;
  if (code.accountEmail === null) throw new Error('pending device code has no account email');
  const p = passkeyCredentials;
  const s = stepUps;
  const {
    rows: [context],
  } = await tx.execute<{ has_passkey: boolean; has_fresh_step_up: boolean }>(sql`
    select exists (select 1 from ${p} where ${p.accountId} = ${live.accountId} and ${p.rpId} = ${entry.rpId}) as has_passkey,
      exists (select 1 from ${s} where ${freshGateStepUp(live.accountId, live.id)}) as has_fresh_step_up
  `);
  const organization =
    code.orgId === null
      ? undefined
      : organizationOf(code.orgId, authority, live, code.accountEmail);
  const view = {
    ...code,
    deviceCodeId,
    accountEmail: code.accountEmail,
    createdAt: new Date(code.createdAt),
    expiresAt: new Date(code.expiresAt),
    recent: live.recent,
    sso: live.ssoConnectionId !== null,
    hasPasskey: context.has_passkey,
    hasFreshStepUp: context.has_fresh_step_up,
    sessionId: live.id,
    ...(organization === undefined ? {} : { organization }),
  };
  return identifyClient(code.clientId).kind === 'third_party'
    ? { ...view, outcome: 'pending_third_party', accountId: live.accountId }
    : { ...view, outcome: 'pending' };
}

/**
 * What the approval page shows of the code's organization. A membership, the organization's
 * required SSO and, for `kilo-cli`'s permission-policy grant, the same strict authority
 * `/authorize` checks decide whether the session may approve. A failed authority read refuses
 * through `selectedOrgSsoRequirement`, which the page answers as a retryable failure.
 */
function organizationOf(
  orgId: string,
  authority: OrgAuthorityAnswer | null,
  session: { ssoConnectionId: string | null; ssoOrganizationId: string | null },
  accountEmail: string
) {
  const requirement = selectedOrgSsoRequirement(authority);
  const member = orgAuthorityIsMember(authority);
  const ssoSatisfied = browserSessionSatisfiesOrgSso(authority, session);
  const cli = selectedCliOrgAuthority(authority);
  const domain = accountEmail.split('@')[1]?.toLowerCase() ?? null;
  return {
    id: orgId,
    name: authority?.kind === 'member' ? authority.organization.name : null,
    member,
    ssoRequired: requirement === 'required',
    eligible:
      member &&
      ssoSatisfied &&
      cli.kind !== 'not_member' &&
      cli.kind !== 'invalid_sso',
    canStartSso:
      member &&
      requirement === 'required' &&
      !ssoSatisfied &&
      authority?.kind === 'member' &&
      authority.sso.kind === 'ok' &&
      domain !== null &&
      authority.sso.verifiedDomains.some(
        verified => verified.toLowerCase() === domain
      ),
  };
}

export async function decideDeviceCode(
  tx: UtsDb,
  input: DeviceDecisionInput,
  authority: OrgAuthorityAnswer | null
): Promise<DeviceDecision> {
  const { environment, sessionTokenHash, userCodeHash, source, approve, clientIp } = input;
  requireInputs(environment, sessionTokenHash, userCodeHash, source, approve);
  // The page names the row it rendered: the hash alone would decide a newer row that reused the
  // same short code after this one expired or was cleaned up.
  const expected = and(pendingUserCode(userCodeHash), eq(c.id, input.deviceCodeId));
  const initial = await liveBrowserSession(tx, sessionTokenHash);
  if (!initial) return 'no_session';
  await lockAccount(tx, initial.accountId);
  const b = browserSessions;
  const [locked] = await tx
    .select({ reason: b.revokeReason })
    .from(b)
    .where(eq(b.id, initial.id))
    .for('no key update');
  const live = await liveBrowserSession(tx, sessionTokenHash);
  if (!live || live.id !== initial.id || live.accountId !== initial.accountId) {
    if (
      approve &&
      locked?.reason === 'scim_mailbox_move' &&
      initial.amr.some(m => m === 'email_code' || m === 'email_link')
    ) {
      await tx
        .update(c)
        .set({ status: 'denied', accountId: initial.accountId, deniedAt: now })
        .where(
          and(
            expected,
            input.thirdParty === undefined ? sql`${c.clientId} NOT LIKE 'https://%'` : undefined
          )
        );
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
      country: c.country,
      city: c.city,
    })
    .from(c)
    .where(and(pendingUserCode(userCodeHash), eq(c.id, checked.row.id)))
    .for('update');
  if (!code) return 'unknown_code';
  const thirdParty = identifyClient(code.clientId).kind === 'third_party';
  if (thirdParty && input.thirdParty === undefined) return 'client_denied';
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
  let consent: GrantConsentResult | undefined;
  let selectedSso: { connection: string; organization: string; activation: string } | null = null;
  if (thirdParty && input.thirdParty !== undefined) {
    const { orgId, consent: ticked, scopes } = input.thirdParty;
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
    // The device approval proved the organization above (its required SSO proof and the
    // redemption's own re-check), so the grant carries that decision.
    consent = await grantConsent(
      tx,
      {
        environment,
        sessionTokenHash,
        clientId: code.clientId,
        orgId,
        scopes: code.scopes,
      },
      true,
      authority
    );
    if (consent.outcome !== 'granted') {
      return consent.outcome === 'unknown_client' ? 'client_denied' : consent.outcome;
    }
  } else if (code.orgId !== null) {
    // A first-party code may name the organization its grant acts in (`org`). Approving it
    // proves the live membership, the organization's required SSO and, for `kilo-cli`'s
    // permission-policy grant, the same strict authority `/authorize` checks. The proof stays on
    // the code so redemption and refresh re-check the same organization.
    const granted = await grantAuthority(tx, accountId, authority);
    const cli = selectedCliOrgAuthority(authority);
    if (
      !granted.active ||
      !browserSessionSatisfiesOrgSso(authority, live) ||
      cli.kind === 'not_member' ||
      cli.kind === 'invalid_sso'
    ) {
      return 'org_denied';
    }
    selectedSso = await selectedOrgSsoFromBrowser(
      tx,
      authority,
      live.id,
      accountId,
      new Date(live.authTime).toISOString(),
      code.orgId
    );
    if (
      cli.kind === 'required' &&
      (selectedSso?.connection !== cli.connection ||
        selectedSso?.organization !== cli.organization)
    ) {
      return 'org_denied';
    }
  }

  const g = gatePasses;
  const {
    rows: [pass],
  } = await tx.execute<{ id: string }>(sql`
    insert into ${g} (${col(g.accountId)}, ${col(g.browserSessionId)}, ${col(g.tier)}, ${col(g.action)},
      ${col(g.satisfiedBy)}, ${col(g.expiresAt)}, ${col(g.status)}, ${col(g.consumedAt)})
    values (${accountId}, ${live.id}, 'b', 'device_approve', ${sql.param(checks)}::uts.gate_check[],
      now() + interval '10 minutes', 'consumed', now()) returning ${g.id}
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
    // The family carries the verified selected-organization proof so redemption and refresh can
    // re-check the same organization, whichever scope the device requested.
    const ssoProof = consent.selectedSso ?? selectedSso;
    await createThirdPartyFamily(tx, {
      id: code.id,
      accountId,
      clientId: code.clientId,
      consentId: consent.consentId,
      scopes: code.scopes,
      orgId: input.thirdParty.orgId,
      authTime: ssoProof === null ? approved.authTime : live.authTime,
      amr,
      selectedSsoBrowserSessionId: ssoProof === null ? null : live.id,
      selectedSsoConnection: ssoProof?.connection ?? null,
      selectedSsoOrganization: ssoProof?.organization ?? null,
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
