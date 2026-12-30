import { z } from 'zod';

import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import {
  gitlabInstanceOrigin,
  providerPrLegacyKey,
  type ProviderPrPlatform,
  type ProviderPrRef,
} from '@kilocode/app-shared/provider-review';

import { PR_REVIEW_RECENTS_KEY } from '@/lib/storage-keys';

export type RecentPr = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  lastOpenedAt: number;
  /**
   * Outcome of the most recent load attempt. `'failed'` marks an entry
   * whose last open did not produce an authorized payload; `'ok'` (or a
   * missing field on a legacy stored entry) marks a successful load.
   */
  lastResult?: 'ok' | 'failed';
  /**
   * The provider this entry belongs to. Entries stored before the
   * multi-provider recents (s7) carry no platform and read as `'github'` —
   * they were only ever written by the GitHub backfill.
   */
  platform?: ProviderPrPlatform;
  /**
   * GitLab only: the origin of the instance the entry was opened on.
   * Identity/recents only — the server re-derives the authoritative
   * instance (s2), so a stale hint never redirects, it only keeps one row
   * per instance.
   */
  instanceHint?: string;
};

const recentPrSchema = z.object({
  owner: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  lastOpenedAt: z.number(),
  lastResult: z.enum(['ok', 'failed']).optional(),
  platform: z.enum(CODE_REVIEW_PLATFORMS).optional(),
  instanceHint: z.string().optional(),
});

export const RECENT_PR_LIMIT = 10;
export const RECENTS_ENTRY_KEY = 'entries';

/** The identity one recents entry is stored, keyed, removed and marked under. */
export type RecentPrRef = {
  owner: string;
  repo: string;
  number: number;
  platform?: ProviderPrPlatform;
  instanceHint?: string;
};

/**
 * The collision-free recents key: platform, the GitLab instance origin, and
 * the lowercased repository path plus number. GitHub paths keep their existing
 * case-fold so a differently cased paste of the same PR still dedupes.
 */
export function recentPrKey(item: RecentPrRef): string {
  const platform = item.platform ?? 'github';
  const instance = platform === 'gitlab' ? gitlabInstanceOrigin(item.instanceHint) : '';
  return `${platform}|${instance}|${providerPrLegacyKey(item)}`;
}

/**
 * The provider ref a recents row navigates with. The entry's writers store the
 * `owner`/`repo`/`number` triple exactly as `providerPrTriple` splits the
 * provider path at its last separator, so folding it back with the platform
 * (legacy entries: GitHub) restores the ref losslessly.
 */
export function providerRefFromRecentPr(entry: RecentPrRef): ProviderPrRef {
  const platform: ProviderPrPlatform = entry.platform ?? 'github';
  if (platform === 'gitlab') {
    return {
      platform: 'gitlab',
      projectPath: `${entry.owner}/${entry.repo}`,
      mrIid: entry.number,
      ...(entry.instanceHint ? { instanceHint: entry.instanceHint } : {}),
    };
  }
  if (platform === 'bitbucket') {
    return {
      platform: 'bitbucket',
      workspace: entry.owner,
      repoSlug: entry.repo,
      prId: entry.number,
    };
  }
  return { platform: 'github', owner: entry.owner, repo: entry.repo, number: entry.number };
}

export function parseRecents(raw: string | null): RecentPr[] {
  if (raw == null || raw.length === 0) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.flatMap((entry): RecentPr[] => {
      const result = recentPrSchema.safeParse(entry);
      if (!result.success) {
        return [];
      }
      return [
        { ...result.data, lastResult: result.data.lastResult === 'failed' ? 'failed' : 'ok' },
      ];
    });
  } catch {
    return [];
  }
}

export function toJsonString(recents: RecentPr[]): string {
  return JSON.stringify(recents);
}

export const LEGACY_MIGRATION_SCOPE = `${PR_REVIEW_RECENTS_KEY}:legacy-migration`;
export const LEGACY_MIGRATION_MARKER_KEY = 'migrated';
export const DURABLE_LEGACY_MIGRATION_MARKER_KEY = `${PR_REVIEW_RECENTS_KEY}-legacy-migration-done`;
export const CLEAR_PENDING_MARKER_KEY = `${PR_REVIEW_RECENTS_KEY}-clear-pending`;
export const CLEAR_FENCE_SCOPE = `${PR_REVIEW_RECENTS_KEY}:clear-fence`;
export const CLEAR_FENCE_KEY = 'pending';
// In-memory queue for fence writes and removals. Clears and read-side fence
// reconciliation both mutate the two fence stores, so serializing them keeps a
// stale reconciliation from deleting a fence a newer failed clear just wrote.
export const CLEAR_FENCE_CHAIN_KEY = `${PR_REVIEW_RECENTS_KEY}:clear-fence-chain`;
