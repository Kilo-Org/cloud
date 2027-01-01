import { type BannerState } from '@/lib/offline-banner-state';
import { classifyListBody, type ListBody } from '@/lib/query/list-body-state';
import { classifyReadFailureKind, readFailureKindVariant } from '@/lib/query/read-failure-variant';

export type OrganizationScopeListState = Readonly<{
  body: ListBody;
  failureVariant: ReturnType<typeof readFailureKindVariant>;
}>;

/**
 * Classifies an organization scope list and its failure copy. Code Reviewer
 * keeps a delivered list on screen when a background refetch fails
 * (`errorOnlyWhenUndelivered: false`); Security Agent treats an empty delivered
 * list on a failed refetch as an error (`errorOnlyWhenUndelivered: true`).
 */
export function classifyOrganizationScopeList({
  orgs,
  error,
  isError,
  isFetching,
  fetchStatus,
  connectivity,
  errorOnlyWhenUndelivered,
}: Readonly<{
  orgs: readonly unknown[] | undefined;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  connectivity: BannerState;
  errorOnlyWhenUndelivered: boolean;
}>): OrganizationScopeListState {
  const body = classifyListBody({
    rowCount: orgs?.length ?? 0,
    hasDeliveredData: orgs !== undefined,
    isError: errorOnlyWhenUndelivered ? isError && orgs === undefined : isError,
    isFetching,
    fetchStatus,
    connectivityKnown: connectivity !== 'unknown',
  });
  // The read settles instead of pausing, so `classifyListBody` can no longer
  // reach its paused cause here: the failure's own cause decides the copy. The
  // kind orders a control-plane deadline first, then the connection, so a
  // slow-but-reachable server never reads as an unreachable one.
  const failureVariant = readFailureKindVariant(
    classifyReadFailureKind({
      errors: error ? [error] : [],
      isPaused: false,
      connectivity,
    })
  );
  return { body, failureVariant };
}
