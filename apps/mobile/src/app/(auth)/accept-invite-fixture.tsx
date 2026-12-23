import { Redirect, useLocalSearchParams } from 'expo-router';

import {
  type AcceptInviteScreenState,
  AcceptInviteStateView,
} from '@/components/organization/accept-invite-screen';

const FIXTURE_STATES = [
  'confirm',
  'accepting',
  'accepted',
  'invalid',
  'sso-required',
  'error',
] as const;
type FixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'confirm';
}

function screenState(state: FixtureState): AcceptInviteScreenState {
  switch (state) {
    case 'confirm': {
      return { kind: 'confirm' };
    }
    case 'accepting': {
      return { kind: 'accepting' };
    }
    case 'accepted': {
      return { kind: 'accepted', organizationId: 'org-fixture' };
    }
    case 'invalid': {
      return { kind: 'invalid', reason: null };
    }
    case 'sso-required': {
      return { kind: 'sso_required' };
    }
    case 'error': {
      return { kind: 'error' };
    }
    default: {
      const unreachable: never = state;
      throw new Error(`Unhandled fixture state: ${JSON.stringify(unreachable)}`);
    }
  }
}

const noop = () => undefined;

/**
 * Development-only invitation acceptance screen in one lifecycle state
 * (`confirm`, `accepting`, `accepted`, `invalid`, `sso-required`, `error`),
 * rendered with the same state view as the signed-in route. The links live at
 * `kiloapp:///dev/accept-invite-fixture/<state>` and map in `+native-intent.tsx`;
 * release builds redirect away.
 */
export default function AcceptInviteFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  const active = fixtureState(state);
  return (
    <AcceptInviteStateView
      state={screenState(active)}
      onAccept={noop}
      onRetry={noop}
      onOpenOrganization={noop}
      onSignOut={noop}
      onLeave={noop}
    />
  );
}
