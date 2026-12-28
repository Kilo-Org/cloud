/**
 * A repository identifier as the platform reports it: numeric for GitHub and
 * GitLab, a UUID string for Bitbucket.
 *
 * Storage and the review trigger match the exact value and type, so every
 * lookup that combines stored IDs must keep the type. `17` and `"17"` are two
 * different repositories.
 */
export type RepositoryId = number | string;

/** A map or set key that keeps the repository ID type. */
export function repositoryIdKey(repositoryId: RepositoryId): string {
  return `${typeof repositoryId === 'number' ? 'n' : 's'}:${repositoryId}`;
}
