// Mobile-side identity helpers for a provider PR/MR ref.
//
// One screen tree renders GitHub pull requests, GitLab merge requests and
// Bitbucket pull requests, so every surface needs the same three answers
// about the thing it is showing: which provider, which repository, which
// number. `ProviderPrRef` (s1, `@kilocode/app-shared/provider-review`) is
// that identity; this module is the route <-> ref translation plus the
// display/keying helpers the presentation needs.
//
// Route shape: `/(app)/pr-review/[platform]/[...identity]`, where the LAST
// identity segment is the number (MR iid / PR id) and everything before it
// is the project path — a GitLab full nested path (`group/sub/repo`) or a
// Bitbucket `workspace/repo`. GitHub keeps its original three-segment
// `[owner]/[repo]/[number]` route; `providerPrRoutePath` sends a GitHub ref
// back there so that surface is untouched.

import { CODE_REVIEW_PLATFORMS } from '@kilocode/app-shared/code-review';
import {
  type GitHubPrRef,
  PROVIDER_REVIEW_CAPABILITIES,
  type ProviderPrPlatform,
  type ProviderPrRef,
  providerPrRefKey,
  providerPrTerm,
  type ProviderReviewCapabilities,
} from '@kilocode/app-shared/provider-review';
import { type Href } from 'expo-router';
import { type TFunction } from 'i18next';
import { createContext, createElement, type ReactNode, useContext, useMemo } from 'react';

import { reviewerPlatformLabel } from '@/lib/code-reviewer-config';
import {
  isBitbucketSlug,
  isGitLabPathSegment,
  parseProviderPrNumber,
  splitHttpUrl,
} from '@/lib/pr-review/provider-pr-url';
import { parseParam } from '@/lib/route-params';
import { PULL_REQUEST_HREF_PREFIX } from '@/lib/system-search-families';

export { providerPrRefKey, type GitHubPrRef, type ProviderPrPlatform, type ProviderPrRef };

/** Narrows an already-parsed route segment onto the platform vocabulary. */
export function isProviderPrPlatform(value: string | null): value is ProviderPrPlatform {
  return value !== null && (CODE_REVIEW_PLATFORMS as readonly string[]).includes(value);
}

/**
 * Whether a provider scope offers provider recovery actions (read retry and
 * connection check) for its NOT_FOUND states. GitLab and Bitbucket fold
 * connection failures into NOT_FOUND, so they recover; GitHub has its own
 * terminal not-found copy and install CTA, and a missing scope has no provider
 * connection to re-check.
 */
export function isProviderRecoveryPlatform(
  platform: ProviderPrPlatform | null | undefined
): platform is 'gitlab' | 'bitbucket' {
  return platform === 'gitlab' || platform === 'bitbucket';
}

/** The GitHub arm of the ref, from the triple the existing route already parses. */
export function githubPrRef(owner: string, repo: string, number: number): GitHubPrRef {
  return { platform: 'github', owner, repo, number };
}

/**
 * The i18n key holding the provider's own term for a PR/MR. Copy never
 * spells "pull request" for GitLab: `providerPrTerm` decides the noun and
 * this maps it onto the catalog block s5 added (`prReview.terms`).
 */
export function providerPrTermKey(
  platform: ProviderPrPlatform
): 'prReview.terms.mergeRequest' | 'prReview.terms.pullRequest' {
  // i18n-dup-ok: 'prReview.terms.mergeRequest'/'prReview.terms.pullRequest' are the capitalized standalone labels (chips, headers); the mid-sentence lowercase noun is 'common.mergeRequest'/'common.pullRequest' — languages case-decline them apart.
  return providerPrTerm(platform) === 'merge request'
    ? 'prReview.terms.mergeRequest'
    : 'prReview.terms.pullRequest';
}

/**
 * The `View PR on <provider>` label for a link that opens the change on the
 * provider's own site: GitHub keeps its own string, every other provider
 * names itself.
 */
export function providerViewOnLabel(t: TFunction, platform: ProviderPrPlatform): string {
  return platform === 'github'
    ? t('common.viewOnGitHub')
    : t('prReview.terms.viewOnProvider', { provider: reviewerPlatformLabel(platform) });
}

/** The number a provider gives this change: a PR number, an MR iid, a PR id. */
export function providerPrNumber(ref: ProviderPrRef): number {
  if (ref.platform === 'github') {
    return ref.number;
  }
  return ref.platform === 'gitlab' ? ref.mrIid : ref.prId;
}

/**
 * The repository path as the provider writes it: `owner/repo` on GitHub and
 * Bitbucket, the FULL nested path on GitLab (never just the last segment).
 */
export function providerPrRepoPath(ref: ProviderPrRef): string {
  if (ref.platform === 'github') {
    return `${ref.owner}/${ref.repo}`;
  }
  if (ref.platform === 'gitlab') {
    return ref.projectPath;
  }
  return `${ref.workspace}/${ref.repoSlug}`;
}

/** `group/sub/repo!12` on GitLab, `owner/repo#7` elsewhere — one row label. */
export function providerPrRefLabel(ref: ProviderPrRef): string {
  const separator = ref.platform === 'gitlab' ? '!' : '#';
  return `${providerPrRepoPath(ref)}${separator}${providerPrNumber(ref)}`;
}

/**
 * The `owner` / `repo` / `number` triple the existing GitHub-shaped
 * components and local stores are written against. Splitting the project
 * path at its LAST separator keeps `owner + '/' + repo` equal to the
 * provider's own path, so a nested GitLab group still renders in full.
 */
export type ProviderPrTriple = {
  owner: string;
  repo: string;
  number: number;
};

export function providerPrTriple(ref: ProviderPrRef): ProviderPrTriple {
  const path = providerPrRepoPath(ref);
  const cut = path.lastIndexOf('/');
  return {
    owner: cut === -1 ? path : path.slice(0, cut),
    repo: cut === -1 ? '' : path.slice(cut + 1),
    number: providerPrNumber(ref),
  };
}

/**
 * The identity of a loaded PR/MR plus the provider's own URL for it: the URL
 * the read returned for that surface, or null before it answers.
 */
export type ProviderPrLink = {
  readonly ref: ProviderPrRef;
  readonly serverWebUrl: string | null;
};

/**
 * The provider's own web URL for this PR/MR, or null when it cannot be
 * built.
 *
 * GitHub and Bitbucket host every repository, so the ref is the whole input
 * and the host is a constant. On GitLab the host is whichever instance the
 * server resolved the request against, so it arrives as `link.serverWebUrl`
 * — the loaded PR/MR's own `webUrl`. A link whose request has not loaded, or
 * whose server answer carries no URL, has none, and the callers render no
 * link at all rather than a guessed `gitlab.com`.
 */
export function providerPrWebUrl(link: ProviderPrLink): string | null {
  const { ref, serverWebUrl } = link;
  if (ref.platform === 'github') {
    return `https://github.com/${ref.owner}/${ref.repo}/pull/${ref.number}`;
  }
  if (ref.platform === 'bitbucket') {
    return `https://bitbucket.org/${ref.workspace}/${ref.repoSlug}/pull-requests/${ref.prId}`;
  }
  return absoluteHttpUrl(serverWebUrl);
}

/**
 * The GitLab instance a route param names, as `scheme://host[:port]`, or
 * `undefined` when the param is not an http(s) URL with a host. The path,
 * query, fragment and any credentials are dropped, so the hint is an
 * origin — the same shape the paste/share resolver produces, which is what
 * keeps the recents key (`gitlabInstanceOrigin`) folding them together.
 */
function gitlabInstanceHint(value: string | null): string | undefined {
  if (value === null) {
    return undefined;
  }
  const parts = splitHttpUrl(value.trim());
  return parts ? `${parts.scheme}://${parts.host}` : undefined;
}

/**
 * An absolute http(s) URL as the app names it — scheme, host and path, with
 * the query, fragment and trailing separators dropped — or null when `href`
 * is not an absolute http(s) URL.
 */
function absoluteHttpUrl(href: string | null | undefined): string | null {
  const parts = splitHttpUrl((href ?? '').trim());
  if (!parts) {
    return null;
  }
  return `${parts.scheme}://${parts.host}/${parts.segments.join('/')}`.replace(/\/+$/, '');
}

/**
 * The route segments for a ref: the platform plus the identity segments,
 * project path first and the number last.
 */
export type ProviderPrRouteSegments = {
  platform: ProviderPrPlatform;
  identity: string[];
};

export function providerPrRouteSegments(ref: ProviderPrRef): ProviderPrRouteSegments {
  return {
    platform: ref.platform,
    identity: [...providerPrRepoPath(ref).split('/'), String(providerPrNumber(ref))],
  };
}

/**
 * The navigable path for a ref. GitHub refs keep the original three-segment
 * route so that surface never changes; GitLab and Bitbucket go to the
 * provider route. A GitLab `instanceHint` rides as a query param because it
 * is display/matching only — the server re-derives the real instance.
 */
export function providerPrRoutePath(ref: ProviderPrRef): Href {
  return providerPrHref(ref, '');
}

/**
 * A screen that lives INSIDE the ref's own layout — the file-navigator sheet
 * and the conversation-comment formSheet. It must be reached through the
 * ref's own route: the provider scope is published by the provider layout, so
 * pushing the GitHub sibling from a GitLab MR would leave that scope and
 * query the wrong provider.
 */
type ProviderPrChildRoute = 'file-navigator' | 'conversation-comment';

export type ProviderPrSheetRoute =
  | 'comment-composer'
  | 'conversation-comment'
  | 'review-submit'
  | 'merge';

export function providerPrChildRoutePath(ref: ProviderPrRef, child: ProviderPrChildRoute): Href {
  return providerPrHref(ref, `/${child}`);
}

/**
 * The href for one sheet under the ref's own route. A GitLab `instanceHint`
 * rides as the `instance` query param — the same param the provider layout
 * reads for the base route — so the sheet stays on the instance the reader
 * opened. Extra params (composer position, merge mode) ride as query params
 * after it.
 */
export function providerPrSheetHref(
  ref: ProviderPrRef,
  sheet: ProviderPrSheetRoute,
  params: Record<string, string | number> = {}
): Href {
  return providerPrHref(ref, `/${sheet}`, params);
}

function providerPrHref(
  ref: ProviderPrRef,
  suffix: string,
  params: Record<string, string | number> = {}
): Href {
  const { platform, identity } = providerPrRouteSegments(ref);
  const encoded = identity.map(segment => encodeURIComponent(segment)).join('/');
  const queryParts: string[] = [];
  if (ref.platform === 'gitlab' && ref.instanceHint) {
    queryParts.push(`instance=${encodeURIComponent(ref.instanceHint)}`);
  }
  for (const [key, value] of Object.entries(params)) {
    queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  const search = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
  if (ref.platform === 'github') {
    return `${PULL_REQUEST_HREF_PREFIX}${encoded}${suffix}${search}` as Href;
  }
  return `${PULL_REQUEST_HREF_PREFIX}${platform}/${encoded}${suffix}${search}` as Href;
}

/**
 * Parse the provider route's params into a ref, or null when the deep link
 * is malformed. Every segment is validated here — a hand-built link can hand
 * a screen a missing segment, a repeated segment, or a non-numeric id, and
 * none of those may reach a query.
 *
 * GitLab and Bitbucket both need at least a two-segment project path plus
 * the number; Bitbucket is exactly `workspace/repo/id` because its API has
 * no nesting. A GitLab project path must also be the segment shape GitLab
 * names projects with — the same check the paste resolver applies — so a
 * hand-built link cannot put `..` or a stray separator into a query.
 */
export function parseProviderPrRoute(params: {
  platform: string | string[] | undefined;
  identity: string | string[] | undefined;
  instance?: string | string[] | undefined;
}): ProviderPrRef | null {
  const platform = parseParam(params.platform);
  if (!isProviderPrPlatform(platform)) {
    return null;
  }
  const segments = identitySegments(params.identity).map(segment => decodeSegment(segment));
  if (segments.some(segment => segment === null)) {
    return null;
  }
  const identity = segments as string[];
  const number = parseProviderPrNumber(identity.at(-1));
  if (number === null) {
    return null;
  }
  const path = identity.slice(0, -1);
  if (path.length < 2) {
    return null;
  }
  const [first, second] = path;
  if (platform === 'github' || platform === 'bitbucket') {
    if (path.length !== 2 || !first || !second) {
      return null;
    }
    if (platform === 'github') {
      return githubPrRef(first, second, number);
    }
    if (!isBitbucketSlug(first) || !isBitbucketSlug(second)) {
      return null;
    }
    return { platform: 'bitbucket', workspace: first, repoSlug: second, prId: number };
  }
  if (!path.every(segment => isGitLabPathSegment(segment))) {
    return null;
  }
  const instanceHint = gitlabInstanceHint(parseParam(params.instance));
  return { platform: 'gitlab', projectPath: path.join('/'), mrIid: number, instanceHint };
}

/** A catch-all param arrives as an array, a single string, or nothing. */
function identitySegments(identity: string | string[] | undefined): string[] {
  if (Array.isArray(identity)) {
    return identity;
  }
  return identity ? [identity] : [];
}

/** A single route segment: present, non-empty, and decodable. */
function decodeSegment(segment: string): string | null {
  if (segment.length === 0) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(segment);
    return decoded.length > 0 && !decoded.includes('/') ? decoded : null;
  } catch {
    // A malformed percent-escape in a hand-built deep link.
    return null;
  }
}

// ── the live scope ─────────────────────────────────────────────────────
// The ref alone does not say which organization a provider call runs under,
// and the URL cannot carry one. The scope pairs them and travels in context
// so the diff, navigator and discussion trees — which take the GitHub-shaped
// triple — keep their props while their queries follow the real provider.

/** Ref plus the organization the provider call must run under. */
export type ProviderPrScope = {
  readonly ref: ProviderPrRef;
  /** The selected organization, or null for the personal scope. */
  readonly organizationId: string | null;
};

const ProviderPrScopeContext = createContext<ProviderPrScope | null>(null);

/**
 * Publish the scope to every surface below. Mounted by the provider route;
 * the GitHub route never mounts it, so GitHub keeps the exact query path it
 * had before this slice.
 */
export function ProviderPrScopeProvider({
  value,
  children,
}: Readonly<{ value: ProviderPrScope; children: ReactNode }>) {
  return createElement(ProviderPrScopeContext.Provider, { value }, children);
}

/**
 * The live scope. Falls back to the GitHub triple the caller already has,
 * which is what every component below the GitHub route passes.
 */
export function useProviderPrScope(fallback: ProviderPrTriple): ProviderPrScope {
  const context = useContext(ProviderPrScopeContext);
  const { owner, repo, number } = fallback;
  return useMemo(
    () => context ?? { ref: githubPrRef(owner, repo, number), organizationId: null },
    [context, owner, repo, number]
  );
}

/**
 * The live scope, or null when no provider route is above this component —
 * which is the GitHub route, since only the provider layout mounts the
 * scope provider. Recovery affordances (the reconnect notice) use it to
 * check the right provider's connection without inventing a GitHub identity
 * for a GitLab or Bitbucket surface.
 */
export function useProviderPrScopeOrNull(): ProviderPrScope | null {
  return useContext(ProviderPrScopeContext);
}

// ── the loaded provider URL ────────────────────────────────────────────
// The ref names which PR/MR is open but not, on GitLab, which host serves
// it: that is whatever instance the server resolved the read against. The
// screen that loads the overview publishes the resulting URL here, so the
// deep surfaces below it — the checks section, the discussion rows — link
// out to the provider through one value the screen resolved.

const ProviderPrWebUrlContext = createContext<string | null>(null);

/**
 * Publish the loaded PR/MR's provider web URL to every surface below. Null
 * (the default, and what the GitHub route publishes) means "no provider URL
 * for this surface", which every consumer renders as no link at all.
 */
export function ProviderPrWebUrlProvider({
  value,
  children,
}: Readonly<{ value: string | null; children: ReactNode }>) {
  return createElement(ProviderPrWebUrlContext.Provider, { value }, children);
}

/** The loaded PR/MR's provider web URL, or null when none is loaded. */
export function useProviderPrWebUrl(): string | null {
  return useContext(ProviderPrWebUrlContext);
}

// ── the resolved GitLab instance ───────────────────────────────────────
// The route's `instanceHint` is display/matching only; the active connection's
// status read names the authoritative GitLab instance. The connect gate
// publishes that origin so the pending-review queue keys follow the instance the
// server actually resolved.

const ResolvedGitLabInstanceContext = createContext<string | null>(null);

/**
 * Publish the connected GitLab integration's instance URL to the subtree. Null
 * means no authoritative instance is known (personal/unresolved/disconnected
 * scopes), so consumers must not fall back to a stale cached value.
 */
export function ResolvedGitLabInstanceProvider({
  value,
  children,
}: Readonly<{ value: string | null; children: ReactNode }>) {
  return createElement(ResolvedGitLabInstanceContext.Provider, { value }, children);
}

/** The connected GitLab integration's instance URL, or null when unknown. */
export function useResolvedGitLabInstanceUrl(): string | null {
  return useContext(ResolvedGitLabInstanceContext);
}

export function providerPrCapabilities(platform: ProviderPrPlatform): ProviderReviewCapabilities {
  return PROVIDER_REVIEW_CAPABILITIES[platform];
}

/**
 * The provider's merge repo settings, projected once from the shared
 * capability table so overview normalization and the merge sheet agree on
 * which methods (and auto-merge) the provider accepts.
 */
export type ProviderPrMergeRepoSettings = Readonly<{
  allowMergeCommit: boolean;
  allowSquashMerge: boolean;
  allowRebaseMerge: boolean;
  allowAutoMerge: boolean;
}>;

export function providerPrMergeRepoSettings(
  platform: ProviderPrPlatform
): ProviderPrMergeRepoSettings {
  const { mergeMethods, autoMerge } = providerPrCapabilities(platform);
  return {
    allowMergeCommit: mergeMethods.includes('merge'),
    allowSquashMerge: mergeMethods.includes('squash'),
    allowRebaseMerge: mergeMethods.includes('rebase'),
    allowAutoMerge: autoMerge.supported,
  };
}

/**
 * Bitbucket Cloud is organization-context only, so a scope without an
 * organization cannot be queried at all. GitHub and GitLab work personally.
 */
export function isProviderScopeReady(scope: ProviderPrScope): boolean {
  return scope.ref.platform !== 'bitbucket' || scope.organizationId !== null;
}
