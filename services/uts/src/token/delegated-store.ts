import { randomUUID } from 'node:crypto';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, or, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  refreshGrants,
  revocations,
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
  selectedOrgMcpGrantIsCurrent,
} from '../grants/third-party-refresh';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { lockSubjectShared } from '../subjects/authority-locks';
import {
  authorityForBoundRow,
  cliOrgAuthorityIsCurrent,
  isCliOrgPermissionPolicy,
  lockSelectedOrgAuthority,
  orgAuthorityRole,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from './denied-audit';

const account = accounts;
const grant = refreshGrants;
const family = thirdPartyGrantFamilies;

async function firstParty(tx: UtsDb, input: DelegatedExchangeInput) {
  // Lock only the grant row for the rest of the transaction: a concurrent revocation of this
  // grant cannot commit between this read and the token audit/mint below.
  await tx
    .select({ id: grant.id })
    .from(grant)
    .where(
      and(
        eq(grant.id, input.grantId),
        eq(grant.accountId, input.accountId),
        eq(grant.clientId, input.clientId)
      )
    )
    .for('update');
  return tx
    .select({
      live: sql<boolean>`${grant.status} = 'active' AND ${grant.expiresAt} > now()
      AND ${grant.idleExpiresAt} > now() AND ${deviceSessions.status} = 'active'
      AND ${account.status} = 'active' AND ${grant.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
      held: sql<boolean>`${grant.allowedScopes} @> ARRAY[${input.subjectScope}]::text[]`,
      consented: sql<boolean>`true`,
      scopes: grant.allowedScopes,
      connection: grant.selectedSsoConnection,
      organization: grant.selectedSsoOrganization,
    })
    .from(grant)
    .innerJoin(deviceSessions, eq(deviceSessions.id, grant.deviceSessionId))
    .innerJoin(account, eq(account.id, grant.accountId))
    .where(
      and(
        eq(grant.id, input.grantId),
        eq(grant.accountId, input.accountId),
        eq(grant.clientId, input.clientId)
      )
    );
}

async function thirdParty(tx: UtsDb, input: DelegatedExchangeInput) {
  const client = thirdPartyClients;
  const consent = thirdPartyConsents;
  await tx
    .select({ id: family.id })
    .from(family)
    .where(
      and(
        eq(family.id, input.grantId),
        eq(family.accountId, input.accountId),
        eq(family.clientId, input.clientId)
      )
    )
    .for('update');
  return tx
    .select({
      live: sql<boolean>`${family.status} = 'active' AND ${family.expiresAt} > now()
      AND ${client.status} = 'active' AND ${account.status} = 'active'
      AND ${family.orgId} IS NOT DISTINCT FROM ${input.orgId}::uuid`,
      held: sql<boolean>`${family.scopes} @> ARRAY[${input.subjectScope}]::text[]`,
      consented: sql<boolean>`${consent.status} = 'active' AND ${consent.scopes} @> ARRAY[${input.subjectScope}]::text[]`,
      amr: family.amr,
      browserSessionId: family.selectedSsoBrowserSessionId,
      connection: family.selectedSsoConnection,
      organization: family.selectedSsoOrganization,
    })
    .from(family)
    .innerJoin(consent, eq(consent.id, family.consentId))
    .innerJoin(client, eq(client.clientId, family.clientId))
    .innerJoin(account, eq(account.id, family.accountId))
    .where(
      and(
        eq(family.id, input.grantId),
        eq(family.accountId, input.accountId),
        eq(family.clientId, input.clientId)
      )
    );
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
};

export async function exchangeDelegated(
  tx: UtsDb,
  input: DelegatedExchangeInput,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  personal: PersonalGrantSso = noPersonalGrantSso
): Promise<DelegatedExchangeResult> {
  const { environment, accountId, clientKind, grantId, actor, scope, subjectScope } = input;
  // The shared subject lock comes before every grant/family row lock below: membership
  // removal holds the exclusive subject lock across its grant update and delegation
  // delete, so taking a row lock first here deadlocks against it. A caller that already
  // locked a child row (delegation renewal) takes this lock before that row instead.
  await lockSubjectShared(tx, accountId);
  // Every refusal below flows through the throttled denied-exchange audit at the end; the
  // MCP pending-interactions gate and the org-authority refusal set `refusal` here instead
  // of returning early around it.
  let refusal: 'invalid_grant' | 'invalid_scope' | undefined;
  const mcpGateRefused =
    scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE &&
    (clientKind !== 'third_party' ||
      actor !== 'kilo-mcp' ||
      subjectScope !== KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE ||
      !(await selectedOrgMcpGrantIsCurrent(
        tx,
        authority,
        accountId,
        grantId,
        input.clientId,
        input.orgId
      )));
  if (mcpGateRefused) refusal = 'invalid_grant';
  let grantState: DelegatedGrantState | undefined;
  if (!mcpGateRefused) {
    if (
      !Number.isInteger(input.lifetimeSeconds) ||
      input.lifetimeSeconds < 1 ||
      input.lifetimeSeconds > 300
    ) {
      throw new IdentityStoreError('permanent', {
        sqlState: '22023',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    }
    [grantState] = await (clientKind === 'third_party'
      ? thirdParty(tx, input)
      : firstParty(tx, input));
    if (input.orgId !== null && grantState?.live) {
      // Every organization-bound exchange re-checks the organization's live authority: a membership
      // refuses the exchange for every client, not only the extension. A pre-read that found no
      // organization proves nothing here, and a prepared subject hold fences the mint.
      authorityForBoundRow(input.orgId, authority);
      await lockSelectedOrgAuthority(tx, accountId, authority);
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
              authority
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
        const [revoked] = await tx
          .select({ id: revocations.id })
          .from(revocations)
          .where(
            or(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, accountId),
                sql`date_trunc('second', ${revocations.revokedBefore}) >= ${input.subjectIssuedAt.toISOString()}::timestamptz`
              ),
              and(eq(revocations.kind, 'kid'), eq(revocations.subjectId, input.subjectKid))
            )
          )
          .limit(1);
        if (revoked) refusal = 'invalid_grant';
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
