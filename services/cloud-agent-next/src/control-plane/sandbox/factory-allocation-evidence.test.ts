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

function setup() {
  const values = new Map<string, unknown>([[FACTORY_EVIDENCE_ENABLED, true]]);
  const kv: DurableObjectStorage['kv'] = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    put: (key, value) => void values.set(key, value),
    delete: key => values.delete(key),
    list: <T>({ prefix = '', startAfter = '', limit }: SyncKvListOptions = {}) =>
      [...values.entries()]
        .filter(([key]) => key.startsWith(prefix) && key > startAfter)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit) as [string, T][],
  };
  return {
    kv,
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
