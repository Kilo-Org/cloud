import { SANDBOX_V1_SCOPES, type SandboxV1Scope } from '@kilocode/uts-contracts';

/**
 * The auditable `/v1` route-to-scope map (plan section 2.2). It is the single source of truth:
 * the router registers exactly these routes, and the middleware admits exactly the scopes named
 * here. A credential reaches a route only when its one scope is in the route's list, and every
 * list is ordered most-common-first, so a `sandboxes.v1.use` PAT succeeds on its first check for
 * every sandbox, file, exec and chat route.
 *
 * Least privilege is fixed here, not in the handlers:
 * - `read` observes metadata, status, changes, audit, chats, turns and interactions. It never
 *   reads workspace file contents (`/files*`, `/changes/file`), never reads full stored tool
 *   output (`/tools/*`), never executes, and never writes.
 * - `use` runs the headless workflow (create, files, processes, exec, previews, chats, lifecycle).
 * - `config` manages environments and profiles and reads `/v1/me`; it reaches no sandbox route.
 */
export type V1RouteDefinition = {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
};

export const V1_ROUTES = [
  { id: 'GET /v1/openapi.json', method: 'GET', path: '/v1/openapi.json' },
  { id: 'GET /v1/me', method: 'GET', path: '/v1/me' },
  { id: 'GET /v1/sandboxes/options', method: 'GET', path: '/v1/sandboxes/options' },
  { id: 'POST /v1/sandboxes/preflight', method: 'POST', path: '/v1/sandboxes/preflight' },
  { id: 'POST /v1/sandboxes', method: 'POST', path: '/v1/sandboxes' },
  { id: 'GET /v1/sandboxes', method: 'GET', path: '/v1/sandboxes' },
  { id: 'GET /v1/sandboxes/:id', method: 'GET', path: '/v1/sandboxes/:id' },
  { id: 'PATCH /v1/sandboxes/:id', method: 'PATCH', path: '/v1/sandboxes/:id' },
  { id: 'DELETE /v1/sandboxes/:id', method: 'DELETE', path: '/v1/sandboxes/:id' },
  { id: 'POST /v1/sandboxes/:id/start', method: 'POST', path: '/v1/sandboxes/:id/start' },
  { id: 'POST /v1/sandboxes/:id/stop', method: 'POST', path: '/v1/sandboxes/:id/stop' },
  { id: 'GET /v1/sandboxes/:id/changes', method: 'GET', path: '/v1/sandboxes/:id/changes' },
  {
    id: 'GET /v1/sandboxes/:id/changes/file',
    method: 'GET',
    path: '/v1/sandboxes/:id/changes/file',
  },
  { id: 'GET /v1/sandboxes/:id/audit', method: 'GET', path: '/v1/sandboxes/:id/audit' },
  { id: 'POST /v1/sandboxes/:id/previews', method: 'POST', path: '/v1/sandboxes/:id/previews' },
  { id: 'POST /v1/sandboxes/:id/processes', method: 'POST', path: '/v1/sandboxes/:id/processes' },
  { id: 'GET /v1/sandboxes/:id/processes', method: 'GET', path: '/v1/sandboxes/:id/processes' },
  {
    id: 'GET /v1/sandboxes/:id/processes/:pid',
    method: 'GET',
    path: '/v1/sandboxes/:id/processes/:pid',
  },
  {
    id: 'GET /v1/sandboxes/:id/processes/:pid/output',
    method: 'GET',
    path: '/v1/sandboxes/:id/processes/:pid/output',
  },
  {
    id: 'POST /v1/sandboxes/:id/processes/:pid/signal',
    method: 'POST',
    path: '/v1/sandboxes/:id/processes/:pid/signal',
  },
  { id: 'POST /v1/sandboxes/:id/exec', method: 'POST', path: '/v1/sandboxes/:id/exec' },
  { id: 'POST /v1/sandboxes/:id/terminals', method: 'POST', path: '/v1/sandboxes/:id/terminals' },
  {
    id: 'GET /v1/sandboxes/:id/terminals/:tid/connect',
    method: 'GET',
    path: '/v1/sandboxes/:id/terminals/:tid/connect',
  },
  {
    id: 'DELETE /v1/sandboxes/:id/terminals/:tid',
    method: 'DELETE',
    path: '/v1/sandboxes/:id/terminals/:tid',
  },
  { id: 'GET /v1/sandboxes/:id/files', method: 'GET', path: '/v1/sandboxes/:id/files' },
  { id: 'PUT /v1/sandboxes/:id/files', method: 'PUT', path: '/v1/sandboxes/:id/files' },
  { id: 'DELETE /v1/sandboxes/:id/files', method: 'DELETE', path: '/v1/sandboxes/:id/files' },
  { id: 'GET /v1/sandboxes/:id/files/list', method: 'GET', path: '/v1/sandboxes/:id/files/list' },
  { id: 'POST /v1/sandboxes/:id/chats', method: 'POST', path: '/v1/sandboxes/:id/chats' },
  { id: 'GET /v1/sandboxes/:id/chats', method: 'GET', path: '/v1/sandboxes/:id/chats' },
  { id: 'GET /v1/chats', method: 'GET', path: '/v1/chats' },
  { id: 'GET /v1/chats/:id', method: 'GET', path: '/v1/chats/:id' },
  { id: 'DELETE /v1/chats/:id', method: 'DELETE', path: '/v1/chats/:id' },
  { id: 'POST /v1/chats/:id/messages', method: 'POST', path: '/v1/chats/:id/messages' },
  {
    id: 'GET /v1/chats/:id/turns/:messageId',
    method: 'GET',
    path: '/v1/chats/:id/turns/:messageId',
  },
  {
    id: 'GET /v1/chats/:id/turns/:messageId/digest',
    method: 'GET',
    path: '/v1/chats/:id/turns/:messageId/digest',
  },
  { id: 'GET /v1/chats/:id/events', method: 'GET', path: '/v1/chats/:id/events' },
  { id: 'GET /v1/chats/:id/tools/:ref', method: 'GET', path: '/v1/chats/:id/tools/:ref' },
  {
    id: 'GET /v1/chats/:id/interactions',
    method: 'GET',
    path: '/v1/chats/:id/interactions',
  },
  {
    id: 'POST /v1/chats/:id/interactions/:iid/reply',
    method: 'POST',
    path: '/v1/chats/:id/interactions/:iid/reply',
  },
  {
    id: 'POST /v1/chats/:id/interactions/:iid/reject',
    method: 'POST',
    path: '/v1/chats/:id/interactions/:iid/reject',
  },
  { id: 'POST /v1/chats/:id/interrupt', method: 'POST', path: '/v1/chats/:id/interrupt' },
  { id: 'POST /v1/chats/:id/stop', method: 'POST', path: '/v1/chats/:id/stop' },
  { id: 'GET /v1/environments', method: 'GET', path: '/v1/environments' },
  { id: 'POST /v1/environments', method: 'POST', path: '/v1/environments' },
  { id: 'GET /v1/environments/:id', method: 'GET', path: '/v1/environments/:id' },
  { id: 'PATCH /v1/environments/:id', method: 'PATCH', path: '/v1/environments/:id' },
  { id: 'DELETE /v1/environments/:id', method: 'DELETE', path: '/v1/environments/:id' },
  {
    id: 'POST /v1/environments/:id/builds',
    method: 'POST',
    path: '/v1/environments/:id/builds',
  },
  {
    id: 'GET /v1/environments/:id/builds/current',
    method: 'GET',
    path: '/v1/environments/:id/builds/current',
  },
  // Registered after `current`, so the literal path is never read as a build id.
  {
    id: 'GET /v1/environments/:id/builds/:buildId',
    method: 'GET',
    path: '/v1/environments/:id/builds/:buildId',
  },
  {
    id: 'GET /v1/environments/:id/builds/:buildId/logs',
    method: 'GET',
    path: '/v1/environments/:id/builds/:buildId/logs',
  },
  {
    id: 'POST /v1/environments/:id/builds/:buildId/cancel',
    method: 'POST',
    path: '/v1/environments/:id/builds/:buildId/cancel',
  },
  { id: 'GET /v1/profiles', method: 'GET', path: '/v1/profiles' },
  { id: 'POST /v1/profiles', method: 'POST', path: '/v1/profiles' },
  { id: 'GET /v1/profiles/:id', method: 'GET', path: '/v1/profiles/:id' },
  { id: 'PATCH /v1/profiles/:id', method: 'PATCH', path: '/v1/profiles/:id' },
  { id: 'DELETE /v1/profiles/:id', method: 'DELETE', path: '/v1/profiles/:id' },
] as const satisfies readonly V1RouteDefinition[];

export type V1RouteId = (typeof V1_ROUTES)[number]['id'];

export const FACTORY_WORKFLOW_ROUTES: ReadonlySet<V1RouteId> = new Set<V1RouteId>([
  'POST /v1/sandboxes',
  'POST /v1/sandboxes/preflight',
  'GET /v1/sandboxes/:id',
  'DELETE /v1/sandboxes/:id',
  'POST /v1/sandboxes/:id/stop',
  'POST /v1/sandboxes/:id/chats',
  'GET /v1/chats/:id',
  'POST /v1/chats/:id/messages',
  'GET /v1/chats/:id/interactions',
  'POST /v1/chats/:id/interactions/:iid/reply',
  'POST /v1/chats/:id/interactions/:iid/reject',
  'GET /v1/chats/:id/turns/:messageId',
  'GET /v1/chats/:id/turns/:messageId/digest',
  'GET /v1/chats/:id/events',
  'POST /v1/chats/:id/stop',
]);

/** The public OpenAPI document needs no credential. */
export const V1_PUBLIC_ROUTE_IDS: ReadonlySet<V1RouteId> = new Set<V1RouteId>([
  'GET /v1/openapi.json',
]);

/** Authenticated owners can terminate work after losing access to compute. */
export const V1_ENTITLEMENT_EXEMPT_ROUTES: ReadonlySet<V1RouteId> = new Set<V1RouteId>([
  'GET /v1/me',
  'PATCH /v1/sandboxes/:id',
  'DELETE /v1/sandboxes/:id',
  'POST /v1/sandboxes/:id/stop',
  'DELETE /v1/sandboxes/:id/terminals/:tid',
  'DELETE /v1/chats/:id',
  'POST /v1/chats/:id/interrupt',
  'POST /v1/chats/:id/stop',
  'POST /v1/chats/:id/interactions/:iid/reject',
]);

const use = SANDBOX_V1_SCOPES.use;
const read = SANDBOX_V1_SCOPES.read;
const config = SANDBOX_V1_SCOPES.config;

export const SANDBOX_V1_ROUTE_SCOPES: Readonly<Record<V1RouteId, readonly SandboxV1Scope[]>> = {
  'GET /v1/openapi.json': [],
  'GET /v1/me': [use, read, config],
  'GET /v1/sandboxes/options': [use, read],
  'POST /v1/sandboxes/preflight': [use],
  'POST /v1/sandboxes': [use],
  'GET /v1/sandboxes': [use, read],
  'GET /v1/sandboxes/:id': [use, read],
  'PATCH /v1/sandboxes/:id': [use],
  'DELETE /v1/sandboxes/:id': [use],
  'POST /v1/sandboxes/:id/start': [use],
  'POST /v1/sandboxes/:id/stop': [use],
  'GET /v1/sandboxes/:id/changes': [use, read],
  // Full workspace file contents, so this route is never part of the observer capability.
  'GET /v1/sandboxes/:id/changes/file': [use],
  'GET /v1/sandboxes/:id/audit': [use, read],
  'POST /v1/sandboxes/:id/previews': [use],
  'POST /v1/sandboxes/:id/processes': [use],
  'GET /v1/sandboxes/:id/processes': [use],
  'GET /v1/sandboxes/:id/processes/:pid': [use],
  'GET /v1/sandboxes/:id/processes/:pid/output': [use],
  'POST /v1/sandboxes/:id/processes/:pid/signal': [use],
  'POST /v1/sandboxes/:id/exec': [use],
  // An interactive shell runs arbitrary commands, exactly as exec does.
  'POST /v1/sandboxes/:id/terminals': [use],
  'GET /v1/sandboxes/:id/terminals/:tid/connect': [use],
  'DELETE /v1/sandboxes/:id/terminals/:tid': [use],
  'GET /v1/sandboxes/:id/files': [use],
  'PUT /v1/sandboxes/:id/files': [use],
  'DELETE /v1/sandboxes/:id/files': [use],
  'GET /v1/sandboxes/:id/files/list': [use],
  'POST /v1/sandboxes/:id/chats': [use],
  'GET /v1/sandboxes/:id/chats': [use, read],
  'GET /v1/chats': [use, read],
  'GET /v1/chats/:id': [use, read],
  'DELETE /v1/chats/:id': [use],
  'POST /v1/chats/:id/messages': [use],
  'GET /v1/chats/:id/turns/:messageId': [use, read],
  'GET /v1/chats/:id/turns/:messageId/digest': [use, read],
  'GET /v1/chats/:id/events': [use, read],
  // Full stored tool outputs can contain workspace file contents and command output.
  'GET /v1/chats/:id/tools/:ref': [use],
  'GET /v1/chats/:id/interactions': [use, read],
  'POST /v1/chats/:id/interactions/:iid/reply': [use],
  'POST /v1/chats/:id/interactions/:iid/reject': [use],
  'POST /v1/chats/:id/interrupt': [use],
  'POST /v1/chats/:id/stop': [use],
  // Environments and profiles are configuration, not sandbox compute. The observer capability
  // reads them; the headless workflow capability discovers them; only config writes, builds,
  // build logs and a build cancel need the management capability.
  'GET /v1/environments': [use, config, read],
  'POST /v1/environments': [config],
  'GET /v1/environments/:id': [use, config, read],
  'PATCH /v1/environments/:id': [config],
  'DELETE /v1/environments/:id': [config],
  'POST /v1/environments/:id/builds': [config],
  'GET /v1/environments/:id/builds/current': [use, config, read],
  'GET /v1/environments/:id/builds/:buildId': [use, config, read],
  'GET /v1/environments/:id/builds/:buildId/logs': [config],
  'POST /v1/environments/:id/builds/:buildId/cancel': [config],
  'GET /v1/profiles': [use, config, read],
  'POST /v1/profiles': [config],
  'GET /v1/profiles/:id': [use, config, read],
  'PATCH /v1/profiles/:id': [config],
  'DELETE /v1/profiles/:id': [config],
};

export function scopesForRoute(id: V1RouteId): readonly SandboxV1Scope[] {
  return SANDBOX_V1_ROUTE_SCOPES[id];
}
