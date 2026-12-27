/**
 * Single source of truth for the user-facing routes whose paths are also
 * inspected by auth middleware before or outside the Hono route match.
 */
export const API_PREFIX = '/api';

export const CLI_WEBSOCKET_ROUTE = '/user/cli';
export const WEB_WEBSOCKET_ROUTE = '/user/web';
export const WEB_TICKET_ROUTE = '/user/web-ticket';
export const WEB_SUBSCRIPTION_TICKET_ROUTE = '/user/web-subscription-ticket';
export const SESSION_RENAME_NOTIFY_ROUTE = '/session/:sessionId/rename-notify';

export const CLI_WEBSOCKET_PATH = `${API_PREFIX}${CLI_WEBSOCKET_ROUTE}`;
export const WEB_WEBSOCKET_PATH = `${API_PREFIX}${WEB_WEBSOCKET_ROUTE}`;
export const WEB_TICKET_PATH = `${API_PREFIX}${WEB_TICKET_ROUTE}`;
export const WEB_SUBSCRIPTION_TICKET_PATH = `${API_PREFIX}${WEB_SUBSCRIPTION_TICKET_ROUTE}`;
export const SESSION_RENAME_NOTIFY_FULL_ROUTE = `${API_PREFIX}${SESSION_RENAME_NOTIFY_ROUTE}`;

export const RELAY_TICKET_MINT_PATHS = [WEB_TICKET_PATH, WEB_SUBSCRIPTION_TICKET_PATH];

export const SESSION_RENAME_NOTIFY_PATH = new RegExp(
  `^${API_PREFIX}${SESSION_RENAME_NOTIFY_ROUTE.replace(':sessionId', '[^/]+')}$`
);
