import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import type { InternalDeps } from './routes';
import { applyOrganizationAuthorityHold } from './sso-hold';

export function organizationAuthorityHold(
  env: Env,
  ctx: WaitUntil,
  config: UtsConfig
): InternalDeps['organizationHold'] {
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return undefined;
  return (request, workload) =>
    withIdentityStore(binding.connectionString, ctx, store =>
      applyOrganizationAuthorityHold(store, config.environment, workload, request)
    );
}
