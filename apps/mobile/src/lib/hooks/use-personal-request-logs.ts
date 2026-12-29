import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { useQuery } from '@tanstack/react-query';

import { SETTLE_WHILE_OFFLINE } from '@/lib/query/settle-while-offline';
import { useTRPC } from '@/lib/trpc';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

export type PersonalRequestLogEntry = RouterOutputs['requestLogs']['list'][number];

/**
 * One hour of the signed-in user's personal gateway requests, newest first.
 *
 * The procedure answers at most one shared window before `startTime`, so the
 * window end is the screen's paging control: every end time is its own query
 * key, and stepping to another hour asks the server for that hour instead of
 * filtering rows the app already holds.
 */
export function usePersonalRequestLogs(startTime: string) {
  const trpc = useTRPC();
  return useQuery(
    trpc.requestLogs.list.queryOptions(
      { startTime },
      // A paused first read leaves the window skeleton with no retry: the read
      // neither answers nor fails while the online manager holds the device
      // offline. It settles instead, and the reconnect refetch comes with it.
      { ...SETTLE_WHILE_OFFLINE }
    )
  );
}
