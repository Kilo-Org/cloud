/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  ProfileSkillsView,
  type ProfileSkillViewRow,
} from '@/components/profiles/profile-skills-screen';
import { ScreenHeader } from '@/components/screen-header';

const PROFILE_SKILLS_FIXTURE_STATES = [
  'loading',
  'empty',
  'happy',
  'error',
  'importing',
  'import-error',
  'read-only',
] as const;

export type ProfileSkillsFixtureState = (typeof PROFILE_SKILLS_FIXTURE_STATES)[number];

export function isProfileSkillsFixtureState(
  value: string | undefined
): value is ProfileSkillsFixtureState {
  return value !== undefined && PROFILE_SKILLS_FIXTURE_STATES.some(state => state === value);
}

const SAMPLE_SKILLS: readonly ProfileSkillViewRow[] = [
  {
    id: 'profile-skills-fixture-1',
    name: 'code-review',
    sourceType: 'custom',
    enabled: true,
  },
  {
    id: 'profile-skills-fixture-2',
    name: 'frontend-rules',
    sourceType: 'marketplace',
    enabled: false,
  },
];

const noop = () => undefined;

/**
 * Development-only renderer for the Profile Skills body. The design gate opens
 * each state through `kiloapp:///dev/profile-skills-fixture/<state>` without a
 * backend; the pure view receives fixed props instead of tRPC or auth state.
 */
export function ProfileSkillsFixture({ state }: Readonly<{ state: ProfileSkillsFixtureState }>) {
  const { t } = useTranslation();
  const isLoading = state === 'loading';
  const isEmpty = state === 'empty';
  const isError = state === 'error';
  const isImporting = state === 'importing';
  const isImportError = state === 'import-error';
  const isReadOnly = state === 'read-only';
  const skills: readonly ProfileSkillViewRow[] =
    isLoading || isEmpty || isError ? [] : SAMPLE_SKILLS;

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('profiles.skillsTitle')} />
      <ProfileSkillsView
        skills={skills}
        permission={isReadOnly ? 'read-only' : 'allowed'}
        isPending={isLoading}
        readError={
          isError
            ? {
                variant: 'server',
                title: t('common.couldNotOpen', { label: t('profiles.skillsTitle') }),
                onRetry: noop,
              }
            : null
        }
        atSkillCap={false}
        importing={isImporting}
        importFailure={isImportError ? t('profiles.skillImportErrors.invalidArchive') : null}
        onStartAdd={noop}
        onImport={noop}
        onToggle={isReadOnly ? undefined : noop}
        onEdit={isReadOnly ? undefined : noop}
        onDelete={isReadOnly ? undefined : noop}
      />
    </View>
  );
}
