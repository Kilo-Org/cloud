import { sql, type SQL } from 'drizzle-orm';
import { github_branch_pull_requests } from '@kilocode/db/schema';

/**
 * Canonical stack membership for a cached GitHub pull request.
 *
 * Stack fields are either complete ({number, position, size} with positive
 * integers, 1-based bottom-to-top position and position <= size) or explicitly
 * absent. Partially populated or inconsistent metadata is ignored rather than
 * written, so the three columns can never drift apart.
 */
export type PrStackMembership = {
  number: number;
  position: number;
  size: number;
};

export type PrStackObservation =
  | { kind: 'membership'; membership: PrStackMembership; observedAt: string | null }
  | { kind: 'absent'; observedAt: string | null }
  | { kind: 'invalid' };

export type RawPrStackMetadata =
  | {
      number?: number | null;
      position?: number | null;
      size?: number | null;
    }
  | null
  | undefined;

export type PrStackColumnValues = {
  stack_number: number | null;
  stack_position: number | null;
  stack_size: number | null;
  stack_updated_at: string | null;
};

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function normalizeObservedAt(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function normalizePrStackObservation(
  raw: RawPrStackMetadata,
  observedAt: string | null | undefined
): PrStackObservation {
  const at = normalizeObservedAt(observedAt);
  const number = raw?.number ?? null;
  const position = raw?.position ?? null;
  const size = raw?.size ?? null;
  if (number === null && position === null && size === null) {
    return { kind: 'absent', observedAt: at };
  }
  if (
    !positiveInteger(number) ||
    !positiveInteger(position) ||
    !positiveInteger(size) ||
    position > size
  ) {
    return { kind: 'invalid' };
  }
  return { kind: 'membership', membership: { number, position, size }, observedAt: at };
}

/**
 * Values for a fresh insert. Invalid observations insert an empty stack tuple
 * with no timestamp, so the next valid observation still wins.
 */
export function prStackInsertValues(observation: PrStackObservation): PrStackColumnValues {
  const observedAt = observation.kind === 'invalid' ? null : observation.observedAt;
  if (observation.kind === 'membership') {
    return {
      stack_number: observation.membership.number,
      stack_position: observation.membership.position,
      stack_size: observation.membership.size,
      stack_updated_at: observedAt,
    };
  }
  return {
    stack_number: null,
    stack_position: null,
    stack_size: null,
    stack_updated_at: observedAt,
  };
}

/**
 * ON CONFLICT DO UPDATE set expressions for the stack columns. An incoming
 * observation older than the cached stack_updated_at leaves all four columns
 * untouched. A null cached timestamp accepts the next valid observation.
 */
export function prStackConflictSet(observation: PrStackObservation): {
  stack_number: SQL;
  stack_position: SQL;
  stack_size: SQL;
  stack_updated_at: SQL;
} {
  const table = github_branch_pull_requests;
  if (observation.kind === 'invalid') {
    return {
      stack_number: sql`${table.stack_number}`,
      stack_position: sql`${table.stack_position}`,
      stack_size: sql`${table.stack_size}`,
      stack_updated_at: sql`${table.stack_updated_at}`,
    };
  }
  const guard = sql`(${table.stack_updated_at} IS NULL OR (excluded.stack_updated_at IS NOT NULL AND excluded.stack_updated_at >= ${table.stack_updated_at}))`;
  return {
    stack_number: sql`CASE WHEN ${guard} THEN excluded.stack_number ELSE ${table.stack_number} END`,
    stack_position: sql`CASE WHEN ${guard} THEN excluded.stack_position ELSE ${table.stack_position} END`,
    stack_size: sql`CASE WHEN ${guard} THEN excluded.stack_size ELSE ${table.stack_size} END`,
    stack_updated_at: sql`CASE WHEN ${guard} THEN excluded.stack_updated_at ELSE ${table.stack_updated_at} END`,
  };
}

/**
 * Direct-update values and ordering guard for a single cache row. Returns null
 * for invalid observations so callers skip the stack write entirely.
 */
export function prStackRowUpdate(observation: PrStackObservation): {
  values: PrStackColumnValues;
  guard: SQL;
} | null {
  if (observation.kind === 'invalid') return null;
  const table = github_branch_pull_requests;
  const guard =
    observation.observedAt === null
      ? sql`${table.stack_updated_at} IS NULL`
      : sql`(${table.stack_updated_at} IS NULL OR CAST(${observation.observedAt} AS timestamptz) >= ${table.stack_updated_at})`;
  return {
    values: prStackInsertValues(observation),
    guard,
  };
}
