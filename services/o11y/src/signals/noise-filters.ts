/**
 * Pure deterministic noise filters + route normalization (Phase 1.1).
 *
 * Every detector runs on rows that survived this filter, so scanner probes,
 * WAF denials, and synthetic traffic can never open an episode. A row is
 * noise only for an enumerated reason; unknown shapes pass through and let
 * the detector thresholds decide.
 */
import { z } from 'zod';

import { SurfaceSchema } from '@kilocode/app-shared/observability';

// Axiom projects a missing field as `null`, not as an absent key, so every
// optional column the APL templates project accepts `null` and normalizes it
// to `undefined` before detectors see the row.
const nullishString = z
  .string()
  .nullish()
  .transform(value => value ?? undefined);
const nullishBoolean = z
  .boolean()
  .nullish()
  .transform(value => value ?? undefined);
const nullishSurface = SurfaceSchema.nullish().transform(value => value ?? undefined);

export const SignalEventRowSchema = z
  .object({
    route: z.string().min(1),
    method: z.string().min(1),
    status: z.number().int().min(100).max(599),
    actorId: z.string().nullable().optional(),
    timestampMs: z.number().int().nonnegative(),
    surface: nullishSurface.optional(),
    event: nullishString.optional(),
    reason: nullishString.optional(),
    code: nullishString.optional(),
    deploymentId: nullishString.optional(),
    wafAction: nullishString.optional(),
    synthetic: nullishBoolean.optional(),
    botFlagged: nullishBoolean.optional(),
    bouncerFlagged: nullishBoolean.optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
export type SignalEventRow = z.infer<typeof SignalEventRowSchema>;

export const NOISE_REASONS = [
  'waf_denial',
  'not_found_or_method_not_allowed',
  'never_served_2xx',
  'well_known_vercel',
  'bot_or_bouncer',
  'synthetic',
] as const;
export type NoiseReason = (typeof NOISE_REASONS)[number];

export type NoiseVerdict = { noise: false } | { noise: true; reason: NoiseReason };

export type NoiseFilterOptions = {
  /**
   * `METHOD route` keys (see `servedKey`) that returned 2xx at least once in
   * the prior 7 days. When provided, a failure row whose key is absent is a
   * probe against a surface we never served, not a product regression.
   * Detectors that encode prior-worked logic themselves (zero-success,
   * new-refusal) omit this and apply their own gate.
   */
  priorServed2xx?: ReadonlySet<string>;
};

export function servedKey(method: string, normalizedRoute: string): string {
  return `${method.toUpperCase()} ${normalizedRoute}`;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_PATTERN = /^\d+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WORD_SEGMENT_PATTERN = /^[a-z][a-z0-9_.-]{0,31}$/;
const TRPC_PROCEDURE_SEGMENT_PATTERN = /^[a-z][a-zA-Z0-9_.-]{0,47}$/;
const VERSION_SEGMENT_PATTERN = /^v\d{1,3}$/;

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function isUuidLike(value: string): boolean {
  return UUID_PATTERN.test(decodeSegment(value));
}

export function isEmailLike(value: string): boolean {
  return EMAIL_PATTERN.test(decodeSegment(value));
}

/**
 * A segment survives only on an allowlist: a lowercase word-like segment (or,
 * directly after a `trpc` segment, a camelCase procedure name) with no
 * alphanumeric run of 8+ chars mixing letters and digits and no run of 6+
 * digits (dates and numeric identifiers). Version segments (`v1`, `v2`) and
 * `.well-known` always survive.
 */
function isAllowedRouteSegment(segment: string, isTrpcProcedure: boolean): boolean {
  const decoded = decodeSegment(segment);
  if (decoded === '.well-known') return true;
  if (VERSION_SEGMENT_PATTERN.test(decoded)) return true;
  if (/\d{6,}/.test(decoded)) return false;
  const hasMixedRun = decoded
    .split(/[^A-Za-z0-9]+/)
    .some(part => part.length >= 8 && /\d/.test(part) && /[A-Za-z]/.test(part));
  if (hasMixedRun) return false;
  return isTrpcProcedure
    ? TRPC_PROCEDURE_SEGMENT_PATTERN.test(decoded)
    : WORD_SEGMENT_PATTERN.test(decoded);
}

/**
 * Replace a dynamic path segment with a placeholder so raw identifiers never
 * reach a wire payload (`mechanism`, `evidence.route`) or a grouping key:
 * UUIDs and numeric IDs become `[id]`, email-like segments `[email]`, and
 * every other segment that is not on the allowlist above (base64 with
 * `+`/`/`/`=`, dotted JWTs, short or digit-free tokens) becomes `[param]`.
 */
function redactRouteSegment(segment: string, isTrpcProcedure: boolean): string {
  if (segment === '') return segment;
  if (segment === '[id]' || segment === '[email]' || segment === '[param]') return segment;
  if (isTrpcProcedure && segment.includes(',')) {
    return segment
      .split(',')
      .map(part => redactRouteSegment(part, true))
      .join(',');
  }
  if (isEmailLike(segment)) return '[email]';
  if (isUuidLike(segment)) return '[id]';
  if (NUMERIC_ID_PATTERN.test(decodeSegment(segment))) return '[id]';
  return isAllowedRouteSegment(segment, isTrpcProcedure) ? segment : '[param]';
}

/**
 * Strip query/fragment, collapse duplicate slashes, guarantee a leading
 * slash, and redact dynamic path segments (see `redactRouteSegment`).
 */
export function normalizeRoute(rawRoute: string): string {
  const withoutQuery = rawRoute.split('?')[0]?.split('#')[0] ?? '';
  const collapsed = withoutQuery.replace(/\/{2,}/g, '/');
  if (collapsed === '') return '/';
  const withSlash = collapsed.startsWith('/') ? collapsed : `/${collapsed}`;
  const trimmed =
    withSlash.length > 1 && withSlash.endsWith('/') ? withSlash.slice(0, -1) : withSlash;
  const segments = trimmed.split('/');
  return segments
    .map((segment, index) => redactRouteSegment(segment, segments[index - 1] === 'trpc'))
    .join('/');
}

/**
 * Expand a tRPC batch path (`/api/trpc/a,b,c`) into one route per procedure
 * so per-procedure evidence never hides inside a batch. Non-tRPC routes and
 * non-batch routes return a single normalized route.
 */
export function expandTrpcBatch(rawRoute: string): string[] {
  const normalized = normalizeRoute(rawRoute);
  const trpcMarker = '/trpc/';
  const markerIndex = normalized.indexOf(trpcMarker);
  if (markerIndex === -1) return [normalized];
  const prefix = normalized.slice(0, markerIndex + trpcMarker.length);
  const tail = normalized.slice(markerIndex + trpcMarker.length);
  if (!tail.includes(',')) return [normalized];
  return tail
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => `${prefix}${part}`);
}

const WAF_DENY_ACTIONS = new Set([
  'block',
  'deny',
  'denied',
  'challenge',
  'managed_challenge',
  'drop',
]);

function hasSyntheticHeader(headers: Record<string, string> | undefined): boolean {
  if (!headers) return false;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== 'x-kilo-synthetic') continue;
    const normalized = value.trim().toLowerCase();
    return normalized !== '' && normalized !== '0' && normalized !== 'false';
  }
  return false;
}

export function classifyNoise(row: SignalEventRow, options: NoiseFilterOptions = {}): NoiseVerdict {
  const normalizedRoute = normalizeRoute(row.route);

  if (row.synthetic === true || hasSyntheticHeader(row.headers)) {
    return { noise: true, reason: 'synthetic' };
  }
  if (row.wafAction !== undefined && WAF_DENY_ACTIONS.has(row.wafAction.trim().toLowerCase())) {
    return { noise: true, reason: 'waf_denial' };
  }
  if (row.botFlagged === true || row.bouncerFlagged === true) {
    return { noise: true, reason: 'bot_or_bouncer' };
  }
  if (
    normalizedRoute.startsWith('/.well-known/vercel/') ||
    normalizedRoute === '/.well-known/vercel'
  ) {
    return { noise: true, reason: 'well_known_vercel' };
  }
  if (row.status === 404 || row.status === 405) {
    return { noise: true, reason: 'not_found_or_method_not_allowed' };
  }
  if (
    options.priorServed2xx !== undefined &&
    row.status >= 400 &&
    !options.priorServed2xx.has(servedKey(row.method, normalizedRoute))
  ) {
    return { noise: true, reason: 'never_served_2xx' };
  }
  return { noise: false };
}

/**
 * Noise-filter rows and normalize their routes, expanding tRPC batches into
 * one row per procedure. Input rows are never mutated.
 */
export function filterSignalRows(
  rows: readonly SignalEventRow[],
  options: NoiseFilterOptions = {}
): SignalEventRow[] {
  const kept: SignalEventRow[] = [];
  for (const row of rows) {
    // Expand the tRPC batch first and classify each per-procedure row, so
    // the prior-served-2xx check keys on `/api/trpc/<procedure>` routes —
    // the unexpanded batch route never appears in the served set, and one
    // never-served procedure must not sink its served batch-mates.
    for (const route of expandTrpcBatch(row.route)) {
      const expanded: SignalEventRow = { ...row, route, method: row.method.toUpperCase() };
      if (classifyNoise(expanded, options).noise) continue;
      kept.push(expanded);
    }
  }
  return kept;
}

export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export function isFailureStatus(status: number): boolean {
  return status >= 400;
}
