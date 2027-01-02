'use client';

import type { Sidebar } from '@/components/ui/sidebar';
import { useUser } from '@/hooks/useUser';
import {
  Bot,
  Building,
  ChartColumnIncreasing,
  Layers,
  Route,
  Activity,
  Sliders,
  Sparkles,
  Cable,
  Users,
  CreditCard,
  Key,
  UsersRound,
  Network,
  ScrollText,
} from 'lucide-react';
import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import OrganizationSwitcher from './OrganizationSwitcher';
import { useEffectiveOrganizationRole } from '@/components/organizations/OrganizationContextWrapper';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { useOrgKiloClawNavState } from '@/hooks/useOrgKiloClaw';
import AppSidebarShell from './AppSidebarShell';
import { useKFactorySidebarAccess } from './use-kfactory-sidebar-access';
import {
  buildCloudMenuItems,
  buildKiloClawBackItems,
  buildKiloClawEntryItems,
  buildKiloClawMenuItems,
  buildSidebarAllUrls,
  getKiloClawNavigationState,
  type SidebarNavItem,
  type SidebarMenuMode,
} from './sidebar-navigation';
import {
  canManageOrganizationBilling,
  canViewOrganizationAuditLogs,
} from '@kilocode/app-shared/organizations';

type OrganizationAppSidebarProps = React.ComponentProps<typeof Sidebar> & {
  organizationId: string;
  kfactoryAvailable?: boolean;
};

export default function OrganizationAppSidebar({
  organizationId,
  kfactoryAvailable = false,
  ...props
}: OrganizationAppSidebarProps) {
  const { data: user, isLoading } = useUser();
  const kfactoryVisible = useKFactorySidebarAccess({
    user,
    isLoading,
    kfactoryAvailable,
    organizationId,
  });
  const pathname = usePathname();
  // Fetch full organization data to access settings
  const { data: organizationData, isLoading: isOrganizationLoading } =
    useOrganizationWithMembers(organizationId);
  const kiloClawNavStateQuery = useOrgKiloClawNavState(organizationId);

  // Get current organization role and data
  const currentOrg = organizationData;
  const actualRole = currentOrg?.callerRole;

  // Use the canonical effective role and admin status so sidebar gates agree with page gates.
  const { userRole: currentRole, isKiloAdmin } = useEffectiveOrganizationRole(actualRole);

  // Show welcome if organization was created less than a week ago OR if currently on welcome page
  const showWelcome = useMemo(() => {
    if (pathname.includes('/welcome')) return true;
    // Otherwise, show if organization was created less than a week ago
    if (!currentOrg?.created_at) return false;

    const orgCreationDate = new Date(currentOrg.created_at).getTime();
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000; // 7 days in milliseconds

    return orgCreationDate > oneWeekAgo;
  }, [currentOrg?.created_at, pathname]);

  const hasOwnerLevelAccess = canManageOrganizationBilling(currentRole);

  // Dashboard group
  const dashboardItems: SidebarNavItem[] = [
    ...(showWelcome
      ? [
          {
            title: 'Welcome',
            icon: Sparkles,
            url: `/organizations/${organizationId}/welcome`,
          },
        ]
      : []),
    {
      title: 'Organization',
      icon: Building,
      url: `/organizations/${organizationId}`,
    },
    {
      title: 'Usage',
      icon: ChartColumnIncreasing,
      url: `/organizations/${organizationId}/usage-details?view=ai-usage`,
    },
    ...(hasOwnerLevelAccess
      ? [
          {
            title: 'Request Logs',
            icon: ScrollText,
            url: `/organizations/${organizationId}/request-logs`,
          },
        ]
      : []),
    ...(hasOwnerLevelAccess && currentOrg?.parent_organization_id === null
      ? [
          {
            title: 'Sub-organizations',
            icon: Network,
            url: `/organizations/${organizationId}/sub-organizations`,
          },
        ]
      : []),
  ];

  // KiloClaw group
  const kiloClawItems = buildKiloClawMenuItems({
    basePath: `/organizations/${organizationId}`,
    showAgents: isKiloAdmin,
  });

  // Cloud group
  const cloudItems = buildCloudMenuItems(`/organizations/${organizationId}`, {
    kfactoryVisible,
  });

  // Account group
  const accountItems: SidebarNavItem[] = [
    ...(currentOrg?.plan === 'enterprise'
      ? [
          {
            title: 'Groups / Policies',
            icon: UsersRound,
            url: `/organizations/${organizationId}/groups`,
          },
        ]
      : []),
    ...(hasOwnerLevelAccess
      ? [
          {
            title: 'Subscriptions',
            icon: Users,
            url: `/organizations/${organizationId}/subscriptions`,
          },
        ]
      : []),
    {
      title: 'Integrations',
      icon: Cable,
      url: `/organizations/${organizationId}/integrations`,
    },
    ...(currentRole === 'owner' || currentRole === 'admin'
      ? [
          {
            title: 'Service Accounts',
            icon: Bot,
            url: `/organizations/${organizationId}/service-accounts`,
          },
        ]
      : []),
    ...(hasOwnerLevelAccess && currentOrg
      ? [
          {
            title: currentOrg.plan === 'enterprise' ? 'Model Access' : 'Auto routing',
            icon: currentOrg.plan === 'enterprise' ? Layers : Route,
            url: `/organizations/${organizationId}/providers-and-models`,
          },
        ]
      : []),
    {
      title: 'Custom Modes',
      icon: Sliders,
      url: `/organizations/${organizationId}/custom-modes`,
    },
    ...(canViewOrganizationAuditLogs(currentRole, currentOrg?.plan)
      ? [
          {
            title: 'Audit Logs',
            icon: Activity,
            url: `/organizations/${organizationId}/audit-logs`,
          },
        ]
      : []),
    ...(hasOwnerLevelAccess
      ? [
          {
            title: 'Invoices',
            icon: CreditCard,
            url: `/organizations/${organizationId}/payment-details`,
          },
        ]
      : []),
    // The ChatGPT connection is personal, so any member can manage their own for
    // the organization and sees only that card. The pasted-key manager stays
    // owner/admin only.
    {
      title: 'Bring Your Own Key (BYOK)',
      icon: Key,
      url: `/organizations/${organizationId}/byok`,
    },
  ];

  const kiloClawBaseUrl = `/organizations/${organizationId}/claw`;
  const {
    hasActiveInstance: hasKiloClawInstance,
    hasSubscription: hasKiloClawSubscription,
    isKiloClawPath,
  } = getKiloClawNavigationState({
    pathname,
    baseUrl: kiloClawBaseUrl,
    navStateQuery: kiloClawNavStateQuery,
    hasSubscription: kiloClawNavStateQuery.data?.hasCurrentSubscription ?? false,
  });
  const shouldShowKiloClaw = hasKiloClawSubscription;
  const [sidebarMenu, setSidebarMenu] = useState<SidebarMenuMode>(
    isKiloClawPath && hasKiloClawInstance ? 'kiloClaw' : 'main'
  );

  useEffect(() => {
    setSidebarMenu(isKiloClawPath && hasKiloClawInstance ? 'kiloClaw' : 'main');
  }, [hasKiloClawInstance, isKiloClawPath]);

  const kiloClawEntryItems = buildKiloClawEntryItems({
    shouldShow: shouldShowKiloClaw,
    hasActiveInstance: hasKiloClawInstance,
    isActive: isKiloClawPath,
    onOpenKiloClaw: () => setSidebarMenu('kiloClaw'),
  });

  const backItems = buildKiloClawBackItems(() => setSidebarMenu('main'));

  const allUrls = buildSidebarAllUrls(
    kiloClawBaseUrl,
    dashboardItems,
    kiloClawItems,
    cloudItems,
    accountItems
  );

  // Determine if we should show the OrganizationSwitcher
  // Hide it when an admin user is viewing an organization they're not a member of
  const shouldShowOrganizationSwitcher = !isKiloAdmin || currentOrg;

  return (
    <AppSidebarShell
      {...props}
      organizationSwitcher={
        shouldShowOrganizationSwitcher ? (
          <OrganizationSwitcher organizationId={organizationId} />
        ) : null
      }
      workspaceContextLabel="Organization workspace"
      sidebarMenu={sidebarMenu}
      backItems={backItems}
      kiloClawItems={kiloClawItems}
      dashboardItems={dashboardItems}
      kiloClawEntryItems={kiloClawEntryItems}
      cloudItems={cloudItems}
      accountItems={accountItems}
      accountLoading={Boolean(isOrganizationLoading) && !currentOrg}
      allUrls={allUrls}
      user={user}
      isLoading={isLoading}
    />
  );
}
