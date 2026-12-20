import { MINIMUM_BALANCE_DOLLARS } from '@kilocode/app-shared/commerce';
import {
  buildAccessLevelEligibility,
  type AccessLevel,
  type AccessLevelEligibility,
} from '@/lib/access-level-eligibility';

export { MINIMUM_BALANCE_DOLLARS as CLOUD_AGENT_NEXT_MIN_BALANCE_DOLLARS };

export type CloudAgentNextAccessLevel = AccessLevel;

export type CloudAgentNextEligibility = AccessLevelEligibility;

export function buildCloudAgentNextEligibility(balance: number): CloudAgentNextEligibility {
  return buildAccessLevelEligibility(balance, MINIMUM_BALANCE_DOLLARS);
}
