import {
  DELETED_SECURITY_FINDINGS_SCOPES,
  getSecurityCommandInvalidationScopes,
  type SecurityCommandType,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';

export type SecurityAgentCommandType = SecurityCommandType;
export type SecurityAgentInvalidationScope = SecurityQueryScope;

export const deletedSecurityAgentFindingsScopes = DELETED_SECURITY_FINDINGS_SCOPES;

export function getSecurityAgentInvalidationScopesForCommand(
  commandType: SecurityAgentCommandType
): readonly SecurityAgentInvalidationScope[] {
  return getSecurityCommandInvalidationScopes(commandType);
}
