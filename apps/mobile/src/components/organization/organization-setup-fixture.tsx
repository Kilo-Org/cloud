import { type OrgOnboardingChecklist } from '@/lib/hooks/use-org-billing-queries';

import { OrganizationSetupView, type OrganizationSetupViewPhase } from './setup-screen';

const FIXTURE_STATES = ['happy', 'complete', 'loading', 'error', 'empty', 'denied'] as const;

export type OrganizationSetupFixtureState = (typeof FIXTURE_STATES)[number];

/** The fixture state a `?state=` value names; anything else opens `happy`. */
export function organizationSetupFixtureState(
  value: string | undefined
): OrganizationSetupFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'happy';
}

function checklist(done: readonly [boolean, boolean, boolean]): OrgOnboardingChecklist {
  const steps = [
    { key: 'source-control' as const, done: done[0] },
    { key: 'code-reviewer' as const, done: done[1] },
    { key: 'invite-team' as const, done: done[2] },
  ];
  return {
    steps,
    completedCount: steps.filter(step => step.done).length,
    totalCount: steps.length,
    connectedPlatform: done[0] ? 'github' : null,
  };
}

const HAPPY_CHECKLIST = checklist([true, false, false]);
const COMPLETE_CHECKLIST = checklist([true, true, true]);

function fixturePhase(state: OrganizationSetupFixtureState): OrganizationSetupViewPhase {
  if (state === 'loading') {
    return { kind: 'loading' };
  }
  if (state === 'error') {
    return { kind: 'error', isRetrying: false };
  }
  if (state === 'empty') {
    return { kind: 'empty' };
  }
  if (state === 'denied') {
    return { kind: 'denied' };
  }
  if (state === 'complete') {
    return { kind: 'ready', checklist: COMPLETE_CHECKLIST, complete: true };
  }
  return { kind: 'ready', checklist: HAPPY_CHECKLIST, complete: false };
}

const noop = () => undefined;

/**
 * Development-only renderer for the organization setup checklist. The design
 * gate opens every state through `kiloapp:///dev/organization-setup-fixture/<state>`,
 * so each state can be measured without a signed-in organization.
 */
export function OrganizationSetupFixture({
  state,
}: Readonly<{ state: OrganizationSetupFixtureState }>) {
  return (
    <OrganizationSetupView
      phase={fixturePhase(state)}
      onPressStep={noop}
      onRetry={noop}
      onExit={noop}
    />
  );
}
