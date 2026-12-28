import {
  type OrganizationSetupChecklist,
  type OrganizationSetupStepKey,
  type OrganizationSetupSummary,
} from '@/components/organization/organization-setup-model';
import { OrganizationSetupView } from '@/components/organization/organization-setup-screen';

const FIXTURE_STATES = [
  'loading',
  'error',
  'empty',
  'in-progress',
  'complete',
  'summary-error',
] as const;
const FIXTURE_STEP_KEYS = [
  'source-control',
  'code-reviewer',
  'invite-team',
] as const satisfies readonly OrganizationSetupStepKey[];

type OrganizationSetupFixtureState = (typeof FIXTURE_STATES)[number];

export function parseOrganizationSetupFixtureState(
  value: string | undefined
): OrganizationSetupFixtureState {
  return FIXTURE_STATES.find(state => state === value) ?? 'in-progress';
}

function fixtureChecklist(
  done: readonly OrganizationSetupStepKey[],
  connectedPlatform: 'github' | null
): OrganizationSetupChecklist {
  const steps = FIXTURE_STEP_KEYS.map(key => ({ key, done: done.includes(key) }));
  return {
    steps,
    completedCount: steps.filter(step => step.done).length,
    totalCount: steps.length,
    connectedPlatform,
  };
}

const COMPLETE_CHECKLIST = fixtureChecklist(
  ['source-control', 'code-reviewer', 'invite-team'],
  'github'
);
const IN_PROGRESS_CHECKLIST = fixtureChecklist(['source-control'], 'github');
const EMPTY_CHECKLIST: OrganizationSetupChecklist = {
  steps: [],
  completedCount: 0,
  totalCount: 0,
  connectedPlatform: null,
};
const COMPLETE_SUMMARY: OrganizationSetupSummary = {
  balanceMicrodollars: 5_000_000,
  recommendationsDigestEnabled: true,
};

const noop = () => undefined;

function checklistForState(
  state: OrganizationSetupFixtureState
): OrganizationSetupChecklist | undefined {
  switch (state) {
    case 'empty': {
      return EMPTY_CHECKLIST;
    }
    case 'in-progress': {
      return IN_PROGRESS_CHECKLIST;
    }
    case 'complete':
    case 'summary-error': {
      return COMPLETE_CHECKLIST;
    }
    case 'loading':
    case 'error': {
      return undefined;
    }
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

/**
 * Development-only renderer for the organization setup screen. Each design-gate
 * link selects one still state (`loading`, `error`, `empty`, `in-progress`,
 * `complete`, `summary-error`) without touching a backend.
 */
export function OrganizationSetupFixture({
  state,
}: Readonly<{ state: OrganizationSetupFixtureState }>) {
  const checklist = checklistForState(state);
  return (
    <OrganizationSetupView
      organizationId="org-fixture"
      checklist={checklist}
      summary={state === 'complete' ? COMPLETE_SUMMARY : undefined}
      isLoading={state === 'loading'}
      isError={state === 'error'}
      summaryLoading={false}
      summaryError={state === 'summary-error'}
      codeReviewerPending={false}
      onRetry={noop}
      onStepAction={noop}
      onOpenHub={noop}
    />
  );
}
