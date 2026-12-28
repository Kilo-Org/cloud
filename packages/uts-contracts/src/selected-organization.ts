import { STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT } from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { MobileOrgPendingInteractionsGrantSchema } from './org-pending-interactions';

export const UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE =
  STS_UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT.scope;
export const UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH =
  '/internal/selected-organization-grants/mobile/current';

export const SelectedOrganizationMobileCurrentRequestSchema =
  MobileOrgPendingInteractionsGrantSchema;
export type SelectedOrganizationMobileCurrentRequest = z.infer<
  typeof SelectedOrganizationMobileCurrentRequestSchema
>;

export const SelectedOrganizationCurrentResponseSchema = z.strictObject({ current: z.boolean() });
