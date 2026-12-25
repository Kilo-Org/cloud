import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { github_branch_pull_requests } from '@kilocode/db/schema';

/**
 * Raw GitHub stack metadata. GitHub may report a stack either as scalar
 * `number`/`position`/`size` fields or with a `pull_requests` array describing
 * every member (bottom-to-top).
 */
export type StackMetadataInput =
  | {
      number?: unknown;
      position?: unknown;
      size?: unknown;
      pull_requests?: unknown;
    }
  | null
  | undefined;

export type NormalizedPrStack = {
  number: number | null;
  position: number | null;
  size: number | null;
};

const MAX_POSTGRES_INTEGER = 2_147_483_647;

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= MAX_POSTGRES_INTEGER
    ? value
    : null;
}

function pullRequestNumberFromEntry(entry: unknown): number | null {
  const direct = positiveInteger(entry);
  if (direct !== null) return direct;
  if (typeof entry !== 'object' || entry === null) return null;
  const record = entry as Record<string, unknown>;
  const number = positiveInteger(record.number) ?? positiveInteger(record.pr_number);
  if (number !== null) return number;
  if (typeof record.pull_request === 'object' && record.pull_request !== null) {
    return positiveInteger((record.pull_request as Record<string, unknown>).number);
  }
  return null;
}

/**
 * Canonical stack normalization shared by every writer of the PR stack cache
 * columns. When `pull_requests` is present it is the source of truth for both
 * the stack size (array length) and this PR's 1-based position; any scalar
 * `size`/`position` fields are ignored. Unnumbered or invalid stacks collapse
 * to empty metadata so position/size are never stored without a stack number.
 */
export function normalizeStackMetadata(
  stack: StackMetadataInput,
  prNumber?: number | null
): NormalizedPrStack {
  if (typeof stack !== 'object' || stack === null || Array.isArray(stack)) {
    return { number: null, position: null, size: null };
  }
  const record = stack as Record<string, unknown>;
  const number = positiveInteger(record.number);
  if (number === null) return { number: null, position: null, size: null };

  if (Array.isArray(record.pull_requests)) {
    const size = record.pull_requests.length > 0 ? record.pull_requests.length : null;
    const target = positiveInteger(prNumber);
    const index =
      target === null
        ? -1
        : record.pull_requests.findIndex(entry => pullRequestNumberFromEntry(entry) === target);
    return {
      number,
      position: index >= 0 ? index + 1 : null,
      size,
    };
  }

  const position = positiveInteger(record.position);
  const size = positiveInteger(record.size);
  return {
    number,
    position: position !== null && size !== null && position > size ? null : position,
    size,
  };
}

export function normalizeStackObservedAt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  return new Date(milliseconds).toISOString();
}

export function attachStackObservedAt<T extends object>(
  observations: T,
  observedAt: string | null
): T {
  if (observedAt === null) return observations;
  return { ...observations, stackObservedAt: observedAt };
}

export type StackCacheIncomingExpressions = {
  number: SQL;
  position: SQL;
  size: SQL;
  baseRef: SQL;
  observations: SQL;
};

export type StackCacheConflictSet = {
  applies: SQL;
  stack_number: SQL;
  stack_position: SQL;
  stack_size: SQL;
  pr_base_ref: SQL;
  pr_observations: SQL;
};

/**
 * Build the stack-column conflict/update assignment with a single ordering
 * guard keyed on `pr_observations.stackObservedAt`.
 *
 * - Comparisons use whole-second resolution: GitHub timestamps are second
 *   precision, while older cached rows may carry local millisecond stamps.
 * - A non-empty stack may replace the cached stack at or below the stored
 *   observation time (same-second stacked deliveries are accepted).
 * - Clearing a stack requires a strictly newer observation, or a same-second
 *   edited delivery whose base ref actually changed (a retarget/unstack).
 * - Unstamped deliveries only apply to rows that have no stored watermark, so
 *   an unstamped omitting delivery cannot erase a newer stack link.
 *
 * When the guard rejects an incoming delivery the stored stack columns,
 * `pr_base_ref`, and `stackObservedAt` watermark are preserved while any
 * unrelated observations in `incoming.observations` still land.
 */
export function buildStackCacheConflictSet(args: {
  stack: NormalizedPrStack;
  observedAt: string | null;
  incoming: StackCacheIncomingExpressions;
}): StackCacheConflictSet {
  const existingObservations = github_branch_pull_requests.pr_observations;
  const existingObject = sql`coalesce(${existingObservations}, '{}'::jsonb)`;
  const incomingObject = sql`coalesce(${args.incoming.observations}, '{}'::jsonb)`;
  const existingBaseRef = github_branch_pull_requests.pr_base_ref;
  const storedObservedAt = sql`(${existingObject}->>'stackObservedAt')::timestamptz`;
  const storedSecond = sql`floor(extract(epoch from ${storedObservedAt}))`;
  const hasStack = args.stack.number !== null;

  let applies: SQL;
  if (args.observedAt === null) {
    applies = sql`${existingObservations}->>'stackObservedAt' IS NULL`;
  } else {
    const incomingObservedAt = sql`${args.observedAt}::timestamptz`;
    const incomingSecond = sql`floor(extract(epoch from ${incomingObservedAt}))`;
    applies = hasStack
      ? sql`(
          ${existingObservations}->>'stackObservedAt' IS NULL
          OR ${incomingSecond} >= ${storedSecond}
        )`
      : sql`(
          ${existingObservations}->>'stackObservedAt' IS NULL
          OR ${incomingSecond} > ${storedSecond}
          OR (
            ${incomingSecond} = ${storedSecond}
            AND ${existingBaseRef} IS DISTINCT FROM ${args.incoming.baseRef}
          )
        )`;
  }

  const guarded = (stored: SQLWrapper, incoming: SQL): SQL =>
    sql`CASE WHEN ${applies} THEN ${incoming} ELSE ${stored} END`;

  const withStoredWatermark = sql`CASE
    WHEN jsonb_exists(${existingObject}, 'stackObservedAt')
      THEN jsonb_set(${incomingObject}, '{stackObservedAt}', ${existingObject}->'stackObservedAt', true)
    ELSE ${incomingObject} - 'stackObservedAt'
  END`;

  const observationsWhenApplied =
    args.observedAt === null
      ? sql`${incomingObject} - 'stackObservedAt'`
      : sql`jsonb_set(${incomingObject}, '{stackObservedAt}', to_jsonb(${args.observedAt}::text), true)`;

  return {
    applies,
    stack_number: guarded(github_branch_pull_requests.stack_number, args.incoming.number),
    stack_position: guarded(github_branch_pull_requests.stack_position, args.incoming.position),
    stack_size: guarded(github_branch_pull_requests.stack_size, args.incoming.size),
    pr_base_ref: guarded(existingBaseRef, args.incoming.baseRef),
    pr_observations: sql`CASE WHEN ${applies} THEN ${observationsWhenApplied} ELSE ${withStoredWatermark} END`,
  };
}
