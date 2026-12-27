import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  BrowserControlEditor,
  BrowserControlLoadingView,
} from '@/components/organization/browser-control-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { browserControlValues } from '@/lib/organization/browser-control';
import { TabBarLabelContext } from '@/lib/tab-bar-clearance';
import { cn } from '@/lib/utils';

const STATES = ['happy', 'unreadable', 'loading', 'error'] as const;
type BrowserControlFixtureState = (typeof STATES)[number];

function normalizeState(state: string | undefined): BrowserControlFixtureState {
  return STATES.find(candidate => candidate === state) ?? 'happy';
}

const HAPPY_SETTINGS = {
  browserControl: 'playwright_only',
  browserAllowedOrigins: ['https://example.com', 'https://app.example.com:8443'],
};

const UNREADABLE_SETTINGS = {
  browserControl: 'ask',
  browserAllowedOrigins: ['https://example.com/checkout', 'https://example.com'],
};

const noop = (): void => undefined;

/**
 * Development-only renderer for the Browser control screen. Each design-gate
 * link selects one still state (`happy`, `unreadable`, `loading`, `error`)
 * without touching a backend.
 */
export function BrowserControlFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const title = t('organization.browserControl.title');

  // The fixture lives outside the tabs navigator, which draws no tab bar: the
  // root-stack clearance keeps the scroll viewport ending at the safe area
  // instead of reserving a phantom tab bar band above the gesture bar.
  const content = (() => {
    if (active === 'loading') {
      return (
        <View className="flex-1 bg-background">
          <ScreenHeader title={title} />
          <BrowserControlLoadingView />
        </View>
      );
    }

    if (active === 'error') {
      return (
        <View className="flex-1 bg-background">
          <ScreenHeader title={title} />
          <QueryError
            className="bg-background"
            message={t('organization.browserControl.loadError')}
            onRetry={noop}
            isRetrying={false}
          />
        </View>
      );
    }

    const values = browserControlValues(
      active === 'unreadable' ? UNREADABLE_SETTINGS : HAPPY_SETTINGS
    );

    return (
      <View className="flex-1 bg-background">
        <ScreenHeader title={title} />
        <TabScreenScrollView
          className="flex-1"
          contentContainerClassName={cn(SCREEN_BODY_CLASS, 'pb-8')}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <BrowserControlEditor
            savedControl={values.browserControl}
            savedOrigins={values.browserAllowedOrigins}
            controlUnreadable={values.controlUnreadable}
            saving={false}
            statusMessage={null}
            statusIsError={false}
            onSave={noop}
          />
        </TabScreenScrollView>
      </View>
    );
  })();

  return <TabBarLabelContext value={null}>{content}</TabBarLabelContext>;
}
