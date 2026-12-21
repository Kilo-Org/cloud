import {
  MAX_GIT_BRANCH_LENGTH,
  MAX_SESSION_GIT_URL_LENGTH,
  MAX_SESSION_STATUS_LENGTH,
  MAX_SESSION_STATUS_TIMESTAMP_LENGTH,
  boundedSessionMetadataSchema,
  gitBranchValueSchema,
  prLinkHeadRefSchema,
  prLinkHeadShaSchema,
  prLinkNumberSchema,
  prLinkPlatformSchema,
  prLinkUrlSchema,
} from '@kilocode/session-ingest-contracts';
import {
  cloudBackgroundActivityChangedEventSchema,
  cloudSandboxStatusEventSchema,
  cloudWakeupUpdatedEventSchema,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { cloudAgentWorktreeIdSchema } from '@kilocode/session-ingest-contracts';

// Use z.string() for session IDs (not the strict sessionIdSchema used by RPC contracts)
// because the CLI's remote-protocol.ts uses z.string() — the strict ses_ format
// is enforced by the per-session SessionIngestDO path, not the UserConnectionDO path.

// -- CLI → DO (CLIOutbound) ---------------------------------------------------

// Identity of the CLI process (terminal or kilo remote) attached to this WebSocket.
// Newer CLIs include this on every heartbeat; legacy CLIs that predate the
// `kilo remote` spawner omit it entirely. The DO persists the latest value
// in the WebSocket attachment and uses it for `getConnectedInstances()`.
const instanceSchema = z.object({
  name: z.string().min(1).max(64),
  projectName: z.string().min(1).max(64),
  version: z.string().max(32).optional(),
  // Old producers and hibernated attachments omit this metadata. Keep it optional
  // until all supported metadata-free producers and attachments have retired.
  kind: z.enum(['cli', 'remote']).optional(),
  startedAt: z.string().datetime({ precision: 3 }).length(24).optional(),
  // A branch longer than MAX_GIT_BRANCH_LENGTH is shortened to that length, not
  // rejected.
  gitBranch: gitBranchValueSchema.optional(),
});

export type Instance = z.infer<typeof instanceSchema>;

// -- Heartbeat session bounds -------------------------------------------------

// Every free-form string in one heartbeat row carries an explicit limit, so a
// kept row has a bounded shape; each limit keeps clear margin over the values a
// supported producer sends in that field. The row count is not a wire limit: a
// longer list is accepted and the relay keeps at most MAX_HEARTBEAT_SESSIONS
// rows (see below).

// The live presence bound: the number of rows a heartbeat keeps for ownership,
// web broadcasts and the socket attachment frame (which holds roughly 270
// minimal rows). A larger frame is accepted and the rows beyond the bound are
// dropped, because rejecting it as a whole also refuses the connection's
// liveness: the CLI then loses presence, reconnects and resends the same frame.
// Producers can exceed the bound: a CLI advertises the sessions its viewers
// attach (up to 1000 per viewer), and builds before the client-side cap send the
// whole list.
export const MAX_HEARTBEAT_SESSIONS = 256;
// Hard ceiling on the rows one heartbeat frame may send, checked before per-row
// validation so a pathological frame costs one array-length read. A CLI
// advertises up to 1000 attached sessions per viewer plus its status entries, so
// 2048 leaves margin above every legitimate producer. A frame above the ceiling
// is refused; a frame under it keeps at most MAX_HEARTBEAT_SESSIONS rows.
export const MAX_HEARTBEAT_FRAME_SESSIONS = 2048;
// Session identifiers are `ses_` plus 26 characters; the session-sync contract
// caps an entity id at 256.
export const MAX_HEARTBEAT_SESSION_ID_LENGTH = 256;
// Statuses are idle, busy, question, permission, retry and scheduled;
// `permission` is the longest at 10 characters. Shares the wire status bound
// with ingest.
export const MAX_HEARTBEAT_STATUS_LENGTH = MAX_SESSION_STATUS_LENGTH;
// Five times the 200-character titles the web rename route, the VS Code rename
// helper and the mobile rename dialog allow; a generated title is one line.
export const MAX_HEARTBEAT_TITLE_LENGTH = 1024;
// A normalized git remote URL; the sibling `prLink.prUrl` uses the same bound.
export const MAX_HEARTBEAT_GIT_URL_LENGTH = MAX_SESSION_GIT_URL_LENGTH;
// A per-session branch; the create-session contract caps `gitBranch` and
// `baseBranch` at 256.
export const MAX_HEARTBEAT_GIT_BRANCH_LENGTH = MAX_GIT_BRANCH_LENGTH;
// A parent identifier is another session id, so it shares that bound.
export const MAX_HEARTBEAT_PARENT_SESSION_ID_LENGTH = 256;
// An ISO-8601 timestamp at millisecond precision is 24 characters; keep room
// for a producer that sends a longer zone offset.
export const MAX_HEARTBEAT_SCHEDULED_AT_LENGTH = MAX_SESSION_STATUS_TIMESTAMP_LENGTH;

/**
 * A metadata string of at most `max` characters; a longer value is shortened
 * to the limit, and a cut never leaves a lone high surrogate.
 */
const boundedMetadata = boundedSessionMetadataSchema;

// Reads the advertised session count from a frame independently of the full
// heartbeat contract, so a frame outside the limits above is reported with its
// size.
const HeartbeatSessionsEnvelopeSchema = z.object({
  type: z.literal('heartbeat'),
  sessions: z.array(z.unknown()),
});

/**
 * Advertised session count of a heartbeat frame, valid or not. Returns
 * undefined for any other shape.
 */
export function heartbeatSessionCount(parsed: unknown): number | undefined {
  const envelope = HeartbeatSessionsEnvelopeSchema.safeParse(parsed);
  return envelope.success ? envelope.data.sessions.length : undefined;
}

export const CLIOutboundMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('heartbeat'),
    confirmationId: z.uuid().optional(),
    // Absent on CLI builds older than the protocolVersion field itself — treat
    // a missing value as a legacy CLI with no negotiated wire protocol.
    protocolVersion: z.string().optional(),
    // Per-connection capabilities advertised by the CLI. Absent on CLIs that
    // predate the field — treated as a legacy CLI with no opt-in features
    // (e.g. attachment uploads from the mobile viewer).
    capabilities: z
      .object({
        attachments: z.boolean().optional(),
        // Old form is absent sessionClone; treat missing as incapable until
        // every shipped CLI advertises it.
        sessionClone: z.boolean().optional(),
        // Absent means the CLI cannot clone up to a message (fork from here).
        sessionCloneAtMessage: z.boolean().optional(),
      })
      .optional(),
    // Optional identity of the spawning CLI process. Absent on legacy CLIs
    // (which are not spawned by `kilo remote`). When present, the DO
    // persists it in the WebSocket attachment and exposes it via
    // `getConnectedInstances()`.
    instance: instanceSchema.optional(),
    sessions: z.array(
      z.object({
        // Identity fields keep a hard limit: a cut id would name a different
        // session, and a cut status could read as another known status.
        id: z.string().max(MAX_HEARTBEAT_SESSION_ID_LENGTH),
        status: z.string().max(MAX_HEARTBEAT_STATUS_LENGTH),
        // Wake time for a `scheduled` session (ISO-8601). Sent beside `status`;
        // absent for every other status and on legacy CLIs that predate
        // scheduling. A producer that serializes the absent field as an explicit
        // null, a value that is not a time at all, or a value longer than a
        // timestamp is treated as absent, so the field stays optional in the
        // parsed row.
        scheduledAt: z.string().max(MAX_HEARTBEAT_SCHEDULED_AT_LENGTH).optional().catch(undefined),
        // Display metadata is shortened to its limit.
        title: boundedMetadata(MAX_HEARTBEAT_TITLE_LENGTH),
        gitUrl: boundedMetadata(MAX_HEARTBEAT_GIT_URL_LENGTH).optional(),
        gitBranch: gitBranchValueSchema.optional(),
        parentSessionId: z.string().max(MAX_HEARTBEAT_PARENT_SESSION_ID_LENGTH).optional(),
        // Platform the session is running on (e.g. "darwin", "linux", "vscode").
        // Optional for backward compatibility with legacy CLIs.
        platform: z.string().max(32).optional(),
        // Pull-request link reported by the CLI. Distinct from `platform`
        // above, which is the client OS and stays unchanged. Absent on legacy
        // CLIs that predate this field.
        prLink: z
          .object({
            platform: prLinkPlatformSchema,
            prUrl: prLinkUrlSchema,
            prNumber: prLinkNumberSchema,
            // Branch the session pushed and the commit it pushed to that
            // branch. Optional for older CLIs; these fields supply per-session
            // evidence for verification. Like parallel ingest, null means no
            // evidence; normalize it to the legacy absent form without catching
            // other errors.
            headRef: prLinkHeadRefSchema
              .nullable()
              .optional()
              .transform(value => value ?? undefined),
            headSha: prLinkHeadShaSchema
              .nullable()
              .optional()
              .transform(value => value ?? undefined),
          })
          .optional(),
      })
    ),
  }),
  z.object({
    type: z.literal('event'),
    sessionId: z.string(),
    parentSessionId: z.string().optional(),
    event: z.string(),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('response'),
    id: z.string(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  }),
]);

// -- DO → CLI (CLIInbound) ----------------------------------------------------

export const CLIInboundMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('command'),
    id: z.string(),
    command: z.string(),
    sessionId: z.string().optional(),
    data: z.unknown().optional(),
    // Stable intent id forwarded from the web wire. The CLI does not
    // interpret it; it is echoed back on the response for the DO's
    // durable dedupe to match against the stored entry. Absent when the
    // web client did not supply one.
    // Bounded at 128 chars to keep storage keys safe.
    mutationId: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal('system'),
    event: z.string(),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('heartbeat_ack'),
    confirmationId: z.uuid().optional(),
    confirmedSessionIds: z.array(z.string()).max(MAX_HEARTBEAT_SESSIONS).optional(),
  }),
]);

// -- Web UI → DO (WebOutbound) ------------------------------------------------

export const WebOutboundMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('subscribe'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('unsubscribe'),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal('command'),
    id: z.string(),
    sessionId: z.string().optional(),
    connectionId: z.string().optional(),
    command: z.string(),
    data: z.unknown().optional(),
    // Stable client-side intent id. When present, the DO uses it as the
    // correlation id so a retry with the same mutationId runs the command
    // once for the full TTL window (D8 dedupe). Absent on older clients;
    // the DO falls back to crypto.randomUUID() per D5.
    // Bounded at 128 chars to keep storage keys safe.
    mutationId: z.string().max(128).optional(),
  }),
  z.object({
    type: z.literal('ping'),
    nonce: z.string(),
  }),
]);

// -- V2 session system events -------------------------------------------------

// Permissive on purpose: producers and stored rows may carry a status this
// worker does not know yet (`scheduled` today, others later). A strict enum
// would make `parse()` throw and drop the event, so an unrecognized status is
// relayed as-is rather than crashing ingest or being coerced to `idle`.
export const SessionStatusSchema = z.string();

export const SessionEventV2RowSchema = z.object({
  source: z.literal('v2'),
  sessionId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  title: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  organizationId: z.string().nullable(),
  gitUrl: z.string().nullable(),
  gitBranch: z.string().nullable(),
  parentSessionId: z.string().nullable(),
  worktreeId: z.string().nullable().optional(),
  status: SessionStatusSchema.nullable(),
  // Wake time for a `scheduled` session (ISO-8601). Absent for every other
  // status and on rows written before scheduling existed.
  scheduledAt: z.string().nullable().optional(),
  statusUpdatedAt: z.string().nullable(),
});

export const SessionRowEventPayloadSchema = z.object({
  source: z.literal('v2'),
  session: SessionEventV2RowSchema,
  changedAt: z.string(),
});

// Temporary rollout compatibility: remove the lightweight branch after all web clients consume full session rows.
export const SessionStatusUpdatedPayloadSchema = z.union([
  z.object({
    source: z.literal('v2'),
    session: SessionEventV2RowSchema,
    previousStatus: SessionStatusSchema.nullable(),
    status: SessionStatusSchema.nullable(),
    scheduledAt: z.string().nullable().optional(),
    statusUpdatedAt: z.string().nullable(),
    changedAt: z.string(),
  }),
  z.object({
    source: z.literal('v2'),
    sessionId: z.string(),
    previousStatus: SessionStatusSchema.nullable(),
    status: SessionStatusSchema.nullable(),
    scheduledAt: z.string().nullable().optional(),
    statusUpdatedAt: z.string().nullable(),
    updatedAt: z.string().optional(),
    changedAt: z.string(),
  }),
]);

export const SessionDeletedPayloadSchema = z.object({
  source: z.literal('v2'),
  sessionId: z.string(),
  worktreeId: z.string().nullable().optional(),
  parentSessionId: z.string().nullable(),
  organizationId: z.string().nullable(),
  gitUrl: z.string().nullable(),
  gitBranch: z.string().nullable(),
  createdOnPlatform: z.string().nullable(),
  deletedAt: z.string(),
});

export const WorkspaceUpdateIdsSchema = z
  .array(cloudAgentWorktreeIdSchema)
  .max(200)
  .refine(ids => new Set(ids).size === ids.length, 'worktreeIds must be unique');

export const SessionEventPayloadSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session.created'), data: SessionRowEventPayloadSchema }),
  z.object({ type: z.literal('session.updated'), data: SessionRowEventPayloadSchema }),
  z.object({ type: z.literal('session.status.updated'), data: SessionStatusUpdatedPayloadSchema }),
  z.object({ type: z.literal('session.deleted'), data: SessionDeletedPayloadSchema }),
  z.object({ type: z.literal('workspace.updated'), data: z.object({ worktreeId: z.string() }) }),
  z.object({ type: z.literal('cloud.wakeup.updated'), data: cloudWakeupUpdatedEventSchema }),
  z.object({
    type: z.literal('cloud.background.activity.changed'),
    data: cloudBackgroundActivityChangedEventSchema,
  }),
  z.object({ type: z.literal('cloud.sandbox.status'), data: cloudSandboxStatusEventSchema }),
]);

// -- DO → Web UI (WebInbound) -------------------------------------------------

export const WebInboundMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('event'),
    sessionId: z.string(),
    parentSessionId: z.string().optional(),
    event: z.string(),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('system'),
    event: z.string(),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('response'),
    id: z.string(),
    result: z.unknown().optional(),
    error: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('pong'),
    nonce: z.string(),
  }),
]);

// -- Inferred types -----------------------------------------------------------

export type CLIOutboundMessage = z.infer<typeof CLIOutboundMessageSchema>;
export type CLIInboundMessage = z.infer<typeof CLIInboundMessageSchema>;
export type WebOutboundMessage = z.infer<typeof WebOutboundMessageSchema>;
export type WebInboundMessage = z.infer<typeof WebInboundMessageSchema>;
export type SessionEventV2Row = z.infer<typeof SessionEventV2RowSchema>;
export type SessionRowEventPayload = z.infer<typeof SessionRowEventPayloadSchema>;
export type SessionStatusUpdatedPayload = z.infer<typeof SessionStatusUpdatedPayloadSchema>;
export type SessionDeletedPayload = z.infer<typeof SessionDeletedPayloadSchema>;
export type SessionEventPayload = z.infer<typeof SessionEventPayloadSchema>;
