import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Building2, ChevronRight, PiggyBank, Users } from 'lucide-react';
import {
  getRoleIcon,
  getRoleBadgeVariant,
  getRoleLabel,
} from '@/lib/organizations/organization-shared-utils';
import { formatMicrodollars } from '@/lib/admin-utils';
import { ORGANIZATION_MANAGE_ROLES } from '@kilocode/app-shared/organizations';

export const ORGANIZATION_LIST_GRID =
  'lg:grid lg:grid-cols-[minmax(0,1fr)_9.5rem_7.5rem_10.5rem] lg:items-center lg:gap-4';

export type OrganizationCardOrg = {
  organizationId: string;
  organizationName: string;
  role: string;
  memberCount: number;
  balance: number;
  created_at: string;
  seatCount: {
    used: number;
    total: number;
  };
};

type OrganizationCardProps = {
  org: OrganizationCardOrg;
};

export function OrganizationCard({ org }: OrganizationCardProps) {
  const canManageWorkspace = ORGANIZATION_MANAGE_ROLES.some(role => role === org.role);
  const workspaceActionLabel = canManageWorkspace ? 'Manage workspace' : 'Open workspace';

  return (
    <Link
      prefetch={false}
      href={`/organizations/${encodeURIComponent(org.organizationId)}`}
      className={`group relative hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 items-center justify-between gap-3 p-4 transition-colors duration-150 group-last/org-row:rounded-b-xl focus-visible:z-10 focus-visible:ring-[3px] focus-visible:ring-inset focus-visible:outline-none motion-reduce:transition-none sm:gap-4 sm:px-5 sm:py-4 ${ORGANIZATION_LIST_GRID}`}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 lg:contents">
        <div className="bg-surface-overlay text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg lg:col-start-1 lg:row-start-1">
          <Building2 className="size-5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1 lg:col-start-1 lg:row-start-1 lg:pl-13">
          <h2 className="text-foreground min-w-0 max-w-full text-lg font-semibold break-words">
            {org.organizationName}
          </h2>
          {org.role === 'owner' && (
            <div className="text-muted-foreground mt-1 flex min-w-0 items-center gap-1 text-sm">
              <PiggyBank className="size-4 shrink-0" aria-hidden="true" />
              <span className="font-mono tabular-nums">{formatMicrodollars(org.balance)}</span>
            </div>
          )}
        </div>
        <div className="flex min-w-0 basis-full flex-wrap items-center gap-x-4 gap-y-1 pl-13 lg:contents">
          <div className="lg:col-start-2 lg:row-start-1">
            <Badge
              variant={getRoleBadgeVariant(org.role)}
              className="flex shrink-0 items-center gap-1 whitespace-nowrap"
            >
              {getRoleIcon(org.role)}
              {getRoleLabel(org.role)}
            </Badge>
          </div>
          <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm lg:col-start-3 lg:row-start-1">
            <Users className="size-4 shrink-0" aria-hidden="true" />
            <span className="tabular-nums">
              {org.memberCount} member{org.memberCount !== 1 ? 's' : ''}
            </span>
          </div>
        </div>
      </div>
      <span className="text-foreground group-hover:text-foreground group-focus-visible:text-foreground inline-flex min-h-11 shrink-0 items-center gap-1 text-sm font-medium whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none lg:col-start-4 lg:row-start-1 lg:justify-self-end">
        <span className="sr-only sm:not-sr-only">{workspaceActionLabel}</span>
        <ChevronRight
          className="text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground size-4 shrink-0 transition-[color,transform] duration-150 group-hover:translate-x-0.5 group-focus-visible:translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none"
          aria-hidden="true"
        />
      </span>
    </Link>
  );
}
