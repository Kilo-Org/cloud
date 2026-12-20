import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type RouterInputs = inferRouterInputs<MobileRouter>;

type McpGuardrailsOutputs = RouterOutputs['organizations']['mcpGuardrails'];

export type OrgMcpGuardrail = McpGuardrailsOutputs['list']['guardrails'][number];
export type OrgMcpGuardrails = McpGuardrailsOutputs['list'];
export type OrgMcpEnforcement = OrgMcpGuardrails['enforcement']['mcp'];
export type McpConnection = McpGuardrailsOutputs['listConnections']['connections'][number];
export type OrgMcpConnectDecision = NonNullable<
  RouterInputs['organizations']['mcpGuardrails']['listConnections']['decision']
>;

type McpGuardrailConfig = OrgMcpGuardrail['config'] | McpConnection['target'];

type GuardrailSearchRow = Readonly<{
  name: string;
  description: string | null;
  config: McpGuardrailConfig;
}>;

/** The stable server identity shown under a name: its URL or package identifier. */
export function mcpGuardrailIdentity(config: McpGuardrailConfig): string {
  return config.kind === 'remote' ? config.url : config.identifier;
}

/**
 * A denied connection needs approval only while the server is absent from the
 * allow list; an allow-listed server with denials is already approved, and an
 * unlisted server nobody was denied on has nothing to approve.
 */
export function connectionNeedsApproval(
  connection: Readonly<Pick<McpConnection, 'isOnAllowedList' | 'deniedUsers'>>
): boolean {
  return !connection.isOnAllowedList && connection.deniedUsers > 0;
}

/** Whether an allow-list row matches the search text by name, description or identity. */
export function guardrailMatchesSearch(guardrail: GuardrailSearchRow, search: string): boolean {
  const needle = search.trim().toLocaleLowerCase();
  if (needle === '') {
    return true;
  }
  return [guardrail.name, guardrail.description ?? '', mcpGuardrailIdentity(guardrail.config)].some(
    field => field.toLocaleLowerCase().includes(needle)
  );
}

/**
 * Turning audit mode off while MCP guardrails are on and nothing is allowed
 * silently blocks every server, so it asks first. Turning audit mode on, or
 * switching with an allow list, applies immediately.
 */
export function mcpEnforcementRequiresBlockAllConfirmation(
  params: Readonly<{
    enforcement: OrgMcpEnforcement;
    nextAuditMode: boolean;
    allowedCount: number;
  }>
): boolean {
  return params.enforcement !== 'off' && !params.nextAuditMode && params.allowedCount === 0;
}
