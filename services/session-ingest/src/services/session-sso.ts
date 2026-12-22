import type { Context } from 'hono';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';

import type { Env } from '../env';
import type { ApiContext } from '../routes/api';

export type LegacyInteractiveSessionSsoResult = 'admitted' | 'sso_required' | 'unavailable';

/**
 * The live organization SSO decision for a personal interactive legacy credential reading or
 * mutating a session that resolves into an organization. A credential that binds no organization
 * proves nothing about the resolved session's organization, so it is checked with no token
 * organization and no AMR.
 */
export async function evaluateLegacyInteractiveSessionSso(
  env: Pick<Env, 'HYPERDRIVE'>,
  enabled: boolean,
  organizationId: string | null | undefined,
  db?: Pick<WorkerDb, 'select'>
): Promise<LegacyInteractiveSessionSsoResult> {
  if (!enabled || organizationId === null || organizationId === undefined) return 'admitted';
  try {
    const admitted = await admitsInteractiveOrganizationCredential(
      db ?? getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 }),
      { organizationId, amr: undefined }
    );
    return admitted ? 'admitted' : 'sso_required';
  } catch {
    return 'unavailable';
  }
}

export function legacyInteractiveSsoResponse(
  c: Context<ApiContext>,
  result: Exclude<LegacyInteractiveSessionSsoResult, 'admitted'>
): Response {
  if (result === 'sso_required') {
    return c.json({ success: false, error: 'sso_required' }, 403, {
      'cache-control': 'no-store',
    });
  }
  return c.json({ success: false, error: 'Service temporarily unavailable' }, 503, {
    'cache-control': 'no-store',
    'retry-after': '5',
  });
}

/**
 * Returns the refusal for a session that resolved into an organization when the request carries a
 * personal interactive legacy credential, or null when the request may proceed.
 */
export async function enforceLegacyInteractiveSessionSso(
  c: Context<ApiContext>,
  organizationId: string | null | undefined
): Promise<Response | null> {
  const result = await evaluateLegacyInteractiveSessionSso(
    c.env,
    c.get('legacyInteractiveSso') === true,
    organizationId
  );
  return result === 'admitted' ? null : legacyInteractiveSsoResponse(c, result);
}
