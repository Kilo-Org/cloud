import { randomUUID } from 'node:crypto';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  orgMembershipRevocationKey,
  utsScopeEntry,
  UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_TOKEN_EXCHANGE_ACTOR,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
} from '../db/schema';
import {
  noPersonalGrantSso,
  personalGrantSsoAllows,
  type PersonalGrantSso,
} from '../grants/personal-sso';
import type { DelegatedExchangeInput, DelegatedExchangeResult } from '../grants/store';
import {
  familyOrgAuthorityIsCurrent,
  type LockedSelectedOrgMcpGrant,
  lockCurrentSelectedOrgMcpGrant,
} from '../grants/third-party-refresh';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockSubjectShared } from '../subjects/authority-locks';
import { subjectRevocationFenceSql } from '../subjects/predicates';
import {
  authorityAnswerVersion,
  authorityForBoundRow,
  authorityVersionFenceSql,
  cliOrgAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  originalConnectionLive,
  preparedHoldSql,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from './denied-audit';

const account = accounts;
const grantRow = alias(refreshGrants, 'grant_row');
const familyRow = alias(thirdPartyGrantFamilies, 'family');

function authorityHeldSql(input: DelegatedExchangeInput) {
  if (input.orgId === null) return sql<boolean>`false`;
  return preparedHoldSql(input.accountId);
}

function versionFencedSql(input: DelegatedExchangeInput, authority: OrgAuthorityAnswer | null) {
  if (input.orgId === null) return sql<boolean>`false`;
  return authorityVersionFenceSql(input.accountId, authorityAnswerVersion(authority));
}

async function subjectRevoked(tx: UtsDb, input: DelegatedExchangeInput): Promise<boolean> {
  const orgKey =
    input.orgId === null ? null : await orgMembershipRevocationKey(input.accountId, input.orgId);
  const issuedAt = sql`${input.subjectIssuedAt.toISOString()}::timestamptz`;
  const orgRevoked =
    orgKey === null
      ? sql`false`
      : sql`EXISTS (SELECT 1 FROM uts.revocations AS r WHERE r.kind = 'subject' AND r.subject_id = ${orgKey} AND r.revoked_before >= ${issuedAt})`;
  const { rows } = await tx.execute<{ revoked: boolean }>(sql`
    SELECT (
      NOT (${subjectRevocationFenceSql(sql`${input.accountId}`, issuedAt)})
      OR ${orgRevoked}
      OR EXISTS (
        SELECT 1 FROM uts.revocations AS r
        WHERE r.kind = 'kid' AND r.subject_id = ${input.subjectKid}
      )
    ) AS revoked
  `);
  return rows[0]?.revoked === true;
}

async function firstParty(
  tx: UtsDb,
  input: DelegatedExchangeInput,
  authority: OrgAuthorityAnswer | null,
  authorityFenceChecked: boolean
) {
  // Lock only the grant row exclusively for the rest of the transaction: a concurrent
  // revocation of this grant cannot commit between this read and the token audit/mint below,
  // and a refused exchange's denied-audit UPDATE cannot deadlock with another refusal holding
  // a shared lock on the same row.
  const [state] = await tx
    .select({
      live: sql<boolean>`${grantRow.status} = 'active' AND ${grantRow.expiresAt} > now()
      AND ${grantRow.idleExpiresAt} > now() AND ${deviceSessions.status} = 'active'
      AND ${account.status} = 'active' AND ${grantRow.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
      held: sql<boolean>`${grantRow.allowedScopes} @> ARRAY[${input.subjectScope}]::text[]`,
      consented: sql<boolean>`true`,
      scopes: grantRow.allowedScopes,
      connection: grantRow.selectedSsoConnection,
      organization: grantRow.selectedSsoOrganization,
      authorityHeld: authorityFenceChecked ? sql<boolean>`false` : authorityHeldSql(input),
      versionFenced: authorityFenceChecked
        ? sql<boolean>`false`
        : versionFencedSql(input, authority),
    })
    .from(grantRow)
    .innerJoin(deviceSessions, eq(deviceSessions.id, grantRow.deviceSessionId))
    .innerJoin(account, eq(account.id, grantRow.accountId))
    .where(
      and(
        eq(grantRow.id, input.grantId),
        eq(grantRow.accountId, input.accountId),
        eq(grantRow.clientId, input.clientId)
      )
    )
    .for('update', { of: grantRow });
  return state;
}

async function thirdParty(
  tx: UtsDb,
  input: DelegatedExchangeInput,
  authority: OrgAuthorityAnswer | null,
  authorityFenceChecked: boolean
) {
  const client = thirdPartyClients;
  const consent = thirdPartyConsents;
  const [state] = await tx
    .select({
      live: sql<boolean>`${familyRow.status} = 'active' AND ${familyRow.expiresAt} > now()
      AND ${client.status} = 'active' AND ${account.status} = 'active'
      AND ${familyRow.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
      held: sql<boolean>`${familyRow.scopes} @> ARRAY[${input.subjectScope}]::text[]`,
      consented: sql<boolean>`${consent.status} = 'active' AND ${consent.scopes} @> ARRAY[${input.subjectScope}]::text[]`,
      amr: familyRow.amr,
      browserSessionId: familyRow.selectedSsoBrowserSessionId,
      connection: familyRow.selectedSsoConnection,
      organization: familyRow.selectedSsoOrganization,
      authorityHeld: authorityFenceChecked ? sql<boolean>`false` : authorityHeldSql(input),
      versionFenced: authorityFenceChecked
        ? sql<boolean>`false`
        : versionFencedSql(input, authority),
    })
    .from(familyRow)
    .innerJoin(consent, eq(consent.id, familyRow.consentId))
    .innerJoin(client, eq(client.clientId, familyRow.clientId))
    .innerJoin(account, eq(account.id, familyRow.accountId))
    .where(
      and(
        eq(familyRow.id, input.grantId),
        eq(familyRow.accountId, input.accountId),
        eq(familyRow.clientId, input.clientId)
      )
    )
    .for('update', { of: familyRow });
  return state;
}

/** One delegated grant row as the exchange reads it, first-party or third-party. */
type DelegatedGrantState = {
  live: boolean;
  held: boolean;
  consented: boolean;
  scopes?: string[];
  amr?: readonly string[];
  browserSessionId?: string | null;
  connection: string | null;
  organization: string | null;
  authorityHeld: boolean;
  versionFenced: boolean;
};

export async function exchangeDelegated(
  tx: UtsDb,
  input: DelegatedExchangeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso,
  options: {
    subjectLocked?: boolean;
    authorityFenceChecked?: boolean;
    isRevoked?: (tx: UtsDb, input: DelegatedExchangeInput) => Promise<boolean>;
  } = {}
): Promise<DelegatedExchangeResult> {
  const { environment, accountId, clientKind, grantId, actor, scope, subjectScope } = input;
  // The shared subject lock comes before every grant/family row lock below: membership
  // removal holds the exclusive subject lock across its grant update and delegation
  // delete, so taking a row lock first here deadlocks against it. A caller that already
  // locked a child row (delegation renewal) takes this lock before that row instead. The
  // inline authority-fence probes are skipped only when the caller locked this subject and
  // checked the same fence for it; either flag missing reacquires the shared lock and runs
  // the full fence for this exchange's subject.
  const authorityFenceChecked =
    options.subjectLocked === true && options.authorityFenceChecked === true;
  if (!authorityFenceChecked) await lockSubjectShared(tx, accountId);
  // Every refusal below flows through the throttled denied-exchange audit at the end; the
  // MCP pending-interactions gate and the org-authority refusal set `refusal` here instead
  // of returning early around it.
  let refusal: 'invalid_grant' | 'invalid_scope' | undefined;
  let lockedMcpGrant: LockedSelectedOrgMcpGrant | null = null;
  let mcpGateRefused = false;
  if (scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE) {
    if (
      clientKind !== 'third_party' ||
      actor !== UTS_TOKEN_EXCHANGE_ACTOR ||
      subjectScope !== KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
    ) {
      mcpGateRefused = true;
    } else {
      lockedMcpGrant = await lockCurrentSelectedOrgMcpGrant(
        tx,
        authority,
        accountId,
        grantId,
        input.clientId,
        input.orgId,
        { authorityFenceChecked }
      );
      if (lockedMcpGrant === null) mcpGateRefused = true;
    }
  }
  if (mcpGateRefused) refusal = 'invalid_grant';
  let grantState: DelegatedGrantState | undefined;
  if (!mcpGateRefused) {
    if (
      !Number.isInteger(input.lifetimeSeconds) ||
      input.lifetimeSeconds < 1 ||
      input.lifetimeSeconds > UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS
    ) {
      throw new IdentityStoreError('permanent', {
        sqlState: '22023',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    }
    grantState = lockedMcpGrant
      ? {
          live: true,
          held: true,
          consented: true,
          scopes: [...lockedMcpGrant.scopes],
          amr: lockedMcpGrant.amr,
          browserSessionId: lockedMcpGrant.browserSessionId,
          connection: lockedMcpGrant.connection,
          organization: lockedMcpGrant.organization,
          authorityHeld: lockedMcpGrant.authorityHeld,
          versionFenced: lockedMcpGrant.versionFenced,
        }
      : await (clientKind === 'third_party'
          ? thirdParty(tx, input, authority, authorityFenceChecked)
          : firstParty(tx, input, authority, authorityFenceChecked));
    if (input.orgId !== null && grantState?.live) {
      // Every organization-bound exchange re-checks the organization's live authority: a membership
      // refuses the exchange for every client, not only the extension. A pre-read that found no
      // organization proves nothing here, and a prepared subject hold fences the mint.
      authorityForBoundRow(input.orgId, authority);
      if (grantState.authorityHeld || grantState.versionFenced) orgAuthorityUnavailable();
      const current =
        'amr' in grantState
          ? await familyOrgAuthorityIsCurrent(
              tx,
              {
                accountId,
                orgId: input.orgId,
                amr: grantState.amr ?? [],
                browserSessionId: grantState.browserSessionId ?? null,
                connection: grantState.connection,
                organization: grantState.organization,
              },
              authority,
              lockedMcpGrant
                ? {
                    versionFenceChecked: true,
                    lockedBrowserProof: lockedMcpGrant.browserProof,
                  }
                : { versionFenceChecked: true }
            )
          : selectedOrgAuthorityIsCurrent(authority, grantState) &&
            (!isCliOrgPermissionPolicy(input.clientId, input.orgId, grantState.scopes ?? []) ||
              cliOrgAuthorityIsCurrent(authority, grantState));
      if (!current || !roleAllowsScopes([scope], orgAuthorityRole(authority)))
        refusal = 'invalid_grant';
    }
    if (refusal === undefined) {
      if (!grantState?.live) {
        refusal = 'invalid_grant';
      } else if (
        input.orgId === null
          ? !personalGrantSsoAllows(personal, grantState, {
              flow: 'delegated_exchange',
              clientKind,
              grantId,
            })
          : !originalConnectionLive(sessionSso, grantState)
      ) {
        // A personal (org-free) exchange never reaches the org-authority check above, so its
        // stored proof and primary-email domain are checked here instead: the subject token
        // this exchange derives from is short-lived, but the underlying personal grant is
        // long-lived and a refused-on-refresh grant must not keep minting delegated tokens.
        // An organization-bound exchange keeps only the original-connection check beside its
        // organization authority re-check above.
        refusal = 'invalid_grant';
      } else {
        // The revocation check is its own statement after the row lock: a locking SELECT fixes
        // its snapshot before waiting on the row lock, so revocations committed while waiting
        // (kid revocations take no subject advisory lock) are only visible to a fresh statement.
        if (await (options.isRevoked ?? subjectRevoked)(tx, input)) refusal = 'invalid_grant';
        else if (
          !grantState.held ||
          !grantState.consented ||
          !utsScopeEntry(subjectScope)?.delegatesTo.includes(scope)
        ) {
          refusal = 'invalid_scope';
        }
      }
    }
  }
  if (refusal && !(await claimDeniedAudit(tx, clientKind, grantId))) return { outcome: refusal };
  const clientId = await auditClientId(input.clientId);
  const attributes = {
    grantType: 'token_exchange',
    clientId,
    clientKind,
    grantId,
    actor,
    subjectTokenRef: input.subjectTokenId,
    scopes: [scope],
  };
  if (refusal) {
    await writeAuditEvent(tx, {
      environment,
      type: 'ai.kilo.uts.token.exchange_refused',
      classUid: 6003,
      activityId: 1,
      outcome: 'denied',
      outcomeDetail: refusal,
      accountId,
      attributes,
    });
    return { outcome: refusal };
  }
  const tokenId = randomUUID();
  await writeAuditEvent(tx, {
    environment,
    type: 'ai.kilo.uts.token.exchanged',
    classUid: 6003,
    activityId: 1,
    outcome: 'success',
    accountId,
    attributes: {
      ...attributes,
      subjectScope,
      tokenRefs: [tokenId],
      audiences: [scope.split(':', 1)[0]],
      tokenLifetimeSeconds: [String(input.lifetimeSeconds)],
      org: input.orgId,
    },
  });
  return { outcome: 'issued', tokenId };
}
