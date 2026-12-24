import {
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type UtsOrgRole,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { auditClientId } from '../../audit/write';
import { IdentityStoreError, type UtsDb } from '../../db/client';
import {
  accounts,
  browserSessions,
  deviceCodes,
  deviceSessions,
  dpopProofs,
  gatePasses,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../../db/schema';
import { subjectIsUnrevoked } from '../../grants/codes';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../../grants/personal-sso';
import { endGrant } from '../../grants/end';
import { grantIssuanceAllowed } from '../../grants/limits';
import { FIRST_PARTY_REFRESH_LIFETIMES } from '../../grants/refresh-lifetimes';
import { consumeProof, grantAuthority, selectTokenScopes } from '../../grants/refresh-queries';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../sso-authority/ports';
import {
  createThirdPartyRefresh,
  storedAuthorizationDetails,
} from '../../grants/third-party-family';
import { audiencesOfResources } from '../../oauth/params';
import { recordDeviceSignIn } from '../../notices/sign-in';
import { feedEntriesOfTransaction } from '../../revocation/store';
import { orgScopeRefusal } from '../../scopes/policy';
import { lockSubjectShared, tryLockSubjectShared } from '../../subjects/authority-locks';
import {
  browserSessionSatisfiesOrgSsoById,
  cliOrgAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
} from '../../subjects/selected-sso';
import { declaresDeviceGrant } from '../../third-party/store';
import { base64url } from '../../token/credentials';
import { accessTokenLifetimeSeconds } from '../../token/mint';
import { bytes, col, requireInputs } from '../identity-settlement';
import type { DpopProof } from '../../oauth/dpop';
import type { DeviceExchangeInput, DeviceExchangeResult } from '../store';
import { writeSignInAudit } from '../store-effects';

const now = sql<string>`now()`;
const code = deviceCodes;
const grant = refreshGrants;
const DeviceAuthoritySchema = z.object({
  accountId: z.string(),
  authTime: z.string(),
  amr: z.array(z.string()).min(1),
});

type GatePassOrigin = {
  ssoOrganizationId: string | null;
  providerIssuer: string | null;
  providerClientId: string | null;
  providerSid: string | null;
};

const EMPTY_GATE_PASS_ORIGIN: GatePassOrigin = {
  ssoOrganizationId: null,
  providerIssuer: null,
  providerClientId: null,
  providerSid: null,
};

function retryableTransaction(): IdentityStoreError {
  return new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/**
 * The WorkOS organization and upstream OIDC session binding the browser session behind the
 * approving gate pass proved. The device session the exchange writes inherits both.
 */
async function gatePassOrigin(tx: UtsDb, gatePassId: string | null): Promise<GatePassOrigin> {
  if (gatePassId === null) return EMPTY_GATE_PASS_ORIGIN;
  const [row] = await tx
    .select({
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      providerIssuer: browserSessions.providerIssuer,
      providerClientId: browserSessions.providerClientId,
      providerSid: browserSessions.providerSid,
    })
    .from(gatePasses)
    .innerJoin(browserSessions, eq(browserSessions.id, gatePasses.browserSessionId))
    .where(eq(gatePasses.id, gatePassId));
  return row ?? EMPTY_GATE_PASS_ORIGIN;
}

/**
 * Whether the browser session behind the approving gate pass is still live, as
 * `grants/codes.ts` asks of an authorization code's issuing session: a code approved just
 * before that session ended (sign-out, Apple consent revocation) must not redeem into a new
 * long-lived grant. A pass with no browser session (a device-session approval) has no session
 * to lose. The share lock is taken after the subject lock and the code row, exactly where
 * `grants/codes.ts` takes its issuing-session share lock, before any grant row is written.
 */
async function gatePassBrowserSessionIsLive(
  tx: UtsDb,
  gatePassId: string | null
): Promise<boolean> {
  if (gatePassId === null) return true;
  const [pass] = await tx
    .select({ browserSessionId: gatePasses.browserSessionId })
    .from(gatePasses)
    .where(eq(gatePasses.id, gatePassId));
  if (pass === undefined || pass.browserSessionId === null) return true;
  const [liveSession] = await tx
    .select({ id: browserSessions.id })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, pass.browserSessionId),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.expiresAt, sql`now()`),
        gt(browserSessions.idleExpiresAt, sql`now()`)
      )
    )
    .for('share');
  return liveSession !== undefined;
}

/**
 * A device statement needs authority the pre-read could not resolve before approval committed.
 * The caller rolls back, resolves authority outside the transaction and retries once.
 */
export class DeviceAuthorityPrefetchMissing extends Error {
  constructor(
    readonly accountId: string,
    readonly orgId: string | null,
    readonly requireSsoAuthority: boolean,
    readonly ssoConnectionId: string | null = null
  ) {
    super('the device grant authority was not prefetched');
  }
}

export function effectiveDeviceSessionSso(
  sessionSso: OrgAuthority | null | undefined,
  authority: OrgAuthorityAnswer | null
): OrgAuthority | null | undefined {
  if (sessionSso === undefined || sessionSso === null || sessionSso.kind === 'ok')
    return sessionSso;
  // An organization-resolved authority proves a live connection even when the org holds no
  // verified domain (for non-CLI scopes where IdP-initiated domain routing is not required).
  if (
    sessionSso.kind !== 'unavailable' &&
    authority?.kind === 'member' &&
    authority.sso.kind === 'ok'
  ) {
    return authority.sso;
  }
  return sessionSso;
}

export async function exchangeDeviceCode(
  tx: UtsDb,
  input: DeviceExchangeInput,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  sessionSso?: OrgAuthority | null
): Promise<DeviceExchangeResult> {
  const { environment, deviceCodeHash, clientId, firstParty, refreshTokenHash } = input;
  requireInputs(environment, deviceCodeHash, clientId, refreshTokenHash);
  const refresh = bytes(refreshTokenHash);
  const hash = bytes(deviceCodeHash);
  // The row is read unlocked first and, for a live pending poll, its conditional state update
  // runs in the same writable CTE so the high-frequency RFC 8628 poll path takes one round trip
  // instead of a select followed by an update. Most other outcomes are read-only, and only a
  // raced row or an approved/consumed exchange needs the locked select below. A reset takes the
  // subject lock exclusively and sweeps approved codes, so this order means a reset that wins
  // never blocks on the row the locked statement holds.
  const readDeviceState = async (proof?: DpopProof) => {
    const [row] = await tx
      .select({
        id: code.id,
        clientId: code.clientId,
        status: code.status,
        accountId: code.accountId,
        jkt: code.dpopJkt,
        live: sql<boolean>`${code.expiresAt} > now()`,
        early: sql<boolean>`${code.lastPolledAt} > now() - make_interval(secs => ${code.pollIntervalSeconds})`,
        proofSpent:
          proof === undefined
            ? sql<boolean>`false`
            : sql<boolean>`exists (select 1 from ${dpopProofs} where ${dpopProofs.jkt} = ${bytes(proof.jkt)} and ${dpopProofs.jti} = ${proof.jti})`,
      })
      .from(code)
      .where(eq(code.deviceCodeHash, hash));
    return row;
  };
  const pendingProof = firstParty?.proof;
  // The proof is spent only after the conditional update wins the row, so a poll never waits
  // on the device row while holding a dpop_proofs lock: an approval holding the row and
  // waiting for the same proof cannot deadlock with it. The update also refuses a proof the
  // ledger already holds, leaving a replayed poll's row untouched without a separate lookup.
  const proofSpent =
    pendingProof === undefined
      ? sql`false`
      : sql`exists (select 1 from ${dpopProofs} where ${dpopProofs.jkt} = ${bytes(pendingProof.jkt)} and ${dpopProofs.jti} = ${pendingProof.jti})`;
  const { rows: initialRows } = await tx.execute<{
    id: string;
    clientId: string;
    status: 'pending' | 'approved' | 'denied' | 'consumed';
    accountId: string | null;
    jkt: Buffer | null;
    live: boolean;
    early: boolean;
    proofSpent: boolean;
    updated: boolean;
  }>(sql`
    WITH current_row AS (
      SELECT
        d.id,
        d.client_id,
        d.status,
        d.account_id,
        d.dpop_jkt,
        d.expires_at > now() AS live,
        coalesce(d.last_polled_at > now() - make_interval(secs => d.poll_interval_seconds), false) AS early,
        ${proofSpent} AS proof_spent
      FROM ${code} d
      WHERE d.device_code_hash = ${hash}
    ),
    polled AS (
      UPDATE ${code} d
      SET
        last_polled_at = now(),
        poll_interval_seconds = case
          when c.early then least(60, d.poll_interval_seconds + 5)
          else d.poll_interval_seconds
        end
      FROM current_row c
      WHERE d.id = c.id
        AND d.client_id = ${clientId}
        AND d.status = 'pending'::uts.device_code_status
        AND d.expires_at > now()
        AND NOT c.proof_spent
        AND case
          when c.early then d.last_polled_at > now() - make_interval(secs => d.poll_interval_seconds)
          else d.last_polled_at is null or d.last_polled_at <= now() - make_interval(secs => d.poll_interval_seconds)
        end
      RETURNING d.id
    )
    SELECT
      c.id,
      c.client_id AS "clientId",
      c.status,
      c.account_id AS "accountId",
      c.dpop_jkt AS "jkt",
      c.live,
      c.early,
      c.proof_spent AS "proofSpent",
      exists (select 1 from polled) AS "updated"
    FROM current_row c
  `);
  const initial = initialRows[0];
  if (!initial || initial.clientId !== clientId)
    return { outcome: 'invalid_grant', feedEntries: [] };
  const initialRetry = initial.status === 'consumed';
  let proofRejected = false;
  let heldSubject: string | null = null;
  const resolveProofConflict = async (proof: DpopProof): Promise<DeviceExchangeResult | null> => {
    // A duplicate request with the same proof may have just moved the row into its interval or
    // approved/consumed it. Re-read unlocked so a still-pending poll answers from the committed
    // state, while an approval or consumption race falls back to the locked path.
    const current = await readDeviceState(proof);
    if (!current || current.clientId !== clientId)
      return { outcome: 'invalid_grant', feedEntries: [] };
    if (current.status === 'pending') {
      if (!current.live) return { outcome: 'expired_token', feedEntries: [] };
      // A still-pending row without a spent proof only raced another poll's row update.
      if (!current.proofSpent) return null;
      return {
        outcome: current.early ? 'slow_down' : 'dpop_replay',
        feedEntries: [],
      };
    }
    if (current.status === 'denied') return { outcome: 'access_denied', feedEntries: [] };
    if (!current.live && current.status !== 'consumed')
      return { outcome: 'expired_token', feedEntries: [] };
    // Approval or consumption won the race: let the locked path decide that transition without
    // trying to consume a proof already known to be spent.
    if (current.proofSpent) {
      proofRejected = true;
      if (current.accountId !== null && heldSubject === null) {
        await lockSubjectShared(tx, current.accountId);
        heldSubject = current.accountId;
      }
    }
    return null;
  };
  if (!initialRetry) {
    if (!initial.live) return { outcome: 'expired_token', feedEntries: [] };
    if (initial.status === 'denied') return { outcome: 'access_denied', feedEntries: [] };
    if (initial.status === 'pending') {
      // RFC 8628, section 3.5: an early poll answers `slow_down` and grows the interval by 5
      // seconds, capped at 60. A first-party poll spends its proof only when it can answer a
      // live poll; a spent proof (B3-C12) answers `slow_down` read-only instead of moving
      // `lastPolledAt` or growing the interval. A third-party poll carries no DPoP proof. A
      // pending row never carries an account (device_codes_status_shape), so it takes no
      // subject lock.
      if (initial.updated) {
        if (pendingProof !== undefined && !(await consumeProof(tx, pendingProof))) {
          // A concurrent request spent the proof after the update's check. Abort the transaction
          // so the row update is undone and the retry answers from the committed proof state.
          throw retryableTransaction();
        }
        return {
          outcome: initial.early ? 'slow_down' : 'authorization_pending',
          feedEntries: [],
        };
      }
      if (pendingProof !== undefined) {
        const resolved = await resolveProofConflict(pendingProof);
        if (resolved !== null) return resolved;
      }
    }
  } else if (firstParty !== undefined) {
    const jkt = bytes(firstParty.proof.jkt);
    // Every device code is strictly single-use. A replay under another DPoP key proves nothing
    // about the legitimate exchange, so a leaked code string alone cannot DoS the victim's grant.
    if (!initial.jkt?.equals(jkt)) return { outcome: 'invalid_grant', feedEntries: [] };
  }
  // Approved and consumed exchanges take the subject lock before the device row, then any
  // approving browser session share lock before consuming the DPoP proof.
  if (initial.status !== 'pending' && initial.accountId !== null) {
    await lockSubjectShared(tx, initial.accountId);
    heldSubject = initial.accountId;
  }
  const [stored] = await tx
    .select({
      id: code.id,
      clientId: code.clientId,
      status: code.status,
      accountId: code.accountId,
      gatePassId: code.gatePassId,
      scopes: code.scopes,
      orgId: code.orgId,
      resources: code.resources,
      selectedSsoConnection: code.selectedSsoConnection,
      selectedSsoOrganization: code.selectedSsoOrganization,
      selectedSsoActivation: code.selectedSsoActivation,
      authTime: code.authTime,
      provenAuthTime: code.provenAuthTime,
      amr: code.amr,
      grantId: code.grantId,
      jkt: code.dpopJkt,
      live: sql<boolean>`${code.expiresAt} > now()`,
      early: sql<boolean>`${code.lastPolledAt} > now() - make_interval(secs => ${code.pollIntervalSeconds})`,
    })
    .from(code)
    .where(eq(code.deviceCodeHash, hash))
    .for('update');
  if (!stored || stored.clientId !== clientId) return { outcome: 'invalid_grant', feedEntries: [] };
  if (heldSubject === null && stored.accountId !== null) {
    if (!(await tryLockSubjectShared(tx, stored.accountId))) throw retryableTransaction();
  }
  const retry = stored.status === 'consumed';
  if (!retry) {
    if (!stored.live) return { outcome: 'expired_token', feedEntries: [] };
    if (stored.status === 'denied') return { outcome: 'access_denied', feedEntries: [] };
    if (stored.status === 'pending') {
      if (stored.early) {
        if (
          firstParty === undefined ||
          (!proofRejected && (await consumeProof(tx, firstParty.proof)))
        ) {
          await tx
            .update(code)
            .set({
              lastPolledAt: now,
              pollIntervalSeconds: sql`least(60, ${code.pollIntervalSeconds} + 5)`,
            })
            .where(eq(code.id, stored.id));
        }
        return { outcome: 'slow_down', feedEntries: [] };
      }
      if (firstParty !== undefined) {
        if (proofRejected || !(await consumeProof(tx, firstParty.proof)))
          return { outcome: 'dpop_replay', feedEntries: [] };
      }
      await tx.update(code).set({ lastPolledAt: now }).where(eq(code.id, stored.id));
      return { outcome: 'authorization_pending', feedEntries: [] };
    }
  }
  if (firstParty === undefined) {
    return await exchangeThirdPartyDeviceCode(
      tx,
      input,
      stored.id,
      stored.accountId,
      stored.gatePassId,
      retry,
      authority,
      personal,
      sessionSso
    );
  }
  const { clientClass, device, grantId, proof } = firstParty;
  const jkt = bytes(proof.jkt);
  // Every device code is strictly single-use. A replay under another DPoP key proves nothing about
  // the legitimate exchange (so a leaked code string alone cannot DoS the victim's grant); a
  // replay by the bound DPoP key revokes the issued grant immediately.
  if (retry && !stored.jkt?.equals(jkt)) return { outcome: 'invalid_grant', feedEntries: [] };
  if (retry) {
    if (proofRejected || !(await consumeProof(tx, proof))) {
      return { outcome: 'dpop_replay', feedEntries: [] };
    }
    const revoked =
      stored.grantId === null
        ? null
        : await endGrant(tx, 'first_party', stored.grantId, 'reuse_detected');
    if (revoked !== null) {
      await writeSignInAudit(
        tx,
        environment,
        'ai.kilo.uts.device_code.reused',
        6003,
        99,
        'denied',
        'grant revoked',
        revoked,
        {
          clientId: await auditClientId(clientId),
          deviceCodeId: stored.id,
          grantId: stored.grantId,
        }
      );
    }
    return {
      outcome: 'invalid_grant',
      feedEntries: revoked === null ? [] : await feedEntriesOfTransaction(tx),
      ...(revoked !== null ? { deniedAudited: true as const } : {}),
    };
  }

  // The exchange mints a long-lived grant, so the approving browser session must still be live.
  if (!(await gatePassBrowserSessionIsLive(tx, stored.gatePassId))) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (proofRejected || !(await consumeProof(tx, proof)))
    return { outcome: 'dpop_replay', feedEntries: [] };
  const { accountId, authTime, amr } = DeviceAuthoritySchema.parse(stored);
  // The approval must still stand as of its own sign-in: a reset that committed after it refuses
  // the exchange even where the reset's sweep of approved codes is not visible on this row.
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${authTime}::timestamptz`)))
    return { outcome: 'invalid_grant', feedEntries: [] };
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.status !== 'active') return { outcome: 'invalid_grant', feedEntries: [] };

  const orgId = stored.orgId;
  let orgRole: UtsOrgRole | null = null;
  if (orgId !== null) {
    // The approval committed after the authority pre-read: roll back and resolve it again, so an
    // organization-bound code is never redeemed as a personal grant.
    if (authority === null)
      throw new DeviceAuthorityPrefetchMissing(
        accountId,
        orgId,
        false,
        stored.selectedSsoConnection
      );
    const granted = await grantAuthority(tx, accountId, authority);
    if (!granted.active) return { outcome: 'invalid_grant', feedEntries: [] };
    orgRole = granted.role;
    // A member whose role the requested scopes do not admit never mints, before the code is
    // consumed or any grant or audit row is written.
    if (orgScopeRefusal(stored.scopes, orgId, orgRole, utsScopeEntry) !== null)
      return { outcome: 'invalid_grant', feedEntries: [] };
    const orgProof = {
      connection: stored.selectedSsoConnection,
      organization: stored.selectedSsoOrganization,
    };
    if (!originalConnectionLive(effectiveDeviceSessionSso(sessionSso, authority), orgProof))
      return { outcome: 'invalid_grant', feedEntries: [] };
    if (selectedOrgSsoRequirement(authority) === 'not_member')
      return { outcome: 'invalid_grant', feedEntries: [] };
    // A CLI permission-policy grant keeps the strict single-connection predicate `/authorize`
    // issues it under; every other organization grant needs the proof its policy requires.
    const current = isCliOrgPermissionPolicy(clientId, orgId, stored.scopes)
      ? cliOrgAuthorityIsCurrent(authority, orgProof)
      : selectedOrgAuthorityIsCurrent(authority, orgProof);
    if (!current) return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (
    orgId === null &&
    ((stored.selectedSsoConnection !== null && personal.sessionSso === null) ||
      personal.bindingMissing === true)
  )
    throw new DeviceAuthorityPrefetchMissing(accountId, null, false);
  // A personal device code has no organization authority to re-check, so its selected proof
  // and the account's primary-email domain are checked here instead, before the code is
  // consumed or any grant is inserted (src/grants/personal-sso.ts).
  if (
    orgId === null &&
    !personalGrantSsoAllows(
      personal,
      {
        connection: stored.selectedSsoConnection,
        organization: stored.selectedSsoOrganization,
      },
      { flow: 'device_code', clientKind: 'first_party', grantId }
    )
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  if (stored.resources !== null) {
    const approvedAudiences = audiencesOfResources(stored.resources, environment);
    if (
      approvedAudiences === null ||
      (input.resources !== null && input.resources.some(aud => !approvedAudiences.includes(aud)))
    ) {
      return { outcome: 'invalid_target', feedEntries: [] };
    }
  }
  const chosen = selectTokenScopes(stored.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };

  const origin = await gatePassOrigin(tx, stored.gatePassId);
  const ssoOrganizationId = origin.ssoOrganizationId;
  if (!(await grantIssuanceAllowed(tx, accountId, clientId))) {
    return { outcome: 'grant_limit', feedEntries: [] };
  }
  const [consumed] = await tx
    .update(code)
    .set({ status: 'consumed', consumedAt: now, grantId, dpopJkt: jkt })
    .where(and(eq(code.id, stored.id), gt(code.expiresAt, sql`clock_timestamp()`)))
    .returning({ id: code.id });
  if (!consumed) return { outcome: 'expired_token', feedEntries: [] };
  const s = deviceSessions;
  const {
    rows: [session],
  } = await tx.execute<{ id: string }>(sql`
      insert into ${s} (${col(s.accountId)}, ${col(s.clientClass)}, ${col(s.deviceLabel)}, ${col(s.platform)},
        ${col(s.authTime)}, ${col(s.amr)}, ${col(s.clientIp)}, ${col(s.asn)}, ${col(s.country)}, ${col(s.city)},
        ${col(s.ssoOrganizationId)}, ${col(s.providerIssuer)}, ${col(s.providerClientId)}, ${col(s.providerSid)},
        ${col(s.provenAuthTime)})
      values (${accountId}, ${clientClass}, ${device.label}, ${device.platform}, ${authTime}, ${sql.param(amr)}::uts.auth_method[],
        ${device.clientIp}, ${device.asn}, ${device.country}, ${device.city},
        ${ssoOrganizationId}, ${origin.providerIssuer}, ${origin.providerClientId}, ${origin.providerSid},
        ${stored.provenAuthTime}) returning ${s.id}
    `);
  const lifetimes = FIRST_PARTY_REFRESH_LIFETIMES[clientClass];
  const idle = sql`make_interval(days => ${lifetimes.idleDays})`;
  const absolute = sql`make_interval(days => ${lifetimes.absoluteDays})`;
  const {
    rows: [issued],
  } = await tx.execute<{ idle_expires_at: string }>(sql`
      insert into ${grant} (${col(grant.id)}, ${col(grant.accountId)}, ${col(grant.deviceSessionId)}, ${col(grant.clientId)},
        ${col(grant.clientClass)}, ${col(grant.tokenHash)}, ${col(grant.dpopJkt)}, ${col(grant.allowedScopes)},
        ${col(grant.orgId)}, ${col(grant.idleExpiresAt)}, ${col(grant.expiresAt)},
        ${col(grant.selectedSsoConnection)}, ${col(grant.selectedSsoOrganization)}, ${col(grant.selectedSsoActivation)})
      values (${grantId}, ${accountId}, ${session.id}, ${clientId}, ${clientClass}, ${refresh}, ${jkt},
        ${sql.param(stored.scopes)}::uts.scope_set, ${orgId}, now() + ${idle}, now() + ${absolute},
        ${stored.selectedSsoConnection}, ${stored.selectedSsoOrganization}, ${stored.selectedSsoActivation})
      returning ${grant.idleExpiresAt}
    `);
  await recordDeviceSignIn(tx, {
    accountId,
    deviceSessionId: session.id,
    parentGrantId: null,
    dpopJkt: jkt,
    amr: amr as typeof deviceSessions.$inferSelect.amr,
    clientClass,
    deviceLabel: device.label,
    platform: device.platform,
    clientIp: device.clientIp,
    asn: device.asn,
    country: device.country,
    city: device.city,
  });
  const refreshExpiresAt = issued.idle_expires_at;

  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.grant.created',
    3002,
    1,
    'success',
    null,
    accountId,
    {
      grantType: 'device_code',
      clientId: await auditClientId(clientId),
      clientKind: 'first_party',
      grantId,
      deviceCodeId: stored.id,
      gatePassId: stored.gatePassId,
      refreshRef: refresh.toString('base64url').slice(0, 8),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: 600,
      org: orgId,
    }
  );
  return {
    outcome: 'issued',
    subjectId: accountId,
    grantId,
    orgRole,
    orgId,
    ssoOrganizationId,
    authTime: new Date(authTime),
    amr,
    tokenIds,
    scopes: chosen.scopes,
    refreshExpiresAt: new Date(refreshExpiresAt),
  };
}

async function exchangeThirdPartyDeviceCode(
  tx: UtsDb,
  input: DeviceExchangeInput,
  id: string,
  accountId: string | null,
  gatePassId: string | null,
  reused: boolean,
  authority: OrgAuthorityAnswer | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  sessionSso?: OrgAuthority | null
): Promise<DeviceExchangeResult> {
  const { environment, clientId, refreshTokenHash } = input;
  if (reused) {
    const endedAccount = await endGrant(tx, 'third_party', id, 'reuse_detected');
    if (endedAccount === null) return { outcome: 'invalid_grant', feedEntries: [] };
    await writeSignInAudit(
      tx,
      environment,
      'ai.kilo.uts.device_code.reused',
      6003,
      99,
      'denied',
      'grant revoked',
      endedAccount,
      {
        clientId: await auditClientId(clientId),
        deviceCodeId: id,
        grantId: id,
      }
    );
    return {
      outcome: 'invalid_grant',
      feedEntries: await feedEntriesOfTransaction(tx),
      deniedAudited: true,
    };
  }
  if (accountId === null) return { outcome: 'invalid_grant', feedEntries: [] };
  // The exchange mints a long-lived third-party grant, so the approving browser session must
  // still be live.
  if (!(await gatePassBrowserSessionIsLive(tx, gatePassId))) {
    return { outcome: 'invalid_grant', feedEntries: [] };
  }
  if (personal.bindingMissing === true) {
    // The caller deferred authority resolution until an approved code was found. Read the
    // family's organization before taking the issuance lock so a missing authority is resolved
    // outside a transaction that is waiting on the quota lock, without changing the
    // issuance-lock-before-family-lock order the locked select below keeps.
    const [pending] = await tx
      .select({
        orgId: thirdPartyGrantFamilies.orgId,
        scopes: thirdPartyGrantFamilies.scopes,
        selectedSsoConnection: thirdPartyGrantFamilies.selectedSsoConnection,
      })
      .from(thirdPartyGrantFamilies)
      .where(and(eq(thirdPartyGrantFamilies.id, id), eq(thirdPartyGrantFamilies.status, 'active')));
    if (pending !== undefined) {
      const orgId = pending.orgId;
      throw new DeviceAuthorityPrefetchMissing(
        accountId,
        orgId,
        orgId !== null && pending.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE),
        orgId !== null ? pending.selectedSsoConnection : null
      );
    }
  }
  // Approval can hold the issuance lock while waiting for consent withdrawal, which locks families.
  const allowed = await grantIssuanceAllowed(tx, accountId, clientId, id);

  const familyTable = alias(thirdPartyGrantFamilies, 'family');
  const [family] = await tx
    .select({
      accountId: familyTable.accountId,
      orgId: familyTable.orgId,
      scopes: familyTable.scopes,
      authTime: familyTable.authTime,
      amr: familyTable.amr,
      browserSessionId: familyTable.selectedSsoBrowserSessionId,
      connection: familyTable.selectedSsoConnection,
      organization: familyTable.selectedSsoOrganization,
      ssoOrganizationId: familyTable.ssoOrganizationId,
      authorizationDetails: familyTable.authorizationDetails,
      resources: thirdPartyConsents.resources,
      activation: thirdPartyConsents.selectedSsoActivation,
    })
    .from(familyTable)
    .innerJoin(thirdPartyClients, eq(thirdPartyClients.clientId, familyTable.clientId))
    .innerJoin(thirdPartyConsents, eq(thirdPartyConsents.id, familyTable.consentId))
    .where(
      and(
        eq(familyTable.id, id),
        eq(familyTable.accountId, accountId),
        eq(familyTable.clientId, clientId),
        eq(familyTable.status, 'active'),
        gt(familyTable.expiresAt, sql`clock_timestamp()`),
        eq(thirdPartyClients.status, 'active'),
        // A live metadata admission does not expire while redemption waits for quota.
        gt(thirdPartyClients.cacheExpiresAt, now),
        declaresDeviceGrant,
        eq(thirdPartyConsents.status, 'active')
      )
    )
    .for('update', { of: familyTable });
  if (!family) return { outcome: 'invalid_grant', feedEntries: [] };
  const { orgId, authTime, amr } = family;
  // A family approved from a session older than the subject's revocation never mints, exactly as
  // the first-party device exchange and the authorization-code exchange refuse it.
  if (!(await subjectIsUnrevoked(tx, accountId, sql`${authTime}::timestamptz`)))
    return { outcome: 'invalid_grant', feedEntries: [] };
  // An approval that committed after the pre-read leaves no authority for its organization. The
  // caller must roll back and resolve it: treating that as a personal grant would skip the
  // organization's live authority entirely.
  if (orgId !== null && authority === null) {
    throw new DeviceAuthorityPrefetchMissing(
      accountId,
      orgId,
      family.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE),
      family.connection
    );
  }
  if (family.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE)) {
    const proof =
      family.browserSessionId !== null && orgId !== null
        ? await selectedOrgSsoFromBrowser(
            tx,
            authority,
            family.browserSessionId,
            accountId,
            new Date(authTime).toISOString(),
            orgId
          )
        : null;
    if (
      !proof ||
      proof.connection !== family.connection ||
      proof.organization !== family.organization ||
      proof.activation !== family.activation
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  if (orgId !== null) {
    // Resolve the organization's requirement first so an unavailable authority fails retryably
    // instead of being masked as a mismatch by the connection check.
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
    // The authorization-code contract stores the activation on the code; a device family carries
    // the browser session that approved it instead, so re-check that same session's SSO proof
    // against the organization's current connection (the join is activation-bound).
    if (
      !originalConnectionLive(effectiveDeviceSessionSso(sessionSso, authority), {
        connection: family.connection,
        organization: family.organization,
      })
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
    if (
      requirement === 'required' &&
      (family.browserSessionId === null ||
        !(await browserSessionSatisfiesOrgSsoById(
          tx,
          authority,
          family.browserSessionId,
          accountId
        )))
    ) {
      return { outcome: 'invalid_grant', feedEntries: [] };
    }
  }
  if (
    orgId === null &&
    ((family.connection !== null && personal.sessionSso === null) ||
      personal.bindingMissing === true)
  )
    throw new DeviceAuthorityPrefetchMissing(accountId, null, false);
  // A personal third-party family has no organization authority to re-check, so its stored
  // proof and the account's primary-email domain are checked here instead, before the code
  // is consumed or any refresh token is created (src/grants/personal-sso.ts).
  if (
    orgId === null &&
    !personalGrantSsoAllows(
      personal,
      { connection: family.connection, organization: family.organization },
      { flow: 'device_code', clientKind: 'third_party', grantId: id }
    )
  )
    return { outcome: 'invalid_grant', feedEntries: [] };
  const { active, role } = await grantAuthority(tx, accountId, authority);
  if (!active) return { outcome: 'invalid_grant', feedEntries: [] };
  if (family.resources !== null) {
    const approvedAudiences = audiencesOfResources(family.resources, environment);
    if (
      approvedAudiences === null ||
      (input.resources !== null && input.resources.some(aud => !approvedAudiences.includes(aud)))
    ) {
      return { outcome: 'invalid_target', feedEntries: [] };
    }
  }
  const chosen = selectTokenScopes(family.scopes, input, role);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome, feedEntries: [] };

  if (!allowed) {
    const [live] = await tx
      .select({ id: code.id })
      .from(code)
      .where(and(eq(code.id, id), gt(code.expiresAt, sql`clock_timestamp()`)));
    return { outcome: live ? 'grant_limit' : 'expired_token', feedEntries: [] };
  }
  const [consumed] = await tx
    .update(code)
    .set({ status: 'consumed', consumedAt: now, grantId: id })
    .where(and(eq(code.id, id), gt(code.expiresAt, sql`clock_timestamp()`)))
    .returning({ id: code.id });
  if (!consumed) return { outcome: 'expired_token', feedEntries: [] };
  // Declaring the device grant also opts the client into refresh.
  const deadline = await createThirdPartyRefresh(tx, id, refreshTokenHash);
  const tokenIds = chosen.scopes.map(() => crypto.randomUUID());
  await writeSignInAudit(
    tx,
    environment,
    'ai.kilo.uts.grant.created',
    3002,
    1,
    'success',
    null,
    accountId,
    {
      grantType: 'device_code',
      clientId: await auditClientId(clientId),
      clientKind: 'third_party',
      grantId: id,
      deviceCodeId: id,
      refreshRef: base64url(refreshTokenHash.subarray(0, 6)),
      tokenRefs: tokenIds,
      scopes: chosen.scopes,
      audiences: chosen.audiences,
      tokenLifetimeSeconds: chosen.scopes.map(scope => String(accessTokenLifetimeSeconds(scope))),
      org: orgId,
    }
  );
  return {
    outcome: 'issued',
    grantId: id,
    subjectId: accountId,
    orgId,
    orgRole: role,
    // The organization the approving browser session proved, as the family stored it at approval;
    // every rotation reads the same column back.
    ssoOrganizationId: family.ssoOrganizationId,
    authTime: new Date(authTime),
    amr,
    tokenIds,
    scopes: chosen.scopes,
    refreshExpiresAt: new Date(deadline),
    ...storedAuthorizationDetails(family.authorizationDetails),
  };
}
