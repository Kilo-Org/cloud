import { z } from 'zod';
import { referencedKiloSessionIdSchema as kiloSession } from '@kilocode/session-ingest-contracts';
import { UTS_RUNTIME_DELEGATION_ACTOR } from '@kilocode/sts-contracts/service-names';
import {
  grantSubjectSchema as subject,
  grantUuidSchema as uuid,
  grantWorkspaceSessionIdSchema as workspace,
  grantWorktreeIdSchema as worktree,
} from './grant-schemas';

export const WORKTREE_CHAT_SCOPE = 'cloud-agent-next:worktrees.chat.create';
export const WORKTREE_RUNTIME_SCOPE = 'cloud-agent-next:worktrees.runtime';
export const WORKTREE_GRANT_ACTOR = UTS_RUNTIME_DELEGATION_ACTOR;
export const WORKTREE_GRANT_PATH = '/internal/worktree-runtime-grants';
export const WORKTREE_GRANT_TOKEN_SECONDS = 120;
export const WORKTREE_GRANT_MAX_SECONDS = 24 * 60 * 60;

export const WorktreeGrantDestinationSchema = z.strictObject({
  grantId: uuid,
  destinationSessionId: workspace,
  destinationKiloSessionId: kiloSession,
  ownerId: subject,
  organizationId: uuid.nullable(),
});

export const WorktreeGrantBindingSchema = WorktreeGrantDestinationSchema.extend({
  sourceSessionId: workspace,
  sourceKiloSessionId: kiloSession,
  worktreeId: worktree,
  operationKey: uuid,
  allocationId: z.string().min(1).max(256),
  payer: z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('personal'), userId: subject }),
    z.strictObject({ type: z.literal('organization'), organizationId: uuid }),
  ]),
}).refine(
  value =>
    value.sourceSessionId !== value.destinationSessionId &&
    value.sourceKiloSessionId !== value.destinationKiloSessionId &&
    (value.payer.type === 'personal'
      ? value.organizationId === null && value.payer.userId === value.ownerId
      : value.payer.organizationId === value.organizationId)
);

export const WorktreeGrantRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('issue'),
    admission: z.string().min(1).max(8192),
    binding: WorktreeGrantBindingSchema,
  }),
  z.strictObject({
    action: z.literal('renew'),
    binding: WorktreeGrantBindingSchema,
    /** `kilo-api`: the organization catalog read only, for an organization-bound grant. */
    audience: z.enum([WORKTREE_GRANT_ACTOR, 'kilo-api']).optional(),
  }),
  z.strictObject({ action: z.literal('revoke'), binding: WorktreeGrantBindingSchema }),
]);

export const WorktreeGrantLeaseSchema = z.strictObject({
  destination: WorktreeGrantDestinationSchema,
  browserSessionId: uuid,
  issuedAt: z.number().int().positive(),
  deadline: z.number().int().positive(),
  token: z.string().min(1).max(8192),
});

export type WorktreeGrantDestination = z.infer<typeof WorktreeGrantDestinationSchema>;
export type WorktreeGrantBinding = z.infer<typeof WorktreeGrantBindingSchema>;
export type WorktreeGrantRequest = z.infer<typeof WorktreeGrantRequestSchema>;

export function worktreeRuntimeTarget(destination: WorktreeGrantDestination): string {
  return `${destination.destinationSessionId}:${destination.destinationKiloSessionId}`;
}
