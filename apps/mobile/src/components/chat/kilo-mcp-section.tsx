import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Wrench } from '@/components/ui/icons';
import { PreferenceRow } from '@/components/ui/preference-row';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';

import { type McpSettingsView } from './mcp-settings-state';

type KiloMcpSectionProps = {
  view: McpSettingsView;
  retrying: boolean;
  onToggle: (next: boolean) => void;
  onRetry: () => void;
};

export function KiloMcpSection({
  view,
  retrying,
  onToggle,
  onRetry,
}: Readonly<KiloMcpSectionProps>) {
  const { t } = useTranslation();

  return (
    <View className="gap-2">
      <RowGroup>
        <PreferenceRow
          icon={Wrench}
          title={t('modelChat.mcp.use')}
          subtitle={t('modelChat.mcp.useDescription')}
          value={view.enabled}
          disabled={!view.toggleable}
          busy={view.busy}
          onValueChange={onToggle}
        />
      </RowGroup>
      <View className="min-h-6 justify-center px-1">
        <Text className="text-sm font-medium text-foreground">
          {t(view.statusKey, { count: view.toolCount })}
        </Text>
      </View>
      {view.descriptionKey === null ? null : (
        <Text variant="muted" className="px-1 text-xs">
          {t(view.descriptionKey)}
        </Text>
      )}
      <Text variant="muted" className="px-1 text-xs">
        {t('modelChat.mcp.kiloBuiltIn')}
      </Text>
      {view.retry ? (
        <Button
          // React Native on Android does not restore the label after busy clears on the same view.
          key={retrying ? 'retrying' : 'idle'}
          variant="secondary"
          onPress={onRetry}
          loading={retrying}
          accessibilityLabel={t('common.retry')}
        >
          <Text>{t('common.retry')}</Text>
        </Button>
      ) : null}
    </View>
  );
}
