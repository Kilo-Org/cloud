/**
 * Parse a backend date or timestamp string, or an epoch-millisecond timestamp,
 * into a Date.
 *
 * Hermes (React Native) cannot reliably parse PostgreSQL timestamps
 * ("2026-03-16 15:21:40.957+00") or date-only strings ("2026-09-26") with
 * `new Date()`, so all shared code must go through this helper. Missing values
 * produce an invalid Date; renderers must omit their timestamp label.
 *
 * A date-only string is a calendar date, not an instant: it becomes local
 * midnight, so formatting the result in the device timezone renders that same
 * day in every timezone. A surface that must render a date-only value in UTC
 * formats the calendar components directly (mobile: `formatCalendarDate`).
 */
export function parseTimestamp(value: string | number | null | undefined): Date {
  if (typeof value === 'number') {
    return new Date(value);
  }
  if (typeof value !== 'string' || value.length === 0) {
    return new Date(Number.NaN);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    // The multi-argument constructor maps years 0-99 to 1900-1999, so set the
    // full year explicitly to keep the backend's four-digit year.
    const date = new Date(0);
    date.setFullYear(year, month - 1, day);
    date.setHours(0, 0, 0, 0);
    // The Date constructor rolls a non-existent day into the next month. Keep
    // such input unusable, as the ISO parse did, so callers that check for an
    // invalid Date still take their fallback.
    if (date.getMonth() !== month - 1 || date.getDate() !== day) {
      return new Date(Number.NaN);
    }
    return date;
  }
  // PostgreSQL: "2026-03-16 15:21:40.957+00" → need "T" separator and full tz offset "+00:00"
  const iso = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return new Date(iso);
}

/**
 * Epoch milliseconds of one backend time, or null when it is missing or does not
 * parse.
 *
 * Every comparison, sort, and duration in the shared surface code reads an
 * instant through this helper, so they all interpret a timestamp the same way.
 * A row whose time does not parse yields null and its caller takes its own
 * fallback — skipped in an aggregation, ranked last in a sort — rather than
 * being read as now, which would understate a wait or invent activity.
 */
export function timestampMs(value: string | null | undefined): number | null {
  const at = parseTimestamp(value).getTime();
  return Number.isFinite(at) ? at : null;
}

/**
 * ISO 8601 form of one epoch-millisecond instant.
 *
 * The one conversion from a stored instant already read as milliseconds (for
 * example a `timestampMs` result) to the ISO string the payloads carry, so the
 * precision and format of every published time come from one place.
 */
export function epochMsToIso(at: number): string {
  return new Date(at).toISOString();
}

/**
 * ISO 8601 form of one backend time, or null when it is missing or does not
 * parse.
 *
 * The one conversion from a stored time to the ISO string the widget, push and
 * session-card payloads carry, so a value that does not parse is absent in the
 * same way on every surface instead of each caller inventing its own fallback.
 */
export function timestampToIso(value: string | null | undefined): string | null {
  const at = timestampMs(value);
  return at === null ? null : epochMsToIso(at);
}

export function firstNonEmpty(...values: (string | null | undefined)[]): string {
  for (const value of values) {
    if (value) {
      return value;
    }
  }
  return '';
}

export const MICRODOLLARS_PER_DOLLAR = 1_000_000;

export function toMicrodollars(amount: number): number {
  return Math.round(amount * MICRODOLLARS_PER_DOLLAR);
}

export function fromMicrodollars(microdollars: number): number {
  return microdollars / MICRODOLLARS_PER_DOLLAR;
}

// Every currency, USD included, is memoized by its uppercase code, so one
// construction site owns the en-US currency presentation. Construction is
// deferred to the first call: mobile bundles import this module before their
// Intl polyfill warm-up, and the native Intl that exists at import time must
// not own the cached formatter.
const currencyNumberFormats = new Map<string, Intl.NumberFormat>();

function currencyNumberFormat(currency: string): Intl.NumberFormat {
  const code = currency.toUpperCase();
  const cached = currencyNumberFormats.get(code);
  if (cached) {
    return cached;
  }
  const format = new Intl.NumberFormat('en-US', { style: 'currency', currency: code });
  currencyNumberFormats.set(code, format);
  return format;
}

export function formatDollars(amount: number): string {
  // One owner of the en-US USD presentation: Intl derives USD's 2 minor-unit
  // digits by default, so cents in, dollars out, same string.
  return formatCents(amount * 100);
}

export function formatCents(amount: number, currency: string = 'USD') {
  return currencyNumberFormat(currency).format(amount / 100);
}

export {
  normalizeRemoteMcpUrl,
  RemoteMcpUrlError,
  sameRemoteMcpEndpoint,
  type RemoteMcpUrlProblem,
} from './remote-mcp-url';

export {
  AGENT_MODE_MAX_LENGTH,
  AGENT_MODE_PATTERN,
  MIN_WEBHOOK_SECRET_LENGTH,
  RESERVED_TRIGGER_IDS,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_MIN_CREATE_LENGTH,
  TRIGGER_ID_PATTERN,
  decodeWebhookTriggerCursor,
  encodeWebhookTriggerCursor,
  isReservedTriggerId,
  isValidWebhookTriggerMode,
  meetsWebhookSecretStrength,
  normalizeTriggerId,
  triggerNameProblem,
  type ReservedTriggerId,
  type TriggerNameProblem,
  type WebhookTriggerListCursor,
} from './webhook-trigger-rules';

export {
  isIpAddress,
  isPrivateHostname,
  isPublicIp,
  PRIVATE_HOSTNAME_SUFFIXES,
} from './ip-address';

export {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
} from './todo-limits';

export {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  orgScopeOptions,
  orgSelectionToken,
  orgUsageScopeForSelection,
  personalScopeChoices,
  personalSelectionToken,
  personalUsageScopeForSelection,
  resolveOrgUsageScope,
  resolvePersonalScopeSelection,
  scopeIncludesUserDimension,
  singleOrgIdForUserLabels,
  usageScopeCoverageInput,
  usageScopeQueryInput,
  type AllOrganizationsUsageScope,
  type OrganizationUsageScope,
  type PersonalUsageScope,
  type ResolveOrgUsageScopeOptions,
  type SingleOrganizationUsageScope,
  type UsageScope,
  type UsageScopeChoice,
  type UsageScopeCoverageInput,
  type UsageScopeOrganization,
  type UsageScopeQueryInput,
} from './usage-scope';

export {
  EMPTY_USAGE_FILTERS,
  USAGE_DIMENSION_FILTER_FIELDS,
  USAGE_FILTER_KEYS,
  USAGE_UI_DIMENSIONS,
  createEmptyUsageFilters,
  pickUsageFiltersInput,
  usageFilterKeyFor,
  type UsageFilterDirection,
  type UsageFilterKey,
  type UsageFilters,
  type UsageFiltersInput,
  type UsageUiDimension,
} from './usage-filters';
