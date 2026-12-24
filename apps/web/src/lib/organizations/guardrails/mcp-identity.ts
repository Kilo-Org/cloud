import { createHash } from 'node:crypto';
import type {
  OrganizationMcpConnectTarget,
  OrganizationMcpGuardrailConfig,
} from '@kilocode/db/schema-types';
import type { Normalized } from './normalized';

export type { Normalized } from './normalized';

export type McpPackageEcosystem = Extract<McpTarget, { kind: 'package' }>['ecosystem'];

export type McpTarget = OrganizationMcpConnectTarget;

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const PYPI_PACKAGE_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const MAX_NPM_NAME_LENGTH = 214;
const MAX_PYPI_NAME_LENGTH = 100;

/** Words that mark a query parameter as a credential rather than a server selector. */
const CREDENTIAL_WORDS = new Set([
  ...['token', 'accesstoken', 'authtoken', 'jwt', 'bearer', 'pat', 'secret', 'apikey'],
  ...['auth', 'authorization', 'pass', 'password', 'passwd', 'passphrase', 'pwd'],
  ...['sig', 'signature', 'credential', 'credentials', 'session', 'sessionid'],
]);
/** `apiKey` is a credential, but `projectKey` selects a project. */
const CREDENTIAL_KEY_QUALIFIERS = new Set(['api', 'access', 'private', 'client', 'app']);
const HASHED_TEXT = /^sha256-[0-9a-f]{16}$/;

function isCredentialParameter(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word !== '');
  if (words.length === 1 && (words[0] === 'key' || words[0] === 'code')) return true;
  return words.some(
    (word, index) =>
      CREDENTIAL_WORDS.has(word) ||
      (word === 'key' && CREDENTIAL_KEY_QUALIFIERS.has(words[index - 1] ?? ''))
  );
}

/** Text that is already hashed stays as it is, so normalizing a stored URL changes nothing. */
function hashText(text: string): string {
  if (HASHED_TEXT.test(text)) return text;
  return `sha256-${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/**
 * The query is part of the identity, in a fixed parameter order: it can select
 * another server or tenant behind the same path. The identity is stored in the
 * allow list and the audit log, so credential parameters are left out, because
 * they rotate, and every other value is hashed, because its name may not reveal
 * that it is a credential. A parameter without a value can be a bare credential,
 * so its name is hashed instead.
 */
export function normalizeRemoteMcpUrl(input: string): Normalized<string> {
  const trimmed = input.trim();
  if (trimmed.includes('{') || trimmed.includes('}')) {
    return { ok: false, reason: 'URLs with placeholders can’t be allowlisted yet.' };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Enter a full URL, such as https://mcp.example.com/mcp.' };
  }
  if (url.protocol !== 'https:') {
    return { ok: false, reason: 'Only https URLs can be allowlisted.' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'URLs can’t contain a username or password.' };
  }
  const path = url.pathname.replace(/\/+$/, '');
  const selectors = new URLSearchParams(
    [...url.searchParams]
      .filter(([name]) => !isCredentialParameter(name))
      .map(([name, value]) => (value === '' ? [hashText(name), ''] : [name, hashText(value)]))
  );
  selectors.sort();
  const query = selectors.toString();
  return { ok: true, value: `https://${url.host}${path}${query === '' ? '' : `?${query}`}` };
}

export function normalizePackageIdentifier(
  ecosystem: McpPackageEcosystem,
  input: string
): Normalized<string> {
  const trimmed = input.trim();
  if (ecosystem === 'npm') {
    if (trimmed.length > MAX_NPM_NAME_LENGTH || !NPM_PACKAGE_NAME.test(trimmed.toLowerCase())) {
      return { ok: false, reason: 'Enter an npm package name, such as @scope/package-name.' };
    }
    return { ok: true, value: trimmed };
  }
  if (trimmed.length > MAX_PYPI_NAME_LENGTH || !PYPI_PACKAGE_NAME.test(trimmed)) {
    return { ok: false, reason: 'Enter a PyPI package name, such as package-name.' };
  }
  return { ok: true, value: trimmed };
}

export function mcpIdentityKey(target: McpTarget): string {
  if (target.kind === 'remote') return `remote:${target.url}`;
  if (target.ecosystem === 'npm') return `npm:${target.identifier.toLowerCase()}`;
  return `pypi:${target.identifier.toLowerCase().replace(/[-_.]+/g, '-')}`;
}

export function mcpTargetFromConfig(config: OrganizationMcpGuardrailConfig): McpTarget {
  return config.kind === 'remote'
    ? { kind: 'remote', url: config.url }
    : { kind: 'package', ecosystem: config.ecosystem, identifier: config.identifier };
}

export function mcpConfigFromTarget(
  target: McpTarget,
  versionSpec: string | null,
  legacyMinVersion: string | null
): OrganizationMcpGuardrailConfig {
  if (target.kind === 'remote') return target;
  return { ...target, version_spec: versionSpec, min_version: legacyMinVersion };
}
