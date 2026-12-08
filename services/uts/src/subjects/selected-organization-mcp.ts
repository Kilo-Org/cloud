import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type SelectedOrganizationMcpCurrentRequest,
} from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { identityStoreBinding } from '../grants/binding';
import { selectedOrgMcpGrantIsCurrent } from '../grants/third-party-refresh';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';

export function selectedOrganizationMcpCurrent(
  env: { IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'> },
  ctx: WaitUntil,
  ports: AuthorityPorts
) {
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return undefined;
  return async (request: SelectedOrganizationMcpCurrentRequest) => ({
    current:
      request.scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE &&
      (await withIdentityStore(binding.connectionString, ctx, async store => {
        const authority = await resolveOrgAuthorityOrNull(
          ports,
          request.subject,
          request.organizationId
        );
        return store.transaction(tx =>
          selectedOrgMcpGrantIsCurrent(
            tx,
            authority,
            request.subject,
            request.grantId,
            request.clientId,
            request.organizationId
          )
        );
      })),
  });
}
