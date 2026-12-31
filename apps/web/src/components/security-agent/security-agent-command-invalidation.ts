import {
  DELETED_SECURITY_FINDINGS_INVALIDATION_SCOPES,
  getSecurityCommandInvalidationScopes,
  type SecurityCommandType,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';

export type SecurityAgentCommandType = SecurityCommandType;
export type SecurityAgentInvalidationScope = SecurityQueryScope;

// Re-exported from the shared contract so web and mobile bulk deletion stay aligned.
export const deletedSecurityAgentFindingsScopes = DELETED_SECURITY_FINDINGS_INVALIDATION_SCOPES;

export function getSecurityAgentInvalidationScopesForCommand(
  commandType: SecurityAgentCommandType
): readonly SecurityAgentInvalidationScope[] {
  return getSecurityCommandInvalidationScopes(commandType);
}
