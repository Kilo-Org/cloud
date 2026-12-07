import { createHash } from 'node:crypto';

/**
 * Opaque, stable reference for one repository in Worker logs. Worker logs persist for 95 days in
 * Axiom, so a customer's private `owner/repo` name must never appear there. The hash prefix keeps
 * every line for one repository correlated; repository and installation IDs stay available on the
 * lines that already carry them.
 */
export function redactedRepoRef(repoFullName: string): string {
  const digest = createHash('sha256').update(repoFullName.trim().toLowerCase()).digest('hex');
  return `sha256:${digest.slice(0, 12)}`;
}

/** Replaces every occurrence of the repository name in free-form text, including in messages. */
export function redactRepoName(text: string, repoFullName: string): string {
  if (text.length === 0 || repoFullName.length === 0) return text;
  const escaped = repoFullName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'gi'), redactedRepoRef(repoFullName));
}
