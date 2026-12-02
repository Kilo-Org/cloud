/**
 * The two global model reads a `kilo-mcp:catalog.read` consent covers. They take no input and use
 * the read exchange; every other ordinary catalog call uses the per-procedure invoke exchange.
 */
export const MCP_DELEGATED_READ_PATHS = {
  'models.preferred': true,
  'models.providerNames': true,
} as const;

export function isMcpDelegatedReadPath(path: string): boolean {
  return Object.hasOwn(MCP_DELEGATED_READ_PATHS, path);
}
