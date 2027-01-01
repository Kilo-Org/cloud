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

function fakeKv() {
  const store = new Map<string, unknown>();
  let listCalls = 0;
  const kv = {
    get: <T>(key: string) => store.get(key) as T | undefined,
    put: (key: string, value: unknown) => {
      store.set(key, structuredClone(value));
    },
    delete: (key: string) => store.delete(key),
    list: <T>({ prefix = '' }: { prefix?: string } = {}) => {
      if (prefix === 'cloud-wakeup/') listCalls++;
      return new Map(
        [...store]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => [key, structuredClone(value) as T])
      );
    },
  };
  return {
    kv: kv as unknown as DurableObjectStorage['kv'],
    store,
    listCalls: () => listCalls,
  };
}

function projection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'w1',
    dueAt: NOW + 60 * 60_000,
    mode: 'sleep',
    orgId: ORG,
    ...overrides,
  };
}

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
  it('hydrates lazily and serves repeated reads from the cache', () => {
    const { kv, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ mode: 'stay-awake', dueAt: NOW + 60_000 }));
    const policy = createSandboxWakeupPolicy(kv, () => true);

    const expected = { holdUntil: NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS, earlyCapture: false };
    expect(policy.read(NOW)).toEqual(expected);
    expect(policy.read(NOW + 1_000)).toEqual(expected);
    expect(listCalls()).toBe(1);
  });

  it('evicts expired and malformed entries from memory and KV during hydration', () => {
    const { kv, store, listCalls } = fakeKv();
    kv.put(
      'cloud-wakeup/live',
      projection({ id: 'live', mode: 'stay-awake', dueAt: NOW + 60_000 })
    );
    kv.put('cloud-wakeup/bad', { not: 'a projection' });
    kv.put(
      'cloud-wakeup/expired-awake',
      projection({
        id: 'expired-awake',
        mode: 'stay-awake',
        dueAt: NOW - CLOUD_WAKEUP_HOLD_MARGIN_MS,
      })
    );
    kv.put(
      'cloud-wakeup/expired-sleep',
      projection({
        id: 'expired-sleep',
        mode: 'sleep',
        dueAt: NOW + CLOUD_WAKEUP_MIN_SLEEP_MS - 1,
      })
    );
    const policy = createSandboxWakeupPolicy(kv, () => true);

    expect(policy.read(NOW)).toEqual({
      holdUntil: NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS,
      earlyCapture: false,
    });
    expect([...store.keys()]).toEqual(['cloud-wakeup/live']);
    expect(listCalls()).toBe(1);

    policy.read(NOW + 1_000);
    expect(listCalls()).toBe(1);
  });

  it('re-hydrates from KV after the cache TTL expires', () => {
    const { kv, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ mode: 'stay-awake', dueAt: NOW + 60_000 }));
    const policy = createSandboxWakeupPolicy(kv, () => true, { cacheTtlMs: 1_000 });

    policy.read(NOW);
    kv.delete('cloud-wakeup/s1');
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'sleep' }));
    expect(policy.read(NOW + 999).earlyCapture).toBe(false);
    expect(listCalls()).toBe(1);

    expect(policy.read(NOW + 1_000).earlyCapture).toBe(true);
    expect(listCalls()).toBe(2);
  });

  it('bounds cached projections while still evaluating every live KV entry', () => {
    const { kv, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 10_000 }));
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'stay-awake', dueAt: NOW + 20_000 }));
    kv.put('cloud-wakeup/s3', projection({ id: 'w3', mode: 'stay-awake', dueAt: NOW + 30_000 }));
    const policy = createSandboxWakeupPolicy(kv, () => true, { maxCachedProjections: 1 });

    const expected = NOW + 30_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS;
    expect(policy.read(NOW).holdUntil).toBe(expected);
    expect(policy.read(NOW + 1).holdUntil).toBe(expected);
    expect(listCalls()).toBe(1);
  });

  it('checks org enablement at most once per distinct org per evaluation', () => {
    const { kv, listCalls } = fakeKv();
    kv.put(
      'cloud-wakeup/s1',
      projection({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 60_000, orgId: ORG })
    );
    kv.put(
      'cloud-wakeup/s2',
      projection({ id: 'w2', mode: 'sleep', dueAt: NOW + 120_000, orgId: ORG })
    );
    kv.put(
      'cloud-wakeup/s3',
      projection({ id: 'w3', mode: 'stay-awake', dueAt: NOW + 90_000, orgId: OTHER_ORG })
    );
    const checkedOrgs: string[] = [];
    const policy = createSandboxWakeupPolicy(
      kv,
      orgId => {
        checkedOrgs.push(orgId);
        return true;
      },
      { maxCachedProjections: 1 }
    );

    expect(policy.read(NOW).holdUntil).toBe(NOW + 90_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);
    expect(checkedOrgs).toHaveLength(2);
    expect(new Set(checkedOrgs)).toEqual(new Set([ORG, OTHER_ORG]));

    checkedOrgs.length = 0;
    expect(policy.read(NOW + 1).holdUntil).toBe(NOW + 90_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);
    expect(checkedOrgs).toHaveLength(2);
    expect(new Set(checkedOrgs)).toEqual(new Set([ORG, OTHER_ORG]));
  });

  it('re-hydrates overflow summaries at the next expiry and stays cached before it', () => {
    const { kv, store, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 10_000 }));
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'stay-awake', dueAt: NOW + 20_000 }));
    const expiry = NOW + 20_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS;
    const policy = createSandboxWakeupPolicy(kv, () => true, { maxCachedProjections: 1 });

    expect(policy.read(NOW).holdUntil).toBe(expiry);
    expect(listCalls()).toBe(1);

    expect(policy.read(NOW + 10_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS).holdUntil).toBe(expiry);
    expect(store.has('cloud-wakeup/s1')).toBe(false);
    expect(listCalls()).toBe(1);

    expect(policy.read(expiry - 1).holdUntil).toBe(expiry);
    expect(listCalls()).toBe(1);

    expect(policy.read(expiry).holdUntil).toBe(0);
    expect(listCalls()).toBe(2);
    expect(store.has('cloud-wakeup/s2')).toBe(false);
  });

  it('re-hydrates overflow summaries once when a sleep early-capture window lapses', () => {
    const { kv, store, listCalls } = fakeKv();
    const cachedCutoff = NOW + 2_000;
    kv.put(
      'cloud-wakeup/s1',
      projection({
        id: 'w1',
        mode: 'sleep',
        dueAt: cachedCutoff + CLOUD_WAKEUP_MIN_SLEEP_MS,
      })
    );
    const cutoff = NOW + 5_000;
    kv.put(
      'cloud-wakeup/s2',
      projection({
        id: 'w2',
        mode: 'sleep',
        dueAt: cutoff + CLOUD_WAKEUP_MIN_SLEEP_MS,
      })
    );
    const policy = createSandboxWakeupPolicy(kv, () => true, { maxCachedProjections: 1 });

    expect(policy.read(NOW).earlyCapture).toBe(true);
    expect(listCalls()).toBe(1);

    expect(policy.read(cachedCutoff).earlyCapture).toBe(true);
    expect(store.has('cloud-wakeup/s1')).toBe(true);
    expect(policy.read(cachedCutoff + 1).earlyCapture).toBe(true);
    expect(store.has('cloud-wakeup/s1')).toBe(false);
    expect(policy.read(cutoff - 1).earlyCapture).toBe(true);
    expect(policy.read(cutoff).earlyCapture).toBe(true);
    expect(listCalls()).toBe(1);

    expect(policy.read(cutoff + 1).earlyCapture).toBe(false);
    expect(store.has('cloud-wakeup/s2')).toBe(false);
    expect(listCalls()).toBe(2);

    expect(policy.read(cutoff + 2).earlyCapture).toBe(false);
    expect(listCalls()).toBe(2);
  });

  it('re-hydrates overflow summaries on add and end', () => {
    const { kv, store, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 60_000 }));
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'sleep', dueAt: NOW + 120_000 }));
    const policy = createSandboxWakeupPolicy(kv, () => true, { maxCachedProjections: 1 });

    expect(policy.read(NOW).holdUntil).toBe(NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);

    policy.add('s3', ORG, wakeup({ id: 'w3', mode: 'stay-awake', dueAt: NOW + 180_000 }));
    expect(policy.read(NOW).holdUntil).toBe(NOW + 180_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(2);

    policy.end('s2', 'w2');
    expect(store.has('cloud-wakeup/s2')).toBe(false);
    expect(policy.read(NOW).holdUntil).toBe(NOW + 180_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(3);
  });

  it('synchronizes add with the cache and respects the settled-wakeup race window', () => {
    const { kv, listCalls } = fakeKv();
    const policy = createSandboxWakeupPolicy(kv, () => true);

    policy.read(NOW);
    expect(listCalls()).toBe(1);

    policy.add('s1', ORG, wakeup({ id: 'w1' }));
    expect(policy.read(NOW).earlyCapture).toBe(true);
    expect(listCalls()).toBe(1);

    kv.put('cloud-wakeup-settled/w2', NOW);
    policy.add('s2', ORG, wakeup({ id: 'w2' }));
    expect(kv.get('cloud-wakeup/s2')).toBeUndefined();
    expect(policy.read(NOW).earlyCapture).toBe(true);
    expect(listCalls()).toBe(1);
  });

  it('synchronizes end, only deletes a matching projection, and prunes settled markers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { kv, store, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ id: 'w1', mode: 'stay-awake', dueAt: NOW + 20_000 }));
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'stay-awake', dueAt: NOW + 10_000 }));
    kv.put('cloud-wakeup-settled/old', NOW - 60_000);
    kv.put('cloud-wakeup-settled/fresh', NOW - 1_000);
    const policy = createSandboxWakeupPolicy(kv, () => true);

    policy.read(NOW);
    expect(listCalls()).toBe(1);

    // s1 has the later dueAt, so this also proves the cache-side id guard kept its cached entry.
    policy.end('s1', 'wrong');
    expect(store.has('cloud-wakeup/s1')).toBe(true);
    expect(policy.read(NOW).holdUntil).toBe(NOW + 20_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);

    policy.end('s1', 'w1');
    expect(store.has('cloud-wakeup/s1')).toBe(false);
    expect(store.has('cloud-wakeup-settled/old')).toBe(false);
    expect(store.has('cloud-wakeup-settled/fresh')).toBe(true);
    expect(policy.read(NOW).holdUntil).toBe(NOW + 10_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);
  });

  it('invalidates the cache explicitly', () => {
    const { kv, listCalls } = fakeKv();
    kv.put('cloud-wakeup/s1', projection({ mode: 'sleep' }));
    const policy = createSandboxWakeupPolicy(kv, () => true);

    expect(policy.read(NOW).earlyCapture).toBe(true);
    kv.put('cloud-wakeup/s2', projection({ id: 'w2', mode: 'stay-awake', dueAt: NOW + 60_000 }));
    expect(policy.read(NOW).holdUntil).toBe(0);
    expect(listCalls()).toBe(1);

    policy.invalidate();
    expect(policy.read(NOW).holdUntil).toBe(NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(2);
  });

  it('evaluates org enablement dynamically without evicting cached projections', () => {
    const { kv, listCalls } = fakeKv();
    kv.put(
      'cloud-wakeup/s1',
      projection({ mode: 'stay-awake', dueAt: NOW + 60_000, orgId: OTHER_ORG })
    );
    let enabled = false;
    const policy = createSandboxWakeupPolicy(kv, () => enabled);

    expect(policy.read(NOW).holdUntil).toBe(0);
    enabled = true;
    expect(policy.read(NOW).holdUntil).toBe(NOW + 60_000 + CLOUD_WAKEUP_HOLD_MARGIN_MS);
    expect(listCalls()).toBe(1);
    expect(kv.get('cloud-wakeup/s1')).toBeDefined();
  });
});
