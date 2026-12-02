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

export type UserRoute = keyof typeof AUTO_ROUTING_UTS_SCOPES;

const routes = {
  decide: { scope: AUTO_ROUTING_UTS_SCOPES.decide, requiresSession: true, org: 'forbidden' },
  evalPlan: { scope: AUTO_ROUTING_UTS_SCOPES.evalPlan, requiresSession: true, org: 'forbidden' },
  evalCase: { scope: AUTO_ROUTING_UTS_SCOPES.evalCase, requiresSession: true, org: 'forbidden' },
  evalResult: { scope: AUTO_ROUTING_UTS_SCOPES.evalResult, requiresSession: true, org: 'forbidden' },
} satisfies Record<UserRoute, UtsUserRoute>;

export const autoRoutingUserGate = createUtsUserGate({ audience: AUTO_ROUTING_UTS_AUDIENCE, routes });

export type AutoRoutingUtsEnv = {
  USER_BEARER_ACCEPT?: string;
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
};

export function userBearerEnv(env: AutoRoutingUtsEnv): UserBearerEnv {
  return { mode: env.USER_BEARER_ACCEPT, environment: env.WORKER_ENV, feed: env.UTS_FEED };
}

const MetadataSchema = ProtectedResourceMetadataSchema.omit({ resource_name: true });

// Both challenges name the same discovery path. Preserve the STS document when UTS is off,
// and advertise both issuers and scope sets when they are configured for the same origin.
export async function autoRoutingProtectedResourceMetadata(
  env: Env & AutoRoutingUtsEnv,
  sts: Response | null
): Promise<Response | null> {
  const uts = autoRoutingUserGate.metadata(userBearerEnv(env));
  if (!uts.ok) return sts;
  if (sts === null) return uts;

  const [stsData, utsData] = await Promise.all([sts.clone().json(), uts.json()]);
  const internal = MetadataSchema.parse(stsData);
  const user = MetadataSchema.parse(utsData);
  if (internal.resource !== user.resource) return sts;
  return Response.json(
    {
      ...internal,
      authorization_servers: [...internal.authorization_servers, ...user.authorization_servers],
      scopes_supported: [...internal.scopes_supported, ...user.scopes_supported],
    },
    { headers: sts.headers }
  );
}
