'use client';

import { Box } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  kiloContainersInstance,
  resolveComputeRatePresentation,
} from '@/lib/cloud-agent/compute-price';
import { useComputePolicy } from '@/hooks/useComputePolicy';
import type { EnvironmentRepository, EnvironmentSummary } from '@/hooks/useCloudAgentEnvironments';
import { repositoryName } from './environment-repositories';
import { formatSandboxCapacity } from './sandbox-selection';
import { newSessionSandboxDestination } from './new-session-sandbox';

/** The compute price of a session's sandbox. Hidden until the price and billing mode are known. */
export function NewSessionComputePrice({
  organizationId,
  repository,
  environment,
  enabled = true,
}: {
  organizationId?: string;
  repository: EnvironmentRepository | undefined;
  environment: EnvironmentSummary | null | undefined;
  /** Defer the selection request while the session's repository is still being resolved. */
  enabled?: boolean;
}) {
  const trpc = useTRPC();
  const input = repository
    ? { repositoryType: repository.platform, repositoryFullName: repositoryName(repository) }
    : {};
  const selection = useQuery({
    ...(organizationId
      ? trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryOptions({
          organizationId,
          ...input,
        })
      : trpc.cloudAgentNext.getSandboxSelectionOptions.queryOptions(input)),
    enabled,
    retry: false,
  });
  const destination = newSessionSandboxDestination(
    environment?.sandboxAllocation,
    enabled ? selection.data : undefined
  );
  const instance = kiloContainersInstance(destination);
  const rates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, { enabled: instance !== null })
  );
  const status = useComputePolicy(instance, organizationId);
  const presentation = status
    ? resolveComputeRatePresentation(
        status,
        rates.data?.find(rate => rate.instance === instance)
      )
    : undefined;
  const note =
    presentation?.kind === 'policy'
      ? { label: 'Compute', price: presentation.label }
      : presentation?.kind === 'price'
        ? { label: presentation.label, price: presentation.price }
        : null;
  if (!note || !destination) return null;

  return (
    <p className="text-muted-foreground mt-0.5 flex items-center gap-1.5 pl-[calc(0.5rem+1px)] text-xs tabular-nums">
      <Box className="size-3.5 shrink-0" aria-hidden="true" />
      <span>
        {note.label}: {note.price} · {formatSandboxCapacity(destination)}
      </span>
    </p>
  );
}
