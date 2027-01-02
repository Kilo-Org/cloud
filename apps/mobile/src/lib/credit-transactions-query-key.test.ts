import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { CREDIT_TRANSACTIONS_QUERY_KEY } from './credit-transactions-query-key';

// `pathKey()` derives only from the proxy path; the real modules pull in the
// React Native runtime, which the node test project cannot load.
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/trpc', () => ({ trpcClient: {} }));

it('derives the credit transactions query key from the tRPC procedure helper', () => {
  const trpc = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  });

  expect(CREDIT_TRANSACTIONS_QUERY_KEY).toEqual(
    trpc.organizations.creditTransactionsPage.pathKey()
  );
  expect(CREDIT_TRANSACTIONS_QUERY_KEY).toEqual([['organizations', 'creditTransactionsPage']]);
});
