import { describe, expect, it } from 'vitest';

import {
  computeSignalFingerprint,
  DETECTOR_SIGNAL_CLASS,
  EpisodeStateSchema,
  MAX_MUTE_MS,
  SignalEpisodeWebhookPayloadSchema,
  type DetectorId,
  type EpisodeState,
  type SignalEpisodeWebhookPayload,
} from '@kilocode/app-shared/observability';

import { detectZeroSuccess, type SignalFinding } from './detectors';
import {
  CONSECUTIVE_BELOW_TO_RESOLVE,
  createClosedEpisode,
  FLAP_WINDOW_MS,
  muteSignalEpisode,
  transitionSignalEpisode,
} from './episode-machine';
import { servedKey, type SignalEventRow } from './noise-filters';
import { parseSignalConfig, runSignalRunner, type StoredSignalEpisode } from './runner';

const T0 = 1_700_000_000_000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('episode state machine', () => {
  function openCloseCycle(state: Parameters<typeof transitionSignalEpisode>[0], atMs: number) {
    let notifications = 0;
    let result = transitionSignalEpisode(state, { kind: 'above', atMs });
    if (result.notify) notifications += 1;
    let current = result.state;
    for (let i = 1; i <= 3; i++) {
      result = transitionSignalEpisode(current, { kind: 'below', atMs: atMs + i * MINUTE });
      if (result.notify) notifications += 1;
      current = result.state;
    }
    return { state: current, notifications };
  }

  it('promotes to chronic on the 3rd cycle in 24h with exactly 1 notification total', () => {
    let state = createClosedEpisode();
    let notifications = 0;
    for (let cycle = 0; cycle < 3; cycle++) {
      const atMs = T0 + cycle * HOUR;
      const opened = transitionSignalEpisode(state, { kind: 'above', atMs });
      if (opened.notify) notifications += 1;
      if (cycle === 2) {
        expect(opened.state.state).toBe('chronic');
        state = opened.state;
        break;
      }
      const closed = openCloseCycle(state, atMs);
      // openCloseCycle re-opens from `state`; count its notifications instead of `opened`.
      notifications += closed.notifications - (opened.notify ? 1 : 0);
      state = closed.state;
      expect(state.state).toBe('closed');
    }
    expect(notifications).toBe(1);
    // Chronic emits zero repeat notifications while it persists.
    const still = transitionSignalEpisode(state, { kind: 'above', atMs: T0 + 4 * HOUR });
    expect(still.notify).toBe(false);
    expect(still.state.state).toBe('chronic');
  });

  it('resolves after exactly 3 consecutive clean windows, not 2', () => {
    let state = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + MINUTE }).state;
    expect(state.state).toBe('resolving');
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 2 * MINUTE }).state;
    expect(state.state).toBe('resolving');
    // A relapse resets the clean count instead of closing.
    state = transitionSignalEpisode(state, { kind: 'above', atMs: T0 + 3 * MINUTE }).state;
    expect(state.state).toBe('open');
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 4 * MINUTE }).state;
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 5 * MINUTE }).state;
    const closed = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + 6 * MINUTE });
    expect(closed.state.state).toBe('closed');
    expect(closed.notify).toBe(false);
  });

  it('resolves chronic episodes through consecutive clean windows', () => {
    const chronic: EpisodeState = {
      state: 'chronic',
      openedAtMs: T0,
      consecutiveBelowCount: 0,
      cycleTimestampsMs: [T0 - FLAP_WINDOW_MS - HOUR, T0],
    };
    expect(EpisodeStateSchema.safeParse(chronic).success).toBe(true);

    let state: EpisodeState = chronic;
    for (let count = 1; count < CONSECUTIVE_BELOW_TO_RESOLVE; count++) {
      const progress = transitionSignalEpisode(state, {
        kind: 'below',
        atMs: T0 + count * MINUTE,
      });
      expect(progress.state).toMatchObject({
        state: 'chronic',
        openedAtMs: T0,
        consecutiveBelowCount: count,
      });
      expect(progress.stateChanged).toBe(true);
      expect(progress.notify).toBe(false);
      expect(progress.transition).toBe('chronic->chronic');
      expect(EpisodeStateSchema.safeParse(progress.state).success).toBe(true);
      state = progress.state;
    }

    // A relapse clears the partial clean-window progress.
    const relapse = transitionSignalEpisode(state, { kind: 'above', atMs: T0 + 10 * MINUTE });
    expect(relapse.state).toMatchObject({
      state: 'chronic',
      openedAtMs: T0,
      consecutiveBelowCount: 0,
    });
    expect(relapse.stateChanged).toBe(true);
    expect(relapse.notify).toBe(false);
    expect(relapse.transition).toBe('chronic->chronic');

    // Missing telemetry during partial progress preserves the episode bit-for-bit.
    const partial = transitionSignalEpisode(relapse.state, {
      kind: 'below',
      atMs: T0 + 11 * MINUTE,
    }).state;
    expect(partial).toMatchObject({ state: 'chronic', consecutiveBelowCount: 1 });
    const noData = transitionSignalEpisode(partial, { kind: 'no_data', atMs: T0 + 12 * MINUTE });
    expect(noData.state).toBe(partial);
    expect(noData.stateChanged).toBe(false);
    expect(noData.notify).toBe(false);

    state = partial;
    for (let count = 2; count < CONSECUTIVE_BELOW_TO_RESOLVE; count++) {
      const progress = transitionSignalEpisode(state, {
        kind: 'below',
        atMs: T0 + (10 + count) * MINUTE,
      });
      expect(progress.state).toMatchObject({ state: 'chronic', consecutiveBelowCount: count });
      expect(progress.transition).toBe('chronic->chronic');
      state = progress.state;
    }

    const closed = transitionSignalEpisode(state, {
      kind: 'below',
      atMs: T0 + (CONSECUTIVE_BELOW_TO_RESOLVE + 10) * MINUTE,
    });
    expect(closed.state.state).toBe('closed');
    expect(closed.state.consecutiveBelowCount).toBe(0);
    expect(closed.state.cycleTimestampsMs).toEqual([T0]);
    expect(closed.stateChanged).toBe(true);
    expect(closed.notify).toBe(false);
    expect(closed.transition).toBe('chronic->closed');
    expect(EpisodeStateSchema.safeParse(closed.state).success).toBe(true);
  });

  it('no-data preserves state bit-for-bit in every branch', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    const resolving = transitionSignalEpisode(open, { kind: 'below', atMs: T0 + MINUTE }).state;
    for (const state of [createClosedEpisode(), open, resolving]) {
      const result = transitionSignalEpisode(state, { kind: 'no_data', atMs: T0 + 100 * HOUR });
      expect(result.state).toBe(state);
      expect(result.stateChanged).toBe(false);
      expect(result.notify).toBe(false);
    }
  });

  it('promotes an episode open > 24h to chronic without notifying', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    const chronic = transitionSignalEpisode(open, { kind: 'above', atMs: T0 + 25 * HOUR });
    expect(chronic.state.state).toBe('chronic');
    expect(chronic.notify).toBe(false);
  });

  it('rejects a mute over 30 days through the Zod schema', () => {
    expect(() =>
      muteSignalEpisode(createClosedEpisode(), {
        mutedAtMs: T0,
        untilMs: T0 + MAX_MUTE_MS + 1,
        reason: 'x',
      })
    ).toThrow();
    const muted = muteSignalEpisode(createClosedEpisode(), {
      mutedAtMs: T0,
      untilMs: T0 + HOUR,
      reason: 'known maintenance',
    });
    expect(muted.state).toBe('muted');
    // While muted, above-threshold evidence neither opens nor notifies.
    const during = transitionSignalEpisode(muted, { kind: 'above', atMs: T0 + 30 * MINUTE });
    expect(during.state.state).toBe('muted');
    expect(during.notify).toBe(false);
  });

  it('caps cycleTimestampsMs at the most recent 64 entries', () => {
    const flooded: EpisodeState = {
      state: 'closed',
      consecutiveBelowCount: 0,
      cycleTimestampsMs: Array.from({ length: 100 }, (_, i) => T0 - 100 + i),
    };
    const result = transitionSignalEpisode(flooded, { kind: 'above', atMs: T0 });
    expect(result.state.cycleTimestampsMs).toHaveLength(64);
    expect(result.state.cycleTimestampsMs.at(-1)).toBe(T0);
    expect(EpisodeStateSchema.safeParse(result.state).success).toBe(true);
  });

  it('retains a cycle timestamp at the exact inclusive flap-window boundary', () => {
    const closed: EpisodeState = {
      state: 'closed',
      consecutiveBelowCount: 0,
      cycleTimestampsMs: [T0],
    };
    const exact = transitionSignalEpisode(closed, {
      kind: 'above',
      atMs: T0 + FLAP_WINDOW_MS,
    });
    expect(exact.state.state).toBe('open');
    expect(exact.notify).toBe(false);
    expect(exact.state.cycleTimestampsMs).toEqual([T0, T0 + FLAP_WINDOW_MS]);

    const expired = transitionSignalEpisode(closed, {
      kind: 'above',
      atMs: T0 + FLAP_WINDOW_MS + 1,
    });
    expect(expired.state.state).toBe('open');
    expect(expired.notify).toBe(true);
    expect(expired.state.cycleTimestampsMs).toEqual([T0 + FLAP_WINDOW_MS + 1]);
  });

  it('prunes expired timestamps on a below observation only past the flap window', () => {
    const closed: EpisodeState = {
      state: 'closed',
      consecutiveBelowCount: 0,
      cycleTimestampsMs: [T0],
    };
    const exact = transitionSignalEpisode(closed, {
      kind: 'below',
      atMs: T0 + FLAP_WINDOW_MS,
    });
    expect(exact.stateChanged).toBe(false);
    expect(exact.state).toBe(closed);
    expect(exact.notify).toBe(false);
    expect(exact.transition).toBe('closed->closed');

    const expired = transitionSignalEpisode(closed, {
      kind: 'below',
      atMs: T0 + FLAP_WINDOW_MS + 1,
    });
    expect(expired.stateChanged).toBe(true);
    expect(expired.state).toMatchObject({ state: 'closed', cycleTimestampsMs: [] });
    expect(expired.notify).toBe(false);
    expect(expired.transition).toBe('closed->closed');
  });

  it('prunes only expired cycles across multiple prior cycles before reopening', () => {
    const closed: EpisodeState = {
      state: 'closed',
      consecutiveBelowCount: 0,
      cycleTimestampsMs: [T0, T0 + HOUR],
    };
    const partialExpiry = transitionSignalEpisode(closed, {
      kind: 'above',
      atMs: T0 + FLAP_WINDOW_MS + 1,
    });
    expect(partialExpiry.state.state).toBe('open');
    expect(partialExpiry.notify).toBe(false);
    expect(partialExpiry.state.cycleTimestampsMs).toEqual([T0 + HOUR, T0 + FLAP_WINDOW_MS + 1]);

    const fullExpiry = transitionSignalEpisode(closed, {
      kind: 'above',
      atMs: T0 + HOUR + FLAP_WINDOW_MS + 1,
    });
    expect(fullExpiry.state.state).toBe('open');
    expect(fullExpiry.notify).toBe(true);
    expect(fullExpiry.state.cycleTimestampsMs).toEqual([T0 + HOUR + FLAP_WINDOW_MS + 1]);
  });

  it('mute expiry resumes the suspended active episode with hysteresis intact', () => {
    // Open at T0, one clean window (resolving, count 1), then mute for 1h.
    let state = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    state = transitionSignalEpisode(state, { kind: 'below', atMs: T0 + MINUTE }).state;
    expect(state.state).toBe('resolving');
    const muted = muteSignalEpisode(state, {
      mutedAtMs: T0 + 2 * MINUTE,
      untilMs: T0 + HOUR,
      reason: 'maintenance',
    });
    if (muted.state !== 'muted') throw new Error('expected muted');
    expect(muted).toMatchObject({
      openedAtMs: T0,
      activeState: 'resolving',
      consecutiveBelowCount: 1,
    });
    // After expiry a clean window is the SECOND clean window, not a restart:
    // still resolving with the original openedAt, then the third closes.
    const resumed = transitionSignalEpisode(muted, { kind: 'below', atMs: T0 + HOUR });
    expect(resumed.transition).toBe('muted->resolving');
    if (resumed.state.state !== 'resolving') throw new Error('expected resolving');
    expect(resumed.state.openedAtMs).toBe(T0);
    expect(resumed.state.consecutiveBelowCount).toBe(2);
    const closed = transitionSignalEpisode(resumed.state, {
      kind: 'below',
      atMs: T0 + HOUR + MINUTE,
    });
    expect(closed.state.state).toBe('closed');
    // Above-threshold after expiry resumes the same episode (chronic clock
    // still runs from the original open), without a fresh notification.
    const resumedAbove = transitionSignalEpisode(muted, { kind: 'above', atMs: T0 + HOUR });
    expect(resumedAbove.notify).toBe(false);
    if (resumedAbove.state.state !== 'open') throw new Error('expected open');
    expect(resumedAbove.state.openedAtMs).toBe(T0);
  });

  it('marks worsening only when the caller flags acceleration', () => {
    const open = transitionSignalEpisode(createClosedEpisode(), { kind: 'above', atMs: T0 }).state;
    expect(transitionSignalEpisode(open, { kind: 'above', atMs: T0 + MINUTE }).state.state).toBe(
      'open'
    );
    expect(
      transitionSignalEpisode(open, { kind: 'above', atMs: T0 + MINUTE, worsening: true }).state
        .state
    ).toBe('worsening');
  });
});

describe('signal runner', () => {
  function sampleFinding(): SignalFinding {
    const rows: SignalEventRow[] = ['a', 'b', 'c', 'd', 'e'].flatMap(actorId =>
      [0, 1].map(offset => ({
        route: '/github/link',
        method: 'POST',
        status: 500,
        actorId,
        timestampMs: T0 + offset,
      }))
    );
    const findings = detectZeroSuccess(rows, {
      workedPrior7d: new Set([servedKey('POST', '/github/link')]),
      windowMinutes: 15,
      surface: 'web',
    });
    const finding = findings[0];
    if (finding === undefined) throw new Error('expected a finding');
    return finding;
  }

  const webhookConfig = parseSignalConfig({
    O11Y_SIGNALS_ENABLED: 'true',
    SIGNALS_DISPATCH_MODE: 'webhook',
    SIGNALS_WEBHOOK_URL: 'https://example.invalid/intake/o11y',
  });

  type Episodes = ReadonlyMap<string, StoredSignalEpisode>;

  /** One run; `episodes` carries forward the stored state, as the Durable Object does. */
  async function run(args: {
    findings?: SignalFinding[];
    episodes?: Episodes;
    observed?: DetectorId[];
    baseline?: DetectorId[];
    config?: typeof webhookConfig;
    nowMs?: number;
    fetchImpl?: typeof fetch;
    intakeToken?: string | null;
    log?: (line: string) => void;
    monotonicNowMs?: () => number;
    leaseExpiresAtMs?: number;
    wallClockMs?: () => number;
  }) {
    const summary = await runSignalRunner(
      {
        findings: args.findings ?? [],
        observedDetectors: new Set(args.observed ?? ['zero_success']),
        baselineDetectors: new Set(args.baseline ?? []),
        episodes: args.episodes ?? new Map(),
      },
      args.config ?? webhookConfig,
      {
        log: args.log ?? (() => {}),
        nowMs: args.nowMs ?? T0,
        ...(args.fetchImpl === undefined ? {} : { fetchImpl: args.fetchImpl }),
        ...(args.intakeToken === null ? {} : { intakeToken: args.intakeToken ?? 'intake-token' }),
        ...(args.monotonicNowMs === undefined ? {} : { monotonicNowMs: args.monotonicNowMs }),
        ...(args.leaseExpiresAtMs === undefined ? {} : { leaseExpiresAtMs: args.leaseExpiresAtMs }),
        ...(args.wallClockMs === undefined ? {} : { wallClockMs: args.wallClockMs }),
      }
    );
    const episodes = new Map(args.episodes ?? []);
    for (const [fingerprint, episode] of summary.changed) episodes.set(fingerprint, episode);
    return { summary, episodes };
  }

  function withMechanism(finding: SignalFinding, mechanism: string): SignalFinding {
    return {
      ...finding,
      mechanism,
      fingerprint: computeSignalFingerprint({
        surface: finding.surface,
        mechanism,
        failure: finding.failure,
      }),
    };
  }

  function withDetector(
    finding: SignalFinding,
    detectorId: DetectorId,
    mechanism: string,
    severity: SignalFinding['severity']
  ): SignalFinding {
    return {
      ...withMechanism(finding, mechanism),
      detectorId,
      signalClass: DETECTOR_SIGNAL_CLASS[detectorId],
      severity,
    };
  }

  /** Records every POST; a body outside the v1 wire contract fails the parse here. */
  function recordingFetch(status = 200) {
    const requests: Array<{ headers: Headers; body: SignalEpisodeWebhookPayload }> = [];
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      requests.push({
        headers: new Headers(init?.headers),
        body: SignalEpisodeWebhookPayloadSchema.parse(body),
      });
      return new Response('ok', { status });
    }) as typeof fetch;
    return { requests, fetchImpl };
  }

  /** Controlled POSTs that start immediately and settle only when the test responds. */
  function controlledFetch() {
    const pending: Array<{ respond: (status?: number) => void }> = [];
    let started = 0;
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = (() => {
      started += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<Response>(resolve => {
        pending.push({
          respond: (status = 200) => {
            inFlight -= 1;
            resolve(new Response(null, { status }));
          },
        });
      });
    }) as typeof fetch;
    return {
      fetchImpl,
      pending,
      get started() {
        return started;
      },
      get peak() {
        return peak;
      },
    };
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }

  it('parses config fail-closed: disabled and shadow by default', () => {
    expect(parseSignalConfig({})).toMatchObject({ enabled: false, dispatchMode: 'shadow' });
    expect(
      parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'yes', SIGNALS_DISPATCH_MODE: 'loud' })
    ).toMatchObject({
      enabled: false,
      dispatchMode: 'shadow',
    });
    expect(webhookConfig).toMatchObject({ enabled: true, dispatchMode: 'webhook' });
  });

  it('ignores a malformed webhook URL outside webhook mode', () => {
    const shadow = parseSignalConfig({
      O11Y_SIGNALS_ENABLED: 'true',
      SIGNALS_DISPATCH_MODE: 'shadow',
      SIGNALS_WEBHOOK_URL: 'not a url',
    });
    expect(shadow).toMatchObject({ enabled: true, dispatchMode: 'shadow' });
    expect(shadow.webhookUrl).toBeUndefined();
    const disabled = parseSignalConfig({ SIGNALS_WEBHOOK_URL: '::::' });
    expect(disabled).toMatchObject({ enabled: false, dispatchMode: 'shadow' });
    expect(disabled.webhookUrl).toBeUndefined();
    // Disabled + webhook mode still never validates the URL.
    const disabledWebhook = parseSignalConfig({
      O11Y_SIGNALS_ENABLED: 'false',
      SIGNALS_DISPATCH_MODE: 'webhook',
      SIGNALS_WEBHOOK_URL: 'not a url',
    });
    expect(disabledWebhook).toMatchObject({ enabled: false, dispatchMode: 'webhook' });
    expect(disabledWebhook.webhookUrl).toBeUndefined();
  });

  it('emits structured shadow logs and never calls fetch in shadow mode', async () => {
    const lines: string[] = [];
    const { requests, fetchImpl } = recordingFetch();
    const { summary } = await run({
      findings: [sampleFinding()],
      config: parseSignalConfig({ O11Y_SIGNALS_ENABLED: 'true' }),
      fetchImpl,
      log: line => lines.push(line),
    });
    expect(summary).toMatchObject({ evaluated: 1, emitted: 1, dispatched: 0, schemaErrors: 0 });
    expect(requests).toHaveLength(0);
    const parsed = JSON.parse(lines[0] as string) as {
      event: string;
      payload: { dispatchMode: string };
    };
    expect(parsed.event).toBe('o11y.signal.shadow');
    expect(parsed.payload.dispatchMode).toBe('shadow');
  });

  it('POSTs a fresh episode once with the intake bearer token and the v1 body', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    const first = await run({ findings: [finding], fetchImpl });
    expect(first.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer intake-token');
    expect(requests[0]?.body).toMatchObject({
      version: 'v1',
      kind: 'o11y.signal.episode',
      detectorId: 'zero_success',
      fingerprint: finding.fingerprint,
      observedAtMs: T0,
      episode: { state: 'open' },
      dispatchMode: 'webhook',
    });
    // Same open episode again: open -> open does not notify, so no POST.
    const second = await run({
      findings: [finding],
      episodes: first.episodes,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(second.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(1);
    expect(second.episodes.get(finding.fingerprint)?.episode.state).toBe('open');
  });

  it('POSTs the close once after three clean runs of a dispatched episode', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    let state = (await run({ findings: [finding], fetchImpl })).episodes;
    for (let i = 1; i <= 3; i++) {
      state = (await run({ episodes: state, fetchImpl, nowMs: T0 + i * 5 * MINUTE })).episodes;
    }
    expect(requests.map(request => request.body.episode.state)).toEqual(['open', 'closed']);
    expect(requests[1]?.body).toMatchObject({
      fingerprint: finding.fingerprint,
      observedAtMs: T0 + 15 * MINUTE,
    });
    expect(state.get(finding.fingerprint)).toMatchObject({
      episode: { state: 'closed' },
      dispatchedOpen: false,
    });
    // A closed episode owes nothing further.
    await run({ episodes: state, fetchImpl, nowMs: T0 + 20 * MINUTE });
    expect(requests).toHaveLength(2);
  });

  it('keeps a failed close pending and replays it on the next run', async () => {
    const finding = sampleFinding();
    const ok = recordingFetch();
    let state = (await run({ findings: [finding], fetchImpl: ok.fetchImpl })).episodes;
    for (let i = 1; i <= 2; i++) {
      state = (await run({ episodes: state, fetchImpl: ok.fetchImpl, nowMs: T0 + i * MINUTE }))
        .episodes;
    }
    const failing = recordingFetch(503);
    const failed = await run({
      episodes: state,
      fetchImpl: failing.fetchImpl,
      nowMs: T0 + 3 * MINUTE,
    });
    expect(failed.summary.dispatchErrors).toBe(1);
    expect(failed.episodes.get(finding.fingerprint)?.episode.state).toBe('resolving');
    const retried = await run({
      episodes: failed.episodes,
      fetchImpl: ok.fetchImpl,
      nowMs: T0 + 4 * MINUTE,
    });
    expect(retried.summary.dispatched).toBe(1);
    expect(retried.episodes.get(finding.fingerprint)?.episode.state).toBe('closed');
  });

  it('closes an episode whose open was never delivered without POSTing', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    let state = (await run({ findings: [finding], baseline: ['zero_success'], fetchImpl }))
      .episodes;
    for (let i = 1; i <= 3; i++) {
      state = (await run({ episodes: state, fetchImpl, nowMs: T0 + i * MINUTE })).episodes;
    }
    expect(state.get(finding.fingerprint)?.episode.state).toBe('closed');
    expect(requests).toHaveLength(0);
  });

  it('seeds a silent chronic episode during baseline, then notifies it exactly once', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    const seeded = await run({ findings: [finding], baseline: ['zero_success'], fetchImpl });
    expect(requests).toHaveLength(0);
    expect(seeded.episodes.get(finding.fingerprint)?.episode.state).toBe('chronic');
    // Once the baseline completes, the persisting failure is investigated once.
    const notified = await run({
      findings: [finding],
      episodes: seeded.episodes,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(notified.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.episode.state).toBe('chronic');
    // It then stays silent while chronic.
    const silent = await run({
      findings: [finding],
      episodes: notified.episodes,
      fetchImpl,
      nowMs: T0 + 10 * MINUTE,
    });
    expect(silent.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('keeps a baseline seed across resolving and reopening during baseline, then one-shots once', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    let state = (await run({ findings: [finding], baseline: ['zero_success'], fetchImpl }))
      .episodes;
    expect(state.get(finding.fingerprint)).toMatchObject({
      episode: { state: 'chronic' },
      baselineSeeded: true,
      dispatchedOpen: false,
    });

    // Three clean baseline runs resolve it; resolving clears the seed.
    for (let i = 1; i <= 3; i++) {
      state = (
        await run({
          episodes: state,
          baseline: ['zero_success'],
          fetchImpl,
          nowMs: T0 + i * MINUTE,
        })
      ).episodes;
    }
    expect(state.get(finding.fingerprint)?.episode.state).toBe('closed');
    expect(state.get(finding.fingerprint)?.baselineSeeded).toBeUndefined();

    // Reopening during baseline seeds chronic again and is tracked as baseline-seeded.
    state = (
      await run({
        findings: [finding],
        episodes: state,
        baseline: ['zero_success'],
        fetchImpl,
        nowMs: T0 + 4 * MINUTE,
      })
    ).episodes;
    expect(state.get(finding.fingerprint)).toMatchObject({
      episode: { state: 'chronic' },
      baselineSeeded: true,
      dispatchedOpen: false,
    });
    expect(requests).toHaveLength(0);

    // Once the baseline completes, the one-shot open is delivered exactly once.
    const notified = await run({
      findings: [finding],
      episodes: state,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(notified.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      fingerprint: finding.fingerprint,
      episode: { state: 'chronic' },
    });
    expect(notified.episodes.get(finding.fingerprint)).toMatchObject({
      dispatchedOpen: true,
    });
    expect(notified.episodes.get(finding.fingerprint)?.baselineSeeded).toBeUndefined();
  });

  it('does not one-shot a two-cycle flap promoted to chronic without a baseline seed', async () => {
    const finding = sampleFinding();
    const closedFlap: StoredSignalEpisode = {
      episode: {
        state: 'closed',
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [T0 - 2 * HOUR, T0 - HOUR],
      },
      finding,
      dispatchedOpen: false,
    };
    const { requests, fetchImpl } = recordingFetch();
    const promoted = await run({
      findings: [finding],
      episodes: new Map([[finding.fingerprint, closedFlap]]),
      fetchImpl,
    });
    expect(promoted.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
    expect(promoted.episodes.get(finding.fingerprint)?.episode.state).toBe('chronic');
    expect(promoted.episodes.get(finding.fingerprint)?.baselineSeeded).toBeUndefined();
    const still = await run({
      findings: [finding],
      episodes: promoted.episodes,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(still.summary.dispatched).toBe(0);
    expect(requests).toHaveLength(0);
  });

  it('never moves the episode of a detector whose telemetry was not read', async () => {
    const finding = sampleFinding();
    const { fetchImpl } = recordingFetch();
    let state = (await run({ findings: [finding], fetchImpl })).episodes;
    for (let i = 1; i <= 5; i++) {
      state = (await run({ episodes: state, observed: [], fetchImpl, nowMs: T0 + i * MINUTE }))
        .episodes;
    }
    expect(state.get(finding.fingerprint)?.episode.state).toBe('open');
  });

  it('never closes an episode whose finding or detector the per-run cap cut short', async () => {
    const finding = sampleFinding();
    const sibling = withMechanism(finding, 'zero_success:POST /sibling');
    const fillers = Array.from({ length: 100 }, (_, index) =>
      withMechanism(finding, `zero_success:POST /filler/${index}`)
    );
    const { requests, fetchImpl } = recordingFetch();
    let state = (await run({ findings: [finding, sibling], fetchImpl })).episodes;
    // Seed the fillers as already-dispatched chronic episodes so only the first two opens POST.
    const seeded = new Map(state);
    for (const filler of fillers) {
      seeded.set(filler.fingerprint, {
        episode: {
          state: 'chronic',
          openedAtMs: T0 - HOUR,
          consecutiveBelowCount: 0,
          cycleTimestampsMs: [],
        },
        finding: filler,
        dispatchedOpen: true,
      });
    }
    state = seeded;
    for (let i = 1; i <= 4; i++) {
      // The finding sits past the 100-finding cap; its sibling did not fire this run, but the
      // detector lost findings to the cap, so neither may count as clean.
      state = (
        await run({
          findings: [...fillers, finding],
          observed: ['zero_success'],
          episodes: state,
          fetchImpl,
          nowMs: T0 + i * 5 * MINUTE,
        })
      ).episodes;
    }
    expect(state.get(finding.fingerprint)?.episode.state).toBe('open');
    expect(state.get(sibling.fingerprint)?.episode.state).toBe('open');
    expect(requests.map(request => request.body.episode.state)).toEqual(['open', 'open']);
  });

  it('prioritizes page findings ahead of earlier ticket and info findings at the cap', async () => {
    const base = sampleFinding();
    const info = withDetector(base, 'zero_success', 'zero_success:POST /info', 'info');
    const ticket = withDetector(base, 'zero_success', 'zero_success:POST /ticket', 'ticket');
    const page = withDetector(
      base,
      'new_refusal_reason',
      'new_refusal_reason:refusal-rate-increased',
      'page'
    );
    const { summary } = await run({
      findings: [info, ticket, page],
      config: { ...webhookConfig, maxFindingsPerRun: 2, dispatchMode: 'shadow' },
    });
    expect(summary.evaluated).toBe(2);
    expect(summary.changed.has(page.fingerprint)).toBe(true);
    expect(summary.changed.has(ticket.fingerprint)).toBe(true);
    expect(summary.changed.has(info.fingerprint)).toBe(false);
  });

  it('shares capped slots across detectors in round-robin order', async () => {
    const base = sampleFinding();
    const burst = Array.from({ length: 5 }, (_, index) =>
      withDetector(base, 'zero_success', `zero_success:POST /burst/${index}`, 'ticket')
    );
    const refusal = withDetector(
      base,
      'new_refusal_reason',
      'new_refusal_reason:refusal-rate-increased',
      'ticket'
    );
    const release = withDetector(
      base,
      'release_delta',
      'release_delta:error-rate-increased',
      'ticket'
    );
    const { summary } = await run({
      findings: [...burst, refusal, release],
      config: { ...webhookConfig, maxFindingsPerRun: 3, dispatchMode: 'shadow' },
    });
    expect(summary.evaluated).toBe(3);
    expect(summary.changed.has(refusal.fingerprint)).toBe(true);
    expect(summary.changed.has(release.fingerprint)).toBe(true);
    expect(summary.changed.has(burst[0]!.fingerprint)).toBe(true);
    expect(summary.changed.has(burst[1]!.fingerprint)).toBe(false);
  });

  it('closes silent later-detector episodes despite earlier zero_success bursts', async () => {
    const base = sampleFinding();
    const burst = Array.from({ length: 100 }, (_, index) =>
      withDetector(base, 'zero_success', `zero_success:POST /storm/${index}`, 'ticket')
    );
    const refusal = withDetector(
      base,
      'new_refusal_reason',
      'new_refusal_reason:refusal-rate-increased',
      'ticket'
    );
    const refusalSibling = withDetector(
      base,
      'new_refusal_reason',
      'new_refusal_reason:refusal-rate-sustained',
      'ticket'
    );
    const release = withDetector(
      base,
      'release_delta',
      'release_delta:error-rate-increased',
      'ticket'
    );
    const releaseSibling = withDetector(
      base,
      'release_delta',
      'release_delta:error-rate-sustained',
      'ticket'
    );
    const { fetchImpl } = recordingFetch();
    let state = (await run({ findings: [refusalSibling, releaseSibling], fetchImpl })).episodes;
    for (let i = 1; i <= 3; i++) {
      state = (
        await run({
          findings: [...burst, refusal, release],
          observed: ['zero_success', 'new_refusal_reason', 'release_delta'],
          episodes: state,
          fetchImpl,
          nowMs: T0 + i * 5 * MINUTE,
        })
      ).episodes;
    }
    expect(state.get(refusalSibling.fingerprint)?.episode.state).toBe('closed');
    expect(state.get(releaseSibling.fingerprint)?.episode.state).toBe('closed');
  });

  it('buckets an unrecognized runtime severity under info without throwing', async () => {
    const base = sampleFinding();
    const bad = {
      ...withDetector(base, 'zero_success', 'zero_success:POST /invalid-severity', 'info'),
      severity: 'unexpected',
    } as unknown as SignalFinding;
    const page = withDetector(
      base,
      'new_refusal_reason',
      'new_refusal_reason:refusal-rate-increased',
      'page'
    );
    const { summary } = await run({
      findings: [bad, page],
      config: { ...webhookConfig, maxFindingsPerRun: 2, dispatchMode: 'shadow' },
    });
    expect(summary.evaluated).toBe(2);
    expect(summary.schemaErrors).toBe(1);
    expect(summary.changed.has(page.fingerprint)).toBe(true);
  });

  it('sends no further POST once the run lease is about to expire mid-dispatch', async () => {
    const first = sampleFinding();
    const later = [1, 2].map(index => withMechanism(first, `zero_success:POST /later/${index}`));
    let wallMs = 1_000_000;
    let fetches = 0;
    const lines: string[] = [];
    const { summary, episodes } = await run({
      findings: [first, ...later],
      // Each POST takes 70 s of wall time; the lease has 100 s left when dispatch starts, so after
      // the first POST less than one POST timeout plus the safety margin remains.
      leaseExpiresAtMs: wallMs + 100_000,
      wallClockMs: () => wallMs,
      fetchImpl: (async () => {
        fetches += 1;
        wallMs += 70_000;
        return new Response('ok');
      }) as typeof fetch,
      log: line => lines.push(line),
    });
    expect(fetches).toBe(1);
    expect(summary).toMatchObject({ dispatched: 1, deferred: 2, dispatchErrors: 0 });
    expect(episodes.has(first.fingerprint)).toBe(true);
    for (const finding of later) expect(episodes.has(finding.fingerprint)).toBe(false);
    expect(lines.filter(line => line.includes('"reason":"lease_expiring"'))).toHaveLength(2);
  });

  it('refuses to follow an intake redirect and keeps the notify pending', async () => {
    const finding = sampleFinding();
    const redirects: unknown[] = [];
    const lines: string[] = [];
    const { summary, episodes } = await run({
      findings: [finding],
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        redirects.push(init?.redirect);
        return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test' } });
      }) as typeof fetch,
      log: line => lines.push(line),
    });
    expect(redirects).toEqual(['manual']);
    expect(summary.dispatchErrors).toBe(1);
    expect(episodes.has(finding.fingerprint)).toBe(false);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      reason: 'webhook_http_error',
      status: 302,
    });
  });

  it('fails closed without the intake token: logs, keeps prior state, retries next run', async () => {
    const finding = sampleFinding();
    const lines: string[] = [];
    const { requests, fetchImpl } = recordingFetch();
    const missing = await run({
      findings: [finding],
      fetchImpl,
      intakeToken: null,
      log: line => lines.push(line),
    });
    expect(requests).toHaveLength(0);
    expect(missing.summary.dispatchErrors).toBe(1);
    expect(missing.episodes.has(finding.fingerprint)).toBe(false);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      event: 'o11y.signal.dispatch_error',
      reason: 'intake_token_unavailable',
    });
    const retried = await run({
      findings: [finding],
      episodes: missing.episodes,
      fetchImpl,
      nowMs: T0 + MINUTE,
    });
    expect(retried.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it('retries a failed POST next run and does not repeat a successful one', async () => {
    const finding = sampleFinding();
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts += 1;
      return attempts === 1 ? new Response('no', { status: 500 }) : new Response('ok');
    }) as typeof fetch;
    const failed = await run({ findings: [finding], fetchImpl });
    expect(failed.summary.dispatched).toBe(0);
    expect(failed.summary.dispatchErrors).toBe(1);
    // The failed dispatch did not consume the one-time notify.
    expect(failed.episodes.get(finding.fingerprint)).toBeUndefined();
    const retried = await run({
      findings: [finding],
      episodes: failed.episodes,
      fetchImpl,
      nowMs: T0 + 1000,
    });
    expect(attempts).toBe(2);
    expect(retried.summary.dispatched).toBe(1);
    const third = await run({
      findings: [finding],
      episodes: retried.episodes,
      fetchImpl,
      nowMs: T0 + 2000,
    });
    expect(third.summary.dispatched).toBe(0);
    expect(attempts).toBe(2);
  });

  it('defers notify findings past the run budget without failing or committing them', async () => {
    const first = sampleFinding();
    const secondMechanism = 'zero_success:POST /other';
    const second = {
      ...first,
      mechanism: secondMechanism,
      fingerprint: computeSignalFingerprint({
        surface: first.surface,
        mechanism: secondMechanism,
        failure: first.failure,
      }),
    };
    let clockMs = 0;
    let fetches = 0;
    const { summary, episodes } = await run({
      findings: [first, second],
      fetchImpl: (async () => {
        fetches += 1;
        clockMs += 30_000;
        return new Response('ok');
      }) as typeof fetch,
      monotonicNowMs: () => clockMs,
    });
    expect(fetches).toBe(1);
    expect(summary.dispatched).toBe(1);
    expect(summary.deferred).toBe(1);
    expect(summary.dispatchErrors).toBe(0);
    expect(episodes.get(first.fingerprint)?.episode.state).toBe('open');
    // Deferred, not failed: its notify transition is still uncommitted.
    expect(episodes.get(second.fingerprint)).toBeUndefined();
  });

  it('records a webhook timeout as a dispatch error and never throws', async () => {
    const timeoutError = new Error('aborted');
    timeoutError.name = 'TimeoutError';
    const lines: string[] = [];
    const { summary } = await run({
      findings: [sampleFinding()],
      fetchImpl: (async () => {
        throw timeoutError;
      }) as typeof fetch,
      log: line => lines.push(line),
    });
    expect(summary.dispatched).toBe(0);
    expect(summary.dispatchErrors).toBe(1);
    expect(lines.some(line => line.includes('o11y.signal.dispatch_error'))).toBe(true);
  });

  it('propagates an unexpected work failure instead of returning a partial summary', async () => {
    const base = sampleFinding();
    const findings = Array.from({ length: 5 }, (_, index) =>
      withMechanism(base, `zero_success:POST /failure/${index}`)
    );
    const controlled = controlledFetch();
    const failure = new Error('clock failure');
    let monotonicCalls = 0;
    await expect(
      run({
        findings,
        fetchImpl: controlled.fetchImpl,
        monotonicNowMs: () => {
          monotonicCalls += 1;
          if (monotonicCalls > 1) throw failure;
          return 0;
        },
      })
    ).rejects.toBe(failure);
    expect(controlled.started).toBe(0);
  });

  it('counts a schema mismatch, sends nothing, and keeps the notify for the next valid run', async () => {
    const finding = sampleFinding();
    const { requests, fetchImpl } = recordingFetch();
    const failed = await run({ findings: [{ ...finding, mechanism: '' }], fetchImpl });
    expect(failed.summary.schemaErrors).toBe(1);
    expect(requests).toHaveLength(0);
    expect(failed.episodes.get(finding.fingerprint)).toBeUndefined();
    const retried = await run({
      findings: [finding],
      episodes: failed.episodes,
      fetchImpl,
      nowMs: T0 + 1000,
    });
    expect(retried.summary.dispatched).toBe(1);
    expect(requests).toHaveLength(1);
  });

  it('never persists a malformed finding on the silent baseline or non-notify paths', async () => {
    const finding = sampleFinding();
    const broken = { ...finding, mechanism: '' };
    const { fetchImpl } = recordingFetch();
    const seeded = await run({ findings: [broken], baseline: ['zero_success'], fetchImpl });
    expect(seeded.summary.schemaErrors).toBe(1);
    expect(seeded.episodes.has(finding.fingerprint)).toBe(false);

    const opened = await run({ findings: [finding], fetchImpl });
    const progressed = await run({
      findings: [broken],
      episodes: opened.episodes,
      fetchImpl,
      nowMs: T0 + 5 * MINUTE,
    });
    expect(progressed.summary.schemaErrors).toBe(1);
    expect(progressed.episodes.get(finding.fingerprint)?.finding).toEqual(finding);
  });

  it('never persists a finding the stored schema rejects though the wire schema accepts it', async () => {
    const finding = sampleFinding();
    // The wire contract takes any 1-64 char flowId and ignores unknown keys; storage does not.
    // The cast is the point: this finding is deliberately outside the FlowId type.
    const offManifest = { ...finding, flowId: 'not_a_registered_flow' } as unknown as SignalFinding;
    const extraKey = { ...finding, sampleRoute: '/github/link' };
    const { requests, fetchImpl } = recordingFetch();
    for (const broken of [offManifest, extraKey]) {
      const seeded = await run({ findings: [broken], baseline: ['zero_success'], fetchImpl });
      expect(seeded.episodes.has(finding.fingerprint)).toBe(false);
      const notified = await run({ findings: [broken], fetchImpl });
      expect(notified.summary.schemaErrors).toBe(1);
      expect(notified.episodes.has(finding.fingerprint)).toBe(false);
    }
    expect(requests).toHaveLength(0);
  });

  it('dispatches a burst of four webhooks at once and queues the fifth', async () => {
    const base = sampleFinding();
    const findings = Array.from({ length: 5 }, (_, index) =>
      withMechanism(base, `zero_success:POST /burst/${index}`)
    );
    const controlled = controlledFetch();
    const runPromise = run({ findings, fetchImpl: controlled.fetchImpl });
    expect(controlled.started).toBe(4);
    expect(controlled.pending).toHaveLength(4);
    expect(controlled.peak).toBe(4);

    controlled.pending.shift()?.respond();
    await flushMicrotasks();
    expect(controlled.started).toBe(5);
    expect(controlled.pending).toHaveLength(4);
    expect(controlled.peak).toBe(4);

    while (controlled.pending.length > 0) {
      controlled.pending.shift()?.respond();
      await flushMicrotasks();
    }
    const { summary, episodes } = await runPromise;
    expect(summary).toMatchObject({ dispatched: 5, deferred: 0, dispatchErrors: 0 });
    expect(controlled.started).toBe(5);
    expect(controlled.peak).toBe(4);
    for (const finding of findings) {
      expect(episodes.get(finding.fingerprint)?.dispatchedOpen).toBe(true);
    }
  });

  it('rechecks the run budget when a queued webhook starts', async () => {
    const base = sampleFinding();
    const findings = Array.from({ length: 5 }, (_, index) =>
      withMechanism(base, `zero_success:POST /budget/${index}`)
    );
    let monotonicMs = 0;
    const lines: string[] = [];
    const controlled = controlledFetch();
    const runPromise = run({
      findings,
      fetchImpl: controlled.fetchImpl,
      monotonicNowMs: () => monotonicMs,
      log: line => lines.push(line),
    });
    expect(controlled.started).toBe(4);

    monotonicMs = 25_000;
    controlled.pending.shift()?.respond();
    await flushMicrotasks();
    expect(controlled.started).toBe(4);
    expect(controlled.pending).toHaveLength(3);

    while (controlled.pending.length > 0) {
      controlled.pending.shift()?.respond();
      await flushMicrotasks();
    }
    const { summary, episodes } = await runPromise;
    expect(summary).toMatchObject({ dispatched: 4, deferred: 1, dispatchErrors: 0 });
    expect(episodes.has(findings[4]?.fingerprint ?? '')).toBe(false);
    expect(lines.filter(line => line.includes('"reason":"budget_exhausted"'))).toHaveLength(1);
  });

  it('rechecks the lease fence when a queued webhook starts', async () => {
    const base = sampleFinding();
    const findings = Array.from({ length: 5 }, (_, index) =>
      withMechanism(base, `zero_success:POST /lease/${index}`)
    );
    let wallMs = 1_000_000;
    const leaseExpiresAtMs = wallMs + 100_000;
    const lines: string[] = [];
    const controlled = controlledFetch();
    const runPromise = run({
      findings,
      fetchImpl: controlled.fetchImpl,
      leaseExpiresAtMs,
      wallClockMs: () => wallMs,
      log: line => lines.push(line),
    });
    expect(controlled.started).toBe(4);

    wallMs = leaseExpiresAtMs - 30_000;
    controlled.pending.shift()?.respond();
    await flushMicrotasks();
    expect(controlled.started).toBe(4);
    expect(controlled.pending).toHaveLength(3);

    while (controlled.pending.length > 0) {
      controlled.pending.shift()?.respond();
      await flushMicrotasks();
    }
    const { summary, episodes } = await runPromise;
    expect(summary).toMatchObject({ dispatched: 4, deferred: 1, dispatchErrors: 0 });
    expect(episodes.has(findings[4]?.fingerprint ?? '')).toBe(false);
    expect(lines.filter(line => line.includes('"reason":"lease_expiring"'))).toHaveLength(1);
  });

  it('commits out-of-order mixed delivery outcomes independently', async () => {
    const base = sampleFinding();
    const findings = Array.from({ length: 3 }, (_, index) =>
      withMechanism(base, `zero_success:POST /mixed/${index}`)
    );
    const controlled = controlledFetch();
    const runPromise = run({ findings, fetchImpl: controlled.fetchImpl });
    expect(controlled.started).toBe(3);

    controlled.pending[1]?.respond(503);
    await flushMicrotasks();
    controlled.pending[2]?.respond(200);
    await flushMicrotasks();
    controlled.pending[0]?.respond(200);
    await flushMicrotasks();

    const { summary, episodes } = await runPromise;
    expect(summary).toMatchObject({ dispatched: 2, dispatchErrors: 1, deferred: 0 });
    expect(episodes.get(findings[0]?.fingerprint ?? '')?.episode.state).toBe('open');
    expect(episodes.get(findings[1]?.fingerprint ?? '')).toBeUndefined();
    expect(episodes.get(findings[2]?.fingerprint ?? '')?.episode.state).toBe('open');
  });

  it('serializes repeated findings for one fingerprint and reuses the attempt state', async () => {
    const finding = sampleFinding();
    const controlled = controlledFetch();
    const runPromise = run({ findings: [finding, finding], fetchImpl: controlled.fetchImpl });
    expect(controlled.started).toBe(1);

    controlled.pending.shift()?.respond(503);
    await flushMicrotasks();
    expect(controlled.started).toBe(2);
    controlled.pending.shift()?.respond(200);
    await flushMicrotasks();

    const { summary, episodes } = await runPromise;
    expect(controlled.started).toBe(2);
    expect(summary).toMatchObject({ evaluated: 2, dispatched: 1, dispatchErrors: 1, deferred: 0 });
    expect(episodes.get(finding.fingerprint)).toMatchObject({
      episode: { state: 'open' },
      dispatchedOpen: true,
    });
  });

  it('does not repeat a POST for a duplicate finding after the open succeeds', async () => {
    const finding = sampleFinding();
    const controlled = controlledFetch();
    const runPromise = run({ findings: [finding, finding], fetchImpl: controlled.fetchImpl });
    expect(controlled.started).toBe(1);
    controlled.pending.shift()?.respond(200);
    await flushMicrotasks();

    const { summary, episodes } = await runPromise;
    expect(controlled.started).toBe(1);
    expect(summary).toMatchObject({ evaluated: 2, dispatched: 1, dispatchErrors: 0 });
    expect(episodes.get(finding.fingerprint)?.episode.state).toBe('open');
  });

  it('dispatches independent closes concurrently and retries only the failed close', async () => {
    const base = sampleFinding();
    const findings = [
      withMechanism(base, 'zero_success:POST /close/a'),
      withMechanism(base, 'zero_success:POST /close/b'),
    ];
    const initial = recordingFetch();
    let state = (await run({ findings, fetchImpl: initial.fetchImpl })).episodes;
    expect(initial.requests).toHaveLength(2);
    for (let i = 1; i <= 2; i++) {
      state = (await run({ episodes: state, fetchImpl: initial.fetchImpl, nowMs: T0 + i * MINUTE }))
        .episodes;
    }
    expect(initial.requests).toHaveLength(2);

    const controlled = controlledFetch();
    const closingPromise = run({
      episodes: state,
      fetchImpl: controlled.fetchImpl,
      nowMs: T0 + 3 * MINUTE,
    });
    expect(controlled.started).toBe(2);
    controlled.pending[1]?.respond(503);
    await flushMicrotasks();
    controlled.pending[0]?.respond(200);
    await flushMicrotasks();

    const { summary: closingSummary, episodes: closingEpisodes } = await closingPromise;
    expect(closingSummary).toMatchObject({ dispatched: 1, dispatchErrors: 1, deferred: 0 });
    expect(closingSummary.changed.size).toBe(1);
    const closedFingerprint = [...closingSummary.changed.keys()][0];
    if (closedFingerprint === undefined) throw new Error('expected a closed episode');
    const failedFinding = findings.find(finding => finding.fingerprint !== closedFingerprint);
    if (failedFinding === undefined) throw new Error('expected a failed close');
    expect(closingEpisodes.get(closedFingerprint)?.episode.state).toBe('closed');
    expect(closingEpisodes.get(failedFinding.fingerprint)).toMatchObject({
      episode: { state: 'resolving' },
      dispatchedOpen: true,
    });

    const retry = recordingFetch();
    const retried = await run({
      episodes: closingEpisodes,
      fetchImpl: retry.fetchImpl,
      nowMs: T0 + 4 * MINUTE,
    });
    expect(retry.requests).toHaveLength(1);
    expect(retry.requests[0]?.body.fingerprint).toBe(failedFinding.fingerprint);
    expect(retried.summary.dispatched).toBe(1);
    expect(retried.episodes.get(failedFinding.fingerprint)).toMatchObject({
      episode: { state: 'closed' },
      dispatchedOpen: false,
    });
  });

  it('evaluates nothing while disabled', async () => {
    const { summary } = await run({
      findings: [sampleFinding()],
      config: parseSignalConfig({}),
    });
    expect(summary.evaluated).toBe(0);
  });
});
