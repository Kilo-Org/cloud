import type {
  OrganizationGuardrailConfig,
  OrganizationGuardrailSource,
  OrganizationGuardrailType,
  OrganizationMcpConnectDecision,
  OrganizationMcpConnectTarget,
} from '@kilocode/db/schema-types';
import {
  MCP_CONNECT_CLIENTS,
  type McpConnectClient,
} from '@/lib/organizations/guardrails/mcp-connect-clients';

export const GUARDRAIL_TYPE_LABELS = {
  mcp: 'MCP server',
} satisfies Record<OrganizationGuardrailType, string>;

export const GUARDRAIL_TYPE_OPTIONS = (
  Object.entries(GUARDRAIL_TYPE_LABELS) as [OrganizationGuardrailType, string][]
).map(([value, label]) => ({ value, label }));

const SOURCE_LABELS = {
  kilo_marketplace: 'Kilo registry',
  mcp_registry: 'MCP registry',
  custom: 'Custom',
} satisfies Record<OrganizationGuardrailSource['registry'], string>;

export function sourceLabel(source: OrganizationGuardrailSource): string {
  return SOURCE_LABELS[source.registry];
}

export function configKindLabel(
  config: OrganizationGuardrailConfig | OrganizationMcpConnectTarget
): string {
  if (config.kind === 'remote') return 'Remote';
  return config.ecosystem === 'npm' ? 'npm' : 'PyPI';
}

export function configIdentity(
  config: OrganizationGuardrailConfig | OrganizationMcpConnectTarget
): string {
  return config.kind === 'remote' ? config.url : config.identifier;
}

export function versionSpecLabel(config: OrganizationGuardrailConfig): string {
  if (config.kind === 'remote') return 'Not applicable';
  if (config.version_spec_invalid) return 'Needs attention';
  return config.version_spec ?? 'Any version';
}

const CLIENT_LABELS = {
  cli: 'CLI',
  cloud_agent: 'Cloud Agents',
  vscode: 'VS Code',
  jetbrains: 'JetBrains',
  other: 'Other',
} satisfies Record<McpConnectClient, string>;

export const CLIENT_FILTER_OPTIONS = MCP_CONNECT_CLIENTS.map(value => ({
  value,
  label: CLIENT_LABELS[value],
}));

export function clientLabel(client: string): string {
  return Object.hasOwn(CLIENT_LABELS, client) ? CLIENT_LABELS[client as McpConnectClient] : client;
}

export const CONNECT_DECISION_OPTIONS = [
  { value: 'allowed', label: 'Allowed' },
  { value: 'denied', label: 'Denied' },
] satisfies { value: OrganizationMcpConnectDecision; label: string }[];

export function decisionLabel(decision: OrganizationMcpConnectDecision): string {
  return CONNECT_DECISION_OPTIONS.find(option => option.value === decision)?.label ?? decision;
}
