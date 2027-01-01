import type { KiloOrganizationOption } from './kilo-api-client';

const hasOrganization = (
  organizations: KiloOrganizationOption[],
  organizationId: string
): boolean => organizations.some(organization => organization.id === organizationId);

export const getSelectableOrganizationId = ({
  organizations,
  selectedOrganizationId,
}: {
  organizations: KiloOrganizationOption[];
  selectedOrganizationId: string;
}): string =>
  selectedOrganizationId !== '' && hasOrganization(organizations, selectedOrganizationId)
    ? selectedOrganizationId
    : '';
