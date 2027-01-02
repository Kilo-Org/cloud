import {
  type BuildItemsArgs,
  type PaginationRowItem,
  PR_REVIEW_MAX_LISTED_FILES,
} from '@/lib/pr-review/diff/pr-diff-list-items';

export type PaginationItemArgs = Pick<
  BuildItemsArgs,
  | 'isLoading'
  | 'isFetchingNextPage'
  | 'hasNextPage'
  | 'laterPageError'
  | 'fetchToCompletionRunning'
  | 'fetchToCompletionLoaded'
  | 'totalFiles'
>;

function buildPaginationStateItem(
  state: PaginationRowItem['state'],
  args: PaginationItemArgs
): PaginationRowItem {
  return {
    kind: 'pagination-row',
    key: 'pagination-row',
    state,
    loadedFiles: args.isLoading ? 0 : args.fetchToCompletionLoaded,
    totalFiles: args.totalFiles,
  };
}

export function buildPaginationItem(args: PaginationItemArgs): PaginationRowItem {
  if (args.isLoading) {
    return buildPaginationStateItem('loading', args);
  }
  if (args.hasNextPage) {
    if (args.laterPageError && !args.isFetchingNextPage && !args.fetchToCompletionRunning) {
      return buildPaginationStateItem('error', args);
    }
    if (args.fetchToCompletionLoaded >= PR_REVIEW_MAX_LISTED_FILES) {
      return buildPaginationStateItem('all-loaded', args);
    }
    if (args.fetchToCompletionRunning) {
      return buildPaginationStateItem('fetch-to-completion', args);
    }
    if (args.isFetchingNextPage) {
      return buildPaginationStateItem('loading', args);
    }
    return buildPaginationStateItem('no-pages', args);
  }
  if (args.isFetchingNextPage) {
    return buildPaginationStateItem('loading', args);
  }
  return buildPaginationStateItem('all-loaded', args);
}
