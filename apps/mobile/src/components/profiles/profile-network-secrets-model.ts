/**
 * Pure view-model helpers for profile network secrets.
 *
 * No React and no React Native imports: every function here is unit-tested
 * directly in `profile-network-secrets-model.test.ts`. The rules mirror the
 * server's network-secret schema (`packages/worker-utils/src/network-secrets.ts`)
 * and profile variable service (`packages/cloud-agent-profile/src/profile-vars-service.ts`)
 * so the mobile form rejects an invalid secret before a save reaches the API.
 */

import { type ProfileVarSource } from '@/components/profiles/profile-variables-model';
import { isReservedVariableKey } from '@/lib/agent-profile-forms';

/** Server cap: a profile can hold at most 20 network secrets. */
export const MAX_NETWORK_SECRETS = 20;

/** Server cap: a network secret can allow at most 10 domains. */
export const MAX_NETWORK_SECRET_HOSTS = 10;

const MAX_KEY_LENGTH = 128;
const MAX_VALUE_LENGTH = 8192;
const MAX_HOST_LENGTH = 253;

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_PATTERN = /^[a-z0-9.-]+$/;
const HOST_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/;
const HOST_SPLIT_PATTERN = /[\s,]+/;

const MANAGED_SCM_KEYS: ReadonlySet<string> = new Set([
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
]);

const FORBIDDEN_HOSTS: ReadonlySet<string> = new Set([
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

const PLATFORM_DOMAINS = ['kilo.ai', 'kilocode.ai', 'kiloapps.io', 'kilosessions.ai'] as const;
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa'] as const;

/** One saved network-secret row as the screen renders it. */
export type NetworkSecretRow = Readonly<{
  key: string;
  allowedHosts: readonly string[];
}>;

/** A network secret as the form sends it to `setVar`. */
export type NetworkSecretEdit = Readonly<{
  key: string;
  value: string;
  allowedHosts: string[];
  isReplacement: boolean;
}>;

type NetworkSecretInput = Readonly<{
  key: string;
  value: string;
  /** Typed comma/space-separated domains, or an already-split list. */
  allowedHosts: string | string[];
}>;

export type NetworkSecretInputError =
  | 'key-empty'
  | 'key-too-long'
  | 'key-invalid'
  | 'key-reserved'
  | 'key-managed-scm'
  | 'key-duplicate'
  | 'value-required'
  | 'value-too-long'
  | 'value-invalid'
  | 'hosts-empty'
  | 'hosts-too-many'
  | 'host-too-long'
  | 'host-invalid'
  | 'host-forbidden';

export type NetworkSecretField = 'key' | 'value' | 'allowedHosts';

type NetworkSecretValidationOptions = Readonly<{
  /** Every key already stored on the profile, environment variables and network secrets. */
  existingKeys?: readonly string[];
  /** Defaults to true: an add checks key collisions; a replacement keeps its stored key. */
  isNew?: boolean;
}>;

/** The draft scope for one profile's network-secret editor. */
export function networkSecretDraftScope(profileId: string): string {
  return `profiles:network-secrets:${profileId}`;
}

/** Split, lower-case, strip a trailing dot, de-duplicate and sort allowed hosts. */
export function parseNetworkSecretHosts(input: string): string[] {
  const normalized = splitHostTokens(input)
    .map(token => normalizeHostToken(token))
    .filter(host => host.length > 0);
  const unique = [...new Set(normalized)];
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; the set copy is fresh
  return unique.sort();
}

/**
 * Saved network-secret rows only, sorted by key, with their allowed hosts in
 * the server's normalized shape. Environment variables are excluded.
 */
export function networkSecretRows(vars: readonly ProfileVarSource[]): NetworkSecretRow[] {
  const rows = vars
    .filter(variable => variable.delivery === 'network')
    .map(variable => ({
      key: variable.key,
      allowedHosts: normalizeStoredHosts(variable.allowedHosts ?? []),
    }));
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; filter/map already copied
  return rows.sort(compareNetworkSecretKeys);
}

export function networkSecretErrorField(error: NetworkSecretInputError): NetworkSecretField {
  if (
    error === 'hosts-empty' ||
    error === 'hosts-too-many' ||
    error === 'host-too-long' ||
    error === 'host-invalid' ||
    error === 'host-forbidden'
  ) {
    return 'allowedHosts';
  }
  if (error === 'value-required' || error === 'value-too-long' || error === 'value-invalid') {
    return 'value';
  }
  return 'key';
}

/**
 * Validate a network secret in field order: key, value, then allowed hosts.
 * Returns the first error code, or `null` when the input can be saved.
 */
export function validateNetworkSecretInput(
  input: NetworkSecretInput,
  options: NetworkSecretValidationOptions = {}
): NetworkSecretInputError | null {
  const key = input.key;
  if (key.length === 0) {
    return 'key-empty';
  }
  if (key.length > MAX_KEY_LENGTH) {
    return 'key-too-long';
  }
  if (!KEY_PATTERN.test(key)) {
    return 'key-invalid';
  }
  if (isReservedVariableKey(key)) {
    return 'key-reserved';
  }
  if (MANAGED_SCM_KEYS.has(key)) {
    return 'key-managed-scm';
  }
  if (options.isNew !== false && (options.existingKeys ?? []).some(existing => existing === key)) {
    return 'key-duplicate';
  }
  if (input.value.length === 0) {
    return 'value-required';
  }
  if (input.value.length > MAX_VALUE_LENGTH) {
    return 'value-too-long';
  }
  if (/[\r\n\0]/.test(input.value)) {
    return 'value-invalid';
  }
  return validateAllowedHosts(input.allowedHosts);
}

function validateAllowedHosts(input: string | string[]): NetworkSecretInputError | null {
  const source = Array.isArray(input) ? input.join(',') : input;
  const hosts = splitHostTokens(source)
    .map(token => normalizeHostToken(token))
    .filter(host => host.length > 0);
  if (hosts.length === 0) {
    return 'hosts-empty';
  }
  if (hosts.length > MAX_NETWORK_SECRET_HOSTS) {
    return 'hosts-too-many';
  }
  for (const host of hosts) {
    const error = validateHost(host);
    if (error !== null) {
      return error;
    }
  }
  return null;
}

function validateHost(host: string): NetworkSecretInputError | null {
  if (host.length > MAX_HOST_LENGTH) {
    return 'host-too-long';
  }
  if (!HOST_PATTERN.test(host)) {
    return 'host-invalid';
  }
  const labels = host.split('.');
  if (labels.length < 2 || labels.some(label => !HOST_LABEL_PATTERN.test(label))) {
    return 'host-invalid';
  }
  if (IPV4_PATTERN.test(host)) {
    return 'host-invalid';
  }
  try {
    if (new URL(`https://${host}`).hostname !== host) {
      return 'host-invalid';
    }
  } catch {
    return 'host-invalid';
  }
  if (isForbiddenHost(host)) {
    return 'host-forbidden';
  }
  return null;
}

function isForbiddenHost(host: string): boolean {
  if (FORBIDDEN_HOSTS.has(host)) {
    return true;
  }
  return [...PLATFORM_DOMAINS, ...PRIVATE_SUFFIXES].some(
    domain => host === domain || host.endsWith(`.${domain}`)
  );
}

function splitHostTokens(input: string): string[] {
  return input.split(HOST_SPLIT_PATTERN).filter(token => token.length > 0);
}

function normalizeHostToken(token: string): string {
  return token.trim().toLocaleLowerCase('en').replace(/\.$/, '');
}

function normalizeStoredHosts(hosts: readonly string[]): string[] {
  const normalized = hosts.map(host => normalizeHostToken(host)).filter(host => host.length > 0);
  const unique = [...new Set(normalized)];
  // eslint-disable-next-line unicorn/no-array-sort -- Hermes does not implement Array.prototype.toSorted; the set copy is fresh
  return unique.sort();
}

function compareNetworkSecretKeys(a: NetworkSecretRow, b: NetworkSecretRow): number {
  if (a.key < b.key) {
    return -1;
  }
  if (a.key > b.key) {
    return 1;
  }
  return 0;
}
