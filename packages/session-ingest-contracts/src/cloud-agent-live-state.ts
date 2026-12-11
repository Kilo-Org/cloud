import { z } from 'zod';
import { cloudAgentSessionIdSchema } from './cloud-agent-session-scope';

/**
 * One live-state publication the Session DO sends to session-ingest for the
 * owning user's browser sockets. Every kind is a replacement snapshot or a
 * read trigger, so a replayed or out-of-order frame converges with the
 * bootstrap read instead of duplicating rows.
 *
 * The producer always sends the sandbox snapshot; session-ingest decides
 * whether the frame may carry it. A personal session's frame keeps it; an
 * organization session's frame is a routing-only read trigger, because the
 * account-wide socket must not deliver the snapshot the organization read
 * authorizes per recipient.
 *
 * `sandbox` stays opaque here: session-ingest owns the transport and the web
 * client validates the snapshot with its own schema, so this package does not
 * duplicate the sandbox-status domain shape.
 */
export const cloudAgentLiveStateUpdateSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('wakeup'),
      cloudAgentSessionId: cloudAgentSessionIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('background-activity'),
      cloudAgentSessionId: cloudAgentSessionIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('sandbox-status'),
      cloudAgentSessionId: cloudAgentSessionIdSchema,
      /**
       * The worktree whose sandbox this is; chats of one worktree share it, so
       * a client whose page shows another chat of the same worktree still
       * applies the snapshot. Null for a standalone session.
       */
      worktreeId: z.string().nullable(),
      sandbox: z.unknown(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('roster'),
      cloudAgentSessionId: cloudAgentSessionIdSchema,
    })
    .strict(),
]);
export type CloudAgentLiveStateUpdate = z.infer<typeof cloudAgentLiveStateUpdateSchema>;

/**
 * A publication larger than this is dropped instead of fanned out to every
 * browser socket; the largest legitimate frame (a sandbox snapshot) is below.
 */
export const MAX_CLOUD_AGENT_LIVE_STATE_BYTES = 32 * 1024;

export const publishCloudAgentSessionLiveStateSchema = z
  .object({
    kiloUserId: z.string().min(1),
    update: cloudAgentLiveStateUpdateSchema,
  })
  .strict();
export type PublishCloudAgentSessionLiveStateParams = z.infer<
  typeof publishCloudAgentSessionLiveStateSchema
>;

/**
 * The identity the Cloud Agent producer publication carries over its HTTP transport. It is the
 * Session DO's own registration, so the receiver can prove the exact owner, both session ids, the
 * tenant and the workspace instead of trusting the frame's routing fields alone. The retired
 * binding passed only the owner; a loopback caller of that binding did not have to be Cloud Agent
 * Next, which is why the HTTP route demands its own STS workload scope.
 */
export const cloudAgentLiveStateIdentitySchema = z
  .object({
    kiloUserId: z.string().min(1).max(256),
    kiloSessionId: z.string().min(1).max(256),
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    organizationId: z.string().min(1).max(256).nullable(),
    /** The workspace whose sandbox and roster this session belongs to; null when standalone. */
    worktreeId: z.string().min(1).max(256).nullable(),
  })
  .strict();
export type CloudAgentLiveStateIdentity = z.infer<typeof cloudAgentLiveStateIdentitySchema>;

export const publishCloudAgentLiveStateRequestSchema = z
  .object({
    version: z.literal(1),
    identity: cloudAgentLiveStateIdentitySchema,
    update: cloudAgentLiveStateUpdateSchema,
  })
  .strict();
export type PublishCloudAgentLiveStateRequest = z.infer<
  typeof publishCloudAgentLiveStateRequestSchema
>;

/**
 * The wire payloads the browser receives as `{ type: 'system', event, data }`.
 * `v` lets a future field grow without a new event name.
 *
 * A wakeup frame is a read trigger, not a snapshot: the browser invalidates the
 * exact `getWakeup` key, and the authorized read returns the wakeup, including
 * its prompt. The frame carries only what selects that key, so the prompt never
 * fans out.
 */
export const cloudWakeupUpdatedEventSchema = z.object({
  v: z.literal(1),
  cloudAgentSessionId: z.string(),
  /**
   * The session's organization at publication time. An organization frame is
   * delivered only to sockets whose organization reads are not restricted; a
   * personal one may go to every socket of the owner.
   */
  organizationId: z.string().nullable(),
});
export type CloudWakeupUpdatedEvent = z.infer<typeof cloudWakeupUpdatedEventSchema>;

export const cloudBackgroundActivityChangedEventSchema = z.object({
  v: z.literal(1),
  cloudAgentSessionId: z.string(),
  organizationId: z.string().nullable(),
});
export type CloudBackgroundActivityChangedEvent = z.infer<
  typeof cloudBackgroundActivityChangedEventSchema
>;

export const cloudSandboxStatusEventSchema = z.object({
  v: z.literal(1),
  cloudAgentSessionId: z.string(),
  /** Shared worktree scope; an older producer omits it and the client keys by session. */
  worktreeId: z.string().nullable().optional(),
  organizationId: z.string().nullable(),
  /**
   * Present on a personal frame only. An organization frame is a read trigger:
   * the snapshot stays on the authorized `getSandboxStatus` read, so the
   * account-wide socket never carries it.
   */
  sandbox: z.unknown().optional(),
});
export type CloudSandboxStatusEvent = z.infer<typeof cloudSandboxStatusEventSchema>;

/**
 * A tenant-scoped roster read trigger. A hosted chat has no legacy row, so a
 * session event about the chat cannot add it to or remove it from the sidebar;
 * this frame tells one tenant's roster to read its own exact list when a hosted
 * summary becomes readable. It carries the authorized workspace, not a session
 * id: the workspace sidebar refreshes its own hosted summary and tab read for
 * that workspace, while the remote CLI roster reads by tenant. The read is the
 * authority in both cases.
 */
export const cloudRosterChangedEventSchema = z.object({
  v: z.literal(1),
  organizationId: z.string().nullable(),
  /** The session's workspace; null or absent for a standalone chat. */
  worktreeId: z.string().nullable().optional(),
});
export type CloudRosterChangedEvent = z.infer<typeof cloudRosterChangedEventSchema>;
