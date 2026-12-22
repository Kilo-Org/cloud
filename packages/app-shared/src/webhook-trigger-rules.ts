/**
 * Runtime-neutral rules for webhook trigger names, agent modes, and
 * creator-run webhook secrets. Web, mobile, and the ingest worker all read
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

// Creator-run webhooks act as a person and the inbound URL is not secret, so the
// shared secret is the only barrier against impersonation.
export const MIN_CREATOR_WEBHOOK_SECRET_LENGTH = 16;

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
 * Whether an optional creator-run secret satisfies the minimum length. A
 * missing or non-string secret is left to the caller's existing requirement
 * checks, so this only refuses a supplied string that is too short once
 * trimmed.
 */
export function meetsCreatorWebhookSecretStrength(secret: string | null | undefined): boolean {
  return typeof secret !== 'string' || secret.trim().length >= MIN_CREATOR_WEBHOOK_SECRET_LENGTH;
}
