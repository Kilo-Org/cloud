import * as z from 'zod';
import { repositoryIdKey, type RepositoryId } from './repository-id';

/**
 * The project id a stored GitLab selection entry names: a positive safe integer, or its
 * canonical decimal string. Any other value — an empty string, a leading zero, a negative
 * number, a fraction, a non-decimal string, an object — names no project, and one invalid
 * entry never drops its valid siblings.
 */
export function parseLegacyGitLabProjectId(value: unknown): number | null {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
        ? Number(value)
        : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** The manually added repository entry's own `id`, or null when the entry names none. */
export function parseGitLabManualRepositoryId(entry: unknown): number | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
  return parseLegacyGitLabProjectId(Reflect.get(entry, 'id'));
}

/** The raw selected and manually added entries a stored GitLab config carries. */
export function gitLabSelectionEntries(config: unknown): {
  selected: unknown[];
  manuallyAdded: unknown[];
} {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return { selected: [], manuallyAdded: [] };
  }
  const record = config as Record<string, unknown>;
  return {
    selected: Array.isArray(record.selected_repository_ids) ? record.selected_repository_ids : [],
    manuallyAdded: Array.isArray(record.manually_added_repositories)
      ? record.manually_added_repositories
      : [],
  };
}

/**
 * Every project id the stored config's allowlist names, deduplicated. The union of selected and
 * manually added repositories is the same set the GitLab webhook and the runtime admission use;
 * `repository_selection_mode` is ignored entirely — a legacy or omitted mode never adds a
 * wildcard, because the allowlist is the only admission source.
 */
export function configSelectedGitLabProjectIds(config: unknown): number[] {
  const { selected, manuallyAdded } = gitLabSelectionEntries(config);
  const ids = [
    ...selected.map(parseLegacyGitLabProjectId),
    ...manuallyAdded.map(parseGitLabManualRepositoryId),
  ].filter((projectId): projectId is number => projectId !== null);
  return [...new Set(ids)];
}

/**
 * Whether the stored config lists `projectId`, with the same admission rule as the GitLab webhook
 * (`gitLabReviewProjectSelected`): the union of selected and manually added repositories. A
 * project the caller already selected outside the allowlist is admitted. The legacy
 * `repository_selection_mode: 'all'` never authorizes an unlisted project.
 */
export function configAllowsGitLabProject(
  config: unknown,
  projectSelected: boolean,
  projectId: number
): boolean {
  return projectSelected || configSelectedGitLabProjectIds(config).includes(projectId);
}

/**
 * The canonical shape of a non-GitLab repository selection. Modes outside the enum fail parsing
 * so an invalid stored mode stays fail-closed.
 */
export const RepositorySelectionSchema = z.object({
  repository_selection_mode: z.enum(['all', 'selected']).optional(),
  selected_repository_ids: z.array(z.union([z.number(), z.string()])).optional(),
  manually_added_repositories: z.array(z.unknown()).optional(),
});

export type RepositorySelection = z.infer<typeof RepositorySelectionSchema>;

export type ResolvedRepositorySelection =
  | { kind: 'all' }
  | { kind: 'selected'; repositoryKeys: Set<string> };

/** The allowlist key a repository id has for a platform's admission rule. */
export function repositorySelectionKey(platform: string, repositoryId: unknown): string | null {
  if (platform === 'gitlab') {
    const projectId = parseLegacyGitLabProjectId(repositoryId);
    return projectId === null ? null : String(projectId);
  }
  if (typeof repositoryId !== 'number' && typeof repositoryId !== 'string') return null;
  return repositoryIdKey(repositoryId as RepositoryId);
}

/**
 * Resolves a stored config to its admission rule for the work-grant consent boundary.
 *
 * GitLab always uses the canonical allowlist and ignores `repository_selection_mode`. GitHub and
 * Bitbucket keep the exact repository id type in their keys; Bitbucket requires `selected`, and
 * invalid modes return null so callers fail closed.
 */
export function resolveRepositorySelection(
  config: unknown,
  platform: string
): ResolvedRepositorySelection | null {
  if (platform === 'gitlab') {
    return {
      kind: 'selected',
      repositoryKeys: new Set(configSelectedGitLabProjectIds(config).map(String)),
    };
  }
  const parsed = RepositorySelectionSchema.safeParse(config);
  if (!parsed.success) return null;
  if (parsed.data.repository_selection_mode !== 'selected') {
    return platform === 'bitbucket' ? null : { kind: 'all' };
  }
  return {
    kind: 'selected',
    repositoryKeys: new Set(
      (parsed.data.selected_repository_ids ?? []).map(id => repositoryIdKey(id as RepositoryId))
    ),
  };
}
