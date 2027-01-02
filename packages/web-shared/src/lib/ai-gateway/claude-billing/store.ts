import 'server-only';
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { type AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  canManageOrganization,
  ORGANIZATION_MANAGE_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import {
  byok_api_keys,
  claude_billing_connection_grants,
  claude_billing_connections,
  type ClaudeBillingConnectionRow,
} from '@kilocode/db/schema';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  claudeBillingOwnerMatches,
  type ClaudeBillingOwner,
  type ClaudeBillingOwnerColumns,
} from './owner';
import { specificRefusalCodesFor } from './refusal';
import { classifyConnectionConnectorColumns, type ConnectionConnector } from '../connector';
import {
  claudeBillingByokEligibilityOwnerKey,
  invalidateAllClaudeBillingByokEligibility,
  invalidateClaudeBillingByokEligibility,
} from './byok-eligibility-cache';
import {
  claudeBillingPayerStateOwnerKey,
  invalidateAllClaudeBillingPayerState,
  invalidateClaudeBillingPayerState,
  readClaudeBillingPayerStateCache,
  refreshClaudeBillingPayerStateCacheTag,
} from './payer-state-cache';
import {
  claudeBillingPayerStateInvalidationTagOwnerMarker,
  claudeBillingPayerStateInvalidationTagWithOwnerMarker,
  publishAllClaudeBillingPayerStateInvalidation,
  publishClaudeBillingPayerStateInvalidation,
  scheduleAllClaudeBillingPayerStateInvalidation,
  scheduleClaudeBillingPayerStateInvalidation,
} from './payer-state-invalidation';

export type { ClaudeBillingOwner } from './owner';

export type ClaudeBillingOwnerInput = {
  organizationId?: string;
};

export type ClaudeBillingShareableLink = {
  payerId: string;
  source: ClaudeBillingOwnerInput;
  label: string;
  connectedAt: string | null;
};

export type ClaudeBillingScopeSharing = {
  shareableLinks: ClaudeBillingShareableLink[];
  sharedWith: string[];
};

export type UnreferencedClaudeBillingPayer = {
  id: string;
  userProfileId: string;
};

/**
 * The columns of a row that belongs to an owner: a personal owner names only the
 * person column, an organization owner only the organization column.
 */
function claudeBillingOwnerColumnsWhere(
  kiloUserId: AnyPgColumn,
  organizationId: AnyPgColumn,
  owner: ClaudeBillingOwner
) {
  switch (owner.kind) {
    case 'personal':
      return and(eq(kiloUserId, owner.kiloUserId), isNull(organizationId));
    case 'organization':
      return and(eq(organizationId, owner.organizationId), isNull(kiloUserId));
  }
}

export function claudeBillingOwnerWhere(owner: ClaudeBillingOwner) {
  return claudeBillingOwnerColumnsWhere(
    claude_billing_connections.kilo_user_id,
    claude_billing_connections.organization_id,
    owner
  );
}

/** Rows the caller may see: their own rows, plus the organization rows of the allowed organizations. */
function claudeBillingVisibleWhere(
  kiloUserId: AnyPgColumn,
  organizationId: AnyPgColumn,
  userId: string,
  organizationIds: string[]
) {
  const ownRows = eq(kiloUserId, userId);
  if (organizationIds.length === 0) return ownRows;
  return or(ownRows, and(isNull(kiloUserId), inArray(organizationId, organizationIds)));
}

/** Stable identity for per-owner locks. */
export function claudeBillingOwnerKey(owner: ClaudeBillingOwner): string {
  switch (owner.kind) {
    case 'personal':
      return `user:${owner.kiloUserId}`;
    case 'organization':
      return `org:${owner.organizationId}`;
  }
}

export async function getClaudeBillingConnection(
  owner: ClaudeBillingOwner,
  fromDb: DrizzleConnection = db
): Promise<ClaudeBillingConnectionRow | null> {
  const [row] = await fromDb
    .select()
    .from(claude_billing_connections)
    .where(claudeBillingOwnerWhere(owner))
    .orderBy(
      sql`${claude_billing_connections.status} = ${ClaudeBillingConnectionStatus.Removed}`,
      asc(claude_billing_connections.created_at)
    )
    .limit(1);
  return row ?? null;
}

export function claudeBillingGrantOwnerWhere(owner: ClaudeBillingOwner) {
  return claudeBillingOwnerColumnsWhere(
    claude_billing_connection_grants.kilo_user_id,
    claude_billing_connection_grants.organization_id,
    owner
  );
}

/**
 * The grants that still give their payer to a scope Kilo offers: active, and
 * naming a person or an organization but not both. Only the retired member
 * scope named both, so such a grant holds no payer and never keeps a row or an
 * Anthropic profile alive.
 */
export function liveClaudeBillingGrantWhere() {
  return and(
    isNull(claude_billing_connection_grants.removed_at),
    or(
      isNull(claude_billing_connection_grants.kilo_user_id),
      isNull(claude_billing_connection_grants.organization_id)
    )
  );
}

/**
 * The oldest live grant on this payer becomes its next owner.
 */
async function selectNextActiveGrant(
  onDb: DrizzleConnection,
  payerConnectionId: string,
  excludeOwner: ClaudeBillingOwner | null = null
): Promise<ClaudeBillingOwnerColumns | null> {
  const excludeWhere = excludeOwner ? claudeBillingGrantOwnerWhere(excludeOwner) : undefined;
  const [grant] = await onDb
    .select({
      kilo_user_id: claude_billing_connection_grants.kilo_user_id,
      organization_id: claude_billing_connection_grants.organization_id,
    })
    .from(claude_billing_connection_grants)
    .where(
      and(
        eq(claude_billing_connection_grants.payer_connection_id, payerConnectionId),
        liveClaudeBillingGrantWhere(),
        ...(excludeWhere ? [not(excludeWhere)] : [])
      )
    )
    .orderBy(
      asc(claude_billing_connection_grants.created_at),
      asc(claude_billing_connection_grants.id)
    )
    .limit(1);
  return grant ?? null;
}

function ownerColumns(owner: ClaudeBillingOwner): ClaudeBillingOwnerColumns {
  return {
    kilo_user_id: owner.kind === 'organization' ? null : owner.kiloUserId,
    organization_id: owner.kind === 'personal' ? null : owner.organizationId.toLowerCase(),
  };
}

export async function activateClaudeBillingGrant(
  owner: ClaudeBillingOwner,
  payerConnectionId: string,
  createdBy: string,
  onDb: DrizzleConnection = db
): Promise<void> {
  await onDb
    .insert(claude_billing_connection_grants)
    .values({
      payer_connection_id: payerConnectionId,
      ...ownerColumns(owner),
      created_by: createdBy,
    })
    .onConflictDoUpdate({
      target:
        owner.kind === 'personal'
          ? claude_billing_connection_grants.kilo_user_id
          : claude_billing_connection_grants.organization_id,
      targetWhere:
        owner.kind === 'personal'
          ? isNull(claude_billing_connection_grants.organization_id)
          : and(
              isNotNull(claude_billing_connection_grants.organization_id),
              isNull(claude_billing_connection_grants.kilo_user_id)
            ),
      set: { payer_connection_id: payerConnectionId, created_by: createdBy, removed_at: null },
    });
  invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
  invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
}

/**
 * A payer row a scope holds through a grant: the row exactly as stored, and the
 * scope grant that gives it to this owner. `connection.created_by` therefore
 * still names the person who linked the payer at Anthropic, while
 * `grant.created_by` names who wrote the grant.
 */
export type ClaudeBillingGrantedConnection = {
  connection: ClaudeBillingConnectionRow;
  grant: ClaudeBillingOwnerColumns & { created_by: string };
  /**
   * The connector status projected in the same query for an organization owner.
   * Personal owners omit it; a connection read without projection also leaves it
   * undefined so routing can fall back to resolving the connector.
   */
  connector?: ConnectionConnector;
};

/**
 * A lazily invoked loader of the owner's granted Claude billing connection.
 * Callers that make several independent eligibility reads for one request pass
 * a shared loader so the connection query runs once.
 */
export type GrantedClaudeBillingConnectionLoader = (
  owner: ClaudeBillingOwner
) => Promise<ClaudeBillingGrantedConnection | null>;

/**
 * The payer row as the scope that holds it sees it: the grant's owner columns and
 * grant audit column in place of the row's own. Use `connection` instead when the
 * row's own columns are what a decision needs, such as who linked it at Anthropic.
 */
export function claudeBillingEffectiveConnection(
  granted: ClaudeBillingGrantedConnection
): ClaudeBillingConnectionRow {
  return {
    ...granted.connection,
    kilo_user_id: granted.grant.kilo_user_id,
    organization_id: granted.grant.organization_id,
    created_by: granted.grant.created_by,
  };
}

/**
 * Resolves an active payer grant. A payer without any grants belongs to a
 * release that predates grant persistence and remains available to its initial
 * owner until a sharing or removal operation persists the initial grant.
 */
export async function getGrantedClaudeBillingConnection(
  owner: ClaudeBillingOwner,
  fromDb: DrizzleConnection = db
): Promise<ClaudeBillingGrantedConnection | null> {
  const organizationOwner = owner.kind === 'organization';
  const connectorColumns = organizationOwner
    ? sql`,
        connector_user.id AS connector_id,
        connector_user.google_user_email AS connector_google_user_email,
        connector_user.blocked_reason AS connector_blocked_reason`
    : sql``;
  const activeGrantConnectorJoin = organizationOwner
    ? sql`LEFT JOIN kilocode_users AS connector_user
        ON connector_user.id = claude_billing_connections.created_by`
    : sql``;
  const initialConnectionConnectorJoin = organizationOwner
    ? sql`LEFT JOIN kilocode_users AS connector_user
        ON connector_user.id = claude_billing_connections.created_by`
    : sql``;
  const initialConnectorColumns = organizationOwner
    ? sql`,
        initial_connection.connector_id,
        initial_connection.connector_google_user_email,
        initial_connection.connector_blocked_reason`
    : sql``;
  const result = await fromDb.execute(sql`
    WITH active_grant AS MATERIALIZED (
      SELECT
        claude_billing_connections.id,
        claude_billing_connections.kilo_user_id,
        claude_billing_connections.organization_id,
        claude_billing_connections.user_profile_id,
        claude_billing_connections.connection_id,
        claude_billing_connections.status,
        claude_billing_connections.last_refusal_code,
        claude_billing_connections.last_refusal_at::text AS last_refusal_at,
        claude_billing_connections.connected_at::text AS connected_at,
        claude_billing_connections.created_at::text AS created_at,
        claude_billing_connections.updated_at::text AS updated_at,
        claude_billing_connections.created_by,
        claude_billing_connection_grants.kilo_user_id AS grant_kilo_user_id,
        claude_billing_connection_grants.organization_id AS grant_organization_id,
        claude_billing_connection_grants.created_by AS grant_created_by${connectorColumns}
      FROM claude_billing_connection_grants
      INNER JOIN claude_billing_connections
        ON claude_billing_connection_grants.payer_connection_id = claude_billing_connections.id
      ${activeGrantConnectorJoin}
      WHERE ${and(
        claudeBillingGrantOwnerWhere(owner),
        isNull(claude_billing_connection_grants.removed_at)
      )}
      LIMIT 1
    ),
    initial_connection AS (
      SELECT
        claude_billing_connections.id,
        claude_billing_connections.kilo_user_id,
        claude_billing_connections.organization_id,
        claude_billing_connections.user_profile_id,
        claude_billing_connections.connection_id,
        claude_billing_connections.status,
        claude_billing_connections.last_refusal_code,
        claude_billing_connections.last_refusal_at::text AS last_refusal_at,
        claude_billing_connections.connected_at::text AS connected_at,
        claude_billing_connections.created_at::text AS created_at,
        claude_billing_connections.updated_at::text AS updated_at,
        claude_billing_connections.created_by${connectorColumns}
      FROM claude_billing_connections
      ${initialConnectionConnectorJoin}
      WHERE ${claudeBillingOwnerWhere(owner)}
      ORDER BY
        CASE WHEN claude_billing_connections.status = ${ClaudeBillingConnectionStatus.Removed} THEN 1 ELSE 0 END,
        claude_billing_connections.created_at ASC
      LIMIT 1
    )
    SELECT active_grant.*
    FROM active_grant
    UNION ALL
    SELECT
      initial_connection.id,
      initial_connection.kilo_user_id,
      initial_connection.organization_id,
      initial_connection.user_profile_id,
      initial_connection.connection_id,
      initial_connection.status,
      initial_connection.last_refusal_code,
      initial_connection.last_refusal_at,
      initial_connection.connected_at,
      initial_connection.created_at,
      initial_connection.updated_at,
      initial_connection.created_by,
      initial_connection.kilo_user_id AS grant_kilo_user_id,
      initial_connection.organization_id AS grant_organization_id,
      initial_connection.created_by AS grant_created_by${initialConnectorColumns}
    FROM initial_connection
    WHERE NOT EXISTS (SELECT 1 FROM active_grant)
      AND NOT EXISTS (
        SELECT 1
        FROM claude_billing_connection_grants
        WHERE claude_billing_connection_grants.payer_connection_id = initial_connection.id
      )
    LIMIT 1
  `);
  const [row] = result.rows;
  if (!row) return null;
  const connector = organizationOwner
    ? classifyConnectionConnectorColumns(row.created_by as string | null, {
        connector_id: (row.connector_id as string | null) ?? null,
        connector_google_user_email: (row.connector_google_user_email as string | null) ?? null,
        connector_blocked_reason: (row.connector_blocked_reason as string | null) ?? null,
      })
    : undefined;
  return {
    connection: {
      id: row.id as string,
      kilo_user_id: (row.kilo_user_id as string | null) ?? null,
      organization_id: (row.organization_id as string | null) ?? null,
      user_profile_id: row.user_profile_id as string,
      connection_id: (row.connection_id as string | null) ?? null,
      status: row.status as ClaudeBillingConnectionStatus,
      last_refusal_code: (row.last_refusal_code as string | null) ?? null,
      last_refusal_at: (row.last_refusal_at as string | null) ?? null,
      connected_at: (row.connected_at as string | null) ?? null,
      created_at: row.created_at as string,
      updated_at: row.updated_at as string,
      created_by: row.created_by as string,
    },
    grant: {
      kilo_user_id: (row.grant_kilo_user_id as string | null) ?? null,
      organization_id: (row.grant_organization_id as string | null) ?? null,
      created_by: row.grant_created_by as string,
    },
    ...(connector ? { connector } : {}),
  };
}

/**
 * The owner a row or grant describes, or null for a row a retired scope wrote:
 * `member` rows name a person and an organization together, and no current
 * owner names both.
 */
function ownerFromColumns(columns: ClaudeBillingOwnerColumns): ClaudeBillingOwner | null {
  if (columns.kilo_user_id && columns.organization_id) return null;
  if (columns.kilo_user_id) return { kind: 'personal', kiloUserId: columns.kilo_user_id };
  if (columns.organization_id) {
    return { kind: 'organization', organizationId: columns.organization_id };
  }
  return null;
}

/**
 * Whether a scope can take a share: it holds no payer row yet, or its row is
 * removed or still pending. Any other status is a live payer, so a share over it
 * would replace a link the scope is using.
 */
function claudeBillingTargetAcceptsShare(status: ClaudeBillingConnectionStatus | null): boolean {
  return (
    status === null ||
    status === ClaudeBillingConnectionStatus.Removed ||
    status === ClaudeBillingConnectionStatus.Pending
  );
}

/**
 * Puts a payer row into the removed state. The columns that retire a row live
 * here, so every path that retires one writes the same set.
 */
async function retireClaudeBillingConnection(
  onDb: DrizzleConnection,
  connectionId: string
): Promise<void> {
  await onDb
    .update(claude_billing_connections)
    .set({
      status: ClaudeBillingConnectionStatus.Removed,
      connection_id: null,
      connected_at: null,
      last_refusal_code: null,
      last_refusal_at: null,
    })
    .where(eq(claude_billing_connections.id, connectionId));
}

/**
 * Writes the owner columns of a payer row and stamps it as changed. Both columns
 * are always written together, so a row never keeps the scope it had.
 */
async function writePayerOwnerColumns(
  onDb: DrizzleConnection,
  connectionId: string,
  columns: ClaudeBillingOwnerColumns
): Promise<void> {
  await onDb
    .update(claude_billing_connections)
    .set({
      kilo_user_id: columns.kilo_user_id,
      organization_id: columns.organization_id,
      updated_at: sql`clock_timestamp()`,
    })
    .where(eq(claude_billing_connections.id, connectionId));
}

async function freeClaudeBillingOwnerColumns(
  owner: ClaudeBillingOwner,
  exceptPayerId: string | null,
  onDb: DrizzleConnection
): Promise<void> {
  const [occupant] = await onDb
    .select()
    .from(claude_billing_connections)
    .where(
      and(
        claudeBillingOwnerWhere(owner),
        ne(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed),
        ...(exceptPayerId ? [ne(claude_billing_connections.id, exceptPayerId)] : [])
      )
    )
    .limit(1);
  if (!occupant) return;
  invalidateAllClaudeBillingByokEligibility();
  invalidateAllClaudeBillingPayerState();

  const otherGrant = await selectNextActiveGrant(onDb, occupant.id, owner);

  if (otherGrant) {
    await writePayerOwnerColumns(onDb, occupant.id, otherGrant);
    return;
  }

  await retireClaudeBillingConnection(onDb, occupant.id);
}

export async function insertClaudeBillingProfile(
  owner: ClaudeBillingOwner,
  userProfileId: string,
  createdBy: string,
  onDb: DrizzleConnection = db
): Promise<ClaudeBillingConnectionRow> {
  await freeClaudeBillingOwnerColumns(owner, null, onDb);
  await onDb
    .insert(claude_billing_connections)
    .values({
      ...ownerColumns(owner),
      user_profile_id: userProfileId,
      created_by: createdBy,
    })
    .onConflictDoNothing();
  const [row] = await onDb
    .select()
    .from(claude_billing_connections)
    .where(eq(claude_billing_connections.user_profile_id, userProfileId))
    .limit(1);
  if (!row) throw new Error('Claude billing connection row is missing after insert');
  if (!claudeBillingOwnerMatches(row, owner)) {
    const [existingGrant] = await onDb
      .select({ id: claude_billing_connection_grants.id })
      .from(claude_billing_connection_grants)
      .where(
        and(
          claudeBillingGrantOwnerWhere(owner),
          eq(claude_billing_connection_grants.payer_connection_id, row.id)
        )
      )
      .limit(1);
    if (!existingGrant) {
      throw new Error('Claude user profile belongs to another scope');
    }
  }
  await activateClaudeBillingGrant(owner, row.id, createdBy, onDb);
  if (onDb === db) {
    await publishClaudeBillingPayerStateInvalidation([claudeBillingPayerStateOwnerKey(owner)]);
  }
  return row;
}

export class ClaudeBillingShareError extends Error {
  constructor(readonly reason: 'source_unavailable' | 'source_forbidden' | 'target_connected') {
    super(`Claude payer sharing failed: ${reason}`);
  }
}

async function lockClaudeBillingPayer(tx: DrizzleTransaction, payerConnectionId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`claude_billing_grant:${payerConnectionId}`}))`
  );
}

export async function shareClaudeBillingConnection(
  sourceOwner: ClaudeBillingOwner,
  targetOwner: ClaudeBillingOwner,
  createdBy: string,
  onDb: DrizzleConnection = db
): Promise<ClaudeBillingConnectionRow> {
  const shared = await withClaudeBillingPayerLock(
    sourceOwner,
    async (tx, source) => {
      if (!source || source.connection.status !== ClaudeBillingConnectionStatus.Connected) {
        throw new ClaudeBillingShareError('source_unavailable');
      }
      // The advisory lock is not taken by a cascade delete, so ask again that the
      // payer still exists and hold it: a key-share lock blocks a parent delete of
      // the account that owns it until this transaction commits. Without one, a
      // grant naming a deleted payer would fail on the foreign key instead of
      // answering as an unavailable source.
      const [livePayer] = await tx
        .select({ id: claude_billing_connections.id })
        .from(claude_billing_connections)
        .where(eq(claude_billing_connections.id, source.connection.id))
        .limit(1)
        .for('key share');
      if (!livePayer) {
        throw new ClaudeBillingShareError('source_unavailable');
      }
      if (source.connection.created_by !== createdBy) {
        throw new ClaudeBillingShareError('source_forbidden');
      }
      await activateClaudeBillingGrant(
        sourceOwner,
        source.connection.id,
        source.grant.created_by,
        tx
      );

      const target = await getGrantedClaudeBillingConnection(targetOwner, tx);
      if (target && !claudeBillingTargetAcceptsShare(target.connection.status)) {
        // The one share a scope that already holds a payer can take again: its own
        // connected row, so a repeated share is idempotent instead of a conflict.
        if (
          target.connection.id === source.connection.id &&
          target.connection.status === ClaudeBillingConnectionStatus.Connected
        ) {
          if (targetOwner.kind === 'personal') {
            await deletePersonalAnthropicByokKey(tx, targetOwner.kiloUserId);
          }
          return claudeBillingEffectiveConnection(target);
        }
        throw new ClaudeBillingShareError('target_connected');
      }

      await activateClaudeBillingGrant(targetOwner, source.connection.id, createdBy, tx);
      if (
        target &&
        target.connection.id !== source.connection.id &&
        target.connection.status === ClaudeBillingConnectionStatus.Pending
      ) {
        const remaining = await selectNextActiveGrant(tx, target.connection.id);
        if (!remaining) {
          // A Pending row never carries the retirement columns: only the insert
          // default writes Pending, and the approval callback sets the columns.
          await retireClaudeBillingConnection(tx, target.connection.id);
        }
      }
      if (targetOwner.kind === 'personal') {
        await deletePersonalAnthropicByokKey(tx, targetOwner.kiloUserId);
      }
      return claudeBillingEffectiveConnection({
        connection: source.connection,
        grant: { ...ownerColumns(targetOwner), created_by: createdBy },
      });
    },
    onDb
  );
  invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(sourceOwner));
  invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(targetOwner));
  invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(sourceOwner));
  invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(targetOwner));
  if (onDb === db) {
    await publishClaudeBillingPayerStateInvalidation([
      claudeBillingPayerStateOwnerKey(sourceOwner),
      claudeBillingPayerStateOwnerKey(targetOwner),
    ]);
  }
  return shared;
}

async function deletePersonalAnthropicByokKey(
  tx: DrizzleConnection,
  kiloUserId: string
): Promise<void> {
  await tx
    .delete(byok_api_keys)
    .where(
      and(
        eq(byok_api_keys.provider_id, 'anthropic'),
        eq(byok_api_keys.kilo_user_id, kiloUserId),
        isNull(byok_api_keys.organization_id)
      )
    );
}

async function reassignPayerOwnerColumns(
  tx: DrizzleTransaction,
  payerConnectionId: string,
  remaining: ClaudeBillingOwnerColumns
): Promise<void> {
  const nextOwner = ownerFromColumns(remaining);
  if (nextOwner) {
    await freeClaudeBillingOwnerColumns(nextOwner, payerConnectionId, tx);
  }
  await writePayerOwnerColumns(tx, payerConnectionId, remaining);
  if (nextOwner) {
    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(nextOwner));
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(nextOwner));
  }
}

/**
 * Runs `work` while holding the payer lock that sharing and removal take, so no
 * grant on the payer changes between a read and the write that follows it. The
 * helper reads the scope's granted connection, locks the payer, re-reads the
 * grant under that lock, and passes the re-read grant, or null when the scope
 * has no row, to `work`. Because the grant and its payer row arrive together, a
 * caller can read either view without a second query.
 */
export async function withClaudeBillingPayerLock<T>(
  owner: ClaudeBillingOwner,
  work: (tx: DrizzleTransaction, granted: ClaudeBillingGrantedConnection | null) => Promise<T>,
  onDb: DrizzleConnection = db
): Promise<T> {
  return await onDb.transaction(async tx => {
    let granted = await getGrantedClaudeBillingConnection(owner, tx);
    if (!granted) return await work(tx, null);
    await lockClaudeBillingPayer(tx, granted.connection.id);
    granted = await getGrantedClaudeBillingConnection(owner, tx);
    return await work(tx, granted);
  });
}

async function findCompletableClaudeBillingPayer(
  owner: ClaudeBillingOwner,
  userProfileId: string,
  connectionVersion: string,
  onDb: DrizzleConnection
): Promise<ClaudeBillingConnectionRow | null> {
  const [payer] = await onDb
    .select()
    .from(claude_billing_connections)
    .where(
      and(
        eq(claude_billing_connections.user_profile_id, userProfileId),
        eq(claude_billing_connections.updated_at, connectionVersion),
        ne(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed)
      )
    )
    .limit(1);
  if (!payer) return null;

  const granted = await getGrantedClaudeBillingConnection(owner, onDb);
  if (!granted || granted.connection.id !== payer.id) return null;

  const otherGrant = await selectNextActiveGrant(onDb, payer.id, owner);
  return otherGrant ? null : payer;
}

/**
 * Whether a pending OAuth approval may still complete for this scope: the payer
 * is not removed, its version is unchanged, the scope still holds the payer's
 * active grant (or legacy ungranted ownership), and no other live grant shares
 * it.
 */
export async function canCompleteClaudeBillingConnection(
  owner: ClaudeBillingOwner,
  userProfileId: string,
  connectionVersion: string,
  fromDb: DrizzleConnection = db
): Promise<boolean> {
  return (
    (await findCompletableClaudeBillingPayer(owner, userProfileId, connectionVersion, fromDb)) !==
    null
  );
}

export type CompleteClaudeBillingConnectionInput = {
  owner: ClaudeBillingOwner;
  userProfileId: string;
  connectionVersion: string;
  connectionId: string;
  createdBy: string;
};

/**
 * Completes a pending OAuth approval under the payer lock, re-checking that the
 * scope still solely holds the payer before updating it in place.
 */
export async function completeClaudeBillingConnection(
  input: CompleteClaudeBillingConnectionInput,
  onDb: DrizzleConnection = db
): Promise<ClaudeBillingConnectionRow> {
  const payer = await onDb.transaction(async tx => {
    const [pendingPayer] = await tx
      .select({ id: claude_billing_connections.id })
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.user_profile_id, input.userProfileId))
      .limit(1);
    if (!pendingPayer) throw new Error('Claude connection disappeared during approval');
    await lockClaudeBillingPayer(tx, pendingPayer.id);

    const eligible = await findCompletableClaudeBillingPayer(
      input.owner,
      input.userProfileId,
      input.connectionVersion,
      tx
    );
    if (!eligible || eligible.id !== pendingPayer.id) {
      throw new Error('Claude connection is no longer completable');
    }

    const [saved] = await tx
      .update(claude_billing_connections)
      .set({
        connection_id: input.connectionId,
        status: ClaudeBillingConnectionStatus.Connected,
        connected_at: new Date().toISOString(),
        last_refusal_code: null,
        last_refusal_at: null,
        // The person who linked it last; an organization link is gated on them.
        created_by: input.createdBy,
      })
      .where(
        and(
          eq(claude_billing_connections.id, eligible.id),
          eq(claude_billing_connections.user_profile_id, input.userProfileId),
          eq(claude_billing_connections.updated_at, input.connectionVersion),
          ne(claude_billing_connections.status, ClaudeBillingConnectionStatus.Removed)
        )
      )
      .returning();
    if (!saved) throw new Error('Claude connection disappeared during approval');

    await activateClaudeBillingGrant(input.owner, saved.id, input.createdBy, tx);
    // A personal link replaces the person's stored Anthropic API key: they no
    // longer share one, and Kilo never uses a dormant key it did not need. An
    // organization key stays, because it still serves that organization's
    // requests.
    if (input.owner.kind === 'personal') {
      await deletePersonalAnthropicByokKey(tx, input.owner.kiloUserId);
    }
    return saved;
  });
  invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(input.owner));
  invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(input.owner));
  if (onDb === db) {
    await publishClaudeBillingPayerStateInvalidation([
      claudeBillingPayerStateOwnerKey(input.owner),
    ]);
  }
  return payer;
}

/**
 * The payer `removeClaudeBillingGrant` would retire for this scope, or null when
 * the scope has no link or another live grant keeps its payer. Removal asks this
 * before it retires anything, so it can end Kilo's link at Anthropic first and
 * leave the row in place when that fails.
 */
export async function findRetiringClaudeBillingPayer(
  owner: ClaudeBillingOwner,
  fromDb: DrizzleConnection = db
): Promise<UnreferencedClaudeBillingPayer | null> {
  const connection = await getGrantedClaudeBillingConnection(owner, fromDb);
  if (!connection) return null;
  const remaining = await selectNextActiveGrant(fromDb, connection.connection.id, owner);
  return remaining
    ? null
    : { id: connection.connection.id, userProfileId: connection.connection.user_profile_id };
}

export async function removeClaudeBillingGrant(
  owner: ClaudeBillingOwner,
  onDb: DrizzleConnection = db
): Promise<UnreferencedClaudeBillingPayer | null> {
  const removed = await withClaudeBillingPayerLock(
    owner,
    async (tx, connection) => {
      if (!connection) return null;

      await activateClaudeBillingGrant(
        owner,
        connection.connection.id,
        connection.grant.created_by,
        tx
      );
      await tx
        .update(claude_billing_connection_grants)
        .set({ removed_at: new Date().toISOString() })
        .where(claudeBillingGrantOwnerWhere(owner));
      const remaining = await selectNextActiveGrant(tx, connection.connection.id);

      if (!remaining) {
        await retireClaudeBillingConnection(tx, connection.connection.id);
        return {
          id: connection.connection.id,
          userProfileId: connection.connection.user_profile_id,
        };
      }

      if (claudeBillingOwnerMatches(connection.connection, owner)) {
        await reassignPayerOwnerColumns(tx, connection.connection.id, remaining);
        return null;
      }

      await tx
        .update(claude_billing_connections)
        .set({ updated_at: sql`clock_timestamp()` })
        .where(eq(claude_billing_connections.id, connection.connection.id));
      return null;
    },
    onDb
  );
  invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
  invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
  if (onDb === db) {
    await publishClaudeBillingPayerStateInvalidation([claudeBillingPayerStateOwnerKey(owner)]);
  }
  return removed;
}

export type ClaudeBillingPayerSnapshot = {
  id: string;
  connectionId: string | null;
  updatedAt: string;
};

export type AdminRetireClaudeBillingPayerResult =
  | { kind: 'missing' }
  | { kind: 'changed'; snapshot: ClaudeBillingPayerSnapshot }
  | {
      kind: 'retired';
      payer: UnreferencedClaudeBillingPayer;
      retiredGrantCount: number;
      affectedUserIds: string[];
      affectedOrganizationIds: string[];
    };

export async function getClaudeBillingPayerSnapshotForAdmin(
  userProfileId: string,
  onDb: DrizzleConnection = db
): Promise<ClaudeBillingPayerSnapshot | null> {
  const [row] = await onDb
    .select({
      id: claude_billing_connections.id,
      connectionId: claude_billing_connections.connection_id,
      updatedAt: claude_billing_connections.updated_at,
    })
    .from(claude_billing_connections)
    .where(eq(claude_billing_connections.user_profile_id, userProfileId))
    .limit(1);
  return row ?? null;
}

/**
 * Retires every active grant on the payer for `userProfileId` and puts the
 * payer row into the removed state under its payer lock, only if the row still
 * matches `expected` from before the remote Anthropic unlink. When a reconnect
 * or row replacement landed while `/unlink` was in flight, returns `changed` so
 * the caller unlinks again before retiring or deleting the remote profile.
 */
export async function retireClaudeBillingPayerForAdmin(
  userProfileId: string,
  expected: ClaudeBillingPayerSnapshot | null,
  onDb: DrizzleConnection = db
): Promise<AdminRetireClaudeBillingPayerResult> {
  const result = await onDb.transaction(async tx => {
    const [initial] = await tx
      .select({ id: claude_billing_connections.id })
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.user_profile_id, userProfileId))
      .limit(1);
    if (!initial) return { kind: 'missing' as const };

    await lockClaudeBillingPayer(tx, initial.id);

    const [payer] = await tx
      .select({
        id: claude_billing_connections.id,
        userProfileId: claude_billing_connections.user_profile_id,
        connectionId: claude_billing_connections.connection_id,
        updatedAt: claude_billing_connections.updated_at,
        kilo_user_id: claude_billing_connections.kilo_user_id,
        organization_id: claude_billing_connections.organization_id,
      })
      .from(claude_billing_connections)
      .where(
        and(
          eq(claude_billing_connections.id, initial.id),
          eq(claude_billing_connections.user_profile_id, userProfileId)
        )
      )
      .limit(1);
    if (!payer) return { kind: 'missing' as const };

    if (
      expected === null ||
      payer.id !== expected.id ||
      payer.connectionId !== expected.connectionId ||
      payer.updatedAt !== expected.updatedAt
    ) {
      return {
        kind: 'changed' as const,
        snapshot: {
          id: payer.id,
          connectionId: payer.connectionId,
          updatedAt: payer.updatedAt,
        },
      };
    }

    const retiredGrants = await tx
      .update(claude_billing_connection_grants)
      .set({ removed_at: new Date().toISOString() })
      .where(
        and(
          eq(claude_billing_connection_grants.payer_connection_id, payer.id),
          isNull(claude_billing_connection_grants.removed_at)
        )
      )
      .returning({
        kilo_user_id: claude_billing_connection_grants.kilo_user_id,
        organization_id: claude_billing_connection_grants.organization_id,
      });

    await retireClaudeBillingConnection(tx, payer.id);

    const affectedOwners: ClaudeBillingOwner[] = [];
    const affectedUserIds = new Set<string>();
    const affectedOrganizationIds = new Set<string>();
    const payerOwner = ownerFromColumns(payer);
    if (payerOwner) affectedOwners.push(payerOwner);
    if (payer.kilo_user_id) affectedUserIds.add(payer.kilo_user_id);
    if (payer.organization_id) affectedOrganizationIds.add(payer.organization_id);
    for (const grant of retiredGrants) {
      const grantOwner = ownerFromColumns(grant);
      if (grantOwner) affectedOwners.push(grantOwner);
      if (grant.kilo_user_id) affectedUserIds.add(grant.kilo_user_id);
      if (grant.organization_id) affectedOrganizationIds.add(grant.organization_id);
    }

    return {
      kind: 'retired' as const,
      payer: { id: payer.id, userProfileId: payer.userProfileId },
      retiredGrantCount: retiredGrants.length,
      affectedOwners,
      affectedUserIds: [...affectedUserIds].sort(),
      affectedOrganizationIds: [...affectedOrganizationIds].sort(),
    };
  });

  if (result.kind !== 'retired') return result;
  for (const owner of result.affectedOwners) {
    invalidateClaudeBillingByokEligibility(claudeBillingByokEligibilityOwnerKey(owner));
    invalidateClaudeBillingPayerState(claudeBillingPayerStateOwnerKey(owner));
  }
  if (onDb === db) {
    await publishClaudeBillingPayerStateInvalidation(
      result.affectedOwners.map(owner => claudeBillingPayerStateOwnerKey(owner))
    );
  }
  return {
    kind: 'retired',
    payer: result.payer,
    retiredGrantCount: result.retiredGrantCount,
    affectedUserIds: result.affectedUserIds,
    affectedOrganizationIds: result.affectedOrganizationIds,
  };
}

function ownerToInput(owner: ClaudeBillingOwner): ClaudeBillingOwnerInput {
  switch (owner.kind) {
    case 'personal':
      return {};
    case 'organization':
      return { organizationId: owner.organizationId };
  }
}

function formatScopeLabel(
  owner: ClaudeBillingOwner,
  orgNames: ReadonlyMap<string, string>
): string {
  if (owner.kind === 'personal') return 'Personal account';
  return orgNames.get(owner.organizationId) ?? 'Organization';
}

function scopeSortRank(
  owner: ClaudeBillingOwner,
  targetOrganizationId: string | undefined
): number {
  if (owner.kind === 'organization' && owner.organizationId === targetOrganizationId) return 0;
  if (owner.kind === 'personal') return 1;
  return 2;
}

/**
 * The scope order every list in this module uses: the target organization first,
 * then personal scopes, then other organizations.
 */
function compareScopeRank(
  a: ClaudeBillingOwner,
  b: ClaudeBillingOwner,
  targetOrganizationId: string | undefined
): number {
  return scopeSortRank(a, targetOrganizationId) - scopeSortRank(b, targetOrganizationId);
}

function compareScopes(
  a: ClaudeBillingOwner,
  b: ClaudeBillingOwner,
  targetOrganizationId: string | undefined,
  orgNames: ReadonlyMap<string, string>
): number {
  return (
    compareScopeRank(a, b, targetOrganizationId) ||
    formatScopeLabel(a, orgNames).localeCompare(formatScopeLabel(b, orgNames))
  );
}

export type ClaudeBillingSharingScopes = {
  visibleOrgIds: string[];
  managedOrgIds: string[];
  orgNames: ReadonlyMap<string, string>;
};

/**
 * The organization scopes a person can see or manage for sharing: their live
 * memberships plus live children of organizations they manage, read in one query.
 */
export async function loadClaudeBillingSharingScopes(
  userId: string,
  fromDb: DrizzleConnection = db
): Promise<ClaudeBillingSharingScopes> {
  const manageRoles = sql.join(
    ORGANIZATION_MANAGE_ROLES.map(role => sql`${role}`),
    sql`, `
  );
  const result = await fromDb.execute(sql`
    SELECT
      memberships.organization_id AS "orgId",
      org.name AS "orgName",
      memberships.role AS "role"
    FROM organization_memberships AS memberships
    INNER JOIN organizations AS org
      ON org.id = memberships.organization_id
    WHERE memberships.kilo_user_id = ${userId}
      AND org.deleted_at IS NULL
    UNION ALL
    SELECT
      child.id AS "orgId",
      child.name AS "orgName",
      memberships.role AS "role"
    FROM organizations AS child
    INNER JOIN organizations AS parent
      ON parent.id = child.parent_organization_id
    INNER JOIN organization_memberships AS memberships
      ON memberships.organization_id = parent.id
    WHERE memberships.kilo_user_id = ${userId}
      AND memberships.role IN (${manageRoles})
      AND child.deleted_at IS NULL
      AND parent.deleted_at IS NULL
  `);
  const orgNames = new Map<string, string>();
  const visibleOrgIds = new Set<string>();
  const managedOrgIds = new Set<string>();
  for (const row of result.rows as Array<{
    orgId: string;
    orgName: string;
    role: OrganizationRole;
  }>) {
    orgNames.set(row.orgId, row.orgName);
    visibleOrgIds.add(row.orgId);
    if (canManageOrganization(row.role)) {
      managedOrgIds.add(row.orgId);
    }
  }
  return {
    visibleOrgIds: [...visibleOrgIds],
    managedOrgIds: [...managedOrgIds],
    orgNames,
  };
}

export async function describeClaudeBillingSharing(
  userId: string,
  targetOwner: ClaudeBillingOwner,
  canManageTarget: boolean,
  current: ClaudeBillingConnectionRow | null,
  fromDb: DrizzleConnection = db,
  preloadedScopes?: ClaudeBillingSharingScopes
): Promise<ClaudeBillingScopeSharing> {
  const scopes = preloadedScopes ?? (await loadClaudeBillingSharingScopes(userId, fromDb));
  const orgNames = scopes.orgNames;
  const managedOrgIds = new Set(scopes.managedOrgIds);
  const visibleOrgIds = scopes.visibleOrgIds;
  const targetKey = claudeBillingOwnerKey(targetOwner);
  const targetOrganizationId =
    targetOwner.kind === 'personal' ? undefined : targetOwner.organizationId;

  let sharedWith: string[] = [];
  if (
    current &&
    (current.status === ClaudeBillingConnectionStatus.Connected ||
      current.status === ClaudeBillingConnectionStatus.BillingUnavailable)
  ) {
    const currentGrants = await fromDb
      .select({
        kilo_user_id: claude_billing_connection_grants.kilo_user_id,
        organization_id: claude_billing_connection_grants.organization_id,
      })
      .from(claude_billing_connection_grants)
      .where(
        and(
          eq(claude_billing_connection_grants.payer_connection_id, current.id),
          liveClaudeBillingGrantWhere(),
          claudeBillingVisibleWhere(
            claude_billing_connection_grants.kilo_user_id,
            claude_billing_connection_grants.organization_id,
            userId,
            visibleOrgIds
          )
        )
      );
    const siblingOwners: ClaudeBillingOwner[] = [];
    for (const grant of currentGrants) {
      const owner = ownerFromColumns(grant);
      if (!owner || claudeBillingOwnerKey(owner) === targetKey) continue;
      siblingOwners.push(owner);
    }
    siblingOwners.sort((a, b) => compareScopes(a, b, targetOrganizationId, orgNames));
    sharedWith = siblingOwners.map(owner => formatScopeLabel(owner, orgNames));
  }

  const targetAcceptsShare =
    canManageTarget && claudeBillingTargetAcceptsShare(current?.status ?? null);
  if (!targetAcceptsShare) {
    return { shareableLinks: [], sharedWith };
  }

  const managedOrgList = [...managedOrgIds];
  const [grantedRows, ungrantedRows] = await Promise.all([
    fromDb
      .select({
        connection: claude_billing_connections,
        grantUserId: claude_billing_connection_grants.kilo_user_id,
        grantOrganizationId: claude_billing_connection_grants.organization_id,
      })
      .from(claude_billing_connection_grants)
      .innerJoin(
        claude_billing_connections,
        eq(claude_billing_connection_grants.payer_connection_id, claude_billing_connections.id)
      )
      .where(
        and(
          liveClaudeBillingGrantWhere(),
          eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Connected),
          eq(claude_billing_connections.created_by, userId),
          claudeBillingVisibleWhere(
            claude_billing_connection_grants.kilo_user_id,
            claude_billing_connection_grants.organization_id,
            userId,
            managedOrgList
          )
        )
      ),
    fromDb
      .select()
      .from(claude_billing_connections)
      .where(
        and(
          eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Connected),
          eq(claude_billing_connections.created_by, userId),
          claudeBillingVisibleWhere(
            claude_billing_connections.kilo_user_id,
            claude_billing_connections.organization_id,
            userId,
            managedOrgList
          ),
          notExists(
            fromDb
              .select({ id: claude_billing_connection_grants.id })
              .from(claude_billing_connection_grants)
              .where(
                eq(
                  claude_billing_connection_grants.payer_connection_id,
                  claude_billing_connections.id
                )
              )
          )
        )
      ),
  ]);

  const byPayer = new Map<
    string,
    { payer: ClaudeBillingConnectionRow; scopes: ClaudeBillingOwner[] }
  >();
  const addScope = (payer: ClaudeBillingConnectionRow, scopeOwner: ClaudeBillingOwner | null) => {
    if (!scopeOwner || claudeBillingOwnerKey(scopeOwner) === targetKey) return;
    if (scopeOwner.kind === 'personal' && scopeOwner.kiloUserId !== userId) return;
    if (scopeOwner.kind === 'organization' && !managedOrgIds.has(scopeOwner.organizationId)) {
      return;
    }
    const existing = byPayer.get(payer.id);
    if (!existing) {
      byPayer.set(payer.id, { payer, scopes: [scopeOwner] });
      return;
    }
    const key = claudeBillingOwnerKey(scopeOwner);
    if (!existing.scopes.some(item => claudeBillingOwnerKey(item) === key)) {
      existing.scopes.push(scopeOwner);
    }
  };

  for (const row of grantedRows) {
    addScope(
      row.connection,
      ownerFromColumns({ kilo_user_id: row.grantUserId, organization_id: row.grantOrganizationId })
    );
  }
  for (const row of ungrantedRows) {
    addScope(
      row,
      ownerFromColumns({ kilo_user_id: row.kilo_user_id, organization_id: row.organization_id })
    );
  }

  const collected: Array<{
    primary: ClaudeBillingOwner;
    link: ClaudeBillingShareableLink;
  }> = [];
  for (const { payer, scopes } of byPayer.values()) {
    if (payer.created_by !== userId) {
      continue;
    }
    scopes.sort((a, b) => compareScopes(a, b, targetOrganizationId, orgNames));
    const primary = scopes[0];
    if (!primary) continue;
    collected.push({
      primary,
      link: {
        payerId: payer.id,
        source: ownerToInput(primary),
        label: scopes.map(scope => formatScopeLabel(scope, orgNames)).join(', '),
        connectedAt: payer.connected_at ? new Date(payer.connected_at).toISOString() : null,
      },
    });
  }

  collected.sort(
    (a, b) =>
      compareScopeRank(a.primary, b.primary, targetOrganizationId) ||
      a.link.label.localeCompare(b.link.label)
  );

  return {
    shareableLinks: collected.map(item => item.link),
    sharedWith,
  };
}

/**
 * Clears the grants a deleted person held. An organization connection and its
 * grant stay when the connector is erased: the connection belongs to the
 * organization, and the row keeps `created_by` as the record of who linked it
 * until an organization owner reconnects it. Routing and the billing card
 * report that connection as requiring a reconnect while its connector is gone.
 */
export async function removeUserClaudeBillingGrants(
  userId: string,
  onDb: DrizzleConnection
): Promise<void> {
  await onDb.transaction(async tx => {
    const grantPayers = await tx
      .select({ payerId: claude_billing_connection_grants.payer_connection_id })
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.kilo_user_id, userId));
    const directPayers = await tx
      .select({ payerId: claude_billing_connections.id })
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.kilo_user_id, userId));
    const payerIds = [...new Set([...grantPayers, ...directPayers].map(row => row.payerId))].sort();
    for (const payerId of payerIds) {
      await lockClaudeBillingPayer(tx, payerId);
    }

    await tx
      .delete(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.kilo_user_id, userId));

    for (const payerId of payerIds) {
      const remaining = await selectNextActiveGrant(tx, payerId);

      if (!remaining) {
        await tx
          .delete(claude_billing_connections)
          .where(eq(claude_billing_connections.id, payerId));
      } else {
        const [payerRow] = await tx
          .select()
          .from(claude_billing_connections)
          .where(eq(claude_billing_connections.id, payerId))
          .limit(1);
        if (payerRow?.kilo_user_id === userId) {
          await reassignPayerOwnerColumns(tx, payerId, remaining);
        }
      }
    }
  });
  invalidateAllClaudeBillingByokEligibility();
  invalidateAllClaudeBillingPayerState();
  await publishAllClaudeBillingPayerStateInvalidation();
}

/**
 * Columns that refusal bookkeeping may change on a connected row.
 */
type ConnectedClaudeBillingConnectionChange = Partial<
  Pick<ClaudeBillingConnectionRow, 'status' | 'last_refusal_at'>
> & { last_refusal_code?: string | null | SQL };

/** The payer identity, used to invalidate only its scopes. */
type ClaudeBillingPayerIdentity = Pick<
  ClaudeBillingConnectionRow,
  'id' | 'kilo_user_id' | 'organization_id'
>;

/**
 * Updates only the connected row that refused the request: the same profile with
 * the same `connected_at`, so a removal or a newer reconnect is never undone.
 * `updated_at` keeps its value because an approval already in flight is keyed on it.
 */
async function updateConnectedClaudeBillingConnection(
  userProfileId: string,
  connectedAt: string,
  change: ConnectedClaudeBillingConnectionChange,
  onDb: DrizzleConnection = db,
  extraWhere?: SQL
): Promise<ClaudeBillingPayerIdentity | null> {
  const [updated] = await onDb
    .update(claude_billing_connections)
    .set({
      ...change,
      updated_at: claude_billing_connections.updated_at,
    })
    .where(
      and(
        eq(claude_billing_connections.user_profile_id, userProfileId),
        eq(claude_billing_connections.connected_at, connectedAt),
        eq(claude_billing_connections.status, ClaudeBillingConnectionStatus.Connected),
        extraWhere
      )
    )
    .returning({
      id: claude_billing_connections.id,
      kilo_user_id: claude_billing_connections.kilo_user_id,
      organization_id: claude_billing_connections.organization_id,
    });
  return updated ?? null;
}

type ClaudeBillingPayerStateInvalidationTargets = {
  ownerKeys: string[];
  preserved: Array<{ ownerKey: string; tag: string | undefined }>;
};

function invalidateClaudeBillingPayerStateOwnerColumns(
  payer: ClaudeBillingPayerIdentity,
  grants: readonly ClaudeBillingOwnerColumns[],
  hasRefusal: boolean
): ClaudeBillingPayerStateInvalidationTargets {
  const ownerKeys = new Set<string>();
  for (const columns of [payer, ...grants]) {
    const owner = ownerFromColumns(columns);
    if (owner) ownerKeys.add(claudeBillingPayerStateOwnerKey(owner));
  }
  const preserved: ClaudeBillingPayerStateInvalidationTargets['preserved'] = [];
  for (const ownerKey of ownerKeys) {
    const cached = readClaudeBillingPayerStateCache(ownerKey);
    if (cached.hit && cached.state !== null && cached.state.has_refusal === hasRefusal) {
      preserved.push({ ownerKey, tag: cached.tag });
      continue;
    }
    invalidateClaudeBillingPayerState(ownerKey);
  }
  return { ownerKeys: [...ownerKeys], preserved };
}

function scheduleClaudeBillingPayerStateInvalidationForPayer(
  { ownerKeys, preserved }: ClaudeBillingPayerStateInvalidationTargets,
  hasRefusal: boolean
): void {
  scheduleClaudeBillingPayerStateInvalidation(ownerKeys, {
    onPublished: (marker, previousMarkers) => {
      for (const { ownerKey, tag } of preserved) {
        const observedOwnerMarker = claudeBillingPayerStateInvalidationTagOwnerMarker(tag);
        // Another publication landed between preserving this entry and this
        // marker, so re-tagging the entry would hide that mutation from local
        // reads. Leave its old tag so the next read reloads it.
        if (observedOwnerMarker === undefined) continue;
        if ((previousMarkers.get(ownerKey) ?? null) !== observedOwnerMarker) continue;
        refreshClaudeBillingPayerStateCacheTag(
          ownerKey,
          tag,
          claudeBillingPayerStateInvalidationTagWithOwnerMarker(tag, marker),
          hasRefusal
        );
      }
    },
  });
}

/**
 * Invalidates the cached payer state of every scope that resolves this payer:
 * its active grantees, plus its own owner columns for a legacy ungranted row.
 * Scopes whose local cached state already carries the new `has_refusal` value
 * keep their entry, so repeated refusals do not defeat this instance's cache.
 * Returns every resolved owner key so remote instances are notified whenever
 * the stored payer state changes, independently of this instance's cache.
 */
async function invalidateClaudeBillingPayerStateForPayer(
  payer: ClaudeBillingPayerIdentity,
  hasRefusal: boolean,
  onDb: DrizzleConnection
): Promise<ClaudeBillingPayerStateInvalidationTargets> {
  let grants: ClaudeBillingOwnerColumns[];
  try {
    grants = await onDb
      .select({
        kilo_user_id: claude_billing_connection_grants.kilo_user_id,
        organization_id: claude_billing_connection_grants.organization_id,
      })
      .from(claude_billing_connection_grants)
      .where(
        and(
          eq(claude_billing_connection_grants.payer_connection_id, payer.id),
          liveClaudeBillingGrantWhere()
        )
      );
  } catch (error) {
    // The refusal write is already committed, so leave no stale cache behind
    // when resolving the payer's scopes fails.
    invalidateAllClaudeBillingPayerState();
    if (onDb === db) scheduleAllClaudeBillingPayerStateInvalidation();
    throw error;
  }
  return invalidateClaudeBillingPayerStateOwnerColumns(payer, grants, hasRefusal);
}

async function findClaudeBillingPayerIdentityByProfile(
  userProfileId: string,
  onDb: DrizzleConnection
): Promise<ClaudeBillingPayerIdentity | null> {
  try {
    const [payer] = await onDb
      .select({
        id: claude_billing_connections.id,
        kilo_user_id: claude_billing_connections.kilo_user_id,
        organization_id: claude_billing_connections.organization_id,
      })
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.user_profile_id, userProfileId))
      .limit(1);
    return payer ?? null;
  } catch (error) {
    invalidateAllClaudeBillingPayerState();
    throw error;
  }
}

/**
 * Anthropic refused a request for this profile with `user_profile_not_billable`
 * or `user_profile_billing_not_authorized`. Later requests fail without an
 * upstream call until an admin acts. Only a connected row changes, so a removal
 * or a newer reconnect is never undone.
 */
export async function markClaudeBillingUnavailable(
  userProfileId: string,
  refusalCode: string,
  connectedAt: string,
  onDb: DrizzleConnection = db
): Promise<void> {
  const updated = await updateConnectedClaudeBillingConnection(
    userProfileId,
    connectedAt,
    {
      status: ClaudeBillingConnectionStatus.BillingUnavailable,
      last_refusal_code: refusalCode,
      last_refusal_at: new Date().toISOString(),
    },
    onDb
  );
  if (!updated) return;
  invalidateAllClaudeBillingByokEligibility();
  invalidateAllClaudeBillingPayerState();
  if (onDb === db) {
    scheduleAllClaudeBillingPayerStateInvalidation();
  }
}

/** Records a refusal that leaves the connection usable, such as a spend limit. */
export async function recordClaudeBillingRefusal(
  userProfileId: string,
  refusalCode: string,
  connectedAt: string,
  onDb: DrizzleConnection = db
): Promise<void> {
  const keptCodes = specificRefusalCodesFor(refusalCode);
  const updated = await updateConnectedClaudeBillingConnection(
    userProfileId,
    connectedAt,
    {
      // A status-only code says only what the stored specific code already said,
      // so the specific one stays; a specific code always replaces what it finds.
      last_refusal_code: keptCodes.length
        ? sql`case when ${claude_billing_connections.last_refusal_code} in (${sql.join(
            keptCodes.map(code => sql`${code}`),
            sql`, `
          )}) then ${claude_billing_connections.last_refusal_code} else ${refusalCode} end`
        : refusalCode,
      last_refusal_at: new Date().toISOString(),
    },
    onDb
  );
  if (!updated) return;
  const targets = await invalidateClaudeBillingPayerStateForPayer(updated, true, onDb);
  if (onDb === db) {
    scheduleClaudeBillingPayerStateInvalidationForPayer(targets, true);
  }
}

/** A request the customer paid for succeeded, so an earlier refusal no longer applies. */
export async function clearClaudeBillingRefusal(
  userProfileId: string,
  connectedAt: string,
  onDb: DrizzleConnection = db
): Promise<void> {
  const updated = await updateConnectedClaudeBillingConnection(
    userProfileId,
    connectedAt,
    {
      last_refusal_code: null,
      last_refusal_at: null,
    },
    onDb,
    or(
      isNotNull(claude_billing_connections.last_refusal_code),
      isNotNull(claude_billing_connections.last_refusal_at)
    )
  );
  if (updated) {
    const targets = await invalidateClaudeBillingPayerStateForPayer(updated, false, onDb);
    if (onDb === db) {
      scheduleClaudeBillingPayerStateInvalidationForPayer(targets, false);
    }
    return;
  }
  // The update matches no row when another instance already cleared the
  // refusal, a reconnect moved connected_at, or a lagging read cached the old
  // refusal. Resolve the payer by profile anyway so its scopes do not keep a
  // stale `has_refusal` until the cache TTL expires.
  const payer = await findClaudeBillingPayerIdentityByProfile(userProfileId, onDb);
  if (!payer) {
    invalidateAllClaudeBillingPayerState();
    return;
  }
  const targets = await invalidateClaudeBillingPayerStateForPayer(payer, false, onDb);
  if (onDb === db) {
    scheduleClaudeBillingPayerStateInvalidationForPayer(targets, false);
  }
}
