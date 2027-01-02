import type { SessionDataItem } from '../types/session-sync';
import {
  UNKNOWN_SESSION_PLATFORM,
  normalizeSessionMetricsPlatform,
  type SessionMetricsParams,
  type TerminationReasons,
} from '@kilocode/worker-utils';
import {
  storedAssistantMessageSchema,
  storedCompactionPartSchema,
  storedKiloMetaSchema,
  storedSessionSchema,
  storedToolPartSchema,
  storedUserMessageSchema,
} from './stored-session-items';

const INACTIVITY_TIMEOUT_MS = 5 * 60 * 1000;
// Short delay after session_close to let late-arriving data drain before emitting metrics.
const POST_CLOSE_DRAIN_MS = 5 * 1000;

export { INACTIVITY_TIMEOUT_MS, POST_CLOSE_DRAIN_MS };

export type TerminationReason = (typeof TerminationReasons)[number];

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

export type SessionMetrics = Omit<
  SessionMetricsParams,
  'kiloUserId' | 'sessionId' | 'organizationId' | 'model' | 'ingestVersion'
>;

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
    platform: UNKNOWN_SESSION_PLATFORM,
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

type MetricsSkipCategory =
  | 'malformed_json'
  | 'invalid_kilo_meta'
  | 'invalid_session'
  | 'invalid_user_message'
  | 'invalid_assistant_message'
  | 'invalid_message'
  | 'invalid_tool_part'
  | 'invalid_compaction_part'
  | 'invalid_part';

type MetricsSkipCounts = Partial<Record<MetricsSkipCategory, number>>;

function recordSkip(counts: MetricsSkipCounts, category: MetricsSkipCategory): void {
  counts[category] = (counts[category] ?? 0) + 1;
}

function processKiloMeta(acc: Accumulator, raw: unknown): MetricsSkipCategory | null {
  const parsed = storedKiloMetaSchema.safeParse(raw);
  if (!parsed.success) return 'invalid_kilo_meta';
  if (parsed.data.platform) acc.platform = normalizeSessionMetricsPlatform(parsed.data.platform);
  return null;
}

function processSession(acc: Accumulator, raw: unknown): MetricsSkipCategory | null {
  const parsed = storedSessionSchema.safeParse(raw);
  if (!parsed.success) return 'invalid_session';
  acc.sessionCreatedAt = parsed.data.time.created;
  acc.sessionUpdatedAt = parsed.data.time.updated;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function processMessage(acc: Accumulator, raw: unknown): MetricsSkipCategory | null {
  if (!isRecord(raw)) return 'invalid_message';

  if (raw.role === 'user') {
    const parsed = storedUserMessageSchema.safeParse(raw);
    if (!parsed.success) return 'invalid_user_message';
    acc.totalTurns++;
    const t = parsed.data.time.created;
    if (acc.firstUserMessageCreatedAt === undefined || t < acc.firstUserMessageCreatedAt) {
      acc.firstUserMessageCreatedAt = t;
    }
    return null;
  }

  if (raw.role === 'assistant') {
    const parsed = storedAssistantMessageSchema.safeParse(raw);
    if (!parsed.success) return 'invalid_assistant_message';
    const msg = parsed.data;
    const t = msg.time?.created;
    if (
      t !== undefined &&
      (acc.firstAssistantMessageCreatedAt === undefined || t < acc.firstAssistantMessageCreatedAt)
    ) {
      acc.firstAssistantMessageCreatedAt = t;
    }

    if (msg.tokens) {
      acc.totalTokens.input += nonNegative(msg.tokens.input ?? 0);
      acc.totalTokens.output += nonNegative(msg.tokens.output ?? 0);
      acc.totalTokens.reasoning += nonNegative(msg.tokens.reasoning ?? 0);
      acc.totalTokens.cacheRead += nonNegative(msg.tokens.cache?.read ?? 0);
      acc.totalTokens.cacheWrite += nonNegative(msg.tokens.cache?.write ?? 0);
    }
    if (msg.cost !== undefined) acc.totalCost += clampAssistantCostUsd(msg.cost);

    if (msg.error) {
      acc.totalErrors++;
      acc.errorsByType[msg.error.name] = (acc.errorsByType[msg.error.name] ?? 0) + 1;
    }
    return null;
  }

  return null;
}

const SIGNATURE_TYPE_NULL = 0;
const SIGNATURE_TYPE_UNDEFINED = 1;
const SIGNATURE_TYPE_FALSE = 2;
const SIGNATURE_TYPE_TRUE = 3;
const SIGNATURE_TYPE_NUMBER = 4;
const SIGNATURE_TYPE_STRING = 5;
const SIGNATURE_TYPE_ARRAY = 6;
const SIGNATURE_TYPE_OBJECT = 7;

type SignatureHasher = { h1: number; h2: number };

function mixSignature(hasher: SignatureHasher, value: number): void {
  hasher.h1 = Math.imul(hasher.h1 ^ value, 0x01000193);
  hasher.h2 = Math.imul(hasher.h2 ^ value, 0x85ebca6b);
}

// Tag and length markers use values above the UTF-16 code-unit range so they
// can never collide with string content.
function mixSignatureTag(hasher: SignatureHasher, tag: number): void {
  mixSignature(hasher, 0x10000 + tag);
}

function mixSignatureLength(hasher: SignatureHasher, length: number): void {
  mixSignature(hasher, 0x20000 + (length & 0xffff));
  mixSignature(hasher, 0x30000 + ((length >>> 16) & 0xffff));
}

function mixSignatureText(hasher: SignatureHasher, text: string): void {
  mixSignatureLength(hasher, text.length);
  let h1 = hasher.h1;
  let h2 = hasher.h2;
  const length = text.length;
  const pairedEnd = length & ~1;
  for (let i = 0; i < pairedEnd; i += 2) {
    const code = text.charCodeAt(i);
    const next = text.charCodeAt(i + 1);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ next, 0x85ebca6b);
  }
  if (pairedEnd < length) {
    const code = text.charCodeAt(pairedEnd);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b);
  }
  hasher.h1 = h1;
  hasher.h2 = h2;
}

function mixSignatureValue(hasher: SignatureHasher, value: unknown): void {
  if (value === null) {
    mixSignatureTag(hasher, SIGNATURE_TYPE_NULL);
    return;
  }
  if (value === undefined) {
    mixSignatureTag(hasher, SIGNATURE_TYPE_UNDEFINED);
    return;
  }
  switch (typeof value) {
    case 'boolean':
      mixSignatureTag(hasher, value ? SIGNATURE_TYPE_TRUE : SIGNATURE_TYPE_FALSE);
      return;
    case 'number':
      // Match JSON's number representation: non-finite values serialize as null.
      if (!Number.isFinite(value)) {
        mixSignatureTag(hasher, SIGNATURE_TYPE_NULL);
        return;
      }
      mixSignatureTag(hasher, SIGNATURE_TYPE_NUMBER);
      mixSignatureText(hasher, String(value));
      return;
    case 'string':
      mixSignatureTag(hasher, SIGNATURE_TYPE_STRING);
      mixSignatureText(hasher, value);
      return;
    case 'object': {
      if (Array.isArray(value)) {
        mixSignatureTag(hasher, SIGNATURE_TYPE_ARRAY);
        mixSignatureLength(hasher, value.length);
        for (const item of value) mixSignatureValue(hasher, item);
        return;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      mixSignatureTag(hasher, SIGNATURE_TYPE_OBJECT);
      mixSignatureLength(hasher, keys.length);
      for (const key of keys) {
        mixSignatureText(hasher, key);
        mixSignatureValue(hasher, record[key]);
      }
      return;
    }
    default:
      mixSignatureTag(hasher, SIGNATURE_TYPE_UNDEFINED);
  }
}

/**
 * Fixed-size deterministic digest of a tool name and its input, used to
 * aggregate identical stuck-tool calls without serializing or retaining the
 * full input payload.
 */
export function toolCallSignature(tool: string, input: unknown): string {
  const hasher: SignatureHasher = { h1: 0x811c9dc5, h2: 0x9e3779b9 };
  mixSignatureTag(hasher, SIGNATURE_TYPE_STRING);
  mixSignatureText(hasher, tool);
  mixSignatureValue(hasher, input ?? {});
  const h1 = (hasher.h1 >>> 0).toString(16).padStart(8, '0');
  const h2 = (hasher.h2 >>> 0).toString(16).padStart(8, '0');
  return `${h1}${h2}`;
}

function processPart(acc: Accumulator, raw: unknown): MetricsSkipCategory | null {
  if (!isRecord(raw)) return 'invalid_part';

  switch (raw.type) {
    case 'step-finish': {
      acc.totalSteps++;
      break;
    }
    case 'tool': {
      const parsed = storedToolPartSchema.safeParse(raw);
      if (!parsed.success) return 'invalid_tool_part';
      const { tool, state } = parsed.data;

      acc.toolCallsByType[tool] = (acc.toolCallsByType[tool] ?? 0) + 1;

      if (state.status === 'error') {
        acc.toolErrorsByType[tool] = (acc.toolErrorsByType[tool] ?? 0) + 1;
        acc.totalErrors++;
      }

      if (state.status === 'completed' || state.status === 'error') {
        const sig = toolCallSignature(tool, state.input);
        acc.toolCallSignatures.set(sig, (acc.toolCallSignatures.get(sig) ?? 0) + 1);
      }
      break;
    }
    case 'compaction': {
      const parsed = storedCompactionPartSchema.safeParse(raw);
      if (!parsed.success) return 'invalid_compaction_part';
      acc.compactionCount++;
      if (parsed.data.auto) acc.autoCompactionCount++;
      break;
    }
  }
  return null;
}

/**
 * Compute aggregate session metrics from ingested items.
 * Each row's item_data is parsed with Zod — malformed and schema-invalid rows are skipped and
 * reported once per aggregation through a bounded structured warning.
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
  const skipCounts: MetricsSkipCounts = {};
  let skippedTotal = 0;

  const recordCategory = (category: MetricsSkipCategory | null) => {
    if (!category) return;
    recordSkip(skipCounts, category);
    skippedTotal++;
  };

  for (const row of items) {
    let raw: unknown;
    try {
      raw = JSON.parse(row.item_data);
    } catch {
      recordCategory('malformed_json');
      continue;
    }

    switch (row.item_type) {
      case 'kilo_meta':
        recordCategory(processKiloMeta(acc, raw));
        break;
      case 'session':
        recordCategory(processSession(acc, raw));
        break;
      case 'message':
        recordCategory(processMessage(acc, raw));
        break;
      case 'part':
        recordCategory(processPart(acc, raw));
        break;
    }
  }

  if (skippedTotal > 0) {
    console.warn('computeSessionMetrics skipped invalid session metric rows', {
      skippedRows: skippedTotal,
      skippedByCategory: skipCounts,
    });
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
  const parsed = storedAssistantMessageSchema.safeParse(data);
  return parsed.success && parsed.data.cost !== undefined
    ? clampAssistantCostUsd(parsed.data.cost)
    : 0;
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

/**
 * Why a session that demonstrably did work still has no persisted activity
 * time, or null when nothing is wrong. Work is a cost persist (the session
 * recorded paid messages) or a completed turn with stored message/part items.
 * Activity counts as written when this batch writes it, an earlier batch's
 * write is in flight, or an earlier one already landed. Cloned sessions
 * inherit copied items without local activity metadata and stay silent.
 */
export function missingActivityReason(args: {
  decision: { persistActivity: boolean; persistCost: boolean };
  /** The cost this batch persists, when the cost window computed one. */
  currentCostMicrodollars: number | null;
  lastActivityPersistedValueMs: number | null;
  /** True while an earlier batch's activity persist is still in flight to Postgres. */
  activityPersistInFlight: boolean;
  /** True for sessions seeded via clone without local activity tracking. */
  isClonedSession: boolean;
  /** True when at least one message or part item has been stored for this session. */
  hasStoredActivityItem: boolean;
  idleTransition: boolean;
  hadPriorStatus: boolean;
}): 'cost_without_activity' | 'turn_without_activity' | null {
  if (
    args.decision.persistActivity ||
    args.lastActivityPersistedValueMs !== null ||
    args.activityPersistInFlight ||
    args.isClonedSession
  ) {
    return null;
  }
  if (
    args.decision.persistCost &&
    args.currentCostMicrodollars !== null &&
    args.currentCostMicrodollars > 0
  ) {
    return 'cost_without_activity';
  }
  if (args.idleTransition && args.hadPriorStatus && args.hasStoredActivityItem) {
    return 'turn_without_activity';
  }
  return null;
}
