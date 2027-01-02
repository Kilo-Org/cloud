import { glanceableStatusKind } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
} from '@kilocode/app-shared/utils';

import { detectRepositoryPlatform } from '@/components/agents/new-session-repository-state';
import {
  projectOptionDisplayName,
  projectOptionKey,
} from '@/components/agents/session-list-helpers';
import { parseGitHubPrUrl } from '@/lib/github-pr-url';
import {
  DEFAULT_REPOSITORY_PLATFORM,
  isRepositoryPlatform,
  parseRepositorySelectionKey,
  type RepositoryKeyPlatform,
  toRepositorySelectionKey,
} from '@/lib/repo-key';

export {
  TODO_LIST_EMOJI_MAX_LENGTH,
  TODO_LIST_NAME_MAX_LENGTH,
  TODO_NOTES_MAX_LENGTH,
  TODO_TITLE_MAX_LENGTH,
};

type StatusSession = { status: string | null; prUrl: string | null };

/**
 * What a to-do's newest linked session is doing. A session waiting on the
 * user wins, then one still working, then its pull request, then a finished
 * run. A session with no reported status and no pull request has nothing to
 * show yet.
 */
export type TodoSessionStatus =
  | { kind: 'needsInput' }
  | { kind: 'running' }
  | { kind: 'pullRequest'; number: number | null }
  | { kind: 'done' };

/** `sessions` is newest first, as the router returns it. */
export function todoSessionStatus(sessions: readonly StatusSession[]): TodoSessionStatus | null {
  const newest = sessions[0];
  if (!newest) {
    return null;
  }
  const kind = newest.status === null ? null : glanceableStatusKind(newest.status);
  if (kind === 'needsInput') {
    return { kind: 'needsInput' };
  }
  if (kind === 'running' || kind === 'scheduled') {
    return { kind: 'running' };
  }
  if (newest.prUrl) {
    return { kind: 'pullRequest', number: parseGitHubPrUrl(newest.prUrl)?.number ?? null };
  }
  return kind === 'idle' ? { kind: 'done' } : null;
}

/** The first prompt of a session started from a to-do: its title, a blank line, its notes. */
export function todoSessionPrompt(todo: { title: string; notes: string | null }): string {
  const notes = todo.notes?.trim();
  return notes ? `${todo.title}\n\n${notes}` : todo.title;
}

/**
 * The longest prefix of `value` that fits in `maxUnits` UTF-16 code units,
 * which is what the router's `.max()` counts. A cut between the halves of a
 * surrogate pair leaves a lone high surrogate, so that unit is dropped.
 */
function capCodeUnits(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return value;
  }
  const head = value.slice(0, maxUnits);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

/**
 * A new-session draft as a to-do: the first line is the title (capped at the
 * router's limit), the rest are the notes. Null for a blank draft.
 */
export function todoFromDraft(draft: string): { title: string; notes: string | null } | null {
  const trimmed = draft.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const lineBreak = trimmed.indexOf('\n');
  const firstLine = lineBreak === -1 ? trimmed : trimmed.slice(0, lineBreak);
  const rest = lineBreak === -1 ? '' : trimmed.slice(lineBreak + 1).trim();
  return {
    title: capCodeUnits(firstLine.trim(), TODO_TITLE_MAX_LENGTH),
    notes: rest.length > 0 ? capCodeUnits(rest, TODO_NOTES_MAX_LENGTH) : null,
  };
}

/**
 * The repository picker's `platform:fullName` value for a list's stored
 * repository. A provider-qualified URL is authoritative: only rows on that
 * provider may match, and an unmatched URL keeps the same provider. Legacy
 * bare `owner/repo` values prefer a GitHub row, an unknown repository still
 * names GitHub so the selector shows what the list holds.
 */
export function todoListRepoSelection(
  gitUrl: string | null,
  repositories: readonly { platform: string; fullName: string }[]
): string {
  if (!gitUrl) {
    return '';
  }
  const platform = detectRepositoryPlatform(gitUrl);
  if (platform !== undefined) {
    const lower = projectOptionDisplayName(gitUrl).toLowerCase();
    const match = repositories.find(
      (repo): repo is { platform: RepositoryKeyPlatform; fullName: string } =>
        repo.platform === platform &&
        projectOptionDisplayName(repo.fullName).toLowerCase() === lower
    );
    return toRepositorySelectionKey(
      match ?? { platform, fullName: projectOptionDisplayName(gitUrl) }
    );
  }
  const lower = gitUrl.toLowerCase();
  const matches = repositories.filter(
    (repo): repo is { platform: RepositoryKeyPlatform; fullName: string } =>
      repo.fullName.toLowerCase() === lower && isRepositoryPlatform(repo.platform)
  );
  const match = matches.find(repo => repo.platform === DEFAULT_REPOSITORY_PLATFORM) ?? matches[0];
  return toRepositorySelectionKey(
    match ?? { platform: DEFAULT_REPOSITORY_PLATFORM, fullName: gitUrl }
  );
}

/**
 * Sessions offered for linking to a to-do: those in the list's repository when
 * it names one, never the sessions already linked. Both sides compare through
 * the project key, so the list and a session match when they name the same
 * repository in any accepted form (https, ssh, a `.git` suffix, `owner/repo`).
 */
export function todoLinkCandidates<T extends { session_id: string; git_url: string | null }>(
  sessions: readonly T[],
  options: { repository: string | null; linkedSessionIds: ReadonlySet<string> }
): T[] {
  const repository = options.repository ? projectOptionKey(options.repository) : null;
  const platform = options.repository ? detectRepositoryPlatform(options.repository) : undefined;
  return sessions.filter(
    session =>
      !options.linkedSessionIds.has(session.session_id) &&
      (repository === null ||
        (session.git_url !== null &&
          projectOptionKey(session.git_url) === repository &&
          (platform === undefined || detectRepositoryPlatform(session.git_url) === platform)))
  );
}

const PROVIDER_HOSTS = {
  github: 'github.com',
  gitlab: 'gitlab.com',
  bitbucket: 'bitbucket.org',
} satisfies Record<RepositoryKeyPlatform, string>;

/** The canonical provider URL a list stores for a picker `platform:fullName` value. */
export function todoListGitUrl(selection: string): string | null {
  const parsed = parseRepositorySelectionKey(selection);
  if (parsed === null) {
    return null;
  }
  return `https://${PROVIDER_HOSTS[parsed.platform]}/${parsed.fullName}`;
}
