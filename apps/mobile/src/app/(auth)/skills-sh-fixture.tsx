/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';

import { SkillFormSheet } from '@/components/profiles/skill-form-sheet';

const FIXTURE_STATES = ['skills-sh', 'pending', 'error', 'custom'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'skills-sh';
}

const DUPLICATE_SKILL_MESSAGE = "A skill named 'frontend-design' already exists in this profile";

/** Development-only route for the design gate's skills.sh add-sheet states. */
export default function SkillsShFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  const initialMode: 'custom' | 'skills-sh' = active === 'custom' ? 'custom' : 'skills-sh';
  return (
    <SkillFormSheet
      key={active}
      skill={null}
      initialMode={initialMode}
      isSaving={active === 'pending'}
      saveFailure={active === 'error' ? DUPLICATE_SKILL_MESSAGE : null}
      onClose={() => undefined}
      onSave={() => Promise.resolve()}
    />
  );
}
