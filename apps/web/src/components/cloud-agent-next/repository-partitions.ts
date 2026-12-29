import type { RepositoryOption } from '@/components/shared/RepositoryCombobox';
import {
  detectGitPlatform,
  extractRepoFromGitUrl,
  findAllGitPlatformUrls,
} from './utils/git-utils';

export type RepositoryPartitions = {
  githubRepoGroups: Record<string, RepositoryOption[]>;
  hasMultipleGitHubAccounts: boolean;
  gitlabRepos: RepositoryOption[];
  bitbucketRepos: RepositoryOption[];
  otherRepos: RepositoryOption[];
  filteredUnifiedRepos: RepositoryOption[];
};

export function repositoryOptionKey(repo: RepositoryOption): string {
  return `${repo.platform ?? 'other'}:${repo.platformIntegrationId ?? ''}:${repo.id}`;
}

export function partitionRepositories(
  unifiedRepositories: RepositoryOption[],
  recentRepos: RepositoryOption[]
): RepositoryPartitions {
  const recentKeys = new Set(recentRepos.map(repositoryOptionKey));
  const githubRepoGroups = Object.create(null) as Record<string, RepositoryOption[]>;
  const gitlabRepos: RepositoryOption[] = [];
  const bitbucketRepos: RepositoryOption[] = [];
  const otherRepos: RepositoryOption[] = [];
  const filteredUnifiedRepos: RepositoryOption[] = [];

  for (const repo of unifiedRepositories) {
    if (recentKeys.has(repositoryOptionKey(repo))) continue;

    filteredUnifiedRepos.push(repo);

    if (repo.platform === 'github') {
      const account = repo.platformAccountLogin ?? 'GitHub';
      const group = githubRepoGroups[account];
      if (group) {
        group.push(repo);
      } else {
        githubRepoGroups[account] = [repo];
      }
    } else if (repo.platform === 'gitlab') {
      gitlabRepos.push(repo);
    } else if (repo.platform === 'bitbucket') {
      bitbucketRepos.push(repo);
    } else {
      otherRepos.push(repo);
    }
  }

  return {
    githubRepoGroups,
    hasMultipleGitHubAccounts: Object.keys(githubRepoGroups).length > 1,
    gitlabRepos,
    bitbucketRepos,
    otherRepos,
    filteredUnifiedRepos,
  };
}

/**
 * A component-local lookup from the current repository array.
 *
 * Entries are keyed by provider and lowercased full name so a prompt URL only
 * scans the repositories for its own provider. A key with more than one
 * repository is stored as `null`: duplicate matches (for example the same
 * GitHub repository connected through two accounts) are ambiguous and must
 * not select either entry.
 */
export type RepositoryLookup = {
  byPlatformAndFullName: ReadonlyMap<string, RepositoryOption | null>;
  byFullName: ReadonlyMap<string, RepositoryOption | null>;
};

function lookupKey(platform: string | undefined, fullName: string): string {
  return `${platform ?? 'other'}:${fullName.toLowerCase()}`;
}

function recordLookup(
  map: Map<string, RepositoryOption | null>,
  key: string,
  repo: RepositoryOption
): void {
  if (map.has(key)) {
    map.set(key, null);
  } else {
    map.set(key, repo);
  }
}

export function buildRepositoryLookup(repositories: readonly RepositoryOption[]): RepositoryLookup {
  const byPlatformAndFullName = new Map<string, RepositoryOption | null>();
  const byFullName = new Map<string, RepositoryOption | null>();

  for (const repo of repositories) {
    const fullName = repo.fullName.toLowerCase();
    recordLookup(byPlatformAndFullName, lookupKey(repo.platform, fullName), repo);
    recordLookup(byFullName, fullName, repo);
  }

  return { byPlatformAndFullName, byFullName };
}

export function findRepositoryByFullName(
  lookup: RepositoryLookup,
  fullName: string,
  platform: RepositoryOption['platform'] | null | undefined
): RepositoryOption | undefined {
  const normalizedName = fullName.toLowerCase();
  const match =
    platform === null
      ? lookup.byFullName.get(normalizedName)
      : lookup.byPlatformAndFullName.get(lookupKey(platform, normalizedName));
  return match ?? undefined;
}

export function findRepositoryForUrl(
  lookup: RepositoryLookup,
  url: string
): RepositoryOption | undefined {
  const fullName = extractRepoFromGitUrl(url);
  if (!fullName) return undefined;
  return findRepositoryByFullName(lookup, fullName, detectGitPlatform(url));
}

export type PromptRepositoryMatch = {
  lookup: RepositoryLookup;
  repository: RepositoryOption;
  matchedUrl: string;
  start: number;
  end: number;
  prefix: string;
  boundary: string;
};

export function findPromptRepositoryMatch(
  lookup: RepositoryLookup,
  prompt: string
): PromptRepositoryMatch | undefined {
  for (const url of findAllGitPlatformUrls(prompt)) {
    const repository = findRepositoryForUrl(lookup, url);
    if (!repository) continue;
    const start = prompt.indexOf(url);
    if (start === -1) continue;
    const end = start + url.length;
    return {
      lookup,
      repository,
      matchedUrl: url,
      start,
      end,
      prefix: prompt.slice(0, end),
      boundary: prompt.charAt(end),
    };
  }
  return undefined;
}

/**
 * Resolve the repository named by the first matching URL in a prompt.
 *
 * Once a URL matches, ordinary edits after its boundary reuse the cached
 * match instead of rescanning the unchanged completed URL prefix. Any edit to
 * the prefix or boundary, a repository data change (new lookup identity), or
 * an explicit re-evaluation passes a fresh result.
 */
export function resolvePromptRepositoryMatch(
  lookup: RepositoryLookup,
  prompt: string,
  previous: PromptRepositoryMatch | undefined
): PromptRepositoryMatch | undefined {
  if (
    previous &&
    previous.lookup === lookup &&
    prompt.length >= previous.end &&
    prompt.charAt(previous.end) === previous.boundary &&
    prompt.slice(0, previous.end) === previous.prefix &&
    prompt.indexOf(previous.matchedUrl) === previous.start
  ) {
    return previous;
  }
  return findPromptRepositoryMatch(lookup, prompt);
}

export const REPOSITORY_PICKER_HEADING_HEIGHT = 28;
export const REPOSITORY_PICKER_ROW_HEIGHT = 32;
export const REPOSITORY_PICKER_OVERSCAN = 3;
export const REPOSITORY_PICKER_VIEWPORT_HEIGHT = 256;

export type RepositoryPickerGroup = {
  id: string;
  heading?: string;
  repositories: RepositoryOption[];
};

export function buildRepositoryPickerGroups(
  partitions: RepositoryPartitions,
  recentRepos: RepositoryOption[],
  showGrouped: boolean
): RepositoryPickerGroup[] {
  const groups: RepositoryPickerGroup[] = [];

  if (recentRepos.length > 0) {
    groups.push({ id: 'recent', heading: 'Recently used', repositories: recentRepos });
  }

  if (showGrouped) {
    for (const [accountLogin, repositories] of Object.entries(partitions.githubRepoGroups)) {
      if (repositories.length === 0) continue;
      groups.push({
        id: `github:${accountLogin}`,
        heading: accountLogin,
        repositories,
      });
    }
    if (partitions.gitlabRepos.length > 0) {
      groups.push({ id: 'gitlab', heading: 'GitLab', repositories: partitions.gitlabRepos });
    }
    if (partitions.bitbucketRepos.length > 0) {
      groups.push({
        id: 'bitbucket',
        heading: 'Bitbucket',
        repositories: partitions.bitbucketRepos,
      });
    }
    if (partitions.otherRepos.length > 0) {
      groups.push({ id: 'other', heading: 'Other', repositories: partitions.otherRepos });
    }
  } else {
    groups.push({ id: 'all', repositories: partitions.filteredUnifiedRepos });
  }

  return groups;
}

function scoreToken(text: string, token: string): number {
  const substringIndex = text.indexOf(token);
  if (substringIndex !== -1) {
    const atBoundary = substringIndex === 0 || /[\s/_.:-]/.test(text.charAt(substringIndex - 1));
    return 100 + (atBoundary ? 50 : 0) + Math.max(0, 40 - substringIndex);
  }

  let textIndex = 0;
  let score = 0;
  let consecutive = 0;
  for (const character of token) {
    const foundAt = text.indexOf(character, textIndex);
    if (foundAt === -1) return 0;
    if (foundAt === textIndex) {
      consecutive += 1;
      score += 1 + consecutive;
    } else {
      consecutive = 0;
      score += 1;
    }
    textIndex = foundAt + 1;
  }
  return score;
}

export function scoreRepositorySearch(repo: RepositoryOption, query: string): number {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return 1;
  const text =
    `${repo.fullName} ${repo.platformAccountLogin ?? ''} ${repo.githubAppType ?? ''} ${repo.platformIntegrationId ?? ''}`.toLowerCase();
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  let total = 0;
  for (const token of tokens) {
    const score = scoreToken(text, token);
    if (score <= 0) return 0;
    total += score;
  }
  return total;
}

export function filterRepositoryPickerGroups(
  groups: readonly RepositoryPickerGroup[],
  query: string
): RepositoryPickerGroup[] {
  if (!query.trim()) {
    return groups.map(group => ({ ...group, repositories: [...group.repositories] }));
  }

  const filtered: RepositoryPickerGroup[] = [];
  for (const group of groups) {
    const scored = group.repositories
      .map((repo, index) => ({ repo, index, score: scoreRepositorySearch(repo, query) }))
      .filter(item => item.score > 0)
      .sort((left, right) => right.score - left.score || left.index - right.index);
    if (scored.length === 0) continue;
    filtered.push({
      ...group,
      repositories: scored.map(item => item.repo),
    });
  }
  return filtered;
}

export type RepositoryPickerOptionEntry = {
  type: 'option';
  key: string;
  repo: RepositoryOption;
  optionIndex: number;
  top: number;
  height: number;
};

export type RepositoryPickerHeadingEntry = {
  type: 'heading';
  key: string;
  heading: string;
  top: number;
  height: number;
};

export type RepositoryPickerLayoutEntry =
  | RepositoryPickerOptionEntry
  | RepositoryPickerHeadingEntry;

export type RepositoryPickerLayout = {
  entries: RepositoryPickerLayoutEntry[];
  options: RepositoryPickerOptionEntry[];
  totalHeight: number;
};

export function buildRepositoryPickerLayout(
  groups: readonly RepositoryPickerGroup[],
  query: string
): RepositoryPickerLayout {
  const filteredGroups = filterRepositoryPickerGroups(groups, query);
  const entries: RepositoryPickerLayoutEntry[] = [];
  const options: RepositoryPickerOptionEntry[] = [];
  let top = 0;
  let optionIndex = 0;

  for (const group of filteredGroups) {
    if (group.heading) {
      entries.push({
        type: 'heading',
        key: `heading:${group.id}`,
        heading: group.heading,
        top,
        height: REPOSITORY_PICKER_HEADING_HEIGHT,
      });
      top += REPOSITORY_PICKER_HEADING_HEIGHT;
    }
    for (const repo of group.repositories) {
      const option: RepositoryPickerOptionEntry = {
        type: 'option',
        key: `option:${group.id}:${repositoryOptionKey(repo)}:${optionIndex}`,
        repo,
        optionIndex,
        top,
        height: REPOSITORY_PICKER_ROW_HEIGHT,
      };
      entries.push(option);
      options.push(option);
      top += REPOSITORY_PICKER_ROW_HEIGHT;
      optionIndex += 1;
    }
  }

  return { entries, options, totalHeight: top };
}
