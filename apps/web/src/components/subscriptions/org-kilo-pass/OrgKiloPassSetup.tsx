'use client';

import { loadStripe, type Stripe } from '@stripe/stripe-js';
import { useMutation, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { STRIPE_PUBLISHABLE_KEY } from '@kilocode/web-shared/lib/constants';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { formatDateLabel } from '../helpers';
import { formatOrgPassMoney } from './formatters';
import { toSetupAllocations, toSetupTerms } from './mappers';
import { OrgKiloPassSetupView } from './OrgKiloPassSetupView';
import {
  childAllocationInput,
  clearOrgKiloPassSelection,
  loadOrgKiloPassSelection,
  reconcileOrgKiloPassSelection,
  saveOrgKiloPassSelection,
} from './selection';
import type {
  OrgKiloPassAllocation,
  OrgKiloPassCadence,
  OrgKiloPassTerms,
  OrgKiloPassTier,
} from './types';

let stripePromise: Promise<Stripe | null> | null = null;

function getStripe() {
  if (!stripePromise && STRIPE_PUBLISHABLE_KEY) stripePromise = loadStripe(STRIPE_PUBLISHABLE_KEY);
  return stripePromise;
}

function quote(
  terms: OrgKiloPassTerms[],
  tier: OrgKiloPassTier,
  seats: number,
  cadence: OrgKiloPassCadence
) {
  const selected = terms.find(option => option.tier === tier) ?? terms[0];
  const amount = (selected?.pricePerPassUsd ?? 0) * seats;
  const recurring = cadence === 'yearly' ? amount * 12 : amount;
  return {
    recurringTotal: `${formatOrgPassMoney(recurring)}/${cadence === 'yearly' ? 'year' : 'month'}`,
    firstCharge: formatOrgPassMoney(recurring),
  };
}

export function OrgKiloPassSetup({
  organizationId,
  organizationName,
}: {
  organizationId: string;
  organizationName: string;
}) {
  const trpc = useTRPC();
  const trpcClient = useRawTRPCClient();
  const router = useRouter();
  const setupQuery = useQuery(trpc.organizations.kiloPass.setup.queryOptions({ organizationId }));
  const checkout = useMutation(
    trpc.organizations.kiloPass.createCheckout.mutationOptions({
      onSuccess: async result => {
        let succeeded = result.kind === 'completed';
        if (result.kind === 'payment_action') {
          const stripe = await getStripe();
          if (!stripe) throw new Error('Payment system unavailable. Please try again later.');
          const { error, paymentIntent } = await stripe.handleNextAction({
            clientSecret: result.clientSecret,
          });
          if (error)
            throw new Error(error.message || 'Payment authentication failed. Please try again.');
          if (paymentIntent?.status !== 'succeeded') {
            toast.message(
              'Payment authentication is still pending. Complete it in Stripe to continue.'
            );
          } else {
            succeeded = true;
            try {
              await trpcClient.organizations.kiloPass.reconcilePayment.mutate({ organizationId });
            } catch {
              // The detail page retries reconciliation and the Stripe webhook remains authoritative.
            }
          }
        }
        if (succeeded) clearOrgKiloPassSelection(organizationId);
        router.replace(`/organizations/${organizationId}/subscriptions/kilo-pass`);
      },
      onError: error => toast.error(error.message || 'Could not start checkout.'),
    })
  );
  const [savedSelection] = useState(() =>
    typeof window === 'undefined' ? null : loadOrgKiloPassSelection(organizationId)
  );
  const [tier, setTier] = useState<OrgKiloPassTier | null>(null);
  const [allocations, setAllocations] = useState<OrgKiloPassAllocation[] | null>(null);
  const setup = setupQuery.data;

  if (setupQuery.isError)
    return getQueryErrorCode(setupQuery.error) === 'PRECONDITION_FAILED' ? (
      <OrgKiloPassSetupError message={setupQuery.error.message}>
        <Button asChild variant="outline">
          <Link href={`/organizations/${organizationId}/subscriptions`}>Subscribe to seats</Link>
        </Button>
      </OrgKiloPassSetupError>
    ) : (
      <OrgKiloPassSetupError message="Kilo Pass setup could not be loaded.">
        <Button type="button" variant="outline" onClick={() => void setupQuery.refetch()}>
          Retry
        </Button>
      </OrgKiloPassSetupError>
    );
  if (setupQuery.isPending || !setup) return <OrgKiloPassSetupLoading />;

  const terms = toSetupTerms(setup);
  const reconciledSelection = savedSelection
    ? reconcileOrgKiloPassSelection(savedSelection, {
        ...setup,
        parent: { organizationId, organizationName },
      })
    : null;
  const selectedTier =
    tier && terms.some(option => option.tier === tier)
      ? tier
      : (reconciledSelection?.tier ?? terms[0]?.tier ?? 'tier_19');
  const initialAllocations =
    reconciledSelection?.allocations ??
    toSetupAllocations(organizationId, organizationName, setup.children);
  const currentAllocations = allocations ?? initialAllocations;
  const onChildAllocationChange = (childOrganizationId: string, passCount: number) => {
    setAllocations(current =>
      (current ?? initialAllocations).map(allocation =>
        allocation.organizationId === childOrganizationId
          ? { ...allocation, passCount }
          : allocation
      )
    );
  };
  const onContinueToStripe = () => {
    saveOrgKiloPassSelection(organizationId, {
      tier: selectedTier,
      allocations: currentAllocations,
    });
    checkout.mutate({
      organizationId,
      tier: selectedTier,
      allocations: childAllocationInput(currentAllocations),
    });
  };

  return (
    <OrgKiloPassSetupView
      organizationId={organizationId}
      organizationName={organizationName}
      paidSeats={setup.paidSeatCount}
      cadence={setup.cadence}
      renewalDate={formatDateLabel(setup.renewalAt)}
      selectedTier={selectedTier}
      terms={terms}
      allocations={currentAllocations}
      quote={quote(terms, selectedTier, setup.paidSeatCount, setup.cadence)}
      isSubmitting={checkout.isPending}
      onTierChange={setTier}
      onChildAllocationChange={onChildAllocationChange}
      onContinueToStripe={onContinueToStripe}
    />
  );
}

function OrgKiloPassSetupLoading() {
  return (
    <p className="p-6 type-body text-muted-foreground" aria-busy="true">
      Loading Kilo Pass setup…
    </p>
  );
}

function OrgKiloPassSetupError({ message, children }: { message: string; children: ReactNode }) {
  return (
    <div className="space-y-3 p-6">
      <p className="type-body">{message}</p>
      {children}
    </div>
  );
}
