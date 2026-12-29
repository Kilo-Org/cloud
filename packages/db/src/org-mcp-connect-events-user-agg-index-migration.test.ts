/**
 * Guards the concurrent covering index on
 * `organization_mcp_connect_events` for the per-server user aggregate. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type IndexDefinition,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0614_org_mcp_connect_events_user_agg_index';
const PREVIOUS_TAG = '0613_cli_sessions_user_ordering_indexes';
const PREVIOUS_WHEN = 1798466464954;
const TABLE_NAME = 'organization_mcp_connect_events';
const COVERING_INDEX = 'IDX_org_mcp_connect_events_org_id_dec_client_user_created';
const COVERING_COLUMNS = [
  'organization_id',
  'identity_key',
  'decision',
  'client',
  'kilo_user_id',
  'created_at',
] as const;

type SnapshotIndex = {
  name: string;
  columns: { expression: string; isExpression: boolean; asc: boolean; nulls: string }[];
  isUnique: boolean;
  concurrently: boolean;
  method: string;
  with: Record<string, unknown>;
};

type SnapshotTable = { indexes: Record<string, SnapshotIndex> };

function hasCoveringConnectionUsersIndex(index: IndexDefinition | undefined): boolean {
  return (
    index !== undefined &&
    index.unique === false &&
    index.concurrently === true &&
    index.where === null &&
    index.columns.length === COVERING_COLUMNS.length &&
    COVERING_COLUMNS.every((column, position) => index.columns[position] === column)
  );
}

type ConnectEvent = {
  organization_id: string;
  identity_key: string;
  decision: 'allowed' | 'denied';
  client: string;
  kilo_user_id: string;
  created_at: string;
};

type ConnectionUserFilter = {
  organizationId: string;
  identityKey: string;
  decision?: 'allowed' | 'denied';
  client?: string;
};

type ConnectionUserGroup = {
  userId: string;
  client: string;
  decision: string;
  connects: number;
  lastSeenAt: string;
};

const INDEX_ENTRY_WORK = 1;
const HEAP_FETCH_WORK = 4;

/**
 * Deterministic structural work model for `connectionUsers`. The covering index
 * supplies the user, client, decision, and created_at from index entries alone,
 * so matching events incur no heap fetches. Any index missing at least one of
 * those columns requires one heap fetch per matching retained event.
 */
function connectionUsersWork(
  hasCoveringIndex: boolean,
  events: ConnectEvent[],
  filter: ConnectionUserFilter
): {
  workCount: number;
  users: ConnectionUserGroup[];
  indexEntriesScanned: number;
  heapFetches: number;
} {
  let indexEntriesScanned = 0;
  let heapFetches = 0;
  const groups = new Map<string, ConnectionUserGroup>();

  for (const event of events) {
    if (
      event.organization_id !== filter.organizationId ||
      event.identity_key !== filter.identityKey
    ) {
      continue;
    }
    if (filter.decision !== undefined && event.decision !== filter.decision) continue;
    if (filter.client !== undefined && event.client !== filter.client) continue;

    indexEntriesScanned++;
    if (!hasCoveringIndex) heapFetches++;

    const key = `${event.kilo_user_id}\u0000${event.client}\u0000${event.decision}`;
    const existing = groups.get(key);
    if (existing) {
      existing.connects++;
      if (event.created_at > existing.lastSeenAt) existing.lastSeenAt = event.created_at;
    } else {
      groups.set(key, {
        userId: event.kilo_user_id,
        client: event.client,
        decision: event.decision,
        connects: 1,
        lastSeenAt: event.created_at,
      });
    }
  }

  const users = [...groups.values()]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.userId.localeCompare(b.userId))
    .slice(0, 200);
  const workCount = indexEntriesScanned * INDEX_ENTRY_WORK + heapFetches * HEAP_FETCH_WORK;
  return { workCount, users, indexEntriesScanned, heapFetches };
}

describe('organization_mcp_connect_events user aggregate index migration', () => {
  it('declares the concurrent six-column covering index and preserves existing indexes', () => {
    const declared = declaredIndexDefinitions(schema.organization_mcp_connect_events);
    expect(declared.get(COVERING_INDEX)).toEqual({
      columns: [...COVERING_COLUMNS],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: null,
    });

    const indexes = indexDefinitions(schema.organization_mcp_connect_events);
    expect(indexes.get('IDX_org_mcp_connect_events_org_identity')).toEqual({
      columns: ['organization_id', 'identity_key', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_org_mcp_connect_events_org_created')).toEqual({
      columns: ['organization_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_org_mcp_connect_events_created_at')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_org_mcp_connect_events_org_identity_decision_client_user')).toEqual({
      columns: ['organization_id', 'identity_key', 'decision', 'client', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_org_mcp_connect_events_org_identity_decision_client_created')).toEqual({
      columns: ['organization_id', 'identity_key', 'decision', 'client', 'created_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');

    expect(entry.idx).toBe(614);
    expect(previous.tag).toBe(PREVIOUS_TAG);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot<{
      id: string;
      tables: Record<string, SnapshotTable>;
    }>(previous.idx);
    expect(
      previousSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[COVERING_INDEX]
    ).toBeUndefined();

    const currentSnapshot = readSnapshot<{
      prevId: string;
      tables: Record<string, SnapshotTable>;
    }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[COVERING_INDEX]).toEqual({
      name: COVERING_INDEX,
      columns: [
        'organization_id',
        'identity_key',
        'decision',
        'client',
        'kilo_user_id',
        'created_at',
      ].map(expression => ({
        expression,
        isExpression: false,
        asc: true,
        nulls: 'last',
      })),
      isUnique: false,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out a retry-safe concurrent build with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${COVERING_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${COVERING_INDEX}" ON "${TABLE_NAME}" USING btree ("organization_id","identity_key","decision","client","kilo_user_id","created_at");`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('eliminates per-row heap fetches for every connectionUsers filter combination', () => {
    const indexes = indexDefinitions(schema.organization_mcp_connect_events);
    expect(hasCoveringConnectionUsersIndex(indexes.get(COVERING_INDEX))).toBe(true);
    expect(
      hasCoveringConnectionUsersIndex(
        indexes.get('IDX_org_mcp_connect_events_org_identity_decision_client_user')
      )
    ).toBe(false);
    expect(
      hasCoveringConnectionUsersIndex(
        indexes.get('IDX_org_mcp_connect_events_org_identity_decision_client_created')
      )
    ).toBe(false);

    const base = Date.parse('2026-10-01T00:00:00.000Z');
    const events: ConnectEvent[] = Array.from({ length: 20_000 }, (_, index) => ({
      organization_id: index % 5 === 0 ? 'other-org' : 'org-1',
      identity_key: index % 7 === 0 ? 'npm:other' : 'remote:https://mcp.example.com/mcp',
      decision: index % 2 === 0 ? 'denied' : 'allowed',
      client: index % 3 === 0 ? 'vscode' : 'cli',
      kilo_user_id: `deleted-user-${index % 250}`,
      created_at: new Date(base + index * 1_000).toISOString(),
    }));

    let coveredWork = 0;
    let uncoveredWork = 0;
    let coveredHeapFetches = 0;
    let uncoveredHeapFetches = 0;
    const filterExtras: Pick<ConnectionUserFilter, 'decision' | 'client'>[] = [
      {},
      { decision: 'denied' },
      { client: 'vscode' },
      { decision: 'denied', client: 'vscode' },
    ];
    for (const extra of filterExtras) {
      const filter: ConnectionUserFilter = {
        organizationId: 'org-1',
        identityKey: 'remote:https://mcp.example.com/mcp',
        ...extra,
      };
      const covered = connectionUsersWork(true, events, filter);
      const uncovered = connectionUsersWork(false, events, filter);

      expect(covered.users).toEqual(uncovered.users);
      expect(covered.indexEntriesScanned).toBeGreaterThan(0);
      expect(covered.heapFetches).toBe(0);
      expect(uncovered.heapFetches).toBe(covered.indexEntriesScanned);

      coveredWork += covered.workCount;
      uncoveredWork += uncovered.workCount;
      coveredHeapFetches += covered.heapFetches;
      uncoveredHeapFetches += uncovered.heapFetches;
    }

    expect(coveredHeapFetches).toBe(0);
    expect(uncoveredHeapFetches).toBeGreaterThan(0);
    expect(uncoveredWork).toBe(coveredWork * (1 + HEAP_FETCH_WORK));
    expect(coveredWork).toBeLessThanOrEqual(uncoveredWork / 2);
  });
});
