import { z } from 'zod';

/**
 * Sentinel `connectionId` for cloud-agent rows merged into `activeSessions.list`
 * when `includeCloudAgentSessions` is on. Real CLI connection ids are generated
 * and never equal this literal.
 */
export const CLOUD_AGENT_CONNECTION_ID = 'cloud-agent';

/**
 * The statuses that mean an agent is waiting for the user: a `question` asks
 * for a typed answer, a `permission` asks for an approval. `retry` is a
 * transient state and intentionally excluded.
 */
export const ATTENTION_STATUSES = ['question', 'permission'] as const;

/** Whether a status is one of the user-attention statuses. */
export function isAttentionStatus(status: string | null | undefined): boolean {
  return status === 'question' || status === 'permission';
}

/**
 * Prefer stored attention over live idle/busy so released-CLI heartbeats do
 * not clear NEEDS INPUT. Non-attention stored values yield to live.
 */
export function resolveEffectiveStatus(
  live: string | null | undefined,
  stored: string | null | undefined
): string {
  if (stored != null && isAttentionStatus(stored)) {
    return stored;
  }
  return live ?? '';
}

/**
 * Capabilities advertised by the CLI connection that owns a session. Unknown
 * capability keys are stripped so consumers never see a flag the cloud did
 * not advertise.
 */
export const activeSessionCapabilitiesSchema = z
  .object({
    attachments: z.boolean().optional(),
  })
  .optional();
export type ActiveSessionCapabilities = z.infer<typeof activeSessionCapabilitiesSchema>;

/**
 * The canonical active-session wire fields shared by every surface.
 *
 * `scheduledAt` reads an explicit null from a producer that serializes the
 * absent field the same as an absent key. Consumers combine this shape with
 * their own object mode: the SDK keeps unknown worker keys (`.passthrough()`),
 * while the web router adds `connectionId` and strips undeclared worker keys.
 */
export const activeSessionWireShape = {
  id: z.string(),
  status: z.string(),
  title: z.string(),
  gitUrl: z.string().optional(),
  gitBranch: z.string().optional(),
  parentSessionId: z.string().optional(),
  /**
   * ISO-8601 wake time for a `scheduled` session, as advertised by the owning
   * CLI in its `sessions.list` / `sessions.heartbeat` payload. Absent when the
   * CLI reports `scheduled` without a wake time, and an explicit null from a
   * producer that serializes the absent field reads the same way.
   */
  scheduledAt: z.string().optional().catch(undefined),
  capabilities: activeSessionCapabilitiesSchema,
  /** Platform that created the session; legacy CLIs omit it. */
  platform: z.string().optional(),
};
