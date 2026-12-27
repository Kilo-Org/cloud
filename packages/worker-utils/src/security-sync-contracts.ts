import { z } from 'zod';
import { SECURITY_DISMISSAL_REASONS } from '@kilocode/app-shared/security-agent';
import { SecurityReviewOwnerSchema } from './security-auto-analysis-contracts';

export const MANUAL_SYNC_ROUTE_PATH = '/internal/manual-sync';
export const MANUAL_SYNC_SCHEMA_VERSION = 1;
export const MANUAL_SYNC_ROUTING_DISABLED_ERROR = 'Manual sync Worker routing is disabled';

export const MANUAL_DISMISS_FINDING_ROUTE_PATH = '/internal/dismiss-finding';
export const MANUAL_DISMISS_FINDING_SCHEMA_VERSION = 1;
export const MANUAL_DISMISS_FINDING_ROUTING_DISABLED_ERROR =
  'Finding dismissal Worker routing is disabled';

export const SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH = 128;

export const SecuritySyncActorSchema = z.object({
  id: z.string().min(1),
  email: z.string().email().nullable().optional(),
  name: z.string().min(1).nullable().optional(),
});

export const ManualSecuritySyncCommandSchema = z.object({
  schemaVersion: z.literal(MANUAL_SYNC_SCHEMA_VERSION),
  owner: SecurityReviewOwnerSchema,
  actor: SecuritySyncActorSchema,
  origin: z.enum(['manual', 'dashboard_refresh', 'enable_initial_sync']).default('manual'),
  repoFullName: z.string().min(1).optional(),
  operationKey: z.string().min(1).max(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH).optional(),
});

export const ManualFindingDismissalCommandSchema = z.object({
  schemaVersion: z.literal(MANUAL_DISMISS_FINDING_SCHEMA_VERSION),
  owner: SecurityReviewOwnerSchema,
  actor: SecuritySyncActorSchema,
  findingId: z.string().uuid(),
  installationId: z.string().min(1),
  reason: z.enum(SECURITY_DISMISSAL_REASONS),
  comment: z.string().optional(),
  operationKey: z.string().min(1).max(SECURITY_SYNC_OPERATION_KEY_MAX_LENGTH).optional(),
});

export const SecuritySyncCommandAcceptedResponseSchema = z.object({
  success: z.literal(true),
  accepted: z.literal(true),
  commandId: z.string(),
  runId: z.string(),
  messageId: z.string(),
});

export type SecuritySyncActor = z.infer<typeof SecuritySyncActorSchema>;
export type ManualSecuritySyncCommand = z.infer<typeof ManualSecuritySyncCommandSchema>;
export type ManualSecuritySyncCommandInput = z.input<typeof ManualSecuritySyncCommandSchema>;
export type ManualFindingDismissalCommand = z.infer<typeof ManualFindingDismissalCommandSchema>;
export type ManualFindingDismissalCommandInput = z.input<
  typeof ManualFindingDismissalCommandSchema
>;
export type SecuritySyncCommandAcceptedResponse = z.infer<
  typeof SecuritySyncCommandAcceptedResponseSchema
>;
