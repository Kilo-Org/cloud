import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_CLI_CLIENT_ID,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { and, eq, isNotNull, or, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { deviceSessions, refreshGrants } from '../db/schema';
import {
  CLI_ORG_PERMISSION_POLICY_SCOPE,
  cliOrgGrantAuthorityIsCurrent,
  orgSsoRequired,
  selectedOrgMembershipIsCurrent,
  selectedOrgSsoIsCurrent,
} from '../subjects/selected-sso';
import { claimDeniedAudit } from '../token/denied-audit';
import { accessTokenLifetimeSeconds } from '../token/mint';
import {
  consumeProof,
  readFirstPartyRefresh,
  readThirdPartyRefresh,
  selectTokenScopes,
} from './refresh-queries';
import type {
  FirstPartyRefreshInput,
  FirstPartyRefreshResult,
  IntrospectInput,
  IntrospectResult,
} from './store';
import { selectedOrgMcpGrantIsCurrent } from './third-party-refresh';

const pendingInteractions = and(
  isNotNull(refreshGrants.orgId),
  sql`${KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE} = ANY(${refreshGrants.allowedScopes})`
);
const cliOrgPermissionPolicy = and(
  eq(refreshGrants.clientId, KILO_CLI_CLIENT_ID),
  isNotNull(refreshGrants.orgId),
  sql`${CLI_ORG_PERMISSION_POLICY_SCOPE} = ANY(${refreshGrants.allowedScopes})`
);
const selectedOrgProof = {
  accountId: refreshGrants.accountId,
  orgId: refreshGrants.orgId,
  connection: refreshGrants.selectedSsoConnection,
  organization: refreshGrants.selectedSsoOrganization,
  activation: refreshGrants.selectedSsoActivation,
  clientId: refreshGrants.clientId,
};

async function grantProofIsCurrent(
  tx: UtsDb,
  source: {
    accountId: string;
    orgId: string | null;
    connection: string | null;
    organization: string | null;
    activation: string | null;
    clientId: string;
  }
) {
  if (source.orgId === null) return false;
  /* An extension grant for a non-SSO organization still needs a live membership at every step. */
  if (
    source.clientId === 'kilo-extension' &&
    !(await orgSsoRequired(tx, source.accountId, source.orgId))
  ) {
    return await selectedOrgMembershipIsCurrent(tx, source.accountId, source.orgId);
  }
  const check =
    source.clientId === KILO_CLI_CLIENT_ID
      ? cliOrgGrantAuthorityIsCurrent
      : selectedOrgSsoIsCurrent;
  return check(
    tx,
    source.accountId,
    source.orgId,
    source.connection,
    source.organization,
    source.activation
  );
}

export async function refreshFirstParty(
  tx: UtsDb,
  input: FirstPartyRefreshInput
): Promise<FirstPartyRefreshResult> {
  const token = sql`${refreshGrants.tokenHash} = ${input.tokenHash}`;
  const selected =
    input.clientId === 'kilo-extension'
      ? and(
          eq(refreshGrants.id, input.grantId),
          eq(refreshGrants.clientId, input.clientId),
          isNotNull(refreshGrants.orgId)
        )
      : input.clientId === 'kilo-mobile'
        ? pendingInteractions
        : input.clientId === KILO_CLI_CLIENT_ID
          ? cliOrgPermissionPolicy
          : undefined;
  if (selected) {
    const [source] = await tx
      .select(selectedOrgProof)
      .from(refreshGrants)
      .where(and(token, selected))
      .for('no key update', { noWait: true });
    if (source && !(await grantProofIsCurrent(tx, source))) return { outcome: 'invalid_grant' };
  }

  const grant = await readFirstPartyRefresh(tx, input.tokenHash);
  if (!grant?.live || grant.id !== input.grantId || grant.clientId !== input.clientId) {
    return { outcome: 'invalid_grant' };
  }
  if (!grant.jkt.equals(input.proof.jkt)) {
    if (await claimDeniedAudit(tx, 'first_party', grant.id)) {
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

  if (!(await consumeProof(tx, grant.jkt, input.proof.jti))) return { outcome: 'dpop_replay' };
  if (!grant.orgAllowed) return { outcome: 'invalid_grant' };
  const chosen = selectTokenScopes(grant.scopes, input, grant.role);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };

  if (grant.due) {
    await tx
      .update(refreshGrants)
      .set({
        lastUsedAt: sql`now()`,
        idleExpiresAt: sql`least(${refreshGrants.expiresAt}, now() +
        CASE ${refreshGrants.clientClass} WHEN 'desktop' THEN interval '30 days' ELSE interval '60 days' END)`,
      })
      .where(
        and(
          eq(refreshGrants.id, grant.id),
          sql`${refreshGrants.lastUsedAt} < now() - interval '1 hour'`
        )
      );
    await tx
      .update(deviceSessions)
      .set({ lastSeenAt: sql`now()` })
      .where(eq(deviceSessions.id, grant.deviceSessionId));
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
      org: grant.orgId,
    },
  });
  return {
    outcome: 'issued',
    subjectId: grant.accountId,
    orgId: grant.orgId,
    orgRole: grant.role,
    authTime: new Date(grant.authTime),
    amr: grant.amr,
    scopes: chosen.scopes,
    tokenIds,
    grantExpiresAt: new Date(grant.expiresAt),
    ...(grant.revision === null ? {} : { grantRevision: Number(grant.revision) }),
  };
}

export async function introspectRefresh(
  tx: UtsDb,
  input: IntrospectInput
): Promise<IntrospectResult> {
  if (input.proof === null) {
    const grant = await readThirdPartyRefresh(tx, input.tokenHash, false);
    if (!grant?.live || grant.clientId !== input.clientId) return { outcome: 'inactive' };
    if (
      grant.orgId !== null &&
      grant.scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) &&
      !(await selectedOrgMcpGrantIsCurrent(
        tx,
        grant.accountId,
        grant.id,
        grant.clientId,
        grant.orgId
      ))
    ) {
      return { outcome: 'inactive' };
    }
    return {
      outcome: 'active',
      kind: 'third_party',
      grantId: grant.id,
      subjectId: grant.accountId,
      scopes: grant.scopes,
      issuedAt: new Date(grant.issuedAt),
      expiresAt: new Date(grant.deadline),
    };
  }

  const [source] = await tx
    .select(selectedOrgProof)
    .from(refreshGrants)
    .where(
      and(
        sql`${refreshGrants.tokenHash} = ${input.tokenHash}`,
        eq(refreshGrants.clientId, input.clientId),
        sql`${refreshGrants.dpopJkt} = ${input.proof.jkt}`,
        or(
          isNotNull(refreshGrants.selectedSsoActivation),
          pendingInteractions,
          cliOrgPermissionPolicy,
          and(eq(refreshGrants.clientId, 'kilo-extension'), isNotNull(refreshGrants.orgId))
        )
      )
    )
    .for('share', { noWait: true });
  if (source && !(await grantProofIsCurrent(tx, source))) return { outcome: 'inactive' };

  const grant = await readFirstPartyRefresh(tx, input.tokenHash);
  if (
    !grant?.live ||
    grant.clientId !== input.clientId ||
    !grant.jkt.equals(input.proof.jkt) ||
    !grant.orgAllowed
  ) {
    return { outcome: 'inactive' };
  }
  if (!(await consumeProof(tx, grant.jkt, input.proof.jti))) return { outcome: 'dpop_replay' };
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
