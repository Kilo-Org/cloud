'use client';

import { useQuery } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import {
  computePolicyLabel,
  formatComputeRatePresentation,
  resolveComputeRatePresentation,
} from '@/lib/cloud-agent/compute-price';
import { useComputePolicy } from '@/hooks/useComputePolicy';
import { sandboxComputeInstance } from './sandbox-status';
import { computeInstanceLabel } from './compute-runs';
import { useHideSessionDollarValues } from './session-dollar-visibility';

export function SandboxComputeRate({
  snapshot,
  organizationId,
}: {
  snapshot: unknown;
  organizationId?: string;
}) {
  const trpc = useTRPC();
  const hideDollarValues = useHideSessionDollarValues();
  const instance = sandboxComputeInstance(snapshot);
  const rates = useQuery(
    trpc.computeBilling.rates.queryOptions(undefined, {
      enabled: !hideDollarValues && instance !== null,
    })
  );
  const status = useComputePolicy(hideDollarValues ? null : instance, organizationId);
  if (instance === null || hideDollarValues) return null;
  const presentation =
    status && (rates.data !== undefined || computePolicyLabel(status))
      ? resolveComputeRatePresentation(
          status,
          rates.data?.find(rate => rate.instance === instance)
        )
      : undefined;
  return (
    <section className="space-y-2 border-t pt-3 text-xs">
      <h3 className="font-medium">Compute at next start</h3>
      <dl className="flex items-baseline justify-between gap-4">
        <dt className="text-muted-foreground">{computeInstanceLabel(instance)}</dt>
        <dd className="text-right tabular-nums">
          {formatComputeRatePresentation(presentation) ?? '—'}
        </dd>
      </dl>
      <p className="text-muted-foreground">
        Compute includes idle time until the sandbox stops. Model usage is separate.
      </p>
    </section>
  );
}
