import { hashKey, QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import { isLatestMutationGeneration } from '@/lib/hooks/mutation-generations';

import {
  applyAgentPushOptimistic,
  DEFAULT_NOTIFICATION_PREFERENCE,
  NOTIFICATION_CATEGORY_KEYS,
  type NotificationCategoryKey,
  type NotificationPreferences,
  rollbackAgentPushOptimistic,
} from './agent-push-preference';

const key = ['user', 'getNotificationPreferences'] as const;

function makeQueryClient(): QueryClient {
  return new QueryClient();
}

function readRow(qc: QueryClient): NotificationPreferences {
  const data = qc.getQueryData(key);
  if (!data) {
    throw new Error('expected query data to be present');
  }
  return data as NotificationPreferences;
}

function fullRow(overrides: Partial<NotificationPreferences> = {}): NotificationPreferences {
  return {
    agentAttention: DEFAULT_NOTIFICATION_PREFERENCE,
    agentUpdates: DEFAULT_NOTIFICATION_PREFERENCE,
    sessionStatus: DEFAULT_NOTIFICATION_PREFERENCE,
    balanceAlerts: DEFAULT_NOTIFICATION_PREFERENCE,
    spendAlerts: DEFAULT_NOTIFICATION_PREFERENCE,
    securityFindings: DEFAULT_NOTIFICATION_PREFERENCE,
    agentPushEnabled: DEFAULT_NOTIFICATION_PREFERENCE,
    ...overrides,
  };
}

describe('applyAgentPushOptimistic + rollbackAgentPushOptimistic (per-category)', () => {
  it('flips the requested category and leaves the others unchanged', async () => {
    const qc = makeQueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true, sessionStatus: true }));

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    const after = readRow(qc);
    expect(after.agentAttention).toBe(false);
    expect(after.sessionStatus).toBe(true);
    expect(after.agentUpdates).toBe(DEFAULT_NOTIFICATION_PREFERENCE);
    expect(context.previous).toEqual(fullRow({ agentAttention: true, sessionStatus: true }));
    expect(context.previousWasLegacy).toBe(false);
  });

  it('flips a non-agentUpdates category in a real full snapshot without corrupting the other keys', async () => {
    const qc = makeQueryClient();
    const original = {
      agentAttention: true,
      agentUpdates: true,
      sessionStatus: false,
      balanceAlerts: true,
      spendAlerts: true,
      securityFindings: true,
      agentPushEnabled: true,
    } as const satisfies NotificationPreferences;
    qc.setQueryData(key, original);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: true,
      category: 'sessionStatus',
    });

    const after = readRow(qc);
    expect(after.sessionStatus).toBe(true);
    expect(after.agentAttention).toBe(true);
    expect(after.agentUpdates).toBe(true);
    expect(after.balanceAlerts).toBe(true);
    expect(after.spendAlerts).toBe(true);
    expect(after.securityFindings).toBe(true);
    expect(after.agentPushEnabled).toBe(true);

    expect(context.previous).toEqual(original);
    expect(context.previousWasLegacy).toBe(false);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(original);
  });

  it('rolls back to the previous snapshot on error', async () => {
    const qc = makeQueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true }));

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });
    expect(readRow(qc).agentAttention).toBe(false);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(fullRow({ agentAttention: true }));
  });

  it('rolls back from a default-ON starting state (no prior cache entry)', async () => {
    const qc = makeQueryClient();
    expect(qc.getQueryData(key)).toBeUndefined();

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    expect(context.previous).toBeUndefined();
    expect(readRow(qc).agentUpdates).toBe(false);
    expect(readRow(qc).balanceAlerts).toBe(DEFAULT_NOTIFICATION_PREFERENCE);
    expect(readRow(qc).securityFindings).toBe(DEFAULT_NOTIFICATION_PREFERENCE);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    // No prior snapshot => cache restored to the absent state, not a fabricated true.
    expect(qc.getQueryData(key)).toBeUndefined();
  });

  it('rolls back each category independently and removes the empty-cache entry', async () => {
    await Promise.all(
      NOTIFICATION_CATEGORY_KEYS.map(async category => {
        const qc = makeQueryClient();
        const context = await applyAgentPushOptimistic({
          queryClient: qc,
          queryKey: key,
          next: false,
          category,
        });
        expect(readRow(qc)[category]).toBe(false);
        rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
        expect(qc.getQueryData(key)).toBeUndefined();
      })
    );
  });

  it('preserves the legacy `agentPushEnabled`-only snapshot exactly on rollback', async () => {
    const qc = makeQueryClient();
    const legacy = { agentPushEnabled: true } as const;
    qc.setQueryData(key, legacy);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });
    const after = readRow(qc);
    expect(after.agentAttention).toBe(false);
    expect(after.agentUpdates).toBe(true);
    expect(after.balanceAlerts).toBe(DEFAULT_NOTIFICATION_PREFERENCE);
    expect(after.securityFindings).toBe(DEFAULT_NOTIFICATION_PREFERENCE);
    expect(context.previous).toBe(legacy);
    expect(context.previousWasLegacy).toBe(true);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    // Rollback must restore the exact legacy shape, not the promoted one.
    expect(qc.getQueryData(key)).toEqual(legacy);
  });

  it('reverts both categories when two cross-category mutations fail', async () => {
    const qc = makeQueryClient();
    const original = fullRow({ agentUpdates: true, agentAttention: true });
    qc.setQueryData(key, original);

    const older = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    const newer = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    // The older failure reconciles its own category; the newer failure must
    // not restore the snapshot that still captured the older optimistic flip.
    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context: older });
    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context: newer });
    expect(qc.getQueryData(key)).toEqual(original);
  });

  it('reverts both categories when the newer failure settles first', async () => {
    const qc = makeQueryClient();
    const original = fullRow({ agentUpdates: true, agentAttention: true });
    qc.setQueryData(key, original);

    const older = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    const newer = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context: newer });
    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context: older });
    expect(qc.getQueryData(key)).toEqual(original);
  });

  it('rolls back only the flipped category when another field changed concurrently', async () => {
    const qc = makeQueryClient();
    const original = fullRow({ agentUpdates: true, sessionStatus: true });
    qc.setQueryData(key, original);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'sessionStatus',
    });

    // A concurrent preview save lands while this category mutation is in
    // flight; it must survive the category rollback.
    qc.setQueryData(key, { ...readRow(qc), notificationPreviews: 'full' as const });

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual({ ...original, notificationPreviews: 'full' });
  });

  it('treats an undefined context as a no-op rollback (defensive against missing context)', () => {
    const qc = makeQueryClient();
    qc.setQueryData(key, fullRow({ agentAttention: true }));
    expect(() => {
      rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context: undefined });
    }).not.toThrow();
    expect(qc.getQueryData(key)).toEqual(fullRow({ agentAttention: true }));
  });
});

describe('legacy agentPushEnabled alias synchronization', () => {
  it('synchronizes agentPushEnabled on an empty-cache agentUpdates flip and rolls back to absent', async () => {
    const qc = makeQueryClient();
    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    expect(readRow(qc).agentUpdates).toBe(false);
    expect(readRow(qc).agentPushEnabled).toBe(false);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toBeUndefined();
  });

  it('synchronizes agentPushEnabled on a full-snapshot agentUpdates flip and restores it on rollback', async () => {
    const qc = makeQueryClient();
    const original = fullRow({ agentUpdates: true, agentPushEnabled: true });
    qc.setQueryData(key, original);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    expect(readRow(qc).agentUpdates).toBe(false);
    expect(readRow(qc).agentPushEnabled).toBe(false);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(original);
  });

  it('synchronizes agentPushEnabled on a legacy-promoted agentUpdates flip and restores the legacy shape on rollback', async () => {
    const qc = makeQueryClient();
    const legacy = { agentPushEnabled: false } as const;
    qc.setQueryData(key, legacy);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: true,
      category: 'agentUpdates',
    });
    expect(readRow(qc).agentUpdates).toBe(true);
    expect(readRow(qc).agentPushEnabled).toBe(true);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(legacy);
  });

  it('leaves agentPushEnabled unchanged for non-agentUpdates flips', async () => {
    const qc = makeQueryClient();
    const original = fullRow({
      agentUpdates: false,
      agentPushEnabled: false,
      agentAttention: true,
    });
    qc.setQueryData(key, original);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });
    expect(readRow(qc).agentAttention).toBe(false);
    expect(readRow(qc).agentUpdates).toBe(false);
    expect(readRow(qc).agentPushEnabled).toBe(false);

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual(original);
  });

  it('reverts agentPushEnabled with agentUpdates while preserving a concurrent field write', async () => {
    const qc = makeQueryClient();
    const original = fullRow({ agentUpdates: true, agentPushEnabled: true });
    qc.setQueryData(key, original);

    const context = await applyAgentPushOptimistic({
      queryClient: qc,
      queryKey: key,
      next: false,
      category: 'agentUpdates',
    });
    qc.setQueryData(key, { ...readRow(qc), notificationPreviews: 'full' as const });

    rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
    expect(qc.getQueryData(key)).toEqual({ ...original, notificationPreviews: 'full' });
  });
});

describe('per-category flip flow (each category in turn)', () => {
  const scenarios: { category: NotificationCategoryKey; next: boolean }[] = [
    { category: 'agentAttention', next: true },
    { category: 'agentUpdates', next: false },
    { category: 'sessionStatus', next: true },
    { category: 'balanceAlerts', next: false },
    { category: 'spendAlerts', next: false },
    { category: 'securityFindings', next: true },
  ];

  for (const { category, next } of scenarios) {
    it(`flips only ${category} → ${next} and rolls back cleanly`, async () => {
      const qc = makeQueryClient();
      qc.setQueryData(key, fullRow());

      const context = await applyAgentPushOptimistic({
        queryClient: qc,
        queryKey: key,
        next,
        category,
      });
      const after = readRow(qc);
      expect(after[category]).toBe(next);
      for (const other of NOTIFICATION_CATEGORY_KEYS) {
        if (other !== category) {
          expect(after[other]).toBe(DEFAULT_NOTIFICATION_PREFERENCE);
        }
      }

      rollbackAgentPushOptimistic({ queryClient: qc, queryKey: key, context });
      expect(qc.getQueryData(key)).toEqual(fullRow());
    });
  }
});

function releaseGate(gates: readonly (() => void)[], index: number): void {
  const gate = gates[index];
  if (!gate) {
    throw new Error(`expected a pending cancellation at index ${index}`);
  }
  gate();
}

describe('applyAgentPushOptimistic generation stamping', () => {
  it('gives the latest generation to the write that lands last', async () => {
    const qc = makeQueryClient();
    qc.setQueryData(key, fullRow());

    // Hold each cancellation open so the two onMutate critical sections
    // interleave, then release them in reverse order.
    const gates: (() => void)[] = [];
    const writeOrder: NotificationCategoryKey[] = [];
    const client = {
      cancelQueries: async () => {
        await new Promise<void>(resolve => {
          gates.push(resolve);
        });
      },
      getQueryData: (queryKey: readonly unknown[]) => qc.getQueryData(queryKey),
      setQueryData: (queryKey: readonly unknown[], value: NotificationPreferences) => {
        writeOrder.push(value.agentAttention ? 'sessionStatus' : 'agentAttention');
        return qc.setQueryData(queryKey, value);
      },
    } as unknown as QueryClient;

    const first = applyAgentPushOptimistic({
      queryClient: client,
      queryKey: key,
      next: false,
      category: 'agentAttention',
    });
    const second = applyAgentPushOptimistic({
      queryClient: client,
      queryKey: key,
      next: false,
      category: 'sessionStatus',
    });
    await Promise.resolve();

    releaseGate(gates, 1);
    await Promise.resolve();
    releaseGate(gates, 0);
    const [firstContext, secondContext] = await Promise.all([first, second]);

    expect(writeOrder).toEqual(['sessionStatus', 'agentAttention']);
    // The last write owns the cache, so only it may roll back.
    expect(isLatestMutationGeneration(hashKey(key), firstContext.generation)).toBe(true);
    expect(isLatestMutationGeneration(hashKey(key), secondContext.generation)).toBe(false);
  });
});
