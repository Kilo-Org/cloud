import Link from 'next/link';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Building2, Users, PiggyBank } from 'lucide-react';
import {
  getRoleIcon,
  getRoleBadgeVariant,
  getRoleLabel,
} from '@/lib/organizations/organization-shared-utils';
import { formatMicrodollars } from '@/lib/admin-utils';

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
  return (
    <Link
      prefetch={false}
      href={`/organizations/${encodeURIComponent(org.organizationId)}`}
      className="group block w-full min-w-0 rounded-xl focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:outline-none"
    >
      <Card className="hover:border-border-strong hover:bg-surface-hover w-full min-w-0 transition-colors duration-150 motion-reduce:transition-none">
        <CardContent className="p-4 sm:p-6">
          <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-4">
              <div className="shrink-0">
                <div className="bg-surface-overlay text-foreground flex h-12 w-12 items-center justify-center rounded-lg">
                  <Building2 className="h-6 w-6" aria-hidden="true" />
                </div>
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
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
                  <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm">
                    <Users className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span className="tabular-nums">
                      {org.memberCount} member{org.memberCount !== 1 ? 's' : ''}
                    </span>
                  </div>
                  {org.role === 'owner' && (
                    <div className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm">
                      <PiggyBank className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span className="font-mono tabular-nums">
                        {formatMicrodollars(org.balance)}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
            <span className="text-muted-foreground group-hover:text-foreground group-focus-visible:text-foreground inline-flex min-h-11 shrink-0 items-center self-start text-sm whitespace-nowrap transition-colors duration-150 motion-reduce:transition-none sm:self-center">
              View details →
            </span>
          </div>
        </CardContent>
      </Card>
    </Link>
  );
}
