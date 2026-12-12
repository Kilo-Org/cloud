import { z } from 'zod';
import { KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE } from './scopes';
import { SubjectSchema } from './subjects';

export const UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH =
  '/internal/selected-organization-grants/mcp/current';

export const SelectedOrganizationMcpCurrentRequestSchema = z.strictObject({
  subject: SubjectSchema,
  grantId: z.uuid(),
  clientId: z.url({ protocol: /^https$/ }).max(2048),
  organizationId: z.uuid(),
  scope: z.literal(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE),
});
export type SelectedOrganizationMcpCurrentRequest = z.infer<
  typeof SelectedOrganizationMcpCurrentRequestSchema
>;
