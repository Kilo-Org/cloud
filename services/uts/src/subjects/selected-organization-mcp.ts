import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type SelectedOrganizationMcpCurrentRequest,
} from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { identityStoreBinding } from '../grants/binding';
import { selectedOrgMcpGrantIsCurrent } from '../grants/third-party-refresh';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import { authorityAnswerFenced, subjectAuthorityHeld } from './selected-sso';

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
        // The MCP scope always carries the selected organization's proof, even under an optional
        // policy, so the authority is resolved even where the policy does not require SSO.
        const authority = await resolveOrgAuthorityOrNull(
          ports,
          request.subject,
          request.organizationId,
          { requireSsoAuthority: true }
        );
        return store.transaction(async tx => {
          if (await subjectAuthorityHeld(tx, request.subject)) return false;
          // Read-only current check: a fenced (stale) answer reads as not current.
          if (await authorityAnswerFenced(tx, request.subject, authority)) return false;
          return await selectedOrgMcpGrantIsCurrent(
            tx,
            authority,
            request.subject,
            request.grantId,
            request.clientId,
            request.organizationId
          );
        });
      })),
  });
}
