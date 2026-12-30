/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its rows never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { OrganizationAuditLogScreenView } from '@/components/organization/audit-log-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type OrgAuditLogEntry } from '@/lib/hooks/use-org-billing-queries';
import {
  EMPTY_AUDIT_LOG_FILTERS,
  normalizeAuditLogFilters,
} from '@/lib/organization/audit-log-filters';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'empty-filtered',
  'error',
  'happy',
  'sheet',
  'sheet-custom',
] as const;
type OrgAuditLogFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): OrgAuditLogFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const ENTRIES: readonly OrgAuditLogEntry[] = [
  {
    id: '00000000-0000-4000-8000-000000000101',
    action: 'organization.settings.change',
    actor_id: '00000000-0000-4000-8000-000000000201',
    actor_email: 'owner@example.com',
    actor_name: 'Owner',
    message: 'Organization settings changed',
    details: { id: 'setting.name', previous: 'Acme', next: 'Acme Labs' },
    created_at: '2026-01-03T09:30:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000102',
    action: 'organization.member.change_role',
    actor_id: '00000000-0000-4000-8000-000000000201',
    actor_email: 'owner@example.com',
    actor_name: 'Owner',
    message: 'Member role changed',
    details: {
      id: 'member.role',
      email: 'member@example.com',
      previous: 'member',
      next: 'admin',
    },
    created_at: '2026-01-02T15:10:00.000Z',
  },
  {
    id: '00000000-0000-4000-8000-000000000103',
    action: 'organization.group.create',
    actor_id: '00000000-0000-4000-8000-000000000201',
    actor_email: 'owner@example.com',
    actor_name: 'Owner',
    message: 'Group created',
    details: { id: 'group.identity', name: 'Engineering' },
    created_at: '2026-01-01T12:00:00.000Z',
  },
];

const FILTERED = normalizeAuditLogFilters({
  action: ['organization.settings.change'],
  actorEmail: 'owner@example.com',
  fuzzySearch: 'rename',
  timeRange: 'all',
});

const SHEET_FILTERED = normalizeAuditLogFilters({
  action: ['organization.settings.change'],
  actorEmail: 'owner@example.com',
  timeRange: 'all',
});

const SHEET_CUSTOM_FILTERED = normalizeAuditLogFilters({
  action: ['organization.settings.change'],
  actorEmail: 'owner@example.com',
  timeRange: 'custom',
  startTime: '2026-01-01T12:00:00.000Z',
});

/**
 * Development-only route for the design gate: the audit log's loading, empty,
 * filtered-empty, error, happy and open filter-sheet states without a backend.
 */
export default function OrgAuditLogFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = fixtureState(state);
  const entries =
    active === 'loading' || active === 'empty' || active === 'empty-filtered' || active === 'error'
      ? []
      : ENTRIES;
  let filters = EMPTY_AUDIT_LOG_FILTERS;
  if (active === 'empty-filtered') {
    filters = FILTERED;
  } else if (active === 'sheet') {
    filters = SHEET_FILTERED;
  } else if (active === 'sheet-custom') {
    filters = SHEET_CUSTOM_FILTERED;
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('organization.auditLog.title')} backFallback={ORGANIZATION_HUB_PATH} />
      <OrganizationAuditLogScreenView
        isPending={active === 'loading'}
        isFirstPageError={active === 'error'}
        isFetching={false}
        isFetchNextPageError={false}
        isFetchingNextPage={false}
        entries={entries}
        hasMore={false}
        filters={filters}
        onFiltersChange={() => undefined}
        refreshing={false}
        onRefresh={() => undefined}
        onRetry={() => undefined}
        onLoadMore={() => undefined}
        initialSheetOpen={active === 'sheet' || active === 'sheet-custom'}
      />
    </View>
  );
}
