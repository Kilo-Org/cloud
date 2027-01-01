import { parseReplaySnapshotUrl, type ReplaySnapshotSource } from '../shared/replay-snapshot.js';
import { isCodeReviewReplayOrigin } from '../shared/review-origin.js';
import type { SessionCreateRequest } from '../session/session-requests.js';

type ReplayEgressInput = {
  createdOnPlatform?: string;
  repository: SessionCreateRequest['repository'];
  runtime?: SessionCreateRequest['runtime'];
  profileNetworkSecretHosts?: readonly string[];
  snapshotOrigin?: string;
};

export class ReplayEgressPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayEgressPolicyError';
  }
}

export function replaySnapshotSource(
  repository: SessionCreateRequest['repository'],
  snapshotOrigin: string | undefined
): ReplaySnapshotSource {
  if (repository.type !== 'git') {
    throw new ReplayEgressPolicyError(
      'Code-review replay requires the generic git snapshot source'
    );
  }
  const snapshot = parseReplaySnapshotUrl(repository.url, snapshotOrigin);
  if (snapshot === null) {
    throw new ReplayEgressPolicyError(
      'Code-review replay requires a validated HTTPS sealed snapshot URL from the configured eval origin'
    );
  }
  return snapshot;
}

export function profileNetworkSecretHosts(profile: SessionCreateRequest['profile']): string[] {
  const secrets = profile?.resolved?.networkSecrets;
  if (secrets === undefined) return [];
  return Object.values(secrets).flatMap(secret => secret.allowedHosts ?? []);
}

/**
 * Fail-closed replay admission: the server owns the egress policy. The caller
 * must request allowlist mode and audit, add no hosts, and point the repository
 * at a valid sealed snapshot URL whose host is the only snapshot host.
 */
export function assertReplayEgressPolicy(input: ReplayEgressInput): ReplaySnapshotSource | null {
  if (!isCodeReviewReplayOrigin(input.createdOnPlatform)) return null;
  const snapshot = replaySnapshotSource(input.repository, input.snapshotOrigin);
  if (input.runtime?.egressMode !== 'allowlist' || input.runtime.egressAudit !== true) {
    throw new ReplayEgressPolicyError(
      'Code-review replay requires allowlist egress mode with audit enabled'
    );
  }
  if ((input.runtime.egressAllowlist?.length ?? 0) > 0) {
    throw new ReplayEgressPolicyError(
      'Code-review replay derives its egress allowlist on the server'
    );
  }
  if ((input.profileNetworkSecretHosts?.length ?? 0) > 0) {
    throw new ReplayEgressPolicyError('Code-review replay profiles cannot add egress hosts');
  }
  return snapshot;
}
