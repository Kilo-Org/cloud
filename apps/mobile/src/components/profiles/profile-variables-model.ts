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
  /** The allowed hosts of a network secret; absent on an environment variable. */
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

/** The backend bounds for a network secret, mirrored so the form refuses an invalid save first. */
export const NETWORK_SECRET_LIMITS = {
  MAX_SECRETS: 20,
  MAX_HOSTS: 10,
  MAX_KEY_LENGTH: 128,
  MAX_VALUE_LENGTH: 8192,
  MAX_HOST_LENGTH: 253,
} as const;

/** One saved network-secret row as the screen renders it. */
export type NetworkSecretRow = Readonly<{
  key: string;
  allowedHosts: readonly string[];
  /** A network secret never shows its value: every row shows the fixed mask. */
  maskedValue: string;
}>;

const SCM_ENVIRONMENT_KEYS: ReadonlySet<string> = new Set([
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
]);

const MASKED_SECRET_VALUE = '••••';
const ENVIRONMENT_SECRET_PLACEHOLDER = '<unchanged>';

const FORBIDDEN_NETWORK_SECRET_HOSTS: ReadonlySet<string> = new Set([
  'api.github.com',
  'github.com',
  'uploads.github.com',
  'api.bitbucket.org',
  'bitbucket.org',
  'gitlab.com',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data.ec2.internal',
]);

const FORBIDDEN_NETWORK_SECRET_DOMAINS = [
  'kilo.ai',
  'kilocode.ai',
  'kiloapps.io',
  'kilosessions.ai',
  'localhost',
  'local',
  'internal',
  'home.arpa',
] as const;

function normalizeHost(host: string): string {
  // Hostnames are ASCII, so a fixed locale folds them deterministically.
  return host.toLocaleLowerCase('en-US').replace(/\.$/, '');
}

function isValidPublicHostname(host: string): boolean {
  if (host.length === 0 || host.length > NETWORK_SECRET_LIMITS.MAX_HOST_LENGTH) {
    return false;
  }
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return false;
  }
  const labels = host.split('.');
  if (
    labels.length < 2 ||
    labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    return false;
  }
  try {
    const hostname = new URL(`https://${host}`).hostname;
    return hostname === host && !/^\d+\.\d+\.\d+\.\d+$/.test(hostname);
  } catch {
    return false;
  }
}

function isForbiddenHost(host: string): boolean {
  if (FORBIDDEN_NETWORK_SECRET_HOSTS.has(host)) {
    return true;
  }
  return FORBIDDEN_NETWORK_SECRET_DOMAINS.some(
    domain => host === domain || host.endsWith(`.${domain}`)
  );
}

/**
 * Render the profile's network-secret rows. Values never leave the server:
 * every row shows the fixed mask, and a replacement must enter a new value.
 */
export function networkSecretRows(vars: readonly ProfileVarSource[]): NetworkSecretRow[] {
  return vars
    .filter(v => v.delivery === 'network')
    .map(v => {
      const hosts = [...new Set((v.allowedHosts ?? []).map(host => normalizeHost(host)))];
      // eslint-disable-next-line unicorn/no-array-sort -- Hermes lacks toSorted; the spread copies before sorting
      hosts.sort();
      return { key: v.key, allowedHosts: hosts, maskedValue: SECRET_MASK };
    });
}

/**
 * Parse the allowed-domains field: split on whitespace or commas, lowercase,
 * drop a trailing root dot, deduplicate, and sort ascending. Mirrors the
 * server's `networkSecretPolicySchema` transform.
 */
export function parseAllowedHosts(text: string): string[] {
  const hosts = text
    .split(/[\s,]+/)
    .filter(part => part.length > 0)
    .map(host => normalizeHost(host));
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes lacks toSorted; the spread copies before sorting
  return [...new Set(hosts)].sort();
}

export type NetworkSecretInputError =
  | 'empty'
  | 'key-too-long'
  | 'key-invalid'
  | 'key-reserved'
  | 'duplicate'
  | 'value-required'
  | 'value-too-long'
  | 'value-invalid'
  | 'hosts-required'
  | 'hosts-too-many'
  | 'host-invalid'
  | 'host-forbidden';

/**
 * Validate a network secret before a save. Mirrors the worker's key, value,
 * allowed-host, and SCM-name rules, plus the profile's existing keys so a new
 * name cannot silently overwrite a variable. Returns an error code, or null.
 */
export function validateNetworkSecretInput(
  input: Readonly<{
    key: string;
    value: string;
    allowedHosts: readonly string[];
  }>,
  takenKeys: readonly string[] = []
): NetworkSecretInputError | null {
  const key = input.key;
  if (key.trim().length === 0) {
    return 'empty';
  }
  if (key.length > NETWORK_SECRET_LIMITS.MAX_KEY_LENGTH) {
    return 'key-too-long';
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    return 'key-invalid';
  }
  if (isReservedEnvironmentKey(key) || SCM_ENVIRONMENT_KEYS.has(key)) {
    return 'key-reserved';
  }
  if (takenKeys.includes(key)) {
    return 'duplicate';
  }
  if (input.value.length === 0) {
    return 'value-required';
  }
  if (input.value.length > NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH) {
    return 'value-too-long';
  }
  if (
    input.value === MASKED_SECRET_VALUE ||
    input.value === ENVIRONMENT_SECRET_PLACEHOLDER ||
    /[\r\n\0]/.test(input.value)
  ) {
    return 'value-invalid';
  }
  if (input.allowedHosts.length === 0) {
    return 'hosts-required';
  }
  if (input.allowedHosts.length > NETWORK_SECRET_LIMITS.MAX_HOSTS) {
    return 'hosts-too-many';
  }
  for (const rawHost of input.allowedHosts) {
    const host = normalizeHost(rawHost);
    if (!isValidPublicHostname(host)) {
      return 'host-invalid';
    }
    if (isForbiddenHost(host)) {
      return 'host-forbidden';
    }
  }
  return null;
}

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
