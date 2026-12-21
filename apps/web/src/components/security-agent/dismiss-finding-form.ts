import {
  DEPENDABOT_DISMISSAL_REASONS,
  type DependabotDismissalReason,
} from '@kilocode/app-shared/security-agent';
import type { SecurityFinding } from '@kilocode/db/schema';

const DISMISS_REASON_COPY: Record<
  DependabotDismissalReason,
  { label: string; description: string }
> = {
  fix_started: {
    label: 'Fix started',
    description: 'A fix for this vulnerability has been started',
  },
  no_bandwidth: {
    label: 'No bandwidth',
    description: 'No bandwidth to fix this vulnerability at this time',
  },
  tolerable_risk: {
    label: 'Tolerable risk',
    description: 'The risk is tolerable for this project',
  },
  inaccurate: {
    label: 'Inaccurate',
    description: 'This alert is inaccurate or incorrect',
  },
  not_used: {
    label: 'Not used',
    description: 'This vulnerable code is not actually used',
  },
};

export const DISMISS_REASONS = DEPENDABOT_DISMISSAL_REASONS.map(value => ({
  value,
  ...DISMISS_REASON_COPY[value],
}));

export type DismissReason = DependabotDismissalReason;

type DismissFindingFormDefaults = {
  reason: DismissReason;
  comment: string;
};

export const MAX_DISMISS_COMMENT_LENGTH = 280;

const EMPTY_DISMISS_FORM: DismissFindingFormDefaults = {
  reason: 'not_used',
  comment: '',
};

function truncateDismissComment(comment: string): string {
  if (comment.length <= MAX_DISMISS_COMMENT_LENGTH) return comment;
  return `${comment.slice(0, MAX_DISMISS_COMMENT_LENGTH - 1)}…`;
}

export function getDismissFindingFormDefaults(
  analysis: SecurityFinding['analysis'] | undefined
): DismissFindingFormDefaults {
  const sandbox = analysis?.sandboxAnalysis;
  if (sandbox) {
    if (sandbox.isExploitable === false) {
      return {
        reason: 'not_used',
        comment: truncateDismissComment(sandbox.exploitabilityReasoning),
      };
    }
    return EMPTY_DISMISS_FORM;
  }

  const triage = analysis?.triage;
  if (triage?.needsSandboxAnalysis === false && triage.suggestedAction === 'dismiss') {
    return {
      reason: 'not_used',
      comment: truncateDismissComment(triage.needsSandboxReasoning),
    };
  }

  return EMPTY_DISMISS_FORM;
}
