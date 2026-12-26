import {
  getSecurityCommandFailureCategory,
  type SecurityCommandFailureCategory,
} from '@kilocode/app-shared/security-agent';

import { i18n } from '@/i18n';
import { type SecurityCommand } from '@/lib/security-agent';

// Failure copy is chosen from the shared failure category. Web reads the
// shared English strings in packages/app-shared/src/security-agent/commands.ts,
// so mobile maps each category to a catalog key and translates at toast time.
// Codes whose curated sentence names the GitHub App authorization, a stale
// alert, or the credit balance share categories with the closest existing
// catalog translation instead of adding keys that 86 catalogs would have to
// translate for one code.
const FAILURE_MESSAGE_KEY_BY_CATEGORY = {
  owner_cap_reached: 'securityAgent.commandFailure.ownerCapReached',
  github_auth_invalid: 'securityAgent.commandFailure.githubAuthInvalid',
  finding_unavailable: 'securityAgent.commandFailure.findingUnavailable',
  repository_unavailable: 'securityAgent.commandFailure.repositoryUnavailable',
  invalid_dismiss_target: 'securityAgent.commandFailure.invalidDismissTarget',
  command_stalled: 'securityAgent.commandFailure.commandStalled',
  queue_retries_exhausted: 'securityAgent.commandFailure.queueRetriesExhausted',
  insufficient_credits: 'agentChat.session.notEnoughCredits',
  queue_admission_failed: 'securityAgent.commandFailure.queueAdmissionFailed',
} satisfies Record<SecurityCommandFailureCategory, string>;

const GENERIC_FAILURE_KEY = 'securityAgent.commandFailure.generic';

// Uses the shared category lookup so a known result code translates to its
// catalog copy and everything else (including inherited prototype keys) to the
// generic one. The backend's lastErrorRedacted stays diagnostics-only — it can
// carry raw backend wording, so it never becomes the toast text.
export function getSecurityCommandFailureMessage(command: SecurityCommand): string {
  const category = getSecurityCommandFailureCategory(command);
  const knownKey =
    category && Object.hasOwn(FAILURE_MESSAGE_KEY_BY_CATEGORY, category)
      ? FAILURE_MESSAGE_KEY_BY_CATEGORY[category]
      : undefined;
  return i18n.t(knownKey ?? GENERIC_FAILURE_KEY);
}
