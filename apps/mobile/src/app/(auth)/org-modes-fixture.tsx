import { Redirect, useLocalSearchParams } from 'expo-router';

import { ModeForm } from '@/components/organization/mode-form';
import { type OrgMode, resolveOrgModeEntry } from '@/components/organization/org-mode-form-model';
import { OrganizationModesView } from '@/components/organization/modes-screen';

const FIXTURE_STATES = [
  'list',
  'list-empty-custom',
  'edit-builtin-default',
  'edit-builtin-overridden',
] as const;
type OrgModesFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): OrgModesFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'list';
}

const FIXTURE_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const OVERRIDDEN_ARCHITECT_ID = '00000000-0000-4000-8000-000000000002';
const CUSTOM_REVIEWER_ID = '00000000-0000-4000-8000-000000000003';

function fixtureStoredMode(mode: {
  id: string;
  name: string;
  slug: string;
  description: string;
  roleDefinition: string;
}): OrgMode {
  return {
    id: mode.id,
    organization_id: FIXTURE_ORGANIZATION_ID,
    name: mode.name,
    slug: mode.slug,
    created_by: 'user-1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    config: {
      roleDefinition: mode.roleDefinition,
      description: mode.description,
      whenToUse: '',
      customInstructions: '',
      groups: ['read'],
    },
  };
}

const OVERRIDDEN_ARCHITECT = fixtureStoredMode({
  id: OVERRIDDEN_ARCHITECT_ID,
  name: 'Architect',
  slug: 'architect',
  description: 'Plan and design before implementation',
  roleDefinition: 'You are the organization architect.',
});

const CUSTOM_REVIEWER = fixtureStoredMode({
  id: CUSTOM_REVIEWER_ID,
  name: 'Reviewer',
  slug: 'reviewer',
  description: 'Review changes before merge',
  roleDefinition: 'You review every change.',
});

const LIST_STORED_MODES: readonly OrgMode[] = [OVERRIDDEN_ARCHITECT, CUSTOM_REVIEWER];
const EDIT_OVERRIDDEN_STORED_MODES: readonly OrgMode[] = [OVERRIDDEN_ARCHITECT];

const noop = () => undefined;

/**
 * Development-only route for the design gate: the Organization Modes screen
 * with built-in defaults, overrides and custom modes, plus the built-in mode
 * form in its default and overridden states.
 */
export default function OrgModesFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = fixtureState(state);

  if (active === 'edit-builtin-default') {
    const entry = resolveOrgModeEntry('default-architect', [], FIXTURE_ORGANIZATION_ID);
    return (
      <ModeForm
        key={active}
        organizationId={FIXTURE_ORGANIZATION_ID}
        mode={entry?.mode}
        isBuiltIn={entry?.isBuiltIn}
        isOverridden={entry?.isOverridden}
        existingModes={[]}
      />
    );
  }

  if (active === 'edit-builtin-overridden') {
    const entry = resolveOrgModeEntry(
      OVERRIDDEN_ARCHITECT_ID,
      EDIT_OVERRIDDEN_STORED_MODES,
      FIXTURE_ORGANIZATION_ID
    );
    return (
      <ModeForm
        key={active}
        organizationId={FIXTURE_ORGANIZATION_ID}
        mode={entry?.mode}
        isBuiltIn={entry?.isBuiltIn}
        isOverridden={entry?.isOverridden}
        existingModes={EDIT_OVERRIDDEN_STORED_MODES}
      />
    );
  }

  const storedModes = active === 'list-empty-custom' ? [] : LIST_STORED_MODES;
  return (
    <OrganizationModesView
      key={active}
      organizationId={FIXTURE_ORGANIZATION_ID}
      storedModes={storedModes}
      isPending={false}
      isError={false}
      error={null}
      isFetching={false}
      onRetry={noop}
      onOpenModeForm={noop}
      onCreateMode={noop}
    />
  );
}
