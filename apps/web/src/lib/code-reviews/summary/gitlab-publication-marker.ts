import { createHash } from 'node:crypto';

const MARKER_PATTERN = /^<!-- kilo-review-write: [a-f0-9]{64} -->[ \t]*(?:\r?\n|$)/;

export function gitLabPublicationMarker(attemptId: string): string {
  const digest = createHash('sha256').update(attemptId).digest('hex');
  return `<!-- kilo-review-write: ${digest} -->`;
}

export function readGitLabPublicationMarker(body: string): string | null {
  return body.match(MARKER_PATTERN)?.[0].trimEnd() ?? null;
}

export function stripGitLabPublicationMarker(body: string): string {
  return body.replace(MARKER_PATTERN, '');
}
