import { SANDBOX_V1_SCOPES, type SandboxV1Scope } from '@kilocode/uts-contracts';
import { routes as sdkRoutes, type Endpoint } from '../../../../packages/sandbox-sdk/src/endpoints';

/**
 * The auditable `/v1` route-to-scope map (plan section 2.2). The route names, methods, paths and
 * admitted capability sets derive from the SDK's canonical endpoint table; the server only adds
 * the public `GET /v1/openapi.json` route and orders admitted scopes most-common-first, so a
 * `sandboxes.v1.use` PAT succeeds on its first check for every sandbox, file, exec and chat route.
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

const V1_PARAM_RENAMES = {
  sandboxId: 'id',
  chatId: 'id',
  environmentId: 'id',
  profileId: 'id',
  terminalId: 'tid',
  interactionId: 'iid',
} as const;

type RenamedV1Param<Name extends string> = Name extends keyof typeof V1_PARAM_RENAMES
  ? (typeof V1_PARAM_RENAMES)[Name]
  : Name;

export type NormalizeV1Path<Path extends string> =
  Path extends `${infer Head}:${infer Name}/${infer Rest}`
    ? `${Head}:${RenamedV1Param<Name>}/${NormalizeV1Path<Rest>}`
    : Path extends `${infer Head}:${infer Name}`
      ? `${Head}:${RenamedV1Param<Name>}`
      : Path;

export function normalizeV1Path<Path extends string>(path: Path): NormalizeV1Path<Path> {
  return path.replace(
    /:([A-Za-z0-9_]+)/g,
    (_, name: string) => `:${V1_PARAM_RENAMES[name as keyof typeof V1_PARAM_RENAMES] ?? name}`
  ) as NormalizeV1Path<Path>;
}

type NormalizedEndpoint<Route extends Endpoint> = {
  id: `${Route['method']} ${NormalizeV1Path<Route['path']>}`;
  method: Route['method'];
  path: NormalizeV1Path<Route['path']>;
};

type SdkV1Route = {
  [Name in keyof typeof sdkRoutes]: NormalizedEndpoint<(typeof sdkRoutes)[Name]>;
}[keyof typeof sdkRoutes];

const OPENAPI_ROUTE = {
  id: 'GET /v1/openapi.json',
  method: 'GET',
  path: '/v1/openapi.json',
} as const;

type OpenApiV1Route = {
  id: typeof OPENAPI_ROUTE.id;
  method: typeof OPENAPI_ROUTE.method;
  path: typeof OPENAPI_ROUTE.path;
};

type V1RouteUnion = OpenApiV1Route | SdkV1Route;

const sdkRoutePath = (endpoint: Endpoint): string => normalizeV1Path(endpoint.path);

export const V1_ROUTES: readonly V1RouteUnion[] = [
  OPENAPI_ROUTE,
  ...Object.values(sdkRoutes).map(endpoint => {
    const path = sdkRoutePath(endpoint);
    return {
      id: `${endpoint.method} ${path}`,
      method: endpoint.method,
      path,
    } as SdkV1Route;
  }),
];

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
const SERVER_SCOPE_ORDER = [use, config, read] as const;
/** Keep the established preferred-scope order for routes that predate the shared order. */
const SERVER_SCOPE_ORDER_OVERRIDES: Readonly<Record<string, readonly SandboxV1Scope[]>> = {
  'GET /v1/me': [use, read, config],
};

function serverRouteScopes(
  id: string,
  scopes: readonly SandboxV1Scope[]
): readonly SandboxV1Scope[] {
  const override = SERVER_SCOPE_ORDER_OVERRIDES[id];
  if (override !== undefined) return override;
  return SERVER_SCOPE_ORDER.filter(scope => scopes.includes(scope));
}

const routeScopes: Record<string, readonly SandboxV1Scope[]> = Object.fromEntries(
  Object.values(sdkRoutes).map(endpoint => {
    const path = sdkRoutePath(endpoint);
    const id = `${endpoint.method} ${path}`;
    return [id, serverRouteScopes(id, endpoint.scopes)];
  })
);
routeScopes[OPENAPI_ROUTE.id] = [];

export const SANDBOX_V1_ROUTE_SCOPES = routeScopes as Readonly<
  Record<V1RouteId, readonly SandboxV1Scope[]>
>;

export function scopesForRoute(id: V1RouteId): readonly SandboxV1Scope[] {
  return SANDBOX_V1_ROUTE_SCOPES[id];
}
