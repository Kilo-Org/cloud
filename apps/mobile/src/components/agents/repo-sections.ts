import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';

import {
  REPO_PLATFORM_LABEL_KEYS,
  type RepoOption,
  type RepoPickerSection,
} from '@/lib/picker-bridge';
import { toRepositoryLookupKey } from '@/lib/repo-key';

export type { RepoOption } from '@/lib/picker-bridge';

/**
 * Assemble the picker's grouped sections: a "Recently used" section over the
 * recents, then one provider section per platform (in CODE_REVIEW_PLATFORMS order)
 * over the provider's non-recent rows. Each recent row appears once (under
 * recents), and Bitbucket only appears when it has rows.
 */
export function buildRepoSections({
  repositories,
  recents,
}: {
  repositories: RepoOption[];
  recents: RepoOption[];
}): RepoPickerSection[] {
  const recentKeys = new Set(recents.map(repo => toRepositoryLookupKey(repo)));
  const sections: RepoPickerSection[] = [];
  if (recents.length > 0) {
    sections.push({
      key: 'recents',
      titleKey: 'agentChat.newSession.recentlyUsed',
      repos: recents,
    });
  }
  for (const platform of CODE_REVIEW_PLATFORMS) {
    const repos = repositories.filter(
      repo => repo.platform === platform && !recentKeys.has(toRepositoryLookupKey(repo))
    );
    if (repos.length > 0) {
      sections.push({
        key: platform,
        titleKey: REPO_PLATFORM_LABEL_KEYS[platform],
        repos,
      });
    }
  }
  return sections;
}
