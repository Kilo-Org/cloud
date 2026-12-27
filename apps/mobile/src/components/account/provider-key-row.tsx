import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { IconButton } from '@/components/ui/icon-button';
import { ArrowDown, ArrowUp } from '@/components/ui/icons';
import { renderRowTrailing } from '@/components/ui/row-trailing';
import { Switch } from '@/components/ui/switch';
import { Text } from '@/components/ui/text';
import { STATE_ACTION_CLASS } from '@/lib/a11y/tap-target';
import { providerKeyName } from '@/lib/byok/provider-key-name';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';

export type ProviderKey = inferRouterOutputs<MobileRouter>['byok']['list'][number];

export function ProviderKeyRow({
  providerKey,
  testing,
  toggling,
  deleting,
  catalogModeBusy = false,
  reordering = false,
  canEdit,
  canManage,
  isOrganizationKey,
  priorityPosition,
  priorityCount,
  onTest,
  onToggle,
  onToggleCatalogMode,
  onEdit,
  onDelete,
  onMove,
}: Readonly<{
  providerKey: ProviderKey;
  testing: boolean;
  toggling: boolean;
  deleting: boolean;
  catalogModeBusy?: boolean;
  reordering?: boolean;
  canEdit: boolean;
  canManage: boolean;
  isOrganizationKey: boolean;
  priorityPosition?: number;
  priorityCount?: number;
  onTest: () => void;
  onToggle: (enabled: boolean) => void;
  onToggleCatalogMode?: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onMove?: (direction: 'up' | 'down') => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  // A key the coding plan manages cannot be changed here: the plan created it and
  // only ending the plan removes it, so every control is closed and the row says
  // why instead of failing a server call the reader could not predict.
  const managed = providerKey.management_source === 'coding_plan';
  const editable = canEdit && !managed;
  const busy = testing || toggling || deleting;
  const name = providerKeyName(providerKey.provider_id, providerKey.provider_name);
  const showPriority =
    canManage &&
    onMove !== undefined &&
    priorityPosition !== undefined &&
    priorityCount !== undefined &&
    priorityCount > 1;
  // Shown while enabled so a key can leave catalog mode after its provider
  // loses every catalog mapping.
  const showCatalogMode = providerKey.supports_catalog_mode || providerKey.serve_catalog_models;
  const catalogModeEditable = canManage && !managed;
  const catalogModeDisabled = !catalogModeEditable || catalogModeBusy;

  return (
    <Card>
      {showPriority ? (
        <View className="flex-row items-center justify-between gap-3">
          <Text variant="caption">
            {t('profile.providerKeys.priority', { position: priorityPosition })}
          </Text>
          <View className="flex-row items-center gap-2">
            <IconButton
              accessibilityLabel={t('profile.providerKeys.moveUp', { provider: name })}
              disabled={reordering || priorityPosition === 1}
              onPress={() => {
                onMove('up');
              }}
            >
              <ArrowUp
                size={18}
                color={
                  reordering || priorityPosition === 1 ? colors.mutedForeground : colors.foreground
                }
              />
            </IconButton>
            <IconButton
              accessibilityLabel={t('profile.providerKeys.moveDown', { provider: name })}
              disabled={reordering || priorityPosition === priorityCount}
              onPress={() => {
                onMove('down');
              }}
            >
              <ArrowDown
                size={18}
                color={
                  reordering || priorityPosition === priorityCount
                    ? colors.mutedForeground
                    : colors.foreground
                }
              />
            </IconButton>
          </View>
        </View>
      ) : null}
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
            <Text variant={catalogModeEditable ? 'small' : 'muted'}>
              {t('profile.providerKeys.catalogMode')}
            </Text>
            <Switch
              value={providerKey.serve_catalog_models}
              disabled={catalogModeDisabled}
              onValueChange={enabled => {
                onToggleCatalogMode?.(enabled);
              }}
              accessibilityLabel={t('profile.providerKeys.catalogModeA11y', {
                provider: name,
              })}
            />
          </View>
          {catalogModeEditable && isOrganizationKey && providerKey.serve_catalog_models ? (
            <Text variant="caption">{t('profile.providerKeys.catalogModeOrgRestrictions')}</Text>
          ) : null}
          {!catalogModeEditable && isOrganizationKey ? (
            <Text variant="caption">{t('profile.providerKeys.catalogModeManagerOnly')}</Text>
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
