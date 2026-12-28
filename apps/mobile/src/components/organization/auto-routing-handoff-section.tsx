import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { Button } from '@/components/ui/button';
import { Settings2, Workflow } from '@/components/ui/icons';
import { RowFrame } from '@/components/ui/row-frame';
import { RowGroup } from '@/components/ui/row-group';
import { Text } from '@/components/ui/text';
import { openAppShellHandoff } from '@/lib/app-shell-handoff';
import { useSideInsetStyle } from '@/lib/screen-insets';

/**
 * Organization Auto routing hand-off. The editor itself lives in the app shell
 * because it needs the auto-routing procedures, whose UTS scopes are limited to
 * CLI and BFF clients. This section is the mobile entry point for every plan:
 * non-enterprise organizations see it in place of the enterprise-only model
 * access card, and enterprise organizations see it beside the Models,
 * Providers, and Gateways tabs.
 */
export function AutoRoutingHandoffSection({
  organizationId,
  canEditBilling,
}: Readonly<{
  organizationId: string;
  canEditBilling: boolean;
}>) {
  const { t } = useTranslation();
  const sideInsetStyle = useSideInsetStyle();

  return (
    <View className="flex-1" style={sideInsetStyle}>
      <View className="gap-4 px-4 pt-3">
        <View className="gap-1">
          <Text variant="heading">{t('organizationModelAccess.autoRouting')}</Text>
          <Text variant="caption">{t('organizationModelAccess.autoRoutingDescription')}</Text>
        </View>
        {canEditBilling ? null : (
          <Text variant="caption">{t('organizationModelAccess.autoRoutingReadOnly')}</Text>
        )}
        <RowGroup>
          <RowFrame
            icon={Settings2}
            title={t('organizationModelAccess.autoRoutingModeTitle')}
            subtitle={{ text: t('organizationModelAccess.autoRoutingModeDescription') }}
          />
          <RowFrame
            icon={Workflow}
            title={t('organizationModelAccess.customRoutersTitle')}
            subtitle={{ text: t('organizationModelAccess.customRoutersDescription') }}
          />
        </RowGroup>
        <Button
          onPress={() => {
            void openAppShellHandoff(
              { page: 'organization-auto-routing', organizationId },
              { label: t('organizationModelAccess.autoRouting'), retryOnError: true }
            );
          }}
        >
          <Text>{t('organizationModelAccess.openAutoRouting')}</Text>
        </Button>
      </View>
    </View>
  );
}
