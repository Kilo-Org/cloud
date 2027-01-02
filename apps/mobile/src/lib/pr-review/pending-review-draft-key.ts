import {
  gitlabInstanceOrigin,
  type GitLabMrRef,
  type ProviderPrRef,
  providerPrScopedKey,
} from '@kilocode/app-shared/provider-review';

import { providerStatusOrganizationId } from '@/lib/hooks/provider-status-query';
import { prReviewDraftKey } from '@/lib/persist/drafts';
import { providerPrTriple } from '@/lib/pr-review/provider-pr-ref';

/**
 * Draft entity key for one pull request, with both path segments lowercased —
 * the same normalization `recent-prs.ts` and `viewed-files.ts` apply to their
 * `owner/repo#number` keys. Reaching one PR through `Kilo-Org/cloud` and
 * through `kilo-org/cloud` therefore uses ONE queue, not two.
 */
export function pendingReviewDraftKey(owner: string, repo: string, number: number): string {
  return prReviewDraftKey(owner.toLowerCase(), repo.toLowerCase(), number);
}

export type ProviderPendingReviewDraftKeyOptions = {
  /** Selected organization, normalized so personal/blank scopes share one key. */
  readonly organizationId?: string | null;
  /**
   * The GitLab instance origin the active connection resolved to. When known it
   * overrides the route hint (which may be absent) for the identity fold.
   */
  readonly resolvedInstanceUrl?: string | null;
};

function providerPendingReviewOrganizationSuffix(
  organizationId: string | null | undefined
): string {
  return `@${JSON.stringify(['scope', providerStatusOrganizationId(organizationId)])}`;
}

function normalizeProviderPendingReviewDraftKeyOptions(
  value: ProviderPendingReviewDraftKeyOptions | string | null | undefined,
  resolvedInstanceUrl: string | null | undefined
): ProviderPendingReviewDraftKeyOptions {
  if (value instanceof Object) {
    return value;
  }
  return { organizationId: value, resolvedInstanceUrl };
}

function gitlabRefWithResolvedOrigin(
  ref: GitLabMrRef,
  resolvedInstanceUrl: string | null | undefined
): GitLabMrRef {
  const origin = gitlabInstanceOrigin(resolvedInstanceUrl ?? undefined);
  return origin ? { ...ref, instanceHint: origin } : ref;
}

/**
 * Draft entity key for one PR/MR on ANY provider (s6, identity rule 17). The
 * GitHub arm returns the legacy `pendingReviewDraftKey` bytes unchanged, so a
 * queue persisted before the provider surface keeps loading. Every non-GitHub
 * arm folds the s1 collision-free `providerPrRefKey` into the same key plus the
 * normalized organization scope, so a GitLab MR and a same-numbered GitHub PR —
 * and one project reached by different organizations or GitLab instances —
 * can never share a queue. A server-resolved GitLab instance origin overrides
 * the route hint when known.
 */
export function providerPendingReviewDraftKey(
  ref: ProviderPrRef,
  options?: ProviderPendingReviewDraftKeyOptions
): string;
export function providerPendingReviewDraftKey(
  ref: ProviderPrRef,
  organizationId: string | null | undefined,
  resolvedInstanceUrl?: string | null
): string;
export function providerPendingReviewDraftKey(
  ref: ProviderPrRef,
  organizationOrOptions: ProviderPendingReviewDraftKeyOptions | string | null | undefined,
  resolvedInstanceUrl?: string | null
): string {
  const options = normalizeProviderPendingReviewDraftKeyOptions(
    organizationOrOptions,
    resolvedInstanceUrl
  );
  const triple = providerPrTriple(ref);
  const legacy = pendingReviewDraftKey(triple.owner, triple.repo, triple.number);
  if (ref.platform === 'github') {
    return legacy;
  }
  const scopedRef =
    ref.platform === 'gitlab' ? gitlabRefWithResolvedOrigin(ref, options.resolvedInstanceUrl) : ref;
  return `${providerPrScopedKey(scopedRef, legacy)}${providerPendingReviewOrganizationSuffix(
    options.organizationId
  )}`;
}

/**
 * Resolve the durable draft key for a provider ref, returning `undefined`
 * (memory-only mode in `PendingReviewProvider`) when a GitLab MR has neither a
 * route instance hint nor a resolved connection instance, or when the two
 * origins disagree. Such a draft cannot be attributed to one GitLab instance,
 * so persisting it would let queues collide across connected instances.
 */
export function resolveProviderPendingReviewDraftKey(
  ref: ProviderPrRef,
  options?: ProviderPendingReviewDraftKeyOptions
): string | undefined;
export function resolveProviderPendingReviewDraftKey(
  ref: ProviderPrRef,
  organizationId: string | null | undefined,
  resolvedInstanceUrl?: string | null
): string | undefined;
export function resolveProviderPendingReviewDraftKey(
  ref: ProviderPrRef,
  organizationOrOptions: ProviderPendingReviewDraftKeyOptions | string | null | undefined,
  resolvedInstanceUrl?: string | null
): string | undefined {
  const options = normalizeProviderPendingReviewDraftKeyOptions(
    organizationOrOptions,
    resolvedInstanceUrl
  );
  if (ref.platform !== 'gitlab') {
    return providerPendingReviewDraftKey(ref, options);
  }
  const hintOrigin = gitlabInstanceOrigin(ref.instanceHint);
  const resolvedOrigin = gitlabInstanceOrigin(options.resolvedInstanceUrl ?? undefined);
  if (!hintOrigin && !resolvedOrigin) {
    return undefined;
  }
  if (hintOrigin && resolvedOrigin && hintOrigin !== resolvedOrigin) {
    return undefined;
  }
  return providerPendingReviewDraftKey(ref, options);
}
