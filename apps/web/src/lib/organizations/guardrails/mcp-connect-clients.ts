export const MCP_CONNECT_CLIENTS = ['cli', 'cloud_agent', 'vscode', 'jetbrains', 'other'] as const;
export type McpConnectClient = (typeof MCP_CONNECT_CLIENTS)[number];
