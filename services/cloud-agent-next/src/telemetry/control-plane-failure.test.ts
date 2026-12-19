import { describe, expect, it } from 'vitest';
import { CloudAgentRunFailureClassifications } from '@kilocode/worker-utils/cloud-agent-queue-report';
import { CONTROL_PLANE_FAILURE_REASON_VALUES } from '../shared/control-plane-protocol.js';
import {
  CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV,
  classifyControlPlaneFailure,
  classifyControlPlaneRunFailure,
  computeAccountLimitCodeEnabled,
  type ControlPlaneDispatchState,
} from './control-plane-failure.js';

const validPairs = new Set(
  CloudAgentRunFailureClassifications.map(
    classification => `${classification.failureStage}:${classification.failureCode}`
  )
);

type Status = 'failed' | 'interrupted';

const cases: ReadonlyArray<
  readonly [string | undefined, ControlPlaneDispatchState, Status, string, string]
> = [
  // failed: coordinator reasons keep their bounded mapping.
  ['missing_metadata', 'pre_dispatch', 'failed', 'pre_dispatch', 'session_metadata_missing'],
  ['missing_metadata', 'accepted', 'failed', 'pre_dispatch', 'session_metadata_missing'],
  ['preparation_timeout', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['attach_exhausted', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['prompt_exhausted', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['prompt_exhausted', 'pre_dispatch', 'failed', 'pre_dispatch', 'invalid_delivery_request'],
  ['environment_failed', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['environment_failed', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  ['launch_failed', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  ['provider_unknown', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['provider_unknown', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  ['runtime_unhealthy', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['runtime_unhealthy', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  [
    'health_unhealthy_absent',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  ['health_unhealthy_absent', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  [
    'health_unhealthy_unresponsive',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  [
    'health_unhealthy_unresponsive',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'wrapper_start_failed',
  ],
  [
    'environment_stopped',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  ['environment_stopped', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  [
    'credential_containment_unavailable',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  [
    'credential_containment_unavailable',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'sandbox_connect_failed',
  ],
  ['kilo_unhealthy', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['kilo_unhealthy', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['control_replaced', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['control_replaced', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  [
    'control_disconnected',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  ['control_disconnected', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['idle', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['idle', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['heartbeat_expired', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_ping_timeout'],
  ['heartbeat_expired', 'pre_dispatch', 'failed', 'pre_dispatch', 'wrapper_start_failed'],
  ['accepted_overdue', 'pre_dispatch', 'failed', 'post_dispatch_no_activity', 'wrapper_no_output'],
  ['invalid_model', 'pre_dispatch', 'failed', 'pre_dispatch', 'model_missing'],
  // failed: a cancellation reason or arbitrary text is never an interruption stage.
  ['queued_message_cancelled', 'pre_dispatch', 'failed', 'unknown', 'unclassified'],
  ['interruption_unconfirmed', 'accepted', 'failed', 'unknown', 'unclassified'],
  [undefined, 'pre_dispatch', 'failed', 'unknown', 'unclassified'],
  ['some_wrapper_reason', 'accepted', 'failed', 'unknown', 'unclassified'],
  ['some wrapper text', 'accepted', 'failed', 'unknown', 'unclassified'],
  // interrupted: the lifecycle status decides, regardless of the reason text.
  ['queued_message_cancelled', 'pre_dispatch', 'interrupted', 'interruption', 'user_interrupt'],
  ['interruption_unconfirmed', 'accepted', 'interrupted', 'interruption', 'user_interrupt'],
  [undefined, 'pre_dispatch', 'interrupted', 'interruption', 'system_interrupt'],
  ['missing_metadata', 'pre_dispatch', 'interrupted', 'interruption', 'system_interrupt'],
  ['preparation_timeout', 'accepted', 'interrupted', 'interruption', 'system_interrupt'],
  ['some_wrapper_reason', 'accepted', 'interrupted', 'interruption', 'system_interrupt'],
  // The new plane's Stop/cancel reason maps to a user interruption.
  ['interrupted', 'pre_dispatch', 'interrupted', 'interruption', 'user_interrupt'],
  // The spec §10 reasons for the new plane (the mapping's one owner).
  ['workspace_setup_failed', 'pre_dispatch', 'failed', 'pre_dispatch', 'workspace_setup_failed'],
  ['workspace_setup_failed', 'accepted', 'failed', 'pre_dispatch', 'workspace_setup_failed'],
  [
    'github_installation_token_rejected',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  [
    'github_installation_token_rejected',
    'accepted',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  ['github_ip_allow_list', 'pre_dispatch', 'failed', 'pre_dispatch', 'workspace_setup_failed'],
  ['github_ip_allow_list', 'accepted', 'failed', 'pre_dispatch', 'workspace_setup_failed'],
  [
    'github_repository_access_denied',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  [
    'github_repository_access_denied',
    'accepted',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  [
    'github_integration_mismatch',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  [
    'github_integration_mismatch',
    'accepted',
    'failed',
    'pre_dispatch',
    'workspace_setup_failed',
  ],
  ['billing_blocked', 'pre_dispatch', 'failed', 'pre_dispatch', 'payment_required'],
  ['billing_blocked', 'accepted', 'failed', 'pre_dispatch', 'payment_required'],
  ['container_limit_reached', 'pre_dispatch', 'failed', 'pre_dispatch', 'container_limit_reached'],
  ['container_limit_reached', 'accepted', 'failed', 'pre_dispatch', 'container_limit_reached'],
  ['byoc_aws_quota_exceeded', 'pre_dispatch', 'failed', 'pre_dispatch', 'container_limit_reached'],
  ['byoc_aws_quota_exceeded', 'accepted', 'failed', 'pre_dispatch', 'container_limit_reached'],
  ['account_blocked', 'pre_dispatch', 'failed', 'pre_dispatch', 'account_blocked'],
  ['account_blocked', 'accepted', 'failed', 'pre_dispatch', 'account_blocked'],
  ['invalid_configuration', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  ['invalid_configuration', 'accepted', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  ['sandbox_unreachable', 'pre_dispatch', 'failed', 'pre_dispatch', 'sandbox_connect_failed'],
  [
    'billing_unavailable',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'admission_billing_unavailable',
  ],
  ['billing_unavailable', 'accepted', 'failed', 'pre_dispatch', 'admission_billing_unavailable'],
  [
    'compute_admission_unavailable',
    'pre_dispatch',
    'failed',
    'pre_dispatch',
    'admission_billing_unavailable',
  ],
  ['agent_unavailable', 'pre_dispatch', 'failed', 'pre_dispatch', 'kilo_server_failed'],
  ['agent_unavailable', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['connection_lost', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  [
    'connection_lost',
    'pre_dispatch',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  ['sandbox_lost', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['agent_restarted', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  [
    'sandbox_out_of_memory',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_disconnected',
  ],
  ['agent_unresponsive', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_disconnected'],
  ['no_progress', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_no_output'],
  ['no_outcome', 'accepted', 'failed', 'post_dispatch_no_activity', 'wrapper_no_output'],
  [
    'completion_unconfirmed',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_no_output',
  ],
  [
    'prompt_failed',
    'accepted',
    'failed',
    'post_dispatch_no_activity',
    'wrapper_error_before_activity',
  ],
  ['sandbox_stopped', 'accepted', 'failed', 'interruption', 'system_interrupt'],
  ['execution_limit', 'accepted', 'failed', 'interruption', 'system_interrupt'],
  ['sandbox_stopped', 'accepted', 'interrupted', 'interruption', 'system_interrupt'],
  ['execution_limit', 'accepted', 'interrupted', 'interruption', 'system_interrupt'],
];

describe('computeAccountLimitCodeEnabled', () => {
  it('enables the dedicated code only for the exact value 1', () => {
    expect(
      computeAccountLimitCodeEnabled({ [CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV]: '1' })
    ).toBe(true);
    expect(
      computeAccountLimitCodeEnabled({ [CLOUD_AGENT_COMPUTE_ACCOUNT_LIMIT_CODE_ENV]: 'true' })
    ).toBe(false);
    expect(computeAccountLimitCodeEnabled({})).toBe(false);
    expect(computeAccountLimitCodeEnabled(undefined)).toBe(false);
  });
});

describe('classifyControlPlaneFailure', () => {
  it('classifies a quiet drain expiry as a platform failure without wrapper output', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'completion_quiet_drain',
        dispatchState: 'accepted',
        status: 'failed',
      })
    ).toMatchObject({
      stage: 'post_dispatch_no_activity',
      code: 'wrapper_no_output',
      responsibility: 'platform',
    });
  });

  it('attributes quota denial to account capacity rather than provider or wrapper failure', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'container_limit_reached',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'container_limit_reached',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'container_limit_reached',
    });
  });

  it('keeps the legacy quota classification until the compute account limit code is enabled', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'byoc_aws_quota_exceeded',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'container_limit_reached',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'container_limit_reached',
    });
  });

  it('counts an enabled BYOC AWS account quota as the user compute account limit, not a container or connectivity fault', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'byoc_aws_quota_exceeded',
        dispatchState: 'pre_dispatch',
        status: 'failed',
        computeAccountLimitCode: true,
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'compute_account_limit_reached',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'compute_account_limit_reached',
    });
  });
  it('attributes a blocked account to the user with its own reason', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'account_blocked',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'account_blocked',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'account_blocked',
    });
  });
  it('attributes Vercel billing credit denial to the user and admission outage to the platform', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'billing_blocked',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toMatchObject({
      stage: 'pre_dispatch',
      code: 'payment_required',
      responsibility: 'user',
      failureReason: 'insufficient_credits',
    });
    expect(
      classifyControlPlaneRunFailure({
        reason: 'billing_unavailable',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toMatchObject({
      stage: 'pre_dispatch',
      code: 'admission_billing_unavailable',
      responsibility: 'platform',
      failureReason: 'admission_billing_unavailable',
    });
  });

  it('attributes an organization IP allow-list grant denial to the user', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'github_ip_allow_list',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'source_control_configuration',
    });
  });

  it('keeps an unconfirmed GitHub credential rejection unknown', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'github_installation_token_rejected',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      reportStatus: 'failed',
      responsibility: 'unknown',
      failureReason: 'workspace_unknown',
    });
  });

  it('attributes a GitHub repository-access grant denial to the user', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'github_repository_access_denied',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'source_control_authentication',
    });
  });

  it('attributes a GitHub connection mismatch grant denial to the user', () => {
    expect(
      classifyControlPlaneRunFailure({
        reason: 'github_integration_mismatch',
        dispatchState: 'pre_dispatch',
        status: 'failed',
      })
    ).toEqual({
      stage: 'pre_dispatch',
      code: 'workspace_setup_failed',
      reportStatus: 'failed',
      responsibility: 'user',
      failureReason: 'source_control_authentication',
    });
  });

  it.each(cases)(
    'maps %s at %s for %s to %s/%s',
    (reason, dispatchState, status, failureStage, failureCode) => {
      expect(classifyControlPlaneFailure(reason, dispatchState, status)).toEqual({
        stage: failureStage,
        code: failureCode,
      });
    }
  );

  it('only returns valid reporting classifications', () => {
    for (const [reason, dispatchState, status] of cases) {
      const classification = classifyControlPlaneFailure(reason, dispatchState, status);
      expect(validPairs.has(`${classification.stage}:${classification.code}`)).toBe(true);
    }
  });

  it('never reports an interruption stage for a failed run', () => {
    for (const [reason, dispatchState] of [
      ['queued_message_cancelled', 'pre_dispatch'],
      ['interruption_unconfirmed', 'accepted'],
      [undefined, 'pre_dispatch'],
      ['missing_metadata', 'pre_dispatch'],
    ] as const) {
      expect(classifyControlPlaneFailure(reason, dispatchState, 'failed').stage).not.toBe(
        'interruption'
      );
    }
  });

  it('maps every new-plane failure reason to an allowed classification', () => {
    for (const reason of CONTROL_PLANE_FAILURE_REASON_VALUES) {
      for (const dispatchState of ['pre_dispatch', 'accepted'] as const) {
        for (const status of ['failed', 'interrupted'] as const) {
          const classification = classifyControlPlaneFailure(reason, dispatchState, status);
          expect(validPairs.has(`${classification.stage}:${classification.code}`)).toBe(true);
        }
      }
    }
  });
});
