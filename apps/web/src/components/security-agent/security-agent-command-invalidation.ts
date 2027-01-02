import {
  deletedSecurityAgentFindingsScopes,
  getSecurityCommandInvalidationScopes,
  type SecurityCommandType,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';

export type SecurityAgentCommandType = SecurityCommandType;
export type SecurityAgentInvalidationScope = SecurityQueryScope;

export { deletedSecurityAgentFindingsScopes };

export function getSecurityAgentInvalidationScopesForCommand(
  commandType: SecurityAgentCommandType
): readonly SecurityAgentInvalidationScope[] {
  return getSecurityCommandInvalidationScopes(commandType);
}
