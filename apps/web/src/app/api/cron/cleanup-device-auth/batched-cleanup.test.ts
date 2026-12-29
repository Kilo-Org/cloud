/* eslint-disable drizzle/enforce-delete-with-where */
import { beforeEach, describe, expect, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core/dialect';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE,
  DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES,
  cleanupExpiredDeviceAuthRequests,
} from '@/lib/device-auth/device-auth';
import {
  DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE,
  DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES,
  cleanupExpiredDeviceRefreshTokens,
} from '@/lib/auth/device-sessions';
import {
  PASSKEY_CLEANUP_BATCH_SIZE,
  PASSKEY_CLEANUP_MAX_BATCHES,
  cleanupExpiredPasskeyRows,
} from '@/lib/auth/passkey';
import {
  PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_BATCH_SIZE,
  PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_MAX_BATCHES,
  deleteExpiredPasskeyManagementAuthorizations,
} from '@/lib/auth/passkey-management';
import {
  PENDING_AUTH_LINK_CLEANUP_BATCH_SIZE,
  PENDING_AUTH_LINK_CLEANUP_MAX_BATCHES,
  cleanupExpiredPendingAuthLinks,
} from '@/lib/auth/pending-link';
import {
  CHAOS_AUTH_CODE_CLEANUP_BATCH_SIZE,
  CHAOS_AUTH_CODE_CLEANUP_MAX_BATCHES,
  cleanupExpiredChaosAuthCodes,
} from '@/lib/chaos-auth/chaos-auth-code';
import {
  GITHUB_INSTALL_STATE_CLEANUP_BATCH_SIZE,
  GITHUB_INSTALL_STATE_CLEANUP_MAX_BATCHES,
  cleanupExpiredInstallStates,
} from '@/lib/integrations/github/install-state';
import {
  APP_SHELL_HANDOFF_TOKEN_CLEANUP_BATCH_SIZE,
  APP_SHELL_HANDOFF_TOKEN_CLEANUP_MAX_BATCHES,
  cleanupExpiredAppShellHandoffTokens,
} from '@/lib/app-shell/handoff-token';
import {
  STEP_UP_CLEANUP_BATCH_SIZE,
  STEP_UP_CLEANUP_MAX_BATCHES,
  cleanupExpiredSessionStepUpRows,
} from '@kilocode/web-shared/lib/admin/step-up-store';
import {
  WEB_SESSION_REVOCATION_CLEANUP_BATCH_SIZE,
  WEB_SESSION_REVOCATION_CLEANUP_MAX_BATCHES,
  cleanupExpiredWebSessionRevocations,
} from '@kilocode/web-shared/lib/web-session-revocation';
import {
  BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE,
  BROWSER_AUTHORITY_CLEANUP_MAX_BATCHES,
  cleanupExpiredBrowserAuthorityRows,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    delete: jest.fn(),
    execute: jest.fn(),
    insert: jest.fn(),
    select: jest.fn(),
    transaction: jest.fn(),
    update: jest.fn(),
  },
}));

jest.mock('@/lib/auth/uts-account-import', () => ({
  recordAcceptedUtsAccountImport: jest.fn(),
  settleExpiredUtsAuthHandoffs: jest.fn(async () => undefined),
}));

const mockExecute = jest.mocked(db.execute);
const mockDelete = jest.mocked(db.delete);
const mockTransaction = jest.mocked(db.transaction);

type TableExpectation = {
  table: string;
  primaryKey: string;
  predicates: string[];
  orderBy: string;
};

type CleanupCase = {
  name: string;
  batchSize: number;
  maxBatches: number;
  tables: TableExpectation[];
  run: () => Promise<unknown>;
  expected: (rowsPerTable: number) => unknown;
};

const CASES: CleanupCase[] = [
  {
    name: 'cleanupExpiredDeviceAuthRequests',
    batchSize: DEVICE_AUTH_REQUEST_CLEANUP_BATCH_SIZE,
    maxBatches: DEVICE_AUTH_REQUEST_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'device_auth_requests',
        primaryKey: 'id',
        predicates: ['expires_at <='],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredDeviceAuthRequests(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredDeviceRefreshTokens',
    batchSize: DEVICE_REFRESH_TOKEN_CLEANUP_BATCH_SIZE,
    maxBatches: DEVICE_REFRESH_TOKEN_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'device_refresh_tokens',
        primaryKey: 'token_hash',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredDeviceRefreshTokens(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredPasskeyRows',
    batchSize: PASSKEY_CLEANUP_BATCH_SIZE,
    maxBatches: PASSKEY_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'passkey_challenges',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
      {
        table: 'passkey_sign_in_tickets',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
      {
        table: 'passkey_management_authorizations',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredPasskeyRows(),
    expected: rows => ({
      challenges: rows,
      tickets: rows,
      managementAuthorizations: rows,
    }),
  },
  {
    name: 'deleteExpiredPasskeyManagementAuthorizations',
    batchSize: PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_BATCH_SIZE,
    maxBatches: PASSKEY_MANAGEMENT_AUTHORIZATION_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'passkey_management_authorizations',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => deleteExpiredPasskeyManagementAuthorizations('2026-01-01T00:00:00.000Z'),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredPendingAuthLinks',
    batchSize: PENDING_AUTH_LINK_CLEANUP_BATCH_SIZE,
    maxBatches: PENDING_AUTH_LINK_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'pending_auth_links',
        primaryKey: 'id',
        predicates: ["expires_at < NOW() - INTERVAL '1 day'"],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredPendingAuthLinks(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredChaosAuthCodes',
    batchSize: CHAOS_AUTH_CODE_CLEANUP_BATCH_SIZE,
    maxBatches: CHAOS_AUTH_CODE_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'chaos_auth_codes',
        primaryKey: 'code_hash',
        predicates: ['expires_at <= NOW()'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredChaosAuthCodes(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredInstallStates',
    batchSize: GITHUB_INSTALL_STATE_CLEANUP_BATCH_SIZE,
    maxBatches: GITHUB_INSTALL_STATE_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'github_install_states',
        primaryKey: 'token',
        predicates: ['expires_at <= NOW()'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredInstallStates(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredAppShellHandoffTokens',
    batchSize: APP_SHELL_HANDOFF_TOKEN_CLEANUP_BATCH_SIZE,
    maxBatches: APP_SHELL_HANDOFF_TOKEN_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'app_shell_handoff_tokens',
        primaryKey: 'id',
        predicates: ['expires_at <= NOW() OR consumed_at IS NOT NULL'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredAppShellHandoffTokens(),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredSessionStepUpRows',
    batchSize: STEP_UP_CLEANUP_BATCH_SIZE,
    maxBatches: STEP_UP_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'session_step_up_challenges',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
      {
        table: 'session_step_up_proofs',
        primaryKey: 'id',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredSessionStepUpRows(new Date('2026-01-01T00:00:00.000Z')),
    expected: rows => ({ challenges: rows, proofs: rows }),
  },
  {
    name: 'cleanupExpiredWebSessionRevocations',
    batchSize: WEB_SESSION_REVOCATION_CLEANUP_BATCH_SIZE,
    maxBatches: WEB_SESSION_REVOCATION_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'web_session_revoked_sessions',
        primaryKey: 'session_id_hash',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredWebSessionRevocations(new Date('2026-01-01T00:00:00.000Z')),
    expected: rows => rows,
  },
  {
    name: 'cleanupExpiredBrowserAuthorityRows',
    batchSize: BROWSER_AUTHORITY_CLEANUP_BATCH_SIZE,
    maxBatches: BROWSER_AUTHORITY_CLEANUP_MAX_BATCHES,
    tables: [
      {
        table: 'web_browser_authorities',
        primaryKey: 'binding_hash',
        predicates: [
          'reservation_hash IS NULL',
          'reservation_expires_at <= now()',
          'binding_expires_at <',
        ],
        orderBy: 'binding_expires_at ASC',
      },
      {
        table: 'web_browser_continuations',
        primaryKey: 'proof_hash',
        predicates: ['expires_at <'],
        orderBy: 'expires_at ASC',
      },
    ],
    run: () => cleanupExpiredBrowserAuthorityRows(new Date('2026-01-01T00:00:00.000Z')),
    expected: () => undefined,
  },
];

function executedQueries() {
  return mockExecute.mock.calls.map(([query]) => {
    const { sql, params } = new PgDialect().sqlToQuery(query as SQL);
    return { sql, params };
  });
}

function deleteQueriesForTable(table: string) {
  return executedQueries().filter(query => query.sql.includes(`DELETE FROM "${table}"`));
}

describe.each(CASES)('$name batched cleanup', cleanupCase => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExecute.mockResolvedValue({ rowCount: 0 } as never);
  });

  test('deletes expired rows in indexed bounded batches without RETURNING', async () => {
    mockExecute.mockResolvedValue({ rowCount: 1 } as never);

    await cleanupCase.run();

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    for (const table of cleanupCase.tables) {
      const queries = deleteQueriesForTable(table.table);
      expect(queries.length).toBeGreaterThanOrEqual(1);
      for (const query of queries) {
        expect(query.sql).toContain(`DELETE FROM "${table.table}"`);
        expect(query.sql).toContain(`${table.primaryKey} = ANY (ARRAY(`);
        expect(query.sql).toContain(`SELECT ${table.primaryKey} FROM "${table.table}"`);
        for (const predicate of table.predicates) {
          expect(query.sql).toContain(predicate);
        }
        expect(query.sql).toContain(`ORDER BY ${table.orderBy}`);
        expect(query.sql).toContain('LIMIT');
        expect(query.sql).toContain('FOR UPDATE SKIP LOCKED');
        expect(query.sql).not.toContain('RETURNING');
        expect(query.params).toContain(cleanupCase.batchSize);
      }
    }
  });

  test('stops after a partial batch and returns its row count', async () => {
    mockExecute.mockResolvedValue({ rowCount: 1 } as never);

    const result = await cleanupCase.run();

    for (const table of cleanupCase.tables) {
      expect(deleteQueriesForTable(table.table)).toHaveLength(1);
    }
    expect(result).toEqual(cleanupCase.expected(1));
  });

  test('accumulates a full batch then stops on a partial batch', async () => {
    const callsPerTable = new Map<string, number>();
    mockExecute.mockImplementation((async (query: unknown) => {
      const { sql } = new PgDialect().sqlToQuery(query as SQL);
      const table = cleanupCase.tables.find(entry => sql.includes(`DELETE FROM "${entry.table}"`));
      if (!table) return { rowCount: 0 };
      const call = callsPerTable.get(table.table) ?? 0;
      callsPerTable.set(table.table, call + 1);
      return { rowCount: call === 0 ? cleanupCase.batchSize : 2 };
    }) as never);

    const result = await cleanupCase.run();

    for (const table of cleanupCase.tables) {
      expect(deleteQueriesForTable(table.table)).toHaveLength(2);
    }
    expect(result).toEqual(cleanupCase.expected(cleanupCase.batchSize + 2));
  });

  test('caps full batches at maxBatches per table', async () => {
    mockExecute.mockResolvedValue({ rowCount: cleanupCase.batchSize } as never);

    const result = await cleanupCase.run();

    for (const table of cleanupCase.tables) {
      expect(deleteQueriesForTable(table.table)).toHaveLength(cleanupCase.maxBatches);
    }
    expect(result).toEqual(cleanupCase.expected(cleanupCase.batchSize * cleanupCase.maxBatches));
  });
});

describe('cleanupExpiredBrowserAuthorityRows stage order', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('deletes expired authorities before continuations without a transaction', async () => {
    mockExecute.mockResolvedValue({ rowCount: 1 } as never);

    await cleanupExpiredBrowserAuthorityRows(new Date('2026-01-01T00:00:00.000Z'));

    const queries = executedQueries();
    const authorityIndexes = queries.flatMap((query, index) =>
      query.sql.includes('DELETE FROM "web_browser_authorities"') ? [index] : []
    );
    const continuationIndexes = queries.flatMap((query, index) =>
      query.sql.includes('DELETE FROM "web_browser_continuations"') ? [index] : []
    );

    expect(mockTransaction).not.toHaveBeenCalled();
    expect(authorityIndexes).toHaveLength(1);
    expect(continuationIndexes).toHaveLength(1);
    expect(Number(authorityIndexes[0])).toBeLessThan(Number(continuationIndexes[0]));
  });
});
