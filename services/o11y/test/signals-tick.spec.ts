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
const LOOP_ROWS = ['198.51.100.1', '198.51.100.2', '198.51.100.3'].map(actorId => [
  'kilocode-app',
  'api',
  'GET',
  LOOP_ROUTE,
  actorId,
  0,
  40,
]);

/**
 * Stands in for both upstreams: Axiom answers the repetition query with three looping actors
 * while `telemetry.looping` is set and every other query with no rows; the KWF intake records
 * each POST and answers 202. Anything else is an unexpected network call.
 */
function installUpstreams(intakeUrl: string) {
  const telemetry = { looping: true, axiomAuthorizations: new Set<string | null>() };
  const intake: Intake[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === AXIOM_QUERY_URL) {
      telemetry.axiomAuthorizations.add(request.headers.get('authorization'));
      const { apl } = AplRequestSchema.parse(await request.json());
      if (apl.includes('by project, surface, method, route, actorId')) {
        return tabular(LOOP_FIELDS, telemetry.looping ? LOOP_ROWS : []);
      }
      return tabular(['project'], []);
    }
    if (request.url === intakeUrl && request.method === 'POST') {
      intake.push({
        authorization: request.headers.get('authorization'),
        body: await request.json(),
      });
      return new Response(null, { status: 202 });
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
  await getSignalStateDOStub(env).commitSignalRun({
    nowMs: T0 - MINUTE,
    baseline: { startedAtMs: T0 - 15 * DAY, backfilledFromMs: T0 - 30 * DAY },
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
    telemetry.looping = false;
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
    expect(state.baseline).toEqual({ startedAtMs: T0, backfilledFromMs: T0 - 90 * MINUTE });
    expect(
      state.episodes.map(({ fingerprint, episode, dispatchedOpen }) => ({
        fingerprint,
        state: episode.state,
        dispatchedOpen,
      }))
    ).toEqual([{ fingerprint: FINGERPRINT, state: 'chronic', dispatchedOpen: false }]);
  });
});
