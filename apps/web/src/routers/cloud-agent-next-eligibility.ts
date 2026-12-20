import { MINIMUM_CREDIT_BALANCE_DOLLARS } from '@kilocode/app-shared/utils';
import {
  buildAccessLevelEligibility,
  type AccessLevel,
  type AccessLevelEligibility,
} from '@/lib/access-level-eligibility';

export const CLOUD_AGENT_NEXT_MIN_BALANCE_DOLLARS = MINIMUM_CREDIT_BALANCE_DOLLARS;

export type CloudAgentNextAccessLevel = AccessLevel;

export type CloudAgentNextEligibility = AccessLevelEligibility;

export function buildCloudAgentNextEligibility(balance: number): CloudAgentNextEligibility {
  return buildAccessLevelEligibility(balance, CLOUD_AGENT_NEXT_MIN_BALANCE_DOLLARS);
}
