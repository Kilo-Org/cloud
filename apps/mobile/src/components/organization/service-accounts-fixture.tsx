/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { ServiceAccountFormView } from '@/components/organization/service-account-form';
import { type ServiceAccountFormDraft } from '@/components/organization/service-account-form-model';
import {
  ServiceAccountsListView,
  type ServiceAccountsViewState,
} from '@/components/organization/service-accounts-screen';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Plus } from '@/components/ui/icons';
import { IconButton } from '@/components/ui/icon-button';
import { ROW_FRAME_CLASS } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { COMPACT_CONTROL_BOX_CLASS } from '@/lib/a11y/tap-target';
import { type OrgServiceAccount } from '@/lib/hooks/use-org-service-accounts-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { ORGANIZATION_HUB_PATH } from '@/lib/organization-navigation';
import { cn } from '@/lib/utils';

const STATES = [
  'happy',
  'empty',
  'loading',
  'error',
  'permission-denied',
  'form-create',
  'form-edit',
] as const;
type FixtureState = (typeof STATES)[number];

const ACCOUNTS: readonly OrgServiceAccount[] = [
  {
    id: 'service-account-fixture-1',
    organizationId: 'org-fixture',
    kiloUserId: 'service_account_fixture_ci_runner',
    name: 'CI Eval Runner',
    description: 'Runs automated evaluation jobs in the background.',
    status: 'active',
    createdByUserId: 'user-fixture-1',
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    dailyLimitUsd: 50,
    dailyUsageUsd: 12.34,
    monthlyLimitUsd: 1000,
    monthlyUsageUsd: 245.67,
  },
  {
    id: 'service-account-fixture-2',
    organizationId: 'org-fixture',
    kiloUserId: 'service_account_fixture_nightly_batch',
    name: 'Nightly Batch',
    description: null,
    status: 'suspended',
    createdByUserId: 'user-fixture-1',
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    dailyLimitUsd: null,
    dailyUsageUsd: 0,
    monthlyLimitUsd: 500,
    monthlyUsageUsd: 0,
  },
];

const CREATE_INITIAL: ServiceAccountFormDraft = {
  name: '',
  description: '',
  dailyLimit: '',
  monthlyLimit: '',
};

const EDIT_INITIAL: ServiceAccountFormDraft = {
  name: 'CI Eval Runner',
  description: 'Runs automated evaluation jobs in the background.',
  dailyLimit: '50',
  monthlyLimit: '1000',
};

const FIXTURE_ERROR = { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } };

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

function listStateOf(
  active: Exclude<FixtureState, 'form-create' | 'form-edit' | 'loading'>
): ServiceAccountsViewState {
  return active;
}

const SKELETON_TITLE_CLASS = 'h-5 w-40 max-w-full rounded bg-muted-soft';
const SKELETON_SUBTITLE_CLASS = 'h-4 w-56 max-w-full rounded bg-muted-soft';
const SKELETON_SECOND_SUBTITLE_CLASS = 'h-4 w-32 max-w-full rounded bg-muted-soft';
const SKELETON_TRAILING_CLASS = 'shrink-0 rounded-lg bg-muted-soft';

/**
 * A still copy of the RowSkeleton geometry. The design gate waits out any
 * screen that owns a live `Skeleton` as a pending placeholder, so the fixture's
 * loading state paints the same loaded-row geometry without an animating owner.
 */
function FixtureSkeletonRow({
  lines = 1,
  trailingControl = false,
}: Readonly<{ lines?: 1 | 2 | 3; trailingControl?: boolean }>) {
  return (
    <View className={ROW_FRAME_CLASS}>
      <View className="min-w-0 flex-1 gap-1">
        <View className={SKELETON_TITLE_CLASS} />
        {lines > 1 ? <View className={SKELETON_SUBTITLE_CLASS} /> : null}
        {lines > 2 ? <View className={SKELETON_SECOND_SUBTITLE_CLASS} /> : null}
      </View>
      {trailingControl ? (
        <View className={cn(COMPACT_CONTROL_BOX_CLASS, SKELETON_TRAILING_CLASS)} />
      ) : null}
    </View>
  );
}

function ServiceAccountsFixtureLoading() {
  const { t } = useTranslation();
  const colors = useThemeColors();
  return (
    <View className="flex-1 bg-background" testID="service-accounts-fixture-loading">
      <ScreenHeader
        title={t('organization.serviceAccounts.title')}
        backFallback={ORGANIZATION_HUB_PATH}
        headerRight={
          <IconButton
            accessibilityLabel={t('organization.serviceAccounts.create')}
            onPress={() => undefined}
          >
            <Plus size={22} color={colors.foreground} />
          </IconButton>
        }
      />
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-6">
          {[0, 1].map(index => (
            <RowGroup key={index}>
              <FixtureSkeletonRow lines={3} trailingControl />
              <FixtureSkeletonRow />
              <FixtureSkeletonRow />
            </RowGroup>
          ))}
        </View>
      </TabScreenScrollView>
    </View>
  );
}

/**
 * Development-only renderer for the organization Service Accounts screens.
 * Each design-gate link selects one still state without touching a backend.
 */
export function ServiceAccountsFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);

  if (active === 'loading') {
    return <ServiceAccountsFixtureLoading />;
  }

  if (active === 'form-create' || active === 'form-edit') {
    const editing = active === 'form-edit';
    return (
      <ServiceAccountFormView
        title={
          editing
            ? t('organization.serviceAccounts.edit')
            : t('organization.serviceAccounts.create')
        }
        initial={editing ? EDIT_INITIAL : CREATE_INITIAL}
        errors={{}}
        saving={false}
        removing={false}
        busy={false}
        dirty={false}
        status={editing ? 'active' : undefined}
        statusBusy={false}
        fieldsKey={0}
        fieldLayout={() => () => undefined}
        onNameChange={() => undefined}
        onDescriptionChange={() => undefined}
        onDailyLimitChange={() => undefined}
        onMonthlyLimitChange={() => undefined}
        onSave={() => undefined}
        onDelete={editing ? () => undefined : undefined}
        onToggleStatus={editing ? () => undefined : undefined}
      />
    );
  }

  return (
    <ServiceAccountsListView
      state={listStateOf(active)}
      accounts={active === 'happy' ? ACCOUNTS : []}
      error={active === 'error' ? FIXTURE_ERROR : undefined}
      onRetry={() => undefined}
      onCreate={() => undefined}
      onOpen={() => undefined}
    />
  );
}
