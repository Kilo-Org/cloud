import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

/**
 * The generated tRPC query key prefix for `organizations.invoicesPage`, shared
 * by the invoices screen's foreground refresh and the profile layout's
 * foreground-refresh exclusion list.
 */
export const ORGANIZATION_INVOICES_QUERY_KEY = trpcOptions.organizations.invoicesPage.pathKey();
