import type { OrganizationCardOrg } from './OrganizationCard';
import { OrganizationCard } from './OrganizationCard';

type IncompleteOrganization = {
  id: string;
  name: string;
  created_at: string;
};

type OrganizationsListProps = {
  orgs: OrganizationCardOrg[];
  incompleteOrgs?: IncompleteOrganization[];
};

export function OrganizationsList({ orgs }: OrganizationsListProps) {
  return (
    <ul className="bg-surface-raised border-border min-w-0 divide-y divide-border rounded-xl border">
      {orgs.map(org => (
        <li key={org.organizationId} className="min-w-0">
          <OrganizationCard org={org} />
        </li>
      ))}
    </ul>
  );
}
