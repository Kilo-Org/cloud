import { type MobileRouter } from '@kilocode/trpc/mobile';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { expect, it, vi } from 'vitest';

import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

import { ORGANIZATION_INVOICES_QUERY_KEY } from './invoices-query-key';

// `pathKey()` derives only from the proxy path; the real modules pull in the
// React Native runtime, which the node test project cannot load.
vi.mock('@/lib/query-client', () => ({ queryClient: {} }));
vi.mock('@/lib/trpc', () => ({ trpcClient: {} }));

it('derives the organization invoices key from the tRPC procedure helper', () => {
  const generated = createTRPCOptionsProxy<MobileRouter>({
    client: trpcClient,
    queryClient,
  }).organizations.invoicesPage.pathKey();

  expect(ORGANIZATION_INVOICES_QUERY_KEY).toEqual(generated);
  expect(ORGANIZATION_INVOICES_QUERY_KEY).toEqual([['organizations', 'invoicesPage']]);
});
