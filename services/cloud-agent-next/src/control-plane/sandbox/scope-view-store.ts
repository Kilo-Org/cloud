import { z } from 'zod';
import type { SessionCredentialGrant } from '../../sandbox-control/session-credentials.js';
import { controlPlaneRouteSpecSchema } from '../../shared/control-plane-protocol.js';
import { ROUTE_STATES, readRouteIdentities, type RouteDatabase } from './routes.js';
import { buildScopeGrantView, type ScopeGrantView } from './scope-view.js';

const scopeMemberRouteSchema = z.object({
  sessionId: z.string(),
  state: z.enum(ROUTE_STATES),
  spec: z.object({
    kiloSessionId: controlPlaneRouteSpecSchema.shape.kiloSessionId,
    directory: controlPlaneRouteSpecSchema.shape.directory,
  }),
});

/** Read only the member identities used to authorize an adopted handle. */
export function readScopeGrantView(
  db: RouteDatabase,
  grant: SessionCredentialGrant
): ScopeGrantView {
  if (grant.members.length === 0) return buildScopeGrantView(grant, []);
  const rows = readRouteIdentities(
    db,
    grant.members.map(member => member.sessionId)
  );
  return buildScopeGrantView(grant, z.array(scopeMemberRouteSchema).parse(rows));
}
