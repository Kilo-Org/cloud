import { Card, CardContent } from '@/components/ui/card';
import { SUPPORT_EMAIL } from '@kilocode/app-shared/support';
import { Building2, Users, PiggyBank } from 'lucide-react';
import { NewOrganizationButton } from '@/components/organizations/new/NewOrganizationButton';
import { OrganizationsList } from './OrganizationsList';
import type { OrganizationCardOrg } from '@/components/organizations/OrganizationCard';

export function NoOrganizationsState() {
  const canMakeOrgs = true;
  // Create fake organizations for preview
  const fakeOrganizations: OrganizationCardOrg[] = [
    {
      organizationId: 'fake-org-1',
      organizationName: 'Acme Corporation',
      role: 'owner',
      memberCount: 8,
      created_at: new Date(2025, 10, 10).toISOString(),
      balance: 12750000, // $127.50 in microdollars
      seatCount: {
        used: 6,
        total: 10,
      },
    },
    {
      organizationId: 'fake-org-2',
      organizationName: 'Tech Innovators Inc',
      role: 'member',
      memberCount: 15,
      created_at: new Date(2025, 9, 10).toISOString(),
      balance: 0, // Members don't see balance
      seatCount: {
        used: 12,
        total: 20,
      },
    },
  ];

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <div className="text-center">
        <h2 className="type-title text-foreground">
          You&apos;re not part of any organizations yet
        </h2>
      </div>

      <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-4">
        <Card className="w-full min-w-0">
          <CardContent className="p-6 text-center sm:p-8">
            <h3 className="type-heading text-foreground mb-6">Scale with Kilo Code teams</h3>

            <div className="mb-8 grid gap-4 text-left md:grid-cols-3">
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <Building2 className="h-5 w-5" aria-hidden="true" />
                </div>
                <h4 className="text-foreground mb-2 font-semibold">Organization controls</h4>
                <p className="text-muted-foreground text-sm">
                  Manage permissions, agent modes, and control model access across your
                  organization.
                </p>
              </div>
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <Users className="h-5 w-5" aria-hidden="true" />
                </div>
                <h4 className="text-foreground mb-2 font-semibold">Usage insights</h4>
                <p className="text-muted-foreground text-sm">
                  Per-user and project analytics and organization productivity metrics to optimize
                  AI usage.
                </p>
              </div>
              <div className="bg-surface-inset rounded-lg p-4">
                <div className="bg-surface-overlay text-foreground mb-3 flex h-10 w-10 items-center justify-center rounded-lg">
                  <PiggyBank className="h-5 w-5" aria-hidden="true" />
                </div>
                <h4 className="text-foreground mb-2 font-semibold">Consolidated billing</h4>
                <p className="text-muted-foreground text-sm">Centralized billing and invoicing.</p>
              </div>
            </div>

            {canMakeOrgs ? (
              <div className="flex flex-col items-center gap-4">
                <p className="text-center">Take Kilo on a free 14-day test drive for your team</p>
                <NewOrganizationButton />
              </div>
            ) : (
              <p className="text-muted-foreground mb-4">
                <a
                  href={`mailto:${SUPPORT_EMAIL}`}
                  className="text-primary hover:text-primary/80 focus-visible:ring-ring rounded-sm font-medium underline focus-visible:ring-[3px] focus-visible:outline-none"
                >
                  Contact our support team
                </a>{' '}
                to set up your organization
              </p>
            )}
          </CardContent>
        </Card>

        <div className="flex flex-col gap-3">
          <p className="text-muted-foreground px-1 text-sm">
            When you join an organization, you&apos;ll see them listed like this:
          </p>
          <div
            className="pointer-events-none relative select-none"
            style={{ filter: 'blur(1px)' }}
            aria-hidden="true"
            inert
          >
            <OrganizationsList orgs={fakeOrganizations} />
          </div>
        </div>
      </div>
    </div>
  );
}
