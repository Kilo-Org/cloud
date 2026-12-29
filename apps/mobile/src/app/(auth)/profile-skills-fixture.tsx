import { Redirect, useLocalSearchParams } from 'expo-router';

import { SkillFormSheetView } from '@/components/profiles/skill-form-sheet';
import { useFormSheetHeaderTopInset } from '@/lib/navigation/sheet-header-top-inset';

const FIXTURE_STATES = ['skills-sh', 'skills-sh-error', 'custom'] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

const INITIAL_SKILLS_SH_SOURCE = {
  'skills-sh': 'anthropics/skills@frontend-design',
  'skills-sh-error': 'http://skills.sh/owner/repo/skill',
  custom: '',
} as const;

function isFixtureState(value: string | undefined): value is FixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

/**
 * Development-only route for the design gate: the add-skill sheet on the
 * custom form, the skills.sh reference form, and its invalid-reference error.
 * The development fixture path in `src/app/+native-intent.tsx` maps to it, and
 * a release build refuses the path outright.
 */
export default function ProfileSkillsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const headerTopInset = useFormSheetHeaderTopInset();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: FixtureState = isFixtureState(state) ? state : 'skills-sh';
  const isSkillsSh = fixtureState !== 'custom';
  const initialSkillsShSource = INITIAL_SKILLS_SH_SOURCE[fixtureState];

  return (
    <SkillFormSheetView
      draftScope={`profiles:skills-fixture:${fixtureState}`}
      skill={null}
      isSaving={false}
      surface="screen"
      headerTopInset={headerTopInset}
      initialSourceKind={isSkillsSh ? 'skills-sh' : 'custom'}
      initialSkillsShSource={initialSkillsShSource}
      initialSkillsShError={fixtureState === 'skills-sh-error' ? 'invalid' : undefined}
      onClose={() => undefined}
      onSave={() => Promise.resolve()}
      onSaveSkillsSh={() => Promise.resolve()}
    />
  );
}
