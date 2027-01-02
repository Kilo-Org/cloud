/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { FormFieldLabel } from '@/components/ui/form-field-label';
import { ScreenHeader } from '@/components/screen-header';
import { Text } from '@/components/ui/text';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { GitHubIdentityHintCard } from './new-session-github-identity-hint';

type GitHubIdentityHintFixtureState = 'happy' | 'connecting' | 'hidden';

const FIXTURE_STATES = ['happy', 'connecting', 'hidden'] as const;

export function isGitHubIdentityHintFixtureState(
  value: string | undefined
): value is GitHubIdentityHintFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only renderer for the GitHub identity hint under the repository
 * field. The design gate opens `happy`, `connecting`, and `hidden` states
 * through `kiloapp:///dev/github-identity-hint-fixture?state=<state>`.
 */
export function GitHubIdentityHintFixture({
  state,
}: Readonly<{ state: GitHubIdentityHintFixtureState }>) {
  const { t } = useTranslation();
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('common.newSession')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <View className="gap-2">
          <FormFieldLabel label={t('common.repository')} />
          <Text>owner/repository</Text>
          {state === 'hidden' ? null : (
            <GitHubIdentityHintCard
              connecting={state === 'connecting'}
              onConnect={noop}
              onDismiss={noop}
            />
          )}
        </View>
      </DetailScreenScrollView>
    </View>
  );
}
