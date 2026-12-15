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
  /** Desired keys that already exist on the remote target as protected/secret records. */
  conflicts: string[];
  unchanged: string[];
  skippedManual: string[];
  skippedSecrets: string[];
  hasChanges: boolean;
};

/** Safe key-and-action-only summary for CLI logs and JSON output (never prints raw values). */
export type SafePlanSummary = {
  targetId: string;
  creates: string[];
  updates: string[];
  deletes: string[];
  conflicts: string[];
  unchangedCount: number;
  skippedManual: string[];
  skippedSecretsCount: number;
  hasChanges: boolean;
};

export class ProtectedVarConflictError extends Error {
  readonly targetId: string;
  readonly conflicts: readonly string[];

  constructor(targetId: string, conflicts: readonly string[]) {
    super(
      `Refusing to reconcile target '${targetId}': desired key(s) already exist as protected/secret records: ${conflicts.join(', ')}`
    );
    this.name = 'ProtectedVarConflictError';
    this.targetId = targetId;
    this.conflicts = conflicts;
  }
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Computes a deterministic authoritative reconciliation plan from desired Git state vs current live state.
 * - Keys in `manualKeys` are never created, updated, or deleted.
 * - Keys in `skippedSecrets` (protected remote records) are NEVER scheduled as creates, updates,
 *   or deletes; if desired by the manifest they are recorded in `conflicts` so apply fails closed.
 */
export function computeReconcilePlan(input: {
  targetId: string;
  desired: ReadonlyMap<string, string>;
  current: ReadonlyMap<string, string>;
  manualKeys: ReadonlySet<string>;
  skippedSecrets?: readonly string[];
  /** Keys whose existing value matches as stringified text but needs a type normalization update. */
  forceUpdateKeys?: ReadonlySet<string>;
}): ReconcilePlan {
  const creates: CreateOp[] = [];
  const updates: UpdateOp[] = [];
  const deletes: DeleteOp[] = [];
  const conflicts: string[] = [];
  const unchanged: string[] = [];
  const skippedManual: string[] = [];

  const protectedSet = new Set(input.skippedSecrets ?? []);

  const desiredKeys = [...input.desired.keys()].sort(compareStrings);
  for (const key of desiredKeys) {
    if (input.manualKeys.has(key)) {
      skippedManual.push(key);
      continue;
    }
    if (protectedSet.has(key)) {
      conflicts.push(key);
      continue;
    }
    const desiredValue = input.desired.get(key);
    if (desiredValue === undefined) continue;

    const currentValue = input.current.get(key);
    if (currentValue === undefined) {
      creates.push({ key, value: desiredValue });
    } else if (currentValue !== desiredValue || input.forceUpdateKeys?.has(key)) {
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
    if (protectedSet.has(key)) continue;
    if (!input.desired.has(key)) {
      const before = input.current.get(key);
      if (before !== undefined) {
        deletes.push({ key, before });
      }
    }
  }

  conflicts.sort(compareStrings);
  skippedManual.sort(compareStrings);
  const skippedSecrets = [...protectedSet].sort(compareStrings);

  return {
    targetId: input.targetId,
    creates,
    updates,
    deletes,
    conflicts,
    unchanged,
    skippedManual,
    skippedSecrets,
    hasChanges:
      creates.length > 0 || updates.length > 0 || deletes.length > 0 || conflicts.length > 0,
  };
}

/** Strips raw values from a plan before emitting to CLI stdout or JSON logs. */
export function summarizeReconcilePlan(plan: ReconcilePlan): SafePlanSummary {
  return {
    targetId: plan.targetId,
    creates: plan.creates.map(op => op.key),
    updates: plan.updates.map(op => op.key),
    deletes: plan.deletes.map(op => op.key),
    conflicts: [...plan.conflicts],
    unchangedCount: plan.unchanged.length,
    skippedManual: [...plan.skippedManual],
    skippedSecretsCount: plan.skippedSecrets.length,
    hasChanges: plan.hasChanges,
  };
}

/**
 * Formats a key-and-action-only diff summary suitable for CI logs and drift alerts.
 * Never prints raw live or desired values so misplaced plaintext credentials cannot leak to logs.
 */
export function formatReconcilePlan(plan: ReconcilePlan): string {
  const lines: string[] = [`[${plan.targetId}]`];
  if (!plan.hasChanges) {
    lines.push(
      `  in sync (${String(plan.unchanged.length)} managed, ${String(plan.skippedManual.length)} manual, ${String(plan.skippedSecrets.length)} secret/protected untouched)`
    );
    return lines.join('\n');
  }
  for (const key of plan.conflicts) {
    lines.push(`  ! ${key} (CONFLICT: already exists as protected/secret record on target)`);
  }
  for (const op of plan.creates) {
    lines.push(`  + ${op.key} (create)`);
  }
  for (const op of plan.updates) {
    lines.push(`  ~ ${op.key} (update)`);
  }
  for (const op of plan.deletes) {
    lines.push(`  - ${op.key} (delete)`);
  }
  if (plan.skippedManual.length > 0) {
    lines.push(`  (manual untouched: ${plan.skippedManual.join(', ')})`);
  }
  if (plan.skippedSecrets.length > 0) {
    lines.push(`  (secrets/protected untouched: ${String(plan.skippedSecrets.length)})`);
  }
  return lines.join('\n');
}
