import {
  type inferRouterInputs,
  type inferRouterOutputs,
  type MobileRouter,
} from '@kilocode/trpc/mobile';
import { useQuery } from '@tanstack/react-query';

import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

type RouterInputs = inferRouterInputs<MobileRouter>;
type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** One personal gateway request, the same row shape the organization screen reads. */
export type PersonalRequestLogEntry = RouterOutputs['requestLogs']['list'][number];
export type PersonalRequestLogQueryFilters = RouterInputs['requestLogs']['list'];
export type PersonalRequestLogAutoModel = NonNullable<PersonalRequestLogQueryFilters['autoModel']>;
export type PersonalRequestLogTaskType = NonNullable<PersonalRequestLogQueryFilters['taskType']>;
export type PersonalRequestLogSubtask = NonNullable<PersonalRequestLogQueryFilters['subtask']>;

/** The filter controls the personal request-log screen keeps between windows. */
export type PersonalRequestLogFilterState = Readonly<{
  modelPrefix: string;
  projectId: string;
  autoModel: PersonalRequestLogAutoModel | undefined;
  taskType: PersonalRequestLogTaskType | undefined;
  subtask: PersonalRequestLogSubtask | undefined;
}>;

/**
 * One hour of the signed-in user's personal gateway requests, newest first.
 *
 * The procedure answers at most `REQUEST_LOGS_LIMIT` rows from the hour before
 * `startTime`, so the window end is the screen's paging control: every end time
 * and filter combination is its own query key. The read settles instead of
 * pausing so an offline cold start shows its connection failure rather than a
 * skeleton that never leaves.
 */
export function usePersonalRequestLogs(filters: PersonalRequestLogQueryFilters) {
  const trpc = useTRPC();
  return useQuery(trpc.requestLogs.list.queryOptions(filters, { ...SETTLE_WHILE_OFFLINE }));
}
