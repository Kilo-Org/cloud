import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, SlidersHorizontal } from '@/components/ui/icons';

import { EmptyState } from '@/components/empty-state';
import {
  type BuiltInOrganizationModeRow,
  partitionOrganizationModes,
} from '@/components/organization/default-modes';
import { type OrgMode } from '@/components/organization/org-mode-form-model';
import { OrganizationBoundary } from '@/components/organization/organization-boundary';
import { selectOrgListErrorView } from '@/components/organization/org-list-error-view';
import { OrgRecordRow } from '@/components/organization/org-record-row';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Skeleton } from '@/components/ui/skeleton';
import { useOrgModes } from '@/lib/hooks/use-org-modes-queries';
import { useOrgBoundary } from '@/lib/hooks/use-organization-queries';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import { collator } from '@/lib/intl-cache';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const MODE_FORM_PATH = '/(app)/(tabs)/(3_profile)/organization/mode-form' as const;

type OrganizationModesFormTarget = Readonly<{
  modeId?: string;
  defaultSlug?: string;
}>;

function sortModes(modes: readonly OrgMode[], language: string): readonly OrgMode[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...modes].sort((a, b) =>
    collator(language, { sensitivity: 'base' }).compare(a.name, b.name)
  );
}

/** The loaded geometry the modes list paints while its query settles. */
export function OrganizationModesSkeleton() {
  return (
    <Card>
      <Skeleton className="h-4 w-40 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-56 rounded bg-muted-soft" />
    </Card>
  );
}

type OrganizationModesSectionsProps = Readonly<{
  builtInModes: readonly BuiltInOrganizationModeRow[];
  customModes: readonly OrgMode[];
  language: string;
  onOpenMode: (target: OrganizationModesFormTarget) => void;
}>;

/**
 * The modes list's two sections: the built-in modes (with stored overrides
 * merged in and marked) above any custom modes. Built-ins always paint; the
 * empty state belongs only to the Custom modes section.
 */
export function OrganizationModesSections({
  builtInModes,
  customModes,
  language,
  onOpenMode,
}: OrganizationModesSectionsProps) {
  const { t } = useTranslation();
  const overriddenLabel = t('organization.modes.overridden');
  const sortedCustom = sortModes(customModes, language);

  return (
    <>
      <Section label={t('organization.modes.builtInSection')}>
        <RowGroup>
          {builtInModes.map(mode => {
            const label = [mode.name, mode.slug].join(', ');
            return (
              <OrgRecordRow
                key={`default-${mode.slug}`}
                title={mode.name}
                meta={mode.slug}
                description={mode.description}
                badge={mode.override === undefined ? undefined : overriddenLabel}
                // The slug is the row's unique fact; an overridden built-in
                // also announces its status so a reader hears it before opening.
                accessibilityLabel={
                  mode.override === undefined ? label : [label, overriddenLabel].join(', ')
                }
                onPress={() => {
                  if (mode.override === undefined) {
                    onOpenMode({ defaultSlug: mode.slug });
                    return;
                  }
                  onOpenMode({ modeId: mode.override.id });
                }}
              />
            );
          })}
        </RowGroup>
      </Section>
      <Section label={t('organization.modes.customSection')}>
        {sortedCustom.length === 0 ? (
          <EmptyState
            align="start"
            placement="top"
            icon={SlidersHorizontal}
            title={t('organization.modes.emptyTitle')}
            description={t('organization.modes.emptyDescription')}
          />
        ) : (
          <RowGroup>
            {sortedCustom.map(mode => (
              <OrgRecordRow
                key={mode.id}
                title={mode.name}
                meta={mode.slug}
                description={mode.config.description}
                // Names can repeat; the slug is the row's unique fact, so a
                // reader hears it too instead of two identical rows.
                accessibilityLabel={[mode.name, mode.slug].join(', ')}
                onPress={() => {
                  onOpenMode({ modeId: mode.id });
                }}
              />
            ))}
          </RowGroup>
        )}
      </Section>
    </>
  );
}

/**
 * The organization's custom modes.
 *
 * The web page lists the built-in modes with the organization's overrides beside
 * them and opens one form per mode. This screen renders the same built-in modes
 * merged with the organization's stored overrides — a stored mode whose slug
 * matches a built-in one replaces that built-in entry and is marked Overridden
 * — and keeps every other stored mode under Custom modes. The list carries no
 * role gate because the page has none: every member reads it, and the server
 * decides whether a write lands.
 */
export function OrganizationModesScreen() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, org, isResolving } = useOrgBoundary();
  const modesQuery = useOrgModes(organizationId);

  const openModeForm = (target: OrganizationModesFormTarget = {}) => {
    router.push({
      pathname: MODE_FORM_PATH,
      params: target,
    });
  };

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('agentChat.modePicker.customModes')} />;
  }

  const modes = modesQuery.data?.modes ?? [];
  const errorView = modesQuery.isError ? selectOrgListErrorView(modesQuery.error) : null;
  // Error is the whole surface; the loading skeleton, the built-in rows and the
  // custom section keep the scroller because built-in modes always render.
  const wholeSurface = errorView !== null;

  let body: ReactNode = null;
  if (modesQuery.isPending) {
    body = <OrganizationModesSkeleton />;
  } else if (errorView) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? () => void modesQuery.refetch() : undefined}
        isRetrying={modesQuery.isFetching}
      />
    );
  } else {
    const { builtInModes, customModes } = partitionOrganizationModes(modes);
    body = (
      <OrganizationModesSections
        builtInModes={builtInModes}
        customModes={customModes}
        language={i18n.language}
        onOpenMode={openModeForm}
      />
    );
  }

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader
        title={t('agentChat.modePicker.customModes')}
        headerRight={
          <IconButton
            accessibilityLabel={t('organization.modes.create')}
            onPress={() => {
              openModeForm();
            }}
          >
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
