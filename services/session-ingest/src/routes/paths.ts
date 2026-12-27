/**
 * Canonical route paths for the session-ingest API. This module has no imports so router
 * registration, auth middleware, and policy observation can share one source without cycles.
 */
export const API_PREFIX = '/api';

/** Route patterns relative to {@link API_PREFIX}, as registered on the Hono router. */
export const API_ROUTES = {
  session: '/session',
  sessionLeaf: '/session/:sessionId',
  sessionManagedPersonal: '/session/:sessionId/managed-personal',
  sessionRenameNotify: '/session/:sessionId/rename-notify',
  sessionIngest: '/session/:sessionId/ingest',
  sessionExport: '/session/:sessionId/export',
  sessionDiff: '/session/:sessionId/diff',
  sessionMessages: '/session/:sessionId/messages',
  sessionShare: '/session/:sessionId/share',
  sessionUnshare: '/session/:sessionId/unshare',
  sessionTitle: '/session/:sessionId/title',
  workspacesNotify: '/workspaces/notify',
  sessionsActive: '/sessions/active',
  sessionsActiveScoped: '/sessions/active/scoped',
  sessionsActiveScopedInterruptTicket: '/sessions/active/scoped/interrupt-ticket',
  sessionsActiveScopedInterrupt: '/sessions/active/scoped/interrupt',
  instancesActive: '/instances/active',
  userCli: '/user/cli',
  userWeb: '/user/web',
  userWebTicket: '/user/web-ticket',
  userWebSubscriptionTicket: '/user/web-subscription-ticket',
} as const;

/** Full wire paths, derived from {@link API_ROUTES} so mounts and matchers cannot drift. */
export const API_PATHS = Object.fromEntries(
  Object.entries(API_ROUTES).map(([name, route]) => [name, `${API_PREFIX}${route}`])
) as { [K in keyof typeof API_ROUTES]: `${typeof API_PREFIX}${(typeof API_ROUTES)[K]}` };

/** Account-wide relay ticket mint paths. */
export const RELAY_TICKET_MINT_PATHS: readonly string[] = [
  API_PATHS.userWebTicket,
  API_PATHS.userWebSubscriptionTicket,
];

/**
 * Compile a route pattern to an anchored pathname regex. `:param` segments match one path
 * segment (`[^/]+`); every other character matches literally.
 */
export function routePatternToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[^/]+/g, '[^/]+');
  return new RegExp(`^${escaped}$`);
}
