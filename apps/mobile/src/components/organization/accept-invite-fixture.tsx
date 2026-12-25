/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { AcceptInviteView, type AcceptInviteViewState } from './accept-invite-screen';

const FIXTURE_STATES = [
  'confirm',
  'accepting',
  'accepted',
  'sso-required',
  'invalid',
  'error',
] as const;

type AcceptInviteFixtureState = (typeof FIXTURE_STATES)[number];

function fixtureState(value: string | undefined): AcceptInviteFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'confirm';
}

function viewStateFor(state: AcceptInviteFixtureState): AcceptInviteViewState {
  switch (state) {
    case 'confirm': {
      return { status: 'confirm' };
    }
    case 'accepting': {
      return { status: 'accepting' };
    }
    case 'accepted': {
      return { status: 'accepted', organizationName: 'Example Organization' };
    }
    case 'sso-required': {
      return { status: 'sso-required' };
    }
    case 'invalid': {
      return { status: 'invalid', reason: 'not_found' };
    }
    case 'error': {
      return { status: 'error', retryable: true };
    }
    default: {
      return { status: 'confirm' };
    }
  }
}

const noop = () => undefined;

/**
 * Development-only renderer for the invitation acceptance screen states. Each
 * design-gate link selects one still state without a backend or a real invite.
 */
export function AcceptInviteFixture({ state }: Readonly<{ state?: string }>) {
  return (
    <AcceptInviteView
      state={viewStateFor(fixtureState(state))}
      onAccept={noop}
      onRetry={noop}
      onSignOut={noop}
      onBack={noop}
    />
  );
}
