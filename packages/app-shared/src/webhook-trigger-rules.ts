/**
 * Runtime-neutral rules for webhook trigger names, agent modes, and
 * webhook secrets. Web, mobile, and the ingest worker all read
 * these constants and checks instead of restating them.
 */

export const TRIGGER_ID_MAX_LENGTH = 64;
export const TRIGGER_ID_MIN_CREATE_LENGTH = 8;
export const TRIGGER_ID_PATTERN = /^[a-z0-9-]+$/;

/**
 * Reserved trigger IDs that cannot be used by users.
 * These are reserved for routing purposes in the UI.
 */
export const RESERVED_TRIGGER_IDS = [
  'new',
  'edit',
  'delete',
  'requests',
  'settings',
  'api',
  'admin',
] as const;

export type ReservedTriggerId = (typeof RESERVED_TRIGGER_IDS)[number];

export const AGENT_MODE_MAX_LENGTH = 50;
export const AGENT_MODE_PATTERN = /^(?!custom$)[a-z][a-z0-9-]*$/;

// The inbound URL is not secret, so the shared secret is the only barrier
// against a forged delivery.
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

export function isReservedTriggerId(id: string): boolean {
  return (RESERVED_TRIGGER_IDS as readonly string[]).includes(id);
}

/**
 * Why a trigger name is refused, or `null` when it is accepted.
 *
 * A name kept from an existing trigger is validated with `edit`: the server
 * accepts any stored name that matches its current pattern, even one shorter
 * than the creation minimum.
 */
export type TriggerNameProblem = 'required' | 'tooLong' | 'characters' | 'reserved' | 'tooShort';

export function triggerNameProblem(
  name: string,
  mode: 'create' | 'edit'
): TriggerNameProblem | null {
  if (name.length === 0) {
    return 'required';
  }
  if (name.length > TRIGGER_ID_MAX_LENGTH) {
    return 'tooLong';
  }
  if (!TRIGGER_ID_PATTERN.test(name)) {
    return 'characters';
  }
  if (isReservedTriggerId(name)) {
    return 'reserved';
  }
  if (mode === 'create' && name.length < TRIGGER_ID_MIN_CREATE_LENGTH) {
    return 'tooShort';
  }
  return null;
}

/**
 * Transform user input to a valid trigger ID format.
 * - Converts to lowercase
 * - Replaces spaces with hyphens
 * - Removes invalid characters
 */
export function normalizeTriggerId(input: string): string {
  return input
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

export function isValidWebhookTriggerMode(mode: string): boolean {
  return mode.length > 0 && mode.length <= AGENT_MODE_MAX_LENGTH && AGENT_MODE_PATTERN.test(mode);
}

/**
 * Whether an optional webhook secret satisfies the minimum length. A
 * missing or non-string secret is left to the caller's existing requirement
 * checks, so this only refuses a supplied string that is too short once
 * trimmed.
 */
export function meetsWebhookSecretStrength(secret: string | null | undefined): boolean {
  return typeof secret !== 'string' || secret.trim().length >= MIN_WEBHOOK_SECRET_LENGTH;
}

/** The immutable keyset position of one trigger row in the paged list. */
export type WebhookTriggerListCursor = Readonly<{
  /** PostgreSQL's `created_at` text, keeping its full microsecond precision. */
  createdAt: string;
  id: string;
}>;

const LIST_CURSOR_MAX_LENGTH = 256;
const LIST_CURSOR_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const LIST_CURSOR_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isCursorTimestamp(value: string): boolean {
  if (!LIST_CURSOR_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  const iso = value.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return !Number.isNaN(Date.parse(iso));
}

/**
 * Encode `(created_at, id)` into a self-contained list cursor.
 *
 * The cursor carries the keyset values themselves instead of an anchor row id:
 * a later page stays reachable even when the anchor trigger was deleted between
 * page requests, and the timestamp text keeps PostgreSQL's full precision.
 */
export function encodeWebhookTriggerCursor(cursor: WebhookTriggerListCursor): string {
  return `${cursor.createdAt}|${cursor.id}`;
}

/** Decode a list cursor, or `null` when it is malformed. */
export function decodeWebhookTriggerCursor(value: string): WebhookTriggerListCursor | null {
  if (value.length === 0 || value.length > LIST_CURSOR_MAX_LENGTH) {
    return null;
  }
  const separator = value.indexOf('|');
  if (separator <= 0 || separator !== value.lastIndexOf('|')) {
    return null;
  }
  const createdAt = value.slice(0, separator);
  const id = value.slice(separator + 1);
  if (!isCursorTimestamp(createdAt) || !LIST_CURSOR_ID_PATTERN.test(id)) {
    return null;
  }
  return { createdAt, id };
}
