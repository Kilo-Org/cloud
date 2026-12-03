import {
  SelectedOrganizationCurrentResponseSchema,
  type SelectedOrganizationMobileCurrentRequest,
} from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env } from '../env';
import { identityStoreBinding } from '../grants/binding';

export function selectedOrganizationMobileCurrent(env: Env, ctx: WaitUntil) {
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return undefined;
  return async (request: SelectedOrganizationMobileCurrentRequest) => {
    const result = await withIdentityStore(binding.connectionString, ctx, store =>
      store.maybeOne(
        {
          text: 'SELECT uts.selected_org_mobile_grant_is_current($1, $2, $3, $4, $5) AS current',
          values: [
            request.subject,
            request.grantId,
            request.clientId,
            request.organizationId,
            request.scope,
          ],
        },
        SelectedOrganizationCurrentResponseSchema
      )
    );
    if (result === null) throw new Error('Selected organization grant lookup returned no row');
    return result;
  };
}
