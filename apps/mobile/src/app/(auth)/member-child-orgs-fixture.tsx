import { Redirect, useLocalSearchParams } from 'expo-router';
import { useTranslation } from 'react-i18next';

import { MemberChildOrgsView } from '@/components/organization/member-child-orgs-sheet';

const FIXTURE_STATES = ['happy', 'empty', 'loading', 'error'] as const;
type MemberChildOrgsFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): MemberChildOrgsFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

const CHILD_ORGANIZATIONS = [
  { id: '00000000-0000-4000-8000-000000000011', name: 'Northwind Lab' },
  { id: '00000000-0000-4000-8000-000000000012', name: 'Contoso Field' },
  { id: '00000000-0000-4000-8000-000000000013', name: 'Fabrikam Ops' },
] as const;

const MEMBERSHIPS = [
  { ...CHILD_ORGANIZATIONS[0], role: 'admin' as const },
  { ...CHILD_ORGANIZATIONS[1], role: 'member' as const },
] as const;

function fixturePhase(active: MemberChildOrgsFixtureState) {
  if (active === 'loading') {
    return { kind: 'loading' } as const;
  }
  if (active === 'empty') {
    return { kind: 'empty' } as const;
  }
  if (active === 'error') {
    return { kind: 'error', isRetrying: false, onRetry: () => undefined } as const;
  }
  return {
    kind: 'form',
    childOrganizations: CHILD_ORGANIZATIONS,
    memberships: MEMBERSHIPS,
    isSaving: false,
    onSave: () => undefined,
  } as const;
}

/** Development-only route for the design gate's four member child-team states. */
export default function MemberChildOrgsFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  const { t } = useTranslation();

  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }

  const active = fixtureState(state);
  return (
    <MemberChildOrgsView
      title={t('organization.memberChildOrgs.title')}
      memberLabel={active === 'loading' ? undefined : 'Dana Member'}
      phase={fixturePhase(active)}
      onCancel={() => undefined}
    />
  );
}
