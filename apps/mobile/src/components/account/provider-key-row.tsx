import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { providerKeyName } from '@/lib/byok/provider-key-name';

export type ProviderKey = inferRouterOutputs<MobileRouter>['byok']['list'][number];

function catalogModeDescriptionKey(servesCatalogModels: boolean, isOrganization: boolean): string {
  if (servesCatalogModels) {
    return isOrganization
      ? 'profile.providerKeys.catalogMode.descriptionOnOrganization'
      : 'profile.providerKeys.catalogMode.descriptionOn';
  }
  return isOrganization
    ? 'profile.providerKeys.catalogMode.descriptionOffOrganization'
    : 'profile.providerKeys.catalogMode.descriptionOff';
}

export function ProviderKeyRow({
  providerKey,
  testing,
  toggling,
  deleting,
  catalogModePending,
  canEdit,
  isOrganization,
  onTest,
  onToggle,
  onToggleCatalogMode,
  onEdit,
  onDelete,
}: Readonly<{
  providerKey: ProviderKey;
  testing: boolean;
  toggling: boolean;
  deleting: boolean;
  catalogModePending: boolean;
  canEdit: boolean;
  isOrganization: boolean;
  onTest: () => void;
  onToggle: (enabled: boolean) => void;
  onToggleCatalogMode: (serveCatalogModels: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
}>) {
  const { t } = useTranslation();
  // A key the coding plan manages cannot be changed here: the plan created it and
  // only ending the plan removes it, so every control is closed and the row says
  // why instead of failing a server call the reader could not predict.
  const managed = providerKey.management_source === 'coding_plan';
  const editable = canEdit && !managed;
  const busy = testing || toggling || deleting || catalogModePending;
  const name = providerKeyName(providerKey.provider_id, providerKey.provider_name);
  const showCatalogMode = providerKey.supports_catalog_mode || providerKey.serve_catalog_models;
  const catalogModeDisabled = !providerKey.can_change_catalog_mode || busy;
  const catalogModeDescription = t(
    catalogModeDescriptionKey(providerKey.serve_catalog_models, isOrganization)
  );

  return (
    <Card>
      <View className="flex-row items-center gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text variant="small" numberOfLines={1}>
            {name}
          </Text>
          {/*
            Only a managed row keeps a line: its switch is disabled, so it cannot
            carry the state and the row has to name the plan instead.
          */}
          {managed ? (
            <Text variant="caption" numberOfLines={1}>
              {t('profile.providerKeys.managedByPlan')}
            </Text>
          ) : null}
        </View>
        {renderRowTrailing({
          kind: 'switch',
          value: providerKey.is_enabled,
          disabled: !editable || busy,
          onValueChange: onToggle,
          accessibilityLabel: t('profile.providerKeys.enableKey', {
            provider: name,
          }),
        })}
      </View>
      {showCatalogMode ? (
        <View className="gap-1">
          <View className="flex-row items-center justify-between gap-3">
            <Text
              variant="small"
              className={catalogModeDisabled ? 'min-w-0 flex-1 text-ink2' : 'min-w-0 flex-1'}
              numberOfLines={2}
            >
              {t('profile.providerKeys.catalogMode.title')}
            </Text>
            {renderRowTrailing({
              kind: 'switch',
              value: providerKey.serve_catalog_models,
              disabled: catalogModeDisabled,
              onValueChange: onToggleCatalogMode,
              accessibilityLabel: t('profile.providerKeys.catalogMode.enableLabel', {
                provider: name,
              }),
              accessibilityHint:
                !providerKey.can_change_catalog_mode && isOrganization
                  ? t('profile.providerKeys.catalogMode.readOnly')
                  : undefined,
            })}
          </View>
          <Text variant="muted">{catalogModeDescription}</Text>
          {!providerKey.can_change_catalog_mode && isOrganization ? (
            <Text variant="muted">{t('profile.providerKeys.catalogMode.readOnly')}</Text>
          ) : null}
        </View>
      ) : null}
      <View className="flex-row flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className={STATE_ACTION_CLASS}
          disabled={!editable || busy}
          loading={testing}
          onPress={onTest}
        >
          <Text>{t('profile.providerKeys.test')}</Text>
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={STATE_ACTION_CLASS}
          disabled={!editable || busy}
          onPress={onEdit}
        >
          <Text>{t('profile.providerKeys.edit')}</Text>
        </Button>
        <Button
          variant="outline"
          size="sm"
          className={STATE_ACTION_CLASS}
          disabled={!editable || busy}
          loading={deleting}
          onPress={onDelete}
        >
          <Text>{t('common.remove')}</Text>
        </Button>
      </View>
    </Card>
  );
}
