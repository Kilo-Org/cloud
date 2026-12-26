import * as z from 'zod';

/**
 * Canonical `orderBy` wire values shared by the session list/search endpoints
 * and their clients. `activity` is implemented by the v2 endpoints.
 */
export const SESSION_SORT_OPTIONS = ['created_at', 'updated_at', 'activity'] as const;

export type SessionSortBy = (typeof SESSION_SORT_OPTIONS)[number];

export const DEFAULT_SESSION_SORT = 'updated_at' satisfies SessionSortBy;

/** Sort values for session endpoints that do not implement activity ordering. */
export const TIMESTAMP_SESSION_SORT_OPTIONS = [
  'created_at',
  'updated_at',
] as const satisfies readonly SessionSortBy[];

export type TimestampSessionSortBy = (typeof TIMESTAMP_SESSION_SORT_OPTIONS)[number];

export const sessionSortBySchema = z.enum(SESSION_SORT_OPTIONS);

export const timestampSessionSortBySchema = z.enum(TIMESTAMP_SESSION_SORT_OPTIONS);
