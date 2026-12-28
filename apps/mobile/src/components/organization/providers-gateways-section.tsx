import { AUDIT_REGION_TAGS } from '@kilocode/app-shared/organizations';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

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

const REGION_KEYS = {
  global: 'organizationModelAccess.region.global',
  us: 'organizationModelAccess.region.us',
  eu: 'organizationModelAccess.region.eu',
  au: 'organizationModelAccess.region.au',
  jp: 'organizationModelAccess.region.jp',
} satisfies Record<RegionChoice, string>;

/**
 * The gateway's own settings and the organization's new-models policy. The view
 * owns every state (loading, error, unavailable and happy) so the design-gate
 * fixture can render each one without a backend.
 */
export function GatewaySettingsSectionView({
  settings,
  isError,
  isFetching,
  canEdit,
  onRetry,
  onToggleNewModels,
  onToggleOpenRouter,
  onSelectRegion,
  gatewaySavePending = false,
  newModelsSavePending = false,
}: Readonly<{
  settings: OrgGatewaySettings | undefined;
  isError: boolean;
  isFetching: boolean;
  canEdit: boolean;
  onRetry: () => void;
  onToggleNewModels: (enabled: boolean) => void;
  onToggleOpenRouter: (enabled: boolean) => void;
  onSelectRegion: (choice: RegionChoice) => void;
  gatewaySavePending?: boolean;
  newModelsSavePending?: boolean;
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
          message={t('organizationModelAccess.loadError')}
          onRetry={onRetry}
          isRetrying={isFetching}
        />
      </View>
    );
  }

  if (settings == null) {
    return (
      <View style={sideInsetStyle}>
        <View className="gap-3 px-4 pt-3">
          <Skeleton className="h-40 w-full rounded-lg bg-muted-soft" />
        </View>
      </View>
    );
  }

  if (!settings.available) {
    return (
      <View className="flex-1" style={sideInsetStyle}>
        <EmptyState
          placement="top"
          inset="gutter"
          className="bg-background pt-4"
          icon={Settings2}
          title={t('organizationModelAccess.gatewaysUnavailable')}
        />
      </View>
    );
  }

  const gatewayDisabled = !canEdit || gatewaySavePending;
  const newModelsDisabled = !canEdit || newModelsSavePending;
  const newModelsEnabled = !settings.disable_new_models;
  const newModelsEnabledCopy = t('organizationModelAccess.newModelsPolicyEnabled');
  const newModelsDisabledCopy = t('organizationModelAccess.newModelsPolicyDisabled');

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
              title={t('organizationModelAccess.newModelsPolicy')}
              subtitle={newModelsEnabled ? newModelsEnabledCopy : newModelsDisabledCopy}
              inactiveSubtitle={newModelsEnabled ? newModelsDisabledCopy : newModelsEnabledCopy}
              subtitleNumberOfLines="all"
              value={newModelsEnabled}
              disabled={newModelsDisabled}
              onValueChange={enabled => {
                onToggleNewModels(enabled);
              }}
            />
            <PreferenceRow
              title={t('organizationModelAccess.openrouter')}
              subtitle={t('organizationModelAccess.openrouterNote')}
              value={!settings.disable_openrouter}
              disabled={gatewayDisabled}
              onValueChange={enabled => {
                onToggleOpenRouter(enabled);
              }}
            />
            <SettingsValueRow
              label={t('organizationModelAccess.inferenceRegion')}
              value={t(REGION_KEYS[region])}
              disabled={gatewayDisabled}
              onPress={() => {
                setRegionPickerOpen(true);
              }}
            />
          </RowGroup>
          <View className="gap-3">
            <Text variant="caption">{t('organizationModelAccess.inferenceRegionDescription')}</Text>
            <Text variant="caption">{t('organizationModelAccess.disableOpenrouterNote')}</Text>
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
              onSelectRegion(choice);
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
  const saveNewModels = useSaveOrgNewModelsPolicy(organizationId, canManageBilling);

  return (
    <GatewaySettingsSectionView
      settings={settings}
      isError={isError}
      isFetching={isFetching}
      canEdit={canEdit}
      onRetry={onRetry}
      gatewaySavePending={save.isPending}
      newModelsSavePending={saveNewModels.isPending}
      onToggleNewModels={enabled => {
        saveNewModels.mutate({ organizationId, disable_new_models: !enabled });
      }}
      onToggleOpenRouter={enabled => {
        save.mutate({ organizationId, disable_openrouter: !enabled });
      }}
      onSelectRegion={choice => {
        save.mutate({
          organizationId,
          data_region: choice === 'global' ? null : choice,
        });
      }}
    />
  );
}
