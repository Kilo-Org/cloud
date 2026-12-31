import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

/**
 * The generated tRPC query key prefixes for the invoice reads, shared by the
 * invoice screens' foreground refresh and the profile layout's foreground-refresh
 * exclusion list.
 */
export const ORGANIZATION_INVOICES_QUERY_KEY = trpcOptions.organizations.invoicesPage.pathKey();
export const PERSONAL_INVOICES_QUERY_KEY = trpcOptions.user.invoicesPage.pathKey();
