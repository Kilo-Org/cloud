/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import {
  type BuiltInOrganizationModeRow,
  partitionOrganizationModes,
} from '@/components/organization/default-modes';
import { type OrgMode } from '@/components/organization/org-mode-form-model';
import {
  OrganizationModesSections,
  OrganizationModesSkeleton,
} from '@/components/organization/modes-screen';
import { QueryError } from '@/components/query-error';
import { ScreenHeader } from '@/components/screen-header';
import { TabScreenScrollView } from '@/components/tab-screen';
import { SCREEN_BODY_CLASS } from '@/lib/layout';
import { parseParam } from '@/lib/route-params';

const FIXTURE_STATES = ['merged', 'defaults-only', 'loading', 'error'] as const;
type OrgModesFixtureState = (typeof FIXTURE_STATES)[number];

const noop = () => undefined;

function storedMode({
  id,
  name,
  slug,
  description,
}: {
  id: string;
  name: string;
  slug: string;
  description: string;
}): OrgMode {
  return {
    id,
    organization_id: '00000000-0000-4000-8000-000000000001',
    name,
    slug,
    created_by: 'user-fixture',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    config: {
      roleDefinition: `${name} role.`,
      description,
      whenToUse: '',
      customInstructions: '',
      groups: [],
    },
  };
}

const MERGED_STORED_MODES: readonly OrgMode[] = [
  storedMode({
    id: 'mode-code-override',
    name: 'Code',
    slug: 'code',
    description: 'House coding standards',
  }),
  storedMode({
    id: 'mode-reviewer',
    name: 'Reviewer',
    slug: 'reviewer',
    description: 'Reviews changes',
  }),
];

/**
 * Development-only route for the design gate: the organization Custom Modes
 * screen with built-in modes merged with overrides, built-in defaults only,
 * loading, and error states. The development fixture path in
 * `src/app/+native-intent.tsx` maps to it, and a release build refuses the path
 * outright so the fixture is never reachable while signed out.
 */
export default function OrgModesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t, i18n } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const fixtureState: OrgModesFixtureState = parseParam(state, FIXTURE_STATES) ?? 'merged';
  const partition = partitionOrganizationModes(
    fixtureState === 'merged' ? MERGED_STORED_MODES : []
  );

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('agentChat.modePicker.customModes')} />
      <FixtureBody
        fixtureState={fixtureState}
        builtInModes={partition.builtInModes}
        customModes={partition.customModes}
        language={i18n.language}
      />
    </View>
  );
}

function FixtureBody({
  fixtureState,
  builtInModes,
  customModes,
  language,
}: {
  fixtureState: OrgModesFixtureState;
  builtInModes: readonly BuiltInOrganizationModeRow[];
  customModes: readonly OrgMode[];
  language: string;
}) {
  if (fixtureState === 'loading') {
    return (
      <TabScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <OrganizationModesSkeleton />
      </TabScreenScrollView>
    );
  }
  if (fixtureState === 'error') {
    return <QueryError variant="neutral" />;
  }
  return (
    <TabScreenScrollView
      className="flex-1"
      contentContainerClassName={SCREEN_BODY_CLASS}
      showsVerticalScrollIndicator={false}
      testID="organization-modes-list"
    >
      <OrganizationModesSections
        builtInModes={builtInModes}
        customModes={customModes}
        language={language}
        onOpenMode={noop}
      />
    </TabScreenScrollView>
  );
}
