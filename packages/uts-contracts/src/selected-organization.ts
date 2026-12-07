import { z } from 'zod';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE } from './scopes';
import { SubjectSchema } from './subjects';

export const UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE =
  'uts:selected-organization-grants.current';
export const UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH =
  '/internal/selected-organization-grants/mobile/current';

export const SelectedOrganizationMobileCurrentRequestSchema = z.strictObject({
  subject: SubjectSchema,
  grantId: z.uuid(),
  clientId: z.literal(KILO_MOBILE_CLIENT_ID),
  organizationId: z.uuid(),
  scope: z.literal(KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE),
});
export type SelectedOrganizationMobileCurrentRequest = z.infer<
  typeof SelectedOrganizationMobileCurrentRequestSchema
>;

export const SelectedOrganizationCurrentResponseSchema = z.strictObject({ current: z.boolean() });
