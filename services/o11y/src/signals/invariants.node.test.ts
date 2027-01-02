import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { MAX_FINDINGS_PER_DETECTOR } from './detectors';
import { invariantHourStartMs, isInvariantCheckDue, runInvariantChecks } from './invariant-runner';
import {
  evaluateStuckJobs,
  MONITORED_JOBS,
  STUCK_JOB_LOOKBACK_MINUTES,
  stuckJobApl,
  stuckJobFingerprint,
} from './invariants';
import type { AxiomClient } from './axiom';

const NOW = Date.UTC(2026, 0, 5, 12, 30, 0);
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function completions(overrides: Record<string, number> = {}) {
  return MONITORED_JOBS.map(job => ({
    jobName: job.jobName,
    lastCompletedMs: overrides[job.jobName] ?? NOW - MINUTE,
  }));
}

describe('stuck-job invariant', () => {
  it('stays silent when every monitored job completed inside its gap', () => {
    const result = evaluateStuckJobs(completions(), NOW);
    expect(result).toEqual({ kind: 'ok', findings: [] });
  });

  it('fires one finding per stuck job, with its own fingerprint', () => {
    const result = evaluateStuckJobs(
      completions({
        'web.sync_providers': NOW - 3 * HOUR,
        'web.prune_sign_in_contexts': NOW - 4 * HOUR,
        'web.reap_abandoned_kfactory_uploads': NOW - 4 * HOUR,
      }),
      NOW
    );
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.findings.map(finding => finding.mechanism).sort()).toEqual([
      'invariant:stuck_job:web.prune_sign_in_contexts',
      'invariant:stuck_job:web.reap_abandoned_kfactory_uploads',
      'invariant:stuck_job:web.sync_providers',
    ]);
    const fingerprints = new Set(result.findings.map(finding => finding.fingerprint));
    expect(fingerprints.size).toBe(3);
    expect(fingerprints.has(stuckJobFingerprint('web.sync_providers'))).toBe(true);
  });

  it('treats a job with no completion row as stuck, and keeps it stuck', () => {
    const withoutOne = completions().filter(row => row.jobName !== 'web.expire_credits');
    const first = evaluateStuckJobs(withoutOne, NOW);
    const later = evaluateStuckJobs(withoutOne, NOW + 30 * 24 * HOUR);
    for (const result of [first, later]) {
      if (result.kind !== 'ok') throw new Error('expected ok');
      expect(result.findings.map(finding => finding.mechanism)).toContain(
        'invariant:stuck_job:web.expire_credits'
      );
    }
  });

  it('a completion exactly at the gap edge does not fire; one minute past does', () => {
    const job = MONITORED_JOBS.find(candidate => candidate.jobName === 'web.sync_providers');
    if (job === undefined) throw new Error('expected sync_providers to be monitored');
    const atEdge = evaluateStuckJobs(
      completions({ 'web.sync_providers': NOW - job.maxGapMinutes * MINUTE }),
      NOW
    );
    const pastEdge = evaluateStuckJobs(
      completions({ 'web.sync_providers': NOW - job.maxGapMinutes * MINUTE - MINUTE }),
      NOW
    );
    if (atEdge.kind !== 'ok' || pastEdge.kind !== 'ok') throw new Error('expected ok');
    expect(atEdge.findings).toEqual([]);
    expect(pastEdge.findings).toHaveLength(1);
  });

  it('fails closed as schema_error on malformed rows', () => {
    expect(evaluateStuckJobs([{ jobName: 'web.sync_providers' }], NOW).kind).toBe('schema_error');
    expect(evaluateStuckJobs('nope', NOW).kind).toBe('schema_error');
  });

  it('reads the contract fields out of the message JSON, not dataset columns', () => {
    const apl = stuckJobApl(NOW);
    expect(apl).toContain('parse_json(message)');
    expect(apl).toContain("eventName == 'scheduled_job.completed'");
    expect(apl).toContain('eventVersion == 1');
    expect(apl).toContain('by jobName=parsedJobName');
    expect(apl).not.toContain('by jobName=job_name');
    expect(apl).toContain(`datetime(${new Date(NOW).toISOString()})`);
    expect(apl).toContain('| take 501');
    // The lookback covers the longest gap, so a daily job inside its gap is
    // still visible to the check that must not fire on it.
    expect(STUCK_JOB_LOOKBACK_MINUTES).toBeGreaterThan(
      Math.max(...MONITORED_JOBS.map(job => job.maxGapMinutes))
    );
  });

  it('scopes completions to production kilocode-app lambda cron routes before parsing', () => {
    const apl = stuckJobApl(NOW);
    const whereEnd = apl.indexOf('| extend');
    expect(whereEnd).toBeGreaterThan(-1);
    const preParse = apl.slice(0, whereEnd);
    expect(preParse).toContain("['vercel.environment'] == 'production'");
    expect(preParse).toContain("['vercel.projectName'] == 'kilocode-app'");
    expect(preParse).toContain("['vercel.source'] == 'lambda'");
    expect(preParse).toContain("['vercel.route'] startswith '/api/cron/'");
    expect(apl.indexOf("['vercel.projectName'] == 'kilocode-app'")).toBeLessThan(
      apl.indexOf('parse_json(message)')
    );
    expect(apl.indexOf("['vercel.source'] == 'lambda'")).toBeLessThan(
      apl.indexOf('parse_json(message)')
    );
    expect(apl.indexOf("['vercel.route'] startswith '/api/cron/'")).toBeLessThan(
      apl.indexOf('parse_json(message)')
    );
  });

  it('derives the event name and version from the shared contract constants', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/worker-utils/scheduled-job-observability', () => ({
      SCHEDULED_JOB_COMPLETED_EVENT: 'contract.probe.completed',
      SCHEDULED_JOB_EVENT_VERSION: 99,
    }));
    try {
      const { stuckJobApl: mockedStuckJobApl } = await import('./invariants');
      const apl = mockedStuckJobApl(NOW);
      expect(apl).toContain("message has 'contract.probe.completed'");
      expect(apl).toContain("eventName == 'contract.probe.completed' and eventVersion == 99");
    } finally {
      vi.doUnmock('@kilocode/worker-utils/scheduled-job-observability');
      vi.resetModules();
    }
  });

  it('keeps the monitored list sorted, unique, and under the findings cap', () => {
    const names = MONITORED_JOBS.map(job => job.jobName);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
    expect(names.length).toBeLessThan(MAX_FINDINGS_PER_DETECTOR);
  });

  it('tolerates a missed hourly run of the abandoned KFactory upload cleanup', () => {
    const jobName = 'web.reap_abandoned_kfactory_uploads';
    const job = MONITORED_JOBS.find(candidate => candidate.jobName === jobName);
    if (job === undefined) throw new Error('expected the KFactory cleanup to be monitored');
    const fresh = evaluateStuckJobs(completions({ [jobName]: NOW - 2 * HOUR }), NOW);
    const stale = evaluateStuckJobs(
      completions({ [jobName]: NOW - (job.maxGapMinutes + 1) * MINUTE }),
      NOW
    );
    if (fresh.kind !== 'ok' || stale.kind !== 'ok') throw new Error('expected ok');
    expect(fresh.findings).toEqual([]);
    expect(stale.findings.map(finding => finding.mechanism)).toEqual([
      `invariant:stuck_job:${jobName}`,
    ]);
  });
});

describe('hourly completion tracking', () => {
  it('is due on first run, not due twice in one hour, due again next hour', () => {
    expect(invariantHourStartMs(NOW)).toBe(Date.UTC(2026, 0, 5, 12, 0, 0));
    expect(isInvariantCheckDue(null, NOW)).toBe(true);
    expect(isInvariantCheckDue(invariantHourStartMs(NOW), NOW)).toBe(false);
    expect(isInvariantCheckDue(invariantHourStartMs(NOW), NOW + HOUR)).toBe(true);
    // A failed early tick does not record completion, so a later tick in
    // the same hour is still due: state simply keeps the earlier hour.
    expect(isInvariantCheckDue(invariantHourStartMs(NOW) - HOUR, NOW)).toBe(true);
  });

  it('an unavailable Axiom read completes nothing and yields no findings', async () => {
    const failing: AxiomClient = async () => ({ status: 'unavailable', reason: 'http_error' });
    const result = await runInvariantChecks(failing, NOW);
    expect(result).toEqual({ findings: [], completed: false, status: 'unavailable:http_error' });
  });

  it('a schema-drifting Axiom result completes nothing', async () => {
    // The client reports ok only after its own row parse passes, so drift
    // surfaces as unavailable there; rows that still fail the evaluator are
    // covered by evaluateStuckJobs' schema_error test above.
    const empty: AxiomClient = async () => ({ status: 'ok', rows: [] });
    const result = await runInvariantChecks(empty, NOW);
    expect(result.completed).toBe(true);
    expect(result.status).toBe('violation');
    // Every monitored job is stuck when nothing completed in the window.
    expect(result.findings).toHaveLength(MONITORED_JOBS.length);
  });
});

// The monitored list must stay one-to-one with the cron jobs the repository
// actually schedules and emits completions for: adding such a job without
// listing it, or retiring one without unlisting it, fails here.
describe('monitored jobs match the repository', () => {
  const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
  const webSrc = join(repoRoot, 'apps/web/src');
  const JOB_NAME_PATTERN = /(?:jobName|JOB_NAME)\s*[:=]\s*'(web\.[a-z0-9_]+)'/g;

  function jobNamesIn(source: string): string[] {
    return [...source.matchAll(JOB_NAME_PATTERN)].map(match => match[1] as string);
  }

  function* sourceFiles(dir: string): Generator<string> {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) yield* sourceFiles(path);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) yield path;
    }
  }

  function emittedJobNames(): Set<string> {
    const names = new Set<string>();
    for (const file of sourceFiles(webSrc)) {
      for (const name of jobNamesIn(readFileSync(file, 'utf8'))) names.add(name);
    }
    return names;
  }

  const VercelSchedulesSchema = z.object({
    schedules: z.record(
      z.string(),
      z.object({ schedule: z.string(), path: z.string() }).passthrough()
    ),
  });

  function scheduledJobs(): Map<string, { jobName: string; schedule: string }> {
    const vercel = VercelSchedulesSchema.parse(
      JSON.parse(readFileSync(join(repoRoot, 'apps/web/vercel.json'), 'utf8'))
    );
    const jobs = new Map<string, { jobName: string; schedule: string }>();
    for (const entry of Object.values(vercel.schedules)) {
      if (!entry.path.startsWith('/api/cron/')) continue;
      const slug = entry.path.slice('/api/cron/'.length);
      const routePath = join(webSrc, 'app/api/cron', slug, 'route.ts');
      const route = readFileSync(routePath, 'utf8');
      const fromImports = [...route.matchAll(/from '@\/([^']+)'/g)].flatMap(match => {
        try {
          return jobNamesIn(readFileSync(join(webSrc, `${match[1]}.ts`), 'utf8'));
        } catch {
          return [];
        }
      });
      const names = [...new Set([...jobNamesIn(route), ...fromImports])];
      if (names.length !== 1) continue;
      jobs.set(slug, { jobName: names[0] as string, schedule: entry.schedule });
    }
    return jobs;
  }

  /** Longest gap between consecutive fires of a 5-field cron schedule, over 14 days. */
  function cronMaxIntervalMinutes(schedule: string): number {
    const fields = schedule.trim().split(/\s+/);
    if (fields.length !== 5) throw new Error(`unsupported cron schedule: ${schedule}`);
    const matchesField = (field: string, value: number): boolean => {
      if (field === '*') return true;
      if (field.startsWith('*/')) return value % Number(field.slice(2)) === 0;
      return field.split(',').map(Number).includes(value);
    };
    let lastFireMinute = -1;
    let maxInterval = 0;
    const startMs = Date.UTC(2026, 0, 4, 0, 0, 0); // a Sunday
    for (let minute = 0; minute < 14 * 24 * 60; minute += 1) {
      const at = new Date(startMs + minute * MINUTE);
      const values = [
        at.getUTCMinutes(),
        at.getUTCHours(),
        at.getUTCDate(),
        at.getUTCMonth() + 1,
        at.getUTCDay(),
      ];
      if (!fields.every((field, index) => matchesField(field, values[index] as number))) continue;
      if (lastFireMinute >= 0) maxInterval = Math.max(maxInterval, minute - lastFireMinute);
      lastFireMinute = minute;
    }
    if (maxInterval === 0)
      throw new Error(`cron schedule never fires twice in 14 days: ${schedule}`);
    return maxInterval;
  }

  it('monitors the impact attribution touch cleanup at its daily schedule', () => {
    const slug = 'cleanup-impact-attribution-touches';
    const entry = scheduledJobs().get(slug);
    if (entry === undefined) throw new Error(`expected ${slug} to be scheduled`);
    expect(entry).toEqual({
      jobName: 'web.cleanup_impact_attribution_touches',
      schedule: '25 4 * * *',
    });
    expect(cronMaxIntervalMinutes(entry.schedule)).toBe(1440);
    const monitored = MONITORED_JOBS.find(job => job.jobName === entry.jobName);
    if (monitored === undefined) {
      throw new Error('expected the impact attribution touch cleanup to be monitored');
    }
    expect(monitored).toEqual({
      jobName: 'web.cleanup_impact_attribution_touches',
      maxGapMinutes: 2880,
    });

    const stale = evaluateStuckJobs(
      completions({ [entry.jobName]: NOW - (monitored.maxGapMinutes + 1) * MINUTE }),
      NOW
    );
    if (stale.kind !== 'ok') throw new Error('expected ok');
    expect(stale.findings.map(finding => finding.mechanism)).toEqual([
      `invariant:stuck_job:${entry.jobName}`,
    ]);
  });

  it('monitors the abandoned KFactory upload cleanup at its hourly schedule', () => {
    const slug = 'reap-abandoned-kfactory-uploads';
    const entry = scheduledJobs().get(slug);
    if (entry === undefined) throw new Error(`expected ${slug} to be scheduled`);
    expect(entry).toEqual({
      jobName: 'web.reap_abandoned_kfactory_uploads',
      schedule: '37 * * * *',
    });
    expect(cronMaxIntervalMinutes(entry.schedule)).toBe(60);
    const monitored = MONITORED_JOBS.find(
      job => job.jobName === 'web.reap_abandoned_kfactory_uploads'
    );
    expect(monitored).toEqual({
      jobName: 'web.reap_abandoned_kfactory_uploads',
      maxGapMinutes: 180,
    });
  });

  it('lists exactly the scheduled emitted jobs, each tolerating one missed run', () => {
    const scheduled = scheduledJobs();
    const monitoredByName = new Map(MONITORED_JOBS.map(job => [job.jobName, job]));

    expect([...monitoredByName.keys()].sort()).toEqual(
      [...new Set([...scheduled.values()].map(entry => entry.jobName))].sort()
    );

    // Every emitted completion is either monitored or a job with an emitter
    // but no schedule in the repository (nothing runs it today). Adding a
    // schedule for one of these must also add it to the monitored list.
    const unscheduledEmitters = new Set(['web.check_enkrypt_health']);
    expect([...emittedJobNames()].sort()).toEqual(
      [...monitoredByName.keys(), ...unscheduledEmitters].sort()
    );

    for (const [slug, entry] of scheduled) {
      const monitored = monitoredByName.get(entry.jobName);
      if (monitored === undefined) throw new Error(`${slug} is scheduled but not monitored`);
      const interval = cronMaxIntervalMinutes(entry.schedule);
      // One missed run plus up to a day of delay must stay inside the gap.
      expect(
        monitored.maxGapMinutes,
        `${entry.jobName} (${entry.schedule})`
      ).toBeGreaterThanOrEqual(interval + Math.min(interval, 1440));
    }
  });
});
