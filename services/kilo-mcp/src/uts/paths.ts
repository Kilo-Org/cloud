/**
 * The two global model reads a `kilo-mcp:catalog.read` consent covers. They take no input.
 */
export const MCP_DELEGATED_READ_PATHS = {
  'models.preferred': true,
  'models.providerNames': true,
} as const;

export function isMcpDelegatedReadPath(path: string): boolean {
  return Object.hasOwn(MCP_DELEGATED_READ_PATHS, path);
}

export const MCP_ORG_PENDING_INTERACTIONS_PATH =
  'organizations.cloudAgentNext.getPendingInteractions';
