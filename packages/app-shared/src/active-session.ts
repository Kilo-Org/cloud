import * as z from 'zod';

/**
 * Sentinel `connectionId` for cloud-agent rows merged into active-session
 * responses. Real CLI connection ids are generated and never equal this
 * literal.
 */
export const CLOUD_AGENT_CONNECTION_ID = 'cloud-agent';

/**
 * Canonical needs-input attention statuses. Every surface classifies stored
 * attention with this vocabulary so the overlay cannot drift.
 */
export const ATTENTION_STATUS_KINDS = ['question', 'permission'] as const;
export type AttentionStatusKind = (typeof ATTENTION_STATUS_KINDS)[number];

const ATTENTION_STATUS_KIND_SET: ReadonlySet<string> = new Set(ATTENTION_STATUS_KINDS);

/** True when `value` is one of the canonical stored-attention statuses. */
export function isAttentionStatusKind(
  value: string | null | undefined
): value is AttentionStatusKind {
  return value != null && ATTENTION_STATUS_KIND_SET.has(value);
}

/**
 * Overlay stored attention (`question`/`permission`) onto a live heartbeat
 * status. Non-attention stored values yield to live so busy/idle remain
 * authoritative while the CLI is connected.
 */
export function resolveActiveSessionStatus(
  liveStatus: string,
  storedStatus: string | null | undefined
): string {
  return isAttentionStatusKind(storedStatus) ? storedStatus : liveStatus;
}

/**
 * Client-side equivalent of {@link resolveActiveSessionStatus} for nullable
 * live statuses, returning an empty string when neither value is present.
 */
export function effectiveActiveSessionStatus(
  liveStatus: string | null | undefined,
  storedStatus: string | null | undefined
): string {
  return isAttentionStatusKind(storedStatus) ? storedStatus : (liveStatus ?? '');
}

/**
 * Capabilities advertised by the CLI connection that owns a session. Omitted
 * when the owning connection's latest heartbeat did not include a capabilities
 * object (legacy CLI, or a CLI that predates the field).
 */
export const activeSessionCapabilitiesSchema = z
  .object({
    attachments: z.boolean().optional(),
  })
  .optional();
export type ActiveSessionCapabilities = z.infer<typeof activeSessionCapabilitiesSchema>;

/**
 * The `attachments` capability a CLI reports through its sessions or instances.
 * Unknown (`undefined`/`null`) is optimistic: the CLI may still receive files.
 */
export type CliAttachmentsCapabilities =
  | {
      attachments?: boolean | null | undefined;
    }
  | null
  | undefined;

/** Only an explicit `attachments: false` marks a CLI incapable of files. */
export function cliAttachmentsCapable(capabilities: CliAttachmentsCapabilities): boolean {
  return capabilities?.attachments !== false;
}

/** File payloads are blocked only for an explicitly incapable CLI. */
export function cliAttachmentsBlocked(
  capabilities: CliAttachmentsCapabilities,
  hasFiles: boolean
): boolean {
  return hasFiles && !cliAttachmentsCapable(capabilities);
}

/**
 * ISO-8601 wake time for a `scheduled` session. An explicit null from a
 * producer that serializes the absent field reads as absent, matching the
 * SDK's wire parsing.
 */
export const activeSessionScheduledAtSchema = z.string().optional().catch(undefined);

/** Shared active-session wire fields consumed by the web and SDK schemas. */
export const activeSessionWireFields = {
  scheduledAt: activeSessionScheduledAtSchema,
  capabilities: activeSessionCapabilitiesSchema,
};
