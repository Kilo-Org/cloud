import type { Context } from 'hono';
import {
  checkLegacyOrganizationSso,
  type LegacyOrganizationSsoContext,
  type LegacyOrganizationSsoOutcome,
} from '../services/legacy-organization-sso';
import type { ApiContext } from './api';

export function readLegacyOrganizationSsoRequest(
  c: Context<ApiContext>
): LegacyOrganizationSsoContext {
  const legacyInteractive = c.get('legacyInteractive');
  const legacyOrganizationId = c.get('legacyOrganizationId');
  const legacySsoOrganizationId = c.get('legacySsoOrganizationId');
  return {
    ...(legacyInteractive !== undefined && { legacyInteractive }),
    ...(legacyOrganizationId !== undefined && { legacyOrganizationId }),
    ...(legacySsoOrganizationId !== undefined && { legacySsoOrganizationId }),
  };
}

export function legacyOrganizationSsoRefusal(
  c: Context<ApiContext>,
  outcome: LegacyOrganizationSsoOutcome
): Response | null {
  if (outcome === 'admitted') return null;
  if (outcome === 'sso_required') {
    return c.json({ success: false, error: 'sso_required' }, 403, {
      'cache-control': 'no-store',
    });
  }
  return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
    'cache-control': 'no-store',
    'retry-after': '5',
  });
}

export async function enforceLegacyOrganizationSso(
  c: Context<ApiContext>,
  organizationId: string | null | undefined
): Promise<Response | null> {
  const outcome = await checkLegacyOrganizationSso({
    connectionString: c.env.HYPERDRIVE.connectionString,
    kiloUserId: c.get('user_id'),
    organizationId,
    ...readLegacyOrganizationSsoRequest(c),
  });
  return legacyOrganizationSsoRefusal(c, outcome);
}
