/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { ScrollView, View } from 'react-native';

import { ScreenHeader } from '@/components/screen-header';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { SessionPreviewSheetBody } from './session-preview-row';
import {
  manualPreviewPortErrorMessage,
  type PreviewOpeningTarget,
  type PreviewService,
  type PreviewState,
} from './session-preview-services-state';

const STATES = [
  'loading',
  'empty',
  'failed',
  'unavailable',
  'services',
  'invalid-port',
  'opening',
] as const;
type FixtureState = (typeof STATES)[number];

const SERVICES: readonly PreviewService[] = [
  { port: 5173, name: 'Web app' },
  { port: 3000, name: 'API', description: 'Local API server' },
];

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'services';
}

function fixtureState(active: FixtureState): PreviewState {
  if (active === 'loading') {
    return { kind: 'loading' };
  }
  if (active === 'failed') {
    return { kind: 'failed' };
  }
  if (active === 'unavailable') {
    return { kind: 'unavailable', status: 'not_running' };
  }
  if (active === 'services') {
    return { kind: 'services', services: [...SERVICES] };
  }
  return { kind: 'empty' };
}

function fixtureOpening(active: FixtureState): PreviewOpeningTarget {
  return active === 'opening' ? { source: 'manual', port: 5173 } : null;
}

function fixtureInitialPort(active: FixtureState): string | undefined {
  if (active === 'invalid-port') {
    return '80';
  }
  if (active === 'opening') {
    return '5173';
  }
  return undefined;
}

/**
 * Development-only renderer for the session preview sheet body. Each
 * design-gate link selects one still state (`loading`, `empty`, `failed`,
 * `unavailable`, `services`, `invalid-port`, `opening`) without a backend.
 */
export function SessionPreviewFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.preview.title')} />
      <ScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <SessionPreviewSheetBody
          state={fixtureState(active)}
          opening={fixtureOpening(active)}
          onOpenPort={() => undefined}
          onRefresh={() => undefined}
          manualInitialPort={fixtureInitialPort(active)}
          manualInitialError={active === 'invalid-port' ? manualPreviewPortErrorMessage() : null}
        />
      </ScrollView>
    </View>
  );
}
