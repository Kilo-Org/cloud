/**
 * The attachments capability a CLI reports through its sessions or instances.
 * Unknown (`undefined`/`null`) is optimistic: the CLI may still receive files.
 */
export type CliAttachmentsCapabilities =
  | {
      attachments?: boolean | null;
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
