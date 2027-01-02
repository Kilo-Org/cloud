import type { WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { inArray, sql } from 'drizzle-orm';

export type PersonalLineage = { id: string; parent: string | null; root: string };
export type PersonalLineageWitnessNode = { id: string; parent: string | null };
export type PersonalLineageWitness = readonly PersonalLineageWitnessNode[];
export type PersonalRelayLineage = PersonalLineage & { witness: PersonalLineageWitness };
export type PersonalLineageWitnessRecord = {
  sessionId: string;
  witness: PersonalLineageWitness;
};
export type PersonalLineageWitnessRow = {
  session_id: string;
  parent_session_id: string | null;
  kilo_user_id: string;
  organization_id: string | null;
};

/** Short absolute lifetime for a cached personal lineage read. */
export const PERSONAL_LINEAGE_CACHE_TTL_MS = 5_000;
/** Maximum sessions cached in one UserConnectionDO. */
export const PERSONAL_LINEAGE_CACHE_MAX_ENTRIES = 256;
/** Maximum total ancestor witness nodes retained by one cache. */
export const PERSONAL_LINEAGE_CACHE_MAX_TOTAL_WITNESS_NODES = 4_096;
/** A lineage with more nodes than this is resolved fresh but never cached. */
export const PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES = 128;
/**
 * Hard maximum ancestry nodes walked in SQL. Deliberately decoupled from the
 * cache entry witness limit: lineages deeper than the cache limit still resolve
 * fresh and are only left out of the cache, while chains beyond this hard bound
 * fail closed as unresolved.
 */
export const PERSONAL_RELAY_LINEAGE_MAX_DEPTH = 1_024;

const emptyLineage: ReadonlyMap<string, PersonalLineage> = new Map();
const emptyWitnessLineage: ReadonlyMap<string, PersonalRelayLineage> = new Map();

type LineageRow = PersonalLineage & { path?: readonly string[] | null };

function witnessFromRow(
  row: LineageRow,
  rowsById: ReadonlyMap<string, LineageRow>
): PersonalLineageWitness | undefined {
  if (Array.isArray(row.path) && row.path.length > 0) {
    const path = row.path.map(id => String(id));
    return path.map((id, index) => ({
      id,
      parent: index + 1 < path.length ? (path[index + 1] ?? null) : null,
    }));
  }
  // Older mocks and callers may supply only the root row fields. Follow the
  // returned rows when present, and fall back to the reported root otherwise.
  const chain: PersonalLineageWitnessNode[] = [];
  const seen = new Set<string>();
  let current: LineageRow | undefined = row;
  while (current) {
    if (seen.has(current.id)) return undefined;
    seen.add(current.id);
    chain.push({ id: current.id, parent: current.parent });
    if (current.parent === null) return chain;
    if (seen.has(current.parent)) return undefined;
    const next = rowsById.get(current.parent);
    if (next) {
      current = next;
      continue;
    }
    if (current.parent === row.root) {
      chain.push({ id: row.root, parent: null });
      return chain;
    }
    return undefined;
  }
  return undefined;
}

async function readPersonalRelayLineageRows(
  db: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionIds: string[]
): Promise<ReadonlyMap<string, PersonalRelayLineage>> {
  if (sessionIds.length === 0) return emptyWitnessLineage;
  const { rows } = await db.execute<LineageRow>(sql`
    WITH RECURSIVE lineage(id, parent, ancestor, ancestor_parent, depth) AS (
      SELECT session_id, parent_session_id, session_id, parent_session_id, 1
      FROM ${cli_sessions_v2}
      WHERE ${inArray(cli_sessions_v2.session_id, sessionIds)}
        AND kilo_user_id = ${kiloUserId} AND organization_id IS NULL
      UNION
      SELECT lineage.id, lineage.parent, p.session_id, p.parent_session_id,
             lineage.depth + 1
      FROM lineage JOIN ${cli_sessions_v2} AS p ON p.session_id = lineage.ancestor_parent
      WHERE p.kilo_user_id = ${kiloUserId} AND p.organization_id IS NULL
        AND lineage.depth < ${PERSONAL_RELAY_LINEAGE_MAX_DEPTH}
    )
    SELECT id, parent,
           (array_agg(ancestor ORDER BY depth DESC))[1] AS root,
           array_agg(ancestor ORDER BY depth) AS path
    FROM lineage
    GROUP BY id, parent
    HAVING bool_or(ancestor_parent IS NULL)
  `);
  const rowsById = new Map(rows.map(row => [row.id, row]));
  const result = new Map<string, PersonalRelayLineage>();
  for (const row of rows) {
    const witness = witnessFromRow(row, rowsById);
    if (!witness) continue;
    result.set(row.id, { id: row.id, parent: row.parent, root: row.root, witness });
  }
  return result;
}

export async function readPersonalRelayLineage(
  db: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionIds: string[]
): Promise<ReadonlyMap<string, PersonalLineage>> {
  if (sessionIds.length === 0) return emptyLineage;
  const lineages = await readPersonalRelayLineageRows(db, kiloUserId, sessionIds);
  const result = new Map<string, PersonalLineage>();
  for (const [id, lineage] of lineages) {
    result.set(id, { id: lineage.id, parent: lineage.parent, root: lineage.root });
  }
  return result;
}

export async function readPersonalRelayLineageWithWitnesses(
  db: Pick<WorkerDb, 'execute'>,
  kiloUserId: string,
  sessionIds: string[]
): Promise<ReadonlyMap<string, PersonalRelayLineage>> {
  return readPersonalRelayLineageRows(db, kiloUserId, sessionIds);
}

type CacheEntry = {
  kiloUserId: string;
  sessionId: string;
  lineage: PersonalRelayLineage;
  expiresAt: number;
  witnessNodes: number;
};

type PersonalRelayLineageCacheOptions = {
  ttlMs?: number;
  maxEntries?: number;
  maxTotalWitnessNodes?: number;
  maxEntryWitnessNodes?: number;
  now?: () => number;
};

/**
 * Bounded, short-lived cache of successful personal relay lineage reads.
 * Entries expire at a fixed absolute time (reads do not extend the TTL) and a
 * generation guard prevents an invalidated lookup started earlier from
 * repopulating the cache. Missing sessions and failed reads are never cached.
 */
export class PersonalRelayLineageCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxTotalWitnessNodes: number;
  private readonly maxEntryWitnessNodes: number;
  private readonly now: () => number;
  private generation = 0;
  private totalWitnessNodes = 0;

  constructor(options: PersonalRelayLineageCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? PERSONAL_LINEAGE_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? PERSONAL_LINEAGE_CACHE_MAX_ENTRIES;
    this.maxTotalWitnessNodes =
      options.maxTotalWitnessNodes ?? PERSONAL_LINEAGE_CACHE_MAX_TOTAL_WITNESS_NODES;
    this.maxEntryWitnessNodes =
      options.maxEntryWitnessNodes ?? PERSONAL_LINEAGE_CACHE_MAX_ENTRY_WITNESS_NODES;
    this.now = options.now ?? Date.now;
  }

  private key(kiloUserId: string, sessionId: string): string {
    return `${kiloUserId}\u0000${sessionId}`;
  }

  generationFor(_kiloUserId: string): number {
    return this.generation;
  }

  get(kiloUserId: string, sessionId: string): PersonalRelayLineage | undefined {
    const key = this.key(kiloUserId, sessionId);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.removeEntry(key, entry);
      return undefined;
    }
    return entry.lineage;
  }

  setIfCurrent(
    kiloUserId: string,
    sessionId: string,
    lineage: PersonalRelayLineage,
    generation: number
  ): boolean {
    if (generation !== this.generation) return false;
    const witnessNodes = lineage.witness.length;
    if (
      witnessNodes === 0 ||
      witnessNodes > this.maxEntryWitnessNodes ||
      witnessNodes > this.maxTotalWitnessNodes
    ) {
      return false;
    }
    const key = this.key(kiloUserId, sessionId);
    const existing = this.entries.get(key);
    if (existing) this.removeEntry(key, existing);
    this.pruneExpired();
    while (
      this.entries.size >= this.maxEntries ||
      this.totalWitnessNodes + witnessNodes > this.maxTotalWitnessNodes
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (!oldest) break;
      this.removeEntry(oldestKey, oldest);
    }
    this.entries.set(key, {
      kiloUserId,
      sessionId,
      lineage,
      expiresAt: this.now() + this.ttlMs,
      witnessNodes,
    });
    this.totalWitnessNodes += witnessNodes;
    return true;
  }

  evict(kiloUserId: string, sessionId: string): void {
    const key = this.key(kiloUserId, sessionId);
    const entry = this.entries.get(key);
    if (entry) this.removeEntry(key, entry);
    this.generation += 1;
  }

  /** Clear cached lineages for one user, or every cached user when omitted. */
  invalidate(kiloUserId?: string): void {
    for (const [key, entry] of this.entries) {
      if (kiloUserId === undefined || entry.kiloUserId === kiloUserId) {
        this.removeEntry(key, entry);
      }
    }
    this.generation += 1;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) {
      if (now >= entry.expiresAt) this.removeEntry(key, entry);
    }
  }

  private removeEntry(key: string, entry: CacheEntry): void {
    this.entries.delete(key);
    this.totalWitnessNodes -= entry.witnessNodes;
  }
}

/**
 * Validate one complete ordered ancestry witness against the locked rows read
 * by the relay fence. Every node must still belong to the personal owner, have
 * no organization, and point to the next witness node (and the root to null).
 */
export function validatePersonalLineageWitness(
  kiloUserId: string,
  sessionId: string,
  witness: PersonalLineageWitness,
  rows: ReadonlyMap<string, PersonalLineageWitnessRow>
): boolean {
  if (witness.length === 0 || witness[0]?.id !== sessionId) return false;
  for (let index = 0; index < witness.length; index += 1) {
    const node = witness[index];
    if (!node) return false;
    const nextId = index + 1 < witness.length ? (witness[index + 1]?.id ?? null) : null;
    if (node.parent !== nextId) return false;
    if (index === witness.length - 1 && node.parent !== null) return false;
    const row = rows.get(node.id);
    if (!row) return false;
    if (
      row.session_id !== node.id ||
      row.kilo_user_id !== kiloUserId ||
      row.organization_id !== null ||
      (row.parent_session_id ?? null) !== node.parent
    ) {
      return false;
    }
  }
  return true;
}
