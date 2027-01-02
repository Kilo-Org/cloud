import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  agent_configs,
  kilocode_users,
  security_analysis_owner_state,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import { UNCONFIRMED_SESSION_REGISTRATION_MESSAGE } from '@kilocode/worker-utils/cloud-agent-next-client';
import {
  claimRowsForOwner,
  discoverDueOwners,
  ensureManualAnalysisQueueRow,
  getSecurityFindingById,
  markScheduledAnalysisRegistrationUnconfirmed,
  prepareActiveAnalysisRestart,
  reconcileStaleAnalysisQueueRows,
  releaseOrphanedStartReservation,
  settlePreparedActiveRestartClaim,
  transitionManualAnalysisQueueFromStart,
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
    await client.db.delete(agent_configs).where(eq(agent_configs.owned_by_user_id, testUserId));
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

  it('claims queued rows when the stored config is a JSON-encoded string', async () => {
    await client.db.insert(agent_configs).values({
      owned_by_user_id: testUserId,
      agent_type: 'security_scan',
      platform: 'github',
      config: JSON.stringify({ auto_analysis_enabled: true }) as never,
      is_enabled: true,
      created_by: testUserId,
    });
    const findingId = await insertFinding('legacy-string-config', 'pending');
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'queued',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
    });

    const result = await claimRowsForOwner(client.db as never, {
      owner: { type: 'user', id: testUserId },
      jobId: 'legacy-string-config-job',
      maxPerOwner: 5,
    });

    expect(result.isAgentEnabled).toBe(true);
    expect(result.config.auto_analysis_enabled).toBe(true);
    expect(result.rows.map(row => row.finding_id)).toEqual([findingId]);
  });

  it('treats malformed JSON-encoded config strings as disabled without failing the claim', async () => {
    await client.db.insert(agent_configs).values({
      owned_by_user_id: testUserId,
      agent_type: 'security_scan',
      platform: 'github',
      config: '{not-json' as never,
      is_enabled: true,
      created_by: testUserId,
    });
    const findingId = await insertFinding('malformed-string-config', 'pending');
    await client.db.insert(security_analysis_queue).values({
      finding_id: findingId,
      owned_by_user_id: testUserId,
      queue_status: 'queued',
      severity_rank: 1,
      queued_at: '2026-05-18T08:00:00.000Z',
    });

    const result = await claimRowsForOwner(client.db as never, {
      owner: { type: 'user', id: testUserId },
      jobId: 'malformed-string-config-job',
      maxPerOwner: 5,
    });

    expect(result.isAgentEnabled).toBe(true);
    expect(result.config.auto_analysis_enabled).toBe(false);
    expect(result.rows).toEqual([]);
    const [queueRow] = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, findingId));
    expect(queueRow).toEqual({ status: 'queued' });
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
      const settledFindings = await client.db
        .select({
          id: security_findings.id,
          analysisStatus: security_findings.analysis_status,
        })
        .from(security_findings)
        .where(
          inArray(security_findings.id, [prepared.findingId, running.findingId, other.findingId])
        );
      const analysisStatusById = new Map(settledFindings.map(row => [row.id, row.analysisStatus]));
      expect(analysisStatusById.get(prepared.findingId)).toBe('failed');
      expect(analysisStatusById.get(running.findingId)).toBe('running');
      expect(analysisStatusById.get(other.findingId)).toBeNull();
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

  it('treats stale running queue state as canonical and projects failed over a completed finding', async () => {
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
      failedRunningCount: 1,
    });

    const findingRows = await client.db
      .select({
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(eq(security_findings.id, completedFindingId));
    expect(findingRows).toEqual([
      {
        analysisStatus: 'failed',
        analysisError: 'Analysis run lost during stale-row reconciliation',
      },
    ]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, completedFindingId));
    expect(queueRows).toEqual([{ status: 'failed', failureCode: 'RUN_LOST' }]);
  });

  it('preserves a failed finding error while projecting a stale running queue row to failed', async () => {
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
      failedRunningCount: 1,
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

  it('requeues a stale pending queue row even when the finding projection reported failed', async () => {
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
      requeuedPendingCount: 1,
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
      { analysisStatus: null, analysisError: 'Start failure already committed' },
    ]);

    const queueRows = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, failedFindingId));
    expect(queueRows).toEqual([{ status: 'queued' }]);
  });

  it('requeues a stale pending queue row even when the finding projection reported running', async () => {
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
      requeuedPendingCount: 1,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, runningFindingId));
    expect(findingRows).toEqual([{ analysisStatus: null }]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        claimToken: security_analysis_queue.claim_token,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, runningFindingId));
    expect(queueRows).toEqual([{ status: 'queued', claimToken: null }]);
  });

  it('requeues a stale pending queue row even when the finding projection reported completed', async () => {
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
      requeuedPendingCount: 1,
      failedRunningCount: 0,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, completedFindingId));
    expect(findingRows).toEqual([{ analysisStatus: null }]);

    const queueRows = await client.db
      .select({
        status: security_analysis_queue.queue_status,
        failureCode: security_analysis_queue.failure_code,
      })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, completedFindingId));
    expect(queueRows).toEqual([{ status: 'queued', failureCode: null }]);
  });

  it('fails a stale running queue row even when the finding projection reported pending', async () => {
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
      failedRunningCount: 1,
    });

    const findingRows = await client.db
      .select({ analysisStatus: security_findings.analysis_status })
      .from(security_findings)
      .where(eq(security_findings.id, pendingFindingId));
    expect(findingRows).toEqual([{ analysisStatus: 'failed' }]);

    const queueRows = await client.db
      .select({ status: security_analysis_queue.queue_status })
      .from(security_analysis_queue)
      .where(eq(security_analysis_queue.finding_id, pendingFindingId));
    expect(queueRows).toEqual([{ status: 'failed' }]);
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

  it('keeps superseded findings cleared when reconciling stale pending and running queue rows', async () => {
    const unconfirmed = await insertFinding('stale-unconfirmed-superseded', null);
    const running = await insertFinding('stale-running-superseded', null);
    await client.db
      .update(security_findings)
      .set({ ignored_reason: 'superseded:replacement-finding' })
      .where(inArray(security_findings.id, [unconfirmed, running]));
    await client.db.insert(security_analysis_queue).values([
      {
        finding_id: unconfirmed,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T06:00:00.000Z',
        claimed_at: '2026-05-18T06:00:00.000Z',
        claimed_by_job_id: 'unconfirmed-job',
        claim_token: 'unconfirmed-claim',
        failure_code: 'START_CALL_AMBIGUOUS',
        last_error_redacted: UNCONFIRMED_SESSION_REGISTRATION_MESSAGE,
        updated_at: '2026-05-18T06:00:00.000Z',
      },
      {
        finding_id: running,
        owned_by_user_id: testUserId,
        queue_status: 'running',
        severity_rank: 1,
        queued_at: '2026-05-18T06:00:00.000Z',
        claimed_at: '2026-05-18T06:00:00.000Z',
        claimed_by_job_id: 'superseded-running-job',
        claim_token: 'superseded-running-claim',
        updated_at: '2026-05-18T06:00:00.000Z',
      },
    ]);

    await expect(reconcileStaleAnalysisQueueRows(client.db as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 1,
    });

    const findings = await client.db
      .select({
        id: security_findings.id,
        analysisStatus: security_findings.analysis_status,
        analysisError: security_findings.analysis_error,
      })
      .from(security_findings)
      .where(inArray(security_findings.id, [unconfirmed, running]));
    const findingById = new Map(findings.map(row => [row.id, row]));
    expect(findingById.get(unconfirmed)).toEqual({
      id: unconfirmed,
      analysisStatus: null,
      analysisError: null,
    });
    expect(findingById.get(running)).toEqual({
      id: running,
      analysisStatus: null,
      analysisError: null,
    });
    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
      })
      .from(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, [unconfirmed, running]));
    expect(queueRows).toEqual(
      expect.arrayContaining([
        { findingId: unconfirmed, status: 'failed' },
        { findingId: running, status: 'failed' },
      ])
    );
  });

  it('keeps superseded findings cleared when manual or restart settlement fails', async () => {
    const manualFinding = await insertFinding('manual-settlement-superseded', null);
    const restartFinding = await insertFinding('restart-settlement-superseded', null);
    await client.db
      .update(security_findings)
      .set({ ignored_reason: 'superseded:replacement-finding' })
      .where(inArray(security_findings.id, [manualFinding, restartFinding]));
    const commandId = randomUUID();
    await client.db.insert(security_analysis_queue).values([
      {
        finding_id: manualFinding,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: 'manual-settlement-job',
        claim_token: 'manual-settlement-claim',
        updated_at: '2026-05-18T08:00:00.000Z',
      },
      {
        finding_id: restartFinding,
        owned_by_user_id: testUserId,
        queue_status: 'pending',
        severity_rank: 1,
        queued_at: '2026-05-18T08:00:00.000Z',
        claimed_at: '2026-05-18T08:00:00.000Z',
        claimed_by_job_id: `manual-restart:${commandId}`,
        claim_token: randomUUID(),
        updated_at: '2026-05-18T08:00:00.000Z',
      },
    ]);

    await transitionManualAnalysisQueueFromStart(client.db as never, {
      findingId: manualFinding,
      claimToken: 'manual-settlement-claim',
      status: 'failed',
      failureCode: 'SKIPPED_NO_LONGER_ELIGIBLE',
      errorMessage: 'findings superseded during launch',
    });
    await settlePreparedActiveRestartClaim(client.db as never, {
      findingId: restartFinding,
      commandId,
      failureCode: 'TEMP_TOKEN_FAILURE',
      errorMessage: 'temporary failure',
    });

    const findings = await client.db
      .select({
        id: security_findings.id,
        analysisStatus: security_findings.analysis_status,
      })
      .from(security_findings)
      .where(inArray(security_findings.id, [manualFinding, restartFinding]));
    const statusById = new Map(findings.map(row => [row.id, row.analysisStatus]));
    expect(statusById.get(manualFinding)).toBeNull();
    expect(statusById.get(restartFinding)).toBeNull();
    const queueRows = await client.db
      .select({
        findingId: security_analysis_queue.finding_id,
        status: security_analysis_queue.queue_status,
      })
      .from(security_analysis_queue)
      .where(inArray(security_analysis_queue.finding_id, [manualFinding, restartFinding]));
    expect(queueRows).toEqual(
      expect.arrayContaining([
        { findingId: manualFinding, status: 'failed' },
        { findingId: restartFinding, status: 'failed' },
      ])
    );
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
