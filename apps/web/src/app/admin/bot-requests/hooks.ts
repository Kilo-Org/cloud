'use client';

import { useTRPC } from '@/lib/trpc/utils';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { PageSize } from '@kilocode/web-shared/types/pagination';
import type { BotRequestsCursor } from '@/routers/admin-bot-requests-schemas';

export type { BotRequestsCursor } from '@/routers/admin-bot-requests-schemas';

export function useWeeklyActiveUsers(days: number) {
  const trpc = useTRPC();
  return useQuery(trpc.admin.botRequests.weeklyActiveUsers.queryOptions({ days }));
}

export function useNewUsersPerDay(days: number) {
  const trpc = useTRPC();
  return useQuery(trpc.admin.botRequests.newUsersPerDay.queryOptions({ days }));
}

export function useDailyUsage(days: number) {
  const trpc = useTRPC();
  return useQuery(trpc.admin.botRequests.dailyUsage.queryOptions({ days }));
}

export function useBotRequestsList(cursor: BotRequestsCursor | undefined, limit: PageSize) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.botRequests.list.queryOptions({ cursor, limit }),
    placeholderData: keepPreviousData,
  });
}

export function useBotRequestDetail(id: string) {
  const trpc = useTRPC();
  return useQuery({
    ...trpc.admin.botRequests.getById.queryOptions({ id }),
    enabled: Boolean(id),
  });
}
