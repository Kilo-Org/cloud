import { Redirect, useLocalSearchParams } from 'expo-router';
import { type ComponentProps } from 'react';

import { OrganizationSetupView } from '@/components/organization/organization-setup-screen';

const FIXTURE_STATES = [
  'loading',
  'empty',
  'error',
  'permission-denied',
  'in-progress',
  'partial',
  'complete',
] as const;

type FixtureState = (typeof FIXTURE_STATES)[number];
type SetupViewState = ComponentProps<typeof OrganizationSetupView>['state'];
type Checklist = Extract<SetupViewState, { kind: 'checklist' }>['checklist'];

const noop = () => undefined;

function fixtureState(value: string | undefined): FixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'in-progress';
}

function buildChecklist({
  sourceControl,
  codeReviewer,
  inviteTeam,
  connectedPlatform,
}: {
  sourceControl: boolean;
  codeReviewer: boolean;
  inviteTeam: boolean;
  connectedPlatform: Checklist['connectedPlatform'];
}): Checklist {
  const steps: Checklist['steps'] = [
    { key: 'source-control', done: sourceControl },
    { key: 'code-reviewer', done: codeReviewer },
    { key: 'invite-team', done: inviteTeam },
  ];
  return {
    steps,
    completedCount: steps.filter(step => step.done).length,
    totalCount: steps.length,
    connectedPlatform,
  };
}

function checklistState(checklist: Checklist): SetupViewState {
  return {
    kind: 'checklist',
    checklist,
    codeReviewerBusy: false,
    onConnectSourceControl: noop,
    onEnableCodeReviewer: noop,
    onInviteTeam: noop,
    onBackToHub: noop,
  };
}

function viewState(active: FixtureState): SetupViewState {
  switch (active) {
    case 'loading': {
      return { kind: 'loading' };
    }
    case 'empty': {
      return { kind: 'empty' };
    }
    case 'error': {
      return { kind: 'error', isRetrying: false, onRetry: noop };
    }
    case 'permission-denied': {
      return { kind: 'permission-denied' };
    }
    case 'in-progress': {
      return checklistState(
        buildChecklist({
          sourceControl: false,
          codeReviewer: false,
          inviteTeam: false,
          connectedPlatform: null,
        })
      );
    }
    case 'partial': {
      return checklistState(
        buildChecklist({
          sourceControl: true,
          codeReviewer: false,
          inviteTeam: false,
          connectedPlatform: 'github',
        })
      );
    }
    case 'complete': {
      return checklistState(
        buildChecklist({
          sourceControl: true,
          codeReviewer: true,
          inviteTeam: true,
          connectedPlatform: 'github',
        })
      );
    }
    default: {
      return checklistState(
        buildChecklist({
          sourceControl: false,
          codeReviewer: false,
          inviteTeam: false,
          connectedPlatform: null,
        })
      );
    }
  }
}

/** Development-only route for the design gate's organization setup states. */
export default function OrganizationSetupFixtureRoute() {
  const { state } = useLocalSearchParams<{ state?: string }>();
  if (!__DEV__) {
    return <Redirect href="/(auth)/login" />;
  }
  return <OrganizationSetupView state={viewState(fixtureState(state))} />;
}
