// Pure provider write primitives shared by every `providerReview` mutation hook
// (s6): the identity object a mutation input carries and the fingerprint input
// the server hashes into `resource_key`. This module has no React dependency,
// so the merge and discussion hooks reach these builders without loading the
// review-mutation hook module.

import { type ProviderPrScope } from '@/lib/pr-review/provider-pr-ref';

// The fingerprint builder itself lives in the shared provider-review contract
// so mobile and server hash the exact same fields in the exact same order.
// Re-exported here so existing mobile importers keep their entrypoint.
export { providerFingerprintInput } from '@kilocode/app-shared/provider-review';

/**
 * The provider write identity every `providerReview` mutation input carries,
 * also used by the read-query builders in `provider-pr-queries.ts`, so the
 * reads and invalidations always hit the same cache entries.
 */
export type ProviderWriteIdentity =
  | {
      platform: 'gitlab';
      projectPath: string;
      mrIid: number;
      instanceHint?: string;
      organizationId?: string;
    }
  | {
      platform: 'bitbucket';
      workspace: string;
      repoSlug: string;
      prId: number;
      organizationId: string;
    };

/** A scope whose ref addresses a provider write rather than GitHub. */
export type ProviderPrWriteScope = ProviderPrScope & {
  readonly ref: Exclude<ProviderPrScope['ref'], { platform: 'github' }>;
};

/** Whether the scope addresses a provider write (`providerReview`) rather than GitHub. */
export function isProviderPrWriteScope(scope: ProviderPrScope): scope is ProviderPrWriteScope {
  return scope.ref.platform !== 'github';
}

/** The canonical provider identity of one scope, shared by reads and writes. */
export function providerWriteIdentity(scope: ProviderPrWriteScope): ProviderWriteIdentity {
  const { ref, organizationId } = scope;
  if (ref.platform === 'gitlab') {
    return {
      platform: 'gitlab',
      projectPath: ref.projectPath,
      mrIid: ref.mrIid,
      ...(ref.instanceHint ? { instanceHint: ref.instanceHint } : {}),
      ...(organizationId ? { organizationId } : {}),
    };
  }
  return {
    platform: 'bitbucket',
    workspace: ref.workspace,
    repoSlug: ref.repoSlug,
    prId: ref.prId,
    organizationId: organizationId ?? '',
  };
}
