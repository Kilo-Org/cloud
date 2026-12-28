/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { IntegrationProviderRow } from '@/components/integrations/integration-provider-row';
import { ScreenHeader } from '@/components/screen-header';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { type IntegrationRow } from '@/lib/integrations/integration-rows';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_ROW: IntegrationRow = {
  provider: 'linear',
  installed: true,
  accountLabel: 'Acme Linear',
  disconnectIntegrationId: 'linear-fixture',
  canDisconnectNatively: true,
  webManaged: false,
  actionPending: false,
};

/**
 * Development-only renderer for an installed Linear row that opens the isolated
 * app-shell integration page from its body while keeping the trailing
 * Disconnect control separate.
 */
export function IntegrationsLinearManageFixture() {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('integrations.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <Section>
          <RowGroup leadingTile>
            <IntegrationProviderRow
              row={FIXTURE_ROW}
              scope="personal"
              role={undefined}
              connecting={false}
              disconnecting={false}
              onConnect={() => undefined}
              onDisconnect={() => undefined}
              onOpenOnWeb={() => undefined}
              onRetryConnection={() => undefined}
              retryingConnection={false}
            />
          </RowGroup>
        </Section>
      </DetailScreenScrollView>
    </View>
  );
}
