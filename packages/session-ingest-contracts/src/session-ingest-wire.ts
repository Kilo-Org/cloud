import { z } from 'zod';
import { gitBranchValueSchema } from './git-branch';

/**
 * Maximum length of a one-use session-ingest connection ticket, shared by its producer
 * and consumers. The current form is an object id, expiry, authenticity tag, and secret,
 * optionally subscription-marked; valid tickets fit well inside this bound.
 */
export const CONNECTION_TICKET_MAX_LENGTH = 256;

/**
 * Capabilities advertised by a connected CLI instance. Every field is optional:
 * legacy CLIs and builds that predate a capability omit it, and consumers
 * interpret an absent field optimistically for `attachments` and
 * `sessionClone` (only an explicit `false` refuses). `sessionCloneAtMessage`
 * fails closed: absent means the CLI cannot clone up to a message, so fork
 * cuts require an explicit `true`.
 */
export const connectionCapabilitiesSchema = z.object({
  // Absent is treated optimistically as capable; only an explicit false
  // refuses attachments.
  attachments: z.boolean().optional(),
  // Absent is treated optimistically as capable; only an explicit false
  // refuses session clone (full-session clone).
  sessionClone: z.boolean().optional(),
  // Absent means the CLI cannot clone up to a message (fork from here); a fork
  // cut requires an explicit true.
  sessionCloneAtMessage: z.boolean().optional(),
});

export type ConnectionCapabilities = z.infer<typeof connectionCapabilitiesSchema>;

/**
 * CLI instance identity carried on the heartbeat wire. Older producers omit the
 * legacy metadata fields, so they stay optional here; the HTTP consumer below
 * applies its own legacy defaults.
 */
export const connectedInstanceMetadataSchema = z.object({
  name: z.string().min(1).max(64),
  projectName: z.string().min(1).max(64),
  version: z.string().max(32).optional(),
  // Old producers and hibernated attachments omit this metadata. Keep it
  // optional until all supported metadata-free producers have retired.
  kind: z.enum(['cli', 'remote']).optional(),
  startedAt: z.string().datetime({ precision: 3 }).length(24).optional(),
  gitBranch: gitBranchValueSchema.optional(),
});

/**
 * Connected-instance HTTP response row read by the web consumer. Legacy
 * producers omit instance metadata, so the consumer fills the historical
 * defaults while leaving absent capabilities omitted.
 */
export const connectedInstanceSchema = z.object({
  connectionId: z.string(),
  name: z.string(),
  projectName: z.string(),
  version: z.string().optional(),
  kind: z.enum(['cli', 'remote']).default('cli'),
  startedAt: z.string().datetime({ precision: 3 }).length(24).nullable().default(null),
  // The shared contract shortens a long branch to its own bound, so a long
  // branch cannot fail the snapshot.
  gitBranch: gitBranchValueSchema.nullable().default(null),
  capabilities: connectionCapabilitiesSchema.optional(),
});

export type ConnectedInstance = z.infer<typeof connectedInstanceSchema>;

export const connectedInstancesResponseSchema = z.object({
  instances: z.array(connectedInstanceSchema),
});

/**
 * Connected-instance HTTP response row produced by Session Ingest. The
 * producer omits absent legacy metadata instead of forcing consumer defaults
 * onto the wire, keeping the response byte-compatible for older clients.
 */
export const producedConnectedInstanceSchema = connectedInstanceMetadataSchema.extend({
  connectionId: z.string(),
  capabilities: connectionCapabilitiesSchema.optional(),
});

export type ProducedConnectedInstance = z.infer<typeof producedConnectedInstanceSchema>;

export const producedConnectedInstancesResponseSchema = z.object({
  instances: z.array(producedConnectedInstanceSchema),
});

export type ProducedConnectedInstancesResponse = z.infer<
  typeof producedConnectedInstancesResponseSchema
>;

/**
 * Session Ingest `/api/user/web-ticket` mint response. Parsed at runtime so a
 * malformed 200 fails the mutation instead of returning undefined fields.
 */
export const webTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.number(),
  scope: z.literal('account').optional(),
  sid: z.uuid().optional(),
});

export type WebTicketResponse = z.infer<typeof webTicketResponseSchema>;

export const scopedRosterSessionSchema = z.object({
  sessionId: z.string().min(1),
  organizationId: z.uuid().nullable(),
  title: z.string().nullable(),
  connectionId: z.uuid(),
  fence: z.uuid(),
  worktreeId: z.string().nullable(),
  status: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  parentSessionId: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  leaseExpiresAt: z.string().min(1),
});

export type ScopedRosterSession = z.infer<typeof scopedRosterSessionSchema>;

export const scopedRosterResponseSchema = z.object({
  sessions: z.array(scopedRosterSessionSchema),
});

export type ScopedRosterResponse = z.infer<typeof scopedRosterResponseSchema>;

export const interruptTicketResponseSchema = z.object({
  ticket: z.string().min(1).max(CONNECTION_TICKET_MAX_LENGTH),
});

export type InterruptTicketResponse = z.infer<typeof interruptTicketResponseSchema>;
