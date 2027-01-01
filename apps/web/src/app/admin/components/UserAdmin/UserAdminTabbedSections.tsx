'use client';

import { useSearchParams, usePathname } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { UserDetailProps } from '@/types/admin';
import type { GuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import { UserAdminCreditGrant } from './UserAdminCreditGrant';
import { UserAdminCreditTransactions } from './UserAdminCreditTransactions';
import { UserAdminPaymentMethods } from './UserAdminPaymentMethods';
import { UserAdminUsageBilling } from './UserAdminUsageBilling';
import { UserAdminAccountInfo } from './UserAdminAccountInfo';
import { UserAdminNotes } from './UserAdminNotes';
import { UserAdminGdprRemoval } from './UserAdminGdprRemoval';
import { UserAdminReferrals } from './UserAdminReferrals';
import { UserAdminStytchFingerprints } from './UserAdminStytchFingerprints';
import { UserAdminInvoices } from './UserAdminInvoices';
import { UserAdminOrganizations } from './UserAdminOrganizations';
import { UserAdminKiloPass } from './UserAdminKiloPass';
import { UserAdminKiloClaw } from './UserAdminKiloClaw';
import { ReleaseEmailAddressButton } from './ReleaseEmailAddressButton';

const VALID_TABS = ['billing', 'organizations', 'kiloclaw', 'admin-tools'] as const;
type Tab = (typeof VALID_TABS)[number];
const isValidTab = (value: string | null): value is Tab =>
  value !== null && (VALID_TABS as readonly string[]).includes(value);

const tabTriggerClass =
  'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground rounded-none border-b-2 border-transparent px-0 py-3 text-sm font-medium transition-colors data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:bg-transparent data-[state=active]:shadow-none';

export function UserAdminTabbedSections(
  user: UserDetailProps & { promoCreditCategories: readonly GuiCreditCategory[] }
) {
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const searchParamsString = searchParams.toString();

  const [tabOverride, setTabOverride] = useState<{
    searchParamsString: string;
    tab: Tab;
  } | null>(null);
  let activeTabOverride = tabOverride;
  if (tabOverride && tabOverride.searchParamsString !== searchParamsString) {
    // URL-driven navigation (e.g. back/forward) supersedes local tab state.
    activeTabOverride = null;
    setTabOverride(null);
  }

  const tabParam = searchParams.get('tab');
  const urlTab: Tab = isValidTab(tabParam) ? tabParam : 'billing';
  const activeTab: Tab = activeTabOverride?.tab ?? urlTab;
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<Tab>>(() => new Set([activeTab]));

  useEffect(() => {
    setVisitedTabs(prev => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  const onTabChange = useCallback(
    (value: string) => {
      if (!isValidTab(value)) return;

      const params = new URLSearchParams(window.location.search);
      if (value === 'billing') {
        params.delete('tab');
      } else {
        params.set('tab', value);
      }
      const qs = params.toString();
      const nextUrl = `${pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (nextUrl !== currentUrl) {
        try {
          window.history.replaceState(window.history.state, '', nextUrl);
        } catch {
          // Restricted environments can reject history updates; tab state still updates.
        }
      }

      setTabOverride({ searchParamsString, tab: value });
    },
    [pathname, searchParamsString]
  );

  return (
    <div className="flex flex-col gap-6">
      {/* Account info — always visible above the tabs */}
      <UserAdminAccountInfo {...user} />

      <Tabs value={activeTab} onValueChange={onTabChange}>
        <TabsList className="h-auto w-full justify-start gap-6 rounded-none border-b bg-transparent p-0">
          <TabsTrigger value="billing" className={tabTriggerClass}>
            Billing
          </TabsTrigger>
          <TabsTrigger value="organizations" className={tabTriggerClass}>
            Organizations
          </TabsTrigger>
          <TabsTrigger value="kiloclaw" className={tabTriggerClass}>
            KiloClaw
          </TabsTrigger>
          <TabsTrigger value="admin-tools" className={tabTriggerClass}>
            Admin Tools
          </TabsTrigger>
        </TabsList>

        <TabsContent
          value="billing"
          forceMount={visitedTabs.has('billing') || undefined}
          hidden={activeTab !== 'billing'}
          className="mt-4 data-[state=inactive]:hidden"
        >
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-4">
            <UserAdminUsageBilling {...user} />
            <UserAdminCreditGrant {...user} promoCreditCategories={user.promoCreditCategories} />
            <UserAdminCreditTransactions {...user} />
            <UserAdminPaymentMethods {...user} />
            <UserAdminInvoices stripe_customer_id={user.stripe_customer_id} />
            <UserAdminKiloPass userId={user.id} />
          </div>
        </TabsContent>

        <TabsContent
          value="organizations"
          forceMount={visitedTabs.has('organizations') || undefined}
          hidden={activeTab !== 'organizations'}
          className="mt-4 data-[state=inactive]:hidden"
        >
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-4">
            <UserAdminOrganizations organization_memberships={user.organization_memberships} />
          </div>
        </TabsContent>

        <TabsContent
          value="kiloclaw"
          forceMount={visitedTabs.has('kiloclaw') || undefined}
          hidden={activeTab !== 'kiloclaw'}
          className="mt-4 data-[state=inactive]:hidden"
        >
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-4">
            <UserAdminKiloClaw userId={user.id} />
          </div>
        </TabsContent>

        <TabsContent
          value="admin-tools"
          forceMount={visitedTabs.has('admin-tools') || undefined}
          hidden={activeTab !== 'admin-tools'}
          className="mt-4 data-[state=inactive]:hidden"
        >
          <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">
            <UserAdminNotes key={`notes-${user.id}`} {...user} />
            <UserAdminStytchFingerprints {...user} />
            <UserAdminReferrals kilo_user_id={user.id} />
            <ReleaseEmailAddressButton userId={user.id} email={user.google_user_email} />
            <UserAdminGdprRemoval key={`gdpr-${user.id}`} {...user} />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}
