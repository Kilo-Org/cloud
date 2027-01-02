import 'server-only';

import { and, eq, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import { type IndexColumn } from 'drizzle-orm/pg-core';
import { openai_chatgpt_connections } from '@kilocode/db/schema';
import {
  db,
  readDb,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import {
  createOpenAiChatGptSealingKey,
  OPENAI_CHATGPT_ELIGIBILITY_KMS_ACTOR,
  openAiChatGptKmsOwnerFor,
  openOpenAiChatGptConnection,
  readOpenAiChatGptConnection,
  sealOpenAiChatGptConnection,
  type OpenAiChatGptEncryptedConnectionColumns,
  type OpenAiChatGptKmsOwner,
  type OpenAiChatGptSealingKey,
} from './connection-encryption';
export type { OpenAiChatGptSealingKey } from './connection-encryption';
import type { OpenAiChatGptConnection } from './types';
import { isChatGptUsageLimitCurrent, type ChatGptUsageLimit } from './usage-limit';
import { invalidateOpenAiChatGptByokEligibility } from './byok-eligibility-cache';
import { invalidateOpenAiChatGptAccessTokenCache } from './access-token-cache';
import { invalidateOpenAiChatGptConnectorCache } from './connector-cache';
import {
  invalidateOpenAiChatGptLiveConnectionCache,
  openAiChatGptLiveConnectionCacheGeneration,
  readOpenAiChatGptLiveConnectionCache,
  writeOpenAiChatGptLiveConnectionCache,
} from './live-connection-cache';

/**
 * The clean usage-limit column state. A save, a reconnect, and a successful
 * delegated request each leave no recorded limit, so the three writes must
 * spell the same columns and nulls.
 */
const NO_USAGE_LIMIT = {
  usage_limit_reached_at: null,
  usage_limit_resets_at: null,
  usage_limit_error_code: null,
} as const;

/**
 * The delegated "Sign in with ChatGPT" tokens are the OpenAI BYOK credential.
 * The integration is inherently personal, so a connection is owned by one
 * person and scoped to one account: their personal account (`organizationId`
 * null) or one organization they belong to. The same person can connect the
 * same ChatGPT subscription to several accounts by connecting each separately,
 * so the owner is the `(kiloUserId, organizationId)` pair.
 *
 * One row per organization can also be the organization's shared-services
 * connection: it is connected by an organization owner, it is what the
 * platform's own callers use, and it belongs to no member. The row stays the
 * organization's and records the connector in `created_by`; a shared row whose
 * connector is gone is not served by routing (the caller's own connection
 * serves instead) and reads as needing a reconnect on the organization's
 * settings.
 *
 * The account a member connection belongs to is that pair; the organization's
 * shared-services connection is its own single row, so no owner matches on the
 * person who connected it. Routing revalidates that person from the row's
 * `created_by`.
 */
export type OpenAiChatGptOwner =
  | { kiloUserId: string; organizationId: string | null; scope?: undefined }
  | { kiloUserId?: undefined; organizationId: string; scope: 'shared_services' };

/**
 * The organization's shared-services connection. It is the connection the
 * platform's own callers (code reviewer, Slack bot) use instead of
 * a member's personal connection.
 */
export function openAiChatGptSharedServicesOwner(organizationId: string): OpenAiChatGptOwner {
  return { organizationId, scope: 'shared_services' };
}

/**
 * The server-derived personal owner for an ordinary sign-in. Callers must pass
 * an explicit owner of this shape (or a locally role-verified organization
 * owner) to every write: provider profile fields never select the owner.
 */
export function openAiChatGptPersonalOwner(kiloUserId: string): OpenAiChatGptOwner {
  return { kiloUserId, organizationId: null };
}

/** Stable identity for per-owner state such as the in-flight refresh map. */
export function openAiChatGptOwnerKey(owner: OpenAiChatGptOwner): string {
  if (owner.scope === 'shared_services') return `shared-services:${owner.organizationId}`;
  return `${owner.kiloUserId}:${owner.organizationId ?? 'personal'}`;
}

/** Drops every per-owner cache entry after a connection mutation. */
function invalidateOpenAiChatGptConnectionCaches(owner: OpenAiChatGptOwner): void {
  const key = openAiChatGptOwnerKey(owner);
  invalidateOpenAiChatGptByokEligibility(key);
  invalidateOpenAiChatGptAccessTokenCache(key);
  invalidateOpenAiChatGptLiveConnectionCache(key);
}

/**
 * The owner predicate of a shape: at least two column conditions, never absent.
 * drizzle types `and()` as possibly absent because it accepts optional
 * conditions; an owner shape always names its columns, so the predicate exists
 * here. Asserting it once keeps an absent predicate, which would make a
 * `delete(...).where(...)` unfiltered, out of every caller's reach.
 */
function ownerRowWhere(...conditions: [SQL, SQL, ...SQL[]]): SQL {
  return and(...conditions) as SQL;
}

/**
 * What one owner shape contributes to the row predicate, the identity columns a
 * save writes and the upsert target. All three describe the same shape, so they
 * are returned together: a new shape that adds only some of them upserts
 * through the wrong partial index while reads still match the old row.
 */
type OpenAiChatGptOwnerShape = {
  row: SQL;
  /** The identity columns a save writes for this shape. */
  identity: (createdBy: string) => {
    kilo_user_id: string;
    organization_id: string | null;
    is_shared_services: boolean;
  };
  /** The partial unique index this shape upserts through. */
  conflict: { target: IndexColumn[]; targetWhere: SQL };
};

/**
 * Describes the owner shape once. The row predicate, the inserted identity
 * columns and the conflict target must agree on which row a shape owns, so they
 * are written next to each other instead of branching again at every call site.
 */
function openAiChatGptOwnerShape(owner: OpenAiChatGptOwner): OpenAiChatGptOwnerShape {
  if (owner.scope === 'shared_services') {
    const organizationId = owner.organizationId;
    return {
      row: ownerRowWhere(
        eq(openai_chatgpt_connections.organization_id, organizationId),
        eq(openai_chatgpt_connections.is_shared_services, true)
      ),
      identity: createdBy => ({
        kilo_user_id: createdBy,
        organization_id: organizationId,
        is_shared_services: true,
      }),
      conflict: {
        target: [openai_chatgpt_connections.organization_id],
        targetWhere: sql`${openai_chatgpt_connections.is_shared_services} = true`,
      },
    };
  }

  const kiloUserId = owner.kiloUserId;
  if (owner.organizationId === null) {
    return {
      row: ownerRowWhere(
        eq(openai_chatgpt_connections.kilo_user_id, kiloUserId),
        eq(openai_chatgpt_connections.is_shared_services, false),
        isNull(openai_chatgpt_connections.organization_id)
      ),
      identity: () => ({
        kilo_user_id: kiloUserId,
        organization_id: null,
        is_shared_services: false,
      }),
      conflict: {
        target: [openai_chatgpt_connections.kilo_user_id],
        targetWhere: sql`${openai_chatgpt_connections.organization_id} IS NULL`,
      },
    };
  }

  const organizationId = owner.organizationId;
  return {
    row: ownerRowWhere(
      eq(openai_chatgpt_connections.kilo_user_id, kiloUserId),
      eq(openai_chatgpt_connections.is_shared_services, false),
      eq(openai_chatgpt_connections.organization_id, organizationId)
    ),
    identity: () => ({
      kilo_user_id: kiloUserId,
      organization_id: organizationId,
      is_shared_services: false,
    }),
    conflict: {
      target: [openai_chatgpt_connections.kilo_user_id, openai_chatgpt_connections.organization_id],
      targetWhere: sql`${openai_chatgpt_connections.organization_id} IS NOT NULL AND ${openai_chatgpt_connections.is_shared_services} = false`,
    },
  };
}

/**
 * The KMS owner of the owner's row: the organization for its shared-services connection,
 * otherwise the connecting person. `openAiChatGptKmsOwnerOfRow` derives the same owner
 * from the row's columns.
 */
export function openAiChatGptKmsOwner(owner: OpenAiChatGptOwner): OpenAiChatGptKmsOwner {
  return owner.scope === 'shared_services'
    ? openAiChatGptKmsOwnerFor({ kind: 'shared_services', organizationId: owner.organizationId })
    : openAiChatGptKmsOwnerFor({
        kind: 'member',
        kiloUserId: owner.kiloUserId,
        organizationId: owner.organizationId,
      });
}

/**
 * A data key for one write of the owner's connection. It carries no plaintext, so a writer
 * creates it before taking the row lock, and a KMS failure stops the write before anything
 * is sent upstream.
 */
export async function createOpenAiChatGptConnectionSealingKey(
  owner: OpenAiChatGptOwner,
  actorUserId: string
): Promise<OpenAiChatGptSealingKey> {
  return await createOpenAiChatGptSealingKey(openAiChatGptKmsOwner(owner), actorUserId);
}

/** Matches the owner's row for reads, updates and deletes. */
export function openAiChatGptOwnerWhere(owner: OpenAiChatGptOwner): SQL {
  return openAiChatGptOwnerShape(owner).row;
}

/** An unsupported API only needs the owners' switches, never their encrypted credentials. */
export async function readOpenAiChatGptConnectionState(
  owners: readonly OpenAiChatGptOwner[]
): Promise<'enabled' | 'disabled' | null> {
  if (owners.length === 0) return null;
  const rows = await readDb
    .select({ enabled: openai_chatgpt_connections.is_enabled })
    .from(openai_chatgpt_connections)
    .where(or(...owners.map(openAiChatGptOwnerWhere)));
  if (rows.length === 0) return null;
  return rows.some(row => row.enabled) ? 'enabled' : 'disabled';
}

/** The name of a KMS failure, safe to log; its message is not. */
function causeNameOf(cause: unknown): string {
  return cause instanceof Error ? cause.name : 'UnknownError';
}

/** Either the primary database or an open transaction. */
export type OpenAiChatGptDatabase = DrizzleConnection;

/**
 * Reads the raw connection row. `options.forUpdate` takes a `SELECT ... FOR
 * UPDATE` row lock, used inside a transaction so a concurrent refresh in
 * another process cannot interleave. `is_enabled` is read with the payload: a
 * person can disable the row through the connection card's switch without touching
 * the stored status, so the payload alone cannot decide eligibility.
 * `options.onlyWithUsageLimit` matches only a row that records a usage limit, so
 * a locking read of a row without one takes no lock.
 */
export async function readOpenAiChatGptConnectionRow(
  fromDb: OpenAiChatGptDatabase,
  owner: OpenAiChatGptOwner,
  options: { forUpdate?: boolean; onlyWithUsageLimit?: boolean } = {}
) {
  const query = fromDb
    .select({
      encrypted_connection_envelope: openai_chatgpt_connections.encrypted_connection_envelope,
      kilo_user_id: openai_chatgpt_connections.kilo_user_id,
      organization_id: openai_chatgpt_connections.organization_id,
      is_shared_services: openai_chatgpt_connections.is_shared_services,
      is_enabled: openai_chatgpt_connections.is_enabled,
      created_by: openai_chatgpt_connections.created_by,
    })
    .from(openai_chatgpt_connections)
    .where(
      options.onlyWithUsageLimit
        ? and(
            openAiChatGptOwnerWhere(owner),
            isNotNull(openai_chatgpt_connections.usage_limit_reached_at)
          )
        : openAiChatGptOwnerWhere(owner)
    );

  const rows = options.forUpdate ? await query.for('update').limit(1) : await query.limit(1);
  return rows[0] ?? null;
}

/**
 * Decrypts and parses a stored payload. A row without an envelope or a payload written by
 * an older shape returns null instead of throwing, so a corrupt row can never take down the
 * sign-in or a request. A KMS failure throws; `openOpenAiChatGptConnection` explains why.
 */
export async function decryptOpenAiChatGptConnection(
  row: OpenAiChatGptEncryptedConnectionColumns
): Promise<OpenAiChatGptConnection | null> {
  return await openOpenAiChatGptConnection(row);
}

/**
 * The payload a save and a successful refresh both write: connected, with the
 * previous error cleared.
 */
export function healthyOpenAiChatGptConnection(
  connection: OpenAiChatGptConnection
): OpenAiChatGptConnection {
  return { ...connection, status: 'connected', error_message: undefined, error_at: undefined };
}

/**
 * The payload columns a write of the owner's connection sets: the healthy payload,
 * encrypted through the KMS service, on an enabled row. One definition so a reconnect and
 * a token rotation cannot drift apart in which columns they leave alone.
 */
function connectionWriteColumns(
  connection: OpenAiChatGptConnection,
  sealingKey: OpenAiChatGptSealingKey,
  isEnabled: boolean = true
) {
  return {
    ...sealOpenAiChatGptConnection(healthyOpenAiChatGptConnection(connection), sealingKey),
    is_enabled: isEnabled,
  };
}

/**
 * The stored payload alone, without the row's `is_enabled`. The status and
 * reconnect-message path reads it: a disabled row must still report the stored
 * status. Routing must use `readOpenAiChatGptStoredConnection` instead, because
 * the connection card's switch can disable the row without rewriting the payload.
 *
 * A missing row and a payload that does not decrypt both read as null, so the
 * absent row and the unreadable credential are deliberately indistinguishable.
 */
export async function getOpenAiChatGptConnection(
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptConnection | null> {
  return (await getStoredConnection(db, owner))?.connection ?? null;
}

/** The stored payload together with the row's own enabled flag. */
export type OpenAiChatGptStoredConnection = {
  connection: OpenAiChatGptConnection;
  isEnabled: boolean;
  /**
   * The person whose delegated ChatGPT account the row holds. The column is
   * not nullable, so every row records a connector.
   */
  createdBy: string;
  /**
   * The id of the KMS data key the row's envelope was sealed with, so token
   * resolution can reuse the connection without re-reading and decrypting it.
   */
  credentialKeyId?: string;
};

/** The plan limit a row records, as the read normalizes it. */
export type OpenAiChatGptRecordedUsageLimit = {
  reachedAt: string;
  resetsAt: string | null;
  code: string | null;
};

/**
 * The stored payload with the row's enabled flag. A person can disable the row
 * through the connection card's switch, and the payload keeps saying `connected`
 * because the toggle does not rewrite it. Routing uses
 * `readOpenAiChatGptStoredConnection`, which returns a KMS failure as a value
 * instead of throwing `CredentialKmsError`. The status router deliberately keeps using
 * `getOpenAiChatGptConnection`, so a terminal refresh failure still surfaces its
 * reconnect message.
 *
 * Reads the replica: it runs before inference on gateway requests, which also
 * execute in sfo1. Token refresh re-reads the row on the primary under a lock.
 * A caller that reports state to a person must use
 * `getOpenAiChatGptStoredConnectionFromPrimary` instead, so a just-reconnected
 * row never reads as the connector it had a moment earlier.
 */
export async function getOpenAiChatGptStoredConnection(
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptStoredConnection | null> {
  return await getStoredConnection(readDb, owner);
}

/** The owner's enabled row exists, but the KMS service did not open its payload. */
export type OpenAiChatGptStoredConnectionUnreadable = {
  kind: 'unreadable';
  /** The name of the KMS failure, safe to log. */
  causeName: string;
  createdBy: string;
};

/**
 * The owner's row exists but is turned off, which a person does through the connection card's
 * switch. It is never decrypted. A terminal failure no longer turns the row off, but rows it
 * turned off earlier read the same until their owner reconnects.
 */
export type OpenAiChatGptStoredConnectionDisabled = { kind: 'disabled' };

/**
 * The owner's enabled row exists, but it has no payload or its payload does not parse, such as
 * one written by an older shape. It cannot serve until the owner reconnects.
 */
export type OpenAiChatGptStoredConnectionInvalid = { kind: 'invalid' };

/**
 * The owner's connection for routing, read from the replica like
 * `getOpenAiChatGptStoredConnection`. A missing row reads as null. A disabled row reads as
 * `disabled` without being decrypted, so routing can tell a turned-off connection from none.
 * A payload the KMS service did not open is returned as `unreadable` instead of thrown: routing
 * must then fail the request rather than serve it on another billing path. An enabled row without a
 * usable payload is `invalid`, so routing never mistakes it for no connection.
 */
export type OpenAiChatGptStoredConnectionRead =
  | OpenAiChatGptStoredConnection
  | OpenAiChatGptStoredConnectionUnreadable
  | OpenAiChatGptStoredConnectionDisabled
  | OpenAiChatGptStoredConnectionInvalid
  | null;

/**
 * A lazily invoked loader of an owner's stored ChatGPT connection, returning
 * the shape `readOpenAiChatGptStoredConnection` produces so routing and BYOK
 * checks can share one read (and KMS decrypt) per request.
 */
export type OpenAiChatGptStoredConnectionLoader = (
  owner: OpenAiChatGptOwner
) => Promise<OpenAiChatGptStoredConnectionRead>;

export async function readOpenAiChatGptStoredConnection(
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptStoredConnectionRead> {
  const row = await readOpenAiChatGptConnectionRow(readDb, owner);
  if (!row) return null;
  if (!row.is_enabled) return { kind: 'disabled' };
  const read = await readOpenAiChatGptConnection(row);
  if (read.kind === 'unreadable') {
    return { kind: 'unreadable', causeName: causeNameOf(read.cause), createdBy: row.created_by };
  }
  return storedConnectionOf(row, read.connection) ?? { kind: 'invalid' };
}

/**
 * The stored row as the primary holds it. A surface that tells a person what
 * their connection is must read this, so the answer matches the payload the same
 * page shows and a reconnect is visible at once.
 */
export async function getOpenAiChatGptStoredConnectionFromPrimary(
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptStoredConnection | null> {
  return await getStoredConnection(db, owner);
}

/**
 * Whether the owner has a live personal connection on the primary: an enabled
 * row whose stored payload says `connected`. Repeated checks are served from a
 * bounded, short-lived per-owner cache holding only the derived boolean.
 *
 * A missing or disabled row returns false without asking the KMS service to
 * decrypt its payload. A KMS failure and a database failure propagate and are
 * never cached, so the next check retries.
 */
export async function hasLiveOpenAiChatGptConnectionFromPrimary(
  owner: OpenAiChatGptOwner
): Promise<boolean> {
  const ownerKey = openAiChatGptOwnerKey(owner);
  const cached = readOpenAiChatGptLiveConnectionCache(ownerKey);
  if (cached !== null) return cached;

  const generation = openAiChatGptLiveConnectionCacheGeneration();
  const row = await readOpenAiChatGptConnectionRow(db, owner);
  if (!row || !row.is_enabled) {
    writeOpenAiChatGptLiveConnectionCache(ownerKey, false, generation);
    return false;
  }

  const connection = await decryptOpenAiChatGptConnection(row);
  const live = connection?.status === 'connected';
  writeOpenAiChatGptLiveConnectionCache(ownerKey, live, generation);
  return live;
}

/**
 * Whether the owner has an enabled row on the primary, whatever its payload holds. The status
 * router asks this only when the payload did not open: an enabled row without a usable payload,
 * such as one whose refused credential was cleared during a KMS outage, still blocks the requests
 * it would serve, so it must be reported as needing a reconnect rather than as no connection.
 */
export async function hasEnabledOpenAiChatGptConnectionRow(
  owner: OpenAiChatGptOwner
): Promise<boolean> {
  const row = await readOpenAiChatGptConnectionRow(db, owner);
  return row?.is_enabled === true;
}

async function getStoredConnection(
  fromDb: OpenAiChatGptDatabase,
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptStoredConnection | null> {
  const row = await readOpenAiChatGptConnectionRow(fromDb, owner);
  if (!row) return null;
  return storedConnectionOf(row, await decryptOpenAiChatGptConnection(row));
}

function storedConnectionOf(
  row: {
    is_enabled: boolean;
    created_by: string;
    encrypted_connection_envelope: { key_id: string } | null;
  },
  connection: OpenAiChatGptConnection | null
): OpenAiChatGptStoredConnection | null {
  if (!connection) return null;
  const credentialKeyId = row.encrypted_connection_envelope?.key_id;
  return credentialKeyId
    ? { connection, isEnabled: row.is_enabled, createdBy: row.created_by, credentialKeyId }
    : { connection, isEnabled: row.is_enabled, createdBy: row.created_by };
}

/**
 * Writes the owner's connection payload over the owner's row. The caller's
 * connection is used on purpose, so a refresh can write inside the transaction
 * that already holds the `SELECT ... FOR UPDATE` row lock. The write touches
 * only the payload and `is_enabled`: the usage-limit columns and `created_by`
 * are left alone, so a reconnect's connector and recorded limit survive a token
 * rotation. `sealingKey` is created before the lock is taken. `options.isEnabled`
 * lets a refresh keep a row's current enabled flag, so a disable that landed
 * while the request was in flight still stores the rotated credential without
 * turning the row back on.
 */
export async function writeOpenAiChatGptConnection(
  fromDb: OpenAiChatGptDatabase,
  owner: OpenAiChatGptOwner,
  connection: OpenAiChatGptConnection,
  sealingKey: OpenAiChatGptSealingKey,
  options: { isEnabled?: boolean } = {}
): Promise<void> {
  await fromDb
    .update(openai_chatgpt_connections)
    .set(connectionWriteColumns(connection, sealingKey, options.isEnabled))
    .where(openAiChatGptOwnerWhere(owner));
  invalidateOpenAiChatGptConnectionCaches(owner);
}

/**
 * The write-boundary authorization recheck refused the credential write, so
 * the transaction rolled back and no credential was stored. Callers map this
 * to the same refusal a failed preflight returns, never to a stored-row
 * success.
 */
export class OpenAiChatGptAuthorizationError extends Error {
  constructor() {
    super('OpenAI ChatGPT connection authorization was revoked before the credential write');
    this.name = 'OpenAiChatGptAuthorizationError';
  }
}

/**
 * Inserts or replaces the owner's connection. The upsert targets the owner's
 * unique index, so reconnecting never leaves a second row behind. The row is
 * always left enabled and connected with any previous error state cleared.
 * `createdBy` is the acting person and is recorded on organization rows. Returns the key id
 * of the stored credential, which a refusal of it names.
 *
 * With `assertAuthorized`, the recheck runs inside the transaction that
 * upserts the row, before anything is inserted or updated: the callback locks
 * the membership and organization rows there and re-verifies the live role, so
 * a demotion or removal that committed after an earlier preflight either
 * makes the recheck refuse — this throws {@link OpenAiChatGptAuthorizationError}
 * and the transaction writes no credential — or waits for the write to commit
 * and then revokes it like any other membership change.
 */
export async function saveOpenAiChatGptConnection(
  owner: OpenAiChatGptOwner,
  connection: OpenAiChatGptConnection,
  createdBy: string,
  options: {
    assertAuthorized?: (tx: DrizzleTransaction) => Promise<boolean>;
    executor?: DrizzleTransaction;
    sealingKey?: OpenAiChatGptSealingKey;
  } = {}
): Promise<{ credentialKeyId: string }> {
  const sealingKey =
    options.sealingKey ?? (await createOpenAiChatGptConnectionSealingKey(owner, createdBy));
  const columns = connectionWriteColumns(connection, sealingKey);
  const shape = openAiChatGptOwnerShape(owner);
  // The shared-services row records the connecting person in `created_by`; its
  // reads never match on `kilo_user_id`.
  const values = {
    ...shape.identity(createdBy),
    ...columns,
    created_by: createdBy,
    ...NO_USAGE_LIMIT,
  };

  const upsert = (executor: OpenAiChatGptDatabase) =>
    executor
      .insert(openai_chatgpt_connections)
      .values(values)
      // Each owner shape upserts through its own partial unique index.
      .onConflictDoUpdate({
        ...shape.conflict,
        // A reconnect replaces the credential and the connector with it: the
        // shared-services row is the one place a conflict can change the person
        // recorded on the row, and it must name the person who connected the
        // credential it now holds. `created_by` follows the same person, so the
        // row never names a connector who is no longer responsible for it.
        set: {
          kilo_user_id: values.kilo_user_id,
          created_by: values.created_by,
          encrypted_connection_envelope: columns.encrypted_connection_envelope,
          is_enabled: true,
          ...NO_USAGE_LIMIT,
        },
      });

  if (options.executor) {
    if (options.assertAuthorized && !(await options.assertAuthorized(options.executor))) {
      throw new OpenAiChatGptAuthorizationError();
    }
    await upsert(options.executor);
  } else if (options.assertAuthorized) {
    const assertAuthorized = options.assertAuthorized;
    await db.transaction(async tx => {
      if (!(await assertAuthorized(tx))) {
        throw new OpenAiChatGptAuthorizationError();
      }
      await upsert(tx);
    });
  } else {
    await upsert(db);
  }
  invalidateOpenAiChatGptConnectionCaches(owner);
  invalidateOpenAiChatGptConnectorCache(createdBy);
  return { credentialKeyId: sealingKey.keyId };
}

export async function clearOpenAiChatGptConnection(
  owner: OpenAiChatGptOwner,
  executor: OpenAiChatGptDatabase = db
): Promise<void> {
  await executor.delete(openai_chatgpt_connections).where(openAiChatGptOwnerWhere(owner));
  invalidateOpenAiChatGptConnectionCaches(owner);
}

/**
 * Deletes the owner's connection only while it still names `createdBy` as the
 * person who connected it. Lets a former owner remove their own shared-services
 * row atomically after losing organization access, without deleting a row a
 * current owner has since reconnected. Returns whether a row was deleted.
 */
export async function clearOpenAiChatGptConnectionIfCreatedBy(
  owner: OpenAiChatGptOwner,
  createdBy: string,
  executor: OpenAiChatGptDatabase = db
): Promise<boolean> {
  const rows = await executor
    .delete(openai_chatgpt_connections)
    .where(
      and(openAiChatGptOwnerWhere(owner), eq(openai_chatgpt_connections.created_by, createdBy))
    )
    .returning({ id: openai_chatgpt_connections.id });
  if (rows.length === 0) return false;
  invalidateOpenAiChatGptConnectionCaches(owner);
  invalidateOpenAiChatGptConnectorCache(createdBy);
  return true;
}

export type SetOpenAiChatGptConnectionEnabledResult = 'updated' | 'no_connection' | 'not_connected';

/**
 * Turns the owner's connection on or off without removing it. A disabled row
 * keeps its credential and connector, and routing skips it until it is turned
 * back on.
 *
 * Turning a row on requires a connected payload, checked under the row lock: an
 * errored payload holds no usable credential, so only a reconnect can make it
 * serve again. Turning a row off needs no check, so it never waits on the KMS
 * service.
 */
export async function setOpenAiChatGptConnectionEnabled(
  owner: OpenAiChatGptOwner,
  enabled: boolean
): Promise<SetOpenAiChatGptConnectionEnabledResult> {
  if (!enabled) {
    const rows = await db
      .update(openai_chatgpt_connections)
      .set({ is_enabled: false })
      .where(openAiChatGptOwnerWhere(owner))
      .returning({ id: openai_chatgpt_connections.id });
    invalidateOpenAiChatGptConnectionCaches(owner);
    return rows.length > 0 ? 'updated' : 'no_connection';
  }

  return await db.transaction(async tx => {
    const row = await readOpenAiChatGptConnectionRow(tx, owner, { forUpdate: true });
    if (!row) return 'no_connection';
    const connection = await decryptOpenAiChatGptConnection(row);
    if (connection?.status !== 'connected') return 'not_connected';
    await tx
      .update(openai_chatgpt_connections)
      .set({ is_enabled: true })
      .where(openAiChatGptOwnerWhere(owner));
    invalidateOpenAiChatGptConnectionCaches(owner);
    return 'updated';
  });
}

/**
 * The owner's recorded plan limit, when one is still current. An expired record
 * stays in the row and is filtered here instead of being cleared, so this read
 * never writes; a reconnect resets the columns.
 *
 * This read takes the primary, not the replica, for the same reason
 * `getOpenAiChatGptStoredConnectionFromPrimary` does: the status query reports
 * the connection to a person. It already reads the connection payload on the
 * primary through `getOpenAiChatGptConnection`, so the payload and the limit
 * come from one database and one status response stays consistent. It also
 * means a limit a request recorded moments ago must be visible at once rather
 * than after the replica lag. No gateway path reads this value: a gateway
 * request records the limit only after the upstream response, so the gateway's
 * pre-inference replica rule does not apply here.
 */
export async function readOpenAiChatGptUsageLimit(
  owner: OpenAiChatGptOwner,
  now: number = Date.now()
): Promise<OpenAiChatGptRecordedUsageLimit | null> {
  const rows = await db
    .select({
      usage_limit_reached_at: openai_chatgpt_connections.usage_limit_reached_at,
      usage_limit_resets_at: openai_chatgpt_connections.usage_limit_resets_at,
      usage_limit_error_code: openai_chatgpt_connections.usage_limit_error_code,
    })
    .from(openai_chatgpt_connections)
    .where(openAiChatGptOwnerWhere(owner))
    .limit(1);

  const row = rows[0];
  if (!row?.usage_limit_reached_at) return null;
  if (!isChatGptUsageLimitCurrent(row.usage_limit_reached_at, row.usage_limit_resets_at, now)) {
    return null;
  }

  return {
    // The status contract is JSON, so a PostgreSQL timestamp string is
    // normalized to ISO before it leaves the database layer.
    reachedAt: new Date(row.usage_limit_reached_at).toISOString(),
    resetsAt: row.usage_limit_resets_at ? new Date(row.usage_limit_resets_at).toISOString() : null,
    code: row.usage_limit_error_code,
  };
}

/**
 * Holds the owner's row lock and runs `write` only while the stored connection
 * still holds `accessToken`, the credential that served the request which
 * produced the report.
 *
 * A request resolves its token, then the response arrives later. A reconnect in
 * between replaces the credential and rewrites the row, so an owner-scoped write
 * would land on a connection that never reported anything. A missing row is a
 * no-op: the connection was disconnected while the request was in flight, and
 * recreating the row would resurrect a credential nobody owns.
 */
async function withConnectionHoldingToken(
  owner: OpenAiChatGptOwner,
  accessToken: string,
  write: (tx: OpenAiChatGptDatabase, connection: OpenAiChatGptConnection) => Promise<void>,
  options: { onlyWithUsageLimit?: boolean } = {}
): Promise<void> {
  await db.transaction(async tx => {
    const row = await readOpenAiChatGptConnectionRow(tx, owner, {
      forUpdate: true,
      onlyWithUsageLimit: options.onlyWithUsageLimit,
    });
    if (!row) return;
    // Decrypting may wait on the KMS service while the lock is held; the data key cache
    // usually answers, since the request that produced this report read the same row.
    const read = await readOpenAiChatGptConnection(row);
    if (read.kind === 'unreadable') {
      // Without the payload the report cannot be matched to the credential that produced
      // it, and writing it anyway could land on a connection made since. During a KMS outage
      // routing cannot open the connection either, so no request is served through it.
      console.error(
        '[openai-chatgpt] report not applied: stored connection unreadable: %s (%s)',
        causeNameOf(read.cause),
        openAiChatGptOwnerKey(owner)
      );
      return;
    }
    const { connection } = read;
    if (!connection || connection.access_token !== accessToken) return;
    await write(tx, connection);
  });
}

/**
 * Records the plan limit OpenAI reported on a delegated request. The report is
 * applied only while `accessToken` is still the owner's stored credential: once
 * a reconnect has replaced it and cleared the recorded limit, a late report from
 * the replaced credential must not restore a limit the fresh connection never
 * reported.
 */
export async function recordOpenAiChatGptUsageLimit(
  owner: OpenAiChatGptOwner,
  accessToken: string,
  limit: ChatGptUsageLimit
): Promise<void> {
  await withConnectionHoldingToken(owner, accessToken, async tx => {
    await tx
      .update(openai_chatgpt_connections)
      .set({
        usage_limit_reached_at: new Date().toISOString(),
        usage_limit_resets_at:
          limit.resetsAt === null ? null : new Date(limit.resetsAt).toISOString(),
        usage_limit_error_code: limit.code,
      })
      .where(openAiChatGptOwnerWhere(owner));
  });
}

/**
 * Clears the recorded plan limit after a delegated request succeeded on that
 * connection. OpenAI reports no reset time for an app-specific weekly limit,
 * and a reset a person applies in ChatGPT restores the allowance before the
 * recorded window ends, so a request that reached OpenAI and succeeded is the
 * only signal that proves the limit no longer applies. Waiting for the recorded
 * window instead would keep the notice up after the person can work again.
 *
 * Almost every success finds nothing to clear, so the common case must not take
 * the owner's row lock: parallel requests of one person would queue on it. An
 * unlocked read skips the transaction when the row records no limit. It reads
 * the replica: a stale replica that still shows a cleared limit only falls
 * through to the locked path, which re-checks on the primary; one that misses a
 * limit recorded moments ago skips this clear, and the next success clears it.
 * The locked read matches only a row that records a limit, so even the locked
 * path never locks a row without one.
 *
 * The report is applied only while `accessToken` is still the owner's stored
 * credential, so a late success from a replaced credential cannot drop the limit
 * its own connection recorded.
 */
export async function clearOpenAiChatGptUsageLimit(
  owner: OpenAiChatGptOwner,
  accessToken: string
): Promise<void> {
  try {
    const recorded = await readDb
      .select({ usage_limit_reached_at: openai_chatgpt_connections.usage_limit_reached_at })
      .from(openai_chatgpt_connections)
      .where(openAiChatGptOwnerWhere(owner))
      .limit(1);
    if (!recorded[0]?.usage_limit_reached_at) return;
  } catch (error) {
    // An unavailable replica must not disable clearing: the locked path below
    // re-checks on the primary, exactly as before the pre-check existed.
    console.debug(
      '[openai-chatgpt] usage limit pre-check failed, falling back to the primary: %s',
      error instanceof Error ? error.name : 'UnknownError'
    );
  }

  await withConnectionHoldingToken(
    owner,
    accessToken,
    async tx => {
      await tx
        .update(openai_chatgpt_connections)
        .set({ ...NO_USAGE_LIMIT })
        .where(openAiChatGptOwnerWhere(owner));
    },
    { onlyWithUsageLimit: true }
  );
}

/**
 * Records a terminal connection failure and clears the stored token set: the
 * access and refresh tokens are dropped because OpenAI has already rejected
 * them, and the status fields tell the UI to show the reconnect message.
 *
 * `is_enabled` is left alone. It is the owner's "Enabled" choice, and a
 * connection the owner turned off does not count as configured for the
 * Kilo-credits fallback setting. Disabling the row here would let every later
 * request spend Kilo credits although the owner never chose that. The `error`
 * status alone keeps routing from using the dead credential, and each request
 * the connection would have served is reported as needing a reconnect.
 *
 * The caller passes the connection it decided on, and the database to write
 * through. The refresh path calls this inside the transaction that holds the
 * `SELECT ... FOR UPDATE` row lock, so a reconnect that lands between the
 * rejected token exchange and this write cannot be erased by a stale failure.
 * `sealingKey` is created before that lock is taken. A refresh passes
 * `terminalFailureForKeyId` so a concurrent successful rotation of that same
 * credential can supersede this failure rather than being discarded.
 */
export async function markOpenAiChatGptConnectionErrored(
  fromDb: OpenAiChatGptDatabase,
  owner: OpenAiChatGptOwner,
  connection: OpenAiChatGptConnection,
  message: string,
  sealingKey: OpenAiChatGptSealingKey,
  options: { terminalFailureForKeyId?: string } = {}
): Promise<void> {
  const { refresh_token: _refreshToken, ...withoutTokens } = connection;
  const errored: OpenAiChatGptConnection = {
    ...withoutTokens,
    access_token: '',
    expires_at: 0,
    status: 'error',
    error_message: message,
    error_at: new Date().toISOString(),
  };

  await fromDb
    .update(openai_chatgpt_connections)
    .set(sealOpenAiChatGptConnection(errored, sealingKey, options))
    .where(openAiChatGptOwnerWhere(owner));
  invalidateOpenAiChatGptConnectionCaches(owner);
}

/** A refusal by OpenAI of the account behind one stored credential. */
export type OpenAiChatGptRefusal = {
  /** The access token of the refused request. */
  accessToken: string;
  /**
   * The key id of the stored credential that sent `accessToken`, from token resolution or
   * the save. Null when the caller does not know it; the refusal is then matched by
   * decrypting the row, which needs the KMS service.
   */
  credentialKeyId: string | null;
  message: string;
};

/**
 * Records OpenAI's refusal of the connected account, or its revocation of the stored access
 * token, under the given message. Only the credential that served the refused request is
 * marked: a reconnect or token refresh since then sealed a new one, which can hold a different,
 * eligible account and must not be erased by a stale refusal. A missing row is a no-op.
 *
 * OpenAI says the refused account fails every later request, so the refusal must take
 * effect even while the KMS service is unavailable. When the payload cannot be decrypted or
 * a data key cannot be created, the refused credential is cleared from a row still holding it:
 * the row then holds no tokens and reads as disconnected instead of showing the refusal reason.
 * The row itself is kept, enabled: deleting it would leave no configured route, and the request
 * would then run on Kilo credits whatever the owner's fallback setting says. An enabled row
 * without a payload is refused as not connected until the owner reconnects.
 */
export async function markOpenAiChatGptNotEligible(
  owner: OpenAiChatGptOwner,
  refusal: OpenAiChatGptRefusal
): Promise<void> {
  const sealingKey = await createOpenAiChatGptConnectionSealingKey(
    owner,
    OPENAI_CHATGPT_ELIGIBILITY_KMS_ACTOR
  ).catch((error: unknown) => {
    console.error(
      '[openai-chatgpt] no data key for the refusal; clearing the refused credential: %s (%s)',
      error instanceof Error ? error.name : 'UnknownError',
      openAiChatGptOwnerKey(owner)
    );
    return null;
  });

  await db.transaction(async tx => {
    const row = await readOpenAiChatGptConnectionRow(tx, owner, { forUpdate: true });
    if (!row) return;
    const storedKeyId = row.encrypted_connection_envelope?.key_id ?? null;
    if (refusal.credentialKeyId !== null && storedKeyId !== refusal.credentialKeyId) return;

    const clearRefusedCredential = () =>
      tx
        .update(openai_chatgpt_connections)
        .set({ encrypted_connection_envelope: null })
        .where(openAiChatGptOwnerWhere(owner));

    // The key id already names the refused credential, and without a data key the refusal
    // cannot be sealed, so the credential is cleared either way: decrypting it would only hold the
    // row lock across another KMS round trip, which during an outage waits out its budget.
    if (!sealingKey && refusal.credentialKeyId !== null) {
      await clearRefusedCredential();
      return;
    }

    const read = await readOpenAiChatGptConnection(row);
    if (read.kind === 'unreadable') {
      // Without a key id the stored credential cannot be matched without decrypting it.
      const matched = refusal.credentialKeyId !== null;
      console.error(
        matched
          ? '[openai-chatgpt] refusal: stored connection unreadable; clearing the refused credential: %s (%s)'
          : '[openai-chatgpt] refusal not applied: stored connection unreadable: %s (%s)',
        causeNameOf(read.cause),
        openAiChatGptOwnerKey(owner)
      );
      if (matched) await clearRefusedCredential();
      return;
    }
    const { connection } = read;
    if (!connection || connection.access_token !== refusal.accessToken) return;

    if (!sealingKey) {
      await clearRefusedCredential();
      return;
    }
    await markOpenAiChatGptConnectionErrored(tx, owner, connection, refusal.message, sealingKey);
  });
  invalidateOpenAiChatGptConnectionCaches(owner);
}
