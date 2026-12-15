export type CreateOp = {
  key: string;
  value: string;
};

export type UpdateOp = {
  key: string;
  before: string;
  after: string;
};

export type DeleteOp = {
  key: string;
  before: string;
};

export type ReconcilePlan = {
  targetId: string;
  creates: CreateOp[];
  updates: UpdateOp[];
  deletes: DeleteOp[];
  unchanged: string[];
  skippedManual: string[];
  skippedSecrets: string[];
  hasChanges: boolean;
};

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes a deterministic authoritative reconciliation plan from desired Git state vs current live state.
 * Keys in `manualKeys` are never created, updated, or deleted.
 */
export function computeReconcilePlan(input: {
  targetId: string;
  desired: ReadonlyMap<string, string>;
  current: ReadonlyMap<string, string>;
  manualKeys: ReadonlySet<string>;
  skippedSecrets?: readonly string[];
}): ReconcilePlan {
  const creates: CreateOp[] = [];
  const updates: UpdateOp[] = [];
  const deletes: DeleteOp[] = [];
  const unchanged: string[] = [];
  const skippedManual: string[] = [];

  const desiredKeys = [...input.desired.keys()].sort(compareStrings);
  for (const key of desiredKeys) {
    if (input.manualKeys.has(key)) {
      skippedManual.push(key);
      continue;
    }
    const desiredValue = input.desired.get(key);
    if (desiredValue === undefined) continue;

    const currentValue = input.current.get(key);
    if (currentValue === undefined) {
      creates.push({ key, value: desiredValue });
    } else if (currentValue !== desiredValue) {
      updates.push({ key, before: currentValue, after: desiredValue });
    } else {
      unchanged.push(key);
    }
  }

  const currentKeys = [...input.current.keys()].sort(compareStrings);
  for (const key of currentKeys) {
    if (input.manualKeys.has(key)) {
      if (!skippedManual.includes(key)) skippedManual.push(key);
      continue;
    }
    if (!input.desired.has(key)) {
      const before = input.current.get(key);
      if (before !== undefined) {
        deletes.push({ key, before });
      }
    }
  }

  skippedManual.sort(compareStrings);
  const skippedSecrets = [...(input.skippedSecrets ?? [])].sort(compareStrings);

  return {
    targetId: input.targetId,
    creates,
    updates,
    deletes,
    unchanged,
    skippedManual,
    skippedSecrets,
    hasChanges: creates.length > 0 || updates.length > 0 || deletes.length > 0,
  };
}

/** Formats a human-readable diff summary suitable for CI logs and drift alerts. */
export function formatReconcilePlan(plan: ReconcilePlan): string {
  const lines: string[] = [`[${plan.targetId}]`];
  if (!plan.hasChanges) {
    lines.push(
      `  in sync (${String(plan.unchanged.length)} managed, ${String(plan.skippedManual.length)} manual, ${String(plan.skippedSecrets.length)} secret/protected untouched)`
    );
    return lines.join('\n');
  }
  for (const op of plan.creates) {
    lines.push(`  + ${op.key}=${JSON.stringify(op.value)}`);
  }
  for (const op of plan.updates) {
    lines.push(`  ~ ${op.key}: ${JSON.stringify(op.before)} -> ${JSON.stringify(op.after)}`);
  }
  for (const op of plan.deletes) {
    lines.push(`  - ${op.key} (was ${JSON.stringify(op.before)})`);
  }
  if (plan.skippedManual.length > 0) {
    lines.push(`  (manual untouched: ${plan.skippedManual.join(', ')})`);
  }
  if (plan.skippedSecrets.length > 0) {
    lines.push(`  (secrets/protected untouched: ${String(plan.skippedSecrets.length)})`);
  }
  return lines.join('\n');
}
