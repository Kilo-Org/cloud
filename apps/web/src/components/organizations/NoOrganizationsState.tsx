import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Building2, Users, PiggyBank } from 'lucide-react';
import { OrganizationsList } from './OrganizationsList';
import type { OrganizationCardOrg } from '@/components/organizations/OrganizationCard';

const EXAMPLE_ORGANIZATIONS: OrganizationCardOrg[] = [
  {
    organizationId: 'example-org-owner',
    organizationName: 'Acme Corporation',
    role: 'owner',
    memberCount: 8,
    created_at: new Date(2025, 10, 10).toISOString(),
    balance: 12750000,
    seatCount: {
      used: 6,
      total: 10,
    },
  },
  {
    organizationId: 'example-org-admin',
    organizationName: 'Tech Innovators Inc',
    role: 'admin',
    memberCount: 15,
    created_at: new Date(2025, 9, 10).toISOString(),
    balance: 0,
    seatCount: {
      used: 12,
      total: 20,
    },
  },
  {
    organizationId: 'example-org-billing-manager',
    organizationName: 'Design Systems Guild',
    role: 'billing_manager',
    memberCount: 6,
    created_at: new Date(2025, 8, 10).toISOString(),
    balance: 0,
    seatCount: {
      used: 4,
      total: 10,
    },
  },
  {
    organizationId: 'example-org-member',
    organizationName: 'Open Source Collective',
    role: 'member',
    memberCount: 24,
    created_at: new Date(2025, 7, 10).toISOString(),
    balance: 0,
    seatCount: {
      used: 24,
      total: 30,
    },
  },
];

export function NoOrganizationsState() {
  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="text-center">
        <h2 className="type-heading text-foreground">
          You&apos;re not part of any organizations yet
        </h2>
        <p className="type-body text-muted-foreground mt-2">
          Take Kilo on a free 14-day test drive for your team
        </p>
      </div>

      <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-6">
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2 px-1">
            <p className="text-muted-foreground text-sm">
              When you join an organization, you&apos;ll see them listed like this:
            </p>
            <Badge variant="outline" className="text-muted-foreground">
              Example preview
            </Badge>
          </div>
          <div className="pointer-events-none relative select-none" aria-hidden="true" inert>
            <OrganizationsList orgs={EXAMPLE_ORGANIZATIONS} />
          </div>
        </div>

        <Card className="bg-surface-raised w-full min-w-0">
          <CardContent className="p-6 text-center sm:p-8">
            <h3 className="type-heading text-foreground mb-6">Scale with Kilo Code teams</h3>

            <div className="grid gap-4 text-left md:grid-cols-3">
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <Building2 className="h-5 w-5" aria-hidden="true" />
                </div>
                <p className="text-foreground mb-2 font-semibold">Organization controls</p>
                <p className="text-muted-foreground text-sm">
                  Manage permissions, agent modes, and control model access across your
                  organization.
                </p>
              </div>
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <Users className="h-5 w-5" aria-hidden="true" />
                </div>
                <p className="text-foreground mb-2 font-semibold">Usage insights</p>
                <p className="text-muted-foreground text-sm">
                  Per-user and project analytics and organization productivity metrics to optimize
                  AI usage.
                </p>
              </div>
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <PiggyBank className="h-5 w-5" aria-hidden="true" />
                </div>
                <p className="text-foreground mb-2 font-semibold">Consolidated billing</p>
                <p className="text-muted-foreground text-sm">Centralized billing and invoicing.</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
