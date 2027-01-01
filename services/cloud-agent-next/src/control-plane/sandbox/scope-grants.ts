import { eq, inArray, sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import {
  persistedSessionCredentialGrantSchema,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import { retireAcceptedHandlesSync, type SyncAcceptedHandleStorage } from './accepted-handles.js';
import { scopeGrants } from './sqlite-schema.js';

type GrantDatabase = Pick<ReturnType<typeof drizzle>, 'select' | 'insert' | 'delete'>;

/** Durable Object SQLite allows at most 32 bound parameters per query. */
const SCOPE_GRANT_ID_BATCH_SIZE = 32;

/** A readable persisted grant, or null for a row this version cannot interpret. */
function parsePersistedGrant(raw: string): SessionCredentialGrant | null {
  try {
    const parsed = persistedSessionCredentialGrantSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function scopeGrantId(grant: SessionCredentialGrant): string {
  return `${grant.scopeId}:${grant.kilo.runtimeProxy === undefined ? 'legacy' : 'runtime'}`;
}

export function readScopeGrant(db: GrantDatabase, id: string): SessionCredentialGrant | null {
  const row = db.select().from(scopeGrants).where(eq(scopeGrants.id, id)).get();
  return row === undefined ? null : parsePersistedGrant(row.grant);
}

/**
 * Batch-loads readable grants for the given IDs in one query, validating each
 * unique row at most once. Missing or unreadable rows are absent from the map.
 */
export function readScopeGrantsByIds(
  db: GrantDatabase,
  ids: readonly string[]
): Map<string, SessionCredentialGrant> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return new Map();
  const grants = new Map<string, SessionCredentialGrant>();
  for (let start = 0; start < uniqueIds.length; start += SCOPE_GRANT_ID_BATCH_SIZE) {
    const batch = uniqueIds.slice(start, start + SCOPE_GRANT_ID_BATCH_SIZE);
    const rows = db
      .select({ id: scopeGrants.id, grant: scopeGrants.grant })
      .from(scopeGrants)
      .where(inArray(scopeGrants.id, batch))
      .all();
    for (const row of rows) {
      const grant = parsePersistedGrant(row.grant);
      if (grant !== null) grants.set(row.id, grant);
    }
  }
  return grants;
}

type ColdStartRoute = {
  grant: string | null;
  state: string;
  credential_source: number;
};

/**
 * True when a cold start must retire stored routes and scope grants: any
 * readable scope grant is uncontained, or a credential-bearing ready route
 * references a missing or unreadable scope grant. Referenced rows and
 * unreferenced rows whose raw JSON marks `containmentEnabled: false` are the
 * only rows validated.
 */
export function scopeGrantsRequireColdStartRetirement(
  db: GrantDatabase,
  routes: readonly ColdStartRoute[]
): boolean {
  const referencedIds = new Set<string>();
  for (const route of routes) {
    if (route.grant?.trimStart().startsWith('{') === true) return true;
    if (route.state === 'ready' && Boolean(route.credential_source)) {
      if (route.grant === null) return true;
      referencedIds.add(route.grant);
    }
  }
  const rows = db
    .select({
      id: scopeGrants.id,
      grant: scopeGrants.grant,
      uncontainedCandidate: sql<number>`case when json_valid(${scopeGrants.grant}) and json_type(${scopeGrants.grant}, '$.containmentEnabled') = 'false' then 1 else 0 end`,
    })
    .from(scopeGrants)
    .all();
  const seenIds = new Set<string>();
  for (const row of rows) {
    seenIds.add(row.id);
    const referenced = referencedIds.has(row.id);
    if (!referenced && row.uncontainedCandidate !== 1) continue;
    const grant = parsePersistedGrant(row.grant);
    if (referenced) {
      if (grant === null || grant.containmentEnabled === false) return true;
    } else if (grant?.containmentEnabled === false) return true;
  }
  for (const id of referencedIds) {
    if (!seenIds.has(id)) return true;
  }
  return false;
}

export function listScopeGrants(db: GrantDatabase): SessionCredentialGrant[] {
  return db
    .select()
    .from(scopeGrants)
    .all()
    .flatMap(row => {
      const grant = parsePersistedGrant(row.grant);
      return grant === null ? [] : [grant];
    });
}

export function writeScopeGrant(db: GrantDatabase, grant: SessionCredentialGrant): void {
  const row = { id: scopeGrantId(grant), grant: JSON.stringify(grant) };
  db.insert(scopeGrants).values(row).onConflictDoUpdate({ target: scopeGrants.id, set: row }).run();
}

/**
 * Removes sessions from every scope grant and retires the accepted-handle set
 * of any grant that lost its last member. The table is scanned once and each
 * affected grant is filtered and written once. Both writes run in the caller's
 * `transactionSync`, so the SQL delete and the KV retirement commit together.
 */
export function removeScopeMembers(
  db: GrantDatabase,
  store: SyncAcceptedHandleStorage,
  sessionIds: readonly string[]
): void {
  const removed = new Set(sessionIds);
  if (removed.size === 0) return;
  for (const grant of listScopeGrants(db)) {
    const members = grant.members.filter(member => !removed.has(member.sessionId));
    if (members.length === grant.members.length) continue;
    const id = scopeGrantId(grant);
    if (members.length === 0) {
      db.delete(scopeGrants).where(eq(scopeGrants.id, id)).run();
      retireAcceptedHandlesSync(store, id);
      continue;
    }
    const capabilities = Object.fromEntries(
      Object.entries(grant.kilo.capabilities).filter(([id]) => !removed.has(id))
    );
    const runtimeProxy = grant.kilo.runtimeProxy
      ? {
          ...grant.kilo.runtimeProxy,
          members: grant.kilo.runtimeProxy.members.filter(member => !removed.has(member.sessionId)),
        }
      : undefined;
    writeScopeGrant(db, {
      ...grant,
      members,
      kilo: {
        ...grant.kilo,
        capabilities,
        ...(runtimeProxy ? { runtimeProxy } : {}),
      },
    });
  }
}

/**
 * Removes a session from every scope grant and retires the accepted-handle set
 * of any grant that lost its last member. Both writes run in the caller's
 * `transactionSync`, so the SQL delete and the KV retirement commit together.
 */
export function removeScopeMember(
  db: GrantDatabase,
  store: SyncAcceptedHandleStorage,
  sessionId: string
): void {
  removeScopeMembers(db, store, [sessionId]);
}

/** Deletes every scope grant and the whole accepted-handle side store together. */
export function retireScopeGrants(db: GrantDatabase, store: SyncAcceptedHandleStorage): void {
  db.delete(scopeGrants)
    .where(sql`1 = 1`)
    .run();
  retireAcceptedHandlesSync(store);
}
