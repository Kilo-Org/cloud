import { z } from 'zod';

import type { SessionDataItem } from '../types/session-sync';

const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
// Short delay after session_close to let late-arriving data drain before emitting metrics.
const POST_CLOSE_DRAIN_MS = 5 * 1000;

export { INACTIVITY_TIMEOUT_MS, POST_CLOSE_DRAIN_MS };

export type TerminationReason = 'completed' | 'error' | 'interrupted' | 'abandoned' | 'unknown';

export type SessionCloseReason = Extract<
  SessionDataItem,
  { type: 'session_close' }
>['data']['reason'];

/**
 * The termination reason one close reports to session metrics. A turn that
 * handed off to a queued follow-up finished its own work, so the metrics count
 * it as completed; `superseded` stays a distinct wire reason for clients that
 * must not show a stop warning. The live summary keeps the raw reason and
 * shows no failure for either `completed` or `superseded`.
 */
export function terminationReasonForClose(reason: SessionCloseReason): TerminationReason {
  return reason === 'superseded' ? 'completed' : reason;
}

export type SessionMetrics = {
  sessionDurationMs: number;
  timeToFirstResponseMs: number | undefined;
  totalTurns: number;
  totalSteps: number;
  toolCallsByType: Record<string, number>;
  toolErrorsByType: Record<string, number>;
  totalErrors: number;
  errorsByType: Record<string, number>;
  stuckToolCallCount: number;
  totalTokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  totalCost: number;
  compactionCount: number;
  autoCompactionCount: number;
  terminationReason: TerminationReason;
  platform: string;
  organizationId: string | undefined;
  /**
   * True when the counted figures cover only the newest part of the session: the scan that
   * produced them stopped at its read ceiling.
   */
  metricsBounded: boolean;
};

// -- Zod schemas for the subset of CLI types we need for metrics --

const KiloMetaSchema = z.object({
  platform: z.string(),
  orgId: z.string().optional(),
});

const SessionSchema = z.object({
  time: z.object({
    created: z.number(),
    updated: z.number(),
  }),
});

const UserMessageSchema = z.object({
  role: z.literal('user'),
  time: z.object({
    created: z.number(),
  }),
});

const AssistantErrorSchema = z.object({
  name: z.string().min(1),
});

const AssistantMessageSchema = z.object({
  role: z.literal('assistant'),
  time: z.object({
    created: z.number(),
    completed: z.number().optional(),
  }),
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    reasoning: z.number(),
    cache: z.object({
      read: z.number(),
      write: z.number(),
    }),
  }),
  cost: z.number(),
  error: AssistantErrorSchema.optional(),
});

const ToolStateWithStatusSchema = z.object({
  status: z.enum(['pending', 'running', 'completed', 'error']),
  input: z.record(z.string(), z.unknown()),
});

const ToolPartSchema = z.object({
  type: z.literal('tool'),
  tool: z.string(),
  state: ToolStateWithStatusSchema,
});

const CompactionPartSchema = z.object({
  type: z.literal('compaction'),
  auto: z.boolean(),
});

// -- Core aggregation --

type Accumulator = {
  sessionCreatedAt: number | undefined;
  sessionUpdatedAt: number | undefined;
  firstUserMessageCreatedAt: number | undefined;
  firstAssistantMessageCreatedAt: number | undefined;
  totalTurns: number;
  totalSteps: number;
  toolCallsByType: Record<string, number>;
  toolErrorsByType: Record<string, number>;
  totalErrors: number;
  errorsByType: Record<string, number>;
  toolCallSignatures: Map<string, number>;
  totalTokens: {
    input: number;
    output: number;
    reasoning: number;
    cacheRead: number;
    cacheWrite: number;
  };
  totalCost: number;
  compactionCount: number;
  autoCompactionCount: number;
  platform: string;
  organizationId: string | undefined;
};

function freshAccumulator(): Accumulator {
  return {
    sessionCreatedAt: undefined,
    sessionUpdatedAt: undefined,
    firstUserMessageCreatedAt: undefined,
    firstAssistantMessageCreatedAt: undefined,
    totalTurns: 0,
    totalSteps: 0,
    toolCallsByType: {},
    toolErrorsByType: {},
    totalErrors: 0,
    errorsByType: {},
    toolCallSignatures: new Map(),
    totalTokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    totalCost: 0,
    compactionCount: 0,
    autoCompactionCount: 0,
    platform: 'unknown',
    organizationId: undefined,
  };
}

function nonNegative(value: number): number {
  return Math.max(0, value);
}

/**
 * Maximum accepted cost contribution for one assistant message, in USD.
 */
export const MAX_ASSISTANT_COST_USD = 1000;

/**
 * Clamps one assistant-message cost to [0, MAX_ASSISTANT_COST_USD].
 * Every cost consumer uses this same contribution rule.
 */
export function clampAssistantCostUsd(cost: number): number {
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  return Math.min(cost, MAX_ASSISTANT_COST_USD);
}

function processKiloMeta(acc: Accumulator, raw: unknown) {
  const parsed = KiloMetaSchema.safeParse(raw);
  if (!parsed.success) return;
  if (parsed.data.platform) acc.platform = parsed.data.platform;
  if (parsed.data.orgId) acc.organizationId = parsed.data.orgId;
}

function processSession(acc: Accumulator, raw: unknown) {
  const parsed = SessionSchema.safeParse(raw);
  if (!parsed.success) return;
  acc.sessionCreatedAt = parsed.data.time.created;
  acc.sessionUpdatedAt = parsed.data.time.updated;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function processMessage(acc: Accumulator, raw: unknown) {
  if (!isRecord(raw)) return;

  if (raw.role === 'user') {
    const parsed = UserMessageSchema.safeParse(raw);
    if (parsed.success) {
      acc.totalTurns++;
      const t = parsed.data.time.created;
      if (acc.firstUserMessageCreatedAt === undefined || t < acc.firstUserMessageCreatedAt) {
        acc.firstUserMessageCreatedAt = t;
      }
    }
    return;
  }

  if (raw.role === 'assistant') {
    const parsed = AssistantMessageSchema.safeParse(raw);
    if (parsed.success) {
      const msg = parsed.data;
      const t = msg.time.created;
      if (
        acc.firstAssistantMessageCreatedAt === undefined ||
        t < acc.firstAssistantMessageCreatedAt
      ) {
        acc.firstAssistantMessageCreatedAt = t;
      }

      acc.totalTokens.input += nonNegative(msg.tokens.input);
      acc.totalTokens.output += nonNegative(msg.tokens.output);
      acc.totalTokens.reasoning += nonNegative(msg.tokens.reasoning);
      acc.totalTokens.cacheRead += nonNegative(msg.tokens.cache.read);
      acc.totalTokens.cacheWrite += nonNegative(msg.tokens.cache.write);
      acc.totalCost += clampAssistantCostUsd(msg.cost);

      if (msg.error) {
        acc.totalErrors++;
        acc.errorsByType[msg.error.name] = (acc.errorsByType[msg.error.name] ?? 0) + 1;
      }
    }
  }
}

function processPart(acc: Accumulator, raw: unknown) {
  if (!isRecord(raw)) return;

  switch (raw.type) {
    case 'step-finish': {
      acc.totalSteps++;
      break;
    }
    case 'tool': {
      const parsed = ToolPartSchema.safeParse(raw);
      if (!parsed.success) break;
      const { tool, state } = parsed.data;

      acc.toolCallsByType[tool] = (acc.toolCallsByType[tool] ?? 0) + 1;

      if (state.status === 'error') {
        acc.toolErrorsByType[tool] = (acc.toolErrorsByType[tool] ?? 0) + 1;
        acc.totalErrors++;
      }

      if (state.status === 'completed' || state.status === 'error') {
        const sig = `${tool}:${JSON.stringify(state.input)}`;
        acc.toolCallSignatures.set(sig, (acc.toolCallSignatures.get(sig) ?? 0) + 1);
      }
      break;
    }
    case 'compaction': {
      const parsed = CompactionPartSchema.safeParse(raw);
      if (!parsed.success) break;
      acc.compactionCount++;
      if (parsed.data.auto) acc.autoCompactionCount++;
      break;
    }
  }
}

/**
 * Compute aggregate session metrics from ingested items.
 * Each row's item_data is parsed with Zod — malformed rows are silently skipped.
 *
 * `bounded` marks a partial item set: the caller read only the newest part of the session, so
 * every count covers that part and the time to first response cannot be computed at all.
 */
export function computeSessionMetrics(
  items: Array<{ item_type: string; item_data: string }>,
  closeReason: TerminationReason,
  options: { bounded?: boolean } = {}
): SessionMetrics {
  const bounded = options.bounded === true;
  const acc = freshAccumulator();

  for (const row of items) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.item_data);
    } catch {
      continue;
    }

    switch (row.item_type) {
      case 'kilo_meta':
        processKiloMeta(acc, raw);
        break;
      case 'session':
        processSession(acc, raw);
        break;
      case 'message':
        processMessage(acc, raw);
        break;
      case 'part':
        processPart(acc, raw);
        break;
    }
  }

  let stuckToolCallCount = 0;
  for (const count of acc.toolCallSignatures.values()) {
    if (count >= 3) stuckToolCallCount += count;
  }

  let sessionDurationMs = 0;
  if (acc.sessionCreatedAt !== undefined && acc.sessionUpdatedAt !== undefined) {
    sessionDurationMs = Math.max(0, acc.sessionUpdatedAt - acc.sessionCreatedAt);
  }

  let timeToFirstResponseMs: number | undefined;
  if (
    !bounded &&
    acc.firstUserMessageCreatedAt !== undefined &&
    acc.firstAssistantMessageCreatedAt !== undefined
  ) {
    timeToFirstResponseMs = Math.max(
      0,
      acc.firstAssistantMessageCreatedAt - acc.firstUserMessageCreatedAt
    );
  }

  return {
    sessionDurationMs,
    timeToFirstResponseMs,
    totalTurns: acc.totalTurns,
    totalSteps: acc.totalSteps,
    toolCallsByType: acc.toolCallsByType,
    toolErrorsByType: acc.toolErrorsByType,
    totalErrors: acc.totalErrors,
    errorsByType: acc.errorsByType,
    stuckToolCallCount,
    totalTokens: {
      input: nonNegative(acc.totalTokens.input),
      output: nonNegative(acc.totalTokens.output),
      reasoning: nonNegative(acc.totalTokens.reasoning),
      cacheRead: nonNegative(acc.totalTokens.cacheRead),
      cacheWrite: nonNegative(acc.totalTokens.cacheWrite),
    },
    totalCost: nonNegative(acc.totalCost),
    compactionCount: acc.compactionCount,
    autoCompactionCount: acc.autoCompactionCount,
    terminationReason: closeReason,
    platform: acc.platform,
    organizationId: acc.organizationId,
    metricsBounded: bounded,
  };
}

/**
 * One assistant message's contribution to the session cost. Malformed values,
 * non-assistant messages and out-of-range costs contribute the same clamp rule
 * everywhere the session cost is summed.
 */
export function assistantMessageCostUsd(data: unknown): number {
  if (!isRecord(data) || data.role !== 'assistant') return 0;
  const parsed = AssistantMessageSchema.safeParse(data);
  return parsed.success ? clampAssistantCostUsd(parsed.data.cost) : 0;
}

/**
 * Contribution of one stored message row. An R2-offloaded body is not read here,
 * so it contributes nothing — the same rule the full recomputation applies.
 */
export function storedAssistantMessageCostUsd(
  row: { item_data: string; item_data_r2_key: string | null } | null | undefined
): number {
  if (row === null || row === undefined || row.item_data_r2_key !== null) return 0;
  let raw: unknown;
  try {
    raw = JSON.parse(row.item_data);
  } catch {
    return 0;
  }
  return assistantMessageCostUsd(raw);
}

/** Running session cost after one stored row replaces another. */
export function adjustRunningAssistantCostUsd(
  runningUsd: number,
  previousUsd: number,
  nextUsd: number
): number {
  return nonNegative(runningUsd - previousUsd + nextUsd);
}

/**
 * Contribution of the message row a new version replaces. A row stored with its
 * contribution contributes that value; a row that predates the column, or that was
 * copied without one, contributes what its body says — the rule the full
 * recomputation applies to it.
 */
export function storedMessageCostUsd(
  row:
    | {
        cost_usd: number | null;
        /** The body, present only for a row without a stored contribution. */
        legacy_item_data: string | null;
        item_data_r2_key: string | null;
      }
    | null
    | undefined
): number {
  if (row === null || row === undefined) return 0;
  if (typeof row.cost_usd === 'number') return row.cost_usd;
  if (row.legacy_item_data === null) return 0;
  return storedAssistantMessageCostUsd({
    item_data: row.legacy_item_data,
    item_data_r2_key: row.item_data_r2_key,
  });
}

const ACTIVITY_PERSIST_THROTTLE_MS = 15_000;
export const COST_PERSIST_THROTTLE_MS = 30_000;

/**
 * A close-path comparison of the running total against a recomputation over the
 * stored rows tolerates one microdollar, the smallest unit the persisted column holds.
 */
export const COST_DIVERGENCE_TOLERANCE_USD = 1 / 1_000_000;

/**
 * `ingest_meta` key holding the session's running assistant cost in USD. It is
 * maintained from the message items each batch stores, so the cost persist reads
 * a stored total instead of re-reading the session's message history.
 */
export const RUNNING_ASSISTANT_COST_META_KEY = 'runningAssistantCostUsd';

/** The stored cost column value for a running USD total. */
export function runningAssistantCostMicrodollars(usd: number): number {
  return Math.max(0, Math.round(usd * 1_000_000));
}

export type DecideLivePersistArgs = {
  nowMs: number;
  wroteActivityItem: boolean;
  wroteAssistantMessageItem: boolean;
  idleTransition: boolean;
  /** Candidate activity value (request ingestedAt ?? Date.now()). */
  lastActivityValueMs: number;
  lastActivityPersistedAtMs: number | null;
  lastActivityPersistedValueMs: number | null;
  /** null = not computed this batch (no message upsert, no idle). */
  currentCostMicrodollars: number | null;
  lastCostPersistedAtMs: number | null;
  lastCostPersistedMicrodollars: number | null;
};

/**
 * Pure throttle / monotonic guards for live activity + cost Postgres persists.
 * idleTransition forces a cost persist regardless of the 30s window and message flag.
 */
export function decideLivePersist(args: DecideLivePersistArgs): {
  persistActivity: boolean;
  persistCost: boolean;
} {
  const activityNewer =
    args.lastActivityPersistedValueMs === null ||
    args.lastActivityValueMs > args.lastActivityPersistedValueMs;
  const activityThrottleOk =
    args.lastActivityPersistedAtMs === null ||
    args.nowMs - args.lastActivityPersistedAtMs >= ACTIVITY_PERSIST_THROTTLE_MS;
  const persistActivity = args.wroteActivityItem && activityNewer && activityThrottleOk;

  // Monotonic: only open the gate when cost strictly increased (matches SQL CASE).
  // null last → treat as -1 so any cost ≥ 0 (including 0) can persist once.
  let persistCost = false;
  if (
    args.currentCostMicrodollars !== null &&
    args.currentCostMicrodollars > (args.lastCostPersistedMicrodollars ?? -1)
  ) {
    if (args.idleTransition) {
      persistCost = true;
    } else if (args.wroteAssistantMessageItem) {
      const costThrottleOk =
        args.lastCostPersistedAtMs === null ||
        args.nowMs - args.lastCostPersistedAtMs >= COST_PERSIST_THROTTLE_MS;
      persistCost = costThrottleOk;
    }
  }

  return { persistActivity, persistCost };
}
