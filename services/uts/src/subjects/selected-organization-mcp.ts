import { KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE, type SelectedOrganizationMcpCurrentRequest } from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { selectedOrgMcpGrantIsCurrent } from '../grants/third-party-refresh';

export function selectedOrganizationMcpCurrent(
  env: { IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'> },
  ctx: WaitUntil
) {
  const connectionString = env.IDENTITY_STORE?.connectionString;
  if (connectionString === undefined) return undefined;
  return async (request: SelectedOrganizationMcpCurrentRequest) => ({
    current: request.scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE &&
      await withIdentityStore(connectionString, ctx, store => store.transaction(tx =>
        selectedOrgMcpGrantIsCurrent(tx, request.subject, request.grantId, request.clientId, request.organizationId)
      )),
  });
}
