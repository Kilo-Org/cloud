import { describe, expect, it } from 'vitest';

import { CRITICAL_FLOWS, FLOW_IDS, flowForRoute, TIER_WEIGHTS } from './flows';
import {
  CONSECUTIVE_BELOW_TO_RESOLVE,
  computeSignalFingerprint,
  EpisodeStateSchema,
  MAX_CYCLE_TIMESTAMPS,
  MAX_DEPLOYMENT_ID_CHARS,
  MAX_EVIDENCE_ROUTE_CHARS,
  MAX_MECHANISM_CHARS,
  MAX_MUTE_MS,
  MAX_SAMPLE_ROUTES,
  SignalEpisodeWebhookPayloadSchema,
  SignalEvidenceSchema,
  SIGNAL_FINGERPRINT_PATTERN,
} from './signal';

describe('computeSignalFingerprint', () => {
  it('is stable across version, deployment, and time changes (inputs carry none of them)', () => {
    const base = {
      surface: 'api' as const,
      mechanism: 'zero_success:POST /github/link',
      failure: 'all_actors_fail',
    };
    const first = computeSignalFingerprint(base);
    // Same failure under a later deploy/version produces the identical bytes,
    // because the fingerprint is derived only from surface/mechanism/failure.
    const laterDeploySameFailure = computeSignalFingerprint({ ...base });
    expect(first).toBe(laterDeploySameFailure);
    expect(first).toMatch(SIGNAL_FINGERPRINT_PATTERN);
  });

  it('normalizes case and whitespace so cosmetic drift rejoin the same episode', () => {
    expect(
      computeSignalFingerprint({
        surface: 'api',
        mechanism: ' Zero Success ',
        failure: 'ALL  fail',
      })
    ).toBe(
      computeSignalFingerprint({ surface: 'api', mechanism: 'zero success', failure: 'all fail' })
    );
  });

  it('differs when surface, mechanism, or failure differs', () => {
    const base = computeSignalFingerprint({ surface: 'api', mechanism: 'm', failure: 'f' });
    expect(computeSignalFingerprint({ surface: 'web', mechanism: 'm', failure: 'f' })).not.toBe(
      base
    );
    expect(computeSignalFingerprint({ surface: 'api', mechanism: 'm2', failure: 'f' })).not.toBe(
      base
    );
    expect(computeSignalFingerprint({ surface: 'api', mechanism: 'm', failure: 'f2' })).not.toBe(
      base
    );
  });

  it('matches pinned sig_v1 golden vectors for the cross-runtime FNV-1a contract', () => {
    // These values are the wire contract shared across runtimes. Any change to
    // the FNV-1a offset basis/prime, 64-bit mask, \u001f separator, normalization,
    // hex padding, or sig_v1_ prefix would break existing episodes and must fail.
    expect(
      computeSignalFingerprint({
        surface: 'api',
        mechanism: 'zero_success:POST /github/link',
        failure: 'all_actors_fail',
      })
    ).toBe('sig_v1_1dcf365f4c0b168d');

    // Cosmetic case/whitespace drift canonicalizes before hashing.
    expect(
      computeSignalFingerprint({
        surface: 'api',
        mechanism: ' Zero Success ',
        failure: 'ALL  fail',
      })
    ).toBe('sig_v1_b5d62e1723f31fc7');
    expect(
      computeSignalFingerprint({ surface: 'api', mechanism: 'zero success', failure: 'all fail' })
    ).toBe('sig_v1_b5d62e1723f31fc7');

    // Hash with a leading zero nibble pins 16-char zero-padding.
    expect(computeSignalFingerprint({ surface: 'api', mechanism: 'm', failure: 'f3100' })).toBe(
      'sig_v1_09e780209e769ff6'
    );
  });

  it('keeps field boundaries distinct (surface/mechanism/failure are separated)', () => {
    expect(computeSignalFingerprint({ surface: 'api', mechanism: 'a b', failure: 'c' })).toBe(
      'sig_v1_2bf97cdd879e9633'
    );
    expect(computeSignalFingerprint({ surface: 'api', mechanism: 'a', failure: 'b c' })).toBe(
      'sig_v1_a1011c321c716777'
    );
  });
});

describe('EpisodeStateSchema', () => {
  it('accepts each of the six tagged states', () => {
    const states = [
      { state: 'closed', consecutiveBelowCount: 0, cycleTimestampsMs: [] },
      { state: 'open', openedAtMs: 1, consecutiveBelowCount: 0, cycleTimestampsMs: [1] },
      { state: 'worsening', openedAtMs: 1, consecutiveBelowCount: 0, cycleTimestampsMs: [1] },
      { state: 'resolving', openedAtMs: 1, consecutiveBelowCount: 2, cycleTimestampsMs: [1] },
      { state: 'chronic', openedAtMs: 1, consecutiveBelowCount: 0, cycleTimestampsMs: [1] },
      { state: 'muted', mutedAtMs: 1, untilMs: 2, reason: 'known', cycleTimestampsMs: [] },
    ] as const;
    for (const state of states) {
      expect(EpisodeStateSchema.safeParse(state).success, state.state).toBe(true);
    }
  });

  it('bounds consecutiveBelowCount below the resolve threshold', () => {
    expect(CONSECUTIVE_BELOW_TO_RESOLVE).toBe(3);
    for (const state of ['resolving', 'chronic'] as const) {
      expect(
        EpisodeStateSchema.safeParse({
          state,
          openedAtMs: 1,
          consecutiveBelowCount: CONSECUTIVE_BELOW_TO_RESOLVE - 1,
          cycleTimestampsMs: [],
        }).success
      ).toBe(true);
      expect(
        EpisodeStateSchema.safeParse({
          state,
          openedAtMs: 1,
          consecutiveBelowCount: CONSECUTIVE_BELOW_TO_RESOLVE,
          cycleTimestampsMs: [],
        }).success
      ).toBe(false);
    }
    expect(
      EpisodeStateSchema.safeParse({
        state: 'muted',
        mutedAtMs: 0,
        untilMs: 1,
        reason: 'known',
        openedAtMs: 1,
        activeState: 'chronic',
        consecutiveBelowCount: CONSECUTIVE_BELOW_TO_RESOLVE,
        cycleTimestampsMs: [],
      }).success
    ).toBe(false);
    expect(
      EpisodeStateSchema.safeParse({
        state: 'closed',
        consecutiveBelowCount: 0,
        cycleTimestampsMs: Array.from({ length: MAX_CYCLE_TIMESTAMPS + 1 }, () => 1),
      }).success
    ).toBe(false);
  });

  it('uses shared schema caps for evidence and mechanism limits', () => {
    expect(MAX_MECHANISM_CHARS).toBe(200);
    expect(MAX_EVIDENCE_ROUTE_CHARS).toBe(512);
    expect(MAX_DEPLOYMENT_ID_CHARS).toBe(128);
    expect(MAX_SAMPLE_ROUTES).toBe(5);
    expect(MAX_CYCLE_TIMESTAMPS).toBe(64);
    expect(
      SignalEvidenceSchema.safeParse({
        distinctActors: 1,
        okCount: 0,
        failCount: 1,
        windowMinutes: 1,
        route: '/'.padEnd(MAX_EVIDENCE_ROUTE_CHARS + 1, 'r'),
      }).success
    ).toBe(false);
    expect(
      SignalEvidenceSchema.safeParse({
        distinctActors: 1,
        okCount: 0,
        failCount: 1,
        windowMinutes: 1,
        deploymentId: 'd'.repeat(MAX_DEPLOYMENT_ID_CHARS + 1),
      }).success
    ).toBe(false);
    expect(
      SignalEvidenceSchema.safeParse({
        distinctActors: 1,
        okCount: 0,
        failCount: 1,
        windowMinutes: 1,
        sampleRoutes: Array.from({ length: MAX_SAMPLE_ROUTES + 1 }, () => '/ok'),
      }).success
    ).toBe(false);
  });

  it('rejects a mute longer than 30 days and a mute ending before it starts', () => {
    const tooLong = EpisodeStateSchema.safeParse({
      state: 'muted',
      mutedAtMs: 0,
      untilMs: MAX_MUTE_MS + 1,
      reason: 'too long',
      cycleTimestampsMs: [],
    });
    expect(tooLong.success).toBe(false);
    const exactlyThirtyDays = EpisodeStateSchema.safeParse({
      state: 'muted',
      mutedAtMs: 0,
      untilMs: MAX_MUTE_MS,
      reason: 'at the cap',
      cycleTimestampsMs: [],
    });
    expect(exactlyThirtyDays.success).toBe(true);
    const backwards = EpisodeStateSchema.safeParse({
      state: 'muted',
      mutedAtMs: 10,
      untilMs: 10,
      reason: 'empty',
      cycleTimestampsMs: [],
    });
    expect(backwards.success).toBe(false);
  });

  it('rejects muted activeState without openedAtMs', () => {
    expect(
      EpisodeStateSchema.safeParse({
        state: 'muted',
        mutedAtMs: 0,
        untilMs: 1000,
        reason: 'x',
        activeState: 'resolving',
        consecutiveBelowCount: 1,
        cycleTimestampsMs: [],
      }).success
    ).toBe(false);
    expect(
      EpisodeStateSchema.safeParse({
        state: 'muted',
        mutedAtMs: 0,
        untilMs: 1000,
        reason: 'x',
        openedAtMs: 0,
        activeState: 'resolving',
        consecutiveBelowCount: 1,
        cycleTimestampsMs: [0],
      }).success
    ).toBe(true);
  });

  it('rejects unknown keys and mismatched discriminators', () => {
    expect(
      EpisodeStateSchema.safeParse({
        state: 'closed',
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [],
        extra: true,
      }).success
    ).toBe(false);
    expect(
      EpisodeStateSchema.safeParse({
        state: 'banana',
        consecutiveBelowCount: 0,
        cycleTimestampsMs: [],
      }).success
    ).toBe(false);
  });
});

describe('SignalEpisodeWebhookPayloadSchema', () => {
  const fingerprint = computeSignalFingerprint({
    surface: 'api',
    mechanism: 'zero_success:POST /github/link',
    failure: 'previously_working_surface_now_fails_for_every_actor',
  });
  const valid = {
    version: 'v1',
    kind: 'o11y.signal.episode',
    fingerprint,
    surface: 'api',
    signalClass: 'A',
    detectorId: 'zero_success',
    severity: 'ticket',
    mechanism: 'zero_success:POST /github/link',
    failure: 'previously_working_surface_now_fails_for_every_actor',
    episode: { state: 'open', openedAtMs: 1, consecutiveBelowCount: 0, cycleTimestampsMs: [1] },
    evidence: { distinctActors: 3, okCount: 0, failCount: 9, windowMinutes: 15 },
    observedAtMs: 1,
    dispatchMode: 'shadow',
  } as const;

  it('parses a well-formed v1 payload', () => {
    expect(SignalEpisodeWebhookPayloadSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects a fingerprint that does not match surface/mechanism/failure', () => {
    const forged = computeSignalFingerprint({
      surface: 'web',
      mechanism: 'other',
      failure: 'other',
    });
    expect(
      SignalEpisodeWebhookPayloadSchema.safeParse({ ...valid, fingerprint: forged }).success
    ).toBe(false);
  });

  it('rejects a signal class that disagrees with the detector', () => {
    expect(
      SignalEpisodeWebhookPayloadSchema.safeParse({ ...valid, signalClass: 'C' }).success
    ).toBe(false);
  });
});

describe('critical flow manifest', () => {
  it('covers every canonical flow id exactly once with tier weights', () => {
    expect(CRITICAL_FLOWS.map(f => f.id).sort()).toEqual([...FLOW_IDS].sort());
    for (const flow of CRITICAL_FLOWS) {
      expect(flow.weight).toBe(TIER_WEIGHTS[flow.tier]);
      expect(flow.routes.length).toBeGreaterThan(0);
      expect(flow.refusalEvents.length).toBeGreaterThan(0);
    }
  });

  it('maps the /github/link surface to bot_link', () => {
    expect(flowForRoute('/github/link')?.id).toBe('bot_link');
    expect(flowForRoute('/definitely/not/a/flow')).toBeUndefined();
  });

  it('resolves the longest prefix so specific auth flows are not shadowed by sign_in', () => {
    // sign_in owns the broad `/api/auth/` prefix and is listed first.
    expect(flowForRoute('/api/auth/device')?.id).toBe('device_auth');
    expect(flowForRoute('/api/auth/device/poll')?.id).toBe('device_auth');
    expect(flowForRoute('/api/auth/native')?.id).toBe('mobile_login');
    expect(flowForRoute('/api/auth/session')?.id).toBe('sign_in');
    // A trailing-slash prefix also matches its exact normalized route.
    expect(flowForRoute('/api/auth')?.id).toBe('sign_in');
  });

  it('requires a segment boundary after a prefix', () => {
    expect(flowForRoute('/checkoutXYZ')).toBeUndefined();
    expect(flowForRoute('/checkout')?.id).toBe('checkout_topup');
    expect(flowForRoute('/checkout/confirm')?.id).toBe('checkout_topup');
    expect(flowForRoute('/signinXYZ')).toBeUndefined();
  });
});
