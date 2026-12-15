import { describe, expect, it } from 'vitest';
import { computeReconcilePlan, formatReconcilePlan } from './diff';

describe('computeReconcilePlan', () => {
  it('computes deterministic creates, updates, deletes, unchanged, and skips manual keys', () => {
    const plan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([
        ['Z_CREATE', 'new-val'],
        ['B_UPDATE', 'v2'],
        ['A_SAME', 'keep'],
        ['M_MANUAL_IN_DESIRED', 'should-be-skipped'],
      ]),
      current: new Map([
        ['B_UPDATE', 'v1'],
        ['A_SAME', 'keep'],
        ['D_STRAY', 'old-val'],
        ['DEPLOY_RECONCILER_PAUSED', 'true'],
      ]),
      manualKeys: new Set(['DEPLOY_RECONCILER_PAUSED', 'M_MANUAL_IN_DESIRED']),
      skippedSecrets: ['SECRET_A'],
    });

    expect(plan.hasChanges).toBe(true);
    expect(plan.creates).toEqual([{ key: 'Z_CREATE', value: 'new-val' }]);
    expect(plan.updates).toEqual([{ key: 'B_UPDATE', before: 'v1', after: 'v2' }]);
    expect(plan.deletes).toEqual([{ key: 'D_STRAY', before: 'old-val' }]);
    expect(plan.unchanged).toEqual(['A_SAME']);
    expect(plan.skippedManual).toEqual(['DEPLOY_RECONCILER_PAUSED', 'M_MANUAL_IN_DESIRED']);
    expect(plan.skippedSecrets).toEqual(['SECRET_A']);

    const text = formatReconcilePlan(plan);
    expect(text).toContain('+ Z_CREATE="new-val"');
    expect(text).toContain('~ B_UPDATE: "v1" -> "v2"');
    expect(text).toContain('- D_STRAY (was "old-val")');
    expect(text).toContain('manual untouched: DEPLOY_RECONCILER_PAUSED, M_MANUAL_IN_DESIRED');
  });

  it('reports no changes for an empty or in-sync target', () => {
    const plan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map(),
      current: new Map(),
      manualKeys: new Set(),
    });

    expect(plan.hasChanges).toBe(false);
    expect(formatReconcilePlan(plan)).toContain('in sync (0 managed');
  });
});
