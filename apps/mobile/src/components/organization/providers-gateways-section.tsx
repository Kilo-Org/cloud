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
import { SwitchPlaceholder } from '@/components/ui/row-skeleton';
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

type GatewaySettingsSectionViewProps = Readonly<{
  settings: OrgGatewaySettings | undefined;
  isError: boolean;
  isFetching: boolean;
  canEdit: boolean;
  onRetry: () => void;
  savingGatewaySettings: boolean;
  savingNewModels: boolean;
  onOpenRouterChange: (enabled: boolean) => void;
  onNewModelsChange: (enabled: boolean) => void;
  onDataRegionChange: (region: Exclude<RegionChoice, 'global'> | null) => void;
}>;

/**
 * The gateway tab's presentational body: every state, the two gateway
 * controls and the new-models policy switch, with no network or hook
 * dependency so the design-gate fixture can render each state directly.
 */
export function GatewaySettingsSectionView({
  settings,
  isError,
  isFetching,
  canEdit,
  onRetry,
  savingGatewaySettings,
  savingNewModels,
  onOpenRouterChange,
  onNewModelsChange,
  onDataRegionChange,
}: GatewaySettingsSectionViewProps) {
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
        <View className={cn(SCREEN_BODY_CLASS, 'pb-10')}>
          <View className="gap-1">
            <Skeleton className="h-5 w-36 max-w-full rounded bg-muted-soft" />
            <Skeleton className="h-4 w-64 max-w-full rounded bg-muted-soft" />
          </View>
          <RowGroup>
            {[0, 1].map(index => (
              <View key={index} className="flex-row items-center gap-3 px-4 py-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <Skeleton className="h-5 w-40 max-w-full rounded bg-muted-soft" />
                  <Skeleton className="h-4 w-56 max-w-full rounded bg-muted-soft" />
                </View>
                <SwitchPlaceholder />
              </View>
            ))}
            <View className="flex-row items-center justify-between gap-3 px-4 py-3">
              <Skeleton className="h-5 w-32 max-w-full rounded bg-muted-soft" />
              <Skeleton className="h-4 w-20 shrink-0 rounded bg-muted-soft" />
            </View>
          </RowGroup>
          <View className="gap-3">
            <Skeleton className="h-3 w-full rounded bg-muted-soft" />
            <Skeleton className="h-3 w-2/3 rounded bg-muted-soft" />
          </View>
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

  const gatewayDisabled = !canEdit || savingGatewaySettings;
  const newModelsDisabled = !canEdit || savingNewModels;
  const newModelsEnabled = !settings.disable_new_models;
  const enabledNote = t('organizationModelAccess.enableNewModelsNote');
  const disabledNote = t('organizationModelAccess.disableNewModelsNote');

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
              title={t('organizationModelAccess.enableNewModels')}
              subtitle={newModelsEnabled ? enabledNote : disabledNote}
              inactiveSubtitle={newModelsEnabled ? disabledNote : enabledNote}
              value={newModelsEnabled}
              disabled={newModelsDisabled}
              busy={savingNewModels}
              onValueChange={enabled => {
                onNewModelsChange(enabled);
              }}
            />
            <PreferenceRow
              title={t('organizationModelAccess.openrouter')}
              subtitle={t('organizationModelAccess.openrouterNote')}
              value={!settings.disable_openrouter}
              disabled={gatewayDisabled}
              onValueChange={enabled => {
                onOpenRouterChange(enabled);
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
              onDataRegionChange(choice === 'global' ? null : choice);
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
      savingGatewaySettings={save.isPending}
      savingNewModels={saveNewModels.isPending}
      onOpenRouterChange={enabled => {
        save.mutate({ organizationId, disable_openrouter: !enabled });
      }}
      onNewModelsChange={enabled => {
        saveNewModels.mutate({ organizationId, disable_new_models: !enabled });
      }}
      onDataRegionChange={region => {
        save.mutate({ organizationId, data_region: region });
      }}
    />
  );
}
