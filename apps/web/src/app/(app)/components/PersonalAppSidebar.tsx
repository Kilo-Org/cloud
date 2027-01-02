'use client';

import type { Sidebar } from '@/components/ui/sidebar';
import { useUser } from '@/hooks/useUser';
import { useKiloClawNavState } from '@/hooks/useKiloClaw';
import { useState } from 'react';
import {
  ChartColumnIncreasing,
  Coins,
  Receipt,
  User,
  Building2,
  Cable,
  Key,
  CreditCard,
  ScrollText,
} from 'lucide-react';
import OrganizationSwitcher from './OrganizationSwitcher';
import SidebarPromoBanner from './SidebarPromoBanner';
import { useKFactorySidebarAccess } from './use-kfactory-sidebar-access';
import AppSidebarShell from './AppSidebarShell';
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
import { usePathname } from 'next/navigation';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';

const SIDEBAR_PROMO_ELIGIBILITY_STALE_TIME_MS = 5 * 60_000;

type PersonalAppSidebarProps = React.ComponentProps<typeof Sidebar> & {
  kfactoryAvailable?: boolean;
};

export default function PersonalAppSidebar({
  kfactoryAvailable = false,
  ...props
}: PersonalAppSidebarProps) {
  const trpc = useTRPC();
  const { data: user, isLoading } = useUser();
  const kfactoryVisible = useKFactorySidebarAccess({ user, isLoading, kfactoryAvailable });
  const kiloClawNavStateQuery = useKiloClawNavState();
  const pathname = usePathname();
  const { data: sidebarPromoEligibility } = useQuery(
    trpc.kiloPass.getSidebarPromoEligibility.queryOptions(undefined, {
      staleTime: SIDEBAR_PROMO_ELIGIBILITY_STALE_TIME_MS,
    })
  );

  // Dashboard group
  const dashboardItems: SidebarNavItem[] = [
    {
      title: 'Your Profile',
      icon: User,
      url: '/profile',
    },
    {
      title: 'Organizations',
      icon: Building2,
      url: '/organizations',
    },
    {
      title: 'Usage',
      icon: ChartColumnIncreasing,
      url: '/usage',
    },
    {
      title: 'Request Logs',
      icon: ScrollText,
      url: '/request-logs',
    },
  ];

  // KiloClaw group
  const kiloClawItems = buildKiloClawMenuItems({
    showAgents: Boolean(user?.is_admin),
    showSubscription: true,
  });

  // Cloud group
  const cloudItems = buildCloudMenuItems('', { kfactoryVisible });

  // Account group
  const accountItems: SidebarNavItem[] = [
    {
      title: 'Subscriptions',
      icon: CreditCard,
      url: '/subscriptions',
    },
    {
      title: 'Integrations',
      icon: Cable,
      url: '/integrations',
    },
    {
      title: 'Invoices',
      icon: Receipt,
      url: '/invoices',
    },
    {
      title: 'Credits',
      icon: Coins,
      url: '/credits',
    },
    {
      title: 'Bring Your Own Key (BYOK)',
      icon: Key,
      url: '/byok',
    },
  ];

  const kiloClawBaseUrl = '/claw';
  const {
    hasActiveInstance: hasKiloClawInstance,
    hasSubscription: hasKiloClawSubscription,
    isKiloClawPath,
  } = getKiloClawNavigationState({
    pathname,
    baseUrl: kiloClawBaseUrl,
    navStateQuery: kiloClawNavStateQuery,
    hasSubscription: kiloClawNavStateQuery.data?.hasCurrentPersonalSubscription ?? false,
  });
  const shouldShowKiloClaw = hasKiloClawInstance || hasKiloClawSubscription;
  const [sidebarMenuOverride, setSidebarMenuOverride] = useState<{
    pathname: string;
    menu: SidebarMenuMode;
  } | null>(null);
  const sidebarMenu: SidebarMenuMode =
    hasKiloClawInstance && sidebarMenuOverride?.pathname === pathname
      ? sidebarMenuOverride.menu
      : isKiloClawPath && hasKiloClawInstance
        ? 'kiloClaw'
        : 'main';

  const kiloClawEntryItems = buildKiloClawEntryItems({
    shouldShow: shouldShowKiloClaw,
    hasActiveInstance: hasKiloClawInstance,
    isActive: isKiloClawPath,
    onOpenKiloClaw: () => setSidebarMenuOverride({ pathname, menu: 'kiloClaw' }),
    fallbackUrl: `${kiloClawBaseUrl}/new`,
  });

  const backItems = buildKiloClawBackItems(() =>
    setSidebarMenuOverride({ pathname, menu: 'main' })
  );

  const allUrls = buildSidebarAllUrls(
    kiloClawBaseUrl,
    dashboardItems,
    kiloClawItems,
    cloudItems,
    accountItems
  );

  return (
    <AppSidebarShell
      {...props}
      organizationSwitcher={<OrganizationSwitcher />}
      workspaceContextLabel="Personal workspace"
      sidebarMenu={sidebarMenu}
      backItems={backItems}
      kiloClawItems={kiloClawItems}
      dashboardItems={dashboardItems}
      kiloClawEntryItems={kiloClawEntryItems}
      cloudItems={cloudItems}
      accountItems={accountItems}
      allUrls={allUrls}
      user={user}
      isLoading={isLoading}
      banner={sidebarPromoEligibility?.showPromoBanner ? <SidebarPromoBanner /> : null}
    />
  );
}
