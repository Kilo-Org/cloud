import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

/**
 * The generated tRPC query key prefixes for the paged credit history reads,
 * shared by the screen's foreground refresh and the profile layout's
 * foreground-refresh exclusion list.
 */
export const CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS: readonly (readonly unknown[])[] = [
  trpcOptions.user.getCreditDeductionHistory.pathKey(),
  trpcOptions.user.getCreditPurchaseHistory.pathKey(),
];
