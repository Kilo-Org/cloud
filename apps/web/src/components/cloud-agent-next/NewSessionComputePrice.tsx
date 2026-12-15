'use client';

import { Box } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  COMPUTE_PRICING_URL,
  computeBillingNotice,
  computePriceNote,
  kiloContainersInstance,
} from '@/lib/cloud-agent/compute-price';
import { usePersonalComputeBillingMode } from '@/hooks/usePersonalComputeBillingMode';
import type { EnvironmentRepository, EnvironmentSummary } from '@/hooks/useCloudAgentEnvironments';
import { repositoryName } from './environment-repositories';
import { formatSandboxCapacity } from './sandbox-selection';
import { newSessionSandboxDestination } from '@/lib/cloud-agent/new-session-sandbox';

/**
 * Tells a personal account that Kilo bills its sandbox's compute, with the price when known.
 * Hidden for sandboxes Kilo does not meter and until the billing mode is known.
 */
export function NewSessionComputePrice({
  repository,
  environment,
}: {
  repository: EnvironmentRepository | undefined;
  environment: EnvironmentSummary | null | undefined;
}) {
  const trpc = useTRPC();
  const selection = useQuery({
    ...trpc.cloudAgentNext.getSandboxSelectionOptions.queryOptions(
      repository
        ? { repositoryType: repository.platform, repositoryFullName: repositoryName(repository) }
        : {}
    ),
    retry: false,
  });
  const destination = newSessionSandboxDestination(environment?.sandboxAllocation, selection.data);
  const instance = kiloContainersInstance(destination);
  const rates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, { enabled: instance !== null })
  );
  const billingMode = usePersonalComputeBillingMode(instance);
  const note = computePriceNote(
    billingMode,
    rates.data?.find(rate => rate.instance === instance)
  );
  if (!billingMode || !destination) return null;

  return (
    <>
      <p className="text-muted-foreground mt-0.5 pl-[calc(0.5rem+1px)] text-xs">
        {computeBillingNotice(billingMode)}{' '}
        <a
          href={COMPUTE_PRICING_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-link hover:text-link-hover underline underline-offset-4"
        >
          View compute pricing
        </a>
      </p>
      {note && (
        <p className="text-muted-foreground mt-0.5 flex items-center gap-1.5 pl-[calc(0.5rem+1px)] text-xs tabular-nums">
          <Box className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {note.label}: {note.price} · {formatSandboxCapacity(destination)}
          </span>
        </p>
      )}
    </>
  );
}
