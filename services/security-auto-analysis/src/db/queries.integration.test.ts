import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  security_analysis_owner_state,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import {
  discoverDueOwners,
  ensureManualAnalysisQueueRow,
  getSecurityFindingById,
  markScheduledAnalysisRegistrationUnconfirmed,
  prepareActiveAnalysisRestart,
  reconcileStaleAnalysisQueueRows,
  releaseOrphanedStartReservation,
  settlePreparedActiveRestartClaim,
  transitionManualAnalysisQueueFromStart,
  updateQueueFromPending,
} from './queries.js';
import { transitionAnalysisCallbackLifecycle } from '../analysis-start-lifecycle.js';

const connectionString =
  process.env.POSTGRES_URL ?? 'postgres://postgres:postgres@localhost:5432/postgres';
const testUserId = `security-auto-analysis-db-${randomUUID()}`;
const testFindingIds: string[] = [];
let client: ReturnType<typeof createDrizzleClient>;

describe('security analysis durable database invariants', () => {
  beforeAll(async () => {
    client = createDrizzleClient({ connectionString, ssl: false });
    await client.db.insert(kilocode_users).values({
      id: testUserId,
      google_user_email: `${testUserId}@example.com`,
      google_user_name: 'Security Auto Analysis DB Test',
      google_user_image_url: 'https://example.com/avatar.png',
      stripe_customer_id: `cus_${randomUUID()}`,
    });
  });

  afterEach(async () => {
    if (testFindingIds.length === 0) return;
    const ids = testFindingIds.splice(0, testFindingIds.length);
    await client.db
      .delete(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, ids));
    await client.db
      .delete(security_analysis_owner_state)
      .where(eq(security_analysis_owner_state.owned_by_user_id, testUserId));
    await client.db.delete(security_findings).where(inArray(security_findings.id, ids));
  });

  afterAll(async () => {
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, testUserId));
    await client.pool.end();
  });

  it('loads complete finding evidence for audit snapshots', async () => {
    const findingId = await insertFinding('audit-snapshot-evidence');
    await client.db
      .update(security_findings)
      .set({
        cwe_ids: ['CWE-1321'],
        cvss_score: '9.8',
        dependabot_html_url:
          'https://github.com/kilo/audit-snapshot-evidence/security/dependabot/42',
        first_detected_at: '2026-03-04T12:00:00.000Z',
        fixed_at: null,
        sla_due_at: '2026-03-19T12:00:00.000Z',
        last_synced_at: '2026-03-06T12:00:00.000Z',
        analysis_completed_at: '2026-03-05T12:00:00.000Z',
      })
      .where(eq(security_findings.id, findingId));

    const finding = await getSecurityFindingById(client.db as never, findingId);
    expect(finding).toMatchObject({
      cwe_ids: ['CWE-1321'],
      cvss_score: '9.8',
      dependabot_html_url: 'https://github.com/kilo/audit-snapshot-evidence/security/dependabot/42',
      fixed_at: null,
    });
    expect(finding?.first_detected_at && new Date(finding.first_detected_at).toISOString()).toBe(
      '2026-03-04T12:00:00.000Z'
    );
    expect(finding?.sla_due_at && new Date(finding.sla_due_at).toISOString()).toBe(
      '2026-03-19T12:00:00.000Z'
    );
    expect(finding?.last_synced_at && new Date(finding.last_synced_at).toISOString()).toBe(
      '2026-03-06T12:00:00.000Z'
    );
    expect(
      finding?.analysis_completed_at && new Date(finding.analysis_completed_at).toISOString()
    ).toBe('2026-03-05T12:00:00.000Z');
  });

  it('enforces one manual queue row per finding against Postgres constraints', async () => {
    const findingId = await insertFinding('manual-unique');
    const finding = await getSecurityFindingById(client.db as never, findingId);
    expect(finding).not.toBeNull();
    if (!finding) return;

    await expect(
      ensureManualAnalysisQueueRow(client.db as never, {
        finding,
        claimToken: 'claim-token-one',
        jobId: 'manual-job-one',
      })
    ).resolves.toBe(true);
    await expect(
      ensureManualAnalysisQueueRow(client.db as never, {
        finding,
        claimToken: 'claim-token-two',
        jobId: 'manual-job-two',
      })
    ).resolves.toBe(false);

    const queueRows = await client.db
      .select({
        queueStatus: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRows).toEqual([{ queueStatus: 'pending', claimToken: 'claim-token-one' }]);
  });

  it('revives terminal manual queue rows so users can rerun analysis after completion', async () => {
    const findingId = await insertFinding('manual-rerun');
    const finding = await getSecurityFindingById(client.db as never, findingId);
    expect(finding).not.toBeNull();
    if (!finding) return;

    await expect(
      ensureManualAnalysisQueueRow(client.db as never, {
        finding,
        claimToken: 'claim-token-first',
        jobId: 'manual-job-first',
      })
    ).resolves.toBe(true);
    // Simulate the prior manual run reaching a terminal state with retry
    // metadata that must be cleared on rerun.
    await client.db
      .update(security_analysis_queue)
      .set({
        queue_status: 'failed',
        failure_code: 'START_CALL_AMBIGUOUS',
        last_error_redacted: 'prior failure',
        attempt_count: 2,
      })
      .where(eq(security_analysis_queue.finding_id, findingId));

    await expect(
      ensureManualAnalysisQueueRow(client.db as never, {
        finding,
        claimToken: 'claim-token-rerun',
        jobId: 'manual-job-rerun',
      })
    ).resolves.toBe(true);

    const queueRows = await client.db
      .select({
        queueStatus: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
        claimedByJobId: security_analysis_queue.claimed_by_job_id,
        failureCode: security_analysis_queue.failure_code,
        lastErrorRedacted: security_analysis_queue.last_error_redacted,
        attemptCount: security_analysis_queue.attempt_count,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRows).toEqual([
      {
        queueStatus: 'pending',
        claimToken: 'claim-token-rerun',
        claimedByJobId: 'manual-job-rerun',
        failureCode: null,
        lastErrorRedacted: null,
        attemptCount: 0,
      },
    ]);
  });

  it('lets manual retry supersede an unclaimed scheduled retry', async () => {
    const findingId = await insertFinding('manual-supersedes-scheduled-retry', 'failed');
    const finding = await getSecurityFindingById(client.db as never, findingId);
    expect(finding).not.toBeNull();
    if (!finding) return;

    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'queued',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      attempt_count: 2,
      next_retry_at: '2026-05-18T09:00:00.000Z',
      failure_code: 'NETWORK_TIMEOUT',
      last_error_redacted: 'prior scheduled failure',
    });

    await expect(
      ensureManualAnalysisQueueRow(client.db as never, {
        finding,
        claimToken: 'manual-claim-token',
        jobId: 'manual-job',
      })
    ).resolves.toBe(true);

    const queueRows = await client.db
      .select({
        queueStatus: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
        claimedByJobId: security_analysis_queue.claimed_by_job_id,
        failureCode: security_analysis_queue.failure_code,
        lastErrorRedacted: security_analysis_queue.last_error_redacted,
        attemptCount: security_analysis_queue.attempt_count,
        nextRetryAt: security_analysis_queue.next_retry_at,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRows).toEqual([
      {
        queueStatus: 'pending',
        claimToken: 'manual-claim-token',
        claimedByJobId: 'manual-job',
        failureCode: null,
        lastErrorRedacted: null,
        attemptCount: 0,
        nextRetryAt: null,
      },
    ]);
  });

  it('atomically fences an active run and preserves triage for restart', async () => {
    const findingId = await insertFinding('active-restart', 'running');
    const priorAnalysis = {
      analyzedAt: '2026-05-18T07:55:00.000Z',
      triage: {
        needsSandboxAnalysis: true,
        needsSandboxReasoning: 'Repository inspection required',
        suggestedAction: 'analyze_codebase' as const,
        confidence: 'high' as const,
        triageAt: '2026-05-18T07:55:00.000Z',
      },
    };
    await client.db
      .update(security_findings)
      .set({
        analysis: priorAnalysis,
        analysis_error: 'prior transient error',
        analysis_started_at: '2026-05-18T08:00:00.000Z',
        analysis_completed_at: '2026-05-18T08:05:00.000Z',
        session_id: 'agent-old-session',
        cli_session_id: 'ses-old-session',
      })
      .where(eq(security_findings.id, findingId));
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'running',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'old-job',
      claim_token: 'old-attempt-token',
      attempt_count: 3,
      reopen_requeue_count: 2,
      next_retry_at: '2026-05-18T09:00:00.000Z',
      failure_code: 'NETWORK_TIMEOUT',
      last_error_redacted: 'prior failure',
    });

    const commandId = randomUUID();
    const result = await prepareActiveAnalysisRestart(client.db as never, {
      findingId,
      owner: { type: 'user', id: testUserId },
      commandId,
    });
    if (result.status !== 'ready') throw new Error('Expected restart to be ready');
    const { claimToken } = result;
    expect(claimToken).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(claimToken).not.toBe(commandId);
    expect(result).toEqual({
      status: 'ready',
      claimToken,
      oldCloudAgentSessionId: 'agent-old-session',
    });

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
        claimedByJobId: security_analysis_queue.claimed_by_job_id,
        attemptCount: security_analysis_queue.attempt_count,
        reopenRequeueCount: security_analysis_queue.reopen_requeue_count,
        nextRetryAt: security_analysis_queue.next_retry_at,
        failureCode: security_analysis_queue.failure_code,
        lastErrorRedacted: security_analysis_queue.last_error_redacted,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRows).toEqual([
      {
        status: 'pending',
        claimToken,
        claimedByJobId: `manual-restart:${commandId}`,
        attemptCount: 0,
        reopenRequeueCount: 0,
        nextRetryAt: null,
        failureCode: null,
        lastErrorRedacted: null,
      },
    ]);

    const findingRows = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysis: security_findings.analysis,
        analysisError: security_findings.analysis_error,
        analysisStartedAt: security_findings.analysis_started_at,
        analysisCompletedAt: security_findings.analysis_completed_at,
        sessionId: security_findings.session_id,
        cliSessionId: security_findings.cli_session_id,
      })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(findingRows).toEqual([
      {
        analysisStatus: null,
        analysis: priorAnalysis,
        analysisError: null,
        analysisStartedAt: null,
        analysisCompletedAt: null,
        sessionId: null,
        cliSessionId: null,
      },
    ]);

    await expect(
      transitionAnalysisCallbackLifecycle(client.db as never, {
        findingId,
        attemptToken: 'old-attempt-token',
        outcome: {
          type: 'failed',
          errorMessage: 'late old callback',
          failureCode: 'STATE_GUARD_REJECTED',
        },
      })
    ).resolves.toEqual({ status: 'stale-attempt' });

    await expect(
      prepareActiveAnalysisRestart(client.db as never, {
        findingId,
        owner: { type: 'user', id: testUserId },
        commandId,
      })
    ).resolves.toEqual({
      status: 'ready',
      claimToken,
      oldCloudAgentSessionId: null,
    });
  });

  it('no-ops when callback terminal state wins before active restart takeover', async () => {
    const findingId = await insertFinding('active-restart-callback-won', 'completed');
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'completed',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'completed-job',
      claim_token: 'completed-attempt-token',
    });

    await expect(
      prepareActiveAnalysisRestart(client.db as never, {
        findingId,
        owner: { type: 'user', id: testUserId },
        commandId: randomUUID(),
      })
    ).resolves.toEqual({ status: 'no-op' });

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRows).toEqual([{ status: 'completed', claimToken: 'completed-attempt-token' }]);
  });

  it('treats same-command running redelivery as already launched', async () => {
    const findingId = await insertFinding('active-restart-redelivery', 'running');
    const commandId = randomUUID();
    const claimToken = `manual-restart:${commandId}`;
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'running',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: claimToken,
      claim_token: claimToken,
    });

    await expect(
      prepareActiveAnalysisRestart(client.db as never, {
        findingId,
        owner: { type: 'user', id: testUserId },
        commandId,
      })
    ).resolves.toEqual({ status: 'launch-started' });
  });

  describe('redelivery of a restart whose claim stored a random token', () => {
    // A retry or rollback must recognise the claim by its job ID and preserve the stored proof.
    async function insertRandomClaim(
      suffix: string,
      queueStatus: 'pending' | 'running',
      findingStatus: string | null
    ) {
      const findingId = await insertFinding(suffix, findingStatus);
      const commandId = randomUUID();
      const randomToken = randomUUID();
      await client.db.insert(security_analysis_queue).values({
        finding_id: findingId,
        owned_by_user_id: testUserId,
        queue_status: queueStatus,
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: `manual-restart:${commandId}`,
        claim_token: randomToken,
      });
      return { findingId, commandId, randomToken };
    }

    async function queueRow(findingId: string) {
      const [row] = await client.db
        .select({
          status: security_analysis_queue.queue_status,
          claimToken: security_analysis_queue.claim_token,
          claimedByJobId: security_analysis_queue.claimed_by_job_id,
        })
        .from(security_analysis_queue)
        .where(eq(security_analysis_queue.finding_id, findingId));
      return row;
    }

    it('reclaims a still-pending row and keeps the stored token', async () => {
      const { findingId, commandId, randomToken } = await insertRandomClaim(
        'random-restart-pending',
        'pending',
        null
      );
      await expect(
        prepareActiveAnalysisRestart(client.db as never, {
          findingId,
          owner: { type: 'user', id: testUserId },
          commandId,
        })
      ).resolves.toEqual({
        status: 'ready',
        claimToken: randomToken,
        oldCloudAgentSessionId: null,
      });
      expect(await queueRow(findingId)).toEqual({
        status: 'pending',
        claimToken: randomToken,
        claimedByJobId: `manual-restart:${commandId}`,
      });
    });

    it('answers launch-started for a running row without restarting it again', async () => {
      const { findingId, commandId, randomToken } = await insertRandomClaim(
        'random-restart-running',
        'running',
        'running'
      );
      await expect(
        prepareActiveAnalysisRestart(client.db as never, {
          findingId,
          owner: { type: 'user', id: testUserId },
          commandId,
        })
      ).resolves.toEqual({ status: 'launch-started' });
      expect(await queueRow(findingId)).toEqual({
        status: 'running',
        claimToken: randomToken,
        claimedByJobId: `manual-restart:${commandId}`,
      });
    });

    it('still treats another command as a duplicate of a pending claim', async () => {
      const { findingId, randomToken, commandId } = await insertRandomClaim(
        'random-restart-other-command',
        'pending',
        null
      );
      await expect(
        prepareActiveAnalysisRestart(client.db as never, {
          findingId,
          owner: { type: 'user', id: testUserId },
          commandId: randomUUID(),
        })
      ).resolves.toEqual({ status: 'no-op' });
      expect(await queueRow(findingId)).toEqual({
        status: 'pending',
        claimToken: randomToken,
        claimedByJobId: `manual-restart:${commandId}`,
      });
    });

    it('settles a prepared pending restart claim without touching running or other claims', async () => {
      const prepared = await insertRandomClaim('restart-settle-pending', 'pending', null);
      const running = await insertRandomClaim('restart-settle-running', 'running', 'running');
      const other = await insertRandomClaim('restart-settle-other', 'pending', null);

      await settlePreparedActiveRestartClaim(client.db as never, {
        findingId: prepared.findingId,
        commandId: prepared.commandId,
        failureCode: 'TEMP_TOKEN_FAILURE',
        errorMessage: 'GitHub egress route lookup failed',
      });
      await settlePreparedActiveRestartClaim(client.db as never, {
        findingId: running.findingId,
        commandId: running.commandId,
        failureCode: 'TEMP_TOKEN_FAILURE',
        errorMessage: 'GitHub egress route lookup failed',
      });
      await settlePreparedActiveRestartClaim(client.db as never, {
        findingId: other.findingId,
        commandId: randomUUID(),
        failureCode: 'TEMP_TOKEN_FAILURE',
        errorMessage: 'GitHub egress route lookup failed',
      });

      const [preparedRow] = await client.db
        .select({
          status: security_analysis_queue.queue_status,
          failureCode: security_analysis_queue.failure_code,
          error: security_analysis_queue.last_error_redacted,
        })
        .from(security_analysis_queue)
        .where(eq(security_analysis_queue.finding_id, prepared.findingId));
      expect(preparedRow).toEqual({
        status: 'failed',
        failureCode: 'TEMP_TOKEN_FAILURE',
        error: 'GitHub egress route lookup failed',
      });
      expect(await queueRow(running.findingId)).toEqual({
        status: 'running',
        claimToken: running.randomToken,
        claimedByJobId: `manual-restart:${running.commandId}`,
      });
      expect(await queueRow(other.findingId)).toEqual({
        status: 'pending',
        claimToken: other.randomToken,
        claimedByJobId: `manual-restart:${other.commandId}`,
      });
    });
  });

  it('upgrades a same-command pending row that holds the command-derived token to a random proof', async () => {
    const findingId = await insertFinding('active-restart-pending-redelivery', null);
    const commandId = randomUUID();
    const claimToken = `manual-restart:${commandId}`;
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: claimToken,
      claim_token: claimToken,
    });

    const result = await prepareActiveAnalysisRestart(client.db as never, {
      findingId,
      owner: { type: 'user', id: testUserId },
      commandId,
    });
    if (result.status !== 'ready') throw new Error('expected a ready restart');
    expect(result.claimToken).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
    );
    expect(result.claimToken).not.toBe(claimToken);
    const [row] = await client.db
      .select({ claimToken: security_analysis_queue.claim_token })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(row?.claimToken).toBe(result.claimToken);
  });

  it('settles a stale scheduled prepare claim without returning it to the launch queue', async () => {
    const findingId = await insertFinding('unconfirmed-prepare', 'pending');
    const [row] = await client.db
      .insert(security_analysis_queue)
      .values({
        finding_id: findingId,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: 'job-1',
        claim_token: 'claim-1',
      })
      .returning({ id: security_analysis_queue.id });
    if (!row) throw new Error('Expected a pending queue row');

    await expect(
      markScheduledAnalysisRegistrationUnconfirmed(client.db as never, {
        queueRowId: row.id,
        claimToken: 'wrong-claim',
      })
    ).resolves.toBe(false);
    await expect(
      markScheduledAnalysisRegistrationUnconfirmed(client.db as never, {
        queueRowId: row.id,
        claimToken: 'claim-1',
      })
    ).resolves.toBe(true);

    for (let pass = 0; pass < 2; pass += 1) {
      await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toMatchObject({
        requeuedPendingCount: 0,
      });
    }
    const [settled] = await client.db
      .select()
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.id, row.id));
    expect(settled).toMatchObject({
      queue_status: 'failed',
      attempt_count: 1,
      failure_code: 'START_CALL_AMBIGUOUS',
      last_error_redacted: 'Session registration could not be confirmed.',
      next_retry_at: null,
    });
    const [finding] = await client.db
      .select({
        analysis_status: security_findings.analysis_status,
        analysis_error: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(finding).toEqual({
      analysis_status: 'failed',
      analysis_error: 'Session registration could not be confirmed.',
    });
  });

  it('requeues stale pending rows and terminalizes stale running rows in real SQL', async () => {
    const pendingFindingId = await insertFinding('stale-pending');
    const runningFindingId = await insertFinding('stale-running', 'running');
    await client.db.insert(security_analysis_queue).values([
      {
        finding_id: pendingFindingId,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: 'pending-job',
        claim_token: 'pending-claim',
        updated_at: '2026-05-18T08:00:00.000Z',
      },
      {
        finding_id: runningFindingId,
        owned_by_user_id: testUserId,
        queue_status: 'running',
        severity_rank: 1,
        queued_at: '2026-05-18T06:00:00.000Z',
        claimed_at: '2026-05-18T06:00:00.000Z',
        claimed_by_job_id: 'running-job',
        claim_token: 'running-claim',
        updated_at: '2026-05-18T06:00:00.000Z',
      },
    ]);

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 1,
      failedRunningCount: 1,
    });

    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, [pendingFindingId, runningFindingId]));
    expect(queueRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          findingId: pendingFindingId,
          status: 'queued',
          failureCode: null,
        }),
        expect.objectContaining({
          findingId: runningFindingId,
          status: 'failed',
          failureCode: 'RUN_LOST',
        }),
      ])
    );
  });

  it('heals stale running queue state without downgrading a completed finding', async () => {
    const completedFindingId = await insertFinding('stale-running-completed', 'completed');
    await client.db.insert(security_analysis_queue).values({
      finding_id: completedFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'running',
      severity_rank: 1,
      queued_at: '2026-05-18T06:00:00.000Z',
      claimed_at: '2026-05-18T06:00:00.000Z',
      claimed_by_job_id: 'completed-running-job',
      claim_token: 'completed-running-claim',
      updated_at: '2026-05-18T06:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, completedFindingId));
    expect(findingRows).toEqual([{ analysisStatus: 'completed', analysisError: null }]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, completedFindingId));
    expect(queueRows).toEqual([{ status: 'completed', failureCode: null }]);
  });

  it('preserves a failed terminal finding while settling stale running queue state', async () => {
    const failedFindingId = await insertFinding('stale-running-failed', 'failed');
    await client.db
      .update(security_findings)
      .set({ analysis_error: 'Callback failure already committed' })
      .where(eq(security_findings.id, failedFindingId));
    await client.db.insert(security_analysis_queue).values({
      finding_id: failedFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'running',
      severity_rank: 1,
      queued_at: '2026-05-18T06:00:00.000Z',
      claimed_at: '2026-05-18T06:00:00.000Z',
      claimed_by_job_id: 'failed-running-job',
      claim_token: 'failed-running-claim',
      updated_at: '2026-05-18T06:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, failedFindingId));
    expect(findingRows).toEqual([
      { analysisStatus: 'failed', analysisError: 'Callback failure already committed' },
    ]);

    const queueRows = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, failedFindingId));
    expect(queueRows).toEqual([{ status: 'failed' }]);
  });

  it('preserves a failed terminal finding while settling stale pending queue state', async () => {
    const failedFindingId = await insertFinding('stale-pending-failed', 'failed');
    await client.db
      .update(security_findings)
      .set({ analysis_error: 'Start failure already committed' })
      .where(eq(security_findings.id, failedFindingId));
    await client.db.insert(security_analysis_queue).values({
      finding_id: failedFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'failed-pending-job',
      claim_token: 'failed-pending-claim',
      updated_at: '2026-05-18T08:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, failedFindingId));
    expect(findingRows).toEqual([
      { analysisStatus: 'failed', analysisError: 'Start failure already committed' },
    ]);

    const queueRows = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, failedFindingId));
    expect(queueRows).toEqual([{ status: 'failed' }]);
  });

  it('promotes a stale pending queue row when launch already advanced the finding to running', async () => {
    const runningFindingId = await insertFinding('stale-pending-running', 'running');
    await client.db.insert(security_analysis_queue).values({
      finding_id: runningFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'pending-running-job',
      claim_token: 'pending-running-claim',
      updated_at: '2026-05-18T08:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, runningFindingId));
    expect(findingRows).toEqual([{ analysisStatus: 'running' }]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, runningFindingId));
    expect(queueRows).toEqual([{ status: 'running', claimToken: 'pending-running-claim' }]);
  });

  it('heals a stale pending queue row when triage completion reached durable finding state', async () => {
    const completedFindingId = await insertFinding('stale-pending-completed', 'completed');
    await client.db.insert(security_analysis_queue).values({
      finding_id: completedFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'pending-completed-job',
      claim_token: 'pending-completed-claim',
      updated_at: '2026-05-18T08:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, completedFindingId));
    expect(findingRows).toEqual([{ analysisStatus: 'completed' }]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, completedFindingId));
    expect(queueRows).toEqual([{ status: 'completed', failureCode: null }]);
  });

  it('does not mark a stale running queue row lost when finding state has not reached running', async () => {
    const pendingFindingId = await insertFinding('stale-running-pending', 'pending');
    await client.db.insert(security_analysis_queue).values({
      finding_id: pendingFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'running',
      severity_rank: 1,
      queued_at: '2026-05-18T06:00:00.000Z',
      claimed_at: '2026-05-18T06:00:00.000Z',
      claimed_by_job_id: 'running-pending-job',
      claim_token: 'running-pending-claim',
      updated_at: '2026-05-18T06:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, pendingFindingId));
    expect(findingRows).toEqual([{ analysisStatus: 'pending' }]);

    const queueRows = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, pendingFindingId));
    expect(queueRows).toEqual([{ status: 'running' }]);
  });

  it('leaves fresh pending and running rows untouched in real SQL', async () => {
    const currentTimestamp = new Date(Date.now() - 60_000).toISOString();
    const pendingFindingId = await insertFinding('fresh-pending');
    const runningFindingId = await insertFinding('fresh-running', 'running');
    await client.db.insert(security_analysis_queue).values([
      {
        finding_id: pendingFindingId,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: currentTimestamp,
        claimed_at: currentTimestamp,
        claimed_by_job_id: 'fresh-pending-job',
        claim_token: 'fresh-pending-claim',
        updated_at: currentTimestamp,
      },
      {
        finding_id: runningFindingId,
        owned_by_user_id: testUserId,
        queue_status: 'running',
        severity_rank: 1,
        queued_at: currentTimestamp,
        claimed_at: currentTimestamp,
        claimed_by_job_id: 'fresh-running-job',
        claim_token: 'fresh-running-claim',
        updated_at: currentTimestamp,
      },
    ]);

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });

    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
      })
      .from(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, [pendingFindingId, runningFindingId]));
    expect(queueRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          findingId: pendingFindingId,
          status: 'pending',
          claimToken: 'fresh-pending-claim',
        }),
        expect.objectContaining({
          findingId: runningFindingId,
          status: 'running',
          claimToken: 'fresh-running-claim',
        }),
      ])
    );
  });

  it('keeps owner block state intact while stale pending work is requeued', async () => {
    const staleFindingId = await insertFinding('blocked-stale-pending');
    await client.db.insert(security_analysis_owner_state).values({
      owned_by_user_id: testUserId,
      blocked_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      block_reason: 'OPERATOR_PAUSE',
      consecutive_actor_resolution_failures: 2,
    });
    await client.db.insert(security_analysis_queue).values({
      finding_id: staleFindingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: 'blocked-pending-job',
      claim_token: 'blocked-pending-claim',
      updated_at: '2026-05-18T08:00:00.000Z',
    });

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 1,
      failedRunningCount: 0,
    });

    const ownerStates = await client.db
      .select({
        reason: security_analysis_owner_state.block_reason,
        failures: security_analysis_owner_state.consecutive_actor_resolution_failures,
      })
      .from(security_analysis_owner_state)
      .where(eq(security_analysis_owner_state.owned_by_user_id, testUserId));
    expect(ownerStates).toEqual([{ reason: 'OPERATOR_PAUSE', failures: 2 }]);
    await expect(discoverDueOwners(client.db as never, 10)).resolves.not.toContainEqual({
      type: 'user',
      id: testUserId,
    });
  });

  it('keeps another flow active finding lifecycle untouched when a scheduled queue claim settles', async () => {
    const terminalId = await insertFinding('queue-terminal-projection', 'pending');
    const requeueId = await insertFinding('queue-requeue-projection', 'running');
    const unstartedId = await insertFinding('queue-pre-start-failure', null);
    const preStartSkipActiveId = await insertFinding('queue-pre-start-skip-active', 'running');
    const inserted = await client.db
      .insert(security_analysis_queue)
      .values(
        [terminalId, requeueId, unstartedId, preStartSkipActiveId].map((findingId, index) => ({
          finding_id: findingId,
          owned_by_user_id: testUserId,
          queue_status: 'pending',
          severity_rank: 1,
          queued_at: '2026-05-18T08:00:00.000Z',
          claimed_at: '2026-05-18T08:00:00.000Z',
          claimed_by_job_id: `job-${index}`,
          claim_token: `claim-${index}`,
        }))
      )
      .returning({
        id: security_analysis_queue.id,
        findingId: security_analysis_queue.finding_id,
      });
    const idByFinding = new Map(inserted.map(row => [row.findingId, row.id]));
    const claimByFinding = new Map([
      [terminalId, 'claim-0'],
      [requeueId, 'claim-1'],
      [unstartedId, 'claim-2'],
      [preStartSkipActiveId, 'claim-3'],
    ]);

    await expect(
      updateQueueFromPending(client.db as never, {
        rowId: idByFinding.get(terminalId)!,
        claimToken: claimByFinding.get(terminalId)!,
        status: 'failed',
        failureCode: 'INVALID_CONFIG',
        errorMessage: 'terminal projection failure',
        incrementAttempt: true,
        nextRetryAt: null,
      })
    ).resolves.toEqual({ updated: true, attemptCount: 1 });
    await expect(
      updateQueueFromPending(client.db as never, {
        rowId: idByFinding.get(requeueId)!,
        claimToken: claimByFinding.get(requeueId)!,
        status: 'queued',
        failureCode: null,
        errorMessage: null,
        incrementAttempt: false,
        nextRetryAt: null,
      })
    ).resolves.toEqual({ updated: true, attemptCount: 0 });
    await expect(
      updateQueueFromPending(client.db as never, {
        rowId: idByFinding.get(unstartedId)!,
        claimToken: claimByFinding.get(unstartedId)!,
        status: 'failed',
        failureCode: 'INVALID_CONFIG',
        errorMessage: 'pre-start failure',
        incrementAttempt: true,
        nextRetryAt: null,
      })
    ).resolves.toEqual({ updated: true, attemptCount: 1 });
    await expect(
      updateQueueFromPending(client.db as never, {
        rowId: idByFinding.get(preStartSkipActiveId)!,
        claimToken: claimByFinding.get(preStartSkipActiveId)!,
        status: 'completed',
        failureCode: 'SKIPPED_ALREADY_IN_PROGRESS',
        errorMessage: 'analysis already in progress',
        incrementAttempt: false,
        nextRetryAt: null,
      })
    ).resolves.toEqual({ updated: true, attemptCount: 0 });

    const findings = await client.db
      .select({
        id: security_findings.id,
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(
        inArray(security_findings.id, [terminalId, requeueId, unstartedId, preStartSkipActiveId])
      );
    const findingById = new Map(findings.map(row => [row.id, row]));
    // A scheduled pre-start claim never owns the finding's active lifecycle:
    // an owner-slot reservation or another run keeps its state.
    expect(findingById.get(terminalId)).toMatchObject({
      analysisStatus: 'pending',
      analysisError: null,
    });
    expect(findingById.get(requeueId)).toMatchObject({
      analysisStatus: 'running',
      analysisError: null,
    });
    expect(findingById.get(unstartedId)).toMatchObject({
      analysisStatus: null,
      analysisError: null,
    });
    expect(findingById.get(preStartSkipActiveId)).toMatchObject({
      analysisStatus: 'running',
      analysisError: null,
    });

    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(
        inArray(security_analysis_queue.finding_id, [
          terminalId,
          requeueId,
          unstartedId,
          preStartSkipActiveId,
        ])
      );
    const queueByFinding = new Map(queueRows.map(row => [row.findingId, row]));
    expect(queueByFinding.get(terminalId)).toMatchObject({
      status: 'failed',
      failureCode: 'INVALID_CONFIG',
    });
    expect(queueByFinding.get(requeueId)).toMatchObject({
      status: 'queued',
      failureCode: null,
    });
  });

  it('settles a manual start failure without overriding another flow finding lifecycle', async () => {
    const activeId = await insertFinding('manual-queue-active-finding', 'running');
    const reservedId = await insertFinding('manual-queue-reserved-finding', 'pending');
    await client.db.insert(security_analysis_queue).values([
      {
        finding_id: activeId,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: 'manual:active',
        claim_token: 'manual-claim-active',
      },
      {
        finding_id: reservedId,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: 'manual:reserved',
        claim_token: 'manual-claim-reserved',
      },
    ]);

    await transitionManualAnalysisQueueFromStart(client.db as never, {
      findingId: activeId,
      claimToken: 'manual-claim-active',
      status: 'failed',
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });
    await transitionManualAnalysisQueueFromStart(client.db as never, {
      findingId: reservedId,
      claimToken: 'manual-claim-reserved',
      status: 'failed',
      failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
      errorMessage: 'GitHub token unavailable',
    });

    const findings = await client.db
      .select({
        id: security_findings.id,
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(inArray(security_findings.id, [activeId, reservedId]));
    const findingById = new Map(findings.map(row => [row.id, row]));
    expect(findingById.get(activeId)).toMatchObject({
      analysisStatus: 'running',
      analysisError: null,
    });
    expect(findingById.get(reservedId)).toMatchObject({
      analysisStatus: 'pending',
      analysisError: null,
    });

    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, [activeId, reservedId]));
    expect(queueRows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          findingId: activeId,
          status: 'failed',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        }),
        expect.objectContaining({
          findingId: reservedId,
          status: 'failed',
          failureCode: 'GITHUB_TOKEN_UNAVAILABLE',
        }),
      ])
    );
  });

  it('settles a prepared restart claim without overriding another flow finding lifecycle', async () => {
    const findingId = await insertFinding('restart-settle-active-foreign', 'pending');
    const commandId = randomUUID();
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
      claimed_at: '2026-05-18T08:00:00.000Z',
      claimed_by_job_id: `manual-restart:${commandId}`,
      claim_token: randomUUID(),
    });

    await settlePreparedActiveRestartClaim(client.db as never, {
      findingId,
      commandId,
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'GitHub egress route lookup failed',
    });

    const [finding] = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, findingId));
    expect(finding).toEqual({ analysisStatus: 'pending', analysisError: null });

    const [queueRow] = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRow).toEqual({ status: 'failed', failureCode: 'TEMP_TOKEN_FAILURE' });
  });

  it('releases an orphaned pending start reservation only without an active queue row', async () => {
    const orphaned = await insertFinding('orphaned-reservation', 'pending');
    const claimed = await insertFinding('claimed-reservation', 'pending');
    await client.db.insert(security_analysis_queue).values({
      finding_id: claimed,
      owned_by_user_id: testUserId,
      queue_status: 'pending',
      severity_rank: 1,
      queued_at: new Date().toISOString(),
      claimed_at: new Date().toISOString(),
      claimed_by_job_id: 'manual-job',
      claim_token: randomUUID(),
      updated_at: new Date().toISOString(),
    });

    await releaseOrphanedStartReservation(client.db as never, orphaned);
    await releaseOrphanedStartReservation(client.db as never, claimed);

    const rows = await client.db
      .select({ id: security_findings.id, analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(inArray(security_findings.id, [orphaned, claimed]));
    const statusById = new Map(rows.map(row => [row.id, row.analysisStatus]));
    expect(statusById.get(orphaned)).toBeNull();
    expect(statusById.get(claimed)).toBe('pending');
  });

  it('leaves completed and running findings untouched when releasing reservations', async () => {
    const completed = await insertFinding('completed-release', 'completed');
    const running = await insertFinding('running-release', 'running');

    await releaseOrphanedStartReservation(client.db as never, completed);
    await releaseOrphanedStartReservation(client.db as never, running);

    const rows = await client.db
      .select({ id: security_findings.id, analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(inArray(security_findings.id, [completed, running]));
    const statusById = new Map(rows.map(row => [row.id, row.analysisStatus]));
    expect(statusById.get(completed)).toBe('completed');
    expect(statusById.get(running)).toBe('running');
  });
});

async function insertFinding(
  suffix: string,
  analysisStatus: string | null = 'pending'
): Promise<string> {
  const findingId = randomUUID();
  testFindingIds.push(findingId);
  await client.db.insert(security_findings).values({
    id: findingId,
    owned_by_user_id: testUserId,
    repo_full_name: `kilo/${suffix}`,
    source: 'dependabot',
    source_id: suffix,
    severity: 'high',
    package_name: `package-${suffix}`,
    package_ecosystem: 'npm',
    title: `Finding ${suffix}`,
    status: 'open',
    analysis_status: analysisStatus,
  });
  return findingId;
}
