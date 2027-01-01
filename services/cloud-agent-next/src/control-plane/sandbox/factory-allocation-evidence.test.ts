import { describe, expect, it, vi } from 'vitest';
import {
  FACTORY_EVIDENCE_ENABLED,
  factoryAllocationNeverDispatched,
  factoryProviderCallUnsettled,
  hasFactoryAllocationStopped,
  listFactoryAllocationEvidence,
  recordFactoryAllocationDispatch,
  recordFactoryAllocationStop,
  trackFactoryProviderCall,
} from './factory-allocation-evidence.js';

const COUNT_KEY = 'factory-allocation-evidence-count';
const INDEX_VERSION_KEY = 'factory-allocation-evidence-index-version';
const STOPPED_PREFIX = 'factory-allocation-evidence-stopped:';
const COMPACT_STOP_PREFIX = 'isolated-allocation-stopped:';

function createKv(values: Map<string, unknown>, listPrefixes: string[]) {
  return {
    get: <T>(key: string) => values.get(key) as T | undefined,
    put: (key: string, value: unknown) => void values.set(key, value),
    delete: (key: string) => values.delete(key),
    list: <T>({ prefix = '', startAfter = '', limit }: SyncKvListOptions = {}) => {
      listPrefixes.push(prefix);
      return [...values.entries()]
        .filter(([key]) => key.startsWith(prefix) && key > startAfter)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit) as [string, T][];
    },
  } as DurableObjectStorage['kv'];
}

function setup() {
  const values = new Map<string, unknown>([[FACTORY_EVIDENCE_ENABLED, true]]);
  const listPrefixes: string[] = [];
  const kv = createKv(values, listPrefixes);
  return {
    kv,
    values,
    listPrefixes,
    newKv: () => createKv(values, listPrefixes),
    dispatch: (id: string) =>
      recordFactoryAllocationDispatch(kv, id, 'cloudflare-containers', 'sandbox'),
  };
}

describe('Factory allocation evidence capacity', () => {
  it('rejects new dispatches without losing old terminal or unresolved evidence', async () => {
    const { kv, dispatch } = setup();
    for (let i = 0; i < 256; i++) expect(dispatch(`allocation-${1000 + i}`)).toBe(true);
    const stopped = 'allocation-1000';
    const unsettled = 'allocation-1255';
    const refused = 'allocation-1256';
    expect(recordFactoryAllocationStop(kv, stopped)).toBe(true);
    const pending = Promise.withResolvers<void>();
    const providerCall = trackFactoryProviderCall(kv, unsettled, () => pending.promise);

    expect(() => dispatch(refused)).toThrowError(
      expect.objectContaining({ code: 'cleanup_required' })
    );
    expect(dispatch(stopped)).toBe(false);
    expect(dispatch(unsettled)).toBe(true);
    expect(factoryAllocationNeverDispatched(kv, refused)).toBe(true);
    expect(factoryAllocationNeverDispatched(kv, stopped)).toBe(false);
    expect(factoryAllocationNeverDispatched(kv, unsettled)).toBe(false);

    const page1 = listFactoryAllocationEvidence(kv);
    const page2 = listFactoryAllocationEvidence(kv, page1.at(-1)?.allocationId);
    const page3 = listFactoryAllocationEvidence(kv, page2.at(-1)?.allocationId);
    expect([page1.length, page2.length, page3.length]).toEqual([100, 100, 56]);
    expect(page1[0]).toMatchObject({ allocationId: stopped, stoppedAt: expect.any(Number) });
    expect(page3.at(-1)).toMatchObject({
      allocationId: unsettled,
      stoppedAt: null,
      providerCallUnsettled: true,
    });
    expect(recordFactoryAllocationStop(kv, unsettled)).toBe(false);
    pending.resolve();
    await providerCall;
    expect(recordFactoryAllocationStop(kv, unsettled)).toBe(true);
    expect(() => dispatch(refused)).toThrowError(
      expect.objectContaining({ code: 'cleanup_required' })
    );
  });

  it('refuses an overflowing provider call without clearing existing unsettled calls', async () => {
    const { kv, dispatch } = setup();
    const id = 'allocation';
    dispatch(id);
    const pending = Array.from({ length: 16 }, () => Promise.withResolvers<void>());
    const calls = pending.map(({ promise }) => trackFactoryProviderCall(kv, id, () => promise));
    const extraCall = vi.fn(async () => {});
    await expect(trackFactoryProviderCall(kv, id, extraCall)).rejects.toThrow('too many unsettled');
    expect(extraCall).not.toHaveBeenCalled();
    expect(recordFactoryAllocationStop(kv, id)).toBe(false);

    pending[0]?.resolve();
    await calls[0];
    await trackFactoryProviderCall(kv, id, extraCall);
    expect(extraCall).toHaveBeenCalledOnce();
    expect(factoryProviderCallUnsettled(kv, id)).toBe(true);
    expect(recordFactoryAllocationStop(kv, id, true)).toBe(true);
    for (const { resolve } of pending) resolve();
    await Promise.all(calls);
    expect(factoryProviderCallUnsettled(kv, id)).toBe(false);
    expect(dispatch(id)).toBe(false);
  });

  it('tracks the count index and stopped markers without steady-state prefix scans', () => {
    const { kv, values, listPrefixes, dispatch } = setup();
    expect(dispatch('allocation-1')).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(1);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:']);
    expect(dispatch('allocation-2')).toBe(true);
    expect(dispatch('allocation-3')).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(3);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:']);

    expect(recordFactoryAllocationStop(kv, 'allocation-2')).toBe(true);
    expect(values.get(STOPPED_PREFIX + 'allocation-2')).toBe(true);

    for (let i = 4; i <= 256; i++) expect(dispatch(`allocation-${i}`)).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:']);

    expect(
      recordFactoryAllocationDispatch(kv, 'replacement', 'cloudflare-containers', 'sandbox', {
        compactStopped: true,
      })
    ).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(values.get(COMPACT_STOP_PREFIX + 'allocation-2')).toBe(true);
    expect(values.has(STOPPED_PREFIX + 'allocation-2')).toBe(false);
    expect(values.has('factory-allocation-evidence:allocation-2')).toBe(false);
    expect(values.has('factory-allocation-evidence:replacement')).toBe(true);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:', STOPPED_PREFIX]);
  });

  it('bootstraps pre-existing evidence once and persists the index when refusing overflow', () => {
    const { kv, values, listPrefixes } = setup();
    for (let i = 0; i < 256; i++) {
      const id = `legacy-${String(i).padStart(3, '0')}`;
      values.set(`factory-allocation-evidence:${id}`, {
        provider: 'cloudflare-containers',
        allocationName: 'sandbox',
        dispatchedAt: i,
        pending: [],
        stoppedAt: i === 0 || i === 2 ? i : null,
      });
    }
    const compact = (id: string) =>
      recordFactoryAllocationDispatch(kv, id, 'cloudflare-containers', 'sandbox', {
        compactStopped: true,
      });

    expect(() =>
      recordFactoryAllocationDispatch(kv, 'replacement', 'cloudflare-containers', 'sandbox')
    ).toThrowError(expect.objectContaining({ code: 'cleanup_required' }));
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(values.get(STOPPED_PREFIX + 'legacy-000')).toBe(true);
    expect(values.get(STOPPED_PREFIX + 'legacy-002')).toBe(true);
    expect(values.has(STOPPED_PREFIX + 'legacy-001')).toBe(false);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:']);

    expect(compact('replacement')).toBe(true);
    expect(values.get(COMPACT_STOP_PREFIX + 'legacy-000')).toBe(true);
    expect(values.has(STOPPED_PREFIX + 'legacy-000')).toBe(false);
    expect(values.get(STOPPED_PREFIX + 'legacy-002')).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(listPrefixes).toEqual(['factory-allocation-evidence:', STOPPED_PREFIX]);
  });

  it('leaves pre-bootstrap stops unindexed until the next dispatch bootstraps', () => {
    const { kv, values, dispatch } = setup();
    const legacyEntry = {
      provider: 'cloudflare-containers',
      allocationName: 'sandbox',
      dispatchedAt: 1,
      pending: [],
      stoppedAt: null,
    };
    values.set('factory-allocation-evidence:legacy', legacyEntry);
    expect(recordFactoryAllocationStop(kv, 'legacy')).toBe(true);
    expect(values.has(COUNT_KEY)).toBe(false);
    expect(values.has(STOPPED_PREFIX + 'legacy')).toBe(false);

    expect(dispatch('fresh')).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(2);
    expect(values.get(STOPPED_PREFIX + 'legacy')).toBe(true);
    expect(values.has(STOPPED_PREFIX + 'fresh')).toBe(false);
  });

  it('reconciles evidence written during a rollback after rolling forward again', () => {
    const { values, newKv } = setup();
    const evidence = (dispatchedAt: number, stoppedAt: number | null) => ({
      provider: 'cloudflare-containers',
      allocationName: 'sandbox',
      dispatchedAt,
      pending: [],
      stoppedAt,
    });
    expect(
      recordFactoryAllocationDispatch(newKv(), 'new-1', 'cloudflare-containers', 'sandbox')
    ).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(1);
    expect(values.get(INDEX_VERSION_KEY)).toBe(1);

    // Simulate the previous Worker version writing evidence without touching
    // the persisted index, including a stop without a stopped marker.
    values.set('factory-allocation-evidence:new-1', evidence(1, 1));
    for (let i = 0; i < 255; i++) {
      values.set(
        `factory-allocation-evidence:legacy-${String(i).padStart(3, '0')}`,
        evidence(i, i === 0 ? i : null)
      );
    }
    expect(values.get(COUNT_KEY)).toBe(1);

    // Roll forward on a fresh Durable Object instance: the index is rebuilt
    // before enforcing capacity or compacting stopped evidence.
    const kv = newKv();
    expect(
      recordFactoryAllocationDispatch(kv, 'replacement', 'cloudflare-containers', 'sandbox', {
        compactStopped: true,
      })
    ).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(values.get(COMPACT_STOP_PREFIX + 'legacy-000')).toBe(true);
    expect(values.has(STOPPED_PREFIX + 'legacy-000')).toBe(false);
    expect(values.get(STOPPED_PREFIX + 'new-1')).toBe(true);
    expect(() =>
      recordFactoryAllocationDispatch(kv, 'overflow', 'cloudflare-containers', 'sandbox')
    ).toThrowError(expect.objectContaining({ code: 'cleanup_required' }));
  });

  it('rebuilds a stale index version and ignores stale stopped markers when compacting', () => {
    const { kv, values } = setup();
    for (let i = 0; i < 256; i++) {
      expect(
        recordFactoryAllocationDispatch(kv, `allocation-${i}`, 'cloudflare-containers', 'sandbox')
      ).toBe(true);
    }
    expect(recordFactoryAllocationStop(kv, 'allocation-1')).toBe(true);

    values.set(INDEX_VERSION_KEY, 0);
    values.set(COUNT_KEY, 1);
    values.set(STOPPED_PREFIX + '000-ghost', true);
    expect(
      recordFactoryAllocationDispatch(kv, 'replacement', 'cloudflare-containers', 'sandbox', {
        compactStopped: true,
      })
    ).toBe(true);
    expect(values.get(COUNT_KEY)).toBe(256);
    expect(values.has(STOPPED_PREFIX + '000-ghost')).toBe(false);
    expect(values.get(COMPACT_STOP_PREFIX + 'allocation-1')).toBe(true);
  });

  it('reclaims terminal slots for isolated workspaces without forgetting exact stops', async () => {
    const { kv } = setup();
    const dispatch = (id: string) =>
      recordFactoryAllocationDispatch(kv, id, 'cloudflare-containers', 'sandbox', {
        compactStopped: true,
      });
    for (let i = 0; i < 256; i++) expect(dispatch(`allocation-${1000 + i}`)).toBe(true);
    expect(() => dispatch('replacement')).toThrowError(
      expect.objectContaining({ code: 'cleanup_required' })
    );
    const stopped = 'allocation-1000';
    const pending = Promise.withResolvers<void>();
    const providerCall = trackFactoryProviderCall(kv, stopped, () => pending.promise);
    expect(recordFactoryAllocationStop(kv, stopped)).toBe(false);
    expect(() => dispatch('replacement')).toThrowError(
      expect.objectContaining({ code: 'cleanup_required' })
    );

    expect(recordFactoryAllocationStop(kv, stopped, true)).toBe(true);
    expect(dispatch('replacement')).toBe(true);
    pending.resolve();
    await providerCall;
    expect(listFactoryAllocationEvidence(kv)[0]?.allocationId).toBe('allocation-1001');
    expect(hasFactoryAllocationStopped(kv, stopped)).toBe(true);
    expect(factoryAllocationNeverDispatched(kv, stopped)).toBe(false);
    expect(dispatch(stopped)).toBe(false);
    const lateCall = vi.fn(async () => {});
    await expect(trackFactoryProviderCall(kv, stopped, lateCall)).rejects.toThrow(
      'already stopped'
    );
    expect(lateCall).not.toHaveBeenCalled();
  });
});
