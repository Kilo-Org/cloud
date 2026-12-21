'use client';

import { useId } from 'react';
import { Info } from 'lucide-react';
import { toast } from 'sonner';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Button } from '@/components/ui/button';
import {
  useSetContextAllocationMutation,
  type CloudAgentSettingsData,
} from '@/hooks/useCloudAgentSettings';
import { SandboxSelect } from './SandboxSelect';
import {
  describeDefaultSandbox,
  getEligibleAllocationChoices,
  toSelectableAllocation,
} from './settings-options';

type DefaultSandboxSectionProps = {
  organizationId?: string;
  settings: CloudAgentSettingsData;
  onRetry: () => void;
};

export function DefaultSandboxSection({
  organizationId,
  settings,
  onRetry,
}: DefaultSandboxSectionProps) {
  const headingId = useId();
  const setContextAllocation = useSetContextAllocationMutation(organizationId);
  const capabilities = settings.capabilities;
  const value = setContextAllocation.isPending
    ? (setContextAllocation.variables?.allocation ?? null)
    : toSelectableAllocation(settings.contextAllocation);

  if (!capabilities) {
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-3">
        <h4 id={headingId} className="text-sm font-medium">
          Default sandbox
        </h4>
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-sm">
            Could not load sandbox options. Saved settings have not changed.
          </p>
          <p className="text-muted-foreground text-xs">
            Saved default: {settings.contextAllocation ?? 'Platform default'}
          </p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            Retry sandbox options
          </Button>
        </div>
      </section>
    );
  }
  const canChoose = capabilities.enabled;

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-1.5">
          <h4 id={headingId} className="text-sm font-medium">
            Default sandbox
          </h4>
          {canChoose && <SandboxRulesHint />}
        </div>
        <p className="text-muted-foreground text-xs">
          {canChoose
            ? `Used for new sessions ${organizationId ? 'in this organization ' : ''}unless a repository environment or override sets a sandbox.`
            : `New sessions ${organizationId ? 'in this organization ' : ''}run on this sandbox.`}
        </p>
      </div>
      <SandboxSelect
        organizationId={organizationId}
        className="sm:max-w-sm"
        value={value}
        choices={getEligibleAllocationChoices(capabilities)}
        unavailableReason={settings.contextUnavailableReason}
        noneLabel="Platform default"
        noneDescription={describeDefaultSandbox(capabilities.defaultDestination)}
        noneDestination={capabilities.defaultDestination}
        labelledBy={headingId}
        disabled={!settings.canManage || setContextAllocation.isPending}
        onChange={allocation =>
          setContextAllocation.mutate(
            { organizationId, allocation },
            { onError: error => toast.error(error.message) }
          )
        }
      />
    </section>
  );
}

function SandboxRulesHint() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="How a sandbox is chosen"
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-full outline-none focus-visible:ring-[3px] pointer-coarse:-m-2.5 pointer-coarse:size-11"
        >
          <Info className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col gap-2 text-xs">
        <p>
          The sandbox size in a repository&apos;s environment applies first. Then a repository
          override applies, then this default, then the platform default.
        </p>
        <p className="text-muted-foreground">
          A request that names a sandbox when it starts a session wins over all of them.
        </p>
        <p className="text-muted-foreground">
          If a session cannot use the selected sandbox, it runs on the next available default.
        </p>
      </PopoverContent>
    </Popover>
  );
}
