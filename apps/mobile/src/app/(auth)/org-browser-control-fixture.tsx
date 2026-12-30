import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { BrowserControlForm } from '@/components/organization/browser-control-form';
import { BrowserControlSkeleton } from '@/components/organization/browser-control-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['loading', 'empty', 'error', 'happy', 'readonly', 'unreadable'] as const;
type OrgBrowserControlFixtureState = (typeof FIXTURE_STATES)[number];

function isOrgBrowserControlFixtureState(
  value: string | undefined
): value is OrgBrowserControlFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const HAPPY_ORIGINS = ['https://docs.example.org', 'https://console.example.org:9443'];
const noop = () => undefined;
const noopSave = () => Promise.resolve();

/**
 * Development-only route for the design gate: the organization browser control
 * screen in its loading, empty, error, happy, read-only and unreadable states.
 * The development fixture path in `design-gate-fixture-route.ts` maps to it,
 * and a release build refuses the path outright.
 */
export default function OrgBrowserControlFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();
  const insets = useSafeAreaInsets();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: OrgBrowserControlFixtureState = isOrgBrowserControlFixtureState(state)
    ? state
    : 'happy';

  return (
    <View className="flex-1 bg-background" style={{ paddingBottom: insets.bottom }}>
      <ScreenHeader title={t('organization.browserControl.title')} />
      {fixtureState === 'error' ? (
        <QueryError variant="server" onRetry={noop} />
      ) : (
        <DetailScreenScrollView
          automaticallyAdjustKeyboardInsets
          className="flex-1"
          contentContainerClassName={SCREEN_BODY_CLASS}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {fixtureState === 'loading' ? (
            <BrowserControlSkeleton />
          ) : (
            <BrowserControlForm
              savedControl={fixtureState === 'unreadable' ? 'off' : 'allow'}
              savedOrigins={
                fixtureState === 'happy' ||
                fixtureState === 'readonly' ||
                fixtureState === 'unreadable'
                  ? HAPPY_ORIGINS
                  : []
              }
              controlUnreadable={fixtureState === 'unreadable'}
              canEdit={fixtureState !== 'readonly'}
              saving={false}
              onSave={noopSave}
            />
          )}
        </DetailScreenScrollView>
      )}
    </View>
  );
}
