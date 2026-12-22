import { describe, expect, it } from 'vitest';

import type { AxiomClient } from './axiom';
import { createClosedEpisode, transitionSignalEpisode } from './episode-machine';
import {
  isInvariantRunMinute,
  jobInvariantApl,
  runInvariants,
  type InvariantPostgresSource,
} from './invariant-runner';
import { BYOK_TRANSITION_ALERT_COST_MICROUSD, invariantFingerprint } from './invariants';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';

const NOW = Date.UTC(2026, 0, 5, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

const compliantAxiom: AxiomClient = async () => ({ status: 'ok', rows: [] });

function postgresSource(overrides: Partial<InvariantPostgresSource> = {}): {
  source: InvariantPostgresSource;
  queries: string[];
} {
  const queries: string[] = [];
  const source: InvariantPostgresSource = {
    isInRecovery: async () => true,
    query: async sql => {
      queries.push(sql);
      // The one aggregate row of a silent BYOK transition check; row checks
      // reading it as their own shape would fail schema, so answer per spec:
      // the BYOK query is the only one selecting the aggregate alias.
      if (sql.includes('"transitionedCostMicrousd"')) {
        return [
          {
            transitionedCostMicrousd: 0,
            transitionedRequests: 0,
            transitionedUsers: 0,
            checkedRequests: 10,
          },
        ];
      }
      return [];
    },
    close: async () => undefined,
    ...overrides,
  };
  return { source, queries };
}

describe('invariant runner', () => {
  it('runs only on the first tick of the hour, never on the 5-minute ticks', () => {
    expect(isInvariantRunMinute(Date.UTC(2026, 0, 5, 12, 0))).toBe(true);
    for (const minute of [5, 10, 30, 55]) {
      expect(isInvariantRunMinute(Date.UTC(2026, 0, 5, 12, minute))).toBe(false);
    }
  });

  it('a healthy run observes every check and fires nothing', async () => {
    const { source } = postgresSource();
    const result = await runInvariants({
      postgres: source,
      axiomClient: compliantAxiom,
      nowMs: NOW,
    });
    expect(result.findings).toEqual([]);
    expect(result.unobservedFingerprints.size).toBe(0);
    expect(Object.values(result.statuses).every(status => status === 'ok')).toBe(true);
  });

  it('fires on fixtures modeled on the BYOK and stuck-session incidents', async () => {
    const { source } = postgresSource({
      query: async sql => {
        if (sql.includes('"transitionedCostMicrousd"')) {
          // One account's BYOK-covered model silently billed managed past
          // the alert threshold in the trailing day.
          return [
            {
              transitionedCostMicrousd: BYOK_TRANSITION_ALERT_COST_MICROUSD * 2,
              transitionedRequests: 25,
              transitionedUsers: 1,
              checkedRequests: 500,
            },
          ];
        }
        if (sql.includes('"cli_sessions_v2"')) {
          // A live-roster-claimed session that never recorded activity.
          return [{ sessionId: 's1', status: 'live', lastActivityAtMs: null }];
        }
        if (sql.includes('uts_web_authority_outbox')) {
          // A readiness-blocking dead identity event.
          return [{ outboxId: 'o1', status: 'dead', attempts: 5, deadReason: 'invalid_event' }];
        }
        return [];
      },
    });
    const stuckAxiom: AxiomClient = async query => ({
      status: 'ok',
      rows: [
        {
          jobName: 'web.hourly_job',
          lastCompletedMs: NOW - 3 * HOUR,
          completionsInWindow: 0,
          expectedIntervalMinutes: 60,
        },
      ].map(row => query.rowSchema.parse(row)),
    });
    const result = await runInvariants({ postgres: source, axiomClient: stuckAxiom, nowMs: NOW });
    const mechanisms = result.findings.map(finding => finding.mechanism).sort();
    expect(mechanisms).toEqual([
      'invariant:byok_covered_model_billed_managed',
      'invariant:live_session_null_last_activity',
      'invariant:stuck_job_zero_completions',
      'invariant:uts_outbox_dead_rows',
    ]);
    // Findings carry counts only: no session, outbox, or job identifier
    // from the fixture rows reaches the payload.
    const serialized = JSON.stringify(result.findings);
    for (const leaked of ['s1"', 'o1"', 'invalid_event', 'hourly_job']) {
      expect(serialized).not.toContain(leaked);
    }
  });

  it('a primary behind the binding disables every Postgres check and runs none', async () => {
    const { source, queries } = postgresSource({ isInRecovery: async () => false });
    const result = await runInvariants({
      postgres: source,
      axiomClient: compliantAxiom,
      nowMs: NOW,
    });
    expect(queries).toEqual([]);
    expect(result.statuses.byok_covered_model_billed_managed).toBe('unavailable:not_in_recovery');
    expect(result.statuses.live_session_null_last_activity).toBe('unavailable:not_in_recovery');
    expect(result.statuses.uts_outbox_dead_rows).toBe('unavailable:not_in_recovery');
    // The Axiom check does not depend on the database and still ran.
    expect(result.statuses.stuck_job_zero_completions).toBe('ok');
    expect(result.unobservedFingerprints.has(invariantFingerprint('uts_outbox_dead_rows'))).toBe(
      true
    );
    expect(
      result.unobservedFingerprints.has(invariantFingerprint('stuck_job_zero_completions'))
    ).toBe(false);
  });

  it('one failing query makes only its own check unavailable', async () => {
    const failure = Object.assign(new Error('permission denied'), { code: '42501' });
    const { source } = postgresSource({
      query: async sql => {
        if (sql.includes('uts_web_authority_outbox')) throw failure;
        if (sql.includes('"transitionedCostMicrousd"')) {
          return [
            {
              transitionedCostMicrousd: 0,
              transitionedRequests: 0,
              transitionedUsers: 0,
              checkedRequests: 10,
            },
          ];
        }
        return [];
      },
    });
    const result = await runInvariants({
      postgres: source,
      axiomClient: compliantAxiom,
      nowMs: NOW,
    });
    expect(result.statuses.uts_outbox_dead_rows).toBe('unavailable:pg_42501');
    expect(result.statuses.byok_covered_model_billed_managed).toBe('ok');
    expect([...result.unobservedFingerprints]).toEqual([
      invariantFingerprint('uts_outbox_dead_rows'),
    ]);
  });

  it('a database failure closes no episode, while a compliant check still can', async () => {
    const { source } = postgresSource({
      query: async () => {
        throw Object.assign(new Error('statement timeout'), { code: '57014' });
      },
    });
    const failed = await runInvariants({
      postgres: source,
      axiomClient: compliantAxiom,
      nowMs: NOW,
    });
    const config = parseSignalConfig({
      O11Y_SIGNALS_ENABLED: 'true',
      SIGNALS_DISPATCH_MODE: 'shadow',
    });
    // Two episodes that are one clean observation from resolving: one for a
    // check the database failure left unobserved, one for the compliant
    // Axiom check. Three `below`s close an episode; both start at two.
    const resolving = (mechanism: string): StoredSignalEpisode => {
      let episode = createClosedEpisode();
      episode = transitionSignalEpisode(episode, { kind: 'above', atMs: NOW - 3 * HOUR }).state;
      episode = transitionSignalEpisode(episode, { kind: 'below', atMs: NOW - 2 * HOUR }).state;
      episode = transitionSignalEpisode(episode, { kind: 'below', atMs: NOW - HOUR }).state;
      return {
        episode,
        dispatchedOpen: false,
        finding: {
          detectorId: 'invariant',
          signalClass: 'E',
          fingerprint:
            mechanism === 'invariant:uts_outbox_dead_rows'
              ? invariantFingerprint('uts_outbox_dead_rows')
              : invariantFingerprint('stuck_job_zero_completions'),
          surface: 'worker',
          severity: 'ticket',
          mechanism,
          failure: 'fixture_failure',
          evidence: { distinctActors: 0, okCount: 0, failCount: 1, windowMinutes: 60 },
        },
      };
    };
    const outboxEpisode = resolving('invariant:uts_outbox_dead_rows');
    const jobEpisode = resolving('invariant:stuck_job_zero_completions');
    const summary = await runSignalRunner(
      {
        findings: failed.findings,
        observedDetectors: new Set(['invariant']),
        unobservedFingerprints: failed.unobservedFingerprints,
        baselineDetectors: new Set(),
        episodes: new Map([
          [outboxEpisode.finding.fingerprint, outboxEpisode],
          [jobEpisode.finding.fingerprint, jobEpisode],
        ]),
      },
      config,
      { log: () => undefined, nowMs: NOW }
    );
    // The failed check's episode is untouched: not closed, not advanced.
    expect(summary.changed.has(outboxEpisode.finding.fingerprint)).toBe(false);
    // The compliant check's episode took its third `below` and closed.
    expect(summary.changed.get(jobEpisode.finding.fingerprint)?.episode.state).toBe('closed');
  });

  it('fills the stuck-job APL with the dataset and a 7-day/2-hour window', () => {
    const apl = jobInvariantApl(NOW);
    expect(apl.startsWith("['vercel']")).toBe(true);
    expect(apl).toContain(`datetime(${new Date(NOW - 7 * 24 * HOUR).toISOString()})`);
    expect(apl).toContain(`datetime(${new Date(NOW - 2 * HOUR).toISOString()})`);
    expect(apl).not.toContain('{');
  });
});
