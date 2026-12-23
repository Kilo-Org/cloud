import {
  createExecutionContext,
  createScheduledController,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { computeSignalFingerprint } from '@kilocode/app-shared/observability';

import Worker from '../src/index';
import { AXIOM_QUERY_URL } from '../src/signals/axiom';
import { MONITORED_JOBS } from '../src/signals/invariants';
import { getSignalStateDOStub } from '../src/signals/SignalStateDO';
import { stsBundle } from './sts-bundle-fixture';

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
/** A cron minute the signal tick runs on (every fifth minute). */
const T0 = Date.UTC(2026, 11, 22, 1, 0, 0);
const AXIOM_TOKEN = 'synthetic-axiom-query-token';
const INTAKE_TOKEN = 'synthetic-kwf-o11y-intake-token';
const LOOP_ROUTE = '/api/profile/balance';
const MECHANISM = `repetition_loop:GET ${LOOP_ROUTE}`;
const FAILURE = 'actors_retrying_without_success';
const FINGERPRINT = computeSignalFingerprint({
  surface: 'api',
  mechanism: MECHANISM,
  failure: FAILURE,
});

const AplRequestSchema = z.object({
  apl: z.string(),
  startTime: z.string(),
  endTime: z.string(),
});

type Intake = { authorization: string | null; body: unknown };

const IntakeBodySchema = z.object({
  mechanism: z.string(),
  episode: z.object({ state: z.string() }),
});

/** `mechanism -> episode state` of every intake POST, in order. */
function posted(intake: readonly Intake[]): Array<[string, string]> {
  return intake.map(({ body }) => {
    const { mechanism, episode } = IntakeBodySchema.parse(body);
    return [mechanism, episode.state];
  });
}

/** Axiom's tabular shape: one table, column-major. */
function tabular(fields: readonly string[], rows: readonly unknown[][]): Response {
  return Response.json({
    status: { isPartial: false },
    tables: [
      {
        name: '0',
        fields: fields.map(name => ({ name, type: 'string' })),
        columns: fields.map((_, column) => rows.map(row => row[column])),
      },
    ],
  });
}

const LOOP_FIELDS = ['project', 'surface', 'method', 'route', 'actorId', 'okCount', 'failCount'];
const ACTORS = ['198.51.100.1', '198.51.100.2', '198.51.100.3'];

/** Three actors looping against `route`: 40 failures each, no success. */
function loopRows(route: string): unknown[][] {
  return ACTORS.map(actorId => ['kilocode-app', 'api', 'GET', route, actorId, 0, 40]);
}

const REFUSAL_FIELDS = ['project', 'surface', 'route', 'status', 'failCount', 'distinctActors'];
const REFUSAL_ROUTE = '/api/profile';
const REFUSAL_MECHANISM = `new_refusal:route:${REFUSAL_ROUTE}|status:403|code:`;

/**
 * Stands in for both upstreams: Axiom answers the repetition and refusal queries with
 * `telemetry.loopRows` and `telemetry.refusalRows`, the stuck-job query with a fresh
 * completion for every monitored job, and every other query with no rows; the KWF
 * intake records each POST and answers 202. Anything else is an unexpected network call.
 */
function installUpstreams(intakeUrl: string) {
  const telemetry = {
    loopRows: loopRows(LOOP_ROUTE),
    refusalRows: [] as unknown[][],
    axiomAuthorizations: new Set<string | null>(),
    /** The intake's answer; only a 2xx POST is recorded in `intake`. */
    intakeStatus: 202,
    intakeAttempts: 0,
  };
  const intake: Intake[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === AXIOM_QUERY_URL) {
      telemetry.axiomAuthorizations.add(request.headers.get('authorization'));
      const { apl, endTime } = AplRequestSchema.parse(await request.json());
      if (apl.includes('scheduled_job.completed')) {
        return tabular(
          ['jobName', 'lastCompletedMs'],
          MONITORED_JOBS.map(job => [job.jobName, Date.parse(endTime) - MINUTE])
        );
      }
      if (apl.includes('by project, surface, method, route, actorId')) {
        return tabular(LOOP_FIELDS, telemetry.loopRows);
      }
      if (apl.includes('by project, surface, route, status')) {
        return tabular(REFUSAL_FIELDS, telemetry.refusalRows);
      }
      return tabular(['project'], []);
    }
    if (request.url === intakeUrl && request.method === 'POST') {
      telemetry.intakeAttempts += 1;
      const body: unknown = await request.json();
      if (telemetry.intakeStatus >= 300)
        return new Response(null, { status: telemetry.intakeStatus });
      intake.push({ authorization: request.headers.get('authorization'), body });
      return new Response(null, { status: telemetry.intakeStatus });
    }
    throw new Error(`unexpected fetch: ${request.method} ${request.url}`);
  });
  return { telemetry, intake };
}

function signalEnv(secrets: Record<string, string>): Env {
  return { ...env, STS: stsBundle(secrets) };
}

/** One cron tick through a fresh Worker instance: only the Durable Object carries state over. */
async function scheduledTick(testEnv: Env, scheduledTime: number): Promise<void> {
  const ctx = createExecutionContext();
  const worker = new Worker(ctx, testEnv);
  // Alerting reads its own Analytics Engine and Slack secrets, which this bundle does not hold,
  // and fails on its own; the signal tick must run regardless.
  await worker
    .scheduled(createScheduledController({ scheduledTime, cron: '* * * * *' }))
    .catch(() => undefined);
  await waitOnExecutionContext(ctx);
}

/** Mark the baseline complete so findings notify instead of seeding silent chronic episodes. */
async function completeBaseline(): Promise<void> {
  const stub = getSignalStateDOStub(env);
  const lease = await stub.beginSignalRun();
  if (lease.status !== 'acquired') throw new Error('expected the run lease');
  await stub.commitSignalRun({
    runId: lease.runId,
    nowMs: T0 - MINUTE,
    baseline: {
      startedAtMs: T0 - 15 * DAY,
      backfilledFromMs: T0 - 30 * DAY,
      backfillFailures: 0,
      lastInvariantCompletedHourMs: null,
    },
    episodes: [],
    servedSightings: [],
    refusalSightings: [],
    deployments: [],
  });
}

function expectedPayload(args: {
  episode: Record<string, unknown>;
  observedAtMs: number;
}): Record<string, unknown> {
  return {
    version: 'v1',
    kind: 'o11y.signal.episode',
    fingerprint: FINGERPRINT,
    surface: 'api',
    signalClass: 'C',
    detectorId: 'repetition_loop',
    severity: 'ticket',
    mechanism: MECHANISM,
    failure: FAILURE,
    episode: args.episode,
    evidence: {
      distinctActors: 3,
      okCount: 0,
      failCount: 120,
      windowMinutes: 10,
      route: LOOP_ROUTE,
    },
    observedAtMs: args.observedAtMs,
    dispatchMode: 'webhook',
  };
}

const SIGNAL_TABLES = [
  'signal_episodes',
  'signal_served_routes',
  'signal_refusal_keys',
  'signal_deployments',
  'signal_baseline',
  'signal_run_lease',
];

beforeEach(async () => {
  // The one `global` instance keeps its SQLite rows across tests in this file.
  await runInDurableObject(getSignalStateDOStub(env), (_instance, state) => {
    for (const table of SIGNAL_TABLES) state.storage.sql.exec(`DELETE FROM ${table}`);
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('scheduled signal tick against Axiom and the KWF intake', () => {
  it('POSTs an authenticated open, stays quiet while open, and POSTs the close', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();

    await scheduledTick(testEnv, T0);
    expect(telemetry.axiomAuthorizations).toEqual(new Set([`Bearer ${AXIOM_TOKEN}`]));
    expect(intake).toEqual([
      {
        authorization: `Bearer ${INTAKE_TOKEN}`,
        body: expectedPayload({
          episode: {
            state: 'open',
            openedAtMs: T0,
            consecutiveBelowCount: 0,
            cycleTimestampsMs: [T0],
          },
          observedAtMs: T0,
        }),
      },
    ]);

    // A new Worker instance sees the open episode through the Durable Object: no second POST.
    await scheduledTick(testEnv, T0 + 5 * MINUTE);
    expect(intake).toHaveLength(1);

    // Off-minute crons do not run the tick at all.
    await scheduledTick(testEnv, T0 + 6 * MINUTE);
    expect(intake).toHaveLength(1);

    // Three clean runs resolve the episode; the third POSTs the close.
    telemetry.loopRows = [];
    await scheduledTick(testEnv, T0 + 10 * MINUTE);
    await scheduledTick(testEnv, T0 + 15 * MINUTE);
    expect(intake).toHaveLength(1);
    await scheduledTick(testEnv, T0 + 20 * MINUTE);
    expect(intake).toHaveLength(2);
    expect(intake[1]).toEqual({
      authorization: `Bearer ${INTAKE_TOKEN}`,
      body: expectedPayload({
        episode: { state: 'closed', consecutiveBelowCount: 0, cycleTimestampsMs: [T0] },
        observedAtMs: T0 + 20 * MINUTE,
      }),
    });

    const state = await getSignalStateDOStub(env).loadSignalState();
    expect(state.episodes).toEqual([
      expect.objectContaining({
        fingerprint: FINGERPRINT,
        episode: { state: 'closed', consecutiveBelowCount: 0, cycleTimestampsMs: [T0] },
        dispatchedOpen: false,
      }),
    ]);
  });

  it('fails closed without the intake token and delivers the open once it is provisioned', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { intake } = installUpstreams(intakeUrl);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await completeBaseline();

    await scheduledTick(signalEnv({ O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN }), T0);
    expect(intake).toEqual([]);
    expect(lines.some(line => line.includes('"event":"o11y.signal.dispatch_error"'))).toBe(true);
    expect((await getSignalStateDOStub(env).loadSignalState()).episodes).toEqual([]);

    await scheduledTick(
      signalEnv({ O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN, KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN }),
      T0 + 5 * MINUTE
    );
    expect(intake).toHaveLength(1);
    expect(intake[0]?.authorization).toBe(`Bearer ${INTAKE_TOKEN}`);
  });

  it('skips a tick while another run holds the lease, then runs once it is released', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    const stub = getSignalStateDOStub(env);
    const overlapping = await stub.beginSignalRun();
    if (overlapping.status !== 'acquired') throw new Error('expected the run lease');

    await scheduledTick(testEnv, T0);
    expect(telemetry.axiomAuthorizations.size).toBe(0);
    expect(intake).toEqual([]);

    await stub.releaseSignalRun(overlapping.runId);
    await scheduledTick(testEnv, T0 + 5 * MINUTE);
    expect(posted(intake)).toEqual([[MECHANISM, 'open']]);
  });

  it('skips a corrupt stored episode row instead of failing every tick', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    await runInDurableObject(getSignalStateDOStub(env), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO signal_episodes VALUES ('sig_v1_0000000000000000', 'open', '{not json', '{}', 1, 0)"
      );
    });

    await scheduledTick(testEnv, T0);
    expect(posted(intake)).toEqual([[MECHANISM, 'open']]);
    expect(
      (await getSignalStateDOStub(env).loadSignalState()).episodes.map(record => record.fingerprint)
    ).toEqual([FINGERPRINT]);
  });

  it('never closes an episode while its detector hit the per-detector finding cap', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();

    await scheduledTick(testEnv, T0);
    expect(posted(intake)).toEqual([[MECHANISM, 'open']]);

    // A broad outage: more looping routes than one detector reports. The loop on LOOP_ROUTE may
    // be among the dropped findings, so it must not count as clean.
    telemetry.loopRows = Array.from({ length: 60 }, (_, index) =>
      loopRows(`/api/outage/r${index}`)
    ).flat();
    for (let run = 1; run <= 4; run++) await scheduledTick(testEnv, T0 + run * 5 * MINUTE);

    expect(posted(intake).filter(([, state]) => state === 'closed')).toEqual([]);
    const state = await getSignalStateDOStub(env).loadSignalState();
    expect(state.episodes.find(record => record.fingerprint === FINGERPRINT)?.episode.state).toBe(
      'open'
    );
  });

  it('keeps a new refusal open while it persists and closes it once it stops', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    telemetry.loopRows = [];
    telemetry.refusalRows = [['kilocode-app', 'api', REFUSAL_ROUTE, 403, 50, 5]];

    // Three hours of the same refusal: one open, no close, although the key ages into history.
    for (let minute = 0; minute <= 180; minute += 5) {
      await scheduledTick(testEnv, T0 + minute * MINUTE);
    }
    expect(posted(intake)).toEqual([[REFUSAL_MECHANISM, 'open']]);

    telemetry.refusalRows = [];
    for (let minute = 185; minute <= 195; minute += 5) {
      await scheduledTick(testEnv, T0 + minute * MINUTE);
    }
    expect(posted(intake)).toEqual([
      [REFUSAL_MECHANISM, 'open'],
      [REFUSAL_MECHANISM, 'closed'],
    ]);
  });

  it('keeps retrying a new refusal whose open POST fails for longer than the refusal window', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    telemetry.loopRows = [];
    telemetry.refusalRows = [['kilocode-app', 'api', REFUSAL_ROUTE, 403, 50, 5]];

    // A 90-minute intake outage, longer than the 60-minute refusal window.
    telemetry.intakeStatus = 503;
    for (let minute = 0; minute <= 90; minute += 5) {
      await scheduledTick(testEnv, T0 + minute * MINUTE);
    }
    expect(intake).toEqual([]);
    expect(telemetry.intakeAttempts).toBe(19);

    telemetry.intakeStatus = 202;
    await scheduledTick(testEnv, T0 + 95 * MINUTE);
    expect(posted(intake)).toEqual([[REFUSAL_MECHANISM, 'open']]);
  });

  it('never ages an undelivered refusal through the same key on another surface', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    telemetry.loopRows = [];
    // The same refusal key on the gateway surface stays under the actor floor, so it has no
    // finding and its sighting is recorded every run; it must not make the api refusal prior.
    telemetry.refusalRows = [
      ['kilocode-app', 'api', REFUSAL_ROUTE, 403, 50, 5],
      ['kilocode-ai-gateway', 'gateway', REFUSAL_ROUTE, 403, 4, 2],
    ];

    telemetry.intakeStatus = 503;
    for (let minute = 0; minute <= 90; minute += 5) {
      await scheduledTick(testEnv, T0 + minute * MINUTE);
    }
    expect(intake).toEqual([]);

    telemetry.intakeStatus = 202;
    await scheduledTick(testEnv, T0 + 95 * MINUTE);
    expect(posted(intake)).toEqual([[REFUSAL_MECHANISM, 'open']]);
  });

  it('records no refusal history from a run whose new-refusal findings hit the cap', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { telemetry, intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });
    await completeBaseline();
    telemetry.loopRows = [];
    // 50 louder refusals fill the per-detector cap, so REFUSAL_ROUTE (fewest failures) is cut
    // from the findings every run while the intake is down.
    const louder = Array.from({ length: 50 }, (_, index) => [
      'kilocode-app',
      'api',
      `/api/outage/r${index}`,
      403,
      500,
      5,
    ]);
    telemetry.refusalRows = [...louder, ['kilocode-app', 'api', REFUSAL_ROUTE, 403, 10, 5]];

    telemetry.intakeStatus = 503;
    for (let minute = 0; minute <= 90; minute += 5) {
      await scheduledTick(testEnv, T0 + minute * MINUTE);
    }
    expect(intake).toEqual([]);

    // Recovery with only the cut refusal left: it is still new, so it opens.
    telemetry.intakeStatus = 202;
    telemetry.refusalRows = [['kilocode-app', 'api', REFUSAL_ROUTE, 403, 10, 5]];
    await scheduledTick(testEnv, T0 + 95 * MINUTE);
    expect(posted(intake)).toEqual([[REFUSAL_MECHANISM, 'open']]);
  });

  it('seeds a persisting failure as a silent chronic episode while the baseline is incomplete', async () => {
    const intakeUrl = env.SIGNALS_WEBHOOK_URL;
    if (intakeUrl === undefined) throw new Error('production config must set SIGNALS_WEBHOOK_URL');
    const { intake } = installUpstreams(intakeUrl);
    const testEnv = signalEnv({
      O11Y_AXIOM_QUERY_TOKEN: AXIOM_TOKEN,
      KWF_O11Y_INTAKE_TOKEN: INTAKE_TOKEN,
    });

    await scheduledTick(testEnv, T0);
    expect(intake).toEqual([]);
    const state = await getSignalStateDOStub(env).loadSignalState();
    expect(state.baseline).toEqual({
      startedAtMs: T0,
      backfilledFromMs: T0 - 90 * MINUTE,
      backfillFailures: 0,
      // The fake Axiom answered the stuck-job query with healthy
      // completions, so this tick also completed the hour's invariant check.
      lastInvariantCompletedHourMs: T0,
    });
    expect(
      state.episodes.map(({ fingerprint, episode, dispatchedOpen }) => ({
        fingerprint,
        state: episode.state,
        dispatchedOpen,
      }))
    ).toEqual([{ fingerprint: FINGERPRINT, state: 'chronic', dispatchedOpen: false }]);
  });
});
