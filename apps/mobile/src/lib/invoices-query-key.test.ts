import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { ORGANIZATION_INVOICES_QUERY_KEY, PERSONAL_INVOICES_QUERY_KEY } from './invoices-query-key';

// `pathKey()` derives only from the proxy path; the real modules pull in the
// React Native runtime, which the node test project cannot load.
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/trpc', () => ({ trpcClient: {} }));

it('derives the invoice query keys from the tRPC procedure helpers', () => {
  const trpc = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  });

  expect(ORGANIZATION_INVOICES_QUERY_KEY).toEqual(trpc.organizations.invoicesPage.pathKey());
  expect(PERSONAL_INVOICES_QUERY_KEY).toEqual(trpc.user.invoicesPage.pathKey());
  expect(ORGANIZATION_INVOICES_QUERY_KEY).toEqual([['organizations', 'invoicesPage']]);
  expect(PERSONAL_INVOICES_QUERY_KEY).toEqual([['user', 'invoicesPage']]);
});
