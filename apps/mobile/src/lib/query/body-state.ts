import { type ReadFailureVariant } from '@/lib/query/read-failure-variant';

/**
 * Shared query-body precedence: inline error or content, failed read, delivered
 * empty, confirmed pause, then loading with its idle flag.
 */
export type QueryBodyState =
  | { status: 'content' }
  | { status: 'empty' }
  | { status: 'error'; variant: ReadFailureVariant; isRetrying: boolean }
  | { status: 'loading'; idle: boolean };

export function classifyQueryBody(input: {
  hasContent: boolean;
  hasDeliveredData?: boolean;
  hasInlineError?: boolean;
  isError: boolean;
  isFetching: boolean;
  fetchStatus: 'fetching' | 'paused' | 'idle';
  connectivityKnown: boolean;
}): QueryBodyState {
  if (input.hasInlineError || input.hasContent) {
    return { status: 'content' };
  }
  if (input.isError) {
    return { status: 'error', variant: 'server', isRetrying: input.isFetching };
  }
  if (input.hasDeliveredData) {
    return { status: 'empty' };
  }
  if (input.fetchStatus === 'paused' && input.connectivityKnown) {
    return { status: 'error', variant: 'offline', isRetrying: input.isFetching };
  }
  return { status: 'loading', idle: input.fetchStatus === 'idle' };
}
