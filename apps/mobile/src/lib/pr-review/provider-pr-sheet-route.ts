// Shared route, identity, scope and overview-query setup for the provider-aware
// PR review sheets (merge, review-submit, comment-composer). Each sheet mounts
// from BOTH the GitHub `[owner]/[repo]/[number]` route and the provider
// `[platform]/[...identity]` route; keeping the parsing, fallback identity,
// eyebrow label, scope selection and query enablement in one place keeps those
// sheets from drifting apart.

import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { buildPrOverviewQueryOptions } from '@/lib/pr-review/provider-pr-queries';
import {
  isProviderScopeReady,
  parseProviderPrRoute,
  type ProviderPrRef,
  providerPrRefLabel,
  providerPrTriple,
  type ProviderPrTriple,
  useProviderPrScope,
} from '@/lib/pr-review/provider-pr-ref';
import { parseParam, parsePositiveIntParam } from '@/lib/route-params';
import { useTRPC } from '@/lib/trpc';

export type ProviderPrSheetRouteParams = {
  owner?: string | string[] | undefined;
  repo?: string | string[] | undefined;
  number?: string | string[] | undefined;
  // Provider route shape (`[platform]/[...identity]/<sheet>`).
  platform?: string | string[] | undefined;
  identity?: string[] | string | undefined;
  instance?: string | string[] | undefined;
};

export type ResolvedProviderPrSheetRoute = {
  /** The parsed provider ref, or null on the GitHub route / malformed link. */
  readonly providerRef: ProviderPrRef | null;
  /** The provider ref's GitHub-shaped identity, or null on the GitHub route. */
  readonly providerTriple: ProviderPrTriple | null;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  /** True when the route names a real positive request identity. */
  readonly identityValid: boolean;
  /** The sheet-header ref: provider label or `owner/repo#number`, or undefined. */
  readonly eyebrow: string | undefined;
  /** The GitHub-shaped fallback `useProviderPrScope` publishes when no provider context exists. */
  readonly scopeFallback: ProviderPrTriple;
};

/**
 * Pure route resolution shared by every PR-review sheet: parse the provider
 * route once, let a parsed provider ref override the owner/repo/number
 * fallback, validate the resulting identity and derive the eyebrow. A route
 * that names no request yields `identityValid: false` and no eyebrow instead
 * of painting an invalid `/#` label.
 */
export function resolveProviderPrSheetRoute(
  params: ProviderPrSheetRouteParams
): ResolvedProviderPrSheetRoute {
  const providerRef = parseProviderPrRoute({
    platform: params.platform,
    identity: params.identity,
    instance: params.instance,
  });
  const providerTriple = providerRef ? providerPrTriple(providerRef) : null;
  const owner = providerTriple ? providerTriple.owner : (parseParam(params.owner) ?? '');
  const repo = providerTriple ? providerTriple.repo : (parseParam(params.repo) ?? '');
  const number = providerTriple
    ? providerTriple.number
    : (parsePositiveIntParam(params.number) ?? 0);
  const identityValid = Boolean(owner) && Boolean(repo) && Number.isInteger(number) && number > 0;
  let eyebrow: string | undefined = undefined;
  if (providerRef) {
    eyebrow = providerPrRefLabel(providerRef);
  } else if (identityValid) {
    eyebrow = `${owner}/${repo}#${number}`;
  }
  return {
    providerRef,
    providerTriple,
    owner,
    repo,
    number,
    identityValid,
    eyebrow,
    scopeFallback: identityValid ? { owner, repo, number } : { owner: '', repo: '', number: 0 },
  };
}

/** Parse the sheet route params once per render of the sheet. */
export function useProviderPrSheetRoute(
  params: ProviderPrSheetRouteParams
): ResolvedProviderPrSheetRoute {
  return useMemo(
    () =>
      resolveProviderPrSheetRoute({
        platform: params.platform,
        identity: params.identity,
        instance: params.instance,
        owner: params.owner,
        repo: params.repo,
        number: params.number,
      }),
    // `params.identity` is the provider route's catch-all; its entries are the
    // identity the parser reads, like the three GitHub params below.
    [params.platform, params.identity, params.instance, params.owner, params.repo, params.number]
  );
}

/**
 * The live provider scope and the shared overview query for a resolved sheet
 * route. The scope comes from `useProviderPrScope`, preserving provider
 * context and byte-identical GitHub query keys when no provider context is
 * mounted. The query runs through `buildPrOverviewQueryOptions` and is
 * enabled only when the sheet gate passes, the route identity is valid and
 * the scope is ready.
 */
export function useProviderPrSheetOverview(route: ResolvedProviderPrSheetRoute, sheetGate = true) {
  const scope = useProviderPrScope(route.scopeFallback);
  const trpc = useTRPC();
  const overviewOptions = useMemo(() => buildPrOverviewQueryOptions(trpc, scope), [trpc, scope]);
  const overviewQuery = useQuery({
    ...overviewOptions,
    enabled: sheetGate && route.identityValid && isProviderScopeReady(scope),
  });
  return { scope, overviewQuery };
}
