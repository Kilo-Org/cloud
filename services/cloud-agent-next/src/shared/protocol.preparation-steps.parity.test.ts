import { describe, expect, it } from 'vitest';
import {
  PREPARING_STEPS as SDK_PREPARING_STEPS,
  SETUP_COMMAND_FALLBACK_LABEL as SDK_SETUP_COMMAND_FALLBACK_LABEL,
  SETUP_COMMAND_LABELS as SDK_SETUP_COMMAND_LABELS,
} from '@kilocode/cloud-agent-sdk/preparation-steps';
import type {
  PreparationAttempt as SdkPreparationAttempt,
  PreparationAttemptStatus as SdkPreparationAttemptStatus,
  PreparationStepKind as SdkPreparationStepKind,
  PreparationStepSnapshot as SdkPreparationStepSnapshot,
  PreparationStepStatus as SdkPreparationStepStatus,
} from '@kilocode/cloud-agent-sdk/preparation-step';

import {
  CONTROL_PLANE_SETUP_COMMAND_FALLBACK_LABEL,
  CONTROL_PLANE_SETUP_COMMAND_LABELS,
} from './control-plane-protocol.js';
import {
  PREPARING_STEPS,
  type PreparationAttempt,
  type PreparationAttemptStatus,
  type PreparationStepKind,
  type PreparationStepSnapshot,
  type PreparationStepStatus,
  type PreparingStep,
} from './protocol.js';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

// This module's preparation wire types stay local because the isolated wrapper
// bundle cannot resolve a workspace package. These compile-time checks fail
// `typecheck` if the local copy drifts from the SDK contract.
type _AssertAttemptStatusParity = Assert<
  Equal<PreparationAttemptStatus, SdkPreparationAttemptStatus>
>;
type _AssertStepKindParity = Assert<Equal<PreparationStepKind, SdkPreparationStepKind>>;
type _AssertStepStatusParity = Assert<Equal<PreparationStepStatus, SdkPreparationStepStatus>>;
type _AssertStepFieldsParity = Assert<
  Equal<Omit<PreparationStepSnapshot, 'key'>, Omit<SdkPreparationStepSnapshot, 'key'>>
>;
type _AssertStepAssignableToSdk = Assert<
  PreparationStepSnapshot extends SdkPreparationStepSnapshot ? true : false
>;
type _AssertStepKeyIsPreparingStep = Assert<Equal<PreparationStepSnapshot['key'], PreparingStep>>;
type _AssertAttemptFieldsParity = Assert<
  Equal<Omit<PreparationAttempt, 'steps'>, Omit<SdkPreparationAttempt, 'steps'>>
>;
type _AssertAttemptStepsParity = Assert<
  Equal<PreparationAttempt['steps'], PreparationStepSnapshot[]>
>;
type _AssertAttemptAssignableToSdk = Assert<
  PreparationAttempt extends SdkPreparationAttempt ? true : false
>;

describe('preparation steps parity', () => {
  it('keeps the wrapper-shared step list equal to the SDK contract', () => {
    expect(PREPARING_STEPS).toEqual(SDK_PREPARING_STEPS);
  });

  it('keeps the wrapper-shared setup command labels equal to the SDK contract', () => {
    expect(CONTROL_PLANE_SETUP_COMMAND_LABELS).toEqual(SDK_SETUP_COMMAND_LABELS);
    expect(CONTROL_PLANE_SETUP_COMMAND_FALLBACK_LABEL).toBe(SDK_SETUP_COMMAND_FALLBACK_LABEL);
  });

  it('keeps the local preparation wire types compatible with the SDK contract', () => {
    const step: PreparationStepSnapshot = {
      id: 'step-1',
      key: 'workspace_setup',
      kind: 'phase',
      label: 'Workspace setup',
      status: 'running',
      startedAt: 1,
      revision: 1,
    };
    const sdkStep: SdkPreparationStepSnapshot = step;
    const attempt: PreparationAttempt = {
      id: 'attempt-1',
      triggerMessageId: 'message-1',
      status: 'running',
      startedAt: 1,
      revision: 1,
      steps: [step],
    };
    const sdkAttempt: SdkPreparationAttempt = attempt;

    expect(sdkStep.key).toBe('workspace_setup');
    expect(sdkAttempt.steps).toHaveLength(1);
  });
});
