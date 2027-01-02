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

/** True when a normalized route is mounted under a tRPC path (`/trpc/`). */
export function isTrpcRoute(normalizedRoute: string): boolean {
  return normalizedRoute.includes('/trpc/');
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_ID_PATTERN = /^\d+$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const WORD_SEGMENT_PATTERN = /^[a-z][a-z0-9_.-]{0,31}$/;
const TRPC_PROCEDURE_PART_PATTERN = /^[a-z][a-zA-Z0-9_]*$/;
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
 * A tRPC procedure segment (`cliSessionsV2.list`,
 * `kiloPass.getAverageMonthlyUsageLast3Months`) survives when every
 * dot-separated part is camelCase: digits may appear as one trailing group
 * of at most 3 (`V2`) and as at most two internal groups of 1-2 digits
 * between letters (`Last3Months`). A digit run of 3+ inside a part, a
 * trailing run over 3, or 6+ digits in total redacts the segment.
 */
function isAllowedTrpcProcedureSegment(decoded: string): boolean {
  if (decoded.length > 64) return false;
  if (decoded.replace(/[^0-9]/g, '').length >= 6) return false;
  const parts = decoded.split('.');
  if (parts.length < 2) return false;
  return parts.every(part => {
    if (!TRPC_PROCEDURE_PART_PATTERN.test(part)) return false;
    const digitRuns = [...part.matchAll(/\d+/g)];
    const internalRuns = digitRuns.filter(run => (run.index ?? 0) + run[0].length < part.length);
    const trailingRun = digitRuns.find(run => (run.index ?? 0) + run[0].length === part.length);
    if (internalRuns.length > 2 || internalRuns.some(run => run[0].length > 2)) return false;
    return trailingRun === undefined || trailingRun[0].length <= 3;
  });
}

/**
 * Long static names (`dispatch-bouncer-credit-event-outbox`) survive up to
 * 64 chars when they are hyphen/underscore-separated lowercase words, each
 * part at most 20 chars and carrying no digits beyond an optional trailing
 * group of at most 2.
 */
function isLongWordSegment(decoded: string): boolean {
  if (decoded.length > 64) return false;
  if (!/^[a-z][a-z0-9_-]*[a-z0-9]$/.test(decoded)) return false;
  return decoded
    .split(/[-_]+/)
    .every(part => part.length >= 1 && part.length <= 20 && /^[a-z]+\d{0,2}$/.test(part));
}

/**
 * A segment survives only on an allowlist: a lowercase word-like segment, a
 * long hyphenated word segment, or (directly after a `trpc` segment) a
 * camelCase procedure name — in all cases with no alphanumeric run of 8+
 * chars mixing letters and digits and no run of 6+ digits (dates and
 * numeric identifiers). Version segments (`v1`, `v2`) and `.well-known`
 * always survive.
 */
function isAllowedRouteSegment(decoded: string, isTrpcProcedure: boolean): boolean {
  if (decoded === '.well-known') return true;
  if (VERSION_SEGMENT_PATTERN.test(decoded)) return true;
  if (/\d{6,}/.test(decoded)) return false;
  // The camelCase procedure rule needs the dotted `router.procedure` shape;
  // a single dotless segment after `trpc` falls through to the normal
  // allowlist below, mixed-run guard included.
  if (isTrpcProcedure && decoded.includes('.')) return isAllowedTrpcProcedureSegment(decoded);
  // Even split across separators, an identifier's digits add up:
  // `acct-123-456-789` redacts while oauth2/openai-v1/s3 stay.
  const totalDigits = decoded.replace(/[^0-9]/g, '').length;
  const digitGroups = decoded.match(/\d+/g)?.length ?? 0;
  if (totalDigits >= 4 || digitGroups >= 3) return false;
  if (isLongWordSegment(decoded)) return true;
  const hasMixedRun = decoded
    .split(/[^A-Za-z0-9]+/)
    .some(part => part.length >= 8 && /\d/.test(part) && /[A-Za-z]/.test(part));
  if (hasMixedRun) return false;
  return WORD_SEGMENT_PATTERN.test(decoded);
}

/** The shape of a registered tRPC procedure name: dotted identifiers, at most 128 characters. */
const TRPC_PROCEDURE_NAME_PATTERN = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)*$/;
export const MAX_TRPC_PROCEDURE_CHARS = 128;
const PLACEHOLDER_SEGMENTS: Readonly<Record<string, true>> = {
  '[id]': true,
  '[email]': true,
  '[param]': true,
  '[procedure]': true,
};

/**
 * A tRPC procedure label is the request path's own text, so it can carry
 * anything a caller puts there. No list of registered procedures exists at
 * build time (the tRPC parity manifest maps REST routes, not every procedure),
 * so a label survives only in a registered name's shape, verbatim (no
 * percent-encoding) and passing the identifier checks; anything else becomes
 * `[procedure]`. Caller-supplied labels are still untrusted: detectors and
 * history writers gate tRPC routes on prior 2xx served history.
 */
function isCanonicalTrpcProcedure(segment: string): boolean {
  if (segment.length > MAX_TRPC_PROCEDURE_CHARS) return false;
  if (!TRPC_PROCEDURE_NAME_PATTERN.test(segment)) return false;
  return isAllowedRouteSegment(segment, true);
}

/**
 * Replace a dynamic path segment with a placeholder so raw identifiers never
 * reach a wire payload (`mechanism`, `evidence.route`) or a grouping key:
 * UUIDs and numeric IDs become `[id]`, email-like segments `[email]`, a tRPC
 * procedure label outside a registered name's shape `[procedure]`, and every
 * other segment that is not on the allowlist above (base64 with `+`/`/`/`=`,
 * dotted JWTs, short or digit-free tokens) becomes `[param]`.
 */
function redactRouteSegment(segment: string, isTrpcProcedure: boolean): string {
  if (segment === '') return segment;
  if (PLACEHOLDER_SEGMENTS[segment] === true) return segment;
  if (isTrpcProcedure) {
    return segment
      .split(',')
      .map(part => (part === '' || isCanonicalTrpcProcedure(part) ? part : '[procedure]'))
      .join(',');
  }
  const decoded = decodeSegment(segment);
  if (EMAIL_PATTERN.test(decoded)) return '[email]';
  if (UUID_PATTERN.test(decoded)) return '[id]';
  if (NUMERIC_ID_PATTERN.test(decoded)) return '[id]';
  return isAllowedRouteSegment(decoded, isTrpcProcedure) ? decoded : '[param]';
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
  const normalized: string[] = [];
  for (const segment of segments) {
    const previous = normalized[normalized.length - 1];
    normalized.push(redactRouteSegment(segment, previous === 'trpc'));
  }
  return normalized.join('/');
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

/** Lowercase WAF actions that deny a request; the live Axiom queries drop the same values. */
export const WAF_DENY_ACTION_VALUES = [
  'block',
  'deny',
  'denied',
  'challenge',
  'managed_challenge',
  'drop',
] as const;
const WAF_DENY_ACTIONS: ReadonlySet<string> = new Set(WAF_DENY_ACTION_VALUES);

/** Statuses that say the route or media type is unsupported for the caller, never a product failure. */
export const NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES = [404, 405, 415] as const;
export const MIXED_TRPC_BATCH_STATUS = 207;
export const SUCCESS_STATUS_MIN = 200;
export const SUCCESS_STATUS_MAX_EXCLUSIVE = 300;
export const FAILURE_STATUS_MIN = 400;

export function isNotFoundOrMethodNotAllowed(status: number): boolean {
  return (NOT_FOUND_OR_METHOD_NOT_ALLOWED_STATUSES as readonly number[]).includes(status);
}

/** Vercel's own `/.well-known/vercel` probes, keyed by a normalized route. */
export function isWellKnownVercelRoute(normalizedRoute: string): boolean {
  return (
    normalizedRoute.startsWith('/.well-known/vercel/') || normalizedRoute === '/.well-known/vercel'
  );
}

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
  if (isWellKnownVercelRoute(normalizedRoute)) {
    return { noise: true, reason: 'well_known_vercel' };
  }
  if (isNotFoundOrMethodNotAllowed(row.status)) {
    return { noise: true, reason: 'not_found_or_method_not_allowed' };
  }
  if (
    options.priorServed2xx !== undefined &&
    isFailureStatus(row.status) &&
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

/** 207 is a tRPC batch with mixed results: it proves no single procedure succeeded. */
export function isSuccessStatus(status: number): boolean {
  return (
    status >= SUCCESS_STATUS_MIN &&
    status < SUCCESS_STATUS_MAX_EXCLUSIVE &&
    status !== MIXED_TRPC_BATCH_STATUS
  );
}

export function isFailureStatus(status: number): boolean {
  return status >= FAILURE_STATUS_MIN;
}
