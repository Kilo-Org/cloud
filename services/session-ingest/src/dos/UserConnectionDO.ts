import {
  createDeviceSocketAdmission,
  findActiveDeviceSession,
} from '@kilocode/worker-utils/device-session-auth';
import { Buffer } from 'node:buffer';
import { DurableObject } from 'cloudflare:workers';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils';
import { readInteractiveOrganizationAccess } from '@kilocode/worker-utils/organization-sso';
import { ssoOrganizationIdSchema } from '@kilocode/worker-utils/kilo-token';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { REMOTE_SESSION_EXIT_UPGRADE_REQUIRED_MESSAGE } from '@kilocode/cloud-agent-sdk/remote-session-exit-messages';
import { z } from 'zod';

import type { Env } from '../env';
import { checkCliRelayGrant } from '../middleware/kilo-jwt-auth';
import { sessionGrantSchema, type SessionGrant } from '../types/session-grant';
import {
  CLI_RELAY_GRANT_HEADER,
  cliRelayGrantSchema,
  cliRelayGrantWireSchema,
  parseCliRelayGrantHeader,
  serializeCliRelayGrantWire,
  type CliRelayGrant,
} from './cli-relay-grant';
import { getSessionIngestDO } from './SessionIngestDO';
import { hoistedAttentionChanges, hoistedChildAttention } from './child-attention';
import { isNeedsInputStatus } from './session-ingest-attention';
import {
  resolveAccessibleKiloSession,
  type AccessibleKiloSession,
} from '../services/session-access';
import { checkLegacyOrganizationSso } from '../services/legacy-organization-sso';
import { sendWithSessionRetirementFence } from '../services/session-creation-fence';
import {
  PersonalRelayLineageCache,
  readPersonalRelayLineage,
  readPersonalRelayLineageWithWitnesses,
  type PersonalLineage,
  type PersonalRelayLineage,
} from '../services/personal-relay-sessions';
import { refreshGlanceableSessions } from '../remote-session-notifications';
import { prUrlMatchesGitUrl } from '../ingest/metadata';
import {
  CLIOutboundMessageSchema,
  MAX_HEARTBEAT_FRAME_SESSIONS,
  MAX_HEARTBEAT_SESSIONS,
  heartbeatSessionCount,
  type CLIInboundMessage,
  type CLIOutboundMessage,
  type Instance,
  type SessionEventPayload,
  SessionEventPayloadSchema,
  SessionStatusSchema,
  type WebInboundMessage,
  WebOutboundMessageSchema,
  WorkspaceUpdateIdsSchema,
} from '../types/user-connection-protocol';
import { dbFailureFields, retryDbOperation } from '../util/db-failure';
import { errorClass } from '../util/error-class';
import { checkUtsSession } from '../uts-user-gate';
import { closeWebSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import {
  CATALOG_REQUEST_PENDING_ERROR,
  CLI_DISCONNECTED_ERROR,
  COMMAND_EXPIRED_ERROR,
  PENDING_COMMAND_LIMIT_ERROR,
  SESSION_OWNER_CHANGED_ERROR,
  SESSION_OWNER_NOT_FOUND_ERROR,
  VIEWER_PING_FRAME,
  VIEWER_PONG_FRAME,
  connectionCapabilitiesSchema,
  prHeadRefSchema,
  prHeadShaSchema,
  prNumberSchema,
  prPlatformSchema,
  prUrlSchema,
  type ConnectionCapabilities,
  type ProducedConnectedInstance,
} from '@kilocode/session-ingest-contracts';

type CliRelayFrame = Extract<CLIOutboundMessage, { type: 'event' }>;
const MAX_RELAY_BATCH_FRAMES = 64;
const MAX_RELAY_BATCH_BYTES = 2 * 1024 * 1024;
const MAX_RELAY_QUEUE_FRAMES = MAX_RELAY_BATCH_FRAMES * 2;
const MAX_RELAY_QUEUE_BYTES = MAX_RELAY_BATCH_BYTES * 2;
const oversizedInteractionIdentity = z.object({ id: z.string().min(1).max(256) });
const RELAY_BATCH_DELAY_MS = 5;
/**
 * A terminated backend connection fails the statement it was running, and the
 * next attempt opens a fresh pool and connection. One repeat absorbs a fast
 * connection fault, so a personal relay socket does not drop a batch of frames
 * for it. A fault that survives the repeat still refuses the frame: the read is
 * an authorization check, and a repeated read must not deliver a frame twice.
 */
const PERSONAL_LINEAGE_READ_ATTEMPTS = 2;
type CliRelaySender = { ws: WebSocket; attachment: CliAttachment };
type CliRelayQueueItem = {
  frame: CliRelayFrame;
  sender: CliRelaySender;
  personalLineage?: PersonalRelayLineage;
  wireBytes: number;
  done: PromiseWithResolvers<void>;
};
type CliRelay = {
  generation: number;
  queue: CliRelayQueueItem[];
  queueBytes: number;
};
type SocketTag = 'cli' | 'uts-cli' | 'web';

/**
 * A released frame could not be written to a viewer socket. The fence already
 * decided the batch, so the failure is a delivery failure and not a database
 * failure; the drain reports the two apart.
 */
class RelayFrameDeliveryError extends Error {
  constructor(readonly delivery: unknown) {
    super('Relay frame delivery failed');
    this.name = 'RelayFrameDeliveryError';
  }
}

type HeartbeatSession = {
  id: string;
  status: string;
  // Wake time for a `scheduled` session (ISO-8601). Optional: absent for every
  // other status and on legacy CLIs that predate scheduling. `aggregateSessions`
  // spreads the session through, so it reaches `sessions.list` untouched.
  scheduledAt?: string;
  title: string;
  gitUrl?: string;
  gitBranch?: string;
  parentSessionId?: string;
  // Platform the session is running on (e.g. "darwin", "linux", "vscode").
  // Optional: legacy CLIs (predating the `kilo remote` spawner) do not
  // report a platform; in that case this field is undefined and the
  // `getActiveSessions()` response omits it (preserves byte-identical
  // legacy responses).
  platform?: string;
  // Pull-request link reported by the CLI. Optional: legacy CLIs predating
  // this field omit it. Distinct from `platform` above (the client OS).
  prLink?: {
    platform: string;
    prUrl: string;
    prNumber: number;
    // Branch the session pushed and the commit it pushed to that branch.
    // Optional for older CLIs.
    headRef?: string;
    headSha?: string;
  };
};

const attachmentConnectionCapabilitiesSchema = connectionCapabilitiesSchema.passthrough();
const attachmentInstanceSchema = z
  .object({
    name: z.string(),
    projectName: z.string(),
    version: z.string().optional(),
    kind: z.enum(['cli', 'remote']).optional(),
    startedAt: z.string().optional(),
    gitBranch: z.string().optional(),
  })
  .passthrough();
const attachmentHeartbeatSessionSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    title: z.string(),
    scheduledAt: z.string().optional(),
    gitUrl: z.string().optional(),
    gitBranch: z.string().optional(),
    parentSessionId: z.string().optional(),
    platform: z.string().optional(),
    prLink: z
      .object({
        platform: prPlatformSchema,
        prUrl: prUrlSchema,
        prNumber: prNumberSchema,
        headRef: prHeadRefSchema.optional(),
        headSha: prHeadShaSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const attachmentLiveGrantSchema = sessionGrantSchema.passthrough();
const attachmentCliRelayGrantSchema = cliRelayGrantWireSchema.passthrough();
const deserializedAttachmentSchema = z.discriminatedUnion('role', [
  z
    .object({
      role: z.literal('cli'),
      connectionId: z.string().min(1),
      sessions: z.array(attachmentHeartbeatSessionSchema),
      heartbeatAt: z.number().optional(),
      protocolVersion: z.string().optional(),
      capabilities: attachmentConnectionCapabilitiesSchema.optional(),
      kiloUserId: z.string().optional(),
      deviceSessionId: z.string().optional(),
      grant: attachmentCliRelayGrantSchema.optional(),
      instance: attachmentInstanceSchema.optional(),
      sessionsTrimmed: z.number().optional(),
    })
    .passthrough(),
  z
    .object({
      role: z.literal('web'),
      connectionId: z.string(),
      subscribedSessions: z.array(z.string()),
      replaced: z.union([z.literal(true), z.literal('subscription')]).optional(),
      kiloUserId: z.string().optional(),
      deviceSessionId: z.string().optional(),
      grant: attachmentLiveGrantSchema.optional(),
      grantCheckBy: z.number().optional(),
      grantRetryAt: z.number().optional(),
      grantSsoAuthenticated: z.boolean().optional(),
      grantSsoOrganizationId: ssoOrganizationIdSchema.optional(),
      legacyInteractive: z.boolean().optional(),
      legacySsoOrganizationId: ssoOrganizationIdSchema.optional(),
    })
    .passthrough(),
]);
const pendingSessionSchema = z.object({ sessionId: z.string().optional() });

const relaySessionReferenceSchema = z.object({ sessionId: z.string() });

/** The verified grant a UTS-minted relay ticket was redeemed for, rechecked on each control frame. */
type LiveGrant = SessionGrant;

type WSAttachment =
  | {
      role: 'cli';
      connectionId: string;
      sessions: HeartbeatSession[];
      heartbeatAt?: number;
      // Undefined means no protocolVersion has been reported yet — either the
      // CLI hasn't sent its first heartbeat, or it's a legacy build that
      // predates this field entirely. Both cases fall back to legacy behavior.
      protocolVersion?: string;
      // Latest capabilities advertised by this connection. Undefined means
      // either the CLI hasn't sent its first heartbeat, or it's a legacy
      // build that predates the capabilities field — both surface as no
      // opt-in features.
      capabilities?: ConnectionCapabilities;
      // Set from the authenticated /user/cli route; undefined on sockets
      // accepted before this field existed. Needed for the session-ready push.
      kiloUserId?: string;
      deviceSessionId?: string;
      grant?: CliRelayGrant;
      // Identity of the spawning CLI process (`kilo remote`). Undefined on
      // legacy CLIs (no spawner). Persisted in the attachment so the live
      // socket scan in `getConnectedInstances()` can read it without any
      // in-memory map or hibernation reconstruction — keeps the response
      // fresh and avoids stale instance rows on restart.
      instance?: Instance;
      // Rows the frame budget shed from the list above. Present only while the
      // live list is larger than one attachment can hold, and the reason a
      // command for one of those rows can arrive with no known owner until the
      // next heartbeat restores the full list.
      sessionsTrimmed?: number;
    }
  | {
      role: 'web';
      connectionId: string;
      subscribedSessions: string[];
      // A rollback that does not recognize subscription tickets ignores their socket frames.
      replaced?: true | 'subscription';
      // Set from the authenticated /user/web route; undefined on sockets
      // accepted before this field existed. Needed for command/subscribe
      // access rechecks against current session membership.
      kiloUserId?: string;
      deviceSessionId?: string;
      // The UTS `live.connect` grant a relay ticket named, when the socket came from one. The
      // DO rechecks it against the live revocation feed before each control frame.
      grant?: LiveGrant;
      grantCheckBy?: number;
      grantRetryAt?: number;
      // Verified interactive SSO proof of the UTS grant, when its amr recorded an SSO sign-in.
      grantSsoAuthenticated?: boolean;
      // Verified WorkOS SSO organization provenance of that UTS grant.
      grantSsoOrganizationId?: string;
      // An unbound interactive legacy credential redeemed through a web ticket.
      legacyInteractive?: boolean;
      // Verified WorkOS SSO organization provenance of that legacy credential.
      legacySsoOrganizationId?: string;
    };

type CliAttachment = Extract<WSAttachment, { role: 'cli' }>;
type WebAttachment = Extract<WSAttachment, { role: 'web' }>;

type WebAttachmentSsoProof = {
  interactiveGrant: boolean;
  ssoAuthenticated: boolean;
  legacySsoOrganizationId?: string;
  grantSsoOrganizationId?: string;
};

/** The live interactive SSO proof a web socket carries, or null for a bare internal socket. */
function webAttachmentSsoProof(attachment: WebAttachment): WebAttachmentSsoProof | null {
  if (attachment.grant !== undefined) {
    const ssoAuthenticated = attachment.grantSsoAuthenticated === true;
    return {
      interactiveGrant: true,
      ssoAuthenticated,
      ...(ssoAuthenticated && attachment.grantSsoOrganizationId !== undefined
        ? { grantSsoOrganizationId: attachment.grantSsoOrganizationId }
        : {}),
    };
  }
  if (attachment.legacyInteractive !== true) return null;
  return {
    interactiveGrant: false,
    ssoAuthenticated: attachment.legacySsoOrganizationId !== undefined,
    ...(attachment.legacySsoOrganizationId !== undefined
      ? { legacySsoOrganizationId: attachment.legacySsoOrganizationId }
      : {}),
  };
}

/** The distinct key used to deduplicate organization policy reads across web sockets. */
function webAttachmentSsoProofKey(proof: WebAttachmentSsoProof): string {
  return proof.interactiveGrant
    ? `grant:${proof.ssoAuthenticated ? 'sso' : 'none'}:${proof.grantSsoOrganizationId ?? ''}`
    : `legacy:${proof.legacySsoOrganizationId ?? ''}`;
}

/** The checkLegacyOrganizationSso context for a web socket's live SSO proof. */
function webAttachmentSsoContext(attachment: WebAttachment) {
  const proof = webAttachmentSsoProof(attachment);
  if (proof === null) return {};
  if (proof.interactiveGrant) {
    return {
      interactiveGrant: true,
      ssoAuthenticated: proof.ssoAuthenticated,
      ...(proof.grantSsoOrganizationId !== undefined
        ? { grantSsoOrganizationId: proof.grantSsoOrganizationId }
        : {}),
    };
  }
  return {
    legacyInteractive: true,
    ...(proof.legacySsoOrganizationId !== undefined
      ? { legacySsoOrganizationId: proof.legacySsoOrganizationId }
      : {}),
  };
}

/** The readInteractiveOrganizationAccess proof for a web socket's live SSO proof. */
function webAttachmentInteractiveSsoProof(attachment: WebAttachment): {
  amr: readonly string[] | undefined;
  ssoOrganizationId?: string;
} {
  const proof = webAttachmentSsoProof(attachment);
  if (proof === null) return { amr: undefined };
  if (proof.interactiveGrant) {
    return {
      amr: proof.ssoAuthenticated ? ['sso'] : undefined,
      ...(proof.grantSsoOrganizationId !== undefined
        ? { ssoOrganizationId: proof.grantSsoOrganizationId }
        : {}),
    };
  }
  return {
    amr: proof.legacySsoOrganizationId !== undefined ? ['sso'] : undefined,
    ...(proof.legacySsoOrganizationId !== undefined
      ? { ssoOrganizationId: proof.legacySsoOrganizationId }
      : {}),
  };
}

type DeserializedAttachment =
  | { status: 'empty' }
  | { status: 'valid'; attachment: WSAttachment }
  | { status: 'corrupt'; reason: string };

function readDeserializedAttachment(ws: WebSocket): DeserializedAttachment {
  let raw: unknown;
  try {
    raw = ws.deserializeAttachment();
  } catch (error) {
    return { status: 'corrupt', reason: `deserialize_threw:${errorClass(error)}` };
  }
  if (raw === null || raw === undefined) return { status: 'empty' };
  const parsed = deserializedAttachmentSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue && issue.path.length > 0 ? issue.path.join('.') : 'root';
    return {
      status: 'corrupt',
      reason: `invalid_attachment:${path}:${issue?.code ?? 'unknown'}`,
    };
  }
  const attachment = parsed.data;
  if (attachment.role === 'cli' && attachment.grant) {
    const grant = cliRelayGrantSchema.safeParse({
      ...attachment.grant,
      expiresAt: Math.floor(attachment.grant.expiresAt / 1000),
    });
    if (!grant.success) {
      return { status: 'corrupt', reason: 'invalid_attachment:grant' };
    }
    return { status: 'valid', attachment: { ...attachment, grant: grant.data } };
  }
  return { status: 'valid', attachment };
}

/** Serialize a CLI attachment grant back into its millisecond wire shape. */
function toWireAttachment(attachment: WSAttachment): WSAttachment {
  if (attachment.role !== 'cli' || !attachment.grant) return attachment;
  return { ...attachment, grant: serializeCliRelayGrantWire(attachment.grant) };
}

/**
 * One live CLI connection in the in-memory index. The socket's attachment holds
 * the connection's session rows, which is the object that is not cheap to read,
 * so the entry keeps the only attachment field a liveness read needs: the relay
 * grant, whose expiry decides the socket the same way the attachment does.
 */
type LiveCliSocket = { ws: WebSocket; grant?: CliRelayGrant };

// Type re-export so test files and other internal callers can reference the
// connection-row shape from a single place.
// Instance metadata stays optional for old producers and hibernated attachments.
// Remove that compatibility only after every supported old form has retired.
export type ConnectedInstanceRow = ProducedConnectedInstance;

export const MAX_CATALOG_RESULT_BYTES = 512 * 1024;

// Maximum durable result size before truncation. Results larger than this are
// replaced with a size-exceeded marker before the storage.put so the DO value
// limit (128 KiB) is never hit. 120 KiB leaves generous headroom for the
// serialized PendingCommandEntry framing overhead while preserving enough
// payload for most retry scenarios.
export const MAX_DURABLE_RESULT_BYTES = 120 * 1024;

/**
 * workerd rejects a socket attachment above this size, and the failed write
 * stores nothing. A heartbeat that trips it never reaches `heartbeat_ack`, so
 * the CLI's 30 s inactivity watchdog reconnects and the session loses its
 * owning socket until the next heartbeat.
 */
const ATTACHMENT_FRAME_LIMIT_BYTES = 16_384;

/**
 * Persisted CLI attachment budget. Measured against workerd: a row list whose
 * JSON text is 17,097 bytes still clones into 16,384, so the JSON measurement
 * overestimates structured clone for these repeated-key rows. Seven eighths of
 * the frame keeps a margin for a longer string value and still persists most
 * rows; the write ladder covers any remaining overshoot.
 */
const CLI_ATTACHMENT_BUDGET_BYTES = (ATTACHMENT_FRAME_LIMIT_BYTES * 7) / 8;

const ATTACHMENT_CAPACITY_ERROR = /^A WebSocket 'attachment' cannot be larger than \d+ bytes\./;

function isAttachmentCapacityError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'Error' &&
    ATTACHMENT_CAPACITY_ERROR.test(error.message)
  );
}

function attachmentBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * Session ids whose row carries needs-input attention: a session in a
 * needs-input status, or a root row that surfaces a subagent raise.
 */
function attentionSessionIds<T extends { id: string; status: string; parentSessionId?: string }>(
  sessions: readonly T[]
): Set<string> {
  const ids = new Set(hoistedChildAttention(sessions).keys());
  for (const session of sessions) {
    if (isNeedsInputStatus(session.status)) ids.add(session.id);
  }
  return ids;
}

/**
 * Keep at most `MAX_HEARTBEAT_SESSIONS` rows, in the CLI's order. Attention
 * rows are kept first so a pending approval or question survives the cut; the
 * rest follow in the producer's order, which puts presence-owned attached
 * sessions ahead of status-only rows on the builds that exceed the bound.
 */
function boundHeartbeatSessions<T extends { id: string; status: string; parentSessionId?: string }>(
  sessions: T[]
): { sessions: T[]; omitted: number } {
  if (sessions.length <= MAX_HEARTBEAT_SESSIONS) return { sessions, omitted: 0 };
  const attentionIds = attentionSessionIds(sessions);
  const keep = new Set<number>();
  for (const attentionFirst of [true, false]) {
    sessions.forEach((session, index) => {
      if (attentionIds.has(session.id) !== attentionFirst) return;
      if (keep.size >= MAX_HEARTBEAT_SESSIONS) return;
      keep.add(index);
    });
  }
  return {
    sessions: sessions.filter((_session, index) => keep.has(index)),
    omitted: sessions.length - keep.size,
  };
}

/**
 * Keep the session rows that fit the budget, in the CLI's order. Attention
 * rows fit first: a pending approval or question must survive a hibernation
 * wake, including the root row that surfaces a subagent raise. The in-memory
 * list stays complete, so every reader and broadcast is unaffected; a wake
 * before the next heartbeat (≤10 s on every CLI) sees the shorter snapshot
 * instead of no snapshot at all.
 */
function fitCliAttachment(
  attachment: CliAttachment,
  budgetBytes: number
): { readonly attachment: CliAttachment; readonly droppedSessions: number } {
  if (attachmentBytes(attachment) <= budgetBytes) {
    return { attachment, droppedSessions: 0 };
  }
  const attentionIds = attentionSessionIds(attachment.sessions);
  const keep = new Set<number>();
  let bytes = attachmentBytes({ ...attachment, sessions: [] });
  for (const attentionFirst of [true, false]) {
    attachment.sessions.forEach((session, index) => {
      if (attentionIds.has(session.id) !== attentionFirst) return;
      const cost = attachmentBytes(session) + (keep.size === 0 ? 0 : 1);
      if (bytes + cost > budgetBytes) return;
      bytes += cost;
      keep.add(index);
    });
  }
  const sessions = attachment.sessions.filter((_session, index) => keep.has(index));
  return {
    attachment: { ...attachment, sessions },
    droppedSessions: attachment.sessions.length - sessions.length,
  };
}

// Maximum allowed mutationId length used as a durable storage key prefix.
const MAX_MUTATION_ID_LENGTH = 128;

// Viewer command allowlist. Anything outside this set is rejected by the relay
// before owner resolution, pending allocation, or CLI forwarding.
export const ALLOWED_VIEWER_COMMANDS: ReadonlySet<string> = new Set([
  'send_message',
  'interrupt',
  'drop_queued_message',
  'question_reply',
  'question_reject',
  'permission_respond',
  'suggestion_accept',
  'suggestion_dismiss',
  'list_models',
  'list_commands',
  // Old CLIs lack this command; remove the CLI_UPGRADE_REQUIRED mapping when
  // every supported CLI has list_directories.
  'list_directories',
  // Old CLIs lack this command; remove the CLI_UPGRADE_REQUIRED mapping when
  // every supported CLI has list_agents.
  'list_agents',
  'send_command',
  'create_session',
  'exit_cli',
]);

// Commands that can run against a CLI connection without targeting a session.
// Every other allowlisted viewer command is session-scoped and must resolve an
// accessible session before routing or forwarding.
export const CONNECTION_SCOPED_VIEWER_COMMANDS: ReadonlySet<string> = new Set([
  'list_models',
  'list_commands',
  'list_directories',
  'list_agents',
  'create_session',
]);

// In-flight dedupe and 512 KiB response cap apply to these catalog-style reads.
const CATALOG_DEDUPE_COMMANDS: ReadonlySet<string> = new Set(['list_models', 'list_commands']);

// Operations that older CLIs reject with a precise "unknown command: <op>"
// string. Only these commands get mapped to a structured CLI_UPGRADE_REQUIRED
// response; any other CLI error is preserved verbatim.
// Old remotes return upgrade-required for `drop_queued_message`; remove the
// upgrade mapping when every remote supports drop.
const CLI_UPGRADE_REQUIRED_COMMANDS: ReadonlySet<string> = new Set([
  'list_commands',
  'send_command',
  'create_session',
  'exit_cli',
  'drop_queued_message',
  'list_directories',
  'list_agents',
]);

const SESSION_ACCESS_DENIED_ERROR = {
  source: 'relay',
  code: 'SESSION_ACCESS_DENIED',
  message: 'You no longer have access to this session',
};

const ORGANIZATION_ACCESS_DENIED_ERROR = {
  source: 'relay',
  code: 'ORGANIZATION_ACCESS_DENIED',
  message: 'You do not have access to this organization',
};

const CATALOG_TOO_LARGE_ERROR = {
  source: 'relay',
  code: 'CATALOG_TOO_LARGE',
  message: 'Model catalog response is too large',
};

const COMMAND_NOT_ALLOWED_ERROR = {
  source: 'relay',
  code: 'COMMAND_NOT_ALLOWED',
  message: 'Command is not allowed',
};

const INVALID_COMMAND_ERROR = {
  source: 'relay',
  code: 'INVALID_COMMAND',
  message: 'Invalid command',
};

const CLI_UPGRADE_REQUIRED_SLASH_ERROR = {
  source: 'relay',
  code: 'CLI_UPGRADE_REQUIRED',
  message: REMOTE_SESSION_EXIT_UPGRADE_REQUIRED_MESSAGE,
};

const CLI_UPGRADE_REQUIRED_CREATE_SESSION_ERROR = {
  source: 'relay',
  code: 'CLI_UPGRADE_REQUIRED',
  message:
    'Creating remote sessions from mobile requires a newer Kilo CLI. Update Kilo CLI and reconnect.',
};

const CLI_COMMAND_ERROR = {
  source: 'cli',
  message: 'Command failed',
};

const DURABLE_RESULT_TOO_LARGE_ERROR = {
  source: 'relay',
  code: 'DURABLE_RESULT_TOO_LARGE',
  message: 'Result is too large to store for retries',
};

function mapCommandError(command: string, error: unknown): unknown {
  if (typeof error !== 'string') {
    return error !== undefined ? CLI_COMMAND_ERROR : undefined;
  }
  if (CLI_UPGRADE_REQUIRED_COMMANDS.has(command) && error === `unknown command: ${command}`) {
    return command === 'create_session'
      ? CLI_UPGRADE_REQUIRED_CREATE_SESSION_ERROR
      : CLI_UPGRADE_REQUIRED_SLASH_ERROR;
  }
  return error;
}

const MUTATION_ID_TOO_LONG_ERROR = {
  source: 'relay',
  code: 'MUTATION_ID_TOO_LONG',
  message: 'Mutation ID is too long',
};

/** UUID v1–v5 shape used to gate the `create_session` organization claim. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The organization a `create_session` command claims the new session belongs
 * to. `none` is a personal create; `invalid` is a claim that cannot be read, so
 * the command is refused instead of forwarded with an unreadable claim.
 */
type CreateSessionOrgClaim =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'organization'; organizationId: string };

function readCreateSessionOrgClaim(msg: {
  command: string;
  data?: unknown;
}): CreateSessionOrgClaim {
  if (msg.command !== 'create_session') return { kind: 'none' };
  const data = msg.data;
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return { kind: 'none' };
  if (!Object.hasOwn(data, 'orgId')) return { kind: 'none' };
  const orgId: unknown = Reflect.get(data, 'orgId');
  if (typeof orgId !== 'string') return { kind: 'invalid' };
  return { kind: 'organization', organizationId: orgId };
}

const PAYLOAD_SESSION_ID_KEYS: Record<string, true> = {
  sessionID: true,
  sessionId: true,
  session_id: true,
};
const MAX_COMMAND_DATA_SCAN_NODES = 4096;

type WebCommandSessionResolution =
  | { kind: 'none' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'invalid' };

/**
 * Resolve the single target session ID referenced by a web command across both
 * the envelope (`msg.sessionId`) and any payload fields (`data.sessionID`,
 * `data.sessionId`, `data.session_id`, including nested objects).
 *
 * Fails closed: rejects empty/non-string session IDs, rejects any disagreement
 * between envelope and payload (or between payload fields), and rejects
 * session-scoped commands that omit a target session ID.
 */
function resolveWebCommandSessionId(msg: {
  command: string;
  sessionId?: string;
  data?: unknown;
}): WebCommandSessionResolution {
  let resolvedSessionId: string | undefined;

  if (msg.sessionId !== undefined) {
    if (msg.sessionId.trim().length === 0) return { kind: 'invalid' };
    resolvedSessionId = msg.sessionId;
  }

  if (typeof msg.data === 'object' && msg.data !== null) {
    const stack: unknown[] = [msg.data];
    let scannedNodes = 0;

    while (stack.length > 0) {
      const current = stack.pop();
      if (typeof current !== 'object' || current === null) continue;

      scannedNodes += 1;
      if (scannedNodes > MAX_COMMAND_DATA_SCAN_NODES) {
        return { kind: 'invalid' };
      }

      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i += 1) {
          const item: unknown = current[i];
          if (typeof item === 'object' && item !== null) {
            stack.push(item);
          }
        }
        continue;
      }

      for (const key of Object.keys(current)) {
        const value: unknown = Reflect.get(current, key);
        if (Object.hasOwn(PAYLOAD_SESSION_ID_KEYS, key)) {
          if (typeof value !== 'string' || value.trim().length === 0) {
            return { kind: 'invalid' };
          }
          if (resolvedSessionId !== undefined && resolvedSessionId !== value) {
            return { kind: 'invalid' };
          }
          resolvedSessionId = value;
          continue;
        }
        if (typeof value === 'object' && value !== null) {
          stack.push(value);
        }
      }
    }
  }

  if (resolvedSessionId !== undefined) {
    return { kind: 'session', sessionId: resolvedSessionId };
  }

  if (!CONNECTION_SCOPED_VIEWER_COMMANDS.has(msg.command)) {
    return { kind: 'invalid' };
  }

  return { kind: 'none' };
}

type ReadyPushEntry = {
  kiloUserId: string;
  title: string;
  fireAt: number;
  attempts: number;
};

type RenameEntry = {
  title: string;
  at: number;
  /** A scoped personal rename: catch-up re-checks the committed title before it replays. */
  personalKiloUserId?: string;
  /** A verified organization notice: catch-up re-checks this exact owner and tenant. */
  organizationId?: string;
  organizationKiloUserId?: string;
};

/**
 * A stored attention clear waiting for its absence window to elapse. Written
 * when an owning CLI socket goes away and dropped again as soon as a live CLI
 * owns the session, so a dropped link never clears a raise the CLI is still
 * waiting on.
 */
type PendingAttentionResetEntry = {
  kiloUserId: string;
  /** When the absence window elapses and the stored attention may be cleared. */
  dueAt: number;
  /** The connection whose departure started the window (for logging). */
  connectionId: string;
};

type PendingCommandEntry = {
  sessionId?: string;
  originalId: string;
  command: string;
  expectedOwnerConnectionId?: string;
  targetConnectionId: string;
  targetGrantSid?: string;
  expiresAt: number;
  // The originating web socket's connectionId (from attachment).
  // Stable across hibernation; used to resolve the socket on wake.
  webConnectionId: string;
  // D8 state: 'pending' or 'done'. When 'done', result or error holds the outcome.
  state: 'pending' | 'done';
  result?: unknown;
  error?: unknown;
};

const READY_PUSH_KEY_PREFIX = 'readyPush:';
const RENAME_KEY_PREFIX = 'rename:';
const PENDING_COMMAND_KEY_PREFIX = 'pendingCommand/';
const ATTENTION_RESET_KEY_PREFIX = 'attentionReset:';
/** One Durable Object storage `get` call reads at most 128 keys. */
const STORAGE_READ_KEYS_PER_CALL = 128;
/**
 * Most durable pending-command entries one storage read returns. Each entry
 * can hold a result up to `MAX_DURABLE_RESULT_BYTES` (120 KiB), so a page
 * stays below about 3 MiB serialized and the whole prefix is never loaded in
 * one map. Exported for the test that pins the bound.
 */
export const PENDING_COMMAND_PAGE_SIZE = 25;
/**
 * Backoff before retrying an overdue durable pending-command cleanup that
 * could not make progress, so a failing entry cannot re-arm the alarm at now
 * on every tick.
 */
export const PENDING_COMMAND_RETRY_BACKOFF_MS = 5_000;
const SESSION_READY_PUSH_DELAY_MS = 5_000;
/**
 * Most queue entries one alarm tick handles per phase. A reconnect burst can
 * enqueue thousands of due pushes and held clears; firing them all in one tick
 * is what drove a large object past its memory limit. Leftovers stay durable
 * and the alarm re-arms at `now`, so they fire on the following ticks.
 * Exported for the test that pins the bound.
 */
export const ALARM_READY_PUSH_BATCH_LIMIT = 100;
/**
 * Held attention clears one alarm tick handles. Lower than the ready-push bound
 * because each entry checks whether a live CLI owns its session, which walks the
 * CLI sockets until a socket index replaces that scan; the tick's allocation has
 * to stay far below the isolate limit.
 */
export const ALARM_ATTENTION_RESET_BATCH_LIMIT = 25;
/**
 * Pending-command pages one alarm tick cleans up. A full scan of a large
 * retained set stays bounded; leftovers re-arm at `now` so the next tick
 * continues from the saved cursor.
 */
export const ALARM_PENDING_COMMAND_PAGE_LIMIT = 10;
/** Backoff between ready-push claim retries so the 3-attempt bound spans real time. */
const READY_PUSH_RETRY_BACKOFF_MS = 5_000;
const READY_PUSH_MAX_ATTEMPTS = 3;
/** Drop offline rename catch-up entries that never matched a heartbeat title. */
const RENAME_ENTRY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * How long a session's stored attention survives its owning CLI socket going
 * away. Exported for the tests that pin it.
 *
 * A torn-down socket is not proof the CLI is gone: a session-ingest restart, a
 * drain, or a network blip severs the CLI's sockets while the CLI process
 * stays alive and still waits on its raise. During such an outage the CLI
 * cannot reconnect, so nothing can cancel the held clear — and the alarm may
 * fire in a runtime that has no sockets at all (a workerd orphaned by a hard
 * kill of the dev listener, or the restarted deployment before any client
 * re-attached), where "no live CLI" is true by construction. The window is
 * therefore measured from the disconnect and must be longer than any
 * realistic outage plus the CLI's own reconnect backoff, or the clear beats
 * the reconnect and consumes a raise the user is still trying to answer
 * (observed on device: kill -> relay re-attach ~3 min, with the shade's
 * Approve taps still in flight after that). The clear is held while a live
 * CLI re-owns the session, and applied only after an unbroken absence this
 * long — a raise nobody can answer any more must not sit in needs-input
 * forever.
 */
export const CLI_ABSENCE_ATTENTION_RESET_MS = 600_000;

export class UserConnectionDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(VIEWER_PING_FRAME, VIEWER_PONG_FRAME)
    );
  }

  private static readonly HEARTBEAT_TIMEOUT_MS = 30_000;
  private static readonly WEB_GRANT_CHECK_MS = 30_000;
  private static readonly WEB_GRANT_REFRESH_LEAD_MS = 10_000;
  private static readonly WEB_GRANT_RETRY_MS = 5_000;
  private static readonly PENDING_COMMAND_TTL_MS = 35_000;
  private static readonly MAX_PENDING_COMMANDS = 128;
  private static readonly CLI_ABSENCE_ATTENTION_RESET_MS = CLI_ABSENCE_ATTENTION_RESET_MS;
  /** Backoff before retrying a clear whose SessionIngestDO delegate failed. */
  private static readonly ATTENTION_RESET_RETRY_BACKOFF_MS = 5_000;
  /**
   * Longest a command waits for the next heartbeat to restore the owner of a
   * session the attachment budget shed. Every CLI heartbeats every 10 s.
   */
  private static readonly TRIMMED_OWNER_WAIT_MS = 12_000;

  // Which CLI connection owns each session
  private sessionOwners = new Map<string, string>();
  /**
   * The live CLI sockets by connectionId. A read must not deserialize every CLI
   * attachment to learn which connections are live: the aggregate, a status
   * update and each ownership lookup read this index instead. It is maintained
   * on attach, replacement, disconnect, heartbeat timeout and device close, and
   * rebuilt from the attachments after hibernation.
   */
  private liveCliSockets = new Map<string, LiveCliSocket>();
  // Sockets this object closed. A close frame does not stop a message that was
  // already in flight, so a heartbeat from a retired socket must not re-enter
  // the index, restore a revoked connection or displace its replacement.
  private retiredSockets = new WeakSet<WebSocket>();
  // Last reported attachment shape per CLI connection, so a steady trim logs once
  private trimReport = new Map<string, string>();
  // Last reported heartbeat shape per CLI connection, so a steady cut logs once
  private heartbeatTrimReport = new Map<string, string>();
  // Commands waiting for a heartbeat to restore the owner of a shed session
  private ownerWaiters = new Map<string, Set<(owned: boolean) => void>>();
  // Which web sockets want events for a session
  private webSubscriptions = new Map<string, Set<WebSocket>>();
  private cliRelay?: CliRelay;
  // Live session snapshots from heartbeats and authoritative status notifications.
  private connectionSessions = new Map<string, HeartbeatSession[]>();
  private connectionSessionsRowCount = 0;
  private readonly socketTagsBySocket = new WeakMap<WebSocket, readonly SocketTag[]>();
  private readonly socketsByTag: Record<SocketTag, number> = { cli: 0, 'uts-cli': 0, web: 0 };
  private objectFingerprintPromise?: Promise<string>;
  // Protocol version per CLI connection (from heartbeat); absent = legacy CLI
  private connectionProtocolVersion = new Map<string, string | undefined>();
  // Capabilities per CLI connection (from heartbeat); absent = legacy CLI
  private connectionCapabilities = new Map<string, ConnectionCapabilities | undefined>();
  // Pending command responses: correlationId → originating web socket
  private pendingCommands = new Map<
    string,
    {
      ws: WebSocket;
      sessionId?: string;
      originalId: string;
      command: string;
      expectedOwnerConnectionId?: string;
      targetConnectionId: string;
      expiresAt: number;
      targetCliWs: WebSocket;
    }
  >();
  private pendingInitialCommandWrites = new Set<string>();
  private terminalDuringInitialWrite = new Map<string, PendingCommandEntry>();
  // Last heartbeat timestamp per CLI connectionId (for staleness eviction)
  private lastHeartbeatAt = new Map<string, number>();
  // In-memory mirror of readyPush KV fireAt values — scheduling only; KV is source of truth
  private readyPushFireAt = new Map<string, number>();
  // One-shot post-eviction rebuild gate; reset whenever ensureState actually reconstructs
  private readyPushRebuilt = false;
  // In-memory mirror of attentionReset KV dueAt values — the alarm selects its
  // bounded batch from it; KV is the source of truth and a cold wake rebuilds it.
  private pendingAttentionResetAt = new Map<string, number>();
  // One-shot post-eviction rebuild gate; reset whenever ensureState actually
  // reconstructs. A durable hold whose mirror was lost still needs an alarm.
  private attentionResetsRebuilt = false;
  // In-memory mirror of durable pendingCommand expiresAt values, including
  // completed entries that still wait for TTL cleanup. Scheduling uses it so
  // heartbeats cannot keep pushing the cleanup alarm later; KV is the source
  // of truth and a cold wake rebuilds it in bounded pages.
  private durablePendingCommandExpiresAt = new Map<string, number>();
  private durablePendingCommandsRebuilt = false;
  private durablePendingCommandRetryAt = new Map<string, number>();
  private durablePendingCommandSweepCursor: string | undefined;
  private durablePendingCommandSweepSeen: Set<string> | undefined;
  private durablePendingCommandSweepMore = false;

  // Synchronous reservation set for mutationId dedupe (prevents concurrent same-ID dispatch
  // across asynchronous storage reads in the mutationId path).
  private inflightMutations = new Set<string>();

  // Synchronous completion set for CLI responses already delivered live.
  // Prevents the rehydration path from delivering a duplicate response while the
  // durable write to 'done' is still in-flight.
  private completedCorrelationIds = new Set<string>();
  // Correlations whose COMMAND_EXPIRED response was already delivered. A failed
  // terminal write retries from the durable sweep without sending it again.
  private pendingCommandTimeoutDelivered = new Set<string>();

  private stateReconstructed = false;
  private readonly latestPersonalHeartbeat = new WeakMap<WebSocket, object>();
  private readonly personalLineageReadsInFlight = new Map<
    string,
    Promise<ReadonlyMap<string, PersonalLineage> | undefined>
  >();
  private readonly personalEventLineageReadsInFlight = new Map<
    string,
    { generation: number; promise: Promise<PersonalRelayLineage | undefined> }
  >();
  private readonly personalLineageCache = new PersonalRelayLineageCache();

  private getObjectFingerprint(): Promise<string> {
    this.objectFingerprintPromise ??= sha256Hex(this.ctx.id.toString()).then(hash =>
      hash.slice(0, 16)
    );
    return this.objectFingerprintPromise;
  }

  private trackSocket(ws: WebSocket, tags: readonly string[]): void {
    if (this.socketTagsBySocket.has(ws)) return;
    const knownTags = tags.filter(
      (tag): tag is SocketTag => tag === 'cli' || tag === 'uts-cli' || tag === 'web'
    );
    this.socketTagsBySocket.set(ws, knownTags);
    for (const tag of knownTags) this.socketsByTag[tag] += 1;
  }

  private untrackSocket(ws: WebSocket): void {
    const tags = this.socketTagsBySocket.get(ws);
    if (!tags) return;
    this.socketTagsBySocket.delete(ws);
    for (const tag of tags) this.socketsByTag[tag] -= 1;
  }

  private acceptSocket(ws: WebSocket, tags: readonly SocketTag[]): void {
    this.ctx.acceptWebSocket(ws, [...tags]);
    this.trackSocket(ws, tags);
  }

  private closeSocket(ws: WebSocket, code: number, reason: string): void {
    this.untrackSocket(ws);
    ws.close(code, reason);
  }

  private evictCorruptSocket(ws: WebSocket, reason: string): void {
    if (this.retiredSockets.has(ws)) return;
    this.retiredSockets.add(ws);
    this.untrackSocket(ws);
    console.warn('Evicting WebSocket with corrupt attachment', {
      reason,
      readyState: ws.readyState,
    });
    try {
      ws.serializeAttachment(null);
    } catch {
      // Closing drops the corrupt attachment from hibernation.
    }
    closeWebSocketQuietly(ws, 1011, 'corrupt attachment');
  }

  private readAttachment(ws: WebSocket): WSAttachment | null {
    const read = readDeserializedAttachment(ws);
    if (read.status === 'corrupt') {
      this.evictCorruptSocket(ws, read.reason);
      return null;
    }
    return read.status === 'valid' ? read.attachment : null;
  }

  private setConnectionSessions(connectionId: string, sessions: HeartbeatSession[]): void {
    this.connectionSessionsRowCount -= this.connectionSessions.get(connectionId)?.length ?? 0;
    this.connectionSessions.set(connectionId, sessions);
    this.connectionSessionsRowCount += sessions.length;
  }

  private deleteConnectionSessions(connectionId: string): void {
    this.connectionSessionsRowCount -= this.connectionSessions.get(connectionId)?.length ?? 0;
    this.connectionSessions.delete(connectionId);
  }

  private ensureState(): void {
    if (this.stateReconstructed) return;

    let cliCount = 0;
    let webCount = 0;
    let sessionCount = 0;

    const sockets = this.ctx.getWebSockets();
    const openCliConnectionIds = new Set<string>();
    for (const ws of sockets) {
      const tags = typeof this.ctx.getTags === 'function' ? this.ctx.getTags(ws) : [];
      this.trackSocket(ws, tags);
      if (ws.readyState !== WebSocket.OPEN) continue;
      const attachment = this.readAttachment(ws);
      if (attachment?.role === 'cli') openCliConnectionIds.add(attachment.connectionId);
    }
    for (const ws of sockets) {
      const attachment = this.readAttachment(ws);
      if (!attachment) continue;

      if (attachment.role === 'cli') {
        if (attachment.grant && !this.isLiveGrantSocket(ws, attachment.grant)) continue;
        if (ws.readyState !== WebSocket.OPEN && openCliConnectionIds.has(attachment.connectionId)) {
          continue;
        }
        cliCount++;
        const { connectionId, sessions, protocolVersion, capabilities } = attachment;
        this.liveCliSockets.set(
          connectionId,
          attachment.grant ? { ws, grant: attachment.grant } : { ws }
        );
        this.setConnectionSessions(connectionId, sessions);
        this.connectionProtocolVersion.set(connectionId, protocolVersion);
        this.connectionCapabilities.set(connectionId, capabilities);
        sessionCount += sessions.length;
        for (const session of sessions) {
          this.sessionOwners.set(session.id, connectionId);
        }
        const heartbeatAt = attachment.heartbeatAt ?? Date.now();
        this.lastHeartbeatAt.set(connectionId, heartbeatAt);
        if (attachment.heartbeatAt === undefined) {
          // A hibernated attachment may predate the frame budget: stamping it
          // must not throw inside state reconstruction. The list is only what
          // the DO already knew, so it cannot clear a trim marker.
          this.persistCliAttachment(ws, { ...attachment, heartbeatAt }, false);
        }
      } else {
        if (attachment.replaced === true) continue;
        webCount++;
        for (const sessionId of attachment.subscribedSessions) {
          let subs = this.webSubscriptions.get(sessionId);
          if (!subs) {
            subs = new Set();
            this.webSubscriptions.set(sessionId, subs);
          }
          subs.add(ws);
        }
      }
    }

    console.log('State reconstructed after hibernation', {
      cliSockets: cliCount,
      webSockets: webCount,
      sessions: sessionCount,
      subscriptions: this.webSubscriptions.size,
    });

    this.stateReconstructed = true;
    // Fresh reconstruction must re-list readyPush KV once before the alarm
    // selects its bounded batch from the mirror.
    this.readyPushRebuilt = false;
    // Same for the held attention resets: the mirror is empty after eviction
    // even though the durable holds are not.
    this.attentionResetsRebuilt = false;
    // And for durable pending-command cleanup deadlines, including done entries.
    this.durablePendingCommandsRebuilt = false;
  }

  private readonly deviceAdmission = createDeviceSocketAdmission('session-ingest');

  fetch(request: Request): Response | Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const url = new URL(request.url);
    const deviceSessionId = url.searchParams.get('deviceSessionId');
    if (!deviceSessionId) return this.attachSocket(request, url);
    const userId = url.searchParams.get('kiloUserId') ?? '';
    return this.deviceAdmission.admit(
      deviceSessionId,
      () => findActiveDeviceSession(this.env.HYPERDRIVE.connectionString, deviceSessionId, userId),
      () => this.attachSocket(request, url),
      () => {
        if (!url.pathname.endsWith('/cli')) return new Response('Unauthorized', { status: 401 });
        const pair = new WebSocketPair();
        pair[1].accept();
        pair[1].close(4401, 'unauthorized');
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
    );
  }

  private attachSocket(request: Request, url: URL): Response {
    this.ensureState();

    const role = url.pathname.endsWith('/cli') ? 'cli' : 'web';

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const connectionId = url.searchParams.get('connectionId') || crypto.randomUUID();
    const deviceSessionId = url.searchParams.get('deviceSessionId') ?? undefined;

    if (role === 'cli') {
      const rawGrant = request.headers.get(CLI_RELAY_GRANT_HEADER);
      let grant: CliRelayGrant | undefined;
      if (rawGrant !== null) {
        try {
          grant = parseCliRelayGrantHeader(rawGrant);
        } catch {
          return new Response('Unauthorized', { status: 401 });
        }
      }
      if (
        grant &&
        this.ctx.getWebSockets('cli').some(ws => {
          const prior = this.readAttachment(ws);
          return (
            prior?.role === 'cli' &&
            prior.connectionId === connectionId &&
            (prior.grant?.sid !== grant.sid || prior.grant.personal !== grant.personal)
          );
        })
      ) {
        server.accept();
        server.close(4409, 'connection already in use');
        return new Response(null, { status: 101, webSocket: client });
      }
      // Close any stale socket from a previous connection with the same ID (CLI reconnect)
      const reconnect = this.closeStaleSocket(connectionId);

      const kiloUserId = url.searchParams.get('kiloUserId') ?? undefined;
      const now = Date.now();
      const attachment: WSAttachment = {
        role: 'cli',
        connectionId,
        sessions: [],
        heartbeatAt: now,
        kiloUserId,
        ...(deviceSessionId ? { deviceSessionId } : {}),
        ...(grant ? { grant } : {}),
      };
      this.acceptSocket(server, grant ? ['cli', 'uts-cli'] : ['cli']);
      server.serializeAttachment(toWireAttachment(attachment));
      // The replacement takes the connection id before the closing socket's
      // close event runs, so that event can see it was replaced.
      this.registerLiveCliSocket(server, connectionId, grant);
      this.lastHeartbeatAt.set(connectionId, now);
      this.scheduleNextAlarm(now);

      console.log('CLI socket connected', {
        connectionId,
        reconnect,
        totalCliSockets: this.ctx.getWebSockets('cli').length,
      });

      if (!reconnect) {
        this.broadcastToWeb({
          type: 'system',
          event: 'cli.connected',
          data: { connectionId },
        });
      }
    } else {
      const subscriptionOnly = url.searchParams.get('subscriptionOnly') === 'true';
      const kiloUserId = url.searchParams.get('kiloUserId') ?? undefined;
      // The grant a UTS-minted relay ticket was redeemed for (server-verified). Absent on a
      // legacy internal-token socket, which keeps its current authority model.
      const sessionSub = url.searchParams.get('sessionSub');
      const sessionSid = url.searchParams.get('sessionSid');
      const sessionIssuedAt = url.searchParams.get('sessionIssuedAt');
      const sessionExpiresAt = url.searchParams.get('sessionExpiresAt');
      const sessionConfirmedAt = url.searchParams.get('sessionConfirmedAt');
      const sessionKid = url.searchParams.get('sessionKid');
      const candidateGrant =
        sessionSub !== null &&
        sessionSid !== null &&
        sessionIssuedAt !== null &&
        sessionExpiresAt !== null &&
        sessionConfirmedAt !== null &&
        sessionSub === kiloUserId &&
        /^\d+$/.test(sessionIssuedAt) &&
        /^\d+$/.test(sessionExpiresAt) &&
        /^\d+$/.test(sessionConfirmedAt)
          ? {
              sub: sessionSub,
              sid: sessionSid,
              issuedAt: Number(sessionIssuedAt),
              expiresAt: Number(sessionExpiresAt),
              ...(sessionKid !== null && { kid: sessionKid }),
            }
          : undefined;
      const parsedGrant =
        candidateGrant === undefined
          ? undefined
          : attachmentLiveGrantSchema.safeParse(candidateGrant);
      const grant = parsedGrant?.success ? parsedGrant.data : undefined;
      const grantCheckBy = grant
        ? Number(sessionConfirmedAt) + UserConnectionDO.WEB_GRANT_CHECK_MS
        : undefined;
      if (
        sessionSid !== null &&
        (!grant ||
          grantCheckBy === undefined ||
          Math.min(grantCheckBy, grant.expiresAt * 1000) <= Date.now())
      ) {
        return new Response(null, { status: 401 });
      }
      const legacyInteractive = url.searchParams.get('legacyInteractive') === 'true';
      const rawLegacySsoOrganizationId = url.searchParams.get('legacySsoOrganizationId');
      const parsedLegacySsoOrganizationId =
        rawLegacySsoOrganizationId === null
          ? { success: false as const }
          : ssoOrganizationIdSchema.safeParse(rawLegacySsoOrganizationId);
      const legacySsoOrganizationId = parsedLegacySsoOrganizationId.success
        ? parsedLegacySsoOrganizationId.data
        : undefined;
      const grantSsoAuthenticated =
        grant !== undefined && url.searchParams.get('sessionSsoAuthenticated') === 'true';
      const rawGrantSsoOrganizationId = url.searchParams.get('sessionSsoOrganizationId');
      const parsedGrantSsoOrganizationId =
        grantSsoAuthenticated && rawGrantSsoOrganizationId !== null
          ? ssoOrganizationIdSchema.safeParse(rawGrantSsoOrganizationId)
          : { success: false as const };
      const grantSsoOrganizationId = parsedGrantSsoOrganizationId.success
        ? parsedGrantSsoOrganizationId.data
        : undefined;
      this.replaceWebSocket(connectionId, subscriptionOnly);
      const attachment: WSAttachment = {
        role: 'web',
        connectionId,
        subscribedSessions: [],
        ...(subscriptionOnly ? { replaced: 'subscription' } : {}),
        kiloUserId,
        ...(deviceSessionId ? { deviceSessionId } : {}),
        ...(grant ? { grant, grantCheckBy } : {}),
        ...(grantSsoAuthenticated
          ? {
              grantSsoAuthenticated: true as const,
              ...(grantSsoOrganizationId !== undefined && { grantSsoOrganizationId }),
            }
          : {}),
        ...(legacyInteractive
          ? {
              legacyInteractive: true as const,
              ...(legacySsoOrganizationId !== undefined && { legacySsoOrganizationId }),
            }
          : {}),
      };
      this.acceptSocket(server, ['web']);
      server.serializeAttachment(attachment);
      if (grant) this.scheduleNextAlarm(Date.now());

      const sessions = this.aggregateSessions();

      console.log('Web socket connected', {
        connectionId,
        totalWebSockets: this.ctx.getWebSockets('web').length,
        activeSessions: sessions.length,
      });

      this.sendToWeb(server, {
        type: 'system',
        event: 'sessions.list',
        data: { sessions },
      });
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureState();

    const attachment = this.readAttachment(ws);
    if (!attachment) {
      console.warn('WebSocket message from socket with no attachment');
      return;
    }

    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    const binaryByteCount = typeof message === 'string' ? undefined : message.byteLength;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn('Failed to parse WebSocket message as JSON', {
        role: attachment.role,
        connectionId: attachment.connectionId,
        byteCount: binaryByteCount ?? new TextEncoder().encode(raw).byteLength,
      });
      return;
    }

    if (attachment.role === 'cli') {
      if (attachment.grant && !this.isLiveGrantSocket(ws, attachment.grant)) return;
      await this.handleCliMessage(ws, attachment, parsed, raw, binaryByteCount);
    } else if (attachment.replaced !== true) {
      await this.handleWebMessage(ws, attachment, parsed);
    }
  }

  webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    _wasClean: boolean
  ): void | Promise<void> {
    try {
      this.ensureState();
      this.untrackSocket(ws);

      const attachment = this.readAttachment(ws);
      if (!attachment) return;

      if (attachment.role === 'cli') {
        // Await attention resets so cli.disconnected is not broadcast until the
        // stored status write has committed (mobile history refetch races otherwise).
        return this.handleCliDisconnect(ws, attachment);
      }
      this.handleWebDisconnect(ws);
    } finally {
      // The peer's frame ended the connection; complete the handshake with its code.
      closeWebSocketQuietly(ws, code, reason);
    }
  }

  webSocketError(ws: WebSocket): void | Promise<void> {
    const attachment = this.readAttachment(ws);
    console.error('WebSocket error', {
      role: attachment?.role ?? 'unknown',
      connectionId: attachment?.connectionId ?? 'unknown',
    });
    // 1011 tells the peer the transport failed, not that it asked to close.
    return this.webSocketClose(ws, 1011, 'Connection error', false);
  }

  async alarm(): Promise<void> {
    const objectFingerprint = await this.getObjectFingerprint();
    if (!this.stateReconstructed) {
      console.log('User connection alarm reconstruction started', {
        stage: 'state_reconstruction',
        objectFingerprint,
      });
    }
    this.ensureState();

    const now = Date.now();
    console.log('User connection alarm started', {
      objectFingerprint,
      ...this.alarmStateCounters(),
    });
    let schedulingError: unknown;
    try {
      // Both queue phases select their batch from these mirrors, so a cold
      // object restores them before the first phase reads them. Each mirror is
      // attempted even when the other fails.
      await this.runAlarmPhase('queue_mirrors', async () => {
        const failure = await this.rebuildQueueMirrors();
        if (failure !== undefined) throw failure;
      });
      await this.runAlarmPhase('expire_pending_commands', () =>
        this.expirePendingCommandsForAlarm(now)
      );
      await this.runAlarmPhase('close_expired_relay_grants', () => this.closeExpiredRelayGrants());
      // One failing grant check must not skip the sockets after it.
      await this.runAlarmPhase('recheck_web_grants', () => this.recheckWebGrants(now));
      await this.runAlarmPhase('ready_pushes', () => this.fireReadyPushes(now));
      await this.runAlarmPhase('attention_resets', () => this.firePendingAttentionResets(now));
      await this.runAlarmPhase('stale_heartbeats', () => this.closeStaleHeartbeats(now));
    } finally {
      // The alarm is the only wake-up these queues have: re-arm it even when a
      // phase failed, so the remaining work is retried on the next tick. Await the real storage
      // writes, so a rejected `setAlarm` escapes this handler and Cloudflare retries the alarm.
      try {
        await this.scheduleNextAlarmNow(now);
      } catch (error) {
        schedulingError = error;
        console.error('Failed to schedule the next alarm', { errorClass: errorClass(error) });
      }
      try {
        await this.scheduleDurablePendingAlarmNow();
      } catch (error) {
        if (schedulingError === undefined) schedulingError = error;
        console.error('Failed to schedule the durable pending alarm', {
          errorClass: errorClass(error),
        });
      }
    }
    if (schedulingError !== undefined) throw schedulingError;
  }

  private async runAlarmPhase(name: string, phase: () => void | Promise<void>): Promise<void> {
    const startedAt = Date.now();
    try {
      await phase();
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      console.error('User connection alarm phase failed', {
        phase: name,
        durationMs,
        errorClass: errorClass(error),
        objectFingerprint: await this.getObjectFingerprint(),
        ...this.alarmStateCounters(),
      });
    }
  }

  /**
   * State counters for alarm attribution, read from counters maintained by the
   * state owners. No storage scan, socket enumeration, attachment
   * deserialization, or raw ids.
   */
  private alarmStateCounters() {
    return {
      socketsByTag: { ...this.socketsByTag },
      liveCliSockets: this.liveCliSockets.size,
      connectionSessions: this.connectionSessions.size,
      connectionSessionsRowCount: this.connectionSessionsRowCount,
      sessionOwners: this.sessionOwners.size,
      readyPushFireAt: this.readyPushFireAt.size,
      pendingAttentionResetAt: this.pendingAttentionResetAt.size,
      pendingCommands: this.pendingCommands.size,
      completedCorrelationIds: this.completedCorrelationIds.size,
      pendingInitialCommandWrites: this.pendingInitialCommandWrites.size,
      terminalDuringInitialWrite: this.terminalDuringInitialWrite.size,
      webSubscriptions: this.webSubscriptions.size,
    };
  }

  private closeExpiredRelayGrants(): void {
    for (const ws of this.ctx.getWebSockets('uts-cli')) {
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli') continue;
      if (attachment.grant) this.isLiveGrantSocket(ws, attachment.grant);
    }
  }

  private closeStaleHeartbeats(now: number): void {
    const staleConnectionIds: string[] = [];

    for (const [connectionId, lastSeen] of this.lastHeartbeatAt) {
      if (now - lastSeen >= UserConnectionDO.HEARTBEAT_TIMEOUT_MS) {
        staleConnectionIds.push(connectionId);
      }
    }

    for (const connectionId of staleConnectionIds) {
      const entry = this.liveCliSockets.get(connectionId);
      if (!entry) continue;
      console.log('Closing stale CLI connection (heartbeat timeout)', {
        connectionId,
      });
      // Drop the index entry with the socket: a timed-out connection is no
      // longer routable while the close event is still in flight, and a
      // heartbeat that is already in flight must not restore it.
      this.liveCliSockets.delete(connectionId);
      this.retiredSockets.add(entry.ws);
      this.closeSocket(entry.ws, 4408, 'heartbeat timeout');
    }
  }

  private async handleCliMessage(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'cli' },
    parsed: unknown,
    raw: string,
    binaryByteCount: number | undefined
  ): Promise<void> {
    const sessionCount = heartbeatSessionCount(parsed);
    if (sessionCount !== undefined && sessionCount > MAX_HEARTBEAT_FRAME_SESSIONS) {
      // Refuse a pathological frame before any per-row validation. The envelope
      // read is the only work this path does with the frame.
      console.warn('CLI message parse failed', {
        role: 'cli',
        connectionId: attachment.connectionId,
        byteCount: binaryByteCount ?? new TextEncoder().encode(raw).byteLength,
        sessionCount,
        issues: [{ path: ['sessions'], code: 'too_big' }],
      });
      return;
    }
    const result = CLIOutboundMessageSchema.safeParse(parsed);
    if (!result.success) {
      // Report the frame's size beside the byte count so a frame outside the
      // contract is diagnosable from its shape, never from its contents.
      console.warn('CLI message parse failed', {
        role: 'cli',
        connectionId: attachment.connectionId,
        byteCount: binaryByteCount ?? new TextEncoder().encode(raw).byteLength,
        ...(sessionCount === undefined ? {} : { sessionCount }),
        issues: result.error.issues.map(issue => ({
          path: issue.path,
          code: issue.code,
        })),
      });
      return;
    }
    const msg = result.data;

    switch (msg.type) {
      case 'heartbeat': {
        // A heartbeat that was in flight when this object closed the socket must
        // not touch the connection's live state: a replacement, a timeout or a
        // revocation already retired it.
        if (this.retiredSockets.has(ws)) return;
        // Rows that cannot hold presence must not take retained slots: a
        // deleted session, or a row outside the connection's personal lineage.
        // Deleted ids are an in-memory lookup; the personal lineage read is
        // bounded by the frame ceiling checked before the parse.
        const advertised = msg.sessions.filter(session => !this.isSessionDeleted(session.id));
        let eligible = advertised;
        if (attachment.grant?.personal) {
          const marker = {};
          this.latestPersonalHeartbeat.set(ws, marker);
          if (!(await this.authorizeCliSocket(ws, attachment))) return;
          const personal = await this.readPersonalRelaySessions(
            attachment,
            advertised.map(s => s.id)
          );
          if (
            !personal ||
            !this.isCurrentCliSocket(ws, attachment) ||
            this.latestPersonalHeartbeat.get(ws) !== marker
          )
            return;
          const claims = advertised.filter(
            session => personal.get(session.id)?.parent === (session.parentSessionId ?? null)
          );
          const claimed = new Set(claims.map(session => session.id));
          eligible = claims.filter(session => {
            const lineage = personal.get(session.id);
            return lineage && claimed.has(lineage.root);
          });
        } else if (attachment.grant && !(await this.authorizeCliSocket(ws, attachment))) {
          return;
        }
        // A producer can advertise more rows than the relay holds: the CLI
        // lists every session a viewer attaches, and builds before the
        // client-side cap list the whole set. Refusing the frame would also
        // refuse its liveness, so the CLI would lose presence, reconnect and
        // resend the same frame. Keep the rows the relay holds and report the
        // rest; rows cut here are still advertised by the CLI.
        const bounded = this.limitHeartbeatSessions(attachment.connectionId, eligible);
        msg.sessions = bounded.sessions;
        this.handleHeartbeat(
          ws,
          attachment,
          msg.sessions,
          msg.protocolVersion,
          msg.capabilities,
          msg.instance,
          msg.confirmationId,
          bounded.cutSessionIds
        );
        break;
      }
      case 'event': {
        const parent = msg.parentSessionId;
        if (attachment.grant && !(await this.authorizeCliSocket(ws, attachment))) return;
        let personalLineage: PersonalRelayLineage | undefined;
        if (attachment.grant?.personal) {
          // queueCliEvent drops an event no viewer subscribes to. Check that
          // before the lineage read so unsubscribed frames open no connection.
          if (
            !this.webSubscriptions.has(msg.sessionId) &&
            (!parent || !this.webSubscriptions.has(parent))
          )
            return;
          personalLineage = await this.readPersonalEventLineage(
            attachment,
            msg.sessionId,
            parent ?? msg.sessionId
          );
          if (!personalLineage) return;
        }
        if (attachment.grant && !this.isCurrentCliSocket(ws, attachment, msg.sessionId, parent))
          return;
        return this.queueCliEvent({ ws, attachment }, msg, raw, binaryByteCount, personalLineage);
      }
      case 'response':
        // Extend the DO lifetime for the async durable write (fix: reply
        // must persist before hibernation, but the surrounding handler stays
        // synchronous for existing callers).
        // Catches storage read/write failures so the waitUntil task is
        // never left unhandled (rejected).
        this.ctx.waitUntil(
          this.handleCliResponse(ws, msg.id, msg.result, msg.error).catch((error: unknown) => {
            console.error('Failed to handle CLI response (non-fatal)', {
              correlationId: msg.id,
              error: error instanceof Error ? error.message : String(error),
            });
          })
        );
        break;
    }
  }

  /**
   * Keep at most `MAX_HEARTBEAT_SESSIONS` rows from the eligible heartbeat and
   * report the cut once per shape. Rows cut here are still advertised by the
   * CLI, so the caller must not treat them as gone.
   */
  private limitHeartbeatSessions<
    T extends { id: string; status: string; parentSessionId?: string },
  >(connectionId: string, sessions: T[]): { sessions: T[]; cutSessionIds: ReadonlySet<string> } {
    const bounded = boundHeartbeatSessions(sessions);
    const signature = `${bounded.sessions.length}/${bounded.omitted}`;
    if (this.heartbeatTrimReport.get(connectionId) !== signature) {
      this.heartbeatTrimReport.set(connectionId, signature);
      if (bounded.omitted > 0) {
        console.warn('Cut an oversized CLI heartbeat to the live presence bound', {
          connectionId,
          advertisedSessions: sessions.length,
          keptSessions: bounded.sessions.length,
          omittedSessions: bounded.omitted,
        });
      }
    }
    if (bounded.omitted === 0) return { sessions: bounded.sessions, cutSessionIds: new Set() };
    const kept = new Set(bounded.sessions.map(session => session.id));
    return {
      sessions: bounded.sessions,
      cutSessionIds: new Set(sessions.filter(session => !kept.has(session.id)).map(s => s.id)),
    };
  }

  private handleHeartbeat(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'cli' },
    sessions: HeartbeatSession[],
    protocolVersion: string | undefined,
    capabilities: ConnectionCapabilities | undefined,
    instance: Instance | undefined,
    confirmationId: string | undefined,
    cutSessionIds: ReadonlySet<string>
  ): void {
    sessions = sessions.filter(session => !this.isSessionDeleted(session.id));
    // Per-session evidence gate: a heartbeat prLink whose URL names a repo other
    // than the session's own repo is a wrong link, and a wrong link is worse
    // than no link. Drop it before it reaches the attachment or `sessions.list`.
    sessions = sessions.map(session => {
      if (!session.prLink || prUrlMatchesGitUrl(session.prLink.prUrl, session.gitUrl)) {
        return session;
      }
      console.warn('Dropping heartbeat PR link whose repository does not match the session', {
        sessionId: session.id,
        connectionId: attachment.connectionId,
      });
      const { prLink: _dropped, ...rest } = session;
      return rest;
    });
    const { connectionId } = attachment;
    // Only this connection's rows can change in its own heartbeat, so the status
    // diff compares two in-memory row lists instead of rebuilding the whole
    // object's aggregate twice (see `effectiveRootStatuses`).
    const previousStatuses = new Map(this.effectiveRootStatuses());
    const previousSessions = this.connectionSessions.get(connectionId) ?? [];
    const now = Date.now();
    this.lastHeartbeatAt.set(connectionId, now);
    this.restoreLiveCliSocket(ws, connectionId, attachment.grant);
    this.connectionProtocolVersion.set(connectionId, protocolVersion);
    this.connectionCapabilities.set(connectionId, capabilities);
    this.scheduleNextAlarm(now);

    const currentIds = new Set(sessions.map(s => s.id));
    // Release every owned session the CLI no longer advertises. Rows cut by the
    // retained-row bound are still advertised, so they keep their owner: a
    // release would fail their pending commands and falsely complete a forwarded
    // `exit_cli`.
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner !== connectionId) continue;
      if (currentIds.has(sessionId) || cutSessionIds.has(sessionId)) continue;
      this.sessionOwners.delete(sessionId);
      this.ctx.waitUntil(
        this.failPendingCommandsForOwnerChange(sessionId, undefined).catch((error: unknown) => {
          console.error('Failed to persist terminal commands for dropped session', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
      );
    }

    this.setConnectionSessions(connectionId, sessions);
    for (const session of sessions) {
      const previousOwner = this.sessionOwners.get(session.id);
      if (previousOwner && previousOwner !== connectionId) {
        this.ctx.waitUntil(
          this.failPendingCommandsForOwnerChange(session.id, connectionId).catch(
            (error: unknown) => {
              console.error('Failed to persist terminal commands for owner change', {
                sessionId: session.id,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          )
        );
      }
      // First sight of a main session on this DO: schedule a delayed session-ready
      // push (Decision 9). The durable claim in SessionIngestDO makes reconnect
      // re-sights no-ops once the delayed claim lands.
      if (!previousOwner && !session.parentSessionId && attachment.kiloUserId) {
        this.scheduleSessionReadyPush(attachment.kiloUserId, session.id, session.title);
      }
      this.sessionOwners.set(session.id, connectionId);
      // A live CLI owns (or re-owns) the session: whatever raise it was waiting
      // on is answerable again, so the absence window is over.
      this.cancelPendingAttentionReset(session.id);
    }
    this.settleOwnerWaiters();

    // Offline rename catch-up: re-emit stored renames whose heartbeat title still
    // differs; delete entries once the CLI title matches (self-cleaning).
    // Lazy KV read per heartbeat (no in-memory rename mirror). Keep alive via
    // waitUntil so the DO does not hibernate before catch-up finishes.
    this.ctx.waitUntil(
      this.catchUpPendingRenames(ws, sessions).catch((error: unknown) => {
        console.error('Failed to catch up pending renames (non-fatal)', {
          error: error instanceof Error ? error.message : String(error),
        });
      })
    );

    const previousIds = new Set(previousSessions.map(s => s.id));
    for (const session of sessions) {
      if (!previousIds.has(session.id) && this.webSubscriptions.has(session.id)) {
        this.sendToCli(ws, { type: 'subscribe', sessionId: session.id });
      }
    }

    const updatedAttachment: CliAttachment = {
      role: 'cli',
      connectionId,
      sessions,
      heartbeatAt: now,
      protocolVersion,
      capabilities,
      kiloUserId: attachment.kiloUserId,
      ...(attachment.grant ? { grant: attachment.grant } : {}),
      ...(attachment.deviceSessionId ? { deviceSessionId: attachment.deviceSessionId } : {}),
      ...(instance ? { instance } : {}),
    };
    this.persistCliAttachment(ws, updatedAttachment, true);

    if (attachment.kiloUserId) {
      const changedSessionIds = new Set<string>();
      // `needsApproval` gates the Approve control on the locked surfaces, so a
      // move into or out of `permission` is delivered on the shorter approval
      // interval. Only the sessions that moved are named: the refresh can span
      // the personal scope and several orgs, and the shorter interval belongs
      // only to the scope with the move.
      const approvalChangedSessionIds = new Set<string>();
      const currentStatuses = this.effectiveRootStatuses();
      for (const [sessionId, status] of currentStatuses) {
        const previous = previousStatuses.get(sessionId);
        if (previous !== status) {
          changedSessionIds.add(sessionId);
          if (previous === 'permission' || status === 'permission') {
            approvalChangedSessionIds.add(sessionId);
          }
        }
        previousStatuses.delete(sessionId);
      }
      for (const [sessionId, previous] of previousStatuses) {
        changedSessionIds.add(sessionId);
        if (previous === 'permission') approvalChangedSessionIds.add(sessionId);
      }
      if (changedSessionIds.size > 0) {
        this.ctx.waitUntil(
          refreshGlanceableSessions(this.env, {
            userId: attachment.kiloUserId,
            cliSessionIds: [...changedSessionIds],
            approvalChangedSessionIds: [...approvalChangedSessionIds],
          })
        );
      }
    }

    // Broadcast the heartbeat to every one of the user's web sockets. Subscribers
    // and non-subscribers both receive it: a removed session id is detectable
    // from its absence in the payload, so no subscriber special-case is needed.
    this.broadcastToWeb({
      type: 'system',
      event: 'sessions.heartbeat',
      data: {
        connectionId,
        protocolVersion,
        capabilities,
        sessions: sessions.map(session => ({
          ...session,
          ...(capabilities ? { capabilities } : {}),
        })),
      },
    });

    // Clients keep a needs-input status sticky until an explicit status event
    // names the session, so a hoisted child raise must arrive and clear as
    // `session.status.updated` on the root.
    const changedAt = new Date(now).toISOString();
    for (const change of hoistedAttentionChanges(previousSessions, sessions)) {
      const status = SessionStatusSchema.safeParse(change.status);
      const previousStatus = SessionStatusSchema.safeParse(change.previousStatus);
      this.broadcastToWeb({
        type: 'system',
        event: 'session.status.updated',
        data: {
          source: 'v2',
          sessionId: change.sessionId,
          previousStatus: previousStatus.success ? previousStatus.data : null,
          status: status.success ? status.data : null,
          statusUpdatedAt: changedAt,
          changedAt,
        },
      });
    }

    this.sendToCli(ws, {
      type: 'heartbeat_ack',
      ...(confirmationId && attachment.grant?.personal
        ? {
            confirmationId,
            confirmedSessionIds: sessions
              .filter(s => this.sessionOwners.get(s.id) === connectionId)
              .map(s => s.id),
          }
        : {}),
    });
  }

  /**
   * Schedule a delayed session-ready push: KV put (awaited) then arm alarm.
   * All inside waitUntil so the heartbeat path stays sync.
   * No-op when a pending entry already exists (mirror or KV) so reconnect
   * first-sights do not slide fireAt or reset attempts.
   */
  private scheduleSessionReadyPush(kiloUserId: string, sessionId: string, title: string): void {
    if (this.readyPushFireAt.has(sessionId) || this.isSessionDeleted(sessionId)) return;

    const key = `${READY_PUSH_KEY_PREFIX}${sessionId}`;
    this.ctx.waitUntil(
      (async () => {
        const existing = await this.ctx.storage.get<ReadyPushEntry>(key);
        if (this.isSessionDeleted(sessionId)) return;
        if (existing) {
          this.readyPushFireAt.set(sessionId, existing.fireAt);
          this.scheduleNextAlarm(Date.now());
          return;
        }
        const fireAt = Date.now() + SESSION_READY_PUSH_DELAY_MS;
        await this.ctx.storage.put(key, {
          kiloUserId,
          title,
          fireAt,
          attempts: 0,
        } satisfies ReadyPushEntry);
        this.readyPushFireAt.set(sessionId, fireAt);
        this.scheduleNextAlarm(Date.now());
      })().catch((error: unknown) => {
        console.error('Failed to schedule session-ready push (non-fatal)', {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      })
    );
  }

  /**
   * Await the SessionIngestDO claim. Rejects on DO/transport failure — the
   * throw class the ready-push retry bound covers. Notification-dispatch
   * failures are swallowed inside SessionIngestDO (unchanged).
   */
  private async claimSessionReadyPush(
    kiloUserId: string,
    sessionId: string,
    title?: string
  ): Promise<void> {
    const stub = getSessionIngestDO(this.env, { kiloUserId, sessionId });
    await stub.claimSessionReadyPush(kiloUserId, sessionId, title);
  }

  /**
   * Fire the due ready pushes, at most `ALARM_READY_PUSH_BATCH_LIMIT` per tick.
   * The due set comes from the in-memory fireAt mirror, so a live object never
   * lists the whole key prefix, and the heartbeat titles are indexed once for the
   * batch instead of rescanned per entry. Leftovers stay durable and
   * `scheduleNextAlarmNow` arms the next tick at `now`.
   */
  private async fireReadyPushes(now: number): Promise<void> {
    const sessionIds = this.takeDueReadyPushSessions(now);
    if (sessionIds.length === 0) return;
    // A failed read escapes to `runAlarmPhase`, which records the phase and
    // still lets the later phases run and the alarm re-arm.
    const pending = await this.readReadyPushEntries(sessionIds);
    const heartbeatTitles = this.buildHeartbeatTitleIndex();

    for (const sessionId of sessionIds) {
      const key = `${READY_PUSH_KEY_PREFIX}${sessionId}`;
      const entry = pending.get(key);
      if (!entry || typeof entry.fireAt !== 'number') {
        // The mirror outlived the durable entry (or holds a corrupt one): drop
        // it so it is not reselected on every tick.
        this.readyPushFireAt.delete(sessionId);
        continue;
      }
      if (entry.fireAt > now) {
        // KV is the source of truth for the fire time: a retry wrote it after
        // the mirror was set stale. Take KV's time instead of refiring now.
        this.readyPushFireAt.set(sessionId, entry.fireAt);
        continue;
      }

      // Freshest title: heartbeat title only if it exists and differs from stored;
      // else undefined so notifications falls back to the live DB title.
      const heartbeatTitle = heartbeatTitles.get(sessionId);
      const freshest =
        heartbeatTitle !== undefined && heartbeatTitle !== entry.title ? heartbeatTitle : undefined;

      try {
        await this.claimSessionReadyPush(entry.kiloUserId, sessionId, freshest);
        await this.ctx.storage.delete(key);
        this.readyPushFireAt.delete(sessionId);
      } catch (error: unknown) {
        if (this.isSessionDeleted(sessionId)) continue;
        const attempts = (entry.attempts ?? 0) + 1;
        if (attempts >= READY_PUSH_MAX_ATTEMPTS) {
          await this.ctx.storage.delete(key);
          this.readyPushFireAt.delete(sessionId);
          console.error('Dropping session-ready push after max attempts', {
            attempts,
            errorClass: errorClass(error),
          });
        } else {
          const fireAt = now + READY_PUSH_RETRY_BACKOFF_MS;
          await this.ctx.storage.put(key, { ...entry, attempts, fireAt });
          // Re-insert so a failed push yields its slot: a tick that outlasts the
          // backoff would otherwise reselect the same leading entries first.
          this.readyPushFireAt.delete(sessionId);
          this.readyPushFireAt.set(sessionId, fireAt);
          console.error('Session-ready push claim failed; will retry', {
            attempts,
            fireAt,
            errorClass: errorClass(error),
          });
        }
      }
    }
  }

  /** Due ready-push session ids from the fireAt mirror, capped to one tick's batch. */
  private takeDueReadyPushSessions(now: number): string[] {
    const due: string[] = [];
    for (const [sessionId, fireAt] of this.readyPushFireAt) {
      if (fireAt > now) continue;
      due.push(sessionId);
      if (due.length >= ALARM_READY_PUSH_BATCH_LIMIT) break;
    }
    return due;
  }

  /** Read the selected durable entries in storage `get` sized chunks. */
  private async readReadyPushEntries(
    sessionIds: readonly string[]
  ): Promise<Map<string, ReadyPushEntry>> {
    const entries = new Map<string, ReadyPushEntry>();
    for (let start = 0; start < sessionIds.length; start += STORAGE_READ_KEYS_PER_CALL) {
      const keys = sessionIds
        .slice(start, start + STORAGE_READ_KEYS_PER_CALL)
        .map(sessionId => `${READY_PUSH_KEY_PREFIX}${sessionId}`);
      const read = await this.ctx.storage.get<ReadyPushEntry>(keys);
      for (const [key, entry] of read) entries.set(key, entry);
    }
    return entries;
  }

  /**
   * Delete a pending rename only while it is still the entry the caller read. A scoped rename
   * that replaced the key during an awaited check must survive, so catch-up never deletes the
   * newer notice by key alone.
   */
  private async deleteRenameEntryIfUnchanged(key: string, entry: RenameEntry): Promise<void> {
    try {
      const current = await this.ctx.storage.get<RenameEntry>(key);
      if (current === undefined) return;
      if (
        current.title !== entry.title ||
        current.at !== entry.at ||
        current.personalKiloUserId !== entry.personalKiloUserId
      ) {
        return;
      }
      await this.ctx.storage.delete(key);
    } catch (error: unknown) {
      console.error('Failed to delete a stale rename entry', {
        key: key.slice(RENAME_KEY_PREFIX.length),
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Titles by session id from the live heartbeat snapshots, built once per alarm
   * tick so a due batch does not walk every connection's rows per entry. The
   * first advertiser of a session id wins, as the per-entry scan did.
   */
  private buildHeartbeatTitleIndex(): Map<string, string> {
    const titles = new Map<string, string>();
    for (const sessions of this.connectionSessions.values()) {
      for (const session of sessions) {
        if (!titles.has(session.id)) titles.set(session.id, session.title);
      }
    }
    return titles;
  }

  /**
   * Re-emit the stored renames whose heartbeat title still differs. Reads the
   * advertised sessions' keys in bounded batches, so the work follows this
   * connection's rows and unrelated rename entries stay off the heap.
   */
  private async catchUpPendingRenames(ws: WebSocket, sessions: HeartbeatSession[]): Promise<void> {
    if (sessions.length === 0) return;
    const pending = await this.readPendingRenameEntries(sessions);
    if (pending.size === 0) return;

    const now = Date.now();
    for (const session of sessions) {
      const key = `${RENAME_KEY_PREFIX}${session.id}`;
      const entry = pending.get(key);
      if (!entry) continue;

      // Prune entries past TTL so finished/ignored renames do not re-emit forever.
      if (typeof entry.at === 'number' && now - entry.at > RENAME_ENTRY_TTL_MS) {
        await this.deleteRenameEntryIfUnchanged(key, entry);
        continue;
      }

      if (session.title === entry.title) {
        await this.deleteRenameEntryIfUnchanged(key, entry);
        continue;
      }

      if (entry.personalKiloUserId !== undefined) {
        await this.deliverPersonalRename(entry.personalKiloUserId, session.id, entry.title, ws);
        continue;
      }

      if (entry.organizationId !== undefined && entry.organizationKiloUserId !== undefined) {
        await this.deliverOrganizationRename(
          entry.organizationKiloUserId,
          entry.organizationId,
          session.id,
          entry.title,
          ws
        );
        continue;
      }

      // An unmarked entry carries no tenant or title policy of its own, so it is deferred to
      // its TTL instead of replayed: a current row cannot establish the tenant it was queued for.
      continue;
    }
  }

  /**
   * Read the rename keys this heartbeat can act on, in batches of
   * `STORAGE_READ_KEYS_PER_CALL`, the limit one storage `get` accepts. Only the
   * advertised sessions are read, so unrelated entries never reach the heap. A
   * failed batch keeps the entries read from the other batches.
   */
  private async readPendingRenameEntries(
    sessions: readonly HeartbeatSession[]
  ): Promise<Map<string, RenameEntry>> {
    const keys = sessions.map(session => `${RENAME_KEY_PREFIX}${session.id}`);
    const entries = new Map<string, RenameEntry>();
    for (let start = 0; start < keys.length; start += STORAGE_READ_KEYS_PER_CALL) {
      const batch = keys.slice(start, start + STORAGE_READ_KEYS_PER_CALL);
      try {
        const read = await this.ctx.storage.get<RenameEntry>(batch);
        for (const [key, entry] of read) entries.set(key, entry);
      } catch (error: unknown) {
        // One stable event so the failure is countable; the other batches still replay.
        console.error({ event: 'rename_catch_up_read_failed', errorClass: errorClass(error) });
      }
    }
    return entries;
  }

  private queueCliEvent(
    sender: CliRelaySender,
    frame: CliRelayFrame,
    raw: string,
    binaryByteCount: number | undefined,
    personalLineage?: PersonalRelayLineage
  ): Promise<void> | undefined {
    const { sessionId, parentSessionId } = frame;
    if (
      !this.webSubscriptions.has(sessionId) &&
      (!parentSessionId || !this.webSubscriptions.has(parentSessionId))
    )
      return;
    if (
      this.isSessionDeleted(sessionId) ||
      (parentSessionId && this.isSessionDeleted(parentSessionId))
    )
      return;
    const kiloUserId = this.ctx.id.name ?? sender.attachment.kiloUserId;
    if (!kiloUserId) {
      this.resyncCliViewers();
      return;
    }
    let wireBytes = binaryByteCount ?? Buffer.byteLength(raw);
    if (wireBytes > MAX_RELAY_BATCH_BYTES) {
      let requestIdLength = 0;
      if (frame.event === 'permission.asked' || frame.event === 'question.asked') {
        const identity = oversizedInteractionIdentity.safeParse(frame.data);
        if (!identity.success) return;
        requestIdLength = identity.data.id.length;
        // Preserve the pending request without exposing incomplete choices or scope.
        frame = { ...frame, data: identity.data };
      } else if (frame.event === 'message.part.updated') {
        frame = { ...frame, event: 'session.transcript.invalidate', data: null };
      } else {
        this.resyncCliViewers();
        return;
      }
      // JSON may escape any UTF-16 code unit as six ASCII bytes.
      wireBytes = 128 + 6 * (sessionId.length + (parentSessionId?.length ?? 0) + requestIdLength);
      if (wireBytes > 4096) {
        this.resyncCliViewers();
        return;
      }
    }
    const relay: CliRelay = this.cliRelay ?? { generation: 0, queue: [], queueBytes: 0 };
    if (
      relay.queue.length >= MAX_RELAY_QUEUE_FRAMES ||
      relay.queueBytes + wireBytes > MAX_RELAY_QUEUE_BYTES
    ) {
      this.resyncCliViewers();
      return;
    }
    const done = Promise.withResolvers<void>();
    relay.queue.push({ frame, sender, personalLineage, wireBytes, done });
    relay.queueBytes += wireBytes;
    if (this.cliRelay !== relay) {
      this.cliRelay = relay;
      this.ctx.waitUntil(this.drainCliEvents(relay, kiloUserId));
    }
    return done.promise;
  }

  private async drainCliEvents(relay: CliRelay, kiloUserId: string): Promise<void> {
    try {
      while (relay.queue.length > 0) {
        await scheduler.wait(RELAY_BATCH_DELAY_MS);
        if (relay.queue.length === 0) break;
        const batch: CliRelayQueueItem[] = [];
        let batchBytes = 0;
        while (relay.queue.length > 0) {
          const next = relay.queue[0];
          if (!next) break;
          if (
            batch.length >= MAX_RELAY_BATCH_FRAMES ||
            (batch.length > 0 && batchBytes + next.wireBytes > MAX_RELAY_BATCH_BYTES)
          ) {
            break;
          }
          relay.queue.shift();
          relay.queueBytes -= next.wireBytes;
          batch.push(next);
          batchBytes += next.wireBytes;
        }
        const generation = relay.generation;
        try {
          let prepared = batch.map(({ frame, sender, personalLineage }) => ({
            frame,
            sender,
            serialized: JSON.stringify(frame),
            personalLineage,
          }));
          let staleAttempts = 0;
          while (prepared.length > 0) {
            const ids = new Set<string>();
            for (const { frame } of prepared) {
              ids.add(frame.sessionId);
              if (frame.parentSessionId) ids.add(frame.parentSessionId);
            }
            let staleSessionIds: ReadonlySet<string> | undefined;
            const witnessRecords: {
              sessionId: string;
              witness: PersonalRelayLineage['witness'];
            }[] = [];
            const seenLineages = new Set<PersonalRelayLineage>();
            for (const item of prepared) {
              const lineage = item.personalLineage;
              if (!lineage || seenLineages.has(lineage)) continue;
              seenLineages.add(lineage);
              witnessRecords.push({
                sessionId: item.frame.sessionId,
                witness: lineage.witness,
              });
            }
            await sendWithSessionRetirementFence(
              getWorkerDb(this.env.HYPERDRIVE.connectionString, {
                connectionTimeoutMillis: 2_000,
              }),
              kiloUserId,
              Array.from(ids),
              retired => {
                if (relay.generation !== generation) return;
                try {
                  for (const { frame, sender, serialized } of prepared) {
                    if (
                      !retired.has(frame.sessionId) &&
                      (!frame.parentSessionId || !retired.has(frame.parentSessionId)) &&
                      this.isCurrentCliSender(sender, frame)
                    ) {
                      this.handleCliEvent(frame, serialized);
                    }
                  }
                } catch (error) {
                  throw new RelayFrameDeliveryError(error);
                }
              },
              witnessRecords.length > 0
                ? {
                    personalLineageWitnesses: witnessRecords,
                    onStalePersonalLineage: stale => {
                      staleSessionIds = stale;
                    },
                  }
                : undefined
            );
            if (!staleSessionIds || staleSessionIds.size === 0) break;
            const stale = staleSessionIds;
            if (staleAttempts >= 1) {
              this.resyncCliViewers();
              break;
            }
            staleAttempts += 1;
            const refreshed = await this.resolveStalePersonalLineages(kiloUserId, stale);
            if (!refreshed) {
              this.resyncCliViewers();
              break;
            }
            const next: typeof prepared = [];
            for (const item of prepared) {
              if (!item.personalLineage || !stale.has(item.frame.sessionId)) {
                next.push(item);
                continue;
              }
              const lineage = refreshed.get(item.frame.sessionId);
              if (!lineage) continue;
              const expectedRoot = item.frame.parentSessionId ?? item.frame.sessionId;
              if (lineage.root !== expectedRoot) continue;
              if (!this.isCurrentCliSender(item.sender, item.frame)) continue;
              next.push({ ...item, personalLineage: lineage });
            }
            prepared = next;
          }
        } catch (error) {
          console.error(
            'Unable to relay live events; viewers must resync',
            error instanceof RelayFrameDeliveryError
              ? { operation: 'relay_frame_delivery', errorClass: errorClass(error.delivery) }
              : dbFailureFields('relay_retirement_fence', error)
          );
          if (relay.generation === generation) this.resyncCliViewers();
        } finally {
          for (const item of batch) item.done.resolve();
        }
      }
    } finally {
      if (this.cliRelay === relay) this.cliRelay = undefined;
    }
  }

  /**
   * A queued frame was admitted while its sender was the current CLI socket. The fence can hold
   * it past that socket's grant or its replacement, so the sender is checked again on release.
   */
  private isCurrentCliSender({ ws, attachment }: CliRelaySender, frame: CliRelayFrame): boolean {
    if (!attachment.grant) return true;
    return (
      this.isLiveGrantSocket(ws, attachment.grant) &&
      this.isCurrentCliSocket(ws, attachment, frame.sessionId, frame.parentSessionId)
    );
  }

  private resyncCliViewers(): void {
    if (this.cliRelay) {
      this.cliRelay.generation++;
      for (const item of this.cliRelay.queue) item.done.resolve();
      this.cliRelay.queue = [];
      this.cliRelay.queueBytes = 0;
    }
    for (const ws of this.ctx.getWebSockets('cli')) {
      for (const sessionId of this.webSubscriptions.keys()) {
        this.sendToCli(ws, { type: 'unsubscribe', sessionId });
      }
    }
    this.webSubscriptions.clear();
    for (const ws of this.activeWebSockets()) {
      if (ws.readyState === WebSocket.OPEN) {
        this.closeSocket(ws, 1012, 'session stream resync required');
      }
    }
  }

  private handleCliEvent(frame: CliRelayFrame, serialized?: string): void {
    const { sessionId, parentSessionId } = frame;
    if (
      this.isSessionDeleted(sessionId) ||
      (parentSessionId && this.isSessionDeleted(parentSessionId))
    )
      return;
    const childSubs = this.webSubscriptions.get(sessionId);
    const parentSubs = parentSessionId ? this.webSubscriptions.get(parentSessionId) : undefined;
    if (!childSubs && !parentSubs) return;

    const merged = new Set<WebSocket>();
    if (childSubs) for (const ws of childSubs) merged.add(ws);
    if (parentSubs) for (const ws of parentSubs) merged.add(ws);
    if (merged.size === 0) return;

    if (serialized !== undefined) {
      for (const ws of merged) {
        const attachment = this.readAttachment(ws);
        if (attachment?.role === 'web' && !this.canSendToWeb(attachment)) continue;
        if (ws.readyState === WebSocket.OPEN) ws.send(serialized);
      }
    } else {
      for (const ws of merged) this.sendToWeb(ws, frame);
    }
  }

  private async handleCliResponse(
    respondingWs: WebSocket,
    id: string,
    result: unknown,
    error: unknown
  ): Promise<void> {
    const respondingAttachment = this.readAttachment(respondingWs);
    let entry = this.pendingCommands.get(id);
    let rehydrated = false;
    // Captured at the first durable read so the catalog-too-large branch
    // does not need a second read (fix: second read can return undefined
    // and abandon terminal processing).
    let rehydratedDurable: PendingCommandEntry | undefined;
    let ownsReservation = false;

    if (!entry) {
      // Synchronously reserve the correlationId before the async durable
      // read so a concurrent duplicate CLI reply cannot also process the
      // same pending durable state after a wake.
      if (this.completedCorrelationIds.has(id)) return;
      this.completedCorrelationIds.add(id);
      ownsReservation = true;

      try {
        let durable = await this.getDurablePendingCommand(id);
        if (!durable || durable.state !== 'pending') {
          this.completedCorrelationIds.delete(id);
          ownsReservation = false;
          return;
        }
        const key = `${PENDING_COMMAND_KEY_PREFIX}${id}`;
        if (durable.expiresAt > Date.now()) {
          if (
            respondingAttachment?.role !== 'cli' ||
            respondingAttachment.connectionId !== durable.targetConnectionId ||
            respondingAttachment.grant?.sid !== durable.targetGrantSid ||
            (respondingAttachment.grant !== undefined &&
              !(await this.canRelayCliResponse(
                respondingWs,
                respondingAttachment,
                durable.sessionId
              )))
          ) {
            this.completedCorrelationIds.delete(id);
            ownsReservation = false;
            return;
          }
          if (respondingAttachment.grant) {
            const latest = this.ctx.storage.kv.get<PendingCommandEntry>(key);
            if (
              latest?.state !== 'pending' ||
              this.pendingCommands.has(id) ||
              latest.targetConnectionId !== durable.targetConnectionId ||
              latest.targetGrantSid !== durable.targetGrantSid ||
              latest.expectedOwnerConnectionId !== durable.expectedOwnerConnectionId ||
              latest.sessionId !== durable.sessionId ||
              latest.command !== durable.command ||
              latest.expiresAt !== durable.expiresAt
            ) {
              this.completedCorrelationIds.delete(id);
              ownsReservation = false;
              return;
            }
            durable = latest;
          }
        }
        rehydratedDurable = durable;

        if (durable.expiresAt <= Date.now()) {
          await this.ctx.storage.put(key, {
            ...durable,
            state: 'done',
            error: COMMAND_EXPIRED_ERROR,
          });
          this.trackDurablePendingCommand(id, durable.expiresAt);
          this.completedCorrelationIds.delete(id);
          ownsReservation = false;
          return;
        }

        const webWs = this.findWebByConnectionId(durable.webConnectionId);
        if (!webWs) {
          // D8 case 2: web socket is gone. Shape the terminal outcome
          // (catalog guard, error normalization) before persisting done
          // so a mutationId retry receives the same shaped outcome as
          // live delivery.
          const shaped = this.shapeCommandError(durable.command, result, error);
          let shapedResult = this.boundDurableResult(shaped.result);
          let shapedError = shaped.error;
          // When the durable result is truncated, a mutationId retry must
          // receive an error — not a false-success truncated marker.
          if (this.isTruncatedResult(shapedResult)) {
            shapedResult = undefined;
            shapedError = shapedError ?? DURABLE_RESULT_TOO_LARGE_ERROR;
          }
          await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, {
            ...durable,
            state: 'done',
            ...(shapedResult !== undefined ? { result: shapedResult } : {}),
            ...(shapedError !== undefined ? { error: shapedError } : {}),
          });
          this.trackDurablePendingCommand(id, durable.expiresAt);
          // Reservation held through the terminal write; clear after success.
          this.completedCorrelationIds.delete(id);
          ownsReservation = false;
          return;
        }

        entry = {
          ws: webWs,
          sessionId: durable.sessionId,
          originalId: durable.originalId,
          command: durable.command,
          expectedOwnerConnectionId: durable.expectedOwnerConnectionId,
          targetConnectionId: durable.targetConnectionId,
          expiresAt: durable.expiresAt,
          targetCliWs: respondingWs,
        };
        rehydrated = true;
        // Reservation held through the rest of handleCliResponse — cleared
        // after terminal storage.put succeeds (catalog guard and normal
        // path) or on any throw.
      } catch (error: unknown) {
        this.completedCorrelationIds.delete(id);
        ownsReservation = false;
        throw error;
      }
    } else if (entry.targetCliWs !== respondingWs) {
      return;
    }

    // All code after acquisition is protected: catalog serialization,
    // boundDurableResult, attachment reads, and storage.put are inside
    // this try block. The finally clears any reservation that survives
    // a throw.
    try {
      if (entry.sessionId && this.isSessionDeleted(entry.sessionId)) return;
      if (!rehydrated) {
        if (
          respondingAttachment?.role === 'cli' &&
          respondingAttachment.grant &&
          (!(await this.canRelayCliResponse(respondingWs, respondingAttachment, entry.sessionId)) ||
            this.pendingCommands.get(id) !== entry)
        )
          return;
      }
      if (CATALOG_DEDUPE_COMMANDS.has(entry.command) && result !== undefined) {
        const serializedResult = JSON.stringify(result);
        const resultBytes = new TextEncoder().encode(serializedResult).byteLength;
        if (resultBytes > MAX_CATALOG_RESULT_BYTES) {
          // For non-rehydrated entries, reserve the correlationId before the
          // durable write so a concurrent CLI reply is fenced.
          if (!rehydrated) {
            // Guard: do not override an already-expired terminal outcome.
            const now = Date.now();
            if (entry.expiresAt <= now) {
              this.pendingCommands.delete(id);
              return;
            }
            this.pendingCommands.delete(id);
            // Reserve the correlationId synchronously so a concurrent CLI
            // reply cannot re-process the same command during the durable
            // write window.
            this.completedCorrelationIds.add(id);
            ownsReservation = true;
          }

          // Persist the terminal outcome durably BEFORE sending any live
          // response.  If storage fails, no live send occurs and reservations
          // are cleaned — the error propagates to waitUntil.
          let catWebConnectionId: string;
          if (rehydrated) {
            // Use the durable entry captured at the top of handleCliResponse.
            // A second getDurablePendingCommand can miss (race), which would
            // abandon terminal processing.
            catWebConnectionId = rehydratedDurable?.webConnectionId ?? 'unknown';
          } else {
            const entryWebAttachment = this.readAttachment(entry.ws);
            catWebConnectionId =
              entryWebAttachment?.role === 'web' ? entryWebAttachment.connectionId : 'unknown';
          }
          try {
            await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, {
              sessionId: entry.sessionId,
              originalId: entry.originalId,
              command: entry.command,
              expectedOwnerConnectionId: entry.expectedOwnerConnectionId,
              targetConnectionId: entry.targetConnectionId,
              expiresAt: entry.expiresAt,
              webConnectionId: catWebConnectionId,
              state: 'done',
              error: CATALOG_TOO_LARGE_ERROR,
            } satisfies PendingCommandEntry);
            this.trackDurablePendingCommand(id, entry.expiresAt);
          } catch (_error: unknown) {
            this.completedCorrelationIds.delete(id);
            ownsReservation = false;
            // Re-throw to the surrounding waitUntil catch so the task
            // failure is logged and never left unhandled.
            throw _error;
          }

          // Durable write succeeded — clear the marker.  The durable 'done'
          // state now guards against duplicate delivery.
          this.completedCorrelationIds.delete(id);
          ownsReservation = false;
          if (
            respondingAttachment?.role === 'cli' &&
            respondingAttachment.grant &&
            !this.isCurrentCliSocket(respondingWs, respondingAttachment, entry.sessionId)
          )
            return;

          if (!rehydrated) {
            this.sendToWeb(entry.ws, {
              type: 'response',
              id: entry.originalId,
              error: CATALOG_TOO_LARGE_ERROR,
            });
          } else {
            const targetWeb = this.findWebByConnectionId(catWebConnectionId);
            if (targetWeb) {
              this.sendToWeb(targetWeb, {
                type: 'response',
                id: entry.originalId,
                error: CATALOG_TOO_LARGE_ERROR,
              });
            }
          }
          return;
        }
      }

      const terminalError = mapCommandError(entry.command, error);

      // Write the terminal outcome durably BEFORE any live response.
      // If storage.put fails, the error propagates to the waitUntil boundary
      // — reservation markers are cleaned and no live send has occurred.
      //
      // Guard: a live entry that has already expired must not override the
      // terminal outcome set by expirePendingCommands. Drop silently.
      if (!rehydrated) {
        const now = Date.now();
        if (entry.expiresAt <= now) {
          this.pendingCommands.delete(id);
          return;
        }
        this.pendingCommands.delete(id);
        // Reserve the correlationId synchronously so a concurrent CLI
        // reply cannot re-process the same command during the durable
        // write window.
        this.completedCorrelationIds.add(id);
        ownsReservation = true;
      }

      // boundDurableResult, attachment reads, and storage.put are inside this
      // try block so any throw (e.g. JSON.stringify on oversized results)
      // is caught by the outer finally, which clears the reservation.
      let durableResult: unknown;
      let webConnectionId: string;
      try {
        durableResult = this.boundDurableResult(result);
        // When the durable result is truncated, a mutationId retry must
        // receive an error — not a false-success truncated marker. The live
        // response still carries the original full result via the `result`
        // variable (not `durableResult`).
        let durableError = terminalError;
        if (this.isTruncatedResult(durableResult)) {
          durableResult = undefined;
          durableError = durableError ?? DURABLE_RESULT_TOO_LARGE_ERROR;
        }
        const entryWebAttachment = this.readAttachment(entry.ws);
        webConnectionId = rehydrated
          ? (rehydratedDurable?.webConnectionId ?? 'unknown')
          : entryWebAttachment?.role === 'web'
            ? entryWebAttachment.connectionId
            : 'unknown';

        await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, {
          sessionId: entry.sessionId,
          originalId: entry.originalId,
          command: entry.command,
          expectedOwnerConnectionId: entry.expectedOwnerConnectionId,
          targetConnectionId: entry.targetConnectionId,
          expiresAt: entry.expiresAt,
          webConnectionId: webConnectionId ?? 'unknown',
          state: 'done',
          ...(durableResult !== undefined ? { result: durableResult } : {}),
          ...(durableError !== undefined ? { error: durableError } : {}),
        } satisfies PendingCommandEntry);
        this.trackDurablePendingCommand(id, entry.expiresAt);
      } catch (_error: unknown) {
        // Clean the synchronous reservation on storage failure — the error
        // propagates to waitUntil; no live send has occurred.
        this.completedCorrelationIds.delete(id);
        ownsReservation = false;
        // Re-throw to the surrounding waitUntil catch so the task
        // failure is logged and never left unhandled.
        throw _error;
      }

      // Durable write succeeded. Clear the in-memory marker on both paths:
      // the durable 'done' state replaces it as the dedupe guard.
      this.completedCorrelationIds.delete(id);
      ownsReservation = false;
      if (
        respondingAttachment?.role === 'cli' &&
        respondingAttachment.grant &&
        !this.isCurrentCliSocket(respondingWs, respondingAttachment, entry.sessionId)
      )
        return;

      if (!rehydrated) {
        this.sendToWeb(entry.ws, {
          type: 'response',
          id: entry.originalId,
          ...(result !== undefined ? { result } : {}),
          ...(terminalError !== undefined ? { error: terminalError } : {}),
        });
      } else {
        const targetWebWs = this.findWebByConnectionId(webConnectionId ?? 'unknown');
        if (targetWebWs) {
          this.sendToWeb(targetWebWs, {
            type: 'response',
            id: entry.originalId,
            ...(result !== undefined ? { result } : {}),
            ...(terminalError !== undefined ? { error: terminalError } : {}),
          });
        }
      }
    } finally {
      if (ownsReservation) {
        this.completedCorrelationIds.delete(id);
      }
    }
  }

  private async handleWebMessage(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'web' },
    parsed: unknown
  ): Promise<void> {
    const result = WebOutboundMessageSchema.safeParse(parsed);
    if (!result.success) {
      console.warn('Invalid web message', {
        connectionId: attachment.connectionId,
        errors: result.error.issues.map(i => i.message),
      });
      return;
    }
    const msg = result.data;
    if (attachment.grant) {
      const grant = attachment.grant;
      await this.recheckWebGrant(ws, grant);
      const current = this.currentWebGrant(ws, grant);
      if (!current || !this.canSendToWeb(current)) return;
      attachment = current;
    }

    switch (msg.type) {
      case 'subscribe':
        await this.handleWebSubscribe(ws, attachment, msg.sessionId);
        break;
      case 'unsubscribe':
        this.handleWebUnsubscribe(ws, attachment, msg.sessionId);
        break;
      case 'command':
        await this.handleWebCommand(ws, attachment, msg);
        break;
      case 'ping':
        this.sendToWeb(ws, { type: 'pong', nonce: msg.nonce });
        break;
    }
  }

  private async handleWebSubscribe(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'web' },
    sessionId: string
  ): Promise<void> {
    // A socket that already holds this subscription keeps it: the stored entry
    // is the answer, and the access recheck, session-list send and CLI forward
    // below run once per subscription. An unsubscribe clears both entries, so
    // the next subscribe resolves access.
    if (
      this.webSubscriptions.get(sessionId)?.has(ws) &&
      attachment.subscribedSessions.includes(sessionId)
    ) {
      return;
    }

    // Recheck current membership before subscribing: a removed member must not
    // receive events from an org session they no longer have access to.
    const kiloUserId = attachment.kiloUserId;
    if (!kiloUserId) {
      return;
    }
    const accessible = await resolveAccessibleKiloSession(this.env, {
      kiloUserId,
      kiloSessionId: sessionId,
    });
    if (!accessible) return;
    if (
      (await checkLegacyOrganizationSso({
        connectionString: this.env.HYPERDRIVE?.connectionString,
        kiloUserId,
        organizationId: accessible.organizationId,
        ...webAttachmentSsoContext(attachment),
      })) !== 'admitted'
    ) {
      return;
    }
    if (attachment.grant) {
      const grant = attachment.grant;
      await this.recheckWebGrant(ws, grant);
      const current = this.currentWebGrant(ws, grant);
      if (!current || !this.canSendToWeb(current)) return;
      attachment = current;
    }
    if (ws.readyState !== WebSocket.OPEN || this.isSessionDeleted(sessionId)) {
      return;
    }

    let subs = this.webSubscriptions.get(sessionId);
    if (!subs) {
      subs = new Set();
      this.webSubscriptions.set(sessionId, subs);
    }
    subs.add(ws);

    if (!attachment.subscribedSessions.includes(sessionId)) {
      attachment.subscribedSessions.push(sessionId);
      ws.serializeAttachment(attachment);
    }

    this.sendToWeb(ws, {
      type: 'system',
      event: 'sessions.list',
      data: { sessions: this.aggregateSessions() },
    });

    // Tell the owning CLI to start forwarding events for this session.
    // If we know the owner (from heartbeats), send to that CLI only.
    // Otherwise broadcast to all connected CLIs — the session may be idle
    // so it wasn't reported in the most recent heartbeat.
    const cliWs = this.findCliForSession(sessionId);
    if (cliWs) {
      this.sendToCli(cliWs, { type: 'subscribe', sessionId });
    } else {
      for (const ws of this.ctx.getWebSockets('cli')) {
        this.sendToCli(ws, { type: 'subscribe', sessionId });
      }
    }
  }

  private handleWebUnsubscribe(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'web' },
    sessionId: string
  ): void {
    const subs = this.webSubscriptions.get(sessionId);
    if (subs) {
      subs.delete(ws);

      if (subs.size === 0) {
        this.webSubscriptions.delete(sessionId);
        const cliWs = this.findCliForSession(sessionId);
        if (cliWs) {
          this.sendToCli(cliWs, { type: 'unsubscribe', sessionId });
        }
      }
    }

    const idx = attachment.subscribedSessions.indexOf(sessionId);
    if (idx !== -1) {
      attachment.subscribedSessions.splice(idx, 1);
      ws.serializeAttachment(attachment);
    }
  }

  private async handleWebCommand(
    ws: WebSocket,
    attachment: WSAttachment & { role: 'web' },
    msg: {
      id: string;
      command: string;
      sessionId?: string;
      connectionId?: string;
      data?: unknown;
      mutationId?: string;
    }
  ): Promise<void> {
    const now = Date.now();
    this.expirePendingCommands(now);

    // Reject anything outside the viewer command allowlist before we touch
    // ownership, allocate a pending slot, or forward to the CLI.
    if (attachment.replaced === 'subscription' || !ALLOWED_VIEWER_COMMANDS.has(msg.command)) {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: COMMAND_NOT_ALLOWED_ERROR,
      });
      return;
    }

    if (
      msg.command === 'exit_cli' &&
      (!msg.sessionId ||
        typeof msg.data !== 'object' ||
        msg.data === null ||
        Array.isArray(msg.data) ||
        Object.keys(msg.data).length !== 1 ||
        !Object.hasOwn(msg.data, 'protocolVersion') ||
        Reflect.get(msg.data, 'protocolVersion') !== 1)
    ) {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: INVALID_COMMAND_ERROR,
      });
      return;
    }

    // A create may name an organization, and that claim reaches the CLI. Accept
    // it only when the acting user can act for that organization: for a
    // session-scoped create that is the resolved session's own organization,
    // and for a connection-scoped create it is any organization the read paths
    // grant, which includes a child organization reached through a parent role.
    //
    // This decides whether the create runs, not what the session records. The
    // recorded organization is set by the ingest metadata write, which keeps its
    // own rule, so accepting a scope here never widens the attribution.
    const orgClaim = readCreateSessionOrgClaim(msg);
    if (orgClaim.kind === 'invalid') {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: INVALID_COMMAND_ERROR,
      });
      return;
    }

    const sessionResolution = resolveWebCommandSessionId(msg);
    if (sessionResolution.kind === 'invalid') {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: INVALID_COMMAND_ERROR,
      });
      return;
    }

    const targetSessionId =
      sessionResolution.kind === 'session' ? sessionResolution.sessionId : undefined;
    const resolvedMsg =
      targetSessionId !== undefined && msg.sessionId !== targetSessionId
        ? { ...msg, sessionId: targetSessionId }
        : msg;

    // Command-time access recheck: a removed member must not forward a command
    // to a session they no longer have access to. Only connection-scoped
    // commands without any envelope or payload session ID skip this check.
    let accessibleSession: AccessibleKiloSession | null = null;
    if (targetSessionId !== undefined) {
      const kiloUserId = attachment.kiloUserId;
      if (!kiloUserId) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: SESSION_ACCESS_DENIED_ERROR,
        });
        return;
      }
      accessibleSession = await resolveAccessibleKiloSession(this.env, {
        kiloUserId,
        kiloSessionId: targetSessionId,
      });
      if (!accessibleSession) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: SESSION_ACCESS_DENIED_ERROR,
        });
        return;
      }
      if (
        (await checkLegacyOrganizationSso({
          connectionString: this.env.HYPERDRIVE?.connectionString,
          kiloUserId,
          organizationId: accessibleSession.organizationId,
          ...webAttachmentSsoContext(attachment),
        })) !== 'admitted'
      ) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: SESSION_ACCESS_DENIED_ERROR,
        });
        return;
      }
    }

    if (orgClaim.kind === 'organization') {
      const kiloUserId = attachment.kiloUserId;
      const organizationId = orgClaim.organizationId;
      let allowed = false;
      if (kiloUserId !== undefined && UUID_RE.test(organizationId)) {
        if (accessibleSession !== null) {
          allowed = accessibleSession.organizationId === organizationId;
        } else if (attachment.legacyInteractive === true || attachment.grant !== undefined) {
          try {
            const access = await readInteractiveOrganizationAccess(
              getWorkerDb(this.env.HYPERDRIVE.connectionString, {
                statement_timeout: 2_000,
              }),
              {
                kiloUserId,
                organizationId,
                ...webAttachmentInteractiveSsoProof(attachment),
              }
            );
            allowed = access === 'admitted';
          } catch {
            allowed = false;
          }
        } else {
          allowed = await hasEffectiveOrganizationAccess(
            getWorkerDb(this.env.HYPERDRIVE.connectionString),
            { kiloUserId, organizationId }
          );
        }
      }
      if (!allowed) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: ORGANIZATION_ACCESS_DENIED_ERROR,
        });
        return;
      }
    }

    let targetCli: WebSocket | undefined;

    if (resolvedMsg.sessionId && resolvedMsg.connectionId) {
      const sessionId = resolvedMsg.sessionId;
      const connectionId = resolvedMsg.connectionId;
      // Viewers send both fields, so a shed row arrives here with no owner at
      // all. Wait for the heartbeat that restores it before reporting a change;
      // a different owner is still rejected at once.
      if (!this.sessionOwners.has(sessionId)) {
        await this.waitForTrimmedOwner(sessionId, connectionId);
      }
      targetCli = this.findCliByConnectionId(connectionId);
      if (this.sessionOwners.get(sessionId) !== connectionId || !targetCli) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: SESSION_OWNER_CHANGED_ERROR,
        });
        return;
      }
    } else if (resolvedMsg.connectionId) {
      targetCli = this.findCliByConnectionId(resolvedMsg.connectionId);
    } else if (resolvedMsg.sessionId) {
      targetCli = this.findCliForSession(resolvedMsg.sessionId);
      if (!targetCli) {
        const sessionId = resolvedMsg.sessionId;
        if (await this.waitForTrimmedOwner(sessionId)) {
          targetCli = this.findCliForSession(sessionId);
        }
      }
    } else {
      const cliSockets = this.ctx.getWebSockets('cli');
      targetCli = cliSockets[0];
    }

    if (!targetCli) {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: SESSION_OWNER_NOT_FOUND_ERROR,
      });
      return;
    }

    const targetAttachment = this.readAttachment(targetCli);
    if (targetAttachment?.role !== 'cli') return;
    if (
      targetAttachment.grant?.personal &&
      (orgClaim.kind === 'organization' ||
        (accessibleSession !== null && accessibleSession.organizationId !== null))
    ) {
      this.sendToWeb(ws, { type: 'response', id: msg.id, error: ORGANIZATION_ACCESS_DENIED_ERROR });
      return;
    }
    const expectedOwnerConnectionId =
      resolvedMsg.sessionId && resolvedMsg.connectionId ? resolvedMsg.connectionId : undefined;
    const targetConnectionId = targetAttachment.connectionId;

    const webAttachment = this.readAttachment(ws);
    const webConnectionId =
      webAttachment?.role === 'web' && webAttachment.connectionId
        ? webAttachment.connectionId
        : 'unknown';

    if (
      !msg.mutationId &&
      CATALOG_DEDUPE_COMMANDS.has(msg.command) &&
      [...this.pendingCommands.values()].some(
        entry =>
          entry.ws === ws &&
          entry.command === msg.command &&
          entry.sessionId === resolvedMsg.sessionId &&
          entry.targetConnectionId === targetConnectionId
      )
    ) {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: CATALOG_REQUEST_PENDING_ERROR,
      });
      return;
    }

    // D8 mutationId dedupe: synchronous reservation prevents concurrent
    // same-ID dispatch across the async storage read below.
    if (msg.mutationId) {
      const mutationId = msg.mutationId;
      // Reject oversized mutation IDs before they become unsafe storage keys.
      if (mutationId.length > MAX_MUTATION_ID_LENGTH) {
        this.sendToWeb(ws, {
          type: 'response',
          id: msg.id,
          error: MUTATION_ID_TOO_LONG_ERROR,
        });
        return;
      }
      // Atomic reservation: check and set synchronously before any await.
      if (this.inflightMutations.has(mutationId)) {
        if (CATALOG_DEDUPE_COMMANDS.has(msg.command)) {
          this.sendToWeb(ws, {
            type: 'response',
            id: msg.id,
            error: CATALOG_REQUEST_PENDING_ERROR,
          });
        } else {
          this.sendToWeb(ws, {
            type: 'response',
            id: msg.id,
            error: {
              source: 'relay',
              code: 'COMMAND_ALREADY_PENDING',
              message: 'Command is already in flight',
            },
          });
        }
        return;
      }
      this.inflightMutations.add(mutationId);

      const capturedTargetCli = targetCli;
      this.ctx.waitUntil(
        (async () => {
          try {
            const durable = await this.getDurablePendingCommand(mutationId);
            if (!durable) {
              const durableCount = await this.countDurablePendingCommands(
                UserConnectionDO.MAX_PENDING_COMMANDS
              );
              const total = this.pendingCommands.size + durableCount;
              if (total >= UserConnectionDO.MAX_PENDING_COMMANDS) {
                this.sendToWeb(ws, {
                  type: 'response',
                  id: msg.id,
                  error: PENDING_COMMAND_LIMIT_ERROR,
                });
                return;
              }
              await this.dispatchDurableWebCommand(
                ws,
                resolvedMsg,
                capturedTargetCli,
                targetConnectionId,
                expectedOwnerConnectionId,
                webConnectionId,
                now,
                attachment.grant
              );
              return;
            }

            if (durable.state === 'done') {
              await this.updateDurablePendingCommandOriginalId(mutationId, msg.id);
              this.sendToWeb(ws, {
                type: 'response',
                id: msg.id,
                ...(durable.result !== undefined ? { result: durable.result } : {}),
                ...(durable.error !== undefined ? { error: durable.error } : {}),
              });
              return;
            }

            if (CATALOG_DEDUPE_COMMANDS.has(msg.command)) {
              this.sendToWeb(ws, {
                type: 'response',
                id: msg.id,
                error: CATALOG_REQUEST_PENDING_ERROR,
              });
            } else {
              this.sendToWeb(ws, {
                type: 'response',
                id: msg.id,
                error: {
                  source: 'relay',
                  code: 'COMMAND_ALREADY_PENDING',
                  message: 'Command is already in flight',
                },
              });
            }
          } finally {
            this.inflightMutations.delete(mutationId);
          }
        })()
      );
      return;
    }

    if (this.pendingCommands.size >= UserConnectionDO.MAX_PENDING_COMMANDS) {
      this.sendToWeb(ws, {
        type: 'response',
        id: msg.id,
        error: PENDING_COMMAND_LIMIT_ERROR,
      });
      return;
    }

    this.dispatchWebCommandSync(
      ws,
      resolvedMsg,
      targetCli,
      targetConnectionId,
      expectedOwnerConnectionId,
      webConnectionId,
      now,
      attachment.grant
    );
  }

  /**
   * Common dispatch: persist the durable entry before forwarding the command.
   */
  private async dispatchDurableWebCommand(
    ws: WebSocket,
    msg: {
      id: string;
      command: string;
      sessionId?: string;
      connectionId?: string;
      data?: unknown;
      mutationId?: string;
    },
    targetCli: WebSocket,
    targetConnectionId: string,
    expectedOwnerConnectionId: string | undefined,
    webConnectionId: string,
    now: number,
    grant: LiveGrant | undefined
  ): Promise<void> {
    if (msg.sessionId && this.isSessionDeleted(msg.sessionId)) return;
    const correlationId = msg.mutationId ?? crypto.randomUUID();
    const pendingCommandKey = `${PENDING_COMMAND_KEY_PREFIX}${correlationId}`;
    const expiresAt = now + UserConnectionDO.PENDING_COMMAND_TTL_MS;
    this.pendingCommands.set(correlationId, {
      ws,
      sessionId: msg.sessionId,
      originalId: msg.id,
      command: msg.command,
      expectedOwnerConnectionId,
      targetConnectionId,
      expiresAt,
      targetCliWs: targetCli,
    });
    await this.ctx.storage.put(pendingCommandKey, {
      sessionId: msg.sessionId,
      originalId: msg.id,
      command: msg.command,
      expectedOwnerConnectionId,
      targetConnectionId,
      ...this.commandGrantBinding(targetCli),
      expiresAt,
      webConnectionId,
      state: 'pending' as const,
    } satisfies PendingCommandEntry);
    this.durablePendingCommandExpiresAt.set(correlationId, expiresAt);
    if (grant) await this.recheckWebGrant(ws, grant);
    if (msg.sessionId && this.isSessionDeleted(msg.sessionId)) {
      this.dropUnsentWebCommand(correlationId, pendingCommandKey);
      return;
    }
    if (grant) {
      const current = this.currentWebGrant(ws, grant);
      if (!current || !this.canSendToWeb(current)) {
        this.cancelUnsentWebCommand(correlationId, pendingCommandKey);
        return;
      }
      if (!this.pendingCommands.has(correlationId)) return;
    }
    this.scheduleNextAlarm(now);
    this.scheduleDurablePendingAlarm();

    this.sendToCli(targetCli, {
      type: 'command',
      id: correlationId,
      command: msg.command,
      data: msg.data,
      ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
      ...(msg.mutationId ? { mutationId: msg.mutationId } : {}),
    });
  }

  private dispatchWebCommandSync(
    ws: WebSocket,
    msg: {
      id: string;
      command: string;
      sessionId?: string;
      connectionId?: string;
      data?: unknown;
      mutationId?: string;
    },
    targetCli: WebSocket,
    targetConnectionId: string,
    expectedOwnerConnectionId: string | undefined,
    webConnectionId: string,
    now: number,
    grant: LiveGrant | undefined
  ): void {
    if (msg.sessionId && this.isSessionDeleted(msg.sessionId)) return;
    const correlationId = crypto.randomUUID();
    const pendingCommandKey = `${PENDING_COMMAND_KEY_PREFIX}${correlationId}`;
    const expiresAt = now + UserConnectionDO.PENDING_COMMAND_TTL_MS;
    this.pendingCommands.set(correlationId, {
      ws,
      sessionId: msg.sessionId,
      originalId: msg.id,
      command: msg.command,
      expectedOwnerConnectionId,
      targetConnectionId,
      expiresAt,
      targetCliWs: targetCli,
    });
    this.pendingInitialCommandWrites.add(correlationId);
    this.ctx.waitUntil(
      this.ctx.storage
        .put(pendingCommandKey, {
          sessionId: msg.sessionId,
          originalId: msg.id,
          command: msg.command,
          expectedOwnerConnectionId,
          targetConnectionId,
          ...this.commandGrantBinding(targetCli),
          expiresAt,
          webConnectionId,
          state: 'pending' as const,
        } satisfies PendingCommandEntry)
        .then(async () => {
          this.durablePendingCommandExpiresAt.set(correlationId, expiresAt);
          if (grant) await this.recheckWebGrant(ws, grant);
          if (msg.sessionId && this.isSessionDeleted(msg.sessionId)) {
            this.dropUnsentWebCommand(correlationId, pendingCommandKey);
            return;
          }
          if (grant) {
            const current = this.currentWebGrant(ws, grant);
            if (!current || !this.canSendToWeb(current)) {
              this.cancelUnsentWebCommand(correlationId, pendingCommandKey);
              return;
            }
          }
          const terminalEntry = this.terminalDuringInitialWrite.get(correlationId);
          if (terminalEntry) {
            await this.ctx.storage.put(pendingCommandKey, terminalEntry);
            this.completedCorrelationIds.delete(correlationId);
            this.terminalDuringInitialWrite.delete(correlationId);
            return;
          }
          if (grant && !this.pendingCommands.has(correlationId)) return;
          this.scheduleNextAlarm(now);
          this.scheduleDurablePendingAlarm();
          this.sendToCli(targetCli, {
            type: 'command',
            id: correlationId,
            command: msg.command,
            data: msg.data,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
          });
        })
        .catch((error: unknown) => {
          // The initial durable write failed: the command was never forwarded to
          // the CLI. Clean any terminal stash and its reservation marker so they
          // do not leak until DO eviction.
          this.terminalDuringInitialWrite.delete(correlationId);
          this.completedCorrelationIds.delete(correlationId);
          console.error('Failed to persist durable pending command before forwarding', {
            correlationId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.pendingInitialCommandWrites.delete(correlationId);
          if (!this.terminalDuringInitialWrite.has(correlationId)) {
            // Only clear the reservation marker when the entry is still tracked
            // in-memory. If expirePendingCommands already removed it and set
            // the marker, the async sweep owns cleanup and we must not clear it
            // here (otherwise a concurrent finishDurablePendingCommands could
            // double-deliver).
            if (this.pendingCommands.has(correlationId)) {
              this.completedCorrelationIds.delete(correlationId);
            }
          }
        })
    );
  }

  private dropUnsentWebCommand(correlationId: string, key: string): void {
    this.pendingCommands.delete(correlationId);
    this.terminalDuringInitialWrite.delete(correlationId);
    this.forgetDurablePendingCommand(correlationId);
    this.ctx.storage.kv.delete(key);
  }

  private cancelUnsentWebCommand(correlationId: string, key: string): void {
    this.pendingCommands.delete(correlationId);
    const terminal = this.terminalDuringInitialWrite.get(correlationId);
    if (terminal) {
      this.ctx.storage.kv.put(key, terminal);
      this.terminalDuringInitialWrite.delete(correlationId);
      this.completedCorrelationIds.delete(correlationId);
      this.pendingCommandTimeoutDelivered.delete(correlationId);
      this.durablePendingCommandRetryAt.delete(correlationId);
      return;
    }
    if (
      !this.completedCorrelationIds.has(correlationId) &&
      this.ctx.storage.kv.get<PendingCommandEntry>(key)?.state === 'pending'
    ) {
      this.ctx.storage.kv.delete(key);
      this.forgetDurablePendingCommand(correlationId);
    }
  }

  private async handleCliDisconnect(
    disconnectedWs: WebSocket,
    attachment: WSAttachment & { role: 'cli' }
  ): Promise<void> {
    const { connectionId } = attachment;

    // If the index already names a different socket for this connection id, this
    // is a stale close from a reconnect — the replacement socket is active and
    // owns the sessions, so it must keep its entry.
    const current = this.liveCliSockets.get(connectionId);
    const replaced = current !== undefined && current.ws !== disconnectedWs;

    // Fail pending commands that targeted this specific socket.
    // Await so the durable terminal entries are persisted before we proceed
    // to broadcast cli.disconnected. Failed first writes retry in waitUntil.
    await this.failPendingCommandsForSocket(disconnectedWs, !replaced);

    // A reconnect can attach while the terminal writes are awaited and register
    // a replacement under the same connection id. This close no longer owns it,
    // so it must keep the entry and the replacement's live state.
    const replacement = this.liveCliSockets.get(connectionId);
    if (replaced || (replacement !== undefined && replacement.ws !== disconnectedWs)) {
      console.log('Stale CLI socket closed (already replaced)', {
        connectionId,
      });
      return;
    }

    this.liveCliSockets.delete(connectionId);

    const sessions = this.connectionSessions.get(connectionId) ?? [];
    // A row the heartbeat cap cut is still advertised by the CLI, so it is not
    // in `connectionSessions`; scan the ownership map so its entry is released
    // with the socket and its attention is deferred with the other owned rows.
    const ownedSessions = new Set<string>();
    for (const [sessionId, owner] of this.sessionOwners) {
      if (owner !== connectionId) continue;
      ownedSessions.add(sessionId);
      this.sessionOwners.delete(sessionId);
    }
    this.deleteConnectionSessions(connectionId);
    this.connectionProtocolVersion.delete(connectionId);
    this.connectionCapabilities.delete(connectionId);
    this.lastHeartbeatAt.delete(connectionId);
    this.trimReport.delete(connectionId);
    this.heartbeatTrimReport.delete(connectionId);

    console.log('CLI socket disconnected', {
      connectionId,
      droppedSessions: ownedSessions.size,
      remainingCliSockets: this.ctx.getWebSockets('cli').length,
    });

    // Leave webSubscriptions intact — a reconnecting CLI can resume

    // Hold each owned session's stored attention for the CLI's absence window
    // instead of clearing it now: a socket close can be our own link dropping
    // (a session-ingest restart, a drain, a network blip) rather than the CLI
    // going away, and an immediate clear would throw away a raise the user can
    // still answer once the CLI is back. `alarm()` applies the clear if no live
    // CLI re-owns the session within the window.
    // kiloUserId comes from the CLI attachment (authenticated /user/cli route);
    // without it we cannot safely target rows and must no-op.
    await this.deferOwnedSessionAttentionReset(attachment.kiloUserId, ownedSessions, connectionId);

    const rootSessionIds = sessions
      .filter(session => !session.parentSessionId && ownedSessions.has(session.id))
      .map(session => session.id);
    if (attachment.kiloUserId && rootSessionIds.length > 0) {
      // A subagent raise carries `permission` on the child row and is only
      // hoisted onto its root for display, so the scope the Approve control
      // moves in is the root's. Name the owning root: an id outside
      // `cliSessionIds` is unknown to the server's batch query, which resolves
      // it to the personal scope and leaves the org scope whose permission
      // cleared stuck behind the delivery window.
      const permissionRootIds = new Set(
        sessions
          .filter(session => ownedSessions.has(session.id) && session.status === 'permission')
          .map(session => session.parentSessionId ?? session.id)
      );
      this.ctx.waitUntil(
        refreshGlanceableSessions(this.env, {
          userId: attachment.kiloUserId,
          cliSessionIds: rootSessionIds,
          // A disconnecting CLI leaves the live aggregate, so the snapshot the
          // locked surfaces build no longer carries its permission: the Approve
          // control clears on the shorter approval interval. The attention reset
          // above does not write the stored status — it holds the clear for the
          // CLI absence window — so this hint covers the aggregate drop, and
          // `resetAttentionStatusOnCliDisconnect` names the session on the same
          // path for a session that stays snapshot-visible (a cloud agent merged
          // from Postgres, not the live list). Only the scopes whose roots moved
          // are named: this batch aggregates every connection, so a
          // request-level flag would name scopes with no approval move.
          approvalChangedSessionIds: rootSessionIds.filter(id => permissionRootIds.has(id)),
        })
      );
    }

    this.broadcastToWeb({
      type: 'system',
      event: 'cli.disconnected',
      data: { connectionId },
    });
  }

  /**
   * Hold the stored attention of the sessions this connection owned for the
   * CLI's absence window. The clear itself happens in `alarm()` once the window
   * elapses with no live CLI owning the session, and is dropped again by
   * `cancelPendingAttentionReset` when a CLI re-owns it, so a link that drops
   * under a live CLI never discards the raise it is waiting on.
   *
   * Identity: attachment `kiloUserId` only — never guess from DO name.
   */
  private async deferOwnedSessionAttentionReset(
    kiloUserId: string | undefined,
    ownedSessions: ReadonlySet<string>,
    connectionId: string
  ): Promise<void> {
    if (ownedSessions.size === 0) return;

    if (!kiloUserId) {
      console.warn(
        'Skipping attention status reset on CLI disconnect: missing kiloUserId on attachment',
        { ownedSessionCount: ownedSessions.size }
      );
      return;
    }

    const dueAt = Date.now() + UserConnectionDO.CLI_ABSENCE_ATTENTION_RESET_MS;
    const results = await Promise.allSettled(
      [...ownedSessions].map(async sessionId => {
        await this.ctx.storage.put(`${ATTENTION_RESET_KEY_PREFIX}${sessionId}`, {
          kiloUserId,
          dueAt,
          connectionId,
        } satisfies PendingAttentionResetEntry);
        this.pendingAttentionResetAt.set(sessionId, dueAt);
      })
    );

    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Failed to hold attention status for the CLI absence window', {
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    }

    this.scheduleNextAlarm(Date.now());
  }

  /** Drop a held clear once a live CLI owns the session again. */
  private cancelPendingAttentionReset(sessionId: string): void {
    // Delete the durable entry unconditionally. After an eviction the in-memory
    // mirror is empty until `scheduleNextAlarm`'s asynchronous KV re-list lands;
    // an early return when the mirror has no entry would leave the KV hold in
    // place, and that re-list could repopulate and re-arm it. KV is the source
    // of truth (`firePendingAttentionResets` re-lists it), so removing it here
    // is what actually cancels the clear. A missing entry is a no-op.
    this.pendingAttentionResetAt.delete(sessionId);
    this.ctx.waitUntil(
      this.ctx.storage
        .delete(`${ATTENTION_RESET_KEY_PREFIX}${sessionId}`)
        .catch((error: unknown) => {
          console.error('Failed to cancel the held attention reset', {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
    );
  }

  /**
   * Apply the held attention clears once their absence window has elapsed, at
   * most `ALARM_ATTENTION_RESET_BATCH_LIMIT` per tick. An entry is dropped
   * without a write when a live CLI owns the session (the CLI came back), and
   * re-armed briefly when the delegate write fails so a transient error cannot
   * strand a raise in needs-input. The batch comes from the dueAt mirror, so the
   * tick never lists the prefix and bounds both the socket-ownership checks and
   * the delegate writes; due holds are selected first, and the rest stay durable.
   */
  private async firePendingAttentionResets(now: number): Promise<void> {
    const sessionIds = this.takeAttentionResetBatch(now);
    if (sessionIds.length === 0) return;
    // A failed read escapes to `runAlarmPhase`, which records the phase and
    // still lets the later phases run and the alarm re-arm.
    const pending = await this.readPendingAttentionResetEntries(sessionIds);

    for (const sessionId of sessionIds) {
      const key = `${ATTENTION_RESET_KEY_PREFIX}${sessionId}`;
      const entry = pending.get(key);
      if (!entry || typeof entry.dueAt !== 'number') {
        // The mirror outlived the durable entry (or holds a corrupt one): drop
        // it so it is not reselected on every tick.
        this.pendingAttentionResetAt.delete(sessionId);
        continue;
      }

      if (this.hasActiveCliSession(sessionId)) {
        // The CLI is back with this session: keep the raise it still waits on.
        this.pendingAttentionResetAt.delete(sessionId);
        await this.ctx.storage.delete(key);
        continue;
      }

      if (entry.dueAt > now) {
        this.pendingAttentionResetAt.set(sessionId, entry.dueAt);
        continue;
      }

      try {
        const stub = getSessionIngestDO(this.env, { kiloUserId: entry.kiloUserId, sessionId });
        await stub.resetAttentionStatusOnCliDisconnect(entry.kiloUserId, sessionId);
        await this.ctx.storage.delete(key);
        this.pendingAttentionResetAt.delete(sessionId);
      } catch (error: unknown) {
        const dueAt = now + UserConnectionDO.ATTENTION_RESET_RETRY_BACKOFF_MS;
        await this.ctx.storage.put(key, { ...entry, dueAt });
        // Re-insert so a failed clear yields its slot: without this a tick that
        // outlasts the backoff reselects the same leading batch, and later
        // clears never run while the delegate keeps failing.
        this.pendingAttentionResetAt.delete(sessionId);
        this.pendingAttentionResetAt.set(sessionId, dueAt);
        console.error('Failed to reset attention status after the CLI absence window', {
          dueAt,
          errorClass: errorClass(error),
        });
      }
    }
  }

  /**
   * One tick's held resets: every due hold first, then the not-yet-due holds that
   * fill the remaining slots, so a reconnect can still cancel its clear before
   * the window elapses. A due hold is never left behind a not-yet-due one.
   */
  private takeAttentionResetBatch(now: number): string[] {
    const batch: string[] = [];
    for (const [sessionId, dueAt] of this.pendingAttentionResetAt) {
      if (dueAt > now) continue;
      batch.push(sessionId);
      if (batch.length >= ALARM_ATTENTION_RESET_BATCH_LIMIT) return batch;
    }
    for (const [sessionId, dueAt] of this.pendingAttentionResetAt) {
      if (dueAt <= now) continue;
      batch.push(sessionId);
      if (batch.length >= ALARM_ATTENTION_RESET_BATCH_LIMIT) break;
    }
    return batch;
  }

  /** Read the selected durable entries in storage `get` sized chunks. */
  private async readPendingAttentionResetEntries(
    sessionIds: readonly string[]
  ): Promise<Map<string, PendingAttentionResetEntry>> {
    const entries = new Map<string, PendingAttentionResetEntry>();
    for (let start = 0; start < sessionIds.length; start += STORAGE_READ_KEYS_PER_CALL) {
      const keys = sessionIds
        .slice(start, start + STORAGE_READ_KEYS_PER_CALL)
        .map(sessionId => `${ATTENTION_RESET_KEY_PREFIX}${sessionId}`);
      const read = await this.ctx.storage.get<PendingAttentionResetEntry>(keys);
      for (const [key, entry] of read) entries.set(key, entry);
    }
    return entries;
  }

  private handleWebDisconnect(ws: WebSocket): void {
    const attachment = this.readAttachment(ws);
    const connectionId = attachment?.role === 'web' ? attachment.connectionId : 'unknown';

    // Remove from all subscription sets
    let droppedSubscriptions = 0;
    for (const [sessionId, subs] of this.webSubscriptions) {
      if (!subs.has(ws)) continue;
      subs.delete(ws);
      droppedSubscriptions++;

      if (subs.size === 0) {
        this.webSubscriptions.delete(sessionId);
        // Tell owning CLI to stop forwarding
        const cliWs = this.findCliForSession(sessionId);
        if (cliWs) {
          this.sendToCli(cliWs, { type: 'unsubscribe', sessionId });
        }
      }
    }

    // Clean up any pending commands from this web socket.
    // Step 26b: keep the durable entry — the CLI may still reply, and a
    // mutationId retry needs the stored outcome. Only the in-memory entry is
    // dropped; the durable entry lives until its TTL or a terminal outcome.
    let droppedCommands = 0;
    for (const [id, entry] of this.pendingCommands) {
      if (entry.ws === ws) {
        this.pendingCommands.delete(id);
        droppedCommands++;
      }
    }

    console.log('Web socket disconnected', {
      connectionId,
      droppedSubscriptions,
      droppedCommands,
      remainingWebSockets: this.ctx.getWebSockets('web').length,
    });
  }

  getActiveSessions(): Array<
    HeartbeatSession & {
      connectionId: string;
      protocolVersion?: string;
      capabilities?: ConnectionCapabilities;
    }
  > {
    this.ensureState();
    return this.aggregateSessions();
  }

  /**
   * One session row in the same shape `getActiveSessions` emits, or `null` when
   * the session is not live on any connected CLI. The owner index answers an
   * inactive lookup in constant time, before any socket or session scan.
   */
  getActiveSession(sessionId: string):
    | (HeartbeatSession & {
        connectionId: string;
        protocolVersion?: string;
        capabilities?: ConnectionCapabilities;
      })
    | null {
    this.ensureState();
    const ownerConnectionId = this.sessionOwners.get(sessionId);
    if (ownerConnectionId === undefined) return null;
    const liveConnectionIds = this.liveCliConnectionIds();
    if (!liveConnectionIds.has(ownerConnectionId)) return null;
    const sessions = this.connectionSessions.get(ownerConnectionId);
    if (sessions === undefined) return null;
    const session = sessions.find(row => row.id === sessionId && !row.parentSessionId);
    if (session === undefined) return null;
    if (this.sessionOwners.get(session.id) !== ownerConnectionId) return null;

    // Match `aggregateSessions`'s hoisted child attention across live sockets.
    const hoistedStatus = new Map<string, string>();
    for (const [connectionId, connectionSessions] of this.connectionSessions) {
      if (!liveConnectionIds.has(connectionId)) continue;
      for (const [root, status] of hoistedChildAttention(connectionSessions)) {
        hoistedStatus.set(root, status);
      }
    }
    const protocolVersion = this.connectionProtocolVersion.get(ownerConnectionId);
    const capabilities = this.connectionCapabilities.get(ownerConnectionId);
    return {
      ...session,
      status: hoistedStatus.get(session.id) ?? session.status,
      connectionId: ownerConnectionId,
      ...(protocolVersion ? { protocolVersion } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(session.platform ? { platform: session.platform } : {}),
    };
  }

  /**
   * Live-socket scan of currently connected CLI WebSockets. Each socket whose
   * attachment carries an `instance` (i.e. it is a `kilo remote` spawner)
   * contributes one row; legacy CLIs that predate the spawner never report
   * `instance` and are excluded by design.
   *
   * No in-memory map is consulted: hibernation/restart can never produce a
   * stale row because we only read from sockets that are alive right now.
   * Old attachments can omit metadata; the heartbeat write handles native
   * capacity without discarding their legacy instance identity.
   */
  getConnectedInstances(): { instances: ProducedConnectedInstance[] } {
    this.ensureState();
    const instances: ProducedConnectedInstance[] = [];
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets('cli')) {
      const att = this.readAttachment(ws);
      if (att?.role !== 'cli' || !att.instance || ws.readyState !== WebSocket.OPEN) continue;
      if (att.grant && !this.isLiveGrantSocket(ws, att.grant)) continue;
      const heartbeatAt = this.lastHeartbeatAt.get(att.connectionId);
      if (heartbeatAt !== undefined && now - heartbeatAt >= UserConnectionDO.HEARTBEAT_TIMEOUT_MS) {
        continue;
      }
      instances.push({
        connectionId: att.connectionId,
        name: att.instance.name,
        projectName: att.instance.projectName,
        ...(att.instance.version ? { version: att.instance.version } : {}),
        ...(att.instance.kind !== undefined ? { kind: att.instance.kind } : {}),
        ...(att.instance.startedAt !== undefined ? { startedAt: att.instance.startedAt } : {}),
        ...(att.instance.gitBranch !== undefined ? { gitBranch: att.instance.gitBranch } : {}),
        ...(att.capabilities ? { capabilities: att.capabilities } : {}),
      });
    }
    return { instances };
  }

  /**
   * Close every live web viewer socket. Called on member removal so a removed
   * member's open viewer connections are torn down immediately. Returns the
   * number of sockets closed.
   */
  closeViewerSockets(): number {
    const sockets = this.ctx.getWebSockets('web');
    for (const ws of sockets) {
      this.closeSocket(ws, 1000, 'session access revoked');
    }
    return sockets.length;
  }

  /**
   * Close every live socket authenticated by one device session. Web viewers
   * and CLI connections both carry the authenticated session in their
   * attachment. Returns the number of sockets closed.
   */
  closeDeviceSockets(deviceSessionId: string): number {
    this.deviceAdmission.close(deviceSessionId);
    let closed = 0;
    const closedSockets = new Set<WebSocket>();
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (attachment?.deviceSessionId !== deviceSessionId) continue;
      this.retiredSockets.add(ws);
      this.closeSocket(ws, 1000, 'device session revoked');
      closedSockets.add(ws);
      closed++;
    }
    this.dropLiveCliSockets(closedSockets);
    return closed;
  }

  /** Close every live socket for the user, including legacy sockets with no device identity. */
  closeAllSockets(): number {
    this.deviceAdmission.close();
    const sockets = this.ctx.getWebSockets();
    for (const ws of sockets) {
      this.retiredSockets.add(ws);
      this.closeSocket(ws, 1000, 'device session revoked');
    }
    this.liveCliSockets.clear();
    return sockets.length;
  }

  /** Remove index entries for sockets this object just closed. */
  private dropLiveCliSockets(sockets: ReadonlySet<WebSocket>): void {
    for (const [connectionId, entry] of this.liveCliSockets) {
      if (sockets.has(entry.ws)) this.liveCliSockets.delete(connectionId);
    }
  }

  private isSessionDeleted(sessionId: string): boolean {
    return this.ctx.storage.kv.get(`deletedSession/${sessionId}`) === true;
  }

  async invalidatePersonalRelayLineage(): Promise<void> {
    this.personalLineageCache.invalidate();
  }

  async clearSession(sessionId: string): Promise<void> {
    this.ensureState();
    this.personalLineageCache.invalidate();
    this.ctx.storage.kv.put(`deletedSession/${sessionId}`, true);
    this.sessionOwners.delete(sessionId);
    this.webSubscriptions.delete(sessionId);
    this.readyPushFireAt.delete(sessionId);
    this.ctx.storage.kv.delete(`${READY_PUSH_KEY_PREFIX}${sessionId}`);
    this.ctx.storage.kv.delete(`${RENAME_KEY_PREFIX}${sessionId}`);
    for (const [id, entry] of this.pendingCommands) {
      if (entry.sessionId !== sessionId) continue;
      this.pendingCommands.delete(id);
      this.terminalDuringInitialWrite.delete(id);
      this.completedCorrelationIds.delete(id);
      this.sendToWeb(entry.ws, {
        type: 'response',
        id: entry.originalId,
        error: { code: 'SESSION_DELETED', message: 'Session deleted' },
      });
    }
    for (const [id, entry] of this.terminalDuringInitialWrite) {
      if (entry.sessionId === sessionId) this.terminalDuringInitialWrite.delete(id);
    }
    let pendingCommandRemaining = false;
    let pendingCommandCursor: string | undefined;
    while (true) {
      const page = [
        ...this.ctx.storage.kv.list<unknown>({
          prefix: PENDING_COMMAND_KEY_PREFIX,
          limit: PENDING_COMMAND_PAGE_SIZE,
          ...(pendingCommandCursor === undefined ? {} : { startAfter: pendingCommandCursor }),
        }),
      ];
      for (const [key, value] of page) {
        const parsed = pendingSessionSchema.safeParse(value);
        if (parsed.success && parsed.data.sessionId === sessionId) {
          this.ctx.storage.kv.delete(key);
          this.forgetDurablePendingCommand(key.slice(PENDING_COMMAND_KEY_PREFIX.length));
        } else {
          pendingCommandRemaining = true;
        }
      }
      if (page.length < PENDING_COMMAND_PAGE_SIZE) break;
      const lastKey = page.at(-1)?.[0];
      if (lastKey === undefined) break;
      pendingCommandCursor = lastKey;
    }
    for (const [id, sessions] of this.connectionSessions) {
      this.setConnectionSessions(
        id,
        sessions.filter(session => session.id !== sessionId)
      );
    }
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = this.readAttachment(socket);
      if (!attachment) continue;
      if (attachment.role === 'cli') {
        socket.serializeAttachment(
          toWireAttachment({
            ...attachment,
            sessions: attachment.sessions.filter(session => session.id !== sessionId),
          })
        );
        this.sendToCli(socket, { type: 'unsubscribe', sessionId });
      } else {
        socket.serializeAttachment({
          ...attachment,
          subscribedSessions: attachment.subscribedSessions.filter(id => id !== sessionId),
        });
      }
    }
    // The held clears are durable state, so the guard must read KV: after
    // eviction the in-memory mirror is empty while the `attentionReset:*`
    // entries still wait for the alarm that fires them. Deleting the alarm off
    // the empty mirror would strand them forever.
    const heldAttentionResets = [
      ...this.ctx.storage.kv.list({ prefix: ATTENTION_RESET_KEY_PREFIX }),
    ];
    if (
      this.lastHeartbeatAt.size === 0 &&
      this.readyPushFireAt.size === 0 &&
      heldAttentionResets.length === 0 &&
      !pendingCommandRemaining
    ) {
      await this.ctx.storage.deleteAlarm();
    } else {
      this.scheduleNextAlarm(Date.now());
      this.scheduleDurablePendingAlarm();
    }
  }

  /**
   * Persist authoritative status into the owning socket's live snapshot before
   * fanout, so a subsequent list read or hibernation sees the same transition.
   * Heartbeats have no status version: later heartbeats remain admissible, and
   * notifications retain their existing arrival-order semantics.
   */
  async notifySessionEvent(
    event: SessionEventPayload,
    retireSession?: true
  ): Promise<{ delivered: number }> {
    this.ensureState();
    const parsed = SessionEventPayloadSchema.parse(event);
    if (retireSession || parsed.type === 'session.deleted') {
      this.personalLineageCache.invalidate();
    }
    if (retireSession && parsed.type === 'session.deleted') {
      this.ctx.storage.kv.put(`deletedSession/${parsed.data.sessionId}`, true);
    }
    const msg: WebInboundMessage = {
      type: 'system',
      event: parsed.type,
      data: parsed.data,
    };
    const rootStatusEvents: WebInboundMessage[] = [];
    if (parsed.type === 'session.status.updated') {
      const data = parsed.data;
      const sessionId = 'session' in data ? data.session.sessionId : data.sessionId;
      const owner = this.sessionOwners.get(sessionId);
      const socket = owner === undefined ? undefined : this.findCliByConnectionId(owner);
      const attachment =
        socket?.readyState === WebSocket.OPEN ? this.readAttachment(socket) : undefined;
      if (socket && attachment?.role === 'cli') {
        const previousRootStatuses = new Map(
          this.aggregateSessions().map(session => [session.id, session.status])
        );
        const previous = this.connectionSessions.get(attachment.connectionId) ?? [];
        const status = data.status ?? ('session' in data ? data.session.status : null) ?? '';
        const sessions = previous.map(session => {
          if (session.id !== sessionId) return session;
          const { scheduledAt: _previousScheduledAt, ...rest } = session;
          const scheduledAt =
            data.scheduledAt ?? ('session' in data ? data.session.scheduledAt : null);
          return {
            ...rest,
            status,
            ...(status === 'scheduled' && scheduledAt ? { scheduledAt } : {}),
          };
        });
        this.persistCliAttachment(socket, { ...attachment, sessions }, false);
        this.setConnectionSessions(attachment.connectionId, sessions);

        const currentRoots = this.aggregateSessions();
        const effectiveRootStatus = currentRoots.find(session => session.id === sessionId)?.status;
        if (effectiveRootStatus !== undefined && effectiveRootStatus !== status) {
          msg.data = {
            ...data,
            status: effectiveRootStatus,
            statusUpdatedAt: null,
            ...('session' in data
              ? { session: { ...data.session, status: effectiveRootStatus, statusUpdatedAt: null } }
              : {}),
          };
        }
        for (const root of currentRoots) {
          const previousStatus = previousRootStatuses.get(root.id);
          if (root.id === sessionId || previousStatus === root.status) continue;
          rootStatusEvents.push({
            type: 'system',
            event: 'session.status.updated',
            data: {
              source: 'v2',
              sessionId: root.id,
              previousStatus: previousStatus ?? null,
              status: root.status,
              ...(root.status === 'scheduled' && root.scheduledAt
                ? { scheduledAt: root.scheduledAt }
                : {}),
              statusUpdatedAt: null,
              changedAt: data.changedAt,
            },
          });
        }
      }
    }

    // An organization's live state follows the authority of the read it
    // replaces; a subscription-only viewer socket cannot make that read.
    const liveStateOrganizationId =
      parsed.type === 'cloud.wakeup.updated' ||
      parsed.type === 'cloud.background.activity.changed' ||
      parsed.type === 'cloud.sandbox.status'
        ? parsed.data.organizationId
        : null;
    const baseAccept =
      liveStateOrganizationId === null
        ? undefined
        : (attachment: WebAttachment) => attachment.replaced !== 'subscription';
    const organizationId =
      liveStateOrganizationId ??
      ('session' in parsed.data
        ? parsed.data.session.organizationId
        : parsed.type === 'session.deleted'
          ? parsed.data.organizationId
          : parsed.type === 'workspace.updated'
            ? (parsed.data.organizationId ?? null)
            : null);
    if (organizationId !== null) {
      const hasEligibleWebSocket = this.activeWebSockets().some(ws => {
        if (baseAccept === undefined) return true;
        const attachment = this.readAttachment(ws);
        return attachment?.role === 'web' && baseAccept(attachment);
      });
      if (!hasEligibleWebSocket) return { delivered: 0 };
      if (!UUID_RE.test(organizationId)) return { delivered: 0 };
      const kiloUserId = this.ctx.id.name;
      if (!kiloUserId) return { delivered: 0 };
      const allowed = await hasEffectiveOrganizationAccess(
        getWorkerDb(this.env.HYPERDRIVE.connectionString),
        { kiloUserId, organizationId }
      );
      if (!allowed) return { delivered: 0 };

      const accept = await this.organizationBroadcastAccept(kiloUserId, organizationId, baseAccept);
      return this.broadcastWebMessages([msg, ...rootStatusEvents], accept);
    }
    return this.broadcastWebMessages([msg, ...rootStatusEvents], baseAccept);
  }

  async notifyWorkspaceUpdates(
    worktreeIds: readonly string[],
    organizationId?: string | null
  ): Promise<{ delivered: number }> {
    const ids = WorkspaceUpdateIdsSchema.parse(worktreeIds);
    if (ids.length === 0) return { delivered: 0 };
    this.ensureState();
    const messages: WebInboundMessage[] = ids.map(worktreeId => ({
      type: 'system',
      event: 'workspace.updated',
      data: { worktreeId },
    }));
    if (organizationId === null || organizationId === undefined) {
      return this.broadcastWebMessages(messages);
    }
    if (!UUID_RE.test(organizationId)) return { delivered: 0 };
    const kiloUserId = this.ctx.id.name;
    if (!kiloUserId) return { delivered: 0 };
    const accept = await this.organizationBroadcastAccept(kiloUserId, organizationId);
    return this.broadcastWebMessages(messages, accept);
  }

  /**
   * Re-scan the live sockets after the membership await: a viewer that connected during the
   * lookup must still be evaluated against its own legacy SSO proof, and an unadmitted proof
   * is excluded by the broadcast predicate.
   */
  private async organizationBroadcastAccept(
    kiloUserId: string,
    organizationId: string,
    baseAccept?: (attachment: WebAttachment) => boolean
  ): Promise<(attachment: WebAttachment) => boolean> {
    const proofs = new Map<string, WebAttachmentSsoProof>();
    for (const ws of this.activeWebSockets()) {
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'web') continue;
      if (baseAccept !== undefined && !baseAccept(attachment)) continue;
      const proof = webAttachmentSsoProof(attachment);
      if (proof !== null) proofs.set(webAttachmentSsoProofKey(proof), proof);
    }
    const admittedProofs = new Set<string>();
    for (const [key, proof] of proofs) {
      const outcome = await checkLegacyOrganizationSso({
        connectionString: this.env.HYPERDRIVE?.connectionString,
        kiloUserId,
        organizationId,
        ...(proof.interactiveGrant
          ? {
              interactiveGrant: true,
              ssoAuthenticated: proof.ssoAuthenticated,
              ...(proof.grantSsoOrganizationId !== undefined && {
                grantSsoOrganizationId: proof.grantSsoOrganizationId,
              }),
            }
          : {
              legacyInteractive: true,
              legacySsoOrganizationId: proof.legacySsoOrganizationId,
            }),
      });
      if (outcome === 'admitted') admittedProofs.add(key);
    }
    return attachment => {
      if (baseAccept !== undefined && !baseAccept(attachment)) return false;
      const proof = webAttachmentSsoProof(attachment);
      if (proof === null) return true;
      return admittedProofs.has(webAttachmentSsoProofKey(proof));
    };
  }

  private broadcastWebMessages(
    events: readonly WebInboundMessage[],
    accept?: (attachment: WebAttachment) => boolean
  ): { delivered: number } {
    let delivered = 0;
    const messages = events.map(message => JSON.stringify(message));
    for (const ws of this.activeWebSockets()) {
      if (accept !== undefined) {
        const attachment = this.readAttachment(ws);
        if (attachment?.role !== 'web' || !accept(attachment)) continue;
      }
      try {
        for (const json of messages) ws.send(json);
        delivered++;
      } catch (err) {
        console.warn('broadcastWebMessages: skipping failed web socket:', err);
      }
    }
    return { delivered };
  }

  /**
   * Persist a web→CLI rename under KV (offline catch-up) and deliver
   * `session.renamed` to the owning CLI socket when one is connected.
   */
  async notifySessionRenamed(sessionId: string, title: string): Promise<{ delivered: boolean }> {
    this.ensureState();
    return this.persistAndDeliverRename(sessionId, { title, at: Date.now() });
  }

  /**
   * The scoped personal arm: a browser bearer may relay only the caller's own
   * personal session, and only while `title` is the title committed in SQL.
   * `null` means the session is not a current personal session of this user.
   */
  async notifyPersonalSessionRenamed(
    kiloUserId: string,
    sessionId: string,
    title: string
  ): Promise<{ delivered: boolean } | null> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    return db.transaction(async tx => {
      // The committed-title lock spans the pending-entry write and the socket handoff: a late
      // notice for an older title cannot replace a newer one that committed first.
      if (!(await this.isCurrentPersonalRename(tx, kiloUserId, sessionId, title))) return null;
      this.ensureState();
      if (this.isSessionDeleted(sessionId)) return { delivered: false };
      await this.ctx.storage.put(`${RENAME_KEY_PREFIX}${sessionId}`, {
        title,
        at: Date.now(),
        personalKiloUserId: kiloUserId,
      } satisfies RenameEntry);
      const ws = this.findCliForSession(sessionId);
      if (!ws) return { delivered: false };
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli' || attachment.kiloUserId !== kiloUserId) {
        return { delivered: false };
      }
      return {
        delivered: await this.trySendToCli(ws, {
          type: 'system',
          event: 'session.renamed',
          data: { sessionId, title },
        }),
      };
    });
  }

  /**
   * The grandfathered organization arm: the caller's tenant decision is held through the
   * pending-entry write and the socket send, so a reclassified session cannot take an
   * organization delivery. The committed title is checked under the same lock so a late
   * notice cannot overwrite a newer pending rename.
   */
  async notifyOrganizationSessionRenamed(
    kiloUserId: string,
    organizationId: string,
    sessionId: string,
    title: string
  ): Promise<{ delivered: boolean } | null> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    return db.transaction(async tx => {
      const [row] = await tx
        .select({ sessionId: cli_sessions_v2.session_id, title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.organization_id, organizationId)
          )
        )
        .limit(1)
        .for('share');
      if (row === undefined || row.title !== title) return null;
      this.ensureState();
      if (this.isSessionDeleted(sessionId)) return { delivered: false };
      await this.ctx.storage.put(`${RENAME_KEY_PREFIX}${sessionId}`, {
        title,
        at: Date.now(),
        organizationId,
        organizationKiloUserId: kiloUserId,
      } satisfies RenameEntry);
      const ws = this.findCliForSession(sessionId);
      if (!ws) return { delivered: false };
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli' || attachment.kiloUserId !== kiloUserId) {
        return { delivered: false };
      }
      return {
        delivered: await this.trySendToCli(ws, {
          type: 'system',
          event: 'session.renamed',
          data: { sessionId, title },
        }),
      };
    });
  }

  /**
   * Replay a verified organization notice only while the row still belongs to the same owner and
   * tenant. Runs under the same row lock as live delivery.
   */
  private async deliverOrganizationRename(
    kiloUserId: string,
    organizationId: string,
    sessionId: string,
    title: string,
    expectedSocket: WebSocket
  ): Promise<boolean> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    return db.transaction(async tx => {
      const [row] = await tx
        .select({ sessionId: cli_sessions_v2.session_id, title: cli_sessions_v2.title })
        .from(cli_sessions_v2)
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, kiloUserId),
            eq(cli_sessions_v2.session_id, sessionId),
            eq(cli_sessions_v2.organization_id, organizationId)
          )
        )
        .limit(1)
        .for('share');
      if (row === undefined || row.title !== title) return false;
      const ws = this.findCliForSession(sessionId);
      if (ws !== expectedSocket || this.isSessionDeleted(sessionId)) return false;
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli' || attachment.kiloUserId !== kiloUserId) return false;
      return await this.trySendToCli(ws, {
        type: 'system',
        event: 'session.renamed',
        data: { sessionId, title },
      });
    });
  }

  private async isCurrentPersonalRename(
    db: Pick<WorkerDb, 'select'>,
    kiloUserId: string,
    sessionId: string,
    title: string
  ): Promise<boolean> {
    const [row] = await db
      .select({ sessionId: cli_sessions_v2.session_id })
      .from(cli_sessions_v2)
      .where(
        and(
          eq(cli_sessions_v2.kilo_user_id, kiloUserId),
          eq(cli_sessions_v2.session_id, sessionId),
          isNull(cli_sessions_v2.organization_id),
          eq(cli_sessions_v2.title, title)
        )
      )
      .for('share');
    return row !== undefined;
  }

  private async deliverPersonalRename(
    kiloUserId: string,
    sessionId: string,
    title: string,
    expectedSocket: WebSocket
  ): Promise<boolean> {
    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);
    return db.transaction(async tx => {
      // Hold the row lock through the synchronous socket handoff: reclassification or
      // a newer title cannot commit between the final check and send.
      if (!(await this.isCurrentPersonalRename(tx, kiloUserId, sessionId, title))) return false;
      const ws = this.findCliForSession(sessionId);
      if (ws !== expectedSocket || this.isSessionDeleted(sessionId)) return false;
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli' || attachment.kiloUserId !== kiloUserId) return false;
      return await this.trySendToCli(ws, {
        type: 'system',
        event: 'session.renamed',
        data: { sessionId, title },
      });
    });
  }

  private async persistAndDeliverRename(
    sessionId: string,
    entry: RenameEntry
  ): Promise<{ delivered: boolean }> {
    if (this.isSessionDeleted(sessionId)) return { delivered: false };
    await this.ctx.storage.put(`${RENAME_KEY_PREFIX}${sessionId}`, entry);

    const cliWs = this.findCliForSession(sessionId);
    if (!cliWs) return { delivered: false };
    if (entry.personalKiloUserId !== undefined) {
      return {
        delivered: await this.deliverPersonalRename(
          entry.personalKiloUserId,
          sessionId,
          entry.title,
          cliWs
        ),
      };
    }

    return {
      delivered: await this.trySendToCli(cliWs, {
        type: 'system',
        event: 'session.renamed',
        data: { sessionId, title: entry.title },
      }),
    };
  }

  hasActiveCliSession(sessionId: string): boolean {
    this.ensureState();
    return this.findCliForSession(sessionId) !== undefined;
  }

  // Helpers
  private isLiveGrantSocket(ws: WebSocket, grant: CliRelayGrant): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (Date.now() < grant.expiresAt * 1000) return true;
    this.closeSocket(ws, 4001, 'renew relay token');
    return false;
  }

  private async authorizeCliSocket(ws: WebSocket, attachment: CliAttachment): Promise<boolean> {
    const { grant, kiloUserId } = attachment;
    if (!grant) return true;
    if (!kiloUserId || !this.isLiveGrantSocket(ws, grant)) return false;
    const result = await checkCliRelayGrant(this.env, kiloUserId, grant, p =>
      this.ctx.waitUntil(p)
    );
    if (!this.isLiveGrantSocket(ws, grant)) return false;
    if (!result.ok) {
      this.closeSocket(ws, result.status === 401 ? 4401 : 1013, 'relay authorization failed');
      return false;
    }
    return true;
  }

  private async readPersonalRelaySessionsWithWitnesses(kiloUserId: string, ids: string[]) {
    return retryDbOperation<ReadonlyMap<string, PersonalRelayLineage> | undefined>(
      'relay_lineage_read',
      {
        attempts: PERSONAL_LINEAGE_READ_ATTEMPTS,
        run: () =>
          readPersonalRelayLineageWithWitnesses(
            getWorkerDb(this.env.HYPERDRIVE.connectionString),
            kiloUserId,
            ids
          ),
        onFinalFailure: (error, attempt) => {
          console.warn('Relay lineage lookup failed', {
            attempt,
            ...dbFailureFields('relay_lineage_read', error),
          });
          return undefined;
        },
      }
    );
  }

  private async readPersonalEventLineage(
    attachment: CliAttachment,
    sessionId: string,
    expectedRoot: string
  ): Promise<PersonalRelayLineage | undefined> {
    const kiloUserId = attachment.kiloUserId;
    if (!kiloUserId) return undefined;
    // A frame admitted for a different expected root must not join a read
    // started against the old ancestry: include the root in the key.
    const key = `${kiloUserId}\u0000${sessionId}\u0000${expectedRoot}`;
    for (let attempt = 0; ; attempt += 1) {
      const cached = this.personalLineageCache.get(kiloUserId, sessionId);
      if (cached) {
        if (cached.root === expectedRoot) return cached;
        this.personalLineageCache.evict(kiloUserId, sessionId);
      }
      const generation = this.personalLineageCache.generationFor(kiloUserId);
      let inFlight = this.personalEventLineageReadsInFlight.get(key);
      if (inFlight && inFlight.generation !== generation) inFlight = undefined;
      let joined = false;
      if (!inFlight) {
        const promise = this.readPersonalRelaySessionsWithWitnesses(kiloUserId, [sessionId]).then(
          lineages => {
            const lineage = lineages?.get(sessionId);
            if (lineage && lineage.root === expectedRoot) {
              this.personalLineageCache.setIfCurrent(kiloUserId, sessionId, lineage, generation);
            }
            return lineage;
          }
        );
        const entry = { generation, promise };
        this.personalEventLineageReadsInFlight.set(key, entry);
        const clear = () => {
          if (this.personalEventLineageReadsInFlight.get(key) === entry) {
            this.personalEventLineageReadsInFlight.delete(key);
          }
        };
        void promise.then(clear, clear);
        inFlight = entry;
      } else {
        joined = true;
      }
      const lineage = await inFlight.promise;
      if (lineage?.root === expectedRoot) return lineage;
      // A shared read that failed or returned a stale root does not decide
      // every joined frame: let a joined caller retry once with a fresh
      // (still single-flight) read.
      if (!joined || attempt >= 1) return undefined;
      if (this.personalEventLineageReadsInFlight.get(key) === inFlight) {
        this.personalEventLineageReadsInFlight.delete(key);
      }
    }
  }

  private async resolveStalePersonalLineages(
    kiloUserId: string,
    staleSessionIds: ReadonlySet<string>
  ): Promise<ReadonlyMap<string, PersonalRelayLineage> | undefined> {
    for (const sessionId of staleSessionIds) {
      this.personalLineageCache.evict(kiloUserId, sessionId);
    }
    const generation = this.personalLineageCache.generationFor(kiloUserId);
    const ids = [...staleSessionIds];
    const lineages = await this.readPersonalRelaySessionsWithWitnesses(kiloUserId, ids);
    if (!lineages) return undefined;
    for (const sessionId of ids) {
      const lineage = lineages.get(sessionId);
      if (lineage) {
        this.personalLineageCache.setIfCurrent(kiloUserId, sessionId, lineage, generation);
      }
    }
    return lineages;
  }

  private async readPersonalRelaySessions(attachment: CliAttachment, ids: string[]) {
    const kiloUserId = attachment.kiloUserId;
    if (!kiloUserId) return undefined;
    return retryDbOperation<ReadonlyMap<string, PersonalLineage> | undefined>(
      'relay_lineage_read',
      {
        attempts: PERSONAL_LINEAGE_READ_ATTEMPTS,
        run: () =>
          readPersonalRelayLineage(
            getWorkerDb(this.env.HYPERDRIVE.connectionString),
            kiloUserId,
            ids
          ),
        onFinalFailure: (error, attempt) => {
          console.warn('Relay lineage lookup failed', {
            attempt,
            ...dbFailureFields('relay_lineage_read', error),
          });
          return undefined;
        },
      }
    );
  }

  /**
   * Observed relay lineage bursts opened 50-154 fresh worker connections
   * together and logged connection_timeout at one 15 s deadline. The runtime
   * allows six simultaneous outgoing connections per invocation, so a burst may
   * queue behind that limit; whether this caused the waits is unproven
   * (localized Hyperdrive contention is also possible).
   *
   * Outbound CLI notice fanout shares the read already in flight for the same
   * user and session; the entry is dropped as soon as the read settles, so no
   * positive authorization TTL is added. Inbound event frames use the bounded,
   * short-lived lineage cache and validate their ancestry witness in the
   * delivery fence before sending.
   */
  private readPersonalRelayLineageForSession(
    attachment: CliAttachment,
    sessionId: string
  ): Promise<ReadonlyMap<string, PersonalLineage> | undefined> {
    const kiloUserId = attachment.kiloUserId;
    if (!kiloUserId) return Promise.resolve(undefined);
    const key = `${kiloUserId}\u0000${sessionId}`;
    const existing = this.personalLineageReadsInFlight.get(key);
    if (existing) return existing;
    const read = this.readPersonalRelaySessions(attachment, [sessionId]);
    this.personalLineageReadsInFlight.set(key, read);
    const clear = () => {
      if (this.personalLineageReadsInFlight.get(key) === read) {
        this.personalLineageReadsInFlight.delete(key);
      }
    };
    void read.then(clear, clear);
    return read;
  }

  private ownsRelaySession(connectionId: string, sessionId: string): boolean {
    return this.sessionOwners.get(sessionId) === connectionId && !this.isSessionDeleted(sessionId);
  }

  private isCurrentCliSocket(
    ws: WebSocket,
    attachment: CliAttachment,
    sessionId?: string,
    root?: string
  ): boolean {
    if (this.findCliByConnectionId(attachment.connectionId) !== ws) return false;
    if (!attachment.grant?.personal) return true;
    return (
      (sessionId === undefined || this.ownsRelaySession(attachment.connectionId, sessionId)) &&
      (root === undefined ||
        root === sessionId ||
        this.ownsRelaySession(attachment.connectionId, root))
    );
  }

  private commandGrantBinding(ws: WebSocket) {
    const attachment = this.readAttachment(ws);
    return attachment?.role === 'cli' && attachment.grant
      ? { targetGrantSid: attachment.grant.sid }
      : {};
  }

  private async canRelayCliResponse(
    ws: WebSocket,
    attachment: CliAttachment,
    sessionId: string | undefined
  ) {
    if (!(await this.authorizeCliSocket(ws, attachment))) return false;
    const lineage =
      attachment.grant?.personal && sessionId !== undefined
        ? (await this.readPersonalRelaySessions(attachment, [sessionId]))?.get(sessionId)
        : undefined;
    if (attachment.grant?.personal && sessionId !== undefined && !lineage) return false;
    return this.isCurrentCliSocket(ws, attachment, sessionId, lineage?.root);
  }

  private async deliverToAuthorizedCli(
    ws: WebSocket,
    attachment: CliAttachment,
    msg: CLIInboundMessage
  ) {
    const pending = msg.type === 'command' ? this.pendingCommands.get(msg.id) : undefined;
    const sessionId =
      msg.type === 'system'
        ? relaySessionReferenceSchema.safeParse(msg.data).data?.sessionId
        : msg.type === 'heartbeat_ack'
          ? undefined
          : msg.sessionId;
    if (attachment.grant?.personal && msg.type === 'system' && sessionId === undefined)
      return false;
    if (!(await this.authorizeCliSocket(ws, attachment))) return false;
    const lineage =
      attachment.grant?.personal && sessionId !== undefined
        ? (await this.readPersonalRelayLineageForSession(attachment, sessionId))?.get(sessionId)
        : undefined;
    if (attachment.grant?.personal && sessionId !== undefined && !lineage) return false;
    if (!this.isCurrentCliSocket(ws, attachment, sessionId, lineage?.root)) return false;
    if (msg.type === 'command') {
      if (
        pending?.targetCliWs !== ws ||
        pending.expiresAt <= Date.now() ||
        this.pendingCommands.get(msg.id) !== pending
      )
        return false;
    }
    // The personal relay's lineage read repeats once on a transport fault, and a
    // viewer can leave and another can subscribe while that read waits. A
    // subscription notice that no longer matches the current viewers is dropped:
    // a late unsubscribe would stop events for a viewer that subscribed during
    // the wait. Non-personal grants keep the notice, because the repeat does not
    // apply to their path.
    if (attachment.grant?.personal) {
      if (msg.type === 'subscribe' && !this.webSubscriptions.has(msg.sessionId)) return false;
      if (msg.type === 'unsubscribe' && this.webSubscriptions.has(msg.sessionId)) return false;
    }
    return this.writeCliFrame(ws, msg);
  }

  private sendToCli(ws: WebSocket, msg: CLIInboundMessage): void {
    const sent = this.trySendToCli(ws, msg);
    if (typeof sent !== 'boolean') this.ctx.waitUntil(sent);
  }

  private trySendToCli(ws: WebSocket, msg: CLIInboundMessage): boolean | Promise<boolean> {
    const attachment = this.readAttachment(ws);
    if (attachment?.role === 'cli' && attachment.grant) {
      if (msg.type !== 'heartbeat_ack') {
        return this.deliverToAuthorizedCli(ws, attachment, msg);
      }
      if (!this.isLiveGrantSocket(ws, attachment.grant)) return false;
    }
    return this.writeCliFrame(ws, msg);
  }

  private writeCliFrame(ws: WebSocket, msg: CLIInboundMessage): boolean {
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (err) {
      console.warn('sendToCli failed:', err);
      return false;
    }
  }

  private sendToWeb(ws: WebSocket, msg: WebInboundMessage): void {
    const attachment = this.readAttachment(ws);
    if (attachment?.role === 'web' && !this.canSendToWeb(attachment)) return;
    try {
      ws.send(JSON.stringify(msg));
    } catch (err) {
      console.warn('sendToWeb failed:', err);
    }
  }

  /**
   * Resolve every command waiting for a heartbeat to restore a shed owner.
   * Called once per heartbeat, after the ownership map is updated.
   */
  private settleOwnerWaiters(): void {
    for (const [sessionId, waiters] of this.ownerWaiters) {
      if (!this.sessionOwners.has(sessionId)) continue;
      this.ownerWaiters.delete(sessionId);
      for (const settle of waiters) settle(true);
    }
  }

  /**
   * A trimmed attachment holds fewer rows than the live heartbeat, so a command
   * for a shed row finds no owner until the next heartbeat restores it. Wait for
   * that heartbeat instead of failing the command. Only a connection that
   * reports a trim can be missing a live session, so every other unowned id
   * still fails immediately. Pass `connectionId` to require that specific
   * connection, which is the shape a viewer sends.
   */
  private waitForTrimmedOwner(sessionId: string, connectionId?: string): Promise<boolean> {
    if (this.sessionOwners.has(sessionId)) return Promise.resolve(true);
    const trimmed = this.ctx.getWebSockets('cli').some(ws => {
      const attachment = this.readAttachment(ws);
      return (
        attachment?.role === 'cli' &&
        attachment.sessionsTrimmed !== undefined &&
        (connectionId === undefined || attachment.connectionId === connectionId)
      );
    });
    if (!trimmed) return Promise.resolve(false);

    const { promise, resolve } = Promise.withResolvers<boolean>();
    const settle = (owned: boolean) => {
      clearTimeout(timer);
      const waiters = this.ownerWaiters.get(sessionId);
      waiters?.delete(settle);
      if (waiters?.size === 0) this.ownerWaiters.delete(sessionId);
      resolve(owned);
    };
    const timer = setTimeout(() => settle(false), UserConnectionDO.TRIMMED_OWNER_WAIT_MS);
    let waiters = this.ownerWaiters.get(sessionId);
    if (!waiters) {
      waiters = new Set();
      this.ownerWaiters.set(sessionId, waiters);
    }
    waiters.add(settle);
    return promise;
  }

  /**
   * Persist the CLI attachment without ever letting a write failure escape: a
   * throw skips the acknowledgement and every broadcast that follows it, and
   * the CLI then reconnects on its inactivity watchdog. Shed payload instead,
   * keeping the acknowledgement and the live in-memory state.
   *
   * `complete` says whether this list is the CLI's whole live list. Only then
   * can a write that sheds nothing clear `sessionsTrimmed`; a write built from
   * what the DO already knows (a status event, or a hibernation stamp) says
   * nothing about rows it never held, so it keeps the marker.
   */
  private persistCliAttachment(ws: WebSocket, attachment: CliAttachment, complete: boolean): void {
    const fitted = fitCliAttachment(attachment, CLI_ATTACHMENT_BUDGET_BYTES);
    // The trim is steady state for a busy connection, so report it on a change
    // of shape rather than once per heartbeat.
    const signature = `${fitted.attachment.sessions.length}/${fitted.droppedSessions}`;
    if (this.trimReport.get(attachment.connectionId) !== signature) {
      this.trimReport.set(attachment.connectionId, signature);
      if (fitted.droppedSessions > 0) {
        console.warn('Trimmed the CLI socket attachment to the frame budget', {
          connectionId: attachment.connectionId,
          sessions: attachment.sessions.length,
          persistedSessions: fitted.attachment.sessions.length,
          droppedSessions: fitted.droppedSessions,
        });
      }
    }
    // A status event or hibernation stamp spreads the socket's previous
    // attachment and holds only the rows the DO knows, so an inherited marker
    // must survive it: the CLI may still own rows this write never saw.
    const { sessionsTrimmed: inheritedTrim, ...rest } = fitted.attachment;
    const marker = fitted.droppedSessions > 0 ? fitted.droppedSessions : inheritedTrim;
    const keepMarker = (marker ?? 0) > 0 && (fitted.droppedSessions > 0 || !complete);
    const value: CliAttachment = keepMarker ? { ...rest, sessionsTrimmed: marker } : rest;
    try {
      ws.serializeAttachment(toWireAttachment(value));
      return;
    } catch (error) {
      if (!isAttachmentCapacityError(error)) {
        console.error('Failed to persist the CLI socket attachment', {
          connectionId: attachment.connectionId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }

    // The JSON measurement overestimates clone for the row shapes measured above,
    // but a shape with long or multi-byte values can undercount it. Metadata
    // alone is small next to the frame limit, so this nearly always fits.
    const { sessions: _sessions, ...metadata } = value;
    try {
      ws.serializeAttachment(
        toWireAttachment({
          ...metadata,
          sessions: [],
          sessionsTrimmed: attachment.sessions.length,
        })
      );
      console.error(
        'CLI socket attachment exceeded the frame after trimming; dropped every session',
        {
          connectionId: attachment.connectionId,
          sessions: attachment.sessions.length,
        }
      );
    } catch (error) {
      // The previous attachment is still stored (a failed write is atomic),
      // and the next heartbeat retries the whole list.
      console.error('CLI socket attachment is unsaveable even without sessions', {
        connectionId: attachment.connectionId,
        limitBytes: ATTACHMENT_FRAME_LIMIT_BYTES,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private broadcastToWeb(msg: WebInboundMessage, exclude?: WebSocket): void {
    const json = JSON.stringify(msg);
    for (const ws of this.activeWebSockets()) {
      if (ws !== exclude) {
        try {
          ws.send(json);
        } catch (err) {
          console.warn('broadcastToWeb: skipping failed socket:', err);
        }
      }
    }
  }

  /** Close a stale CLI socket that has the same connectionId (from a previous connection). Returns true if one was found. */
  private closeStaleSocket(connectionId: string): boolean {
    let found = false;
    for (const ws of this.ctx.getWebSockets('cli')) {
      const att = this.readAttachment(ws);
      if (att?.role !== 'cli' || att.connectionId !== connectionId) continue;
      // A reconnect can leave more than one socket on the same id: a closing
      // socket from the previous attempt and a still-open duplicate. Retire all
      // of them, or the duplicate's next heartbeat can take the id back.
      found = true;
      console.log('Closing stale CLI socket for reconnect', { connectionId });
      this.ctx.waitUntil(
        this.failPendingCommandsForSocket(ws, false).catch((error: unknown) => {
          console.error('Failed to persist terminal commands for stale socket', {
            connectionId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
      );
      // Preserve session ownership — the reconnecting CLI still owns these sessions
      this.retiredSockets.add(ws);
      this.closeSocket(ws, 1000, 'replaced by reconnect');
    }
    return found;
  }

  private replaceWebSocket(connectionId: string, subscriptionOnly: boolean): void {
    for (const ws of this.ctx.getWebSockets('web')) {
      const attachment = this.readAttachment(ws);
      if (
        attachment?.role !== 'web' ||
        attachment.connectionId !== connectionId ||
        attachment.replaced === true ||
        (attachment.replaced === 'subscription') !== subscriptionOnly
      ) {
        continue;
      }

      ws.serializeAttachment({ ...attachment, replaced: true });
      this.handleWebDisconnect(ws);
      this.closeSocket(ws, 1000, 'replaced by reconnect');
    }
  }

  private activeWebSockets(): WebSocket[] {
    return this.ctx.getWebSockets('web').filter(ws => {
      const attachment = this.readAttachment(ws);
      return attachment?.role === 'web' && this.canSendToWeb(attachment);
    });
  }

  private findCliForSession(sessionId: string): WebSocket | undefined {
    const ownerConnectionId = this.sessionOwners.get(sessionId);
    if (!ownerConnectionId) return undefined;
    return this.findCliByConnectionId(ownerConnectionId);
  }

  private findCliByConnectionId(connectionId: string): WebSocket | undefined {
    const entry = this.liveCliSockets.get(connectionId);
    if (!entry) return undefined;
    if (entry.grant && !this.isLiveGrantSocket(entry.ws, entry.grant)) {
      this.liveCliSockets.delete(connectionId);
      return undefined;
    }
    // The runtime socket list stays authoritative: an index entry whose socket
    // it no longer reports is stale and must not stay routable.
    if (!this.ctx.getWebSockets('cli').includes(entry.ws)) {
      this.liveCliSockets.delete(connectionId);
      return undefined;
    }
    return entry.ws;
  }

  /** Record the socket that currently serves this connection id. */
  private registerLiveCliSocket(
    ws: WebSocket,
    connectionId: string,
    grant: CliRelayGrant | undefined
  ): void {
    this.liveCliSockets.set(connectionId, grant ? { ws, grant } : { ws });
  }

  /**
   * A heartbeat proves its socket is live, unless this object already closed
   * it: a heartbeat that was in flight during a replacement, a timeout or a
   * revocation must not take the connection id from the live socket.
   */
  private restoreLiveCliSocket(
    ws: WebSocket,
    connectionId: string,
    grant: CliRelayGrant | undefined
  ): void {
    if (this.retiredSockets.has(ws) || ws.readyState !== WebSocket.OPEN) return;
    this.registerLiveCliSocket(ws, connectionId, grant);
  }

  /**
   * The connection ids that still have a live CLI socket, read from the index.
   * A grant expiry and a socket the runtime already dropped are pruned here so
   * the aggregate never serves a connection that no read can route to.
   */
  private liveCliConnectionIds(): Set<string> {
    const sockets = new Set(this.ctx.getWebSockets('cli'));
    const connectionIds = new Set<string>();
    for (const [connectionId, entry] of this.liveCliSockets) {
      if (
        !sockets.has(entry.ws) ||
        (entry.grant && !this.isLiveGrantSocket(entry.ws, entry.grant))
      ) {
        this.liveCliSockets.delete(connectionId);
        continue;
      }
      connectionIds.add(connectionId);
    }
    return connectionIds;
  }

  private canSendToWeb(attachment: WebAttachment): boolean {
    if (attachment.replaced === true) return false;
    if (!attachment.grant) return true;
    const now = Date.now();
    return now < attachment.grant.expiresAt * 1000 && now < (attachment.grantCheckBy ?? 0);
  }

  private closeWebGrant(ws: WebSocket, reason: 'revoked' | 'unavailable'): void {
    const attachment = this.readAttachment(ws);
    if (attachment?.role !== 'web' || attachment.replaced === true) return;
    ws.serializeAttachment({ ...attachment, replaced: true });
    this.handleWebDisconnect(ws);
    this.closeSocket(
      ws,
      reason === 'unavailable' ? 1013 : 1008,
      reason === 'unavailable' ? 'Sign-in unavailable' : 'Sign-in ended'
    );
  }

  private currentWebGrant(ws: WebSocket, expected: LiveGrant): WebAttachment | null {
    if (ws.readyState !== WebSocket.OPEN) return null;
    const current = this.readAttachment(ws);
    if (
      current?.role !== 'web' ||
      current.replaced === true ||
      current.kiloUserId !== expected.sub ||
      current.grant?.sub !== expected.sub ||
      current.grant.sid !== expected.sid ||
      current.grant.kid !== expected.kid ||
      current.grant.issuedAt !== expected.issuedAt ||
      current.grant.expiresAt !== expected.expiresAt
    )
      return null;
    return current;
  }

  private webGrantRefreshAt(attachment: WebAttachment): number {
    const deadline = attachment.grantCheckBy ?? 0;
    return Math.min(
      deadline,
      Math.max(deadline - UserConnectionDO.WEB_GRANT_REFRESH_LEAD_MS, attachment.grantRetryAt ?? 0)
    );
  }

  private async recheckWebGrants(now: number): Promise<void> {
    const due: Array<{ ws: WebSocket; checked: Promise<void> }> = [];
    for (const ws of this.ctx.getWebSockets('web')) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'web' || attachment.replaced === true || !attachment.grant) continue;
      if (now >= this.webGrantRefreshAt(attachment) || now >= attachment.grant.expiresAt * 1000) {
        due.push({ ws, checked: this.recheckWebGrant(ws, attachment.grant) });
      }
    }
    // One failed UTS or feed check must leave the other viewers' checks running, and its viewer
    // must back off so the next alarm is not immediate.
    const results = await Promise.allSettled(due.map(entry => entry.checked));
    for (const [index, result] of results.entries()) {
      if (result.status !== 'rejected') continue;
      console.error('Web grant recheck failed', { errorClass: errorClass(result.reason) });
      const entry = due[index];
      if (entry === undefined) continue;
      try {
        this.deferWebGrantRetry(entry.ws, now);
      } catch (error) {
        // Without a persisted retry the socket would re-arm an immediate alarm forever, so end
        // it; the next viewer in this loop still records its own backoff.
        console.error('Failed to defer web grant retry', { errorClass: errorClass(error) });
        this.untrackSocket(entry.ws);
        closeWebSocketQuietly(entry.ws, 1011, 'Grant state unavailable');
      }
    }
  }

  /** Holds a viewer whose check threw for the retry window, capped by its freshness deadline. */
  private deferWebGrantRetry(ws: WebSocket, now: number): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    const attachment = this.readAttachment(ws);
    if (attachment?.role !== 'web' || attachment.replaced === true || !attachment.grant) return;
    const deadline = attachment.grantCheckBy;
    if (deadline === undefined || deadline <= now) return;
    const retryAt = Math.min(deadline, now + UserConnectionDO.WEB_GRANT_RETRY_MS);
    if ((attachment.grantRetryAt ?? 0) >= retryAt) return;
    ws.serializeAttachment({ ...attachment, grantRetryAt: retryAt });
  }

  private async recheckWebGrant(ws: WebSocket, grant: LiveGrant): Promise<void> {
    const current = this.currentWebGrant(ws, grant);
    if (!current) return;
    const now = Date.now();
    if (grant.expiresAt * 1000 <= now) {
      this.closeWebGrant(ws, 'revoked');
      return;
    }
    if (current.grantCheckBy !== undefined && now >= current.grantCheckBy) {
      this.closeWebGrant(ws, 'unavailable');
      return;
    }
    const backingOff = now < (current.grantRetryAt ?? 0);
    const requireFresh = now >= this.webGrantRefreshAt(current);
    const result = await checkUtsSession(
      this.env,
      grant,
      promise => this.ctx.waitUntil(promise),
      backingOff ? 'held-only' : requireFresh ? 'refresh' : undefined
    );
    const latest = this.currentWebGrant(ws, grant);
    if (!latest) return;
    const checkedAt = Date.now();
    if (grant.expiresAt * 1000 <= checkedAt || (!result.ok && result.status === 401)) {
      this.closeWebGrant(ws, 'revoked');
      return;
    }
    const deadline = latest.grantCheckBy ?? 0;
    if (deadline !== 0 && checkedAt >= deadline) {
      this.closeWebGrant(ws, 'unavailable');
      return;
    }
    if (deadline > (current.grantCheckBy ?? 0) || (result.ok && !requireFresh)) return;

    const refreshedDeadline =
      result.ok && result.feedHeadAt !== undefined
        ? result.feedHeadAt + UserConnectionDO.WEB_GRANT_CHECK_MS
        : 0;
    if (refreshedDeadline > Math.max(deadline, checkedAt)) {
      ws.serializeAttachment({
        ...latest,
        grantCheckBy: refreshedDeadline,
        grantRetryAt: undefined,
      });
    } else {
      if (deadline === 0) {
        this.closeWebGrant(ws, 'unavailable');
        return;
      }
      if ((latest.grantRetryAt ?? 0) > checkedAt) return;
      const delay =
        !result.ok && result.retryAfterSeconds !== undefined
          ? result.retryAfterSeconds * 1000
          : UserConnectionDO.WEB_GRANT_RETRY_MS;
      ws.serializeAttachment({ ...latest, grantRetryAt: Math.min(deadline, checkedAt + delay) });
    }
    this.scheduleNextAlarm(checkedAt);
  }

  private findWebByConnectionId(connectionId: string): WebSocket | undefined {
    for (const ws of this.ctx.getWebSockets('web')) {
      const attachment = this.readAttachment(ws);
      if (
        attachment?.role === 'web' &&
        attachment.connectionId === connectionId &&
        !attachment.replaced
      ) {
        return ws;
      }
    }
    return undefined;
  }

  private async failPendingCommandsForSocket(targetWs: WebSocket, cliGone: boolean): Promise<void> {
    // Collect correlationIds handled in the in-memory sweep so the durable
    // sweep in finishDurablePendingCommands does not double-deliver.
    const handledIds = new Set<string>();
    const entries = [...this.pendingCommands].filter(([, entry]) => entry.targetCliWs === targetWs);
    for (const [id] of entries) {
      handledIds.add(id);
      this.pendingCommands.delete(id);
      this.completedCorrelationIds.add(id);
    }
    for (const [id, entry] of entries) {
      // The owning CLI is really gone, so a forwarded `exit_cli` got what it
      // asked for: this session is no longer owned by anyone.
      const exited = cliGone && entry.command === 'exit_cli';
      const isOwnerFenced = !exited && Boolean(entry.expectedOwnerConnectionId);
      // Live wire error: bare string for CLI-disconnect compatibility
      // (the client's parseCommandError expects a string, not structured).
      const liveError = exited
        ? undefined
        : isOwnerFenced
          ? SESSION_OWNER_CHANGED_ERROR
          : CLI_DISCONNECTED_ERROR;
      const durableError = liveError;

      // Step 26: pair the in-memory delete with a durable done transition.
      // Persist the terminal outcome BEFORE sending the live response.
      // If storage.put fails, no live send occurs. A waitUntil retry keeps
      // the terminal outcome fenced while the loop continues.
      const webAtt = this.readAttachment(entry.ws);
      if (entry.sessionId && this.isSessionDeleted(entry.sessionId)) continue;
      const durableEntry: PendingCommandEntry = {
        sessionId: entry.sessionId,
        originalId: entry.originalId,
        command: entry.command,
        expectedOwnerConnectionId: entry.expectedOwnerConnectionId,
        targetConnectionId: entry.targetConnectionId,
        expiresAt: entry.expiresAt,
        webConnectionId: webAtt?.role === 'web' ? webAtt.connectionId : 'unknown',
        state: 'done',
        ...(exited ? { result: {} } : { error: durableError }),
      };
      const initialWritePending = this.pendingInitialCommandWrites.has(id);
      if (initialWritePending) {
        this.terminalDuringInitialWrite.set(id, durableEntry);
      }
      try {
        await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, durableEntry);
        this.trackDurablePendingCommand(id, durableEntry.expiresAt);
      } catch (error) {
        this.ctx.waitUntil(
          this.ctx.storage
            .put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, durableEntry)
            .then(() => {
              this.trackDurablePendingCommand(id, durableEntry.expiresAt);
              if (!initialWritePending) {
                this.completedCorrelationIds.delete(id);
              }
              const webWs = this.findWebByConnectionId(durableEntry.webConnectionId);
              if (webWs) {
                this.sendToWeb(
                  webWs,
                  exited
                    ? { type: 'response', id: durableEntry.originalId, result: {} }
                    : {
                        type: 'response',
                        id: durableEntry.originalId,
                        error: durableError,
                      }
                );
              }
            })
            .catch(retryError => {
              if (!initialWritePending) {
                this.completedCorrelationIds.delete(id);
              }
              console.error('Failed to retry durable CLI-disconnect terminal outcome', {
                correlationId: id,
                error: retryError instanceof Error ? retryError.message : String(retryError),
              });
            })
        );
        console.error('Failed to persist durable CLI-disconnect terminal outcome', {
          correlationId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!initialWritePending) {
        this.completedCorrelationIds.delete(id);
      }
      this.sendToWeb(
        entry.ws,
        exited
          ? { type: 'response', id: entry.originalId, result: {} }
          : {
              type: 'response',
              id: entry.originalId,
              error: liveError,
            }
      );
    }

    const attachment = this.readAttachment(targetWs);
    if (cliGone && attachment?.role === 'cli') {
      this.ctx.waitUntil(
        this.finishDurablePendingCommands(
          entry => entry.targetConnectionId === attachment.connectionId,
          CLI_DISCONNECTED_ERROR,
          handledIds
        )
      );
    }
  }

  private async failPendingCommandsForOwnerChange(
    sessionId: string,
    nextOwnerConnectionId: string | undefined
  ): Promise<void> {
    const handledIds = new Set<string>();
    const entries = [...this.pendingCommands].filter(
      ([, entry]) =>
        entry.sessionId === sessionId && entry.targetConnectionId !== nextOwnerConnectionId
    );
    for (const [id] of entries) {
      handledIds.add(id);
      this.pendingCommands.delete(id);
      this.completedCorrelationIds.add(id);
    }
    for (const [id, entry] of entries) {
      // `exit_cli` asked for exactly this: the session is no longer owned.
      // Ownership moving to another CLI is a genuine owner change and still fails.
      const exited = entry.command === 'exit_cli' && nextOwnerConnectionId === undefined;

      // Step 26: pair the in-memory delete with a durable done transition.
      // Persist the terminal outcome BEFORE sending the live response.
      // If storage.put fails, no live send occurs. A waitUntil retry keeps
      // the terminal outcome fenced while the loop continues.
      const webAtt = this.readAttachment(entry.ws);
      if (entry.sessionId && this.isSessionDeleted(entry.sessionId)) continue;
      const durableEntry: PendingCommandEntry = {
        sessionId: entry.sessionId,
        originalId: entry.originalId,
        command: entry.command,
        expectedOwnerConnectionId: entry.expectedOwnerConnectionId,
        targetConnectionId: entry.targetConnectionId,
        expiresAt: entry.expiresAt,
        webConnectionId: webAtt?.role === 'web' ? webAtt.connectionId : 'unknown',
        state: 'done',
        ...(exited ? { result: {} } : { error: SESSION_OWNER_CHANGED_ERROR }),
      };
      const initialWritePending = this.pendingInitialCommandWrites.has(id);
      if (initialWritePending) {
        this.terminalDuringInitialWrite.set(id, durableEntry);
      }
      try {
        await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, durableEntry);
        this.trackDurablePendingCommand(id, durableEntry.expiresAt);
      } catch (error) {
        this.ctx.waitUntil(
          this.ctx.storage
            .put(`${PENDING_COMMAND_KEY_PREFIX}${id}`, durableEntry)
            .then(() => {
              this.trackDurablePendingCommand(id, durableEntry.expiresAt);
              if (!initialWritePending) {
                this.completedCorrelationIds.delete(id);
              }
              const webWs = this.findWebByConnectionId(durableEntry.webConnectionId);
              if (webWs) {
                this.sendToWeb(
                  webWs,
                  exited
                    ? { type: 'response', id: durableEntry.originalId, result: {} }
                    : {
                        type: 'response',
                        id: durableEntry.originalId,
                        error: SESSION_OWNER_CHANGED_ERROR,
                      }
                );
              }
            })
            .catch(retryError => {
              if (!initialWritePending) {
                this.completedCorrelationIds.delete(id);
              }
              console.error('Failed to retry durable owner-change terminal outcome', {
                correlationId: id,
                error: retryError instanceof Error ? retryError.message : String(retryError),
              });
            })
        );
        console.error('Failed to persist durable owner-change terminal outcome', {
          correlationId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (!initialWritePending) {
        this.completedCorrelationIds.delete(id);
      }
      this.sendToWeb(
        entry.ws,
        exited
          ? { type: 'response', id: entry.originalId, result: {} }
          : {
              type: 'response',
              id: entry.originalId,
              error: SESSION_OWNER_CHANGED_ERROR,
            }
      );
    }

    this.ctx.waitUntil(
      this.finishDurablePendingCommands(
        entry =>
          entry.sessionId === sessionId && entry.targetConnectionId !== nextOwnerConnectionId,
        SESSION_OWNER_CHANGED_ERROR,
        handledIds
      )
    );
  }

  // Command error shaping

  /**
   * Compute the shaped terminal outcome for a command reply.
   * Applies catalog size guard and error normalization (CLI_UPGRADE_REQUIRED
   * mapping, CLI_COMMAND_ERROR sanitization). Pure computation — no side effects.
   */
  private shapeCommandError(
    command: string,
    result: unknown,
    error: unknown
  ): { result?: unknown; error?: unknown } {
    // Catalog size guard: oversized results must not persist their raw payload.
    if (CATALOG_DEDUPE_COMMANDS.has(command) && result !== undefined) {
      const serializedResult = JSON.stringify(result);
      const resultBytes = new TextEncoder().encode(serializedResult).byteLength;
      if (resultBytes > MAX_CATALOG_RESULT_BYTES) {
        return { error: CATALOG_TOO_LARGE_ERROR };
      }
    }

    const terminalError = mapCommandError(command, error);

    return {
      ...(result !== undefined ? { result } : {}),
      ...(terminalError !== undefined ? { error: terminalError } : {}),
    };
  }

  /**
   * Bound a terminal result so the durable storage.put never exceeds the
   * Cloudflare DO value limit. Returns the original result when under the
   * threshold, or a size-exceeded marker otherwise.
   */
  private boundDurableResult(result: unknown): unknown {
    if (result === undefined) return undefined;
    const serialized = JSON.stringify(result);
    const byteCount = new TextEncoder().encode(serialized).byteLength;
    if (byteCount <= MAX_DURABLE_RESULT_BYTES) return result;
    return { _truncated: true, bytes: byteCount };
  }

  /**
   * Detect the truncated marker returned by boundDurableResult.
   * Callers must use this to route a durable-sized result to an error
   * field so a mutationId retry does not return a false success.
   */
  private isTruncatedResult(value: unknown): boolean {
    return (
      value !== undefined &&
      value !== null &&
      typeof value === 'object' &&
      '_truncated' in value &&
      (value as Record<string, unknown>)._truncated === true
    );
  }

  // Durable pending command storage (D8)

  /**
   * Read one bounded page of the durable pending-command prefix. The entries
   * can hold large results, so no caller may list the whole prefix in one
   * call. Keys come back sorted, and `startAfter` advances past the page.
   */
  private listPendingCommandPage<T>(cursor?: string): Promise<Map<string, T>> {
    return this.ctx.storage.list<T>({
      prefix: PENDING_COMMAND_KEY_PREFIX,
      limit: PENDING_COMMAND_PAGE_SIZE,
      ...(cursor === undefined ? {} : { startAfter: cursor }),
    });
  }

  /**
   * Remember a durable entry's cleanup deadline and arm the alarm when the
   * deadline was not already in the mirror (a reply after a cold wake).
   */
  private trackDurablePendingCommand(correlationId: string, expiresAt: number): void {
    const tracked = this.durablePendingCommandExpiresAt.has(correlationId);
    this.durablePendingCommandExpiresAt.set(correlationId, expiresAt);
    if (!tracked) this.scheduleNextAlarm(Date.now());
  }

  private forgetDurablePendingCommand(correlationId: string): void {
    this.durablePendingCommandExpiresAt.delete(correlationId);
    this.durablePendingCommandRetryAt.delete(correlationId);
    this.pendingCommandTimeoutDelivered.delete(correlationId);
    this.completedCorrelationIds.delete(correlationId);
  }

  private markDurablePendingCommandRetry(correlationId: string): void {
    this.durablePendingCommandRetryAt.set(
      correlationId,
      Date.now() + PENDING_COMMAND_RETRY_BACKOFF_MS
    );
  }

  /** Earliest wake this object needs for durable pending-command cleanup. */
  private nextDurablePendingAlarmAt(now: number): number | undefined {
    let next = this.durablePendingCommandSweepMore ? now : undefined;
    for (const [correlationId, expiresAt] of this.durablePendingCommandExpiresAt) {
      let armedAt: number;
      if (expiresAt > now) {
        armedAt = expiresAt;
      } else {
        const retryAt = this.durablePendingCommandRetryAt.get(correlationId);
        armedAt = retryAt !== undefined && retryAt > now ? retryAt : now;
      }
      if (next === undefined || armedAt < next) next = armedAt;
    }
    return next;
  }

  /**
   * Drop mirror and delivery bookkeeping for ids that a full scan of the
   * durable prefix did not see. Re-read those keys in page-sized batches so a
   * concurrent write the scan passed over is kept rather than pruned.
   */
  private async reconcileDurablePendingCommandState(seen: ReadonlySet<string>): Promise<void> {
    const unseen = new Set<string>();
    for (const correlationId of this.durablePendingCommandExpiresAt.keys()) {
      if (!seen.has(correlationId)) unseen.add(correlationId);
    }
    for (const correlationId of this.pendingCommandTimeoutDelivered) {
      if (!seen.has(correlationId)) unseen.add(correlationId);
    }
    if (unseen.size === 0) return;
    const ids = [...unseen];
    for (let start = 0; start < ids.length; start += PENDING_COMMAND_PAGE_SIZE) {
      const chunk = ids.slice(start, start + PENDING_COMMAND_PAGE_SIZE);
      const keys = chunk.map(id => `${PENDING_COMMAND_KEY_PREFIX}${id}`);
      const stored = await this.ctx.storage.get<PendingCommandEntry>(keys);
      for (const correlationId of chunk) {
        const entry = stored.get(`${PENDING_COMMAND_KEY_PREFIX}${correlationId}`);
        if (!entry) {
          this.forgetDurablePendingCommand(correlationId);
        } else if (
          this.durablePendingCommandExpiresAt.has(correlationId) &&
          typeof entry.expiresAt === 'number'
        ) {
          this.durablePendingCommandExpiresAt.set(correlationId, entry.expiresAt);
        }
      }
    }
  }

  private async getDurablePendingCommand(
    correlationId: string
  ): Promise<PendingCommandEntry | undefined> {
    const entry = await this.ctx.storage.get<PendingCommandEntry>(
      `${PENDING_COMMAND_KEY_PREFIX}${correlationId}`
    );
    if (!entry) return undefined;
    if (entry.sessionId && this.isSessionDeleted(entry.sessionId)) return undefined;
    if (typeof entry.expiresAt === 'number') {
      this.trackDurablePendingCommand(correlationId, entry.expiresAt);
    }
    return entry;
  }

  private async countDurablePendingCommands(limit: number): Promise<number> {
    let count = 0;
    let cursor: string | undefined;
    while (count < limit) {
      const page = await this.listPendingCommandPage<unknown>(cursor);
      if (page.size === 0) break;
      count += page.size;
      if (page.size < PENDING_COMMAND_PAGE_SIZE) break;
      let lastKey: string | undefined;
      for (const key of page.keys()) lastKey = key;
      if (lastKey === undefined) break;
      cursor = lastKey;
    }
    return count;
  }

  private async updateDurablePendingCommandOriginalId(
    correlationId: string,
    newOriginalId: string
  ): Promise<void> {
    const entry = await this.getDurablePendingCommand(correlationId);
    if (!entry) return;
    entry.originalId = newOriginalId;
    await this.ctx.storage.put(`${PENDING_COMMAND_KEY_PREFIX}${correlationId}`, entry);
    if (typeof entry.expiresAt === 'number') {
      this.trackDurablePendingCommand(correlationId, entry.expiresAt);
    }
  }

  private async finishDurablePendingCommands(
    matches: (entry: PendingCommandEntry) => boolean,
    error: unknown,
    skipIds?: ReadonlySet<string>
  ): Promise<void> {
    const seenIds = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const entries = await this.listPendingCommandPage<PendingCommandEntry>(cursor);
      if (entries.size === 0) break;
      for (const key of entries.keys()) {
        seenIds.add(key.slice(PENDING_COMMAND_KEY_PREFIX.length));
      }
      await Promise.all(
        [...entries].flatMap(([key, entry]) => {
          const correlationId = key.slice(PENDING_COMMAND_KEY_PREFIX.length);
          if (typeof entry.expiresAt === 'number' && correlationId) {
            this.durablePendingCommandExpiresAt.set(correlationId, entry.expiresAt);
          }
          if (
            entry.state !== 'pending' ||
            !matches(entry) ||
            (entry.sessionId && this.isSessionDeleted(entry.sessionId))
          )
            return [];
          // Skip entries already delivered live by the in-memory sweep.
          // Prevents a duplicate delivery when the in-memory storage.put and
          // finishDurablePendingCommands race within separate waitUntil tasks.
          if (skipIds?.has(correlationId)) return [];
          // Claim the correlation BEFORE the durable put so a concurrent
          // sweep with a stale list snapshot cannot pass through its
          // awaited put and send after we already delivered.
          if (this.completedCorrelationIds.has(correlationId)) return [];
          this.completedCorrelationIds.add(correlationId);
          // After the durable write succeeds, deliver to a reattached web
          // socket (D8 case 3). The in-memory sweep already delivered to the
          // original socket; this path covers a socket that reconnected after
          // the original disconnected (different webConnectionId path).
          const webWs = this.findWebByConnectionId(entry.webConnectionId);
          const putPromise = this.ctx.storage
            .put(key, {
              ...entry,
              state: 'done' as const,
              error,
            })
            .then(() => {
              if (webWs) {
                this.sendToWeb(webWs, {
                  type: 'response',
                  id: entry.originalId,
                  error,
                });
              }
            })
            .catch((_error: unknown) => {
              // On storage failure: release the claim so a retry or another
              // concurrent path can deliver.  Log but do not rethrow —
              // Promise.all already rejects on unhandled rejections; the
              // caller's waitUntil catch logs upstream.
              this.completedCorrelationIds.delete(correlationId);
              console.error('Failed to persist finishDurablePendingCommands terminal outcome', {
                correlationId,
                error: _error instanceof Error ? _error.message : String(_error),
              });
            });
          return [putPromise];
        })
      );
      if (entries.size < PENDING_COMMAND_PAGE_SIZE) break;
      let lastKey: string | undefined;
      for (const key of entries.keys()) lastKey = key;
      if (lastKey === undefined) break;
      cursor = lastKey;
    }
    await this.reconcileDurablePendingCommandState(seenIds);
  }

  private scheduleDurablePendingAlarm(): void {
    this.ctx.waitUntil(this.scheduleDurablePendingAlarmNow());
  }

  /** The awaited form of `scheduleDurablePendingAlarm`, so the alarm handler sees a failed write. */
  private async scheduleDurablePendingAlarmNow(): Promise<void> {
    const expiresAt = this.nextDurablePendingAlarmAt(Date.now());
    if (expiresAt === undefined) return;
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || expiresAt < currentAlarm) {
      await this.ctx.storage.setAlarm(expiresAt);
    }
  }

  private expirePendingCommands(now: number): void {
    this.expireInMemoryPendingCommands(now);
    this.ctx.waitUntil(this.sweepDurablePendingCommands(now));
  }

  private async expirePendingCommandsForAlarm(now: number): Promise<void> {
    this.expireInMemoryPendingCommands(now);
    await this.sweepDurablePendingCommands(now, ALARM_PENDING_COMMAND_PAGE_LIMIT);
  }

  private expireInMemoryPendingCommands(now: number): void {
    for (const [id, entry] of this.pendingCommands) {
      if (entry.expiresAt > now) continue;
      this.pendingCommands.delete(id);
      // Reserve the correlationId so a concurrent finishDurablePendingCommands
      // (from failPendingCommandsForSocket/failPendingCommandsForOwnerChange)
      // does not double-deliver the same terminal response.  But if a
      // concurrent path already reserved it, skip — that path owns delivery.
      if (this.completedCorrelationIds.has(id)) continue;
      this.completedCorrelationIds.add(id);
      this.pendingCommandTimeoutDelivered.add(id);
      this.sendToWeb(entry.ws, {
        type: 'response',
        id: entry.originalId,
        error: COMMAND_EXPIRED_ERROR,
      });
    }
  }

  // Step 26: sweep durable entries one bounded page at a time. Pending entries
  // past their TTL are marked done with COMMAND_EXPIRED_ERROR; already-done
  // entries are cleaned up via deletion. A budgeted alarm sweep reads at most
  // `pageBudget` pages and resumes from the saved cursor on the next tick.
  private async sweepDurablePendingCommands(now: number, pageBudget?: number): Promise<void> {
    const budgeted = pageBudget !== undefined;
    let cursor = budgeted ? this.durablePendingCommandSweepCursor : undefined;
    let seenIds = new Set<string>();
    if (budgeted) {
      this.durablePendingCommandSweepMore = false;
      if (!this.durablePendingCommandSweepSeen) {
        this.durablePendingCommandSweepSeen = new Set();
      }
      seenIds = this.durablePendingCommandSweepSeen;
    }
    let pagesRead = 0;
    let more = false;
    try {
      while (true) {
        const entries = await this.listPendingCommandPage<PendingCommandEntry>(cursor);
        if (entries.size === 0) break;
        pagesRead++;
        for (const [key, durable] of entries) {
          const correlationId = key.slice(PENDING_COMMAND_KEY_PREFIX.length);
          if (correlationId) seenIds.add(correlationId);
          if (!durable || typeof durable.expiresAt !== 'number') continue;
          if (correlationId) {
            this.durablePendingCommandExpiresAt.set(correlationId, durable.expiresAt);
          }
          if (durable.sessionId && this.isSessionDeleted(durable.sessionId)) {
            this.ctx.storage.kv.delete(key);
            if (correlationId) this.forgetDurablePendingCommand(correlationId);
            continue;
          }
          if (durable.expiresAt > now) {
            if (correlationId) this.durablePendingCommandRetryAt.delete(correlationId);
            continue;
          }

          if (durable.state === 'pending') {
            // Entries already delivered in-memory or on an earlier tick still
            // need the durable 'done' mark, but must not send the timeout twice.
            if (this.pendingCommandTimeoutDelivered.has(correlationId)) {
              try {
                await this.ctx.storage.put(key, {
                  ...durable,
                  state: 'done',
                  error: COMMAND_EXPIRED_ERROR,
                });
                this.durablePendingCommandRetryAt.delete(correlationId);
              } catch (error: unknown) {
                this.markDurablePendingCommandRetry(correlationId);
                console.error('Failed to persist expirePendingCommands terminal outcome', {
                  event: 'durable_pending_command_timeout_write_failed',
                  errorClass: errorClass(error),
                });
              }
              continue;
            }
            // Claim the correlation BEFORE the durable put so a concurrent
            // sweep with a stale list snapshot cannot pass through its
            // awaited put and send after we already delivered.
            if (this.completedCorrelationIds.has(correlationId)) {
              this.markDurablePendingCommandRetry(correlationId);
              continue;
            }
            this.completedCorrelationIds.add(correlationId);

            try {
              await this.ctx.storage.put(key, {
                ...durable,
                state: 'done',
                error: COMMAND_EXPIRED_ERROR,
              });
              this.durablePendingCommandRetryAt.delete(correlationId);
            } catch (error: unknown) {
              // On storage failure: release the claim so a retry or another
              // concurrent path can deliver.
              this.completedCorrelationIds.delete(correlationId);
              this.markDurablePendingCommandRetry(correlationId);
              console.error('Failed to persist expirePendingCommands terminal outcome', {
                event: 'durable_pending_command_timeout_write_failed',
                errorClass: errorClass(error),
              });
              continue;
            }

            // Deliver the terminal response to a live matching web socket
            // that reconnected after the original socket disconnected (D8 case 3).
            const webWs = this.findWebByConnectionId(durable.webConnectionId);
            if (webWs) {
              this.sendToWeb(webWs, {
                type: 'response',
                id: durable.originalId,
                error: COMMAND_EXPIRED_ERROR,
              });
            }
          } else {
            // Already done and past TTL: clean up. Release the completion
            // marker so cross-sweep dedupe state does not accumulate through
            // repeated TTL cleanup.
            await this.ctx.storage.delete(key);
            if (correlationId) this.forgetDurablePendingCommand(correlationId);
          }
        }
        if (entries.size < PENDING_COMMAND_PAGE_SIZE) break;
        let lastKey: string | undefined;
        for (const key of entries.keys()) lastKey = key;
        if (lastKey === undefined) break;
        cursor = lastKey;
        if (budgeted && pagesRead >= pageBudget) {
          more = true;
          break;
        }
      }
      if (budgeted) {
        if (more) {
          this.durablePendingCommandSweepCursor = cursor;
          this.durablePendingCommandSweepMore = true;
        } else {
          this.durablePendingCommandSweepCursor = undefined;
          this.durablePendingCommandSweepMore = false;
          this.durablePendingCommandSweepSeen = undefined;
          await this.reconcileDurablePendingCommandState(seenIds);
        }
      } else {
        await this.reconcileDurablePendingCommandState(seenIds);
      }
    } catch (error: unknown) {
      if (budgeted) {
        this.durablePendingCommandSweepCursor = undefined;
        this.durablePendingCommandSweepMore = false;
        this.durablePendingCommandSweepSeen = undefined;
      }
      for (const [correlationId, expiresAt] of this.durablePendingCommandExpiresAt) {
        if (expiresAt <= now) this.markDurablePendingCommandRetry(correlationId);
      }
      console.error('Failed to sweep durable pending commands', {
        errorClass: errorClass(error),
      });
    }
  }

  private scheduleNextAlarm(now: number): void {
    this.ctx.waitUntil(this.scheduleNextAlarmNow(now));
  }

  /**
   * One-shot rebuild of the queue scheduling mirrors after an eviction. The
   * durable entries stay the source of truth; the mirrors are what the alarm
   * selects from, so a fresh object restores them before it fires or schedules.
   * The entries are merged, not replaced: a push written while the read was in
   * flight is already in KV and stays. Each mirror is attempted even when the
   * other read fails, since the queues are independent; the first failure is
   * returned so a caller can surface it after arming from what it already knows.
   * A failed read leaves its gate false so the next schedule retries. Pending
   * command entries carry large results, so their mirror rebuild reads bounded
   * pages instead of one whole-prefix list.
   */
  private async rebuildQueueMirrors(): Promise<unknown> {
    let failure: unknown;
    if (!this.readyPushRebuilt) {
      try {
        const pending = await this.ctx.storage.list<ReadyPushEntry>({
          prefix: READY_PUSH_KEY_PREFIX,
        });
        for (const [key, entry] of pending) {
          if (!entry || typeof entry.fireAt !== 'number') continue;
          const sessionId = key.slice(READY_PUSH_KEY_PREFIX.length);
          if (sessionId) this.readyPushFireAt.set(sessionId, entry.fireAt);
        }
        this.readyPushRebuilt = true;
      } catch (error: unknown) {
        console.error('Failed to rebuild readyPush mirror', { errorClass: errorClass(error) });
        failure = error;
      }
    }

    if (!this.attentionResetsRebuilt) {
      try {
        const pending = await this.ctx.storage.list<PendingAttentionResetEntry>({
          prefix: ATTENTION_RESET_KEY_PREFIX,
        });
        for (const [key, entry] of pending) {
          if (!entry || typeof entry.dueAt !== 'number') continue;
          const sessionId = key.slice(ATTENTION_RESET_KEY_PREFIX.length);
          if (sessionId) this.pendingAttentionResetAt.set(sessionId, entry.dueAt);
        }
        this.attentionResetsRebuilt = true;
      } catch (error: unknown) {
        console.error('Failed to rebuild held attention reset mirror', {
          errorClass: errorClass(error),
        });
        if (failure === undefined) failure = error;
      }
    }

    if (!this.durablePendingCommandsRebuilt) {
      try {
        const seenIds = new Set<string>();
        let cursor: string | undefined;
        while (true) {
          const entries = await this.listPendingCommandPage<PendingCommandEntry>(cursor);
          if (entries.size === 0) break;
          for (const [key, entry] of entries) {
            const correlationId = key.slice(PENDING_COMMAND_KEY_PREFIX.length);
            if (correlationId) seenIds.add(correlationId);
            if (!entry || typeof entry.expiresAt !== 'number') continue;
            if (correlationId) {
              this.durablePendingCommandExpiresAt.set(correlationId, entry.expiresAt);
            }
          }
          if (entries.size < PENDING_COMMAND_PAGE_SIZE) break;
          let lastKey: string | undefined;
          for (const key of entries.keys()) lastKey = key;
          if (lastKey === undefined) break;
          cursor = lastKey;
        }
        await this.reconcileDurablePendingCommandState(seenIds);
        this.durablePendingCommandsRebuilt = true;
      } catch (error: unknown) {
        console.error('Failed to rebuild durable pending command mirror', {
          event: 'durable_pending_command_mirror_rebuild_failed',
          errorClass: errorClass(error),
        });
        if (failure === undefined) failure = error;
      }
    }
    return failure;
  }

  /** The awaited form of `scheduleNextAlarm`, so the alarm handler sees a failed read or write. */
  private async scheduleNextAlarmNow(now: number): Promise<void> {
    // The alarm phases select their batches from these mirrors, so a cold object
    // restores them before it computes the next wake. Skip the await on a warm
    // object, where the mirrors are already complete.
    let rebuildFailure: unknown;
    if (
      !this.readyPushRebuilt ||
      !this.attentionResetsRebuilt ||
      !this.durablePendingCommandsRebuilt
    ) {
      rebuildFailure = await this.rebuildQueueMirrors();
    }

    let nextAlarmAt: number | undefined;
    for (const ws of this.ctx.getWebSockets('uts-cli')) {
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'cli') continue;
      if (attachment.grant && this.isLiveGrantSocket(ws, attachment.grant)) {
        const expiresAt = attachment.grant.expiresAt * 1000;
        if (nextAlarmAt === undefined || expiresAt < nextAlarmAt) nextAlarmAt = expiresAt;
      }
    }
    for (const ws of this.ctx.getWebSockets('web')) {
      // A socket awaiting its close handshake must not keep re-arming the alarm.
      if (ws.readyState !== WebSocket.OPEN) continue;
      const attachment = this.readAttachment(ws);
      if (attachment?.role !== 'web' || attachment.replaced === true || !attachment.grant) continue;
      const checkAt = Math.max(
        1,
        Math.min(attachment.grant.expiresAt * 1000, this.webGrantRefreshAt(attachment))
      );
      if (nextAlarmAt === undefined || checkAt < nextAlarmAt) nextAlarmAt = checkAt;
    }

    for (const lastSeen of this.lastHeartbeatAt.values()) {
      const staleAt = lastSeen + UserConnectionDO.HEARTBEAT_TIMEOUT_MS;
      if (staleAt > now && (nextAlarmAt === undefined || staleAt < nextAlarmAt)) {
        nextAlarmAt = staleAt;
      }
    }

    for (const entry of this.pendingCommands.values()) {
      if (entry.expiresAt > now && (nextAlarmAt === undefined || entry.expiresAt < nextAlarmAt)) {
        nextAlarmAt = entry.expiresAt;
      }
    }

    // Durable cleanup deadlines include completed entries. A sweep that failed
    // or skipped an overdue entry backs off instead of re-arming at `now`.
    const durablePendingAlarmAt = this.nextDurablePendingAlarmAt(now);
    if (
      durablePendingAlarmAt !== undefined &&
      (nextAlarmAt === undefined || durablePendingAlarmAt < nextAlarmAt)
    ) {
      nextAlarmAt = durablePendingAlarmAt;
    }

    for (const dueAt of this.pendingAttentionResetAt.values()) {
      const armedAt = dueAt <= now ? now : dueAt;
      if (nextAlarmAt === undefined || armedAt < nextAlarmAt) {
        nextAlarmAt = armedAt;
      }
    }

    // readyPush entries are NEVER filtered by fireAt > now: if any exists and
    // min(fireAt) <= now, arm at now (immediate fire). Arm whenever any
    // readyPush exists, even with zero heartbeat/pending candidates.
    if (this.readyPushFireAt.size > 0) {
      let minFireAt = Infinity;
      for (const fireAt of this.readyPushFireAt.values()) {
        if (fireAt < minFireAt) minFireAt = fireAt;
      }
      const readyAt = minFireAt <= now ? now : minFireAt;
      if (nextAlarmAt === undefined || readyAt < nextAlarmAt) {
        nextAlarmAt = readyAt;
      }
    }

    if (nextAlarmAt !== undefined) {
      await this.ctx.storage.setAlarm(nextAlarmAt);
    }

    // Arm first, then surface a failed rebuild: an already-mirrored due entry
    // must not lose its wake because an unrelated prefix read failed.
    if (rebuildFailure !== undefined) throw rebuildFailure;
  }

  /**
   * Every root row the aggregate emits, as `[session id, effective status]`:
   * the row's own status, or the needs-input status one of its child rows
   * hoists onto it. One entry per advertised session row, not one per session
   * id: a CLI can advertise the same session more than once, and the diff must
   * see each row the way the aggregate emits it.
   *
   * A heartbeat needs this list before and after it applies its rows, and only
   * its own rows can change in between. The list walks the in-memory session
   * lists only, so the diff does not pay `aggregateSessions`'s cost twice: no
   * socket scan, no attachment clone and no row copy.
   */
  private effectiveRootStatuses(): Array<[string, string]> {
    const hoisted = new Map<string, string>();
    for (const sessions of this.connectionSessions.values()) {
      for (const [root, status] of hoistedChildAttention(sessions)) hoisted.set(root, status);
    }
    const statuses: Array<[string, string]> = [];
    for (const [connectionId, sessions] of this.connectionSessions) {
      for (const session of sessions) {
        if (session.parentSessionId) continue;
        if (this.sessionOwners.get(session.id) !== connectionId) continue;
        statuses.push([session.id, hoisted.get(session.id) ?? session.status]);
      }
    }
    return statuses;
  }

  private aggregateSessions(): Array<
    HeartbeatSession & {
      connectionId: string;
      protocolVersion?: string;
      capabilities?: ConnectionCapabilities;
    }
  > {
    // Connection ids that still have a live CLI WebSocket. The index is
    // maintained on attach, replacement, close, heartbeat timeout and device
    // close, so this read never deserializes a CLI attachment.
    const liveConnectionIds = this.liveCliConnectionIds();

    const result: Array<
      HeartbeatSession & {
        connectionId: string;
        protocolVersion?: string;
        capabilities?: ConnectionCapabilities;
      }
    > = [];
    // A subagent raise arrives on the child row, but only root rows are
    // emitted. Hoist the child's needs-input status onto its root so the
    // session list shows NEEDS INPUT. Derived per call, so it clears when
    // the child resolves.
    // ponytail: one level deep; iterate to a fixed point if the CLI ever nests deeper.
    const hoistedStatus = new Map<string, string>();
    for (const [connectionId, sessions] of this.connectionSessions) {
      if (!liveConnectionIds.has(connectionId)) continue;
      for (const [root, status] of hoistedChildAttention(sessions)) {
        hoistedStatus.set(root, status);
      }
    }
    for (const [connectionId, sessions] of this.connectionSessions) {
      if (!liveConnectionIds.has(connectionId)) continue;
      const protocolVersion = this.connectionProtocolVersion.get(connectionId);
      const capabilities = this.connectionCapabilities.get(connectionId);
      for (const session of sessions) {
        if (session.parentSessionId) continue;
        // Owner-unique: only emit a row for a session id under its current owner,
        // so a session that has transferred owners while both CLIs are still
        // connected does not appear twice in the snapshot.
        if (this.sessionOwners.get(session.id) !== connectionId) continue;
        result.push({
          ...session,
          status: hoistedStatus.get(session.id) ?? session.status,
          connectionId,
          ...(protocolVersion ? { protocolVersion } : {}),
          ...(capabilities ? { capabilities } : {}),
          // Preserve byte-identical responses for legacy senders that never
          // include a `platform`: only forward the field when present.
          ...(session.platform ? { platform: session.platform } : {}),
        });
      }
    }
    return result;
  }
}

export function getUserConnectionDO(env: Env, params: { kiloUserId: string }) {
  return env.USER_CONNECTION_DO.getByName(params.kiloUserId);
}
