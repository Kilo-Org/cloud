import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS } from './credit-history-query-key';

// `pathKey()` derives only from the proxy path; the real modules pull in the
// React Native runtime, which the node test project cannot load.
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/trpc', () => ({ trpcClient: {} }));

it('derives the paged credit history query keys from the tRPC procedure helpers', () => {
  const trpc = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  });

  expect(CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS).toEqual([
    trpc.user.getCreditDeductionHistory.pathKey(),
    trpc.user.getCreditPurchaseHistory.pathKey(),
  ]);
  expect(CREDIT_HISTORY_FOREGROUND_REFRESH_KEYS).toEqual([
    [['user', 'getCreditDeductionHistory']],
    [['user', 'getCreditPurchaseHistory']],
  ]);
});
