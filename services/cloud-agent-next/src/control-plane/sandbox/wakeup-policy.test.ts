import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUD_WAKEUP_HOLD_MARGIN_MS,
  CLOUD_WAKEUP_MIN_SLEEP_MS,
  type CloudWakeup,
} from '../../shared/cloud-wakeup.js';
import { createSandboxWakeupPolicy } from './wakeup-policy.js';

const NOW = 1_700_000_000_000;
const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';

function wakeup(overrides: Partial<CloudWakeup> = {}): CloudWakeup {
  return {
    id: 'w1',
    dueAt: NOW + 60 * 60_000,
    prompt: 'wake up',
    mode: 'sleep',
    state: 'pending',
    failure: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('createSandboxWakeupPolicy', () => {
  it('projects a pending stay-awake wakeup until its hold margin expires', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    policy.apply('s1', ORG, wakeup({ mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);

    const holdUntil = NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS;
    expect(policy.read(NOW)).toEqual({ holdUntil, earlyCapture: false });
    expect(policy.read(holdUntil - 1)).toEqual({ holdUntil, earlyCapture: false });
    expect(policy.read(holdUntil)).toEqual({ holdUntil: 0, earlyCapture: false });
    expect([...policy.sessionIds()]).toEqual([]);
  });

  it('enables early capture for a sleep wakeup only while enough time remains', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    const dueAt = NOW + CLOUD_WAKEUP_MIN_SLEEP_MS + 5_000;
    policy.apply('s1', ORG, wakeup({ mode: 'sleep', dueAt }), NOW);

    expect(policy.read(NOW)).toEqual({ holdUntil: 0, earlyCapture: true });
    expect(policy.read(dueAt - CLOUD_WAKEUP_MIN_SLEEP_MS).earlyCapture).toBe(true);
    expect(policy.read(dueAt - CLOUD_WAKEUP_MIN_SLEEP_MS + 1).earlyCapture).toBe(false);
  });

  it('does not request early capture while a stay-awake hold is active', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    policy.apply('s1', ORG, wakeup({ id: 'awake', mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);
    policy.apply(
      's2',
      ORG,
      wakeup({ id: 'sleep', mode: 'sleep', dueAt: NOW + CLOUD_WAKEUP_MIN_SLEEP_MS + 60_000 }),
      NOW
    );

    expect(policy.read(NOW)).toEqual({
      holdUntil: NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS,
      earlyCapture: false,
    });
  });

  it('clears the projection for canonical null, non-pending or missing-org state', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    const pending = wakeup({ mode: 'stay-awake', dueAt: NOW + 60_000 });
    for (const state of ['cancelled', 'fired', 'failed'] as const) {
      policy.apply('s1', ORG, pending, NOW);
      policy.apply('s1', ORG, wakeup({ ...pending, state }), NOW);
      expect(policy.read(NOW).holdUntil).toBe(0);
    }

    policy.apply('s1', ORG, pending, NOW);
    policy.apply('s1', ORG, null, NOW);
    expect(policy.read(NOW).holdUntil).toBe(0);

    policy.apply('s1', ORG, pending, NOW);
    policy.apply('s1', undefined, pending, NOW);
    expect(policy.read(NOW).holdUntil).toBe(0);
  });

  it('replaces the projection when the canonical wakeup id changes', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    policy.apply('s1', ORG, wakeup({ id: 'old', mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);
    policy.apply('s1', ORG, wakeup({ id: 'new', mode: 'stay-awake', dueAt: NOW + 120_000 }), NOW);

    expect(policy.read(NOW).holdUntil).toBe(NOW + 120_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    policy.end('s1', 'old');
    expect(policy.read(NOW).holdUntil).toBe(NOW + 120_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    policy.end('s1', 'new');
    expect(policy.read(NOW).holdUntil).toBe(0);
  });

  it('drops expired projections on apply and during reads', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    policy.apply(
      's1',
      ORG,
      wakeup({ mode: 'stay-awake', dueAt: NOW - CLOUD_WAKEUP_HOLD_MARGIN_MS }),
      NOW
    );
    expect([...policy.sessionIds()]).toEqual([]);

    policy.apply('s2', ORG, wakeup({ id: 'w2', mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);
    const expiry = NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS;
    expect(policy.read(expiry - 1).holdUntil).toBe(expiry);
    expect(policy.read(expiry).holdUntil).toBe(0);
    expect([...policy.sessionIds()]).toEqual([]);
  });

  it('removes an ended projection only when its id still matches', () => {
    const policy = createSandboxWakeupPolicy(() => true);
    policy.apply('s1', ORG, wakeup({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);

    policy.end('s1', 'wrong');
    expect(policy.read(NOW).holdUntil).toBe(NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);

    policy.end('s1', 'w1');
    expect(policy.read(NOW).holdUntil).toBe(0);
  });

  it('checks org enablement at most once per distinct org per evaluation', () => {
    const checkedOrgs: string[] = [];
    const policy = createSandboxWakeupPolicy(orgId => {
      checkedOrgs.push(orgId);
      return true;
    });
    policy.apply('s1', ORG, wakeup({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);
    policy.apply(
      's2',
      ORG,
      wakeup({ id: 'w2', mode: 'sleep', dueAt: NOW + CLOUD_WAKEUP_MIN_SLEEP_MS + 60_000 }),
      NOW
    );
    policy.apply(
      's3',
      OTHER_ORG,
      wakeup({ id: 'w3', mode: 'stay-awake', dueAt: NOW + 90_000 }),
      NOW
    );

    expect(policy.read(NOW).holdUntil).toBe(NOW + 90_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(checkedOrgs).toHaveLength(2);
    expect(new Set(checkedOrgs)).toEqual(new Set([ORG, OTHER_ORG]));

    checkedOrgs.length = 0;
    expect(policy.read(NOW + 1).holdUntil).toBe(NOW + 90_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(checkedOrgs).toHaveLength(2);
  });

  it('evaluates org enablement dynamically without dropping the projection', () => {
    let enabled = false;
    const policy = createSandboxWakeupPolicy(() => enabled);
    policy.apply('s1', ORG, wakeup({ mode: 'stay-awake', dueAt: NOW + 60_000 }), NOW);

    expect(policy.read(NOW).holdUntil).toBe(0);
    enabled = true;
    expect(policy.read(NOW).holdUntil).toBe(NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect([...policy.sessionIds()]).toEqual(['s1']);
  });
});
