import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type SelectedOrganizationMcpCurrentRequest,
} from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { identityStoreBinding } from '../grants/binding';
import { selectedOrgMcpGrantIsCurrent } from '../grants/third-party-refresh';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import { authorityAnswerVersion, membershipAuthorityFenced } from './selected-sso';

export function selectedOrganizationMcpCurrent(
  env: { IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'> },
  ctx: WaitUntil,
  ports: AuthorityPorts
) {
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return undefined;
  return async (request: SelectedOrganizationMcpCurrentRequest) => {
    if (request.scope !== KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE) return { current: false };
    // The MCP scope always carries the selected organization's proof, even under an optional
    // policy, so the authority is resolved even where the policy does not require SSO. Resolve it
    // before opening the store so no database connection is held across the remote HTTP reads.
    const authority = await resolveOrgAuthorityOrNull(
      ports,
      request.subject,
      request.organizationId,
      { requireSsoAuthority: true }
    );
    if (authority === null || authority.kind === 'not_member') return { current: false };
    const current = await withIdentityStore(binding.connectionString, ctx, store =>
      store.transaction(async tx => {
        if (await membershipAuthorityFenced(tx, request.subject, authorityAnswerVersion(authority)))
          return false;
        // The fence above already checked the authority version under the shared subject lock;
        // the grant check then locks and verifies the grant and browser session rows together.
        return await selectedOrgMcpGrantIsCurrent(
          tx,
          authority,
          request.subject,
          request.grantId,
          request.clientId,
          request.organizationId,
          { versionFenceChecked: true }
        );
      })
    );
    return { current };
  };
}
