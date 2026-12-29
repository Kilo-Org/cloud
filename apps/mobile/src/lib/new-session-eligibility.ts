import {
  CLOUD_AGENT_MIN_BALANCE_DOLLARS,
  meetsCloudAgentMinimumBalance,
} from '@kilocode/app-shared/cloud-agent';

type NewSessionEligibilityStatus = 'unknown' | 'eligible' | 'limited';

type NewSessionEligibility = {
  status: NewSessionEligibilityStatus;
  /** Spendable balance in dollars when the balance read settled; null otherwise. */
  balance: number | null;
  minimumBalanceDollars: number;
};

type NewSessionEligibilityModelOption = {
  id: string;
  isFree?: boolean;
  hasUserByokAvailable?: boolean;
};

type NewSessionModelBlock = 'pinned' | 'selection' | null;

/**
 * Resolve the Cloud Agent eligibility verdict from the shared minimum balance.
 *
 * Remote CLI targets, a pending balance read, a failed read, and a missing
 * balance all stay `unknown`: the screen never shows the notice, filters the
 * catalog, or blocks Start on a verdict it does not have.
 */
export function resolveNewSessionEligibility(input: {
  isRemoteTarget: boolean;
  isLoading: boolean;
  isError: boolean;
  balance: number | undefined;
}): NewSessionEligibility {
  const unknown: NewSessionEligibility = {
    status: 'unknown',
    balance: null,
    minimumBalanceDollars: CLOUD_AGENT_MIN_BALANCE_DOLLARS,
  };
  if (input.isRemoteTarget || input.isLoading || input.isError || input.balance === undefined) {
    return unknown;
  }
  return {
    status: meetsCloudAgentMinimumBalance(input.balance) ? 'eligible' : 'limited',
    balance: input.balance,
    minimumBalanceDollars: CLOUD_AGENT_MIN_BALANCE_DOLLARS,
  };
}

/** Whether a model stays selectable when the account has limited access. */
export function isModelAllowedWithLimitedAccess(
  model: Pick<NewSessionEligibilityModelOption, 'isFree' | 'hasUserByokAvailable'>
): boolean {
  return model.isFree === true || model.hasUserByokAvailable === true;
}

/**
 * Why a limited-access Cloud Agent session cannot start with the active model,
 * or null when Start stays allowed. Remote targets are never blocked. The
 * lookup runs against the unfiltered catalog once it has loaded, so a persisted
 * paid preference or a pinned agent override is caught even though the picker
 * itself only offers free and BYOK models.
 */
export function resolveNewSessionModelBlock(input: {
  eligibility: NewSessionEligibility;
  isRemoteTarget: boolean;
  catalogLoaded: boolean;
  displayModel: string;
  catalog: readonly NewSessionEligibilityModelOption[];
  isPinnedAgentModel: boolean;
}): NewSessionModelBlock {
  if (
    input.isRemoteTarget ||
    input.eligibility.status !== 'limited' ||
    !input.catalogLoaded ||
    input.displayModel === ''
  ) {
    return null;
  }
  const option = input.catalog.find(candidate => candidate.id === input.displayModel);
  if (option !== undefined && isModelAllowedWithLimitedAccess(option)) {
    return null;
  }
  return input.isPinnedAgentModel ? 'pinned' : 'selection';
}
