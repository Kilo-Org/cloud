import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_SESSIONS_PATH,
  ACTIVE_SESSIONS_ROUTE,
  CLI_WEBSOCKET_PATH,
  CLI_WEBSOCKET_ROUTE,
  INSTANCES_ACTIVE_PATH,
  INSTANCES_ACTIVE_ROUTE,
  RELAY_TICKET_MINT_PATHS,
  SCOPED_ACTIVE_SESSIONS_PATH,
  SCOPED_ACTIVE_SESSIONS_ROUTE,
  SCOPED_INTERRUPT_PATH,
  SCOPED_INTERRUPT_ROUTE,
  SCOPED_INTERRUPT_TICKET_PATH,
  SCOPED_INTERRUPT_TICKET_ROUTE,
  SESSION_RENAME_NOTIFY_FULL_ROUTE,
  SESSION_RENAME_NOTIFY_PATH,
  SESSION_RENAME_NOTIFY_ROUTE,
  WEB_SUBSCRIPTION_TICKET_PATH,
  WEB_SUBSCRIPTION_TICKET_ROUTE,
  WEB_TICKET_PATH,
  WEB_TICKET_ROUTE,
  WEB_WEBSOCKET_PATH,
  WEB_WEBSOCKET_ROUTE,
  sessionRenameNotifyPath,
} from './paths';

vi.mock('cloudflare:workers', () => ({ WorkerEntrypoint: class {}, DurableObject: class {} }));

const { app } = await import('../app');
const { api } = await import('./api');
const { tenantInterruptApi } = await import('./tenant-interrupt');

type Route = { method: string; path: string };

function hasRoute(routes: readonly Route[], method: string, path: string): boolean {
  return routes.some(route => route.method === method && route.path === path);
}

describe('session-ingest route path constants', () => {
  it('keeps the public full paths stable', () => {
    expect(CLI_WEBSOCKET_PATH).toBe('/api/user/cli');
    expect(WEB_WEBSOCKET_PATH).toBe('/api/user/web');
    expect(WEB_TICKET_PATH).toBe('/api/user/web-ticket');
    expect(WEB_SUBSCRIPTION_TICKET_PATH).toBe('/api/user/web-subscription-ticket');
    expect(SESSION_RENAME_NOTIFY_FULL_ROUTE).toBe('/api/session/:sessionId/rename-notify');
    expect(ACTIVE_SESSIONS_PATH).toBe('/api/sessions/active');
    expect(SCOPED_ACTIVE_SESSIONS_PATH).toBe('/api/sessions/active/scoped');
    expect(SCOPED_INTERRUPT_TICKET_PATH).toBe('/api/sessions/active/scoped/interrupt-ticket');
    expect(SCOPED_INTERRUPT_PATH).toBe('/api/sessions/active/scoped/interrupt');
    expect(INSTANCES_ACTIVE_PATH).toBe('/api/instances/active');
    expect(RELAY_TICKET_MINT_PATHS).toEqual([WEB_TICKET_PATH, WEB_SUBSCRIPTION_TICKET_PATH]);
  });

  it('derives relative API routes from the same route definitions', () => {
    expect(CLI_WEBSOCKET_ROUTE).toBe('/user/cli');
    expect(WEB_WEBSOCKET_ROUTE).toBe('/user/web');
    expect(WEB_TICKET_ROUTE).toBe('/user/web-ticket');
    expect(WEB_SUBSCRIPTION_TICKET_ROUTE).toBe('/user/web-subscription-ticket');
    expect(SESSION_RENAME_NOTIFY_ROUTE).toBe('/session/:sessionId/rename-notify');
    expect(ACTIVE_SESSIONS_ROUTE).toBe('/sessions/active');
    expect(SCOPED_ACTIVE_SESSIONS_ROUTE).toBe('/sessions/active/scoped');
    expect(SCOPED_INTERRUPT_TICKET_ROUTE).toBe('/sessions/active/scoped/interrupt-ticket');
    expect(SCOPED_INTERRUPT_ROUTE).toBe('/sessions/active/scoped/interrupt');
    expect(INSTANCES_ACTIVE_ROUTE).toBe('/instances/active');
  });

  it('matches the registered app routes used by auth path checks', () => {
    expect(hasRoute(app.routes, 'GET', CLI_WEBSOCKET_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'GET', WEB_WEBSOCKET_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'POST', SESSION_RENAME_NOTIFY_FULL_ROUTE)).toBe(true);
    for (const path of RELAY_TICKET_MINT_PATHS) {
      expect(hasRoute(app.routes, 'POST', path)).toBe(true);
    }
    expect(hasRoute(app.routes, 'GET', ACTIVE_SESSIONS_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'GET', SCOPED_ACTIVE_SESSIONS_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'POST', SCOPED_INTERRUPT_TICKET_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'POST', SCOPED_INTERRUPT_PATH)).toBe(true);
    expect(hasRoute(app.routes, 'GET', INSTANCES_ACTIVE_PATH)).toBe(true);
  });

  it('matches the registered relative API routes', () => {
    expect(hasRoute(api.routes, 'GET', CLI_WEBSOCKET_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'GET', WEB_WEBSOCKET_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'POST', SESSION_RENAME_NOTIFY_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'POST', WEB_TICKET_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'POST', WEB_SUBSCRIPTION_TICKET_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'GET', ACTIVE_SESSIONS_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'GET', SCOPED_ACTIVE_SESSIONS_ROUTE)).toBe(true);
    expect(hasRoute(api.routes, 'GET', INSTANCES_ACTIVE_ROUTE)).toBe(true);
  });

  it('matches the registered tenant interrupt routes', () => {
    expect(hasRoute(tenantInterruptApi.routes, 'POST', SCOPED_INTERRUPT_TICKET_ROUTE)).toBe(true);
    expect(hasRoute(tenantInterruptApi.routes, 'POST', SCOPED_INTERRUPT_ROUTE)).toBe(true);
  });

  it('matches only the rename-notify path shape', () => {
    expect(SESSION_RENAME_NOTIFY_PATH.test('/api/session/abc/rename-notify')).toBe(true);
    expect(SESSION_RENAME_NOTIFY_PATH.test('/api/session/abc/rename-notify/extra')).toBe(false);
    expect(SESSION_RENAME_NOTIFY_PATH.test('/api/session//rename-notify')).toBe(false);
    expect(SESSION_RENAME_NOTIFY_PATH.test('/api/session/abc/title')).toBe(false);
  });

  it('builds rename-notify paths from the shared route', () => {
    expect(sessionRenameNotifyPath('abc')).toBe('/api/session/abc/rename-notify');
    expect(sessionRenameNotifyPath('a b&c')).toBe('/api/session/a%20b%26c/rename-notify');
  });
});
