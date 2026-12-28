import { describe, expect, it } from 'vitest';
import {
  isNewTriggerRegistryGeneration,
  isStaleTriggerRegistryFence,
  resolveTriggerRegistryFence,
  triggerRegistryDeleteAllowed,
} from './trigger-registry-fence';

describe('trigger registry fences', () => {
  it('rejects an older registry row configuring an object already owned by a newer row', () => {
    expect(
      isStaleTriggerRegistryFence(
        { rowId: 'new-row', createdAtMs: 2_000 },
        { rowId: 'old-row', createdAtMs: 1_000 }
      )
    ).toBe(true);
  });

  it('allows idempotent retries and newer registry rows to overwrite an existing object', () => {
    expect(
      isStaleTriggerRegistryFence(
        { rowId: 'row-1', createdAtMs: 2_000 },
        { rowId: 'row-1', createdAtMs: 1_000 }
      )
    ).toBe(false);
    expect(
      isStaleTriggerRegistryFence(
        { rowId: 'old-row', createdAtMs: 1_000 },
        { rowId: 'new-row', createdAtMs: 2_000 }
      )
    ).toBe(false);
  });

  it('allows overwriting objects without a stored fence and ignores unfenced writes', () => {
    expect(
      isStaleTriggerRegistryFence(
        { rowId: null, createdAtMs: null },
        { rowId: 'row-1', createdAtMs: 1_000 }
      )
    ).toBe(false);
    expect(isStaleTriggerRegistryFence({ rowId: 'new-row', createdAtMs: 2_000 }, undefined)).toBe(
      false
    );
  });

  it('identifies a newer registry row replacing an object left by a reused trigger id', () => {
    expect(
      isNewTriggerRegistryGeneration(
        { rowId: 'old-row', createdAtMs: 1_000 },
        { rowId: 'new-row', createdAtMs: 2_000 }
      )
    ).toBe(true);
    expect(
      isNewTriggerRegistryGeneration(
        { rowId: 'row-1', createdAtMs: 1_000 },
        { rowId: 'row-1', createdAtMs: 2_000 }
      )
    ).toBe(false);
    expect(
      isNewTriggerRegistryGeneration(
        { rowId: 'new-row', createdAtMs: 2_000 },
        { rowId: 'old-row', createdAtMs: 1_000 }
      )
    ).toBe(false);
    expect(
      isNewTriggerRegistryGeneration(
        { rowId: null, createdAtMs: null },
        { rowId: 'new-row', createdAtMs: 2_000 }
      )
    ).toBe(false);
  });

  it('fences deletion to the stored registry row while keeping legacy objects deletable', () => {
    expect(triggerRegistryDeleteAllowed('row-1', 'row-1')).toBe(true);
    expect(triggerRegistryDeleteAllowed('row-2', 'row-1')).toBe(false);
    expect(triggerRegistryDeleteAllowed(null, 'row-1')).toBe(true);
    expect(triggerRegistryDeleteAllowed('row-1', undefined)).toBe(true);
  });

  it('requires both fence fields when resolving configuration input', () => {
    expect(resolveTriggerRegistryFence({})).toBeUndefined();
    expect(
      resolveTriggerRegistryFence({ registryRowId: 'row-1', registryCreatedAtMs: 1_000 })
    ).toEqual({ rowId: 'row-1', createdAtMs: 1_000 });
    expect(() => resolveTriggerRegistryFence({ registryRowId: 'row-1' })).toThrow(
      'Trigger registry fence requires both row id and creation time'
    );
  });
});
