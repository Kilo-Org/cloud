import { OrganizationAuthorityHoldCancelAnswerSchema } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import type { InternalDeps } from './routes';

export function organizationAuthorityHold(
  env: Env,
  ctx: WaitUntil,
  config: UtsConfig
): InternalDeps['organizationHold'] {
  if (
    env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE !== 'on' ||
    env.UTS_AUTHORITY_SYNC_MODE !== 'on' ||
    env.UTS_AUTHORITY_HOLD_MODE !== 'on' ||
    env.UTS_WEB_AUTHORITY_CALLERS !== 'on'
  )
    return undefined;
  const binding = identityStoreBinding(env);
  if (binding.kind !== 'ready') return undefined;
  return async (request, workload) => {
    const result = await withIdentityStore(binding.connectionString, ctx, store =>
      store.maybeOne(
        {
          text: `SELECT CASE WHEN result.outcome = 'refused' THEN
          jsonb_build_object('outcome', result.outcome, 'error', result.error)
          ELSE jsonb_strip_nulls(jsonb_build_object('outcome', result.outcome, 'intent_id', $3::jsonb->>'intent_id',
            'app_organization_id', $3::jsonb->>'app_organization_id', 'batch_digest', result.batch_digest))
          END AS receipt FROM uts.organization_authority_hold($1, $2, $3) AS result`,
          values: [config.environment, workload, JSON.stringify(request)],
        },
        z.object({ receipt: OrganizationAuthorityHoldCancelAnswerSchema })
      )
    );
    if (result === null) throw new Error('Organization authority hold produced no receipt');
    return result.receipt;
  };
}
