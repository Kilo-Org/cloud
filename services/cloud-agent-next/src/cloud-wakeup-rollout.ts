import { z } from 'zod';
import * as org from '@kilocode/app-shared/organizations';
import { logControlDiagnostic } from './sandbox-control/diagnostics.js';
import type { Env } from './types.js';

const orgIdsSchema = z.array(org.canonicalOrganizationIdSchema);

export function isCloudWakeupEnabledForOrg(
  env: Pick<Env, 'CLOUD_WAKEUP_ORG_IDS'>,
  orgId: string | null | undefined
): boolean {
  const raw = env.CLOUD_WAKEUP_ORG_IDS?.trim();
  if (!raw) return false;
  const parsed = orgIdsSchema.safeParse(raw.split(',').map(value => value.trim()));
  if (!parsed.success) {
    logControlDiagnostic('cloud_wakeup_org_allowlist_invalid', {}, 'warn', {
      coalesceIdentity: 'cloud_wakeup_org_allowlist_invalid',
    });
    return false;
  }
  return orgId != null && parsed.data.includes(org.normalizeOrganizationId(orgId));
}
