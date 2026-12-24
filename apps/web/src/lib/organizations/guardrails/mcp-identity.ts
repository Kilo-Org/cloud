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

/** Query parameters that carry a credential rather than select a server. */
const CREDENTIAL_PARAMETER = /token|key|secret|auth|pass|sig|credential|session/i;

/**
 * The query is part of the identity, in a fixed parameter order: it can select
 * another server or tenant behind the same path. Credential parameters are left
 * out, because the identity is stored in the allow list and the audit log.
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
  for (const name of new Set(url.searchParams.keys())) {
    if (CREDENTIAL_PARAMETER.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const query = url.searchParams.toString();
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
