/**
 * The one MCP scope this worker issues, and the path constants of the legacy
 * consent routes it refuses. UTS owns authorization: `mcpAuthorizationRoute`
 * answers 404 for every legacy consent path, and the library owns `/token`,
 * `/register`, and the `/.well-known/*` discovery documents.
 */

/** The only scope this MCP issues; PKCE + DCR + resource indicator ride on it (requirement 16). */
export const MCP_SCOPE = 'mcp';

/** Legacy consent routes, refused with 404 before any legacy handler runs. */
export const AUTH_PATHS = {
  authorize: '/authorize',
  pairingStatus: '/authorize/status',
  orgPicker: '/authorize/org',
} as const;
