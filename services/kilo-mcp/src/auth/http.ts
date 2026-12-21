/**
 * The one MCP scope this worker issues, and the path constants of the legacy
 * consent routes it refuses. UTS owns authorization: `mcpAuthorizationRoute`
 * refuses all five legacy paths below with 404. `/token` and
 * `/.well-known/oauth-protected-resource/mcp` stay live.
 */

/** The only scope this MCP issues; PKCE + DCR + resource indicator ride on it (requirement 16). */
export const MCP_SCOPE = 'mcp';

/** Legacy consent routes, refused with 404 before any legacy handler runs. */
export const AUTH_PATHS = {
  authorize: '/authorize',
  pairingStatus: '/authorize/status',
  orgPicker: '/authorize/org',
  register: '/register',
  protectedResource: '/.well-known/oauth-protected-resource',
} as const;
