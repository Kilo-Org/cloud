/**
 * Sandbox allocation choices for the trigger form, derived from the
 * capabilities query so the mobile form mirrors the web form without copying
 * its schema or presentation tables.
 *
 * The Worker's capability options carry concrete destination requests; this
 * module delegates allocation lookup, formatting, and capability ordering to
 * the shared contract, and answers the two form questions: whether the
 * Sandbox field is shown, and whether the current selection blocks a save.
 */

import {
  type DefaultSandboxDescription,
  describeDefaultSandbox,
  formatSandboxCapacity,
  formatSandboxDestination,
  formatSandboxDestinationForAllocation,
  formatSandboxInstance,
  formatSandboxProvider,
  formatSandboxProviderName,
  getEligibleAllocationChoices,
  getSandboxAllocation,
  getSandboxAllocationRequest,
  getSandboxSelectionOptions,
  groupChoicesByProvider,
  isSelectableSandboxAllocation,
  type SandboxAllocation,
  type SandboxAllocationChoice,
  type SandboxAllocationGroup,
  SELECTABLE_SANDBOX_ALLOCATIONS,
} from '@kilocode/app-shared/cloud-agent';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

export {
  SELECTABLE_SANDBOX_ALLOCATIONS,
  describeDefaultSandbox,
  formatSandboxCapacity,
  formatSandboxDestination,
  formatSandboxDestinationForAllocation,
  formatSandboxInstance,
  formatSandboxProvider,
  formatSandboxProviderName,
  getEligibleAllocationChoices,
  getSandboxAllocation,
  getSandboxAllocationRequest,
  getSandboxSelectionOptions,
  groupChoicesByProvider,
  isSelectableSandboxAllocation,
  type DefaultSandboxDescription,
  type SandboxAllocationChoice,
  type SandboxAllocationGroup,
};

export type TriggerCapabilities =
  inferRouterOutputs<MobileRouter>['webhookTriggers']['capabilities'];
export type TriggerSandboxSelection = NonNullable<TriggerCapabilities['sandboxSelection']>;
type TriggerSandboxOption = TriggerSandboxSelection['options'][number];
export type TriggerSandboxDestination = TriggerSandboxOption['allocation'];

export function isSandboxAllocationAvailable(
  selection: TriggerSandboxSelection | undefined,
  allocation: SandboxAllocation
): boolean {
  return getEligibleAllocationChoices(selection).some(choice => choice.allocation === allocation);
}

export type SandboxAllocationState = Readonly<{
  mode: 'create' | 'edit';
  sandboxAllocation: SandboxAllocation | null;
  initialSandboxAllocation: SandboxAllocation | null;
  canSetSandboxAllocation: boolean;
  sandboxSelection: TriggerSandboxSelection | undefined;
  isLoadingCapabilities: boolean;
  hasCapabilitiesError: boolean;
}>;

export function isSandboxAllocationUnchanged(state: SandboxAllocationState): boolean {
  return state.mode === 'edit' && state.sandboxAllocation === state.initialSandboxAllocation;
}

export function showUnavailableSandbox(state: SandboxAllocationState): boolean {
  if (
    state.sandboxSelection === undefined ||
    state.isLoadingCapabilities ||
    state.hasCapabilitiesError ||
    state.sandboxAllocation === null
  ) {
    return false;
  }
  return !isSandboxAllocationAvailable(state.sandboxSelection, state.sandboxAllocation);
}

export function shouldShowSandboxField(state: SandboxAllocationState): boolean {
  return (
    state.canSetSandboxAllocation ||
    state.initialSandboxAllocation !== null ||
    state.sandboxAllocation !== null ||
    state.hasCapabilitiesError
  );
}

/**
 * A pending non-null selection that differs from the saved value is blocked
 * while the caller cannot choose sandboxes, the capabilities are loading or
 * failed, or the selection is not offered. A saved value left unchanged is
 * always submittable and omitted from the update payload.
 */
export function sandboxAllocationBlocksSubmit(state: SandboxAllocationState): boolean {
  if (state.sandboxAllocation === null || isSandboxAllocationUnchanged(state)) {
    return false;
  }
  return (
    !state.canSetSandboxAllocation ||
    state.isLoadingCapabilities ||
    state.hasCapabilitiesError ||
    !isSandboxAllocationAvailable(state.sandboxSelection, state.sandboxAllocation)
  );
}
