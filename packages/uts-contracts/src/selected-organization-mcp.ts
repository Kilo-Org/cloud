import type { z } from 'zod';
import { OrgPendingInteractionsMcpGrantSchema } from './org-pending-interactions';

export const UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH =
  '/internal/selected-organization-grants/mcp/current';

export const SelectedOrganizationMcpCurrentRequestSchema = OrgPendingInteractionsMcpGrantSchema;
export type SelectedOrganizationMcpCurrentRequest = z.infer<
  typeof SelectedOrganizationMcpCurrentRequestSchema
>;
