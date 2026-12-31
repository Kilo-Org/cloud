'use client';

import { formatComputeRatePresentation } from '@/lib/cloud-agent/compute-price';
import { useComputeRatePresentation } from '@/hooks/useComputeRatePresentation';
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
  const hideDollarValues = useHideSessionDollarValues();
  const instance = sandboxComputeInstance(snapshot);
  const presentationOf = useComputeRatePresentation(organizationId, {
    instance: hideDollarValues ? null : instance,
    enabled: !hideDollarValues && instance !== null,
  });
  if (instance === null || hideDollarValues) return null;
  const presentation = presentationOf(undefined);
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
