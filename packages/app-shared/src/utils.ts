export { epochMsToIso, parseTimestamp, timestampMs, timestampToIso } from './timestamps';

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
