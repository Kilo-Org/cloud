import { AUDIT_REGION_TAGS } from '@kilocode/app-shared/organizations';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, type TextStyle, View } from 'react-native';

import { EmptyState } from '@/components/empty-state';
import {
  SettingsSection,
  SettingsValueRow,
} from '@/components/organization/settings-form-sections';
import { QueryError } from '@/components/query-error';
import { Settings2 } from '@/components/ui/icons';
import { MenuSheet } from '@/components/ui/menu-sheet';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { RowSkeleton } from '@/components/ui/row-skeleton';
import { Skeleton } from '@/components/ui/skeleton';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { useSideInsetStyle } from '@/lib/screen-insets';
import { cn } from '@/lib/utils';
import {
  type OrgGatewaySettings,
  useSaveOrgGatewaySettings,
  useSaveOrgNewModelsPolicy,
} from '@/lib/hooks/use-org-settings-queries';

const REGION_CHOICES = ['global', ...AUDIT_REGION_TAGS] as const;
type RegionChoice = (typeof REGION_CHOICES)[number];

// The footnotes sit under the visible settings cards, so they follow the
// interface's start edge: left in LTR, right in RTL. Name the paragraph
// direction's natural alignment explicitly so a surrounding text style cannot
// centre them.
const FOOTNOTE_TEXT_ALIGN = { textAlign: 'auto' } as const satisfies TextStyle;

const REGION_KEYS = {
  global: 'organizationModelAccess.region.global',
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} satisfies Record<RegionChoice, string>;

/**
 * The gateway's own settings. Each control saves on its own, like the web tab:
 * there is no draft here, and every write answers with the new settings.
 */
export function GatewaySettingsSection({
  organizationId,
  canManageBilling = false,
  settings,
  isError,
  isFetching,
  canEdit,
  onRetry,
}: Readonly<{
  organizationId: string;
  /** Whether the reader may change the plan; it picks the refusal's sentence. */
  canManageBilling?: boolean;
  settings: OrgGatewaySettings | undefined;
  isError: boolean;
  isFetching: boolean;
  canEdit: boolean;
  onRetry: () => void;
}>) {
  const save = useSaveOrgGatewaySettings(organizationId, canManageBilling);
  const newModelsSave = useSaveOrgNewModelsPolicy(organizationId, canManageBilling);

  return (
    <GatewaySettingsSectionView
      settings={settings}
      isError={isError}
      isFetching={isFetching}
      canEdit={canEdit}
      gatewayBusy={save.isPending}
      newModelsBusy={newModelsSave.isPending}
      onRetry={onRetry}
      onToggleNewModels={disableNewModels => {
        newModelsSave.mutate({ organizationId, disable_new_models: disableNewModels });
      }}
      onToggleOpenRouter={disableOpenRouter => {
        save.mutate({ organizationId, disable_openrouter: disableOpenRouter });
      }}
      onSelectRegion={dataRegion => {
        save.mutate({ organizationId, data_region: dataRegion });
      }}
    />
  );
}

/**
 * The gateways tab body with its save callbacks injected, so the design-gate
 * fixture can render every state without a query client.
 */
export function GatewaySettingsSectionView({
  settings,
  isError,
  isFetching,
  canEdit,
  gatewayBusy = false,
  newModelsBusy = false,
  onRetry,
  onToggleNewModels,
  onToggleOpenRouter,
  onSelectRegion,
}: Readonly<{
  settings: OrgGatewaySettings | undefined;
  isError: boolean;
  isFetching: boolean;
  canEdit: boolean;
  gatewayBusy?: boolean;
  newModelsBusy?: boolean;
  onRetry: () => void;
  onToggleNewModels: (disableNewModels: boolean) => void;
  onToggleOpenRouter: (disableOpenRouter: boolean) => void;
  onSelectRegion: (dataRegion: OrgGatewaySettings['data_region']) => void;
}>) {
  const { t } = useTranslation();
  // The Models and Providers tabs hand their rows to a list frame that carries
  // the window's side insets; this tab has no such frame, so its own body takes
  // them and the three tabs keep one column on a landscape display cutout.
  const sideInsetStyle = useSideInsetStyle();
  const [regionPickerOpen, setRegionPickerOpen] = useState(false);
  const region: RegionChoice = settings?.data_region ?? 'global';

  // Every state of this tab keeps the same column: the loaded body below takes
  // the inset on its own frame, so the failure, pending and unavailable states
  // take it here rather than jumping sideways when the settings arrive.
  if (isError && settings == null) {
    return (
      <View className="flex-1" style={sideInsetStyle}>
        <QueryError
          className="bg-background"
          message={t('organizationModelAccess.gatewaysLoadError')}
          onRetry={onRetry}
          isRetrying={isFetching}
        />
      </View>
    );
  }

  if (settings == null) {
    return (
      <View style={sideInsetStyle}>
        <View className={cn(SCREEN_BODY_CLASS, 'pb-10')}>
          <View className="gap-1">
            <Skeleton className="h-5 w-32 rounded" />
            <Skeleton className="h-4 w-full rounded" />
          </View>
          <RowGroup>
            <RowSkeleton trailing="switch" subtitle rowFrame />
          </RowGroup>
          <RowGroup>
            <RowSkeleton trailing="switch" subtitle rowFrame />
            <RowSkeleton trailingControl rowFrame />
          </RowGroup>
        </View>
      </View>
    );
  }

  if (!settings.available) {
    return (
      <View className="flex-1" style={sideInsetStyle}>
        <EmptyState icon={Settings2} title={t('organizationModelAccess.gatewaysUnavailable')} />
      </View>
    );
  }

  const gatewayDisabled = !canEdit || gatewayBusy;
  const newModelsEnabled = !settings.disable_new_models;
  const newModelsDisabled = !canEdit || newModelsBusy;

  return (
    <View className="flex-1" style={sideInsetStyle}>
      <ScrollView
        className="flex-1"
        contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-10')}
        keyboardShouldPersistTaps="handled"
      >
        <SettingsSection
          title={t('organizationModelAccess.tabGateways')}
          description={t('organizationModelAccess.gatewaysDescription')}
        >
          <RowGroup>
            <PreferenceRow
              title={t('organizationModelAccess.newModelsByDefault')}
              subtitle={t(
                newModelsEnabled
                  ? 'organizationModelAccess.newModelsByDefaultEnabled'
                  : 'organizationModelAccess.newModelsByDefaultDisabled'
              )}
              inactiveSubtitle={t(
                newModelsEnabled
                  ? 'organizationModelAccess.newModelsByDefaultDisabled'
                  : 'organizationModelAccess.newModelsByDefaultEnabled'
              )}
              subtitleNumberOfLines="all"
              value={newModelsEnabled}
              disabled={newModelsDisabled}
              busy={newModelsBusy}
              onValueChange={enabled => {
                onToggleNewModels(!enabled);
              }}
            />
          </RowGroup>
          <RowGroup>
            <PreferenceRow
              title={t('organizationModelAccess.openrouter')}
              subtitle={t('organizationModelAccess.openrouterNote')}
              value={!settings.disable_openrouter}
              disabled={gatewayDisabled}
              onValueChange={enabled => {
                onToggleOpenRouter(!enabled);
              }}
            />
            <SettingsValueRow
              label={t('organizationModelAccess.inferenceRegion')}
              value={t(REGION_KEYS[region])}
              disabled={gatewayDisabled}
              className={gatewayDisabled ? 'opacity-50' : undefined}
              onPress={() => {
                setRegionPickerOpen(true);
              }}
            />
          </RowGroup>
          <View className="gap-3">
            <Text variant="caption" style={FOOTNOTE_TEXT_ALIGN}>
              {t('organizationModelAccess.inferenceRegionDescription')}
            </Text>
            <Text variant="caption" style={FOOTNOTE_TEXT_ALIGN}>
              {t('organizationModelAccess.disableOpenrouterNote')}
            </Text>
            {!canEdit ? (
              <Text variant="caption" style={FOOTNOTE_TEXT_ALIGN}>
                {t('organizationModelAccess.readOnly')}
              </Text>
            ) : null}
          </View>
        </SettingsSection>
        <MenuSheet
          visible={regionPickerOpen}
          title={t('organizationModelAccess.inferenceRegion')}
          options={REGION_CHOICES.map(choice => ({
            label: t(REGION_KEYS[choice]),
            selected: region === choice,
          }))}
          cancelLabel={t('common.cancel')}
          onSelect={index => {
            const choice = REGION_CHOICES[index];
            setRegionPickerOpen(false);
            if (choice !== undefined) {
              onSelectRegion(choice === 'global' ? null : choice);
            }
          }}
          onClose={() => {
            setRegionPickerOpen(false);
          }}
        />
      </ScrollView>
    </View>
  );
}
