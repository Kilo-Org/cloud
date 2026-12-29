'use client';

import { useMemo, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

import {
  useSubOrganizationCredits,
  useSubOrganizationModelPolicy,
  useSubOrganizationOverview,
  useSubOrganizationPeople,
  useSubOrganizationPermissions,
  useSubOrganizationUsage,
} from '@/app/api/organizations/hooks';
import { OrganizationPageHeader } from '@/components/organizations/OrganizationPageHeader';
import { defaultGranularityForPeriod, periodToDateRange } from '@/components/usage-analytics/hooks';
import { PERIOD_LABELS, type PeriodOption } from '@/components/usage-analytics/types';
import { parseSubOrganizationPeopleSearchParams } from '@/lib/organizations/sub-organizations/people-filters';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  CreditsSection,
  ModelsSection,
  OverviewSection,
  PeopleSection,
  PermissionsSection,
  SectionState,
  UsageSection,
  type UsageDataStatus,
} from './SubOrganizationSections';
import { DistributeFundsPage } from './distribute-funds/DistributeFundsPage';
import { isSubOrganizationSection, type SubOrganizationSection } from './sections';

function toSpendMap(
  children: Array<{ id: string; costMicrodollars: number }> | undefined
): Map<string, number> {
  return new Map(children?.map(child => [child.id, child.costMicrodollars]) ?? []);
}

export function SubOrganizationsPage({
  organizationId,
  activeSection,
}: {
  organizationId: string;
  activeSection: SubOrganizationSection;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const sectionHref = (section: SubOrganizationSection) =>
    `/organizations/${encodeURIComponent(organizationId)}/sub-organizations/${section}`;
  const prefetchSection = (section: SubOrganizationSection) => {
    router.prefetch(sectionHref(section));
  };
  const [period, setPeriod] = useState<PeriodOption>('30d');
  const [thirtyDayRange] = useState(() => periodToDateRange('30d'));
  const overview = useSubOrganizationOverview(organizationId, {
    enabled: activeSection === 'overview',
  });
  const thirtyDaySpend = useSubOrganizationUsage({
    organizationId,
    dateRange: thirtyDayRange,
    granularity: 'day',
    enabled: activeSection === 'overview' || activeSection === 'credits',
  });

  const peopleFilters = useMemo(
    () => parseSubOrganizationPeopleSearchParams(searchParams),
    [searchParams]
  );
  const people = useSubOrganizationPeople(organizationId, peopleFilters, {
    enabled: activeSection === 'people',
  });
  const credits = useSubOrganizationCredits(organizationId, {
    enabled: activeSection === 'credits',
  });
  const models = useSubOrganizationModelPolicy(organizationId, {
    enabled: activeSection === 'models',
  });
  const permissions = useSubOrganizationPermissions(organizationId, {
    enabled: activeSection === 'permissions',
  });

  const selectedDateRange = useMemo(() => periodToDateRange(period), [period]);
  const granularity = defaultGranularityForPeriod(period);
  const selectedUsage = useSubOrganizationUsage({
    organizationId,
    dateRange: selectedDateRange,
    granularity,
    enabled: activeSection === 'usage',
  });

  const thirtyDaySpendByOrganization = useMemo(
    () => toSpendMap(thirtyDaySpend.data?.children),
    [thirtyDaySpend.data?.children]
  );
  const usageDataStatus: UsageDataStatus = thirtyDaySpend.data
    ? 'available'
    : thirtyDaySpend.error
      ? 'unavailable'
      : 'loading';

  return (
    <div className="flex w-full flex-col gap-y-6">
      <OrganizationPageHeader organizationId={organizationId} title="Sub-organizations" />

      <Tabs
        value={activeSection}
        onValueChange={value => {
          if (!isSubOrganizationSection(value)) return;
          router.push(sectionHref(value));
        }}
        className="w-full"
      >
        <div className="overflow-x-auto pb-1">
          <TabsList>
            <TabsTrigger
              value="overview"
              onMouseEnter={() => prefetchSection('overview')}
              onFocus={() => prefetchSection('overview')}
            >
              Overview
            </TabsTrigger>
            <TabsTrigger
              value="people"
              onMouseEnter={() => prefetchSection('people')}
              onFocus={() => prefetchSection('people')}
            >
              People
            </TabsTrigger>
            <TabsTrigger
              value="usage"
              onMouseEnter={() => prefetchSection('usage')}
              onFocus={() => prefetchSection('usage')}
            >
              Usage
            </TabsTrigger>
            <TabsTrigger
              value="credits"
              onMouseEnter={() => prefetchSection('credits')}
              onFocus={() => prefetchSection('credits')}
            >
              Credits
            </TabsTrigger>
            <TabsTrigger
              value="distribute-funds"
              onMouseEnter={() => prefetchSection('distribute-funds')}
              onFocus={() => prefetchSection('distribute-funds')}
            >
              Distribute funds
            </TabsTrigger>
            <TabsTrigger
              value="models"
              onMouseEnter={() => prefetchSection('models')}
              onFocus={() => prefetchSection('models')}
            >
              Models
            </TabsTrigger>
            <TabsTrigger
              value="permissions"
              onMouseEnter={() => prefetchSection('permissions')}
              onFocus={() => prefetchSection('permissions')}
            >
              Permissions
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="overview" className="mt-6">
          <SectionState isLoading={overview.isLoading} error={overview.error}>
            {overview.data && (
              <OverviewSection
                organizationId={organizationId}
                data={overview.data}
                spendByOrganization={thirtyDaySpendByOrganization}
                usageDataStatus={usageDataStatus}
              />
            )}
          </SectionState>
        </TabsContent>

        <TabsContent value="people" className="mt-6">
          <SectionState isLoading={people.isLoading} error={people.error}>
            {people.data && <PeopleSection data={people.data} />}
          </SectionState>
        </TabsContent>

        <TabsContent value="usage" className="mt-6 space-y-4">
          <div className="flex justify-end">
            <Select value={period} onValueChange={value => setPeriod(value as PeriodOption)}>
              <SelectTrigger aria-label="Usage period">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(PERIOD_LABELS) as PeriodOption[]).map(option => (
                  <SelectItem key={option} value={option}>
                    {PERIOD_LABELS[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <SectionState isLoading={selectedUsage.isLoading} error={selectedUsage.error}>
            {selectedUsage.data && (
              <UsageSection
                organizationId={organizationId}
                data={selectedUsage.data}
                period={period}
                granularity={granularity}
              />
            )}
          </SectionState>
        </TabsContent>

        <TabsContent value="credits" className="mt-6">
          <SectionState isLoading={credits.isLoading} error={credits.error}>
            {credits.data && (
              <CreditsSection
                organizationId={organizationId}
                data={credits.data}
                thirtyDaySpend={thirtyDaySpendByOrganization}
                usageDataStatus={usageDataStatus}
              />
            )}
          </SectionState>
        </TabsContent>

        <TabsContent value="distribute-funds" className="mt-6">
          <DistributeFundsPage organizationId={organizationId} />
        </TabsContent>

        <TabsContent value="models" className="mt-6">
          <SectionState isLoading={models.isLoading} error={models.error}>
            {models.data && <ModelsSection data={models.data} />}
          </SectionState>
        </TabsContent>

        <TabsContent value="permissions" className="mt-6">
          <SectionState isLoading={permissions.isLoading} error={permissions.error}>
            {permissions.data && <PermissionsSection data={permissions.data} />}
          </SectionState>
        </TabsContent>
      </Tabs>
    </div>
  );
}
