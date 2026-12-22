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
      className="group hover:bg-surface-hover focus-visible:ring-ring flex min-w-0 flex-col gap-3 rounded-xl p-4 transition-colors duration-150 focus-visible:z-10 focus-visible:ring-[3px] focus-visible:outline-none motion-reduce:transition-none sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-5 sm:py-4"
    >
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <div className="bg-surface-overlay border-border text-foreground flex size-10 shrink-0 items-center justify-center rounded-lg border">
          <Building2 className="size-5" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
            <h2 className="text-foreground min-w-0 max-w-full text-lg font-semibold break-words">
              {org.organizationName}
            </h2>
            <Badge
              variant={getRoleBadgeVariant(org.role)}
              className="flex shrink-0 items-center gap-1 whitespace-nowrap"
            >
              {getRoleIcon(org.role)}
              {getRoleLabel(org.role)}
            </Badge>
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1">
            <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm">
              <Users className="size-4 shrink-0" aria-hidden="true" />
              <span className="tabular-nums">
                {org.memberCount} member{org.memberCount !== 1 ? 's' : ''}
              </span>
            </div>
            {org.role === 'owner' && (
              <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm">
                <PiggyBank className="size-4 shrink-0" aria-hidden="true" />
                <span className="font-mono tabular-nums">{formatMicrodollars(org.balance)}</span>
              </div>
            )}
          </div>
        </div>
      </div>
      <span className="text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground inline-flex min-h-11 shrink-0 items-center gap-1 self-start text-sm font-medium whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none sm:self-center">
        {workspaceActionLabel}
        <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
      </span>
    </Link>
  );
}
