import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ChevronDown, ChevronUp } from '@/components/ui/icons';
import { renderRowTrailing } from '@/components/ui/row-trailing';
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
  changingCatalogMode,
  canEdit,
  canReorder,
  priorityPosition,
  priorityCount,
  reordering = false,
  canMoveUp = true,
  canMoveDown = true,
  onTest,
  onToggle,
  onEdit,
  onDelete,
  onSetCatalogMode,
  onMoveUp,
  onMoveDown,
}: Readonly<{
  providerKey: ProviderKey;
  testing: boolean;
  toggling: boolean;
  deleting: boolean;
  changingCatalogMode: boolean;
  canEdit: boolean;
  canReorder: boolean;
  priorityPosition?: number;
  priorityCount?: number;
  reordering?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onTest: () => void;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onSetCatalogMode: (serveCatalogModels: boolean) => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}>) {
  const { t } = useTranslation();
  const colors = useThemeColors();
  // A key the coding plan manages cannot be changed here: the plan created it and
  // only ending the plan removes it, so every control is closed and the row says
  // why instead of failing a server call the reader could not predict.
  const managed = providerKey.management_source === 'coding_plan';
  const editable = canEdit && !managed;
  const busy = testing || toggling || deleting || changingCatalogMode;
  const name = providerKeyName(providerKey.provider_id, providerKey.provider_name);
  const showCatalogMode = providerKey.supports_catalog_mode || providerKey.serve_catalog_models;
  const catalogModeEditable = editable && providerKey.can_change_catalog_mode && !busy;
  const catalogModeReadOnly = !managed && !providerKey.can_change_catalog_mode;
  const priority =
    priorityPosition !== undefined && priorityCount !== undefined && priorityCount > 1
      ? { position: priorityPosition, count: priorityCount }
      : undefined;
  const priorityBusy = !canReorder || !editable || busy || reordering;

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
      {priority ? (
        <View className="flex-row items-center gap-2 border-t-[0.5px] border-hair-soft pt-3">
          <Text
            variant="small"
            className="min-w-0 flex-1"
            testID={`provider-key-priority-${providerKey.id}`}
          >
            {t('profile.providerKeys.priority', { position: priority.position })}
          </Text>
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            disabled={priorityBusy || !canMoveUp || priority.position <= 1}
            testID={`provider-key-priority-up-${providerKey.id}`}
            accessibilityLabel={t('profile.providerKeys.moveUp', { provider: name })}
            onPress={onMoveUp}
          >
            <ChevronUp size={18} color={colors.foreground} />
          </Button>
          <Button
            variant="outline"
            size="sm"
            className={STATE_ACTION_CLASS}
            disabled={priorityBusy || !canMoveDown || priority.position >= priority.count}
            testID={`provider-key-priority-down-${providerKey.id}`}
            accessibilityLabel={t('profile.providerKeys.moveDown', { provider: name })}
            onPress={onMoveDown}
          >
            <ChevronDown size={18} color={colors.foreground} />
          </Button>
        </View>
      ) : null}
      {showCatalogMode ? (
        <View className="gap-2 border-t-[0.5px] border-hair-soft pt-3">
          <View className="flex-row items-center gap-3">
            <Text
              variant="small"
              className={catalogModeEditable ? 'min-w-0 flex-1' : 'min-w-0 flex-1 text-ink2'}
            >
              {t('profile.providerKeys.catalogMode.title')}
            </Text>
            {renderRowTrailing({
              kind: 'switch',
              value: providerKey.serve_catalog_models,
              disabled: !catalogModeEditable,
              onValueChange: onSetCatalogMode,
              testID: `provider-key-catalog-mode-${providerKey.id}`,
              accessibilityLabel: t('profile.providerKeys.catalogMode.title'),
              accessibilityHint: catalogModeReadOnly
                ? t('profile.providerKeys.kiloCreditsFallback.readOnly')
                : undefined,
            })}
          </View>
          {catalogModeReadOnly ? (
            <Text variant="caption">{t('profile.providerKeys.kiloCreditsFallback.readOnly')}</Text>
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
