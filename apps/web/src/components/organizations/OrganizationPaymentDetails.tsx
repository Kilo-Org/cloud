'use client';

import { useEffect, useRef, useState } from 'react';
import { useSearchParams, usePathname, useRouter } from 'next/navigation';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import { toast } from 'sonner';
import type {
  OrganizationRole,
  TimePeriod,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { OrganizationContextProvider } from './OrganizationContext';
import { OrganizationPageHeader } from './OrganizationPageHeader';
import { OrganizationInvoicesCard } from './OrganizationInvoicesCard';
import { OrganizationAutoTopUpToggle } from './OrganizationAutoTopUpToggle';
import { SpendingAlertsModal } from './SpendingAlertsModal';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { AnimatedDollars } from './AnimatedDollars';
import { fromMicrodollars } from '@kilocode/app-shared/utils';
import { formatDollars } from '@/lib/utils';
import CreditPurchaseOptions from '@/components/payment/CreditPurchaseOptions';
import { PiggyBank, Bell, Clock } from 'lucide-react';
import { useExpiringCredits } from './useExpiringCredits';
import { OrganizationCreditPurchaseHistory } from './OrganizationCreditPurchaseHistory';
import { OrganizationBillingDetailsCard } from './OrganizationBillingDetailsCard';
import { LockableContainer } from './LockableContainer';
import { canManageOrganizationBilling } from '@kilocode/app-shared/organizations';

type Props = {
  organizationId: string;
  role: OrganizationRole;
  isAutoTopUpEnabled: boolean;
};

export function OrganizationPaymentDetails({ organizationId, role, isAutoTopUpEnabled }: Props) {
  const [timePeriod, setTimePeriod] = useState<TimePeriod>('year');
  const [isSpendingAlertsModalOpen, setIsSpendingAlertsModalOpen] = useState(false);
  const userRole = role;
  const { isAdmin: isKiloAdmin } = useBrowserViewer();
  const { data: organizationData } = useOrganizationWithMembers(organizationId);
  const expiringCreditGroups = useExpiringCredits(organizationId);
  const searchParams = useSearchParams();
  const pathname = usePathname();
  const router = useRouter();

  const hasHandledSetupParam = useRef(false);

  useEffect(() => {
    if (hasHandledSetupParam.current) return;
    const setupStatus = searchParams.get('auto_topup_setup');
    if (!setupStatus) return;

    hasHandledSetupParam.current = true;

    if (setupStatus === 'success') {
      toast.success('Automatic top up enabled');
    } else if (setupStatus === 'cancelled') {
      toast.info('Automatic top up setup cancelled');
    }

    const params = new URLSearchParams(searchParams.toString());
    params.delete('auto_topup_setup');
    const qs = params.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [searchParams, pathname, router]);

  return (
    <OrganizationContextProvider value={{ userRole, isKiloAdmin, isAutoTopUpEnabled }}>
      <div className="flex w-full flex-col gap-y-8">
        <OrganizationPageHeader
          organizationId={organizationId}
          title="Payment Details"
          showBackButton={true}
          backButtonText="Organization Details"
          backButtonHref={`/organizations/${organizationId}`}
        />

        {/* Buy Credits and Auto Top-Up Section */}
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
          {/* Balance & Credits Card */}
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <PiggyBank className="h-5 w-5" />
                Balance & Credits
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <span className="text-muted-foreground text-sm font-medium">Current Balance </span>
                <div className="flex items-center gap-2">
                  <AnimatedDollars
                    dollars={fromMicrodollars(
                      (organizationData?.total_microdollars_acquired ?? 0) -
                        (organizationData?.microdollars_used ?? 0)
                    )}
                    className="text-2xl font-semibold"
                  />
                  <LockableContainer>
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => setIsSpendingAlertsModalOpen(true)}
                            className="hover:bg-muted inline-flex cursor-pointer items-center gap-1 rounded p-1 transition-all duration-200 focus:outline-none"
                          >
                            <Bell className="text-muted-foreground hover:text-foreground h-4 w-4" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p>Configure Low Balance Alert</p>
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  </LockableContainer>
                </div>
              </div>
              <LockableContainer>
                <CreditPurchaseOptions amounts={[100, 500, 1000]} organizationId={organizationId} />
              </LockableContainer>
            </CardContent>
          </Card>

          {/* Auto Top-Up Card */}
          {isAutoTopUpEnabled && (
            <Card>
              <CardHeader>
                <CardTitle>Automatic Top-Up</CardTitle>
              </CardHeader>
              <CardContent>
                <LockableContainer>
                  <OrganizationAutoTopUpToggle organizationId={organizationId} />
                </LockableContainer>
              </CardContent>
            </Card>
          )}
        </div>

        {expiringCreditGroups.length > 0 && (
          <Card>
            <CardContent className="space-y-2 py-3">
              {expiringCreditGroups.map(group => (
                <div key={group.expiry_date} className="flex items-center gap-2">
                  <Clock className="h-4 w-4 shrink-0 text-amber-500" />
                  <span className="text-sm">
                    {formatDollars(fromMicrodollars(group.balance_mUsd))} in credits expiring at{' '}
                    {new Date(group.expiry_date).toLocaleString('en-US', {
                      timeZone: 'UTC',
                      timeZoneName: 'short',
                    })}
                  </span>
                </div>
              ))}
            </CardContent>
          </Card>
        )}
        {canManageOrganizationBilling(role) && (
          <LockableContainer>
            <OrganizationBillingDetailsCard organizationId={organizationId} />
          </LockableContainer>
        )}

        {(canManageOrganizationBilling(role) || isKiloAdmin) && (
          <OrganizationCreditPurchaseHistory organizationId={organizationId} />
        )}

        <Tabs value={timePeriod} onValueChange={value => setTimePeriod(value as TimePeriod)}>
          <div className="flex items-center justify-between">
            <h2 className="text-2xl font-semibold">Payment History</h2>
            <TabsList>
              <TabsTrigger value="year">Past Year</TabsTrigger>
              <TabsTrigger value="all">All Time</TabsTrigger>
            </TabsList>
          </div>

          <TabsContent value={timePeriod} className="mt-6">
            <div className="flex w-full flex-col">
              <OrganizationInvoicesCard organizationId={organizationId} timePeriod={timePeriod} />
            </div>
          </TabsContent>
        </Tabs>
      </div>
      <LockableContainer>
        <SpendingAlertsModal
          open={isSpendingAlertsModalOpen}
          onOpenChange={setIsSpendingAlertsModalOpen}
          organizationId={organizationId}
          settings={organizationData?.settings}
        />
      </LockableContainer>
    </OrganizationContextProvider>
  );
}
