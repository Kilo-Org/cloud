import { z } from 'zod';
import {
  ENVIRONMENT_BUILD_ACTIVE_STATES,
  ENVIRONMENT_BUILD_FAILURE_CODES,
  ENVIRONMENT_BUILD_FAILURE_REASONS,
  ENVIRONMENT_BUILD_OUTCOMES,
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  ENVIRONMENT_BUILD_STAGE_CODES,
  ENVIRONMENT_BUILD_STATUS_BATCH_MAX,
  ENVIRONMENT_BUILD_TERMINAL_STATES,
  chunkEnvironmentIds,
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  environmentBuildAcceptedSchema,
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  environmentBuildSummarySchema,
  environmentSnapshotSummarySchema,
  isEnvironmentBuildActive,
  isEnvironmentBuildTerminal,
} from '../../../../packages/sandbox-sdk/src/environment-build-status';

export {
  ENVIRONMENT_BUILD_ACTIVE_STATES,
  ENVIRONMENT_BUILD_FAILURE_CODES,
  ENVIRONMENT_BUILD_FAILURE_REASONS,
  ENVIRONMENT_BUILD_OUTCOMES,
  ENVIRONMENT_BUILD_PUBLIC_STATES,
  ENVIRONMENT_BUILD_STAGE_CODES,
  ENVIRONMENT_BUILD_STATUS_BATCH_MAX,
  ENVIRONMENT_BUILD_TERMINAL_STATES,
  chunkEnvironmentIds,
  classifyEnvironmentBuildAction,
  classifyEnvironmentBuildFailure,
  classifyEnvironmentBuildStage,
  environmentBuildAcceptedSchema,
  environmentBuildCancelResultSchema,
  environmentBuildLogsSchema,
  environmentBuildStatusSchema,
  environmentBuildSummarySchema,
  environmentSnapshotSummarySchema,
  isEnvironmentBuildActive,
  isEnvironmentBuildTerminal,
};
export type {
  EnvironmentBuildAccepted,
  EnvironmentBuildActionDescriptor,
  EnvironmentBuildActiveState,
  EnvironmentBuildCancelResult,
  EnvironmentBuildFailureCode,
  EnvironmentBuildFailureReason,
  EnvironmentBuildLogs,
  EnvironmentBuildOutcome,
  EnvironmentBuildPublicState,
  EnvironmentBuildStageCode,
  EnvironmentBuildStatus,
  EnvironmentBuildSummary,
  EnvironmentSnapshotSummary,
} from '../../../../packages/sandbox-sdk/src/environment-build-status';

/**
 * Public environment build contracts (plan "Build admission and execution"),
 * shared by the Worker's tRPC handlers and the web client. They return status
 * and metadata only: no snapshot handle, no secret, no command text and no log
 * of credentials ever crosses this boundary.
 */

export const environmentBuildRequestResultSchema = z.discriminatedUnion('status', [
  environmentBuildAcceptedSchema,
  z
    .object({
      status: z.literal('conflict'),
      reason: z.enum(['build_in_progress', 'revision_changed', 'cleanup_pending']),
      buildId: z.string().uuid().nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal('rejected'),
      reason: z.enum([
        'not_found',
        'unsupported_provider',
        'network_secrets_require_cloudflare',
        'network_secret_configuration_invalid',
        'billing_blocked',
        'container_limit_reached',
        'repository_unauthorized',
      ]),
    })
    .strict(),
]);
export type EnvironmentBuildRequestResult = z.infer<typeof environmentBuildRequestResultSchema>;

/**
 * The AWS SSM parameters a live workspace still pins for one environment. `safe` is false when
 * the Worker cannot prove it inspected every live workspace; the caller then keeps every
 * candidate parameter instead of breaking a running sandbox.
 */
export const environmentNetworkSecretPinsSchema = z
  .object({ safe: z.boolean(), parameters: z.array(z.string()) })
  .strict();
export type EnvironmentNetworkSecretPins = z.infer<typeof environmentNetworkSecretPinsSchema>;
