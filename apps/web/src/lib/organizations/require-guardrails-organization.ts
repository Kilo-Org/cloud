import {
  GUARDRAILS_UNAVAILABLE_MESSAGE,
  isKiloEncryptEnabled,
} from '@kilocode/app-shared/organizations';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { TRPCError } from '@trpc/server';

export async function requireGuardrailsOrganization(organizationId: string) {
  const organization = await getOrganizationById(organizationId);
  if (!organization) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
  }
  if (!isKiloEncryptEnabled(organization.settings)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: GUARDRAILS_UNAVAILABLE_MESSAGE,
    });
  }
  return organization;
}
