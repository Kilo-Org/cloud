/**
 * WebSocket filter parsing and matching for the /stream endpoint.
 *
 * This module provides utilities for:
 * - Parsing query parameters into StreamFilters
 * - Matching stored events against filters for live broadcast
 */

import {
  MAX_EXECUTION_ID_LENGTH,
  MAX_STREAM_FILTER_VALUES,
  STREAM_EVENT_TYPES,
  type StreamExecutionId,
  type StreamFilters,
  type StreamEventType,
  type StoredEvent,
} from './types.js';
import type { SessionId } from '../types/ids.js';

const STREAM_EVENT_TYPE_SET: ReadonlySet<string> = new Set(STREAM_EVENT_TYPES);
const EXECUTION_ID_PATTERN = /^(?:exc|msg)_[A-Za-z0-9_-]{1,60}$/;

/** A /stream query the Worker must refuse before it accepts a WebSocket. */
export class InvalidStreamFiltersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStreamFiltersError';
  }
}

function parseListFilter<T extends string>(
  value: string,
  label: string,
  valid: (item: string) => item is T
): T[] {
  const unique: T[] = [];
  const seen = new Set<string>();
  for (const item of value.split(',')) {
    if (item.length === 0) continue;
    if (!valid(item)) throw new InvalidStreamFiltersError(`Invalid ${label} filter`);
    if (seen.has(item)) continue;
    seen.add(item);
    unique.push(item);
    if (unique.length > MAX_STREAM_FILTER_VALUES)
      throw new InvalidStreamFiltersError(`Too many ${label} filters`);
  }
  return unique;
}

/**
 * Parses the untrusted /stream query once. Invalid or oversized list filters
 * throw `InvalidStreamFiltersError` so the caller can answer 400 before it
 * accepts the socket or reads SQLite.
 */
function parseStreamFilterLists(url: URL): Pick<StreamFilters, 'executionIds' | 'eventTypes'> {
  const lists: Pick<StreamFilters, 'executionIds' | 'eventTypes'> = {};

  const executionIdsParam = url.searchParams.get('executionIds');
  if (executionIdsParam) {
    lists.executionIds = parseListFilter<StreamExecutionId>(
      executionIdsParam,
      'executionIds',
      (item): item is StreamExecutionId =>
        item === item.trim() &&
        item.length <= MAX_EXECUTION_ID_LENGTH &&
        EXECUTION_ID_PATTERN.test(item)
    );
  }

  const eventTypesParam = url.searchParams.get('eventTypes');
  if (eventTypesParam) {
    lists.eventTypes = parseListFilter<StreamEventType>(
      eventTypesParam,
      'eventTypes',
      (item): item is StreamEventType => STREAM_EVENT_TYPE_SET.has(item)
    );
  }

  return lists;
}

export function parseStreamFilters(url: URL, sessionId: SessionId): StreamFilters {
  const filters: StreamFilters = { sessionId };

  const afterCursor = url.searchParams.get('afterCursor');
  if (afterCursor !== null && /^(0|[1-9][0-9]*)$/.test(afterCursor)) {
    const parsed = Number(afterCursor);
    if (Number.isSafeInteger(parsed)) filters.afterCursor = parsed;
  }

  const fromIdParam = url.searchParams.get('fromId');
  if (fromIdParam) {
    const parsed = parseInt(fromIdParam, 10);
    if (!isNaN(parsed)) {
      filters.fromId = parsed;
    }
  }

  Object.assign(filters, parseStreamFilterLists(url));

  filters.startTime = parseTimestamp(url.searchParams.get('startTime'));
  filters.endTime = parseTimestamp(url.searchParams.get('endTime'));
  if (url.searchParams.get('toolDisplay') === 'preview') filters.toolDisplay = 'preview';

  return filters;
}

/**
 * Validates the /stream list filters without building the final filters.
 * Returns the 400 message, or null when the query is acceptable.
 */
export function streamFilterQueryError(url: URL): string | null {
  try {
    parseStreamFilterLists(url);
    return null;
  } catch (error) {
    if (error instanceof InvalidStreamFiltersError) return error.message;
    throw error;
  }
}

/**
 * Parse a timestamp value from query parameter.
 * Supports both integer milliseconds and ISO 8601 format.
 *
 * @param value - The raw query parameter value
 * @returns Unix timestamp in milliseconds, or undefined if invalid
 *
 * @example
 * ```ts
 * parseTimestamp('1705316400000') // → 1705316400000 (integer ms)
 * parseTimestamp('2024-01-15T10:30:00Z') // → 1705316400000 (ISO 8601)
 * parseTimestamp('invalid') // → undefined
 * parseTimestamp(null) // → undefined
 * ```
 */
function parseTimestamp(value: string | null): number | undefined {
  if (!value) return undefined;

  if (/^-?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }

  const date = new Date(value);
  if (!isNaN(date.getTime())) {
    return date.getTime();
  }

  return undefined;
}

/**
 * Check if a stored event matches the given filters.
 *
 * Note: This does NOT check `fromId` - that filter is only used for replay queries.
 * Live events are always newer than the client's cursor.
 *
 * @param event - The stored event to check
 * @param filters - The stream filters to match against
 * @returns true if the event matches all applicable filters
 */
export function matchesFilters(event: StoredEvent, filters: StreamFilters): boolean {
  if (filters.executionIds && filters.executionIds.length > 0) {
    if (!filters.executionIds.includes(event.execution_id as StreamExecutionId)) {
      return false;
    }
  }

  if (filters.eventTypes && filters.eventTypes.length > 0) {
    if (!filters.eventTypes.includes(event.stream_event_type as StreamEventType)) {
      return false;
    }
  }

  if (filters.startTime !== undefined && event.timestamp < filters.startTime) {
    return false;
  }

  if (filters.endTime !== undefined && event.timestamp > filters.endTime) {
    return false;
  }

  return true;
}
