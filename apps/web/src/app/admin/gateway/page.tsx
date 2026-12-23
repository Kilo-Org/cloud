'use client';

import { useCallback, type ReactNode } from 'react';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import AdminPage from '@/app/admin/components/AdminPage';
import { cn } from '@/lib/utils';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SyncProvidersContent } from '@/app/admin/sync-providers/SyncProvidersContent';
import { CustomLlmsContent } from '@/app/admin/custom-llms/CustomLlmsContent';
import { RoutingContent } from '@/app/admin/gateway/RoutingContent';
import { AutoFreeContent } from '@/app/admin/gateway/AutoFreeContent';
import { GatewayModelListContent } from '@/app/admin/gateway/GatewayModelListContent';
import { ModelAliasesContent } from '@/app/admin/gateway/ModelAliasesContent';
import { VercelModelIdOverridesContent } from '@/app/admin/gateway/VercelModelIdOverridesContent';
import { PreferredProviderOrderContent } from '@/app/admin/gateway/PreferredProviderOrderContent';
import { ByokOnlyProvidersContent } from '@/app/admin/gateway/ByokOnlyProvidersContent';
import { CustomPricingContent } from '@/app/admin/gateway/CustomPricingContent';
import { OrganizationFeaturesContent } from '@/app/admin/gateway/OrganizationFeaturesContent';
import { AnthropicUserProfilesContent } from '@/app/admin/gateway/AnthropicUserProfilesContent';
import { ClaudeBillingContent } from '@/app/admin/gateway/ClaudeBillingContent';
import ApiRequestLogPage from '@/app/admin/api-request-log/page';
import { ProviderMetadataContent } from '@/app/admin/gateway/ProviderMetadataContent';
import RequestLoggingOptInsContent from '@/app/admin/request-logging-opt-ins/RequestLoggingOptInsContent';
import { EnkryptCallsContent } from '@/app/admin/gateway/EnkryptCallsContent';
import { EnkryptLimitsContent } from '@/app/admin/gateway/EnkryptLimitsContent';
import { UsageBackfillContent } from '@/app/admin/gateway/UsageBackfillContent';

type GatewayTab = {
  value: string;
  label: string;
  className?: string;
  content: () => ReactNode;
};

type GatewayGroup = {
  value: string;
  label: string;
  tabs: readonly GatewayTab[];
};

const GROUPS: readonly GatewayGroup[] = [
  {
    value: 'providers',
    label: 'Providers',
    tabs: [
      { value: 'sync-providers', label: 'Sync providers', content: () => <SyncProvidersContent /> },
      { value: 'custom-llms', label: 'Custom LLMs', content: () => <CustomLlmsContent /> },
      {
        value: 'provider-order',
        label: 'Provider order',
        content: () => <PreferredProviderOrderContent />,
      },
      {
        value: 'byok-only-providers',
        label: 'BYOK-only providers',
        content: () => <ByokOnlyProvidersContent />,
      },
      {
        value: 'routing',
        label: 'Vercel routing',
        className: 'flex flex-col gap-y-6',
        content: () => (
          <>
            <RoutingContent />
            <VercelModelIdOverridesContent />
          </>
        ),
      },
    ],
  },
  {
    value: 'models',
    label: 'Models',
    tabs: [
      {
        value: 'preferred-models',
        label: 'Preferred',
        content: () => (
          <GatewayModelListContent
            list="preferred_models"
            title="Preferred models"
            ordered
            description={
              <>
                Choose which models appear first in the catalog and in what order. Kilo tracks stats
                and checks the health of each listed model except <code>kilo-auto/*</code>.
              </>
            }
          />
        ),
      },
      {
        value: 'unavailable-models',
        label: 'Unavailable',
        content: () => (
          <GatewayModelListContent
            list="unavailable_models"
            title="Unavailable models"
            ordered={false}
            description={
              <>
                Hide models from the catalog and block both direct and routed requests to them.
                Entries match exact IDs, so add each variant you want to block, such as{' '}
                <code>:free</code>, separately.
              </>
            }
          />
        ),
      },
      {
        value: 'custom-pricing',
        label: 'Free and expensive models',
        content: () => <CustomPricingContent />,
      },
      { value: 'aliases', label: 'Aliases', content: () => <ModelAliasesContent /> },
      { value: 'auto-free', label: 'Auto Free', content: () => <AutoFreeContent /> },
    ],
  },
  {
    value: 'features',
    label: 'Features',
    tabs: [
      {
        value: 'organization-features',
        label: 'Organization features',
        content: () => <OrganizationFeaturesContent />,
      },
      {
        value: 'anthropic-user-profiles',
        label: 'Anthropic profiles',
        content: () => <AnthropicUserProfilesContent />,
      },
      {
        value: 'claude-billing',
        label: 'Claude billing',
        content: () => <ClaudeBillingContent />,
      },
    ],
  },
  {
    value: 'monitoring',
    label: 'Monitoring',
    tabs: [
      {
        value: 'api-request-log',
        label: 'API request log',
        className: '[&>div]:mx-0 [&>div]:py-0 [&>header]:hidden',
        content: () => (
          <>
            <ApiRequestLogPage />
            <div className="mt-8">
              <RequestLoggingOptInsContent />
            </div>
          </>
        ),
      },
      {
        value: 'provider-metadata',
        label: 'Provider metadata',
        content: () => <ProviderMetadataContent />,
      },
      {
        value: 'usage-backfill',
        label: 'Usage backfill',
        content: () => <UsageBackfillContent />,
      },
      {
        value: 'enkrypt-calls',
        label: 'Enkrypt',
        className: 'flex flex-col gap-y-6',
        content: () => (
          <>
            <EnkryptLimitsContent />
            <EnkryptCallsContent />
          </>
        ),
      },
    ],
  },
];

const DEFAULT_GROUP = GROUPS[0];
const DEFAULT_TAB = DEFAULT_GROUP.tabs[0].value;

function findGroupForTab(tab: string | null): GatewayGroup | undefined {
  return GROUPS.find(group => group.tabs.some(t => t.value === tab));
}

const groupTriggerClass =
  'text-muted-foreground hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground rounded-none border-b-2 border-transparent px-0 py-3 text-sm font-medium transition-colors data-[state=active]:border-0 data-[state=active]:border-b-2 data-[state=active]:bg-transparent data-[state=active]:shadow-none';

export default function AdminGatewayPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const tabParam = searchParams.get('tab');
  const activeGroup = findGroupForTab(tabParam) ?? DEFAULT_GROUP;
  const activeTab = tabParam && findGroupForTab(tabParam) ? tabParam : DEFAULT_TAB;

  const onTabChange = useCallback(
    (value: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value === DEFAULT_TAB) {
        params.delete('tab');
      } else {
        params.set('tab', value);
      }
      const qs = params.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ''}`, { scroll: false });
    },
    [searchParams, router, pathname]
  );

  const onGroupChange = useCallback(
    (value: string) => {
      const group = GROUPS.find(g => g.value === value);
      if (group) onTabChange(group.tabs[0].value);
    },
    [onTabChange]
  );

  const breadcrumbs = (
    <BreadcrumbItem>
      <BreadcrumbPage>Gateway</BreadcrumbPage>
    </BreadcrumbItem>
  );

  return (
    <AdminPage breadcrumbs={breadcrumbs}>
      <div className="flex w-full flex-col">
        <Tabs value={activeGroup.value} onValueChange={onGroupChange}>
          <TabsList className="h-auto w-full flex-wrap justify-start gap-x-6 rounded-none border-b bg-transparent p-0">
            {GROUPS.map(group => (
              <TabsTrigger key={group.value} value={group.value} className={groupTriggerClass}>
                {group.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {GROUPS.map(group => (
            <TabsContent key={group.value} value={group.value} className="mt-4">
              <Tabs value={activeTab} onValueChange={onTabChange}>
                <TabsList className="h-auto flex-wrap justify-start">
                  {group.tabs.map(tab => (
                    <TabsTrigger key={tab.value} value={tab.value}>
                      {tab.label}
                    </TabsTrigger>
                  ))}
                </TabsList>
                {group.tabs.map(tab => (
                  <TabsContent
                    key={tab.value}
                    value={tab.value}
                    className={cn('mt-4', tab.className)}
                  >
                    {tab.content()}
                  </TabsContent>
                ))}
              </Tabs>
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </AdminPage>
  );
}
