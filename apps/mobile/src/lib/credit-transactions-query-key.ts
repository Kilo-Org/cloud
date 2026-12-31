import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

/**
 * The generated tRPC query key prefix for the organization credit transactions
 * infinite read, shared by the screen's foreground refresh and the profile
 * layout's foreground-refresh exclusion list.
 */
export const CREDIT_TRANSACTIONS_QUERY_KEY =
  trpcOptions.organizations.creditTransactionsPage.pathKey();
