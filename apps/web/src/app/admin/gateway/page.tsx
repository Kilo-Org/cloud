'use client';

import { useCallback, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useSearchParams, useRouter, usePathname } from 'next/navigation';
import AdminPage from '@/app/admin/components/AdminPage';
import { cn } from '@/lib/utils';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { SyncProvidersContent } from '@/app/admin/sync-providers/SyncProvidersContent';

function TabLoading() {
  return (
    <div className="text-muted-foreground py-8 text-sm" role="status">
      Loading…
    </div>
  );
}

const CustomLlmsContent = dynamic(
  () =>
    import('@/app/admin/custom-llms/CustomLlmsContent').then(module => ({
      default: module.CustomLlmsContent,
    })),
  { ssr: false, loading: TabLoading }
);
const RoutingContent = dynamic(
  () =>
    import('@/app/admin/gateway/RoutingContent').then(module => ({
      default: module.RoutingContent,
    })),
  { ssr: false, loading: TabLoading }
);
const AutoFreeContent = dynamic(
  () =>
    import('@/app/admin/gateway/AutoFreeContent').then(module => ({
      default: module.AutoFreeContent,
    })),
  { ssr: false, loading: TabLoading }
);
const GatewayModelListContent = dynamic(
  () =>
    import('@/app/admin/gateway/GatewayModelListContent').then(module => ({
      default: module.GatewayModelListContent,
    })),
  { ssr: false, loading: TabLoading }
);
const ModelAliasesContent = dynamic(
  () =>
    import('@/app/admin/gateway/ModelAliasesContent').then(module => ({
      default: module.ModelAliasesContent,
    })),
  { ssr: false, loading: TabLoading }
);
const VercelModelIdOverridesContent = dynamic(
  () =>
    import('@/app/admin/gateway/VercelModelIdOverridesContent').then(module => ({
      default: module.VercelModelIdOverridesContent,
    })),
  { ssr: false, loading: TabLoading }
);
const PreferredProviderOrderContent = dynamic(
  () =>
    import('@/app/admin/gateway/PreferredProviderOrderContent').then(module => ({
      default: module.PreferredProviderOrderContent,
    })),
  { ssr: false, loading: TabLoading }
);
const ByokOnlyProvidersContent = dynamic(
  () =>
    import('@/app/admin/gateway/ByokOnlyProvidersContent').then(module => ({
      default: module.ByokOnlyProvidersContent,
    })),
  { ssr: false, loading: TabLoading }
);
const CustomPricingContent = dynamic(
  () =>
    import('@/app/admin/gateway/CustomPricingContent').then(module => ({
      default: module.CustomPricingContent,
    })),
  { ssr: false, loading: TabLoading }
);
const OrganizationFeaturesContent = dynamic(
  () =>
    import('@/app/admin/gateway/OrganizationFeaturesContent').then(module => ({
      default: module.OrganizationFeaturesContent,
    })),
  { ssr: false, loading: TabLoading }
);
const AnthropicUserProfilesContent = dynamic(
  () =>
    import('@/app/admin/gateway/AnthropicUserProfilesContent').then(module => ({
      default: module.AnthropicUserProfilesContent,
    })),
  { ssr: false, loading: TabLoading }
);
const ClaudeBillingContent = dynamic(
  () =>
    import('@/app/admin/gateway/ClaudeBillingContent').then(module => ({
      default: module.ClaudeBillingContent,
    })),
  { ssr: false, loading: TabLoading }
);
const ApiRequestLogPage = dynamic(
  () => import('@/app/admin/api-request-log/page').then(module => ({ default: module.default })),
  { ssr: false, loading: TabLoading }
);
const ProviderMetadataContent = dynamic(
  () =>
    import('@/app/admin/gateway/ProviderMetadataContent').then(module => ({
      default: module.ProviderMetadataContent,
    })),
  { ssr: false, loading: TabLoading }
);
const RequestLoggingOptInsContent = dynamic(
  () =>
    import('@/app/admin/request-logging-opt-ins/RequestLoggingOptInsContent').then(module => ({
      default: module.default,
    })),
  { ssr: false, loading: TabLoading }
);
const EnkryptCallsContent = dynamic(
  () =>
    import('@/app/admin/gateway/EnkryptCallsContent').then(module => ({
      default: module.EnkryptCallsContent,
    })),
  { ssr: false, loading: TabLoading }
);
const EnkryptLimitsContent = dynamic(
  () =>
    import('@/app/admin/gateway/EnkryptLimitsContent').then(module => ({
      default: module.EnkryptLimitsContent,
    })),
  { ssr: false, loading: TabLoading }
);
const UsageBackfillContent = dynamic(
  () =>
    import('@/app/admin/gateway/UsageBackfillContent').then(module => ({
      default: module.UsageBackfillContent,
    })),
  { ssr: false, loading: TabLoading }
);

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
                    {tab.value === activeTab ? tab.content() : null}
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
