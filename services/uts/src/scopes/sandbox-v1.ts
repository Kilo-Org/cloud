/**
 * The rollout gate of the `/v1` Sandbox API credentials (design 2.1). A PAT for
 * `cloud-agent-next:sandboxes.v1.{read,use,config}` is minted only for a caller named in
 * `SANDBOX_V1_ENABLED_IDS`, so the CLI and the web BFF cannot hand out sandbox access before the
 * Worker serves it. Direct UTS issuance and BFF issuance read the same variable: the BFF refuses
 * before it calls UTS, and UTS refuses again here, so neither path bypasses the other.
 */
import {
  isSandboxV1Scope,
  readSandboxV1Allowlist,
  sandboxV1AllowlistAdmits,
  type SandboxV1Allowlist,
} from '@kilocode/uts-contracts';

export type { SandboxV1Allowlist };
export { readSandboxV1Allowlist };

/** The allowlist of a deployment that names none: no caller may mint a `/v1` sandbox PAT. */
export const NO_SANDBOX_V1_CALLERS: SandboxV1Allowlist = { any: false, ids: new Set() };

/**
 * Whether `accountId` (acting personally or for `orgId`) may mint a `/v1` sandbox PAT. An
 * organization id admits its members' PATs for that organization.
 */
export function admitsSandboxV1Issuance(
  allowlist: SandboxV1Allowlist,
  accountId: string,
  orgId: string | null
): boolean {
  return sandboxV1AllowlistAdmits(allowlist, accountId, orgId);
}

/** Whether `scope` belongs to the gated `/v1` capability set. */
export function isSandboxV1CredentialScope(scope: string): boolean {
  return isSandboxV1Scope(scope);
}
