/**
 * Pure view-model helpers for the profile Environment variables screen.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-variables-model.test.ts`. The screen owns rendering and
 * network calls; this module owns the masked/visible row shape, the client-side
 * validation that runs before a `setVar`, and the local list update a saved
 * edit applies.
 */

import { isReservedEnvironmentKey } from '@kilocode/app-shared/agent-profile';

import {
  cleanVariableKey,
  isReservedVariableKey,
  VARIABLE_KEY_MAX_LENGTH,
} from '@/lib/agent-profile-forms';

/** The fields of a variable the screen reads. Structural, so a test needs no tRPC type. */
export type ProfileVarSource = Readonly<{
  key: string;
  value: string;
  isSecret: boolean;
  /** `network` marks a network secret. It is not an environment variable, so it has no row. */
  delivery?: 'env' | 'network';
  /** The domains a network secret may be sent to. Present only for network delivery rows. */
  allowedHosts?: readonly string[] | null;
}>;

/** One environment-variable row as the screen renders it. */
export type VariableRow = Readonly<{
  key: string;
  /** The value the server returned. A secret arrives already masked as `***`. */
  value: string;
  isSecret: boolean;
  /** What the row shows while hidden: a dot run for a secret, the value otherwise. */
  maskedValue: string;
}>;

/** The dot run a hidden secret renders instead of its value. */
export const SECRET_MASK = '••••••';

/**
 * Render rows from the profile's variables. A secret is masked by default: the
 * server only ever sends `***` for one, so a row the user just saved — whose
 * value is still local — is the only place a secret value can be revealed.
 * Network secrets are left out: commands never read their value, and saving one
 * as an environment variable is refused by the server.
 */
export function variableRows(vars: readonly ProfileVarSource[]): VariableRow[] {
  return vars
    .filter(v => v.delivery !== 'network')
    .map(v => ({
      key: v.key,
      value: v.value,
      isSecret: v.isSecret,
      maskedValue: v.isSecret ? SECRET_MASK : v.value,
    }));
}

/** One network-secret row as the screen renders it. A network secret is always masked. */
export type NetworkSecretRow = Readonly<{
  key: string;
  /** What the row shows in place of the stored value. */
  maskedValue: string;
  allowedHosts: readonly string[];
}>;

/** The bounds the server enforces for a profile network secret. */
export const NETWORK_SECRET_LIMITS = {
  MAX_SECRETS: 20,
  MAX_HOSTS: 10,
  MAX_KEY_LENGTH: 128,
  MAX_VALUE_LENGTH: 8192,
  MAX_HOST_LENGTH: 253,
} as const;

const MANAGED_SCM_KEYS = new Set([
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
]);

const FORBIDDEN_NETWORK_SECRET_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'uploads.github.com',
  'bitbucket.org',
  'api.bitbucket.org',
  'gitlab.com',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data.ec2.internal',
]);

const BLOCKED_NETWORK_SECRET_DOMAINS = [
  'kilo.ai',
  'kilocode.ai',
  'kiloapps.io',
  'kilosessions.ai',
  'localhost',
  'local',
  'internal',
  'home.arpa',
] as const;

/**
 * Render the profile's network-delivery secrets. The value is intentionally
 * absent from the row: the server returns `***`, and the screen never shows a
 * stored network secret in plaintext.
 */
export function networkSecretRows(vars: readonly ProfileVarSource[]): NetworkSecretRow[] {
  return vars
    .filter(v => v.delivery === 'network')
    .map(v => ({ key: v.key, maskedValue: SECRET_MASK, allowedHosts: v.allowedHosts ?? [] }));
}

/** Normalize one typed host the same way the server's domain schema does. */
function normalizeNetworkSecretHost(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, '');
}

/** Split an allowed-domains field into the sorted, unique host list the server stores. */
export function parseNetworkSecretHosts(typed: string): string[] {
  const hosts = typed
    .split(/[\s,]+/)
    .map(host => normalizeNetworkSecretHost(host))
    .filter(host => host.length > 0);
  return [...new Set(hosts)].sort();
}

function isValidNetworkSecretHost(host: string): boolean {
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) {
    return false;
  }
  if (labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return false;
  }
  try {
    if (new URL(`https://${host}`).hostname !== host) {
      return false;
    }
  } catch {
    return false;
  }
  return !/^\d+\.\d+\.\d+\.\d+$/.test(host);
}

function isForbiddenNetworkSecretHost(host: string): boolean {
  if (FORBIDDEN_NETWORK_SECRET_HOSTS.has(host)) {
    return true;
  }
  return BLOCKED_NETWORK_SECRET_DOMAINS.some(
    domain => host === domain || host.endsWith(`.${domain}`)
  );
}

export type NetworkSecretInputError =
  | 'key-empty'
  | 'key-too-long'
  | 'key-invalid'
  | 'key-reserved'
  | 'key-scm'
  | 'duplicate'
  | 'value-empty'
  | 'value-too-long'
  | 'value-invalid-chars'
  | 'hosts-empty'
  | 'hosts-too-many'
  | 'host-too-long'
  | 'host-invalid'
  | 'host-forbidden';

/**
 * Validate a network secret before a save. Mirrors the server's key, value,
 * host and SCM rules without importing the Worker package. `takenKeys` includes
 * both environment variables and network secrets because the server stores
 * them in one `(profile_id, key)` namespace; a replace keeps its existing key.
 */
export function validateNetworkSecretInput(
  input: Readonly<{ key: string; value: string; allowedHosts: readonly string[] }>,
  takenKeys: readonly string[] = [],
  options: Readonly<{ replacing?: boolean }> = {}
): NetworkSecretInputError | null {
  const key = input.key.trim();
  if (key.length === 0) {
    return 'key-empty';
  }
  if (key.length > NETWORK_SECRET_LIMITS.MAX_KEY_LENGTH) {
    return 'key-too-long';
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return 'key-invalid';
  }
  if (isReservedEnvironmentKey(key)) {
    return 'key-reserved';
  }
  if (MANAGED_SCM_KEYS.has(key)) {
    return 'key-scm';
  }
  if (options.replacing !== true && takenKeys.includes(key)) {
    return 'duplicate';
  }
  if (input.value.length === 0) {
    return 'value-empty';
  }
  if (input.value.length > NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH) {
    return 'value-too-long';
  }
  if (/[\r\n\0]/.test(input.value)) {
    return 'value-invalid-chars';
  }
  if (input.allowedHosts.length === 0) {
    return 'hosts-empty';
  }
  if (input.allowedHosts.length > NETWORK_SECRET_LIMITS.MAX_HOSTS) {
    return 'hosts-too-many';
  }
  for (const value of input.allowedHosts) {
    const host = normalizeNetworkSecretHost(value);
    if (host.length > NETWORK_SECRET_LIMITS.MAX_HOST_LENGTH) {
      return 'host-too-long';
    }
    if (!isValidNetworkSecretHost(host)) {
      return 'host-invalid';
    }
    if (isForbiddenNetworkSecretHost(host)) {
      return 'host-forbidden';
    }
  }
  return null;
}

/** A saved network secret, as the screen sends it to `setVar`. */
export type NetworkSecretEdit = Readonly<{
  key: string;
  value: string;
  allowedHosts: readonly string[];
}>;

export type VariableInputError = 'empty' | 'too-long' | 'duplicate' | 'reserved' | 'value-required';

/** Options the caller's surface adds to the shared key rules. */
export type VariableInputRules = Readonly<{
  /**
   * Refuse a blank value. The profile Variables screen sets it: an empty field
   * there offers the reader nothing to save. The new-session draft editor
   * leaves it off, because prepare-session accepts an empty value and the web
   * editor saves `KEY=` too.
   */
  requireValue?: boolean;
  /**
   * Refuse a key the sandbox runtime owns. A stored key keeps saving: the
   * package applies the rule when a profile stores a key for the first time, so
   * an edit of an older row must not be blocked here.
   */
  newKey?: boolean;
}>;

/**
 * Validate the edited variable before a save. Measures the key the save will
 * store, because the form adds a leading `_` to a digit-initial key, and the
 * server bound applies to what it stores. When `requireValue` is set, a blank
 * value is refused too. `takenKeys` are the
 * profile's stored keys: the server upserts on `(profile_id, key)` with the
 * cleaned key the form sends, so a new key that normalizes onto an existing one
 * would silently replace that variable. `newKey` (on by default) also applies
 * the reserved-name rule. Returns an error code, or `null` when valid.
 */
export function validateVariableInput(
  input: Readonly<{ key: string; value: string }>,
  takenKeys: readonly string[] = [],
  rules: VariableInputRules = {}
): VariableInputError | null {
  const key = input.key.trim();
  if (key.length === 0) {
    return 'empty';
  }
  if (savedVariableKey(key).length > VARIABLE_KEY_MAX_LENGTH) {
    return 'too-long';
  }
  if (takenKeys.includes(cleanVariableKey(key))) {
    return 'duplicate';
  }
  if (rules.newKey !== false && isReservedVariableKey(savedVariableKey(key))) {
    return 'reserved';
  }
  if (rules.requireValue === true && input.value.trim().length === 0) {
    return 'value-required';
  }
  return null;
}

/**
 * The key the server stores for what was typed: upper case, with everything
 * outside `A-Z0-9_` replaced by `_`. The form saves this value and shows it, so
 * the saved row never differs from the key the reader saw.
 */
export function savedVariableKey(typed: string): string {
  return cleanVariableKey(typed.trim());
}

/**
 * The key a save will store, when that differs from what was typed; `null` when
 * the typed key saves unchanged or the field is blank. The form renders this
 * under the key field, so a normalization is never silent.
 */
export function variableKeyPreview(typed: string): string | null {
  const trimmed = typed.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const saved = savedVariableKey(trimmed);
  return saved === trimmed ? null : saved;
}

/** A saved environment variable, as the screen sends it to `setVar`. */
export type VariableEdit = Readonly<{ key: string; value: string; isSecret: boolean }>;

/**
 * Apply a saved edit to the local list: replace the row with the same key, or
 * append a new one, and keep the key order the `get` query returns. Callers
 * that edit an in-memory draft (the session draft editor) apply it there; the
 * profile Variables screen reads the query cache the invalidation refetches.
 */
export function applyVariableEdit(
  vars: readonly ProfileVarSource[],
  edit: VariableEdit
): ProfileVarSource[] {
  const exists = vars.some(v => v.key === edit.key);
  const next = exists
    ? vars.map(v => (v.key === edit.key ? { ...v, value: edit.value, isSecret: edit.isSecret } : v))
    : [...vars, { key: edit.key, value: edit.value, isSecret: edit.isSecret }];
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; map/spread already copies so nothing shared is mutated
  return next.sort(compareVariableKeys);
}

function compareVariableKeys(a: ProfileVarSource, b: ProfileVarSource): number {
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}
