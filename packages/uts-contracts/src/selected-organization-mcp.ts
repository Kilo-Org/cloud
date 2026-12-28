import type { z } from 'zod';
import { McpOrgPendingInteractionsGrantSchema } from './org-pending-interactions';

export const UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH =
  '/internal/selected-organization-grants/mcp/current';

export const SelectedOrganizationMcpCurrentRequestSchema = McpOrgPendingInteractionsGrantSchema;
export type SelectedOrganizationMcpCurrentRequest = z.infer<
  typeof SelectedOrganizationMcpCurrentRequestSchema
>;
