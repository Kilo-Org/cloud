'use client';

import { Box } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { computePriceNote, kiloContainersInstance } from '@/lib/cloud-agent/compute-price';
import { usePersonalComputeBillingMode } from '@/hooks/usePersonalComputeBillingMode';
import type { EnvironmentRepository, EnvironmentSummary } from '@/hooks/useCloudAgentEnvironments';
import { repositoryName } from './environment-repositories';
import { formatSandboxCapacity } from './sandbox-selection';
import { newSessionSandboxDestination } from './new-session-sandbox';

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
  if (destination?.provider.account === 'byoc') return null;

  return (
    <p className="text-muted-foreground mt-0.5 flex items-start gap-1.5 pl-[calc(0.5rem+1px)] text-xs">
      <Box className="mt-px size-3.5 shrink-0" aria-hidden="true" />
      <span>
        Starting January 5, 2027, Kilo bills personal accounts for Kilo-hosted Cloud Agent compute
        separately from model inference.{' '}
        <a
          href="https://kilo.ai/pricing#cloud-compute-pricing"
          target="_blank"
          rel="noopener noreferrer"
          className="text-link hover:text-link-hover underline underline-offset-4"
        >
          View compute pricing
        </a>
        {note && destination && (
          <span className="block tabular-nums">
            {note.label}: {note.price} · {formatSandboxCapacity(destination)}
          </span>
        )}
      </span>
    </p>
  );
}
