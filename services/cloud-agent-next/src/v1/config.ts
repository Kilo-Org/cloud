/**
 * The `/v1` Sandbox API rollout configuration. Both lists are plain Worker secrets read from the
 * deployment, never from a request. An absent or empty list admits nobody, so the API stays off
 * until an operator names callers or `*`.
 */

import {
  readSandboxV1Allowlist,
  sandboxV1AllowlistAdmits,
  type SandboxV1Allowlist,
} from '@kilocode/uts-contracts';

export { readSandboxV1Allowlist };
export { readSandboxV1Allowlist as readAllowlist };
export type { SandboxV1Allowlist };

/** Whether `userId` acting personally or for `orgId` may use `/v1` compute. */
export function allowlistAdmits(
  allowlist: SandboxV1Allowlist,
  userId: string,
  orgId: string | null
): boolean {
  return sandboxV1AllowlistAdmits(allowlist, userId, orgId);
}
