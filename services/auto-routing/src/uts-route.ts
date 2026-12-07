import {
  AUTO_ROUTING_UTS_AUDIENCE,
  AUTO_ROUTING_UTS_SCOPES,
  ProtectedResourceMetadataSchema,
} from '@kilocode/uts-contracts';
import {
  createUtsUserGate,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';

/** The four custom-router user routes. The path picks one; no request value does. */
export type CustomRouterRoute = keyof typeof AUTO_ROUTING_UTS_SCOPES;

/**
 * A route's contract in each organization context. `Personal` acts for the caller alone, so the
 * token must name no organization; `Organization` repeats the organization the request header
 * names, so the token must be bound to exactly that one.
 */
export type UtsRouteName = `${CustomRouterRoute}Personal` | `${CustomRouterRoute}Organization`;

function contract(scope: string, org: UtsUserRoute['org']): UtsUserRoute {
  return { scope, requiresSession: true, org };
}

/** Both contexts of each route share its scope, so a client asks for one scope per operation. */
export const CUSTOM_ROUTER_UTS_ROUTES = {
  decidePersonal: contract(AUTO_ROUTING_UTS_SCOPES.decide, 'forbidden'),
  decideOrganization: contract(AUTO_ROUTING_UTS_SCOPES.decide, 'required'),
  evalPlanPersonal: contract(AUTO_ROUTING_UTS_SCOPES.evalPlan, 'forbidden'),
  evalPlanOrganization: contract(AUTO_ROUTING_UTS_SCOPES.evalPlan, 'required'),
  evalCasePersonal: contract(AUTO_ROUTING_UTS_SCOPES.evalCase, 'forbidden'),
  evalCaseOrganization: contract(AUTO_ROUTING_UTS_SCOPES.evalCase, 'required'),
  evalResultPersonal: contract(AUTO_ROUTING_UTS_SCOPES.evalResult, 'forbidden'),
  evalResultOrganization: contract(AUTO_ROUTING_UTS_SCOPES.evalResult, 'required'),
} satisfies Record<UtsRouteName, UtsUserRoute>;

/** The contract a request's organization header selects: personal without one. */
export function utsRouteOf(route: CustomRouterRoute, organizationId: string | null): UtsRouteName {
  return organizationId === null ? `${route}Personal` : `${route}Organization`;
}

/** One gate per isolate, so its key set and feed copy serve every request. */
export const autoRoutingUserGate = createUtsUserGate({
  audience: AUTO_ROUTING_UTS_AUDIENCE,
  routes: CUSTOM_ROUTER_UTS_ROUTES,
});

/** The bindings the custom-router routes read for UTS. */
export type AutoRoutingUtsEnv = {
  WORKER_ENV?: string;
  /**
   * The feed Worker's `FeedReader` entrypoint, bound with this Worker's deployed name.
   * `wrangler types` cannot type an RPC entrypoint, so it declares a plain `Service`; the
   * contract is the `FeedReaderBinding` this Worker reads through it.
   */
  UTS_FEED?: UtsFeedBinding | Service;
};

/** The deployment's user-bearer configuration, from its own bindings only, never the request. */
export function userBearerEnv(env: AutoRoutingUtsEnv): UserBearerEnv {
  return { environment: env.WORKER_ENV, feed: env.UTS_FEED as UtsFeedBinding | undefined };
}

const MetadataSchema = ProtectedResourceMetadataSchema.omit({ resource_name: true });

/**
 * `GET /.well-known/oauth-protected-resource` for both credential families. The internal guard
 * serves the STS document at this one path, and every UTS challenge names it too, so a deployment
 * admitting both must publish one document naming both issuers and both scope sets. With one
 * family configured the other's document passes through unchanged, and with neither the answer is
 * null and the request continues to the guard.
 */
export async function autoRoutingProtectedResourceMetadata(
  env: Env & AutoRoutingUtsEnv,
  sts: Response | null
): Promise<Response | null> {
  const uts = autoRoutingUserGate.metadata(userBearerEnv(env));
  if (!uts.ok) return sts;
  if (sts === null) return uts;

  const internal = MetadataSchema.safeParse(await sts.clone().json());
  const user = MetadataSchema.safeParse(await uts.json());
  // Two resources cannot share one document. `resource` is fixed per family and both derive it
  // from this Worker's origin, so a difference is a configuration error: keep the STS answer.
  if (!internal.success || !user.success || internal.data.resource !== user.data.resource) {
    return sts;
  }
  return Response.json(
    {
      ...internal.data,
      authorization_servers: [
        ...new Set([...internal.data.authorization_servers, ...user.data.authorization_servers]),
      ],
      scopes_supported: [
        ...new Set([...internal.data.scopes_supported, ...user.data.scopes_supported]),
      ],
    },
    { headers: { 'cache-control': 'public, max-age=300' } }
  );
}
