import { microdollar_usage_view } from '@kilocode/db/schema';
import { and, eq, gte, lt, lte, sql, type SQL } from 'drizzle-orm';
import { parseTimeWindow, timeWindowToInterval } from './timeWindow';

/**
 * Filters shared by the raw and grouped heuristic-analysis routes. They are applied in
 * SQL so an admin can narrow a user's history (a session, a dispute window, a model, the
 * costly outliers) before any rows are loaded.
 */
export type UsageFilters = {
  /** Explicit start, inclusive. Takes precedence over the relative time window. */
  from: Date | null;
  /** Explicit end, exclusive. */
  to: Date | null;
  /** Relative window ("7 days"), used only when neither `from` nor `to` is given. */
  interval: string | null;
  model: string | null;
  sessionId: string | null;
  /** Inclusive cost floor, in microdollars. */
  minCost: number | null;
  /** Inclusive cost ceiling, in microdollars. */
  maxCost: number | null;
};

export type ParseFiltersResult = { ok: true; filters: UsageFilters } | { ok: false; error: string };

function parseDate(value: string | null): Date | null | 'invalid' {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'invalid' : date;
}

function parseDollars(value: string | null): number | null | 'invalid' {
  if (value == null || value.trim() === '') return null;
  const dollars = Number(value);
  if (!Number.isFinite(dollars) || dollars < 0) return 'invalid';
  return Math.round(dollars * 1_000_000);
}

function trimmed(value: string | null): string | null {
  const text = value?.trim();
  return text ? text : null;
}

export function parseUsageFilters(searchParams: URLSearchParams): ParseFiltersResult {
  const from = parseDate(searchParams.get('from'));
  const to = parseDate(searchParams.get('to'));
  if (from === 'invalid' || to === 'invalid') {
    return { ok: false, error: 'from and to must be ISO 8601 dates' };
  }
  if (from && to && from >= to) {
    return { ok: false, error: 'from must be before to' };
  }

  const minCost = parseDollars(searchParams.get('minCost'));
  const maxCost = parseDollars(searchParams.get('maxCost'));
  if (minCost === 'invalid' || maxCost === 'invalid') {
    return { ok: false, error: 'minCost and maxCost must be non-negative dollar amounts' };
  }
  if (minCost != null && maxCost != null && minCost > maxCost) {
    return { ok: false, error: 'minCost must not exceed maxCost' };
  }

  const hasExplicitRange = from != null || to != null;
  return {
    ok: true,
    filters: {
      from,
      to,
      interval: hasExplicitRange
        ? null
        : timeWindowToInterval(parseTimeWindow(searchParams.get('since'))),
      model: trimmed(searchParams.get('model')),
      sessionId: trimmed(searchParams.get('sessionId')),
      minCost,
      maxCost,
    },
  };
}

export function usageFilterConditions(userId: string, filters: UsageFilters): SQL {
  const view = microdollar_usage_view;
  const conditions: SQL[] = [eq(view.kilo_user_id, userId)];
  if (filters.from) conditions.push(gte(view.created_at, filters.from.toISOString()));
  if (filters.to) conditions.push(lt(view.created_at, filters.to.toISOString()));
  if (filters.interval) {
    conditions.push(
      gte(view.created_at, sql`NOW() - ${sql.raw(`INTERVAL '${filters.interval}'`)}`)
    );
  }
  if (filters.model) conditions.push(eq(view.model, filters.model));
  if (filters.sessionId) conditions.push(eq(view.session_id, filters.sessionId));
  if (filters.minCost != null) conditions.push(gte(view.cost, filters.minCost));
  if (filters.maxCost != null) conditions.push(lte(view.cost, filters.maxCost));
  return and(...conditions) ?? conditions[0];
}
