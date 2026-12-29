/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { GitHubIdentityRow } from '@/components/integrations/github-identity-row';
import { ScreenHeader } from '@/components/screen-header';
import { RowGroup } from '@/components/ui/row-group';
import { Section } from '@/components/ui/section';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['connected', 'revoked', 'error'] as const;

type IntegrationsGitHubIdentityFixtureState = (typeof FIXTURE_STATES)[number];

export function isIntegrationsGitHubIdentityFixtureState(
  value: string | undefined
): value is IntegrationsGitHubIdentityFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only renderer for the personal GitHub identity row states
 * (`connected`, `revoked`, `error`) without a backend.
 */
export function IntegrationsGitHubIdentityFixture({
  state,
}: Readonly<{ state: IntegrationsGitHubIdentityFixtureState }>) {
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
          <Text variant="muted">{t('integrations.subtitle')}</Text>
          <RowGroup leadingTile>
            <GitHubIdentityRow
              state={state}
              onReconnect={() => undefined}
              onRetry={() => undefined}
            />
          </RowGroup>
        </Section>
      </DetailScreenScrollView>
    </View>
  );
}
