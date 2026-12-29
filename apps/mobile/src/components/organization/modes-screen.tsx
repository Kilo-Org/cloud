import { useRouter } from 'expo-router';
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { Plus, SlidersHorizontal } from '@/components/ui/icons';

import { EmptyState } from '@/components/empty-state';
import {
  type BuiltInOrgModeEntry,
  partitionOrgModes,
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

function sortModes(modes: readonly OrgMode[], language: string): readonly OrgMode[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...modes].sort((a, b) =>
    collator(language, { sensitivity: 'base' }).compare(a.name, b.name)
  );
}

function sortBuiltInModes(
  entries: readonly BuiltInOrgModeEntry[],
  language: string
): readonly BuiltInOrgModeEntry[] {
  // eslint-disable-next-line unicorn/no-array-sort -- toSorted() is not available in Hermes
  return [...entries].sort((a, b) => {
    const left = (a.override ?? a.definition).name;
    const right = (b.override ?? b.definition).name;
    return collator(language, { sensitivity: 'base' }).compare(left, right);
  });
}

function ModesSkeleton() {
  return (
    <Card>
      <Skeleton className="h-4 w-40 rounded bg-muted-soft" />
      <Skeleton className="h-3 w-56 rounded bg-muted-soft" />
    </Card>
  );
}

type ModeFormParams = Readonly<{
  modeId?: string;
  defaultMode?: string;
}>;

/**
 * The organization's modes.
 *
 * The web page lists the five built-in modes with the organization's overrides
 * beside them and opens one form per mode. This screen lists every built-in
 * mode — a stored mode whose slug matches a built-in one replaces that built-in
 * entry — followed by the organization's custom modes. The list carries no role
 * gate because the page has none: every member reads it, and the server decides
 * whether a write lands.
 */
export function OrganizationModesScreen() {
  const router = useRouter();
  const { t, i18n } = useTranslation();
  const colors = useThemeColors();
  const { organizationId, org, isResolving } = useOrgBoundary();
  const modesQuery = useOrgModes(organizationId);

  const openModeForm = (params: ModeFormParams = {}) => {
    router.push({
      pathname: MODE_FORM_PATH,
      params,
    });
  };

  if (isResolving || organizationId == null || org == null) {
    return <OrganizationBoundary title={t('agentChat.modePicker.customModes')} />;
  }

  const modes = modesQuery.data?.modes ?? [];
  const errorView = modesQuery.isError ? selectOrgListErrorView(modesQuery.error) : null;
  // A failed list is the whole surface. The header's "+" is the create control,
  // so the error state carries no button of its own.
  const wholeSurface = errorView !== null;

  let body: ReactNode = null;
  if (modesQuery.isPending) {
    body = <ModesSkeleton />;
  } else if (errorView) {
    body = (
      <QueryError
        variant={errorView.variant}
        onRetry={errorView.showRetry ? () => void modesQuery.refetch() : undefined}
        isRetrying={modesQuery.isFetching}
      />
    );
  } else {
    const { builtInModes, customModes } = partitionOrgModes(modes);
    const sortedBuiltIn = sortBuiltInModes(builtInModes, i18n.language);
    const sortedCustom = sortModes(customModes, i18n.language);
    body = (
      <>
        <Section label={t('organization.modes.builtInTitle')}>
          <RowGroup>
            {sortedBuiltIn.map(entry => {
              const mode = entry.override ?? entry.definition;
              const status = t(
                entry.isOverridden
                  ? 'organization.modes.builtInStatusOverridden'
                  : 'organization.modes.builtInStatusDefault'
              );
              return (
                <OrgRecordRow
                  key={entry.definition.slug}
                  title={mode.name}
                  meta={`${entry.definition.slug} · ${status}`}
                  description={mode.config.description}
                  // Names can repeat; the slug is the row's unique fact, so a
                  // reader hears it too instead of two identical rows.
                  accessibilityLabel={[mode.name, entry.definition.slug].join(', ')}
                  onPress={() => {
                    if (entry.isOverridden && entry.override !== undefined) {
                      openModeForm({ modeId: entry.override.id });
                      return;
                    }
                    openModeForm({ defaultMode: entry.definition.slug });
                  }}
                />
              );
            })}
          </RowGroup>
        </Section>
        {sortedCustom.length > 0 ? (
          <Section label={t('agentChat.modePicker.customModes')}>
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
                    openModeForm({ modeId: mode.id });
                  }}
                />
              ))}
            </RowGroup>
          </Section>
        ) : (
          <EmptyState
            icon={SlidersHorizontal}
            title={t('organization.modes.emptyTitle')}
            description={t('organization.modes.emptyDescription')}
            align="start"
            placement="static"
          />
        )}
      </>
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
