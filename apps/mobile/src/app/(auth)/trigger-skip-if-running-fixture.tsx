import { Redirect, useLocalSearchParams } from 'expo-router';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, ScrollView, type ScrollViewInstance, View } from 'react-native';

import { TriggerFormBehaviour } from '@/components/cloud-triggers/trigger-form-behaviour';
import { ScreenHeader } from '@/components/screen-header';
import {
  createTriggerDraft,
  defaultPrompt,
  type TriggerDraft,
} from '@/lib/cloud-triggers/trigger-draft';
import { TRIGGER_FIELD_EXAMPLES } from '@/lib/cloud-triggers/trigger-field-examples';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

const FIXTURE_STATES = ['webhook-off', 'webhook-on', 'scheduled-on', 'edit-on'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

function fixtureDraft(fixtureState: FixtureState): TriggerDraft {
  const draft = createTriggerDraft('UTC');
  if (fixtureState === 'scheduled-on') {
    return {
      ...draft,
      activation: 'scheduled',
      prompt: defaultPrompt('scheduled'),
      skipIfRunning: true,
    };
  }
  return {
    ...draft,
    bodySchemaJson: TRIGGER_FIELD_EXAMPLES.bodySchema,
    skipIfRunning: fixtureState !== 'webhook-off',
  };
}

function TriggerSkipIfRunningFixture({ fixtureState }: Readonly<{ fixtureState: FixtureState }>) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<TriggerDraft>(() => fixtureDraft(fixtureState));
  const scrollRef = useRef<ScrollViewInstance>(null);
  const viewportHeight = useRef(0);
  const contentHeight = useRef(0);

  // The full behaviour block is taller than a compact window; scroll to its
  // bottom there so the skip-if-running switch stays in the captured viewport.
  const revealOptions = () => {
    if (viewportHeight.current > 0 && contentHeight.current > viewportHeight.current) {
      scrollRef.current?.scrollToEnd({ animated: false });
    }
  };

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('cloudAgent.triggers.title')} />
      <ScrollView
        ref={scrollRef}
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        onLayout={(event: LayoutChangeEvent) => {
          viewportHeight.current = event.nativeEvent.layout.height;
          revealOptions();
        }}
        onContentSizeChange={(_width, height) => {
          contentHeight.current = height;
          revealOptions();
        }}
      >
        <TriggerFormBehaviour
          mode={fixtureState === 'edit-on' ? 'edit' : 'create'}
          draft={draft}
          problems={{}}
          authConfigured={false}
          secretResetKey={0}
          onDraftChange={setDraft}
        />
        <View className="h-12" />
      </ScrollView>
    </View>
  );
}

/**
 * Development-only route for the design gate: the trigger form's skip-if-running
 * switch off/on for webhooks, on for a schedule, and on in edit mode. The
 * development fixture path in `design-gate-fixture-route.ts` maps to it, and a
 * release build refuses the path outright.
 */
export default function TriggerSkipIfRunningFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'webhook-off';
  return <TriggerSkipIfRunningFixture key={fixtureState} fixtureState={fixtureState} />;
}
