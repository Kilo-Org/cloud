/**
 * The single source of truth for code-review repository selection.
 *
 * Work-grant consent, runtime admission, GitLab enrollment and webhook
 * reconciliation all interpret a stored config through this module, so they
 * cannot drift on which repositories a selection authorizes.
 */
import { CodeReviewAgentConfigSchema } from '@kilocode/db/schema-types';
import { repositoryIdKey, type RepositoryId } from './repository-id';

const selectionModeSchema = CodeReviewAgentConfigSchema.shape.repository_selection_mode;
const selectedRepositoryIdsSchema = CodeReviewAgentConfigSchema.shape.selected_repository_ids;

/** The normalized repository selection one stored config authorizes. */
export type RepositorySelection =
  | { kind: 'all' }
  | { kind: 'selected'; allowed: ReadonlySet<string> }
  | { kind: 'invalid' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectionArray(config: unknown, key: string): unknown[] {
  if (!isRecord(config)) return [];
  const value = config[key];
  return Array.isArray(value) ? value : [];
}

/**
 * The project id a stored selection entry names, under the one admission rule the runtime and the
 * enrolment share: a positive safe integer, or its canonical decimal string. Any other value —
 * an empty string, a negative number, a fraction, a non-decimal string, an object — names no
 * project, and one invalid entry never drops its valid siblings.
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
function manualRepositoryId(entry: unknown): number | null {
  if (!isRecord(entry)) return null;
  return parseLegacyGitLabProjectId(entry.id);
}

/** Stored manually-added repository entries, tolerating malformed siblings. */
export function configManuallyAddedRepositories(config: unknown): unknown[] {
  return selectionArray(config, 'manually_added_repositories');
}

/** Every valid project id named by the stored manually-added repository entries, deduplicated. */
export function configManuallyAddedGitLabProjectIds(config: unknown): number[] {
  const ids = configManuallyAddedRepositories(config)
    .map(manualRepositoryId)
    .filter((projectId): projectId is number => projectId !== null);
  return [...new Set(ids)];
}

/**
 * Every project id the stored config's allowlist names, deduplicated. The union of selected and
 * manually added repositories is the same set the GitLab webhook and the runtime admission use;
 * the legacy `repository_selection_mode: 'all'` adds no wildcard, because there is no allowlist.
 */
export function configSelectedGitLabProjectIds(config: unknown): number[] {
  const ids = [
    ...selectionArray(config, 'selected_repository_ids').map(parseLegacyGitLabProjectId),
    ...configManuallyAddedGitLabProjectIds(config),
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
 * Parse one stored config into the allowlist its platform runtime enforces.
 *
 * GitLab is always an allowlist: the union of selected and manually added project ids,
 * regardless of the legacy mode key. GitHub treats an absent or `all` mode as unrestricted,
 * while `selected` mode must carry a valid id array or fails closed. Bitbucket only accepts
 * `selected` mode and fails closed otherwise. GitHub and Bitbucket ids match by exact type
 * (`repositoryIdKey`), never by string coercion.
 */
export function parseRepositorySelection(config: unknown, platform: string): RepositorySelection {
  if (platform === 'gitlab') {
    const allowed = new Set<string>();
    for (const projectId of configSelectedGitLabProjectIds(config)) {
      allowed.add(repositoryIdKey(projectId));
    }
    return { kind: 'selected', allowed };
  }

  if (!isRecord(config)) return { kind: 'invalid' };
  const mode = selectionModeSchema.safeParse(config.repository_selection_mode);
  if (!mode.success) return { kind: 'invalid' };

  if (platform === 'bitbucket' && mode.data !== 'selected') return { kind: 'invalid' };
  if (mode.data !== 'selected') return { kind: 'all' };

  const selected = selectedRepositoryIdsSchema.safeParse(config.selected_repository_ids);
  if (!selected.success || !Array.isArray(selected.data)) return { kind: 'invalid' };

  const allowed = new Set<string>();
  for (const repositoryId of selected.data) {
    allowed.add(repositoryIdKey(repositoryId as RepositoryId));
  }
  return { kind: 'selected', allowed };
}

/** Whether a parsed selection admits one repository id with its exact type. */
export function selectionAllowsRepository(
  selection: RepositorySelection,
  repositoryId: RepositoryId
): boolean {
  if (selection.kind === 'all') return true;
  if (selection.kind === 'invalid') return false;
  return selection.allowed.has(repositoryIdKey(repositoryId));
}
