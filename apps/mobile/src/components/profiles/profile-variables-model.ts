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
  /** `network` marks a network secret, rendered by the network secrets section instead. */
  delivery?: 'env' | 'network';
  /** The hosts a network secret may be sent to; null or absent for environment variables. */
  allowedHosts?: readonly string[] | null;
  /** Where a network secret is injected; the profile editor writes headers only. */
  locations?: readonly string[] | null;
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

/** One network secret row as the profile Variables screen renders it. */
export type NetworkSecretRow = Readonly<{
  key: string;
  allowedHosts: readonly string[];
}>;

/**
 * Render rows for the network secrets section. Network secrets are stored as
 * profile variables with `delivery: 'network'`; environment variable callers
 * keep using `variableRows`, which leaves these rows out. A stored row without
 * a host list (legacy or malformed) renders with an empty list.
 */
export function networkSecretRows(vars: readonly ProfileVarSource[]): NetworkSecretRow[] {
  return vars
    .filter(v => v.delivery === 'network')
    .map(v => ({
      key: v.key,
      allowedHosts: v.allowedHosts ?? [],
    }));
}

/** The server's network secret limits, mirrored from `network-secrets.ts`. */
export const NETWORK_SECRET_MAX_SECRETS = 20;
export const NETWORK_SECRET_MAX_HOSTS = 10;
export const NETWORK_SECRET_MAX_KEY_LENGTH = 128;
export const NETWORK_SECRET_MAX_VALUE_LENGTH = 8192;
const NETWORK_SECRET_MAX_HOST_LENGTH = 253;
/**
 * Placeholders the server refuses as a network secret value, mirrored from
 * `MASKED_SECRET_VALUE` and `ENVIRONMENT_SECRET_PLACEHOLDER` in
 * `@kilocode/cloud-agent-profile`.
 */
const NETWORK_SECRET_MASKED_VALUE = '\u2022\u2022\u2022\u2022';
const NETWORK_SECRET_PLACEHOLDER_VALUE = '<unchanged>';

/** A network secret input, from the sheet. */
type NetworkSecretInput = Readonly<{
  key: string;
  value: string;
  /** Raw text (comma/whitespace separated) or an already-parsed host list. */
  allowedHosts: string | readonly string[];
}>;

export type NetworkSecretInputError =
  | 'key-empty'
  | 'key-too-long'
  | 'key-invalid'
  | 'key-reserved'
  | 'key-scm'
  | 'value-empty'
  | 'value-too-long'
  | 'value-invalid'
  | 'value-masked'
  | 'hosts-empty'
  | 'hosts-too-many'
  | 'host-too-long'
  | 'host-invalid'
  | 'host-forbidden'
  | 'duplicate'
  | 'limit';

type NetworkSecretInputRules = Readonly<{
  takenKeys?: readonly string[];
  networkSecretCount?: number;
  /** Replacing an existing network secret keeps its key and does not consume a slot. */
  replacing?: boolean;
}>;

const NETWORK_SECRET_FORBIDDEN_HOSTS = new Set([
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
const NETWORK_SECRET_PLATFORM_DOMAINS = [
  'kilo.ai',
  'kilocode.ai',
  'kiloapps.io',
  'kilosessions.ai',
];
const NETWORK_SECRET_PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa'];
const NETWORK_SECRET_SCM_KEYS = new Set([
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
]);

const NETWORK_SECRET_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;

function normalizeNetworkSecretHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

/** Split the comma/whitespace separated host field into normalized hosts. */
export function parseNetworkSecretHosts(value: string): string[] {
  return value
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(host => normalizeNetworkSecretHost(host));
}

/** The sorted, deduplicated host list the server stores. */
export function normalizeNetworkSecretHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map(host => normalizeNetworkSecretHost(host)).filter(Boolean))].sort();
}

function isValidNetworkSecretHost(host: string): boolean {
  if (host.length === 0 || host.length > NETWORK_SECRET_MAX_HOST_LENGTH) {
    return false;
  }
  if (!/^[a-z0-9.-]+$/.test(host)) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !DNS_LABEL_PATTERN.test(label))) {
    return false;
  }
  if (IPV4_PATTERN.test(host)) {
    return false;
  }
  try {
    return new URL(`https://${host}`).hostname === host;
  } catch {
    return false;
  }
}

function isForbiddenNetworkSecretHost(host: string): boolean {
  if (NETWORK_SECRET_FORBIDDEN_HOSTS.has(host)) {
    return true;
  }
  return [...NETWORK_SECRET_PLATFORM_DOMAINS, ...NETWORK_SECRET_PRIVATE_SUFFIXES].some(
    domain => host === domain || host.endsWith(`.${domain}`)
  );
}

/**
 * Validate a network secret before a `setVar` with a `networkSecret` policy.
 * Mirrors `packages/worker-utils/src/network-secrets.ts` and
 * `egress-allowlist.ts` without depending on the worker package. Returns an
 * error code, or `null` when valid.
 */
export function validateNetworkSecretInput(
  input: NetworkSecretInput,
  rules: NetworkSecretInputRules = {}
): NetworkSecretInputError | null {
  const key = input.key;
  if (key.length === 0) {
    return 'key-empty';
  }
  if (key.length > NETWORK_SECRET_MAX_KEY_LENGTH) {
    return 'key-too-long';
  }
  if (!NETWORK_SECRET_KEY_PATTERN.test(key)) {
    return 'key-invalid';
  }
  if (isReservedEnvironmentKey(key)) {
    return 'key-reserved';
  }
  if (NETWORK_SECRET_SCM_KEYS.has(key)) {
    return 'key-scm';
  }

  const value = input.value;
  if (value.length === 0) {
    return 'value-empty';
  }
  if (value.length > NETWORK_SECRET_MAX_VALUE_LENGTH) {
    return 'value-too-long';
  }
  if (/[\r\n\0]/.test(value)) {
    return 'value-invalid';
  }
  if (value === NETWORK_SECRET_MASKED_VALUE || value === NETWORK_SECRET_PLACEHOLDER_VALUE) {
    return 'value-masked';
  }

  const allowedHosts = input.allowedHosts;
  const rawHosts = Array.isArray(allowedHosts)
    ? (allowedHosts as readonly string[]).map(host => normalizeNetworkSecretHost(host))
    : parseNetworkSecretHosts(allowedHosts as string);
  if (rawHosts.length === 0) {
    return 'hosts-empty';
  }
  const uniqueHosts = [...new Set(rawHosts)];
  if (uniqueHosts.length > NETWORK_SECRET_MAX_HOSTS) {
    return 'hosts-too-many';
  }
  for (const host of uniqueHosts) {
    if (host.length > NETWORK_SECRET_MAX_HOST_LENGTH) {
      return 'host-too-long';
    }
    if (!isValidNetworkSecretHost(host)) {
      return 'host-invalid';
    }
    if (isForbiddenNetworkSecretHost(host)) {
      return 'host-forbidden';
    }
  }

  if (!rules.replacing && rules.takenKeys?.includes(key) === true) {
    return 'duplicate';
  }
  if (!rules.replacing && (rules.networkSecretCount ?? 0) >= NETWORK_SECRET_MAX_SECRETS) {
    return 'limit';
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
