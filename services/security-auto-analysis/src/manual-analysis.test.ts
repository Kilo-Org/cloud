import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
// Node's URL: `readFileSync` does not accept the Workers runtime's global `URL`.
import { URL } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  markSecurityAgentCommandRetriesExhausted,
  transitionSecurityAgentCommandWithCurrentState,
} from '@kilocode/db';
import { organizations } from '@kilocode/db/schema';
import type * as DbModule from '@kilocode/db';
import { getWorkerDb } from '@kilocode/db/client';
import { clearGitHubEgressRouteCacheForTest } from '@kilocode/worker-utils/github-egress-route';
import { transitionAnalysisStartLifecycle } from './analysis-start-lifecycle.js';
import {
  ensureManualAnalysisQueueRow,
  prepareActiveAnalysisRestart,
  releaseOrphanedStartReservation,
  settlePreparedActiveRestartClaim,
  transitionManualAnalysisQueueFromStart,
} from './db/queries.js';
import type * as QueriesModule from './db/queries.js';
import { InsufficientCreditsError, startSecurityAnalysis } from './launch.js';
import {
  ManualAnalysisStartRequestSchema,
  type ManualAnalysisStartCommand,
} from '@kilocode/worker-utils/security-auto-analysis-policy';
import {
  MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS,
  RetryableManualAnalysisStartError,
  consumeManualAnalysisBatch,
  processManualAnalysisStart,
  resolveManualAnalysisPrerequisites,
} from './manual-analysis.js';

vi.mock('@kilocode/db', async importOriginal => {
  const {
    isTerminalSecurityAgentCommandTransitionOutcome,
    requireSecurityAgentCommandTransitionOrTerminal,
  } = await importOriginal<typeof DbModule>();
  return {
    isTerminalSecurityAgentCommandTransitionOutcome,
    markSecurityAgentCommandRetriesExhausted: vi.fn(),
    requireSecurityAgentCommandTransitionOrTerminal,
    transitionSecurityAgentCommandWithCurrentState: vi.fn(),
  };
});
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./db/queries.js', async importOriginal => {
  const actual = await importOriginal<typeof QueriesModule>();
  return {
    ...actual,
    prepareActiveAnalysisRestart: vi.fn(),
    settlePreparedActiveRestartClaim: vi.fn(async () => undefined),
    transitionManualAnalysisQueueFromStart: vi.fn(async () => undefined),
    releaseOrphanedStartReservation: vi.fn(async () => undefined),
  };
});
vi.mock('./analysis-start-lifecycle.js', () => ({
  transitionAnalysisStartLifecycle: vi.fn(),
}));
vi.mock('./launch.js', () => ({
  InsufficientCreditsError: class InsufficientCreditsError extends Error {},
  startSecurityAnalysis: vi.fn(),
}));

const command: ManualAnalysisStartCommand = {
  schemaVersion: 1,
  commandId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  findingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  owner: { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  actorUserId: 'user-123',
};

const finding = {
  platform_integration_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  id: command.findingId,
  owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  owned_by_user_id: null,
  repo_full_name: 'kilo/repo',
  source: 'dependabot',
  source_id: '42',
  severity: 'high',
};

/**
 * Fake db for the serialized manual admission flow. `transaction(work)` runs
 * `work(tx)`, where `tx` locks the owner-state row (`admissionOps` records the
 * lock/insert/combined operations) and then resolves the single combined CTE
 * via `execute` from the admission options. The outer db resolves the
 * post-admission reads in order: finding lookup (static `finding`), actor row,
 * config row.
 */
function fakeAdmissionDb(options: {
  admissionAnalysisStatus: string | null;
  admissionFindingStatus?: string;
  inflightTotal?: number | string;
  admissionStatements?: unknown[];
  admissionOps?: string[];
  ownerStateExists?: boolean;
  admissionLease?: boolean;
  actorRow?: unknown;
  configRow?: unknown;
  queueRowId?: string | null;
  auditRows?: unknown[];
  writes?: unknown[];
  findingRow?: unknown;
}) {
  const updateReturning = vi.fn(async () =>
    options.queueRowId ? [{ id: options.queueRowId }] : []
  );
  const updateSet = vi.fn((values: unknown) => {
    options.writes?.push({ kind: 'update', values });
    return { where: () => ({ returning: updateReturning }) };
  });

  function makeTxExecutor() {
    let ownerLocked = options.ownerStateExists !== false;
    return {
      select: () => {
        options.admissionOps?.push('lock');
        const rows = ownerLocked ? [{ id: 'owner-state-row' }] : [];
        ownerLocked = true;
        return {
          from: () => ({
            where: () => ({
              for: () => ({ limit: async () => rows }),
            }),
          }),
        };
      },
      execute: async (statement: unknown) => {
        options.admissionStatements?.push(statement);
        options.admissionOps?.push('combined');
        const status = options.admissionAnalysisStatus;
        let kind: string;
        if (
          options.admissionFindingStatus !== undefined &&
          options.admissionFindingStatus !== 'open'
        ) {
          kind = 'not_eligible';
        } else if (status === 'running') {
          kind = 'in_progress';
        } else if (status === 'pending') {
          kind = 'pre_reserved';
        } else if (Number(options.inflightTotal ?? 0) >= 3) {
          kind = 'owner_cap';
        } else if (options.admissionLease === false) {
          kind = 'in_progress';
        } else {
          kind = 'leased';
        }
        return { rows: [{ kind }] };
      },
      insert: () => ({
        values: () => ({
          onConflictDoNothing: async () => {
            options.admissionOps?.push('insert');
          },
        }),
      }),
      update: () => ({ set: updateSet }),
    };
  }

  let outerSelectCount = 0;
  const db = {
    select: () => {
      outerSelectCount += 1;
      if (outerSelectCount === 1) {
        // getSecurityFindingById
        return {
          from: () => ({ where: () => ({ limit: async () => [options.findingRow ?? finding] }) }),
        };
      }
      if (options.actorRow !== undefined && outerSelectCount === 2) {
        return {
          from: () => ({ where: () => ({ limit: async () => [options.actorRow] }) }),
        };
      }
      return {
        from: () => ({ where: () => ({ limit: async () => [options.configRow ?? {}] }) }),
      };
    },
    insert: () => ({
      values: (values: unknown) => {
        options.auditRows?.push(values);
        options.writes?.push({ kind: 'insert', values });
        return {
          onConflictDoUpdate: () => ({
            returning: async () => (options.queueRowId ? [{ id: options.queueRowId }] : []),
          }),
        };
      },
    }),
    update: () => ({ set: updateSet }),
    execute: vi.fn(async () => ({ rows: [] })),
    transaction: async (work: (tx: never) => Promise<unknown>) => work(makeTxExecutor() as never),
  };
  return db;
}

function routeLookupFailureDb(admissionOptions: Parameters<typeof fakeAdmissionDb>[0]) {
  const baseDb = fakeAdmissionDb(admissionOptions);
  return {
    ...baseDb,
    select: () => {
      const chain = baseDb.select();
      return {
        ...chain,
        from: (table: unknown) => {
          if (table === organizations) {
            return {
              where: () => ({
                limit: async () => {
                  throw new Error('route lookup database unavailable');
                },
              }),
            };
          }
          return (chain as { from: (table: unknown) => unknown }).from(table);
        },
      };
    },
  };
}

function routeFailureEnv(): CloudflareEnv {
  return {
    ...manualStartEnv(),
    GIT_TOKEN_SERVICE: {
      getTokenForRepositoryId: async () => ({ success: true, token: 'github-token' }),
    },
  } as unknown as CloudflareEnv;
}

function manualStartEnv(): CloudflareEnv {
  return {
    GIT_TOKEN_SERVICE: {
      getTokenForRepo: async () => ({
        success: true,
        token: 'github-token',
        installationId: 'installation-123',
        accountLogin: 'kilo',
        appType: 'standard',
      }),
    },
    NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
    ENVIRONMENT: 'development',
    INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
    CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
  } as unknown as CloudflareEnv;
}

beforeEach(() => {
  clearGitHubEgressRouteCacheForTest();
  vi.mocked(startSecurityAnalysis).mockReset();
  vi.mocked(prepareActiveAnalysisRestart).mockReset();
  vi.mocked(settlePreparedActiveRestartClaim).mockReset();
  vi.mocked(settlePreparedActiveRestartClaim).mockResolvedValue(undefined);
  vi.mocked(transitionManualAnalysisQueueFromStart).mockReset();
  vi.mocked(transitionManualAnalysisQueueFromStart).mockResolvedValue(undefined);
  vi.mocked(releaseOrphanedStartReservation).mockReset();
  vi.mocked(releaseOrphanedStartReservation).mockResolvedValue(undefined);
  vi.mocked(transitionAnalysisStartLifecycle).mockReset();
  vi.mocked(transitionAnalysisStartLifecycle).mockResolvedValue({ transitioned: true });
  vi.mocked(getWorkerDb).mockReturnValue({} as never);
  vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValue({
    transitioned: true,
    command: {
      id: command.commandId,
      command_type: 'start_analysis',
      origin: 'manual',
      owned_by_organization_id: command.owner.organizationId ?? null,
      owned_by_user_id: null,
      finding_id: command.findingId,
      result_metadata: { actorUserId: command.actorUserId },
      status: 'running',
    },
  } as never);
  vi.mocked(markSecurityAgentCommandRetriesExhausted).mockResolvedValue({
    transitioned: true,
    command: {},
  } as never);
});

describe('ManualAnalysisStartRequestSchema', () => {
  it('accepts schemaVersion 1 and rejects any other version', () => {
    const request = {
      schemaVersion: 1,
      findingId: command.findingId,
      owner: command.owner,
      actorUserId: command.actorUserId,
    };

    expect(ManualAnalysisStartRequestSchema.safeParse(request).success).toBe(true);
    const drifted = ManualAnalysisStartRequestSchema.safeParse({ ...request, schemaVersion: 2 });
    expect(drifted.success).toBe(false);
  });
});

describe('processManualAnalysisStart', () => {
  it('rejects manual starts for findings owned by another tenant', async () => {
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                ...finding,
                owned_by_organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              },
            ],
          }),
        }),
      }),
    };

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'finding-missing' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('enforces owner cap before claiming a manual queue row', async () => {
    const statements: unknown[] = [];
    const operations: string[] = [];
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      inflightTotal: 3,
      admissionStatements: statements,
      admissionOps: operations,
      queueRowId: null,
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'owner-cap' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();

    expect(operations).toEqual(['lock', 'combined']);
    expect(statements).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(statements[0] as never);
    expect(query.sql).not.toContain('LEFT JOIN');
    expect(query.sql).not.toMatch(/\)\s*OR\s*\(/);
    expect(query.sql.match(/f\.owned_by_organization_id =/g)).toHaveLength(2);
    expect(query.sql.match(/q\.owned_by_organization_id =/g)).toHaveLength(1);
    expect(query.sql).toContain("f.analysis_status IN ('pending', 'running')");
    expect(query.sql).toContain('f.analysis_status IS NULL');
    expect(query.sql).toContain("q.queue_status IN ('pending', 'running')");
    expect(query.sql).toContain('f.id <>');
    expect(query.sql).toContain('q.finding_id <>');
    expect(query.sql).toContain('INNER JOIN security_findings f ON f.id = q.finding_id');
    expect(query.sql).toContain('UPDATE security_findings');
    expect(query.sql).toContain("analysis_status = 'pending'");
    expect(query.sql).toMatch(/\(SELECT total FROM inflight\) < \$/);
    expect(query.sql).not.toContain('<= $');
    expect(query.params).toEqual([
      command.findingId,
      command.owner.organizationId,
      command.findingId,
      command.owner.organizationId,
      command.owner.organizationId,
      command.findingId,
      command.findingId,
      3,
      3,
    ]);
  });

  it('coerces a string inflight total and renders user owner predicates', async () => {
    const statements: unknown[] = [];
    const userOwner = { userId: 'user-owner-456' };
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      inflightTotal: '3',
      admissionStatements: statements,
      actorRow: { id: 'user-123', api_token_pepper: null },
      findingRow: {
        ...finding,
        owned_by_organization_id: null,
        owned_by_user_id: userOwner.userId,
      },
      queueRowId: null,
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command: { ...command, owner: userOwner },
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'owner-cap' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();

    const query = new PgDialect().sqlToQuery(statements[0] as never);
    expect(query.sql).not.toContain('LEFT JOIN');
    expect(query.sql.match(/f\.owned_by_user_id =/g)).toHaveLength(2);
    expect(query.sql.match(/q\.owned_by_user_id =/g)).toHaveLength(1);
    expect(query.sql).not.toContain('owned_by_organization_id =');
    expect(query.sql).not.toMatch(/f\.owned_by_user_id = \$\d+::uuid/);
    expect(query.sql).not.toMatch(/q\.owned_by_user_id = \$\d+::uuid/);
    expect(query.sql).toContain('f.analysis_status IS NULL');
    expect(query.sql).toContain("f.analysis_status IN ('pending', 'running')");
    expect(query.sql).toContain("q.queue_status IN ('pending', 'running')");
    expect(query.sql).toMatch(/\(SELECT total FROM inflight\) < \$/);
    expect(query.sql).not.toContain('<= $');
    expect(query.params).toEqual([
      command.findingId,
      userOwner.userId,
      command.findingId,
      userOwner.userId,
      userOwner.userId,
      command.findingId,
      command.findingId,
      3,
      3,
    ]);
  });

  it('accepts a pre-reserved pending finding without a second cap count', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: 'pending',
      inflightTotal: 99,
      queueRowId: 'queue-row',
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({ success: true, token: 'github-token' }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command,
      })
    ).resolves.toEqual({ status: 'started' });

    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        preReserved: true,
        finding: expect.objectContaining({ id: finding.id }),
      })
    );
  });

  it('treats a running finding as an in-progress duplicate', async () => {
    const db = fakeAdmissionDb({ admissionAnalysisStatus: 'running', queueRowId: null });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'duplicate' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('skips the launch lease for both pre-reserved and worker-leased admission', async () => {
    const preReservedStatements: unknown[] = [];
    const preReservedDb = fakeAdmissionDb({
      admissionAnalysisStatus: 'pending',
      queueRowId: 'queue-row',
      admissionStatements: preReservedStatements,
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });
    await processManualAnalysisStart({
      db: preReservedDb as never,
      isFinalAttempt: false,
      env: {
        GIT_TOKEN_SERVICE: { getTokenForRepo: async () => ({ success: true, token: 't' }) },
        NEXTAUTH_SECRET: { get: async () => 's' },
        ENVIRONMENT: 'development',
        INTERNAL_API_SECRET: { get: async () => 's' },
        CALLBACK_TOKEN_SECRET: { get: async () => 's' },
      } as unknown as CloudflareEnv,
      command,
    });
    expect(preReservedStatements).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(preReservedStatements[0] as never).sql).toContain(
      'UPDATE security_findings'
    );

    vi.mocked(startSecurityAnalysis).mockClear();
    const unreservedStatements: unknown[] = [];
    const unreservedDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row',
      admissionStatements: unreservedStatements,
    });
    await processManualAnalysisStart({
      db: unreservedDb as never,
      isFinalAttempt: false,
      env: {
        GIT_TOKEN_SERVICE: { getTokenForRepo: async () => ({ success: true, token: 't' }) },
        NEXTAUTH_SECRET: { get: async () => 's' },
        ENVIRONMENT: 'development',
        INTERNAL_API_SECRET: { get: async () => 's' },
        CALLBACK_TOKEN_SECRET: { get: async () => 's' },
      } as unknown as CloudflareEnv,
      command,
    });
    expect(unreservedStatements).toHaveLength(1);
    expect(new PgDialect().sqlToQuery(unreservedStatements[0] as never).sql).toContain(
      'UPDATE security_findings'
    );
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ preReserved: true })
    );
  });

  it('locks owner state before conditionally inserting on the cold path', async () => {
    const hotOperations: string[] = [];
    const hotDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      actorRow: null,
      admissionOps: hotOperations,
    });
    await expect(
      processManualAnalysisStart({
        db: hotDb as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'actor-missing' });
    expect(hotOperations).toEqual(['lock', 'combined']);

    const coldOperations: string[] = [];
    const coldDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      actorRow: null,
      ownerStateExists: false,
      admissionOps: coldOperations,
    });
    await expect(
      processManualAnalysisStart({
        db: coldDb as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'actor-missing' });
    expect(coldOperations).toEqual(['lock', 'insert', 'lock', 'combined']);
  });

  it('rejects manual starts when the analysis actor is missing', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row',
      actorRow: null,
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'actor-missing' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('rejects duplicate manual starts after an active queue row wins admission', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      admissionLease: false,
      queueRowId: null,
      actorRow: { id: 'user-123', api_token_pepper: null },
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        env: {} as CloudflareEnv,
        command,
        isFinalAttempt: false,
      })
    ).resolves.toEqual({ status: 'duplicate' });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('settles queued manual starts when the GitHub token is unavailable', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-token',
      actorRow: { id: 'user-123', api_token_pepper: null },
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: false,
              reason: 'token missing',
            }),
          },
        } as unknown as CloudflareEnv,
        command,
      })
    ).resolves.toEqual({ status: 'token-missing' });

    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, command.findingId);
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('persists actor-selected model context in Worker launch and audit metadata', async () => {
    const auditRows: unknown[] = [];
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const db = {
      ...fakeAdmissionDb({
        admissionAnalysisStatus: null,
        queueRowId: 'queue-row',
        actorRow: { id: 'user-123', api_token_pepper: null },
        configRow: {
          config: {
            analysis_mode: 'deep',
            triage_model_slug: 'config/triage',
            analysis_model_slug: 'config/analysis',
          },
        },
        auditRows,
      }),
      execute,
    };
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command: {
          ...command,
          requestedModels: { triageModel: 'request/triage', analysisModel: 'request/analysis' },
          forceSandbox: true,
          retrySandboxOnly: true,
        },
      })
    ).resolves.toEqual({ status: 'started' });

    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUser: { id: 'user-123', api_token_pepper: null },
        triageModel: 'request/triage',
        analysisModel: 'request/analysis',
        analysisMode: 'deep',
        callbackTokenSecret: 'callback-token-secret',
        forceSandbox: true,
        retrySandboxOnly: true,
        lifecycleClaim: expect.objectContaining({
          source: 'manual',
          findingId: command.findingId,
          claimToken: expect.any(String),
        }),
      })
    );
    const auditRow = auditRows.find(
      row =>
        typeof row === 'object' && row !== null && (row as { action?: string }).action !== undefined
    );
    expect(auditRow).toMatchObject({
      actor_id: 'user-123',
      metadata: {
        model: 'request/analysis',
        triageModel: 'request/triage',
        analysisModel: 'request/analysis',
        analysisMode: 'deep',
      },
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('resolves a manual start by the finding repository ID, not its stored name', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row',
      actorRow: { id: 'user-123', api_token_pepper: null },
      findingRow: { ...finding, repo_full_name: 'kilo/old-name', provider_repository_id: '4242' },
    });
    const getTokenForRepositoryId = vi.fn(async () => ({ success: true, token: 'github-token' }));
    const getTokenForRepo = vi.fn(async () => ({ success: true, token: 'github-token' }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) =>
        String(input) === 'https://api.github.com/repositories/4242'
          ? Response.json({ id: 4242, full_name: 'kilo/new-name' })
          : new Response('Not Found', { status: 404 })
      )
    );
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    try {
      await expect(
        processManualAnalysisStart({
          db: db as never,
          isFinalAttempt: false,
          env: {
            ...manualStartEnv(),
            GIT_TOKEN_SERVICE: { getTokenForRepositoryId, getTokenForRepo },
          } as unknown as CloudflareEnv,
          command,
        })
      ).resolves.toEqual({ status: 'started' });
    } finally {
      vi.unstubAllGlobals();
    }

    expect(getTokenForRepositoryId).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryId: 4242,
        expectedIntegrationId: finding.platform_integration_id,
      })
    );
    expect(getTokenForRepo).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({ githubToken: 'github-token', githubRepo: 'kilo/new-name' })
    );
  });

  it('replays a route lookup failure as a retryable manual start', async () => {
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-route',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: routeFailureEnv(),
        command,
      })
    ).rejects.toBeInstanceOf(RetryableManualAnalysisStartError);

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    expect(transitionManualAnalysisQueueFromStart).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
  });

  it('settles the manual claim and releases its reservation when route failure exhausts retries', async () => {
    const writes: unknown[] = [];
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-route-final',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
      writes,
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: true,
        env: routeFailureEnv(),
        command,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'TEMP_TOKEN_FAILURE' });

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
    const claim = writes.find(
      entry =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { kind?: string }).kind === 'insert'
    ) as { values?: { claim_token?: string } } | undefined;
    expect(claim?.values?.claim_token).toEqual(expect.any(String));
    expect(transitionManualAnalysisQueueFromStart).toHaveBeenCalledWith(db, {
      findingId: finding.id,
      claimToken: claim?.values?.claim_token,
      status: 'failed',
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'GitHub egress route lookup failed',
    });
    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, finding.id);
  });

  it('restarts an active run without owner capacity and keeps interruption best-effort', async () => {
    let selectCount = 0;
    const auditRows: unknown[] = [];
    const db = {
      select: () => {
        selectCount += 1;
        if (selectCount === 1) {
          return {
            from: () => ({
              where: () => ({
                limit: async () => [
                  {
                    ...finding,
                    status: 'open',
                    analysis_status: 'running',
                    session_id: 'agent-old-session',
                  },
                ],
              }),
            }),
          };
        }
        if (selectCount === 2) {
          return {
            from: () => ({
              where: () => ({ limit: async () => [{ id: 'user-123', api_token_pepper: null }] }),
            }),
          };
        }
        return {
          from: () => ({
            where: () => ({
              limit: async () => [
                {
                  config: {
                    analysis_mode: 'shallow',
                    triage_model_slug: 'config/triage',
                    analysis_model_slug: 'config/analysis',
                  },
                },
              ],
            }),
          }),
        };
      },
      insert: () => ({
        values: async (values: unknown) => {
          auditRows.push(values);
        },
      }),
    };
    const cloudAgentFetch = vi.fn().mockRejectedValue(new Error('interrupt unavailable'));
    vi.mocked(prepareActiveAnalysisRestart).mockResolvedValue({
      status: 'ready',
      claimToken: `manual-restart:${command.commandId}`,
      oldCloudAgentSessionId: 'agent-old-session',
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
          CLOUD_AGENT_NEXT: { fetch: cloudAgentFetch },
        } as unknown as CloudflareEnv,
        command: { ...command, restartActive: true },
      })
    ).resolves.toEqual({ status: 'started', resultCode: 'ANALYSIS_RESTART_STARTED' });

    expect(selectCount).toBe(3);
    expect(prepareActiveAnalysisRestart).toHaveBeenCalledWith(db, {
      findingId: command.findingId,
      owner: { type: 'org', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      commandId: command.commandId,
    });
    expect(cloudAgentFetch).toHaveBeenCalledTimes(1);
    const interruptRequest = cloudAgentFetch.mock.calls[0]?.[0];
    expect(interruptRequest).toBeInstanceOf(Request);
    if (!(interruptRequest instanceof Request)) throw new Error('Expected interrupt request');
    await expect(interruptRequest.json()).resolves.toEqual({ sessionId: 'agent-old-session' });
    expect(startSecurityAnalysis).toHaveBeenCalledWith(
      expect.objectContaining({
        forceSandbox: true,
        retrySandboxOnly: true,
        lifecycleClaim: {
          source: 'manual',
          findingId: command.findingId,
          claimToken: `manual-restart:${command.commandId}`,
        },
      })
    );
    expect(auditRows[0]).toMatchObject({
      metadata: {
        restartActive: true,
        triageOnly: false,
      },
    });
  });

  it('leaves active run untouched when restart prerequisites fail', async () => {
    let selectCount = 0;
    const db = {
      select: () => {
        selectCount += 1;
        if (selectCount === 1) {
          return { from: () => ({ where: () => ({ limit: async () => [finding] }) }) };
        }
        if (selectCount === 2) {
          return {
            from: () => ({
              where: () => ({ limit: async () => [{ id: 'user-123', api_token_pepper: null }] }),
            }),
          };
        }
        return {
          from: () => ({
            where: () => ({ limit: async () => [{ config: { analysis_mode: 'auto' } }] }),
          }),
        };
      },
    };

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({ success: false, reason: 'no_installation_found' }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command: { ...command, restartActive: true },
      })
    ).resolves.toEqual({ status: 'token-missing' });

    expect(prepareActiveAnalysisRestart).not.toHaveBeenCalled();
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('safely no-ops active restart after callback or redelivery wins', async () => {
    let selectCount = 0;
    const db = {
      select: () => {
        selectCount += 1;
        if (selectCount === 1) {
          return { from: () => ({ where: () => ({ limit: async () => [finding] }) }) };
        }
        if (selectCount === 2) {
          return {
            from: () => ({
              where: () => ({ limit: async () => [{ id: 'user-123', api_token_pepper: null }] }),
            }),
          };
        }
        return {
          from: () => ({
            where: () => ({ limit: async () => [{ config: { analysis_mode: 'auto' } }] }),
          }),
        };
      },
    };
    vi.mocked(prepareActiveAnalysisRestart).mockResolvedValue({ status: 'launch-started' });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command: { ...command, restartActive: true },
      })
    ).resolves.toEqual({ status: 'duplicate' });

    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });

  it('settles other ambiguous start failures as terminal on the first delivery', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const db = {
      ...fakeAdmissionDb({
        admissionAnalysisStatus: null,
        queueRowId: 'queue-row',
        actorRow: { id: 'user-123', api_token_pepper: null },
        configRow: { config: { analysis_mode: 'auto' } },
      }),
      execute,
    };
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'prepareSession timed out',
      failureNeedsLifecycleTransition: true,
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'START_CALL_AMBIGUOUS' });

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        claim: expect.objectContaining({ source: 'manual', findingId: command.findingId }),
        outcome: {
          type: 'start-failed',
          errorMessage: 'prepareSession timed out',
          queueStatus: 'failed',
          failureCode: 'START_CALL_AMBIGUOUS',
          incrementAttempt: false,
          nextRetryAt: null,
        },
      })
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('persists a refused start admission as a permanent failure on the queue row', async () => {
    const execute = vi.fn().mockResolvedValue({ rows: [] });
    const db = {
      ...fakeAdmissionDb({
        admissionAnalysisStatus: null,
        queueRowId: 'queue-row-refused',
        actorRow: { id: 'user-123', api_token_pepper: null },
        configRow: { config: { analysis_mode: 'auto' } },
      }),
      execute,
    };
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'Cloud Agent credit admission was refused',
      failureNeedsLifecycleTransition: true,
      failureCode: 'PERMISSION_DENIED_PERMANENT',
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'PERMISSION_DENIED_PERMANENT' });

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        claim: expect.objectContaining({ source: 'manual', findingId: command.findingId }),
        outcome: {
          type: 'start-failed',
          errorMessage: 'Cloud Agent credit admission was refused',
          queueStatus: 'failed',
          failureCode: 'PERMISSION_DENIED_PERMANENT',
          incrementAttempt: false,
          nextRetryAt: null,
        },
      })
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it('leaves the queue row and finding untouched when the admission read could not decide before the final attempt', async () => {
    const writes: unknown[] = [];
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-retry',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      writes,
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'admission unavailable',
      failureNeedsLifecycleTransition: true,
      failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: manualStartEnv(),
        command,
      })
    ).rejects.toBeInstanceOf(RetryableManualAnalysisStartError);

    // The claim upsert is the only write: the row keeps the command's claim
    // and the finding keeps its reservation, so the replay can take both back.
    expect(writes).toEqual([
      {
        kind: 'insert',
        values: expect.objectContaining({
          queue_status: 'pending',
          claimed_by_job_id: `manual:${command.commandId}`,
          claim_token: expect.any(String),
        }),
      },
    ]);
    expect(transitionAnalysisStartLifecycle).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
  });

  it('settles the final delivery of an undecided admission read as a failed queue row', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-retry',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'admission unavailable',
      failureNeedsLifecycleTransition: true,
      failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
    });

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: true,
        env: manualStartEnv(),
        command,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'REQUEUE_TEMPORARY_PRECONDITION' });

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledTimes(1);
    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        claim: expect.objectContaining({ source: 'manual', findingId: command.findingId }),
        outcome: {
          type: 'start-failed',
          errorMessage: 'admission unavailable',
          queueStatus: 'failed',
          failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
          incrementAttempt: false,
          nextRetryAt: null,
        },
      })
    );
  });

  it('settles thrown manual credit failures before preserving queue retry behavior', async () => {
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-credit',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
    });
    vi.mocked(startSecurityAnalysis).mockRejectedValue(
      new InsufficientCreditsError('Insufficient credits')
    );

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env: {
          GIT_TOKEN_SERVICE: {
            getTokenForRepo: async () => ({
              success: true,
              token: 'github-token',
              installationId: 'installation-123',
              accountLogin: 'kilo',
              appType: 'standard',
            }),
          },
          NEXTAUTH_SECRET: { get: async () => 'next-auth-secret' },
          ENVIRONMENT: 'development',
          INTERNAL_API_SECRET: { get: async () => 'internal-secret' },
          CALLBACK_TOKEN_SECRET: { get: async () => 'callback-token-secret' },
        } as unknown as CloudflareEnv,
        command,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'INSUFFICIENT_CREDITS' });

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        claim: expect.objectContaining({ source: 'manual', findingId: command.findingId }),
        outcome: {
          type: 'start-failed',
          errorMessage: 'Insufficient credits',
          queueStatus: 'failed',
          failureCode: 'INSUFFICIENT_CREDITS',
          incrementAttempt: false,
          nextRetryAt: null,
        },
      })
    );
  });

  it('launches repository, owner-config, and secret lookups concurrently before manual launch', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const gated = async <T>(name: string, value: T): Promise<T> => {
      started.push(name);
      await gate;
      return value;
    };
    const baseDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row',
      actorRow: { id: 'user-123', api_token_pepper: null },
    });
    let outerSelectCount = 0;
    const db = {
      ...baseDb,
      select: () => {
        outerSelectCount += 1;
        if (outerSelectCount === 3) {
          started.push('config');
          return {
            from: () => ({
              where: () => ({
                limit: () => gate.then(() => [{ config: { analysis_mode: 'auto' } }]),
              }),
            }),
          };
        }
        return baseDb.select();
      },
    };
    const env = {
      GIT_TOKEN_SERVICE: {
        getTokenForRepo: () => gated('repository', { success: true, token: 'github-token' }),
      },
      NEXTAUTH_SECRET: { get: () => gated('nextAuthSecret', 'next-auth-secret') },
      CALLBACK_TOKEN_SECRET: { get: () => gated('callbackTokenSecret', 'callback-token-secret') },
      ENVIRONMENT: 'development',
    } as unknown as CloudflareEnv;
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    const run = processManualAnalysisStart({
      db: db as never,
      isFinalAttempt: false,
      env,
      command,
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const launchedBeforeRelease = [...started].sort();
    release();
    await expect(run).resolves.toEqual({ status: 'started' });
    expect(launchedBeforeRelease).toEqual([
      'callbackTokenSecret',
      'config',
      'nextAuthSecret',
      'repository',
    ]);
  });

  it('launches repository, owner-config, and secret lookups concurrently on active restart', async () => {
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const gated = async <T>(name: string, value: T): Promise<T> => {
      started.push(name);
      await gate;
      return value;
    };
    const baseDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      actorRow: { id: 'user-123', api_token_pepper: null },
    });
    let outerSelectCount = 0;
    const db = {
      ...baseDb,
      select: () => {
        outerSelectCount += 1;
        if (outerSelectCount === 3) {
          started.push('config');
          return {
            from: () => ({
              where: () => ({
                limit: () => gate.then(() => [{ config: { analysis_mode: 'auto' } }]),
              }),
            }),
          };
        }
        return baseDb.select();
      },
    };
    const env = {
      GIT_TOKEN_SERVICE: {
        getTokenForRepo: () => gated('repository', { success: true, token: 'github-token' }),
      },
      NEXTAUTH_SECRET: { get: () => gated('nextAuthSecret', 'next-auth-secret') },
      CALLBACK_TOKEN_SECRET: { get: () => gated('callbackTokenSecret', 'callback-token-secret') },
      ENVIRONMENT: 'development',
    } as unknown as CloudflareEnv;
    vi.mocked(prepareActiveAnalysisRestart).mockResolvedValue({
      status: 'ready',
      claimToken: 'manual-restart:claim',
      oldCloudAgentSessionId: null,
    });
    vi.mocked(startSecurityAnalysis).mockResolvedValue({ started: true, triageOnly: false });

    const run = processManualAnalysisStart({
      db: db as never,
      isFinalAttempt: false,
      env,
      command: { ...command, restartActive: true },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const launchedBeforeRelease = [...started].sort();
    release();
    await expect(run).resolves.toEqual({
      status: 'started',
      resultCode: 'ANALYSIS_RESTART_STARTED',
    });
    expect(launchedBeforeRelease).toEqual([
      'callbackTokenSecret',
      'config',
      'nextAuthSecret',
      'repository',
    ]);
  });

  it('settles a missing repository before concurrent config and secret failures', async () => {
    const baseDb = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-token',
      actorRow: { id: 'user-123', api_token_pepper: null },
    });
    let outerSelectCount = 0;
    const db = {
      ...baseDb,
      select: () => {
        outerSelectCount += 1;
        if (outerSelectCount === 3) {
          return {
            from: () => ({
              where: () => ({
                limit: async () => {
                  throw new Error('config unavailable');
                },
              }),
            }),
          };
        }
        return baseDb.select();
      },
    };
    const env = {
      GIT_TOKEN_SERVICE: {
        getTokenForRepo: async () => ({ success: false, reason: 'token missing' }),
      },
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new Error('nextauth unavailable');
        },
      },
      CALLBACK_TOKEN_SECRET: {
        get: async () => {
          throw new Error('callback unavailable');
        },
      },
      ENVIRONMENT: 'development',
    } as unknown as CloudflareEnv;

    await expect(
      processManualAnalysisStart({
        db: db as never,
        isFinalAttempt: false,
        env,
        command,
      })
    ).resolves.toEqual({ status: 'token-missing' });
    expect(transitionManualAnalysisQueueFromStart).toHaveBeenCalledWith(db, {
      findingId: command.findingId,
      claimToken: expect.any(String),
      status: 'failed',
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });
    expect(startSecurityAnalysis).not.toHaveBeenCalled();
  });
});

describe('consumeManualAnalysisBatch', () => {
  function queueMessage(attempts = 1, body: ManualAnalysisStartCommand = command) {
    return { body, attempts, ack: vi.fn(), retry: vi.fn() };
  }

  it('persists running and terminal state before acknowledging', async () => {
    const message = queueMessage();
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              { ...finding, owned_by_organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
            ],
          }),
        }),
      }),
    };
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      1,
      db,
      expect.objectContaining({ status: 'running' })
    );
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      2,
      db,
      expect.objectContaining({ status: 'failed', resultCode: 'FINDING_UNAVAILABLE' })
    );
    expect(
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mock.invocationCallOrder[1]
    ).toBeLessThan(message.ack.mock.invocationCallOrder[0] ?? Infinity);
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('acknowledges terminal duplicate delivery without performing work', async () => {
    const message = queueMessage();
    const select = vi.fn(() => {
      throw new Error('work must not run');
    });
    vi.mocked(getWorkerDb).mockReturnValue({ select } as never);
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: { status: 'succeeded', result_code: 'ANALYSIS_LAUNCH_STARTED' },
    } as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(select).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('retries without work when running transition is rejected without terminal state', async () => {
    const message = queueMessage();
    const select = vi.fn();
    vi.mocked(getWorkerDb).mockReturnValue({ select } as never);
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: null,
    });

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(select).not.toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledTimes(1);
  });

  it('records exhausted retries before retrying final delivery to the DLQ', async () => {
    const message = queueMessage(4);
    vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
      transitioned: false,
      command: null,
    });

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(markSecurityAgentCommandRetriesExhausted).toHaveBeenCalledWith({}, command.commandId);
    expect(
      vi.mocked(markSecurityAgentCommandRetriesExhausted).mock.invocationCallOrder[0]
    ).toBeLessThan(message.retry.mock.invocationCallOrder[0] ?? Infinity);
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalledTimes(1);
  });

  it.each([
    [1, 30],
    [2, 60],
    [3, 120],
  ])(
    'replays the start on attempt %i after a %is delay when the admission read could not decide',
    async (attempts, delaySeconds) => {
      const message = queueMessage(attempts);
      const db = fakeAdmissionDb({
        admissionAnalysisStatus: null,
        queueRowId: 'queue-row',
        actorRow: { id: 'user-123', api_token_pepper: null },
        configRow: { config: { analysis_mode: 'auto' } },
      });
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      vi.mocked(startSecurityAnalysis).mockResolvedValue({
        started: false,
        error: 'admission unavailable',
        failureNeedsLifecycleTransition: true,
        failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
      });

      const infoCalls: unknown[][] = [];
      const errorCalls: unknown[][] = [];
      const info = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
        infoCalls.push(args);
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
        errorCalls.push(args);
      });
      try {
        await consumeManualAnalysisBatch(
          { messages: [message] } as never,
          {
            ...manualStartEnv(),
            HYPERDRIVE: { connectionString: 'postgres://worker' },
          } as CloudflareEnv
        );
      } finally {
        info.mockRestore();
        errorSpy.mockRestore();
      }

      expect(errorCalls).toEqual([]);
      expect(infoCalls).toEqual([
        [
          'Manual security analysis command will replay the start',
          expect.objectContaining({ attempts, max_attempts: 4 }),
        ],
      ]);
      expect(message.retry).toHaveBeenCalledWith({ delaySeconds });
      expect(message.ack).not.toHaveBeenCalled();
      // The command stays running so the next delivery replays the same payload.
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledTimes(1);
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledWith(
        db,
        expect.objectContaining({ status: 'running' })
      );
      expect(transitionAnalysisStartLifecycle).not.toHaveBeenCalled();
      expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
    }
  );

  it('replays a route lookup failure on a non-final delivery', async () => {
    const message = queueMessage(2);
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-route-replay',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        ...routeFailureEnv(),
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledTimes(1);
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ status: 'running' })
    );
    expect(transitionManualAnalysisQueueFromStart).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
    expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
  });

  it('settles the manual claim and command when route lookup retries are exhausted', async () => {
    const message = queueMessage(4);
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row-route-exhausted',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        ...routeFailureEnv(),
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(transitionManualAnalysisQueueFromStart).toHaveBeenCalledWith(db, {
      findingId: command.findingId,
      claimToken: expect.any(String),
      status: 'failed',
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'GitHub egress route lookup failed',
    });
    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, command.findingId);
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({
        status: 'failed',
        resultCode: 'TEMP_TOKEN_FAILURE',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
  });

  it('replays an active-restart route lookup failure on a non-final delivery', async () => {
    const message = queueMessage(2, { ...command, restartActive: true });
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        ...routeFailureEnv(),
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(settlePreparedActiveRestartClaim).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
    expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
  });

  it('settles a prepared active-restart claim and command when route lookup retries are exhausted', async () => {
    const message = queueMessage(4, { ...command, restartActive: true });
    const db = routeLookupFailureDb({
      admissionAnalysisStatus: null,
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
      findingRow: { ...finding, provider_repository_id: '4242' },
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        ...routeFailureEnv(),
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(settlePreparedActiveRestartClaim).toHaveBeenCalledWith(db, {
      findingId: command.findingId,
      commandId: command.commandId,
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'GitHub egress route lookup failed',
    });
    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, command.findingId);
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({
        status: 'failed',
        resultCode: 'TEMP_TOKEN_FAILURE',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
    expect(markSecurityAgentCommandRetriesExhausted).not.toHaveBeenCalled();
  });

  it('settles the command when the retryable start exhausts its delivery budget', async () => {
    const message = queueMessage(4);
    const db = fakeAdmissionDb({
      admissionAnalysisStatus: null,
      queueRowId: 'queue-row',
      actorRow: { id: 'user-123', api_token_pepper: null },
      configRow: { config: { analysis_mode: 'auto' } },
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(startSecurityAnalysis).mockResolvedValue({
      started: false,
      error: 'admission unavailable',
      failureNeedsLifecycleTransition: true,
      failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
    });

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        ...manualStartEnv(),
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(transitionAnalysisStartLifecycle).toHaveBeenCalledWith(
      db,
      expect.objectContaining({
        outcome: expect.objectContaining({
          queueStatus: 'failed',
          failureCode: 'REQUEUE_TEMPORARY_PRECONDITION',
          incrementAttempt: false,
          nextRetryAt: null,
        }),
      })
    );
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenLastCalledWith(
      db,
      expect.objectContaining({
        status: 'failed',
        resultCode: 'REQUEUE_TEMPORARY_PRECONDITION',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
    expect(message.retry).not.toHaveBeenCalled();
  });

  it.each([
    [
      'mismatched finding_id',
      { ...command, findingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
      {},
    ],
    [
      'mismatched organization owner',
      { ...command, owner: { organizationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' } },
      {},
    ],
    ['mismatched actorUserId', { ...command, actorUserId: 'attacker-user' }, {}],
    ['wrong persisted command_type', command, { command_type: 'sync' }],
  ])(
    'settles mismatched queue payload (%s) to terminal failed and releases reservation without starting analysis',
    async (_label, messageBody, persistedOverrides) => {
      const message = queueMessage(1, messageBody);
      const select = vi.fn(() => {
        throw new Error('work must not run on mismatched command');
      });
      vi.mocked(getWorkerDb).mockReturnValue({ select } as never);
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
        transitioned: true,
        command: {
          id: command.commandId,
          command_type: 'start_analysis',
          origin: 'manual',
          owned_by_organization_id: command.owner.organizationId,
          owned_by_user_id: null,
          finding_id: command.findingId,
          result_metadata: { actorUserId: command.actorUserId },
          status: 'running',
          ...persistedOverrides,
        },
      } as never);

      await consumeManualAnalysisBatch(
        { messages: [message] } as never,
        {
          HYPERDRIVE: { connectionString: 'postgres://worker' },
        } as CloudflareEnv
      );

      expect(select).not.toHaveBeenCalled();
      expect(startSecurityAnalysis).not.toHaveBeenCalled();
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenCalledTimes(2);
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        expect.objectContaining({
          commandId: command.commandId,
          fromStatuses: ['running'],
          status: 'failed',
          resultCode: 'COMMAND_PAYLOAD_MISMATCH',
        })
      );
      expect(settlePreparedActiveRestartClaim).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          findingId: command.findingId,
          commandId: command.commandId,
          failureCode: 'STATE_GUARD_REJECTED',
        })
      );
      expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(
        expect.anything(),
        command.findingId
      );
      expect(vi.mocked(releaseOrphanedStartReservation).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(transitionSecurityAgentCommandWithCurrentState).mock.invocationCallOrder[1] ??
          Infinity
      );
      expect(message.ack).toHaveBeenCalledTimes(1);
      expect(message.retry).not.toHaveBeenCalled();
    }
  );

  it.each([['non-member', []]])(
    'settles pre-deploy org command without result_metadata when actor is %s',
    async (_label, roleRows) => {
      const message = queueMessage(1, { ...command, actorUserId: 'outsider-user' });
      type QueryChain = {
        leftJoin: () => QueryChain;
        where: () => { limit: () => Promise<unknown[]> };
      };
      const queryChain: QueryChain = {
        leftJoin: vi.fn(() => queryChain),
        where: () => ({
          limit: async () => roleRows,
        }),
      };
      const db = {
        select: vi.fn(() => ({
          from: () => queryChain,
        })),
      };
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
        transitioned: true,
        command: {
          id: command.commandId,
          command_type: 'start_analysis',
          origin: 'manual',
          owned_by_organization_id: command.owner.organizationId,
          owned_by_user_id: null,
          finding_id: command.findingId,
          result_metadata: null,
          status: 'running',
        },
      } as never);

      await consumeManualAnalysisBatch(
        { messages: [message] } as never,
        {
          HYPERDRIVE: { connectionString: 'postgres://worker' },
        } as CloudflareEnv
      );

      expect(startSecurityAnalysis).not.toHaveBeenCalled();
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
        2,
        db,
        expect.objectContaining({
          commandId: command.commandId,
          fromStatuses: ['running'],
          status: 'failed',
          resultCode: 'COMMAND_PAYLOAD_MISMATCH',
        })
      );
      expect(settlePreparedActiveRestartClaim).toHaveBeenCalledWith(
        db,
        expect.objectContaining({
          findingId: command.findingId,
          commandId: command.commandId,
          failureCode: 'STATE_GUARD_REJECTED',
        })
      );
      expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, command.findingId);
      expect(message.ack).toHaveBeenCalledTimes(1);
    }
  );

  it('matches uppercase findingId and organizationId UUIDs case-insensitively and uses persisted canonical IDs', async () => {
    const uppercaseCommand: ManualAnalysisStartCommand = {
      ...command,
      findingId: command.findingId.toUpperCase(),
      owner: { organizationId: command.owner.organizationId!.toUpperCase() },
    };
    const message = queueMessage(1, uppercaseCommand);
    const db = {
      select: vi.fn(() => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              { ...finding, owned_by_organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
            ],
          }),
        }),
      })),
    };
    vi.mocked(getWorkerDb).mockReturnValue(db as never);

    await consumeManualAnalysisBatch(
      { messages: [message] } as never,
      {
        HYPERDRIVE: { connectionString: 'postgres://worker' },
      } as CloudflareEnv
    );

    expect(settlePreparedActiveRestartClaim).not.toHaveBeenCalled();
    expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
      2,
      db,
      expect.objectContaining({
        status: 'failed',
        resultCode: 'FINDING_UNAVAILABLE',
      })
    );
    expect(message.ack).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['direct org admin', [{ directRole: 'admin', inheritedRole: null }]],
    ['direct org member', [{ directRole: 'member', inheritedRole: null }]],
    ['direct org billing_manager', [{ directRole: 'billing_manager', inheritedRole: null }]],
    ['inherited parent-org owner', [{ directRole: null, inheritedRole: 'owner' }]],
  ])(
    'allows pre-deploy org command without result_metadata when actor is %s',
    async (_label, roleRows) => {
      const message = queueMessage(1, command);
      let selectCall = 0;
      type QueryChain = {
        leftJoin: () => QueryChain;
        where: () => { limit: () => Promise<unknown[]> };
      };
      const queryChain: QueryChain = {
        leftJoin: vi.fn(() => queryChain),
        where: () => ({
          limit: async () => {
            selectCall += 1;
            if (selectCall === 1) return roleRows;
            return [
              { ...finding, owned_by_organization_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
            ];
          },
        }),
      };
      const db = {
        select: vi.fn(() => ({
          from: () => queryChain,
        })),
      };
      vi.mocked(getWorkerDb).mockReturnValue(db as never);
      vi.mocked(transitionSecurityAgentCommandWithCurrentState).mockResolvedValueOnce({
        transitioned: true,
        command: {
          id: command.commandId,
          command_type: 'start_analysis',
          origin: 'manual',
          owned_by_organization_id: command.owner.organizationId,
          owned_by_user_id: null,
          finding_id: command.findingId,
          result_metadata: null,
          status: 'running',
        },
      } as never);

      await consumeManualAnalysisBatch(
        { messages: [message] } as never,
        {
          HYPERDRIVE: { connectionString: 'postgres://worker' },
        } as CloudflareEnv
      );

      expect(selectCall).toBe(2);
      expect(transitionSecurityAgentCommandWithCurrentState).toHaveBeenNthCalledWith(
        2,
        db,
        expect.objectContaining({
          status: 'failed',
          resultCode: 'FINDING_UNAVAILABLE',
        })
      );
      expect(message.ack).toHaveBeenCalledTimes(1);
    }
  );
});

describe('ensureManualAnalysisQueueRow', () => {
  it('records claimed pending manual queue state with owner and claim correlation', async () => {
    const inserted: unknown[] = [];
    const updateConfigs: unknown[] = [];
    const db = {
      insert: () => ({
        values: (values: unknown) => ({
          onConflictDoUpdate: (config: unknown) => ({
            returning: async () => {
              inserted.push(values);
              updateConfigs.push(config);
              return [{ id: 'queue-row' }];
            },
          }),
        }),
      }),
    };

    await expect(
      ensureManualAnalysisQueueRow(db as never, {
        finding: finding as never,
        claimToken: 'claim-token',
        jobId: 'manual-job',
      })
    ).resolves.toBe(true);
    expect(inserted[0]).toMatchObject({
      finding_id: command.findingId,
      owned_by_organization_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      queue_status: 'pending',
      claim_token: 'claim-token',
      claimed_by_job_id: 'manual-job',
    });
    // Manual starts may revive terminal rows or supersede unclaimed queued
    // work. Active pending/running rows remain untouched and surface as
    // duplicates.
    expect(updateConfigs[0]).toMatchObject({
      set: expect.objectContaining({
        queue_status: 'pending',
        claim_token: 'claim-token',
        claimed_by_job_id: 'manual-job',
        attempt_count: 0,
        failure_code: null,
        last_error_redacted: null,
      }),
      setWhere: expect.anything(),
    });
  });

  it('reports duplicate manual starts when an active queue row already exists', async () => {
    const db = {
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: () => ({ returning: async () => [] }),
        }),
      }),
    };

    await expect(
      ensureManualAnalysisQueueRow(db as never, {
        finding: finding as never,
        claimToken: 'claim-token',
        jobId: 'manual-job',
      })
    ).resolves.toBe(false);
  });
});

describe('manual analysis command retry budget', () => {
  it('keeps the deployed consumer retry budget equal to the handler attempt bound', () => {
    const parseErrors: ParseError[] = [];
    const config: unknown = parseJsonc(
      readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'),
      parseErrors,
      { allowTrailingComma: true }
    );
    expect(parseErrors).toEqual([]);
    const consumers = z
      .object({
        queues: z.object({
          consumers: z.array(
            z.object({
              queue: z.string(),
              max_retries: z.number(),
              dead_letter_queue: z.string().optional(),
            })
          ),
        }),
      })
      .parse(config).queues.consumers;
    const consumer = consumers.find(
      candidate => candidate.queue === 'security-manual-analysis-command-queue'
    );

    expect(consumer).toBeDefined();
    expect(consumer?.dead_letter_queue).toBe('security-manual-analysis-command-dlq');
    // The handler settles the command on the last delivery Cloudflare gives it,
    // so the queue must deliver exactly MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS
    // deliveries; a queue change that drops max_retries would otherwise retry the
    // final delivery into the dead letter queue and strand the command as running.
    expect((consumer?.max_retries ?? -1) + 1).toBe(MANUAL_ANALYSIS_COMMAND_MAX_ATTEMPTS);
  });
});

describe('resolveManualAnalysisPrerequisites', () => {
  const owner = { type: 'org', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' } as const;

  function configDb(configRow: unknown = {}) {
    return {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [configRow],
          }),
        }),
      }),
    };
  }

  it('resolves repository, config, and secrets concurrently when all lookups succeed', async () => {
    const settleRepositoryFailure = vi.fn(async () => undefined);
    const result = await resolveManualAnalysisPrerequisites({
      env: manualStartEnv(),
      db: configDb({ config: { analysis_mode: 'shallow' } }) as never,
      finding: finding as never,
      actorUserId: command.actorUserId,
      owner,
      isFinalAttempt: false,
      settleRepositoryFailure,
    });

    expect(result).toEqual({
      status: 'ready',
      repository: { token: 'github-token', githubRepo: 'kilo/repo' },
      config: expect.objectContaining({ analysis_mode: 'shallow' }),
      nextAuthSecret: 'next-auth-secret',
      callbackTokenSecret: 'callback-token-secret',
    });
    expect(settleRepositoryFailure).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
  });

  it('replays retryable repository failures before the final attempt and settles on the final attempt', async () => {
    const routeFailureOnlyDb = {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => {
              if (table === organizations) {
                throw new Error('route lookup database unavailable');
              }
              return [{}];
            },
          }),
        }),
      }),
    };
    const findingWithRepoId = { ...finding, provider_repository_id: '4242' };
    const settleRepositoryFailure = vi.fn(async () => undefined);

    await expect(
      resolveManualAnalysisPrerequisites({
        env: routeFailureEnv(),
        db: routeFailureOnlyDb as never,
        finding: findingWithRepoId as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: false,
        settleRepositoryFailure,
      })
    ).rejects.toBeInstanceOf(RetryableManualAnalysisStartError);
    expect(settleRepositoryFailure).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();

    await expect(
      resolveManualAnalysisPrerequisites({
        env: routeFailureEnv(),
        db: routeFailureOnlyDb as never,
        finding: findingWithRepoId as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: true,
        settleRepositoryFailure,
      })
    ).resolves.toEqual({ status: 'failed', resultCode: 'TEMP_TOKEN_FAILURE' });
    expect(settleRepositoryFailure).toHaveBeenCalledWith({
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: expect.any(String),
    });
    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(routeFailureOnlyDb, finding.id);
  });

  it('rethrows non-retryable repository failures without settling on the final attempt', async () => {
    const settleRepositoryFailure = vi.fn(async () => undefined);
    const env = {
      ...manualStartEnv(),
      GIT_TOKEN_SERVICE: {
        getTokenForRepo: async () => {
          throw new Error('unexpected repository lookup failure');
        },
      },
    } as unknown as CloudflareEnv;
    const db = configDb();

    await expect(
      resolveManualAnalysisPrerequisites({
        env,
        db: db as never,
        finding: finding as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: true,
        settleRepositoryFailure,
      })
    ).rejects.toThrow('unexpected repository lookup failure');
    expect(settleRepositoryFailure).not.toHaveBeenCalled();
    expect(releaseOrphanedStartReservation).not.toHaveBeenCalled();
  });

  it('settles missing repository tokens and releases the reservation', async () => {
    const settleRepositoryFailure = vi.fn(async () => undefined);
    const env = {
      ...manualStartEnv(),
      GIT_TOKEN_SERVICE: {
        getTokenForRepo: async () => ({ success: false, reason: 'no_installation_found' }),
      },
    } as unknown as CloudflareEnv;
    const db = configDb();

    await expect(
      resolveManualAnalysisPrerequisites({
        env,
        db: db as never,
        finding: finding as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: false,
        settleRepositoryFailure,
      })
    ).resolves.toEqual({ status: 'token-missing' });
    expect(settleRepositoryFailure).toHaveBeenCalledWith({
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });
    expect(releaseOrphanedStartReservation).toHaveBeenCalledWith(db, finding.id);
  });

  it('rethrows config and secret rejections after repository lookup succeeds', async () => {
    const settleRepositoryFailure = vi.fn(async () => undefined);
    const brokenConfigDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => {
              throw new Error('config lookup failed');
            },
          }),
        }),
      }),
    };

    await expect(
      resolveManualAnalysisPrerequisites({
        env: manualStartEnv(),
        db: brokenConfigDb as never,
        finding: finding as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: true,
        settleRepositoryFailure,
      })
    ).rejects.toThrow('config lookup failed');

    const brokenSecretEnv = {
      ...manualStartEnv(),
      NEXTAUTH_SECRET: {
        get: async () => {
          throw new Error('nextauth secret unavailable');
        },
      },
    } as unknown as CloudflareEnv;

    await expect(
      resolveManualAnalysisPrerequisites({
        env: brokenSecretEnv,
        db: configDb() as never,
        finding: finding as never,
        actorUserId: command.actorUserId,
        owner,
        isFinalAttempt: true,
        settleRepositoryFailure,
      })
    ).rejects.toThrow('nextauth secret unavailable');
    expect(settleRepositoryFailure).not.toHaveBeenCalled();
  });
});
