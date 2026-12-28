import type { OrganizationCardOrg } from './OrganizationCard';
import { ORGANIZATION_LIST_GRID, OrganizationCard } from './OrganizationCard';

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
  const organizationCountLabel = `${orgs.length} organization${orgs.length === 1 ? '' : 's'}`;

  return (
    <div className="bg-surface-raised border-border min-w-0 overflow-hidden rounded-xl border">
      <div className={`border-border border-b px-4 py-2.5 sm:px-5 ${ORGANIZATION_LIST_GRID}`}>
        <span className="type-eyebrow text-muted-foreground tabular-nums">
          {organizationCountLabel}
        </span>
        <span className="type-eyebrow text-muted-foreground hidden lg:block" aria-hidden="true">
          Role
        </span>
        <span className="type-eyebrow text-muted-foreground hidden lg:block" aria-hidden="true">
          Members
        </span>
      </div>
      <ul className="min-w-0 divide-y divide-border">
        {orgs.map(org => (
          <li key={org.organizationId} className="group/org-row min-w-0">
            <OrganizationCard org={org} />
          </li>
        ))}
      </ul>
    </div>
  );
}
