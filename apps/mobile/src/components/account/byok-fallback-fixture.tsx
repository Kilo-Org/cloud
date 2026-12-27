/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { ByokKiloCreditsFallbackCardView } from './byok-kilo-credits-fallback-card';

const FIXTURE_STATES = ['enabled', 'disabled', 'readonly', 'loading', 'error'] as const;
type ByokFallbackFixtureState = (typeof FIXTURE_STATES)[number];

export function isByokFallbackFixtureState(
  value: string | undefined
): value is ByokFallbackFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const noop = () => undefined;

/**
 * Development-only renderer for the organization BYOK fallback card. Each
 * design-gate link selects one still state (`enabled`, `disabled`, `readonly`,
 * `loading`, `error`) without a backend.
 */
export function ByokFallbackFixture({ state }: Readonly<{ state: ByokFallbackFixtureState }>) {
  const { t } = useTranslation();
  let card: ReactNode = null;
  if (state === 'loading') {
    card = <ByokKiloCreditsFallbackCardView enabled={undefined} canEdit={false} />;
  } else if (state === 'error') {
    card = (
      <ByokKiloCreditsFallbackCardView
        enabled={undefined}
        canEdit={false}
        loadFailed
        onRetry={noop}
      />
    );
  } else {
    card = (
      <ByokKiloCreditsFallbackCardView
        enabled={state !== 'disabled'}
        canEdit={state !== 'readonly'}
        onChange={noop}
      />
    );
  }
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profile.providerKeys.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        {card}
      </DetailScreenScrollView>
    </View>
  );
}
