/**
 * Single source of truth for Session Ingest HTTP route templates, full
 * `/api/*` paths, and path builders shared by the worker (route registration
 * and auth middleware) and web callers.
 */
export const API_PREFIX = '/api';

export const CLI_WEBSOCKET_ROUTE = '/user/cli';
export const WEB_WEBSOCKET_ROUTE = '/user/web';
export const WEB_TICKET_ROUTE = '/user/web-ticket';
export const WEB_SUBSCRIPTION_TICKET_ROUTE = '/user/web-subscription-ticket';
export const ACTIVE_SESSIONS_ROUTE = '/sessions/active';
export const SCOPED_ACTIVE_SESSIONS_ROUTE = '/sessions/active/scoped';
export const SCOPED_INTERRUPT_TICKET_ROUTE = '/sessions/active/scoped/interrupt-ticket';
export const SCOPED_INTERRUPT_ROUTE = '/sessions/active/scoped/interrupt';
export const INSTANCES_ACTIVE_ROUTE = '/instances/active';
export const SESSION_RENAME_NOTIFY_ROUTE = '/session/:sessionId/rename-notify';

export const CLI_WEBSOCKET_PATH = `${API_PREFIX}${CLI_WEBSOCKET_ROUTE}`;
export const WEB_WEBSOCKET_PATH = `${API_PREFIX}${WEB_WEBSOCKET_ROUTE}`;
export const WEB_TICKET_PATH = `${API_PREFIX}${WEB_TICKET_ROUTE}`;
export const WEB_SUBSCRIPTION_TICKET_PATH = `${API_PREFIX}${WEB_SUBSCRIPTION_TICKET_ROUTE}`;
export const ACTIVE_SESSIONS_PATH = `${API_PREFIX}${ACTIVE_SESSIONS_ROUTE}`;
export const SCOPED_ACTIVE_SESSIONS_PATH = `${API_PREFIX}${SCOPED_ACTIVE_SESSIONS_ROUTE}`;
export const SCOPED_INTERRUPT_TICKET_PATH = `${API_PREFIX}${SCOPED_INTERRUPT_TICKET_ROUTE}`;
export const SCOPED_INTERRUPT_PATH = `${API_PREFIX}${SCOPED_INTERRUPT_ROUTE}`;
export const INSTANCES_ACTIVE_PATH = `${API_PREFIX}${INSTANCES_ACTIVE_ROUTE}`;
export const SESSION_RENAME_NOTIFY_FULL_ROUTE = `${API_PREFIX}${SESSION_RENAME_NOTIFY_ROUTE}`;

export const RELAY_TICKET_MINT_PATHS = [WEB_TICKET_PATH, WEB_SUBSCRIPTION_TICKET_PATH];

export const SESSION_RENAME_NOTIFY_PATH = new RegExp(
  `^${API_PREFIX}${SESSION_RENAME_NOTIFY_ROUTE.replace(':sessionId', '[^/]+')}$`
);

export function sessionRenameNotifyPath(sessionId: string): `/api/${string}` {
  return `${API_PREFIX}${SESSION_RENAME_NOTIFY_ROUTE.replace(
    ':sessionId',
    encodeURIComponent(sessionId)
  )}` as `/api/${string}`;
}
