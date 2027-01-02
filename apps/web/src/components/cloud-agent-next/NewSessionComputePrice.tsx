'use client';

import { Box } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { kiloContainersInstance } from '@/lib/cloud-agent/compute-price';
import { useComputeRatePresentation } from '@/hooks/useComputeRatePresentation';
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
  /** Defer the sandbox options query while initial repository selection is unresolved. */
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
  const presentationOf = useComputeRatePresentation(organizationId, { instance });
  const presentation = presentationOf(destination);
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
