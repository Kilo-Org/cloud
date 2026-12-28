import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';

import {
  createReadOnlyInvoicesFixtureClient,
  createReadOnlyInvoicesFixtureQueryClient,
  invoicesFixtureResponse,
  type InvoicesFixtureState,
  parseInvoicesFixtureState,
} from '@/components/invoices-fixture-client';
import { PersonalInvoicesScreen } from '@/components/personal-invoices-screen';
import { TRPCProvider } from '@/lib/trpc';

// In a development build, open dev/personal-invoices-fixture/<state> through the
// app's native link scheme, where <state> is `listed`, `empty` or `error`. The
// app's selected language applies.
//
// The personal invoices list is a Stripe read served by the backend, and a local
// stack has no Stripe customer to list, so this fixture answers the one read the
// real screen makes instead of seeding a customer. `listed` serves one page of
// rows with every status the list colors; `empty` serves the settled empty page;
// `error` makes that one read reject the way a network or backend read failure
// does, so the screen shows its retryable neutral error state. The screen and its
// pagination hook are the production ones, and the DTOs cross the usual tRPC
// boundary. Reads never touch the network, and the mutation cache rejects before
// any mutation function runs.

type RouterOutputs = inferRouterOutputs<MobileRouter>;
type InvoicesPage = RouterOutputs['user']['invoicesPage'];

export type PersonalInvoicesFixtureState = InvoicesFixtureState;

/** The fixture state a `?state=` value names; anything else opens `listed`. */
export function personalInvoicesFixtureState(
  value: string | undefined
): PersonalInvoicesFixtureState {
  return parseInvoicesFixtureState(value);
}

/**
 * Sample rows. Each `created` is noon UTC on the day its description names: the
 * screen formats it in the device's own zone, so a midnight value would print
 * the last day of the previous month anywhere west of UTC. The three rows carry
 * the three statuses the row colors: paid, open, void.
 */
const INVOICES: InvoicesPage['entries'] = [
  {
    id: 'in_personal_fixture_open',
    number: 'INV-2026-0003',
    status: 'open',
    amount_due: 4900,
    currency: 'usd',
    created: Date.UTC(2026, 5, 1, 12) / 1000,
    hosted_invoice_url: 'https://billing.example.com/in_personal_fixture_open',
    invoice_pdf: null,
    invoice_type: 'seats',
    description: 'Kilo Pass seats, June 2026',
  },
  {
    id: 'in_personal_fixture_paid',
    number: 'INV-2026-0002',
    status: 'paid',
    amount_due: 1000,
    currency: 'usd',
    created: Date.UTC(2026, 4, 1, 12) / 1000,
    hosted_invoice_url: 'https://billing.example.com/in_personal_fixture_paid',
    invoice_pdf: 'https://billing.example.com/in_personal_fixture_paid.pdf',
    invoice_type: 'topup',
    description: '$10.00 credit pack',
  },
  {
    id: 'in_personal_fixture_void',
    number: 'INV-2026-0001',
    status: 'void',
    amount_due: 0,
    currency: 'usd',
    created: Date.UTC(2026, 3, 1, 12) / 1000,
    hosted_invoice_url: null,
    invoice_pdf: null,
    invoice_type: 'seats',
    description: 'Kilo Pass',
  },
];

const EMPTY_PAGE: InvoicesPage = { entries: [], hasMore: false, nextCursor: null };

function createFixtureClient(state: { readonly value: PersonalInvoicesFixtureState }) {
  return createReadOnlyInvoicesFixtureClient({
    url: 'http://personal-invoices-fixture.invalid/api/trpc',
    writeError: 'Personal invoices fixture does not allow writes',
    read: url => {
      if (url.includes('/user.invoicesPage')) {
        if (state.value === 'error') {
          // A plain rejection, not an error response, so the screen
          // classifies the failure by cause and keeps its retryable neutral
          // variant.
          throw new Error('Read failed');
        }
        return invoicesFixtureResponse(
          state.value === 'listed' ? { ...EMPTY_PAGE, entries: INVOICES } : EMPTY_PAGE
        );
      }
      throw new Error('Read not provided by the personal invoices fixture');
    },
  });
}

export function PersonalInvoicesFixture({ state }: { state: PersonalInvoicesFixtureState }) {
  const [queryClient] = useState(() =>
    createReadOnlyInvoicesFixtureQueryClient('Personal invoices fixture does not allow writes')
  );
  const [client] = useState(() => createFixtureClient({ value: state }));

  return (
    <QueryClientProvider client={queryClient}>
      <TRPCProvider trpcClient={client} queryClient={queryClient}>
        <PersonalInvoicesScreen />
      </TRPCProvider>
    </QueryClientProvider>
  );
}
