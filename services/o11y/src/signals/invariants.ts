/**
 * The stuck-job invariant: every monitored scheduled job must complete
 * inside its longest allowed gap.
 *
 * Jobs emit `scheduled_job.completed` v1 events
 * (`packages/worker-utils/src/scheduled-job-observability.ts`) as JSON log
 * lines. In the `vercel` Axiom dataset the contract fields live inside the
 * `message` text, not in dataset columns, so the APL below parses them out
 * of the message JSON after a cheap `message has` prefilter. Only web cron
 * jobs are monitored: their completions land in that dataset. Worker-service
 * jobs log to other datasets with different shapes and stay out of scope.
 *
 * The monitored list is explicit, not derived from observed traffic, so a
 * deliberate retirement is a list edit in the retiring change — never a
 * false ticket. `invariants.node.test.ts` holds the list to the repository:
 * it fails when a scheduled web cron job emits completions without being
 * listed, when a listed job is no longer emitted or scheduled, or when a
 * gap no longer tolerates one missed run of the job's real cron schedule.
 * Turning a job's emission off by configuration is likewise a list edit.
 */
import { z } from 'zod';

import { computeSignalFingerprint } from '@kilocode/app-shared/observability';
import {
  SCHEDULED_JOB_COMPLETED_EVENT,
  SCHEDULED_JOB_EVENT_VERSION,
} from '@kilocode/worker-utils/scheduled-job-observability';

import type { SignalFinding } from './detectors';
import { SIGNAL_DATASET } from './telemetry';

export type MonitoredJob = {
  jobName: string;
  /** Longest allowed silence between successful completions, in minutes. */
  maxGapMinutes: number;
};

const HOURLY = 180;
const SUB_HOURLY = 120;
const DAILY = 2880;

/**
 * Monitored jobs and their longest allowed gaps, from the cron schedules in
 * `apps/web/vercel.json`: sub-hourly jobs tolerate 2 hours of silence,
 * hourly jobs 3 hours, daily jobs one missed run plus a day, and the weekly
 * job one missed week plus a day. Keep this list sorted by job name.
 */
export const MONITORED_JOBS: readonly MonitoredJob[] = [
  { jobName: 'web.analyze_partitioned_tables', maxGapMinutes: 11520 },
  { jobName: 'web.backfill_anonymous_safety_identifiers', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.backfill_users', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_admin_action_audit_logs', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_api_request_log', maxGapMinutes: HOURLY },
  { jobName: 'web.cleanup_app_reported_messages', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_auth_audit_logs', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_auth_tokens', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.cleanup_bot_requests', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_cloud_agent_feedback', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_code_indexing_search', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_device_auth', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_environment_setup_runs', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_impact_attribution_touches', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_mcp_connect_events', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_pr_watches', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_stale_analyses', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.cleanup_user_feedback', maxGapMinutes: DAILY },
  { jobName: 'web.cleanup_webhook_events', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.expire_credits', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.git_forge_grants_backfill', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.prune_sign_in_contexts', maxGapMinutes: HOURLY },
  { jobName: 'web.reap_abandoned_kfactory_uploads', maxGapMinutes: HOURLY },
  { jobName: 'web.recover_missed_reviews', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.refresh_ai_gateway_metadata_cache', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.sync_direct_byok_providers', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.sync_enkrypt', maxGapMinutes: DAILY },
  { jobName: 'web.sync_model_stats', maxGapMinutes: 720 },
  { jobName: 'web.sync_providers', maxGapMinutes: SUB_HOURLY },
  { jobName: 'web.uts_account_import', maxGapMinutes: SUB_HOURLY },
];

/**
 * Query lookback: the longest gap plus a day. A job silent for longer than
 * the lookback simply returns no row, which the evaluator reads as stuck —
 * it stays stuck until it completes again, however long that takes.
 */
export const STUCK_JOB_LOOKBACK_MINUTES =
  Math.max(...MONITORED_JOBS.map(job => job.maxGapMinutes)) + 1440;

const MINUTE_MS = 60 * 1000;

export const JobCompletionRowSchema = z
  .object({
    jobName: z.string().min(1),
    lastCompletedMs: z.number().int().nonnegative(),
  })
  .strict();
export type JobCompletionRow = z.infer<typeof JobCompletionRowSchema>;

export type StuckJobEvaluation =
  | { kind: 'ok'; findings: SignalFinding[] }
  | { kind: 'schema_error'; issues: string[] };

/** APL for one check: the last successful completion per monitored job. */
export function stuckJobApl(nowMs: number): string {
  const iso = (ms: number) => new Date(ms).toISOString();
  const jobList = MONITORED_JOBS.map(job => `'${job.jobName}'`).join(', ');
  return [
    `['${SIGNAL_DATASET}']`,
    `| where _time between (datetime(${iso(nowMs - STUCK_JOB_LOOKBACK_MINUTES * MINUTE_MS)}) .. datetime(${iso(nowMs)}))`,
    "  and ['vercel.environment'] == 'production'",
    "  and ['vercel.projectName'] == 'kilocode-app'",
    "  and ['vercel.source'] == 'lambda'",
    "  and ['vercel.route'] startswith '/api/cron/'",
    `  and message has '${SCHEDULED_JOB_COMPLETED_EVENT}'`,
    '| extend jobEvent = parse_json(message)',
    '| extend eventName = tostring(jobEvent.event_name), eventVersion = toint(jobEvent.event_version), outcome = tostring(jobEvent.outcome), parsedJobName = tostring(jobEvent.job_name)',
    `| where eventName == '${SCHEDULED_JOB_COMPLETED_EVENT}' and eventVersion == ${SCHEDULED_JOB_EVENT_VERSION}`,
    `  and outcome == 'succeeded' and parsedJobName in (${jobList})`,
    "| summarize lastCompletedMs=tolong(datetime_diff('millisecond', todatetime(max(_time)), datetime(1970-01-01))) by jobName=parsedJobName",
    // One past the runner's 500-row limit so createAxiomClient detects truncation.
    '| take 501',
  ].join('\n');
}

/** The episode fingerprint of one job's stuck finding. */
export function stuckJobFingerprint(jobName: string): string {
  return computeSignalFingerprint({
    surface: 'worker',
    mechanism: `invariant:stuck_job:${jobName}`,
    failure: 'scheduled_job_without_completion_within_max_gap',
  });
}

/**
 * Evaluate completion rows against the monitored list. A schema mismatch
 * returns `schema_error` (fail closed), never a clean verdict. Each stuck
 * job is its own finding with its own fingerprint, so one stuck job can
 * never mask another.
 */
export function evaluateStuckJobs(rawRows: unknown, nowMs: number): StuckJobEvaluation {
  const parsed = z.array(JobCompletionRowSchema).max(5000).safeParse(rawRows);
  if (!parsed.success) {
    return {
      kind: 'schema_error',
      issues: parsed.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`),
    };
  }
  const lastCompletedByJob = new Map<string, number>();
  for (const row of parsed.data) {
    const known = lastCompletedByJob.get(row.jobName) ?? 0;
    if (row.lastCompletedMs > known) lastCompletedByJob.set(row.jobName, row.lastCompletedMs);
  }
  const stuck = MONITORED_JOBS.filter(job => {
    const lastCompletedMs = lastCompletedByJob.get(job.jobName);
    return lastCompletedMs === undefined || nowMs - lastCompletedMs > job.maxGapMinutes * MINUTE_MS;
  });
  return {
    kind: 'ok',
    findings: stuck.map(job => ({
      detectorId: 'invariant',
      signalClass: 'E',
      fingerprint: stuckJobFingerprint(job.jobName),
      surface: 'worker',
      severity: 'ticket',
      mechanism: `invariant:stuck_job:${job.jobName}`,
      failure: 'scheduled_job_without_completion_within_max_gap',
      evidence: {
        distinctActors: 0,
        okCount: MONITORED_JOBS.length - stuck.length,
        failCount: 1,
        windowMinutes: job.maxGapMinutes,
      },
    })),
  };
}
