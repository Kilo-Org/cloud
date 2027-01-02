import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';
import * as z from 'zod';
import { canonicalOrganizationUuidSchema } from './organization-id';
import {
  SandboxLifecycleStatusSchema,
  SandboxProviderLabelSchema,
  SandboxStatusDetailCodeSchema,
} from './sandbox-status';

const hostedWorkspaceBillingSubjectSchema = z
  .object({ type: z.enum(['user', 'org']), id: z.string().min(1).max(256) })
  .strict();

const hostedWorkspaceBillingActorSchema = z
  .object({ type: z.enum(['user', 'bot']), id: z.string().min(1).max(256) })
  .strict();

export const getHostedWorkspaceStatusInput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    kilocodeOrganizationId: canonicalOrganizationUuidSchema.optional(),
  })
  .strict();

export const hostedWorkspaceComputeSchema = z
  .object({
    status: SandboxLifecycleStatusSchema,
    detailCode: SandboxStatusDetailCodeSchema,
    provider: SandboxProviderLabelSchema,
    observedAt: z.number().int().nonnegative(),
    estimatedSleepAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const getHostedWorkspaceStatusOutput = z
  .object({
    workspaceId: cloudAgentWorktreeIdSchema,
    userId: z.string().min(1),
    organizationId: z.string().nullable(),
    deletionState: z.enum(['active', 'deleting', 'deleted']),
    observedAt: z.number().int().nonnegative(),
    compute: hostedWorkspaceComputeSchema,
    activity: z
      .object({
        activeSessionCount: z.number().int().nonnegative(),
        hasActiveTurn: z.boolean(),
      })
      .strict(),
    wakeOnInput: z
      .object({
        available: z.boolean(),
        blockedReason: z
          .enum(['deleting', 'deleted', 'billing_blocked', 'billing_status_unavailable'])
          .nullable(),
      })
      .strict(),
    billing: z
      .object({
        payer: hostedWorkspaceBillingSubjectSchema.nullable(),
        actor: hostedWorkspaceBillingActorSchema.nullable(),
        onBehalfOf: hostedWorkspaceBillingSubjectSchema.nullable(),
        sku: z.string().min(1).max(128).nullable(),
        blocked: z.boolean().nullable(),
        enforcementRequested: z.boolean(),
        intervalStartedAt: z.number().int().nonnegative().nullable(),
        rate: z
          .object({
            rateCentsPerSecond: z.string().min(1).max(32),
            estimatedHourlyMicrodollars: z.number().int().nonnegative(),
          })
          .strict()
          .nullable(),
      })
      .strict(),
    deletion: z
      .object({
        started: z.boolean(),
        completed: z.boolean(),
        startedAt: z.number().int().nonnegative().nullable(),
        phase: z.enum(['not_started', 'runtime_cleanup', 'finalizing', 'completed']),
        sessionCount: z.number().int().nonnegative(),
        runtimeLocationCount: z.number().int().nonnegative(),
        completedRuntimeLocationCount: z.number().int().nonnegative(),
        remainingRuntimeLocationCount: z.number().int().nonnegative(),
        deletedSessionIds: z.array(z.string().min(1)),
      })
      .strict(),
  })
  .strict();

export type GetHostedWorkspaceStatusInput = z.infer<typeof getHostedWorkspaceStatusInput>;
export type GetHostedWorkspaceStatusOutput = z.infer<typeof getHostedWorkspaceStatusOutput>;

export { hostedWorkspaceBillingActorSchema, hostedWorkspaceBillingSubjectSchema };
