import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, SlidersHorizontal } from '@/components/ui/icons';

import { EmptyState } from '@/components/empty-state';
import {
  mergeOrganizationModes,
  type OrgMode,
  type OrgModeEntry,
} from '@/components/organization/org-mode-form-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup } from '@/components/ui/row-group';
import { SectionHeader } from '@/components/ui/section-header';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrgModes } from '@/lib/hooks/use-org-modes-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { collator } from '@/lib/intl-cache';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const MODE_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/mode-form' as const;

function sortEntries(entries: readonly OrgModeEntry[], language: string): readonly OrgModeEntry[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...entries].sort((a, b) =>
    collator(language, { sensitivity: 'base' }).compare(a.mode.name, b.mode.name)
  );
}

function ModesSkeleton() {
  return (
    <Card>
      <Skeleton className="h-4 w-40 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-56 rounded bg-muted-soft" />
    </Card>
  );
}

type OrganizationModesViewProps = Readonly<{
  organizationId: string;
  storedModes: readonly OrgMode[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  isFetching: boolean;
  onRetry: () => void;
  onOpenModeForm: (modeId?: string) => void;
  onCreateMode: () => void;
}>;

/**
 * The organization's modes: the built-in catalog merged with its stored
 * overrides, then its custom modes. The view takes the query's state so the
 * design-gate fixture can render the same surface without a live request.
 */
export function OrganizationModesView({
  organizationId,
  storedModes,
  isPending,
  isError,
  error,
  isFetching,
  onRetry,
  onOpenModeForm,
  onCreateMode,
}: OrganizationModesViewProps) {
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const errorView = isError ? selectOrgListErrorView(error) : null;
  const wholeSurface = errorView !== null;
  const { builtInModes, customModes } = mergeOrganizationModes(organizationId, storedModes);
  const sortedBuiltIns = sortEntries(builtInModes, i18n.language);
  const sortedCustom = sortEntries(customModes, i18n.language);

  let body: ReactNode = null;
  if (isPending) {
    body = <ModesSkeleton />;
  } else if (errorView) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? onRetry : undefined}
        isRetrying={isFetching}
      />
    );
  } else {
    body = (
      <>
        <View className="gap-1">
          <SectionHeader label={t('organization.modes.builtInSection')} />
          <RowGroup>
            {sortedBuiltIns.map(entry => {
              const status = entry.isOverridden
                ? t('organization.modes.statusOverridden')
                : t('organization.modes.statusDefault');
              return (
                <OrgRecordRow
                  key={entry.mode.id}
                  title={entry.mode.name}
                  meta={entry.mode.slug}
                  status={status}
                  description={entry.mode.config.description}
                  accessibilityLabel={[entry.mode.name, entry.mode.slug, status].join(', ')}
                  onPress={() => {
                    onOpenModeForm(entry.mode.id);
                  }}
                />
              );
            })}
          </RowGroup>
        </View>
        <View className="gap-1">
          <SectionHeader label={t('organization.modes.customSection')} />
          {sortedCustom.length === 0 ? (
            <EmptyState
              icon={SlidersHorizontal}
              placement="top"
              align="start"
              compact
              title={t('organization.modes.emptyTitle')}
              description={t('organization.modes.emptyDescription')}
            />
          ) : (
            <RowGroup>
              {sortedCustom.map(entry => (
                <OrgRecordRow
                  key={entry.mode.id}
                  title={entry.mode.name}
                  meta={entry.mode.slug}
                  description={entry.mode.config.description}
                  // Names can repeat; the slug is the row's unique fact, so a reader
                  // hears it too instead of two identical rows.
                  accessibilityLabel={[entry.mode.name, entry.mode.slug].join(', ')}
                  onPress={() => {
                    onOpenModeForm(entry.mode.id);
                  }}
                />
              ))}
            </RowGroup>
          )}
        </View>
      </>
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentChat.modePicker.customModes')}
        headerRight={
          <IconButton accessibilityLabel={t('organization.modes.create')} onPress={onCreateMode}>
            <Plus size={22} color={colors.foreground} />
          </IconButton>
        }
      />
      {wholeSurface ? (
        body
      ) : (
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          showsVerticalScrollIndicator={false}
          // The design gate's proof readiness marker for this route.
          testID="organization-modes-list"
        >
          {body}
        </TabScreenScrollView>
      )}
    </View>
  );
}

/**
 * The organization's custom modes and built-in modes.
 *
 * The web page lists the built-in modes with the organization's overrides beside
 * them and opens one form per mode. This screen merges the built-in catalog with
 * the stored rows — a stored mode whose slug matches a built-in one replaces that
 * built-in mode — and opens that same form. The list carries no role gate because
 * the page has none: every member reads it, and the server decides whether a write
 * lands.
 */
export function OrganizationModesScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const { organizationId, org, isResolving } = useOrgBoundary();
  const modesQuery = useOrgModes(organizationId);

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('agentChat.modePicker.customModes')} />;
  }

  const openModeForm = (modeId?: string) => {
    router.push({
      pathname: MODE_FORM_PATH,
      params: modeId === undefined ? {} : { modeId },
    });
  };

  return (
    <OrganizationModesView
      organizationId={organizationId}
      storedModes={modesQuery.data?.modes ?? []}
      isPending={modesQuery.isPending}
      isError={modesQuery.isError}
      error={modesQuery.error}
      isFetching={modesQuery.isFetching}
      onRetry={() => void modesQuery.refetch()}
      onOpenModeForm={openModeForm}
      onCreateMode={() => {
        openModeForm();
      }}
    />
  );
}
