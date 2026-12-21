import 'server-only';

import {
  validateWorkspaceArtifactPath,
  type WorkspaceArtifactPathError,
} from '@kilocode/worker-utils/cloud-agent-workspace-artifacts';

/**
 * The countable event for one artifact request whose path fails the shared
 * contract. One name covers the download and delete refusals in the personal
 * and organization routers; the bounded reason code is the only field.
 */
export const ARTIFACT_PATH_REFUSED_EVENT = 'cloud_agent_artifact_path_refused';

/**
 * Count one refusal whose reason is already known. The path, session and
 * caller never enter the line. A failure to log must never throw into the
 * request path.
 */
export function countArtifactPathRefusal(reason: WorkspaceArtifactPathError): void {
  try {
    console.log(JSON.stringify({ type: ARTIFACT_PATH_REFUSED_EVENT, reason }));
  } catch {
    // Logging must never throw into the request path.
  }
}

/**
 * Count the refusal from the raw request, before the procedure's input parse
 * refuses it with BAD_REQUEST. A missing or non-string path is counted under
 * the validator's `empty` reason.
 */
export function observeArtifactPathRefusal(rawInput: unknown): void {
  if (typeof rawInput !== 'object' || rawInput === null) return;
  const relativePath = (rawInput as { relativePath?: unknown }).relativePath;
  // The validator owns the non-string refusal and reports it as `empty`.
  const result = validateWorkspaceArtifactPath(relativePath as string);
  if (result.ok) return;
  countArtifactPathRefusal(result.reason);
}
