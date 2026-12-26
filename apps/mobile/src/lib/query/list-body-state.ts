import { classifyQueryBody } from '@/lib/query/body-state';

/** List body for one React Query read; transition precedence is shared by {@link classifyQueryBody}. */
export type ListBody =
  | { status: 'rows' }
  | { status: 'loading' }
  | { status: 'error'; cause: 'failed' | 'offline'; isRetrying: boolean }
  | { status: 'empty' };

export function classifyListBody(input: {
  /** Rows the list would render from delivered data. */
  rowCount: number;
  /**
   * Whether the read has delivered. For an infinite query that is at least one
   * delivered page: a reset cache holds zero pages and has delivered nothing.
   */
  hasDeliveredData: boolean;
  /** A later page (or another part of the list) failed and renders its own Retry. */
  hasInlineError?: boolean;
  isError: boolean;
  isFetching: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  /** False while the app's probe-backed connectivity is still `unknown`. */
  connectivityKnown: boolean;
}): ListBody {
  const { rowCount, ...rest } = input;
  const state = classifyQueryBody({ ...rest, hasContent: rowCount > 0 });
  if (state.status === 'content') {
    return { status: 'rows' };
  }
  if (state.status === 'error') {
    const cause = state.variant === 'offline' ? 'offline' : 'failed';
    return { status: 'error', cause, isRetrying: state.isRetrying };
  }
  return { status: state.status };
}
