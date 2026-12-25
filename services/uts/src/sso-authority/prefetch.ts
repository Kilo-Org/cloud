import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
} from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  ACCOUNT_USER_CODE_MAX_FAILURES,
  NETWORK_USER_CODE_MAX_FAILURES,
  RATE_HOUR_AGO,
} from '../signin/rate-limits';
import { clientNetwork } from '../signin/rate-store';
import type { UtsDb } from '../db/client';
import {
  botRuntimeGrantTable,
  botRuntimeLeaseColumns,
  botRuntimeLeasePredicates,
  botRuntimeLeaseTable,
  botRuntimePepperTable,
} from '../exchange/bot-runtime-authority';
import { effectiveSsoBinding } from '../workflow-grants/effective-sso';
import {
  accounts,
  authorizationCodes,
  botRuntimeDelegations,
  deviceCodes,
  discordRunStreams,
  discordRunStreamTickets,
  browserSessions,
  previewSessions,
  refreshGrants,
  revocations,
  runtimeDelegations,
  sandboxGrants,
  sessionIngestRuntimeParents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
  tickets,
  workflowGrants,
  workSources,
  workspaceSidebarGrants,
  worktreeRuntimeGrants,
} from '../db/schema';

/**
 * The account and organization a proof-carrying row binds. A caller reads this first, asks Web for
 * that account's live authority, and only then opens the transaction: no transaction waits on a
 * network call, and no transaction reads a membership mirror. `requireSsoAuthority` marks a grant
 * whose scope always carries the selected organization's WorkOS proof, even under an optional
 * policy, so the pre-read asks for that authority too.
 */
export type OrgBinding = {
  accountId: string;
  orgId: string | null;
  requireSsoAuthority?: boolean;
  ssoConnectionId?: string | null;
  /** The account's primary email, where the binding read joined the account row. */
  primaryEmail?: string | null;
  /** The delegated service account a third-party code or grant family acts as, if any. */
  serviceAccountId?: string | null;
  /** The WorkOS organization the binding's stored SSO proof names, if any. */
  ssoOrganizationId?: string | null;
  /** The grant (or authorization code) id the binding row carries, when it has one. */
  grantId?: string | null;
};

/** Whether a grant's scope always carries the selected organization's WorkOS proof. */
export function requiresSelectedOrgProof(scopes: readonly string[]): boolean {
  return (
    scopes.includes(KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE) ||
    scopes.includes(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE)
  );
}

const bytes = (value: Uint8Array): Buffer =>
  Buffer.from(value.buffer, value.byteOffset, value.byteLength);
const parentGrant = alias(workflowGrants, 'parent_grant');
const parentWorkSource = alias(workSources, 'parent_work_source');
const parentAccounts = alias(accounts, 'parent_accounts');

/** The account and organization an authorization code binds. */
export async function codeBinding(db: UtsDb, codeHash: Uint8Array): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: authorizationCodes.accountId,
      orgId: authorizationCodes.orgId,
      scopes: authorizationCodes.scopes,
      ssoConnectionId: authorizationCodes.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
      serviceAccountId: authorizationCodes.serviceAccountId,
      ssoOrganizationId: authorizationCodes.selectedSsoOrganization,
      grantId: authorizationCodes.grantId,
    })
    .from(authorizationCodes)
    .innerJoin(accounts, eq(accounts.id, authorizationCodes.accountId))
    .where(eq(authorizationCodes.codeHash, bytes(codeHash)));
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
        serviceAccountId: row.serviceAccountId,
        ssoOrganizationId: row.ssoOrganizationId,
        grantId: row.grantId,
      };
}

/** The account a browser session handle belongs to. */
export async function handleAccountId(db: UtsDb, handleHash: Uint8Array): Promise<string | null> {
  const [row] = await db
    .select({ accountId: browserSessions.accountId })
    .from(browserSessions)
    .where(eq(browserSessions.handleHash, bytes(handleHash)));
  return row?.accountId ?? null;
}

/**
 * The account a live browser session handle belongs to: an active, unexpired session only, so a
 * dead or expired handle never triggers a wasted authority pre-read. A held account's session is
 * still `active` here and flows on to the transaction, which answers the retryable hold.
 */
export async function liveHandleAccountId(
  db: UtsDb,
  handleHash: Uint8Array
): Promise<string | null> {
  const [row] = await db
    .select({ accountId: browserSessions.accountId })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.handleHash, bytes(handleHash)),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`)
      )
    );
  return row?.accountId ?? null;
}

/**
 * The account and original WorkOS connection a live browser handle names, before its
 * transaction: the connection authority is resolved from this, so a handle whose sign-in
 * connection has since been disabled or rotated reads as ended on every handle path.
 */
export async function liveHandleAuthorityTarget(db: UtsDb, handleHash: Uint8Array) {
  const [row] = await db
    .select({
      accountId: browserSessions.accountId,
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(
      and(
        eq(browserSessions.handleHash, bytes(handleHash)),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`)
      )
    );
  return row ?? null;
}

/**
 * The original WorkOS connection an account session (a refresh grant or a browser session)
 * carries, before its transaction: the live connection authority is resolved from this, so
 * derived credentials minted under a dead connection stop reading as live.
 */
export async function accountSessionTarget(
  db: UtsDb,
  input: { accountId: string; grantId: string }
) {
  const { rows } = await db.execute<{
    connection: string | null;
    organization: string | null;
  }>(sql`
    select connection, organization from (
      select ${browserSessions.ssoConnectionId} as connection,
        ${browserSessions.ssoOrganizationId} as organization,
        0 as priority
      from ${browserSessions}
      where ${browserSessions.id} = ${input.grantId}
        and ${browserSessions.accountId} = ${input.accountId}
      union all
      select ${refreshGrants.selectedSsoConnection} as connection,
        ${refreshGrants.selectedSsoOrganization} as organization,
        1 as priority
      from ${refreshGrants}
      where ${refreshGrants.id} = ${input.grantId}
        and ${refreshGrants.accountId} = ${input.accountId}
    ) as targets
    order by priority asc
    limit 1
  `);
  const [row] = rows;
  return row === undefined
    ? null
    : {
        connection: row.connection,
        organization: row.organization,
      };
}

/**
 * The original WorkOS connection and primary email an account session carries, for personal PAT
 * creation before its transaction.
 */
export async function accountPersonalTarget(
  db: UtsDb,
  input: { accountId: string; grantId: string }
) {
  const { rows } = await db.execute<{
    connection: string | null;
    organization: string | null;
    primaryEmail: string | null;
  }>(sql`
    select targets.connection, targets.organization, a.primary_email as "primaryEmail"
    from (
      select ${browserSessions.ssoConnectionId} as connection,
        ${browserSessions.ssoOrganizationId} as organization,
        0 as priority
      from ${browserSessions}
      where ${browserSessions.id} = ${input.grantId}
        and ${browserSessions.accountId} = ${input.accountId}
      union all
      select ${refreshGrants.selectedSsoConnection} as connection,
        ${refreshGrants.selectedSsoOrganization} as organization,
        1 as priority
      from ${refreshGrants}
      where ${refreshGrants.id} = ${input.grantId}
        and ${refreshGrants.accountId} = ${input.accountId}
      order by priority asc
      limit 1
    ) as targets
    inner join ${accounts} as a on a.id = ${input.accountId}
  `);
  const [row] = rows;
  return row === undefined
    ? null
    : {
        connection: row.connection,
        organization: row.organization,
        primaryEmail: row.primaryEmail,
      };
}

/**
 * The account, organization, session and original WorkOS connection an authorization code binds,
 * read in one lookup before its transaction alongside the account's primary email.
 */
export async function codeSessionTarget(db: UtsDb, codeHash: Uint8Array) {
  const [row] = await db
    .select({
      accountId: authorizationCodes.accountId,
      orgId: authorizationCodes.orgId,
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(authorizationCodes)
    .innerJoin(browserSessions, eq(browserSessions.id, authorizationCodes.browserSessionId))
    .innerJoin(accounts, eq(accounts.id, authorizationCodes.accountId))
    .where(eq(authorizationCodes.codeHash, bytes(codeHash)));
  return row ?? null;
}

/** The WorkOS connection a browser session carries, by its id, before a transaction. */
export async function browserSessionConnectionById(db: UtsDb, sessionId: string) {
  const [row] = await db
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(eq(browserSessions.id, sessionId));
  return row ?? null;
}

/**
 * The account, organization and source WorkOS connection a ticket binds, read in one lookup
 * before its transaction.
 */
export async function ticketAuthorityTarget(db: UtsDb, ticketHash: Uint8Array) {
  const [row] = await db
    .select({
      accountId: tickets.accountId,
      orgId: tickets.orgId,
      connection: sql<
        string | null
      >`coalesce(${browserSessions.ssoConnectionId}, ${refreshGrants.selectedSsoConnection})`,
      primaryEmail: accounts.primaryEmail,
      status: tickets.status,
      unexpired: sql<boolean>`${tickets.expiresAt} > now()`,
      audience: tickets.audience,
      purpose: tickets.purpose,
      resource: tickets.resource,
    })
    .from(tickets)
    .leftJoin(browserSessions, eq(browserSessions.id, tickets.webSessionId))
    .leftJoin(refreshGrants, eq(refreshGrants.id, tickets.grantId))
    .innerJoin(accounts, eq(accounts.id, tickets.accountId))
    .where(eq(tickets.ticketHash, bytes(ticketHash)));
  return row ?? null;
}

/**
 * The account, organization and parent browser-session WorkOS connection a preview session
 * binds, read in one lookup before its transaction. `sessionId` distinguishes a missing parent
 * browser session (null) from a parent whose SSO connection is null.
 */
export async function previewSessionAuthorityTarget(db: UtsDb, credentialHash: Uint8Array) {
  const [row] = await db
    .select({
      accountId: tickets.accountId,
      orgId: tickets.orgId,
      sessionId: browserSessions.id,
      connection: browserSessions.ssoConnectionId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(previewSessions)
    .innerJoin(tickets, eq(tickets.ticketHash, previewSessions.ticketHash))
    .leftJoin(browserSessions, eq(browserSessions.id, tickets.webSessionId))
    .innerJoin(accounts, eq(accounts.id, tickets.accountId))
    .where(eq(previewSessions.credentialHash, bytes(credentialHash)));
  return row ?? null;
}

/** The WorkOS connection a worktree grant's browser session carries. */
export async function worktreeSessionConnection(db: UtsDb, grantId: string) {
  const [row] = await db
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(worktreeRuntimeGrants)
    .innerJoin(browserSessions, eq(browserSessions.id, worktreeRuntimeGrants.browserSessionId))
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(eq(worktreeRuntimeGrants.id, grantId));
  return row ?? null;
}

/** The WorkOS connection a sidebar grant's browser session carries. */
export async function sidebarSessionConnection(db: UtsDb, grantId: string) {
  const [row] = await db
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(workspaceSidebarGrants)
    .innerJoin(browserSessions, eq(browserSessions.id, workspaceSidebarGrants.browserSessionId))
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(eq(workspaceSidebarGrants.id, grantId));
  return row ?? null;
}

/** The account and organization a first-party refresh grant binds, by its id. */
export async function grantBinding(db: UtsDb, grantId: string): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: refreshGrants.accountId,
      orgId: refreshGrants.orgId,
      scopes: refreshGrants.allowedScopes,
      ssoConnectionId: refreshGrants.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
      ssoOrganizationId: refreshGrants.selectedSsoOrganization,
      grantId: refreshGrants.id,
    })
    .from(refreshGrants)
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(eq(refreshGrants.id, grantId));
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
        ssoOrganizationId: row.ssoOrganizationId,
        grantId: row.grantId,
      };
}

/** The account and organization a first-party refresh token binds. */
export async function grantBindingByToken(
  db: UtsDb,
  tokenHash: Uint8Array
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: refreshGrants.accountId,
      orgId: refreshGrants.orgId,
      scopes: refreshGrants.allowedScopes,
      ssoConnectionId: refreshGrants.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
      ssoOrganizationId: refreshGrants.selectedSsoOrganization,
      grantId: refreshGrants.id,
    })
    .from(refreshGrants)
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(sql`${refreshGrants.tokenHash} = ${bytes(tokenHash)}`);
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
        ssoOrganizationId: row.ssoOrganizationId,
        grantId: row.grantId,
      };
}

/** The account and organization a third-party refresh token's family binds, by its id. */
export async function thirdPartyFamilyBinding(
  db: UtsDb,
  familyId: string
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: thirdPartyGrantFamilies.accountId,
      orgId: thirdPartyGrantFamilies.orgId,
      scopes: thirdPartyGrantFamilies.scopes,
      ssoConnectionId: thirdPartyGrantFamilies.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
      ssoOrganizationId: thirdPartyGrantFamilies.selectedSsoOrganization,
      grantId: thirdPartyGrantFamilies.id,
    })
    .from(thirdPartyGrantFamilies)
    .innerJoin(accounts, eq(accounts.id, thirdPartyGrantFamilies.accountId))
    .where(eq(thirdPartyGrantFamilies.id, familyId));
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
        ssoOrganizationId: row.ssoOrganizationId,
        grantId: row.grantId,
      };
}

/** The account and organization a third-party refresh token's family binds. */
export async function thirdPartyBindingByToken(
  db: UtsDb,
  tokenHash: Uint8Array
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: thirdPartyGrantFamilies.accountId,
      orgId: thirdPartyGrantFamilies.orgId,
      scopes: thirdPartyGrantFamilies.scopes,
      ssoConnectionId: thirdPartyGrantFamilies.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
      serviceAccountId: thirdPartyGrantFamilies.serviceAccountId,
      ssoOrganizationId: thirdPartyGrantFamilies.selectedSsoOrganization,
      grantId: thirdPartyGrantFamilies.id,
    })
    .from(thirdPartyRefreshTokens)
    .innerJoin(
      thirdPartyGrantFamilies,
      eq(thirdPartyGrantFamilies.id, thirdPartyRefreshTokens.familyId)
    )
    .innerJoin(accounts, eq(accounts.id, thirdPartyGrantFamilies.accountId))
    .where(sql`${thirdPartyRefreshTokens.tokenHash} = ${bytes(tokenHash)}`);
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
        serviceAccountId: row.serviceAccountId,
        ssoOrganizationId: row.ssoOrganizationId,
        grantId: row.grantId,
      };
}

/** The account, organization and terminal state a sandbox grant binds before its transaction. */
export type SandboxGrantBinding = OrgBinding & {
  status: 'active' | 'ended';
  expired: boolean;
  allowedScopes: string[];
};

/** The account, organization and terminal state a sandbox grant binds. */
export async function sandboxGrantBinding(
  db: UtsDb,
  grantId: string
): Promise<SandboxGrantBinding | null> {
  const [row] = await db
    .select({
      accountId: sandboxGrants.accountId,
      orgId: sandboxGrants.orgId,
      status: sandboxGrants.status,
      expired: sql<boolean>`${sandboxGrants.expiresAt} <= clock_timestamp()`,
      allowedScopes: sandboxGrants.allowedScopes,
    })
    .from(sandboxGrants)
    .where(eq(sandboxGrants.id, grantId));
  return row ?? null;
}

/** The account and organization the sandbox grant of one session binds. */
export async function sandboxSessionBinding(
  db: UtsDb,
  sessionId: string
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({ accountId: sandboxGrants.accountId, orgId: sandboxGrants.orgId })
    .from(sandboxGrants)
    .where(eq(sandboxGrants.sandboxSessionId, sessionId));
  return row ?? null;
}

/** The account and organization a workflow grant binds. */
export async function workflowGrantBinding(db: UtsDb, grantId: string): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: workflowGrants.accountId,
      orgId: workflowGrants.orgId,
      ssoConnectionId: effectiveSsoBinding(workflowGrants).ssoConnectionId,
      primaryEmail: accounts.primaryEmail,
    })
    .from(workflowGrants)
    .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
    .innerJoin(accounts, eq(accounts.id, workflowGrants.accountId))
    .where(eq(workflowGrants.id, grantId.toLowerCase()));
  return row ?? null;
}

/** The bindings of several workflow grants, read in one lookup keyed by lowercased grant id. */
export async function workflowGrantBindings(
  db: UtsDb,
  grantIds: readonly string[]
): Promise<Map<string, OrgBinding>> {
  const ids = [...new Set(grantIds.map(grantId => grantId.toLowerCase()))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: workflowGrants.id,
      accountId: workflowGrants.accountId,
      orgId: workflowGrants.orgId,
      ssoConnectionId: effectiveSsoBinding(workflowGrants).ssoConnectionId,
    })
    .from(workflowGrants)
    .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
    .where(inArray(workflowGrants.id, ids));
  return new Map(
    rows.map(row => [
      row.id.toLowerCase(),
      {
        accountId: row.accountId,
        orgId: row.orgId,
        ssoConnectionId: row.ssoConnectionId,
      },
    ])
  );
}

/**
 * The account and organization a Session Ingest runtime parent binds, read only when the
 * supplied tuple names that live parent: probing an unknown or mismatched parent id must
 * not be distinguishable by the outbound authority read this binding gates.
 */
export async function runtimeParentBinding(
  db: UtsDb,
  input: {
    parentId: string;
    environment: string;
    rootSessionId: string;
    orgId: string | null;
  }
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: sessionIngestRuntimeParents.accountId,
      orgId: sessionIngestRuntimeParents.orgId,
    })
    .from(sessionIngestRuntimeParents)
    .where(
      and(
        eq(sessionIngestRuntimeParents.id, input.parentId),
        eq(sessionIngestRuntimeParents.environment, input.environment),
        eq(sessionIngestRuntimeParents.rootSessionId, input.rootSessionId),
        sql`${sessionIngestRuntimeParents.orgId} is not distinct from ${input.orgId}::uuid`,
        sql`${sessionIngestRuntimeParents.endedAt} is null`,
        sql`${sessionIngestRuntimeParents.expiresAt} > clock_timestamp()`
      )
    );
  return row ?? null;
}

/** The grant a bot-runtime lease names, with its automation source when it has one. */
export async function botLeaseGrant(
  db: UtsDb,
  environment: string,
  id: string
): Promise<{ grantId: string; automationSource: unknown } | null> {
  const [row] = await db
    .select({
      grantId: botRuntimeDelegations.workGrantId,
      automationSource: botRuntimeDelegations.automationSource,
    })
    .from(botRuntimeDelegations)
    .where(
      sql`${botRuntimeDelegations.id} = ${id}::uuid and ${botRuntimeDelegations.environment} = ${environment}`
    );
  return row ?? null;
}

/** The account and organization a runtime delegation's grant binds. */
export async function runtimeDelegationBinding(db: UtsDb, id: string): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: runtimeDelegations.accountId,
      orgId: runtimeDelegations.orgId,
      scopes: refreshGrants.allowedScopes,
      ssoConnectionId: refreshGrants.selectedSsoConnection,
      primaryEmail: accounts.primaryEmail,
    })
    .from(runtimeDelegations)
    .leftJoin(refreshGrants, eq(refreshGrants.id, runtimeDelegations.grantId))
    .leftJoin(accounts, eq(accounts.id, runtimeDelegations.accountId))
    .where(eq(runtimeDelegations.id, id));
  return row === undefined
    ? null
    : {
        accountId: row.accountId,
        orgId: row.orgId,
        requireSsoAuthority: requiresSelectedOrgProof(row.scopes ?? []),
        ssoConnectionId: row.ssoConnectionId,
        primaryEmail: row.primaryEmail,
      };
}

/**
 * The grants one work source check walks: the grant itself and, when it derives from another, that
 * parent. Both authorities are read before the transaction opens; a deeper chain refuses rather
 * than reading an authority no pre-read covered.
 */
export async function workSourceChain(db: UtsDb, grantId: string) {
  const [row] = await db
    .select({
      accountId: workflowGrants.accountId,
      orgId: workflowGrants.orgId,
      ssoConnectionId: effectiveSsoBinding(workflowGrants).ssoConnectionId,
      primaryEmail: accounts.primaryEmail,
      parentAccountId: parentGrant.accountId,
      parentOrgId: parentGrant.orgId,
      parentSsoConnectionId: sql<
        string | null
      >`COALESCE(${parentWorkSource.ssoConnectionId}, ${parentGrant.ssoConnectionId})`,
      parentPrimaryEmail: parentAccounts.primaryEmail,
    })
    .from(workflowGrants)
    .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
    .innerJoin(accounts, eq(accounts.id, workflowGrants.accountId))
    .leftJoin(parentGrant, eq(parentGrant.id, workSources.parentGrantId))
    .leftJoin(parentWorkSource, eq(parentWorkSource.grantId, parentGrant.id))
    .leftJoin(parentAccounts, eq(parentAccounts.id, parentGrant.accountId))
    .where(eq(workflowGrants.id, grantId.toLowerCase()));
  if (row === undefined) return [];
  const self = {
    accountId: row.accountId,
    orgId: row.orgId,
    ssoConnectionId: row.ssoConnectionId,
    primaryEmail: row.primaryEmail,
  };
  return row.parentAccountId === null
    ? [self]
    : [
        self,
        {
          accountId: row.parentAccountId,
          orgId: row.parentOrgId,
          ssoConnectionId: row.parentSsoConnectionId,
          primaryEmail: row.parentPrimaryEmail,
        },
      ];
}

export type WorkSourceExchangeBinding = {
  accountId: string;
  orgId: string | null;
  ssoConnectionId: string | null;
  primaryEmail: string | null;
};

export type WorkSourceExchangeGrant = {
  orgId: string | null;
  principal: string;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

export type WorkSourceExchangeCandidate = {
  source: WorkSourceExchangeGrant & { parentGrantId: string | null; root: string | null };
  parent: WorkSourceExchangeGrant | null;
  chain: WorkSourceExchangeBinding[];
};

type WorkSourceExchangeRule = {
  purpose: string;
  source: string;
  subjectAudience: string;
  principal: string;
  targetScope: string;
};

/**
 * The matching child and parent exchange rows and their authority bindings, read in one
 * auto-commit query before any authority call, external callback or transaction. A missing,
 * revoked or mismatched grant answers null so the exchange fails fast with `invalid_grant`.
 */
export async function workSourceExchangeCandidate(
  db: UtsDb,
  input: {
    environment: string;
    grantId: string;
    actor: string;
    target: string;
    rule: WorkSourceExchangeRule;
  }
): Promise<WorkSourceExchangeCandidate | null> {
  const { environment, grantId, actor, target, rule } = input;
  const grant = workflowGrants;
  const source = workSources;
  const parentMatches = and(
    eq(parentGrant.requestingWorkload, actor),
    eq(parentGrant.status, 'active'),
    eq(parentGrant.purpose, rule.purpose),
    eq(parentWorkSource.kind, 'root'),
    eq(parentWorkSource.environment, environment),
    sql`${rule.targetScope} = any(${parentGrant.allowedScopes})`,
    eq(parentAccounts.status, 'active'),
    sql`(${parentAccounts.revokedBefore} is null or ${parentAccounts.revokedBefore} < ${parentGrant.createdAt})`,
    sql`not exists (select 1 from ${revocations}
      where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${parentGrant.accountId}
        and ${revocations.revokedBefore} >= ${parentGrant.createdAt})`
  );
  const [row] = await db
    .select({
      accountId: grant.accountId,
      orgId: grant.orgId,
      principal: source.principal,
      parentGrantId: source.parentGrantId,
      root: parentWorkSource.target,
      ...effectiveSsoBinding(grant),
      primaryEmail: accounts.primaryEmail,
      parentAccountId: parentGrant.accountId,
      parentOrgId: parentGrant.orgId,
      parentPrincipal: parentWorkSource.principal,
      parentSsoConnectionId: sql<
        string | null
      >`COALESCE(${parentWorkSource.ssoConnectionId}, ${parentGrant.ssoConnectionId})`,
      parentSsoOrganizationId: sql<
        string | null
      >`COALESCE(${parentWorkSource.ssoOrganizationId}, ${parentGrant.ssoOrganizationId})`,
      parentPrimaryEmail: parentAccounts.primaryEmail,
    })
    .from(grant)
    .innerJoin(source, eq(source.grantId, grant.id))
    .innerJoin(accounts, eq(accounts.id, grant.accountId))
    .leftJoin(parentGrant, eq(parentGrant.id, source.parentGrantId))
    .leftJoin(parentWorkSource, eq(parentWorkSource.grantId, parentGrant.id))
    .leftJoin(parentAccounts, eq(parentAccounts.id, parentGrant.accountId))
    .where(
      and(
        eq(grant.id, grantId.toLowerCase()),
        eq(grant.requestingWorkload, actor),
        eq(grant.status, 'active'),
        eq(source.environment, environment),
        eq(grant.purpose, rule.purpose),
        eq(source.kind, rule.source),
        eq(source.audience, rule.subjectAudience),
        eq(source.target, target),
        eq(source.principal, rule.principal),
        sql`${source.kind} <> 'root'`,
        sql`(${grant.purpose} not in ('security-auto-analysis', 'code-review') or ${source.parentGrantId} is not null)`,
        sql`${rule.targetScope} = any(${grant.allowedScopes})`,
        eq(accounts.status, 'active'),
        sql`(${accounts.revokedBefore} is null or ${accounts.revokedBefore} < ${grant.createdAt})`,
        sql`not exists (select 1 from ${revocations}
          where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${grant.accountId}
            and ${revocations.revokedBefore} >= ${grant.createdAt})`,
        or(isNull(source.parentGrantId), parentMatches)
      )
    );
  if (row === undefined) return null;
  const chain: WorkSourceExchangeBinding[] = [
    {
      accountId: row.accountId,
      orgId: row.orgId,
      ssoConnectionId: row.ssoConnectionId,
      primaryEmail: row.primaryEmail,
    },
  ];
  const sourceGrant: WorkSourceExchangeGrant = {
    orgId: row.orgId,
    principal: row.principal,
    ssoConnectionId: row.ssoConnectionId,
    ssoOrganizationId: row.ssoOrganizationId,
  };
  if (row.parentGrantId === null) {
    return {
      source: { ...sourceGrant, parentGrantId: null, root: null },
      parent: null,
      chain,
    };
  }
  if (row.parentAccountId === null || row.parentPrincipal === null || row.root === null) {
    return null;
  }
  chain.push({
    accountId: row.parentAccountId,
    orgId: row.parentOrgId,
    ssoConnectionId: row.parentSsoConnectionId,
    primaryEmail: row.parentPrimaryEmail,
  });
  return {
    source: { ...sourceGrant, parentGrantId: row.parentGrantId, root: row.root },
    parent: {
      orgId: row.parentOrgId,
      principal: row.parentPrincipal,
      ssoConnectionId: row.parentSsoConnectionId,
      ssoOrganizationId: row.parentSsoOrganizationId,
    },
    chain,
  };
}

/** The primary address of an account, read before the transaction that settles its mailbox. */
export async function accountEmail(db: UtsDb, accountId: string): Promise<string | null> {
  const [row] = await db
    .select({ email: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  return row?.email ?? null;
}

/** The identity and WorkOS connection a browser-session token names before its transaction. */
export async function sessionAuthorityTarget(db: UtsDb, tokenHash: Uint8Array) {
  const [row] = await db
    .select({
      accountId: browserSessions.accountId,
      connection: browserSessions.ssoConnectionId,
    })
    .from(browserSessions)
    .where(
      and(eq(browserSessions.tokenHash, bytes(tokenHash)), eq(browserSessions.status, 'active'))
    );
  return row ?? null;
}

/**
 * The account and organization a live `/device` page or decision can act on: a live browser
 * session, a pending code inside its lifetime, and neither wrong-code limit spent. A null answer
 * means the statement decides a terminal outcome (`no_session`, `unknown_code`,
 * `too_many_attempts`), so no live Web authority read is needed for it.
 */
export async function deviceCodeAuthorityTarget(
  db: UtsDb,
  input: { userCodeHash: Uint8Array; sessionTokenHash: Uint8Array; clientIp: string | null }
): Promise<{ accountId: string; orgId: string | null } | null> {
  const session = browserSessions;
  const [row] = await db
    .select({ accountId: session.accountId, orgId: deviceCodes.orgId })
    .from(deviceCodes)
    .innerJoin(
      session,
      and(
        eq(session.tokenHash, bytes(input.sessionTokenHash)),
        eq(session.status, 'active'),
        sql`now() < least(${session.expiresAt}, ${session.idleExpiresAt})`
      )
    )
    .innerJoin(accounts, and(eq(accounts.id, session.accountId), eq(accounts.status, 'active')))
    .where(
      and(
        eq(deviceCodes.userCodeHash, bytes(input.userCodeHash)),
        eq(deviceCodes.status, 'pending'),
        gt(deviceCodes.expiresAt, sql`now()`),
        sql`not exists (select 1 from uts.account_user_code_failures as f
          where f.account_id = ${session.accountId} and f.failures >= ${ACCOUNT_USER_CODE_MAX_FAILURES}
            and f.window_started_at > ${RATE_HOUR_AGO})`,
        input.clientIp === null
          ? undefined
          : sql`not exists (select 1 from uts.network_user_code_failures as n
              where n.client_network = ${clientNetwork(input.clientIp)} and n.failures >= ${NETWORK_USER_CODE_MAX_FAILURES}
                and n.window_started_at > ${RATE_HOUR_AGO})`
      )
    );
  return row ?? null;
}

/**
 * The account and organization a device code binds: the account on the code's own row for a
 * first-party grant, or the third-party family's account and organization once its approval
 * created one. Only a live approved or consumed code of this client can mint or retry, so a
 * denied, expired or pending code reads no authority.
 */
export async function deviceFamilyBinding(
  db: UtsDb,
  deviceCodeHash: Uint8Array,
  clientId: string
): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: sql<
        string | null
      >`coalesce(${thirdPartyGrantFamilies.accountId}, ${deviceCodes.accountId})`,
      orgId: sql<string | null>`coalesce(${thirdPartyGrantFamilies.orgId}, ${deviceCodes.orgId})`,
      scopes: sql<string[]>`coalesce(${thirdPartyGrantFamilies.scopes}, ${deviceCodes.scopes})`,
      ssoConnectionId: sql<
        string | null
      >`coalesce(${thirdPartyGrantFamilies.selectedSsoConnection}, ${deviceCodes.selectedSsoConnection})`,
      primaryEmail: accounts.primaryEmail,
    })
    .from(deviceCodes)
    .leftJoin(thirdPartyGrantFamilies, eq(thirdPartyGrantFamilies.id, deviceCodes.id))
    .leftJoin(
      accounts,
      sql`${accounts.id} = coalesce(${thirdPartyGrantFamilies.accountId}, ${deviceCodes.accountId})`
    )
    .where(
      and(
        eq(deviceCodes.deviceCodeHash, bytes(deviceCodeHash)),
        eq(deviceCodes.clientId, clientId),
        gt(deviceCodes.expiresAt, sql`now()`),
        sql`${deviceCodes.status} in ('approved'::uts.device_code_status, 'consumed'::uts.device_code_status)`
      )
    );
  if (row === undefined || row.accountId === null) return null;
  return {
    accountId: row.accountId,
    orgId: row.orgId,
    requireSsoAuthority: requiresSelectedOrgProof(row.scopes),
    ssoConnectionId: row.ssoConnectionId,
    primaryEmail: row.primaryEmail,
  };
}

export type DiscordStreamAuthorityTarget = {
  runId: string;
  grantId: string;
  subject: string;
  organizationId: string | null;
  purpose: string;
  scope: string;
  target: string;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
};

export type DiscordStreamIssueTarget = DiscordStreamAuthorityTarget & {
  payerId: string;
  payerOrg: string | null;
};

/**
 * The immutable run and work-source target a Discord stream reference or live ticket names, read
 * in one unlocked lookup before its transaction. A missing, revoked, expired, consumed or
 * superseded stream answers null here, so it never triggers an authority read or a transaction.
 */
export function readDiscordStreamTarget(
  db: UtsDb,
  environment: string,
  input: { reference: string }
): Promise<DiscordStreamIssueTarget | null>;
export function readDiscordStreamTarget(
  db: UtsDb,
  environment: string,
  input: { ticketHash: Uint8Array; runId: string }
): Promise<DiscordStreamAuthorityTarget | null>;
export async function readDiscordStreamTarget(
  db: UtsDb,
  environment: string,
  input: { reference: string } | { ticketHash: Uint8Array; runId: string }
): Promise<DiscordStreamIssueTarget | DiscordStreamAuthorityTarget | null> {
  const predicates = botRuntimeLeasePredicates(db, environment, 'discord-bot');
  if ('reference' in input) {
    const [row] = await db
      .select({
        ...botRuntimeLeaseColumns,
        runId: discordRunStreams.runId,
        payerId: discordRunStreams.payerId,
        payerOrg: discordRunStreams.payerOrg,
      })
      .from(discordRunStreams)
      .innerJoin(botRuntimeLeaseTable, eq(botRuntimeLeaseTable.id, discordRunStreams.runId))
      .innerJoin(
        botRuntimePepperTable,
        and(
          eq(botRuntimePepperTable.environment, environment),
          eq(botRuntimePepperTable.generation, botRuntimeLeaseTable.pepperGeneration)
        )
      )
      .innerJoin(
        botRuntimeGrantTable,
        eq(botRuntimeGrantTable.id, botRuntimeLeaseTable.workGrantId)
      )
      .innerJoin(workSources, eq(workSources.grantId, botRuntimeGrantTable.id))
      .innerJoin(accounts, eq(accounts.id, botRuntimeGrantTable.accountId))
      .where(
        and(
          eq(discordRunStreams.reference, input.reference),
          sql`${discordRunStreams.payerId} = ${botRuntimeGrantTable.accountId}`,
          sql`${discordRunStreams.payerOrg} is not distinct from ${botRuntimeGrantTable.orgId}`,
          ...predicates
        )
      );
    return row ?? null;
  }
  const [row] = await db
    .select({ ...botRuntimeLeaseColumns, runId: discordRunStreamTickets.runId })
    .from(discordRunStreamTickets)
    .innerJoin(botRuntimeLeaseTable, eq(botRuntimeLeaseTable.id, discordRunStreamTickets.runId))
    .innerJoin(
      botRuntimePepperTable,
      and(
        eq(botRuntimePepperTable.environment, environment),
        eq(botRuntimePepperTable.generation, botRuntimeLeaseTable.pepperGeneration)
      )
    )
    .innerJoin(botRuntimeGrantTable, eq(botRuntimeGrantTable.id, botRuntimeLeaseTable.workGrantId))
    .innerJoin(workSources, eq(workSources.grantId, botRuntimeGrantTable.id))
    .innerJoin(accounts, eq(accounts.id, botRuntimeGrantTable.accountId))
    .where(
      and(
        eq(discordRunStreamTickets.ticketHash, bytes(input.ticketHash)),
        sql`${discordRunStreamTickets.runId} = ${input.runId}::uuid`,
        isNull(discordRunStreamTickets.consumedAt),
        isNull(discordRunStreamTickets.supersededAt),
        gt(discordRunStreamTickets.expiresAt, sql`clock_timestamp()`),
        ...predicates
      )
    );
  return row ?? null;
}

/** The account and organization a bot-runtime run's work grant binds. */
export async function botRunBinding(db: UtsDb, runId: string): Promise<OrgBinding | null> {
  const [row] = await db
    .select({
      accountId: workflowGrants.accountId,
      orgId: workflowGrants.orgId,
      ssoConnectionId: effectiveSsoBinding(workflowGrants).ssoConnectionId,
    })
    .from(botRuntimeDelegations)
    .innerJoin(workflowGrants, eq(workflowGrants.id, botRuntimeDelegations.workGrantId))
    .leftJoin(workSources, eq(workSources.grantId, workflowGrants.id))
    .where(sql`${botRuntimeDelegations.id} = ${runId}::uuid`);
  return row ?? null;
}
