import { describe, expect, it } from 'vitest';
import { computeReconcilePlan, formatReconcilePlan, summarizeReconcilePlan } from './diff';

describe('computeReconcilePlan', () => {
  it('computes creates, updates, deletes, conflicts on protected keys, and never prints raw values', () => {
    const plan = computeReconcilePlan({
      targetId: 'github:repo',
      desired: new Map([
        ['Z_CREATE', 'new-secret-like-val'],
        ['B_UPDATE', 'v2-val'],
        ['A_SAME', 'keep'],
        ['PROTECTED_COLLISION', 'plaintext-attempt'],
      ]),
      current: new Map([
        ['B_UPDATE', 'sensitive-live-before-value'],
        ['A_SAME', 'keep'],
        ['D_STRAY', 'sensitive-stray-before-value'],
        ['DEPLOY_RECONCILER_PAUSED', 'true'],
      ]),
      skippedSecrets: ['SECRET_A', 'PROTECTED_COLLISION'],
    });

    expect(plan.hasChanges).toBe(true);
    expect(plan.conflicts).toEqual(['PROTECTED_COLLISION']);
    expect(plan.creates).toEqual([{ key: 'Z_CREATE', value: 'new-secret-like-val' }]);
    expect(plan.updates).toEqual([
      { key: 'B_UPDATE', before: 'sensitive-live-before-value', after: 'v2-val' },
    ]);
    expect(plan.deletes).toEqual([
      { key: 'DEPLOY_RECONCILER_PAUSED', before: 'true' },
      { key: 'D_STRAY', before: 'sensitive-stray-before-value' },
    ]);
    expect(plan.unchanged).toEqual(['A_SAME']);

    // Formatted text and safe JSON summary MUST NEVER expose raw before/after values.
    const text = formatReconcilePlan(plan);
    expect(text).toContain('! PROTECTED_COLLISION (CONFLICT');
    expect(text).toContain('+ Z_CREATE (create)');
    expect(text).toContain('~ B_UPDATE (update)');
    expect(text).toContain('- D_STRAY (delete)');
    expect(text).not.toContain('sensitive-live-before-value');
    expect(text).not.toContain('sensitive-stray-before-value');
    expect(text).not.toContain('new-secret-like-val');

    const safe = summarizeReconcilePlan(plan);
    expect(JSON.stringify(safe)).not.toContain('sensitive-live-before-value');
    expect(safe.conflicts).toEqual(['PROTECTED_COLLISION']);
  });

  it('reports no changes for an empty or in-sync target', () => {
    const plan = computeReconcilePlan({
      targetId: 'vercel:app',
      desired: new Map(),
      current: new Map(),
    });

    expect(plan.hasChanges).toBe(false);
    expect(plan.conflicts).toEqual([]);
    expect(formatReconcilePlan(plan)).toBe(
      '[vercel:app]\n  in sync (0 managed, 0 secret/protected untouched)'
    );
    expect(formatReconcilePlan(plan)).not.toContain('manual');
  });
});
