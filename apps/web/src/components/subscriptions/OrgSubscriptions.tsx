'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageLayout } from '@/components/PageLayout';
import { useTRPC } from '@/lib/trpc/utils';
import { isSeatsTerminal } from './helpers';
import { TerminalToggle } from './TerminalToggle';
import { SeatsGroup } from './seats/SeatsGroup';
import { OrgKiloPassGroup } from './org-kilo-pass/OrgKiloPassGroup';
import type { OrganizationPlan } from '@kilocode/web-shared/lib/organizations/organization-types';

export function OrgSubscriptions({
  organizationId,
  organizationName,
  organizationPlan,
}: {
  organizationId: string;
  organizationName: string;
  organizationPlan: OrganizationPlan;
}) {
  const [showTerminal, setShowTerminal] = useState(false);
  const trpc = useTRPC();
  const subscriptionQuery = useQuery(
    trpc.organizations.subscription.get.queryOptions(
      { organizationId },
      { enabled: !!organizationId }
    )
  );
  // Shares the OrgKiloPassGroup summary query cache; used only to surface the
  // "Show ended" toggle when an ended org-pass agreement exists.
  const kiloPassSummaryQuery = useQuery(
    trpc.organizations.kiloPass.summary.queryOptions(
      { organizationId },
      { enabled: !!organizationId }
    )
  );

  const hasTerminalSubscriptions =
    (subscriptionQuery.data?.subscription != null &&
      isSeatsTerminal(subscriptionQuery.data.subscription.status)) ||
    kiloPassSummaryQuery.data?.commercialState === 'ended';

  return (
    <PageLayout
      title="Subscriptions"
      subtitle={`Manage subscriptions for ${organizationName || 'your organization'}.`}
      headerActions={
        hasTerminalSubscriptions ? (
          <TerminalToggle
            label="Show ended"
            checked={showTerminal}
            onCheckedChange={setShowTerminal}
          />
        ) : null
      }
    >
      <SeatsGroup
        organizationId={organizationId}
        organizationPlan={organizationPlan}
        showTerminal={showTerminal}
        addOn={
          <OrgKiloPassGroup organizationId={organizationId} showTerminal={showTerminal} unframed />
        }
      />
    </PageLayout>
  );
}
