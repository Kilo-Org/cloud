'use client';

import { useId } from 'react';
import { User } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useSetAutoGitMutation, type CloudAgentSettingsData } from '@/hooks/useCloudAgentSettings';

type AutoGitSectionProps = {
  organizationId?: string;
  settings: CloudAgentSettingsData;
};

export function AutoGitSection({ organizationId, settings }: AutoGitSectionProps) {
  const headingId = useId();
  const mutation = useSetAutoGitMutation(organizationId);
  const { autoGit } = settings;
  const commitAndPush = autoGit.autoCommit && autoGit.autoPush;

  const rows = [
    {
      key: 'commitAndPush' as const,
      label: 'Automatic commit and push',
      description:
        'Commit the agent’s changes after each message and push them to the session’s branch. When off, changes stay in the workspace.',
      checked: commitAndPush,
      onChange: (checked: boolean) =>
        mutation.mutate({ ...autoGit, autoCommit: checked, autoPush: checked }),
    },
    {
      key: 'autoBranch' as const,
      label: 'Automatic branch creation',
      description:
        'Create a new branch for each new session. When off, a session works on the repository’s default branch.',
      checked: autoGit.autoBranch,
      onChange: (checked: boolean) => mutation.mutate({ ...autoGit, autoBranch: checked }),
    },
  ];

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 id={headingId} className="text-sm font-medium">
            Git
          </h4>
          <Badge variant="outline" className="text-muted-foreground">
            <User aria-hidden />
            Only you
          </Badge>
        </div>
      </div>
      <div className="divide-y rounded-lg border px-3 py-2.5">
        {rows.map(row => (
          <AutoGitRow
            key={row.key}
            label={row.label}
            description={row.description}
            checked={row.checked}
            disabled={mutation.isPending}
            onChange={row.onChange}
          />
        ))}
      </div>
      {mutation.isError && (
        <div className="flex flex-wrap items-center gap-2" role="alert">
          <p className="text-sm">Could not save the Git settings. Try again.</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => mutation.mutate(mutation.variables ?? autoGit)}
          >
            Retry
          </Button>
        </div>
      )}
    </section>
  );
}

function AutoGitRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  const descriptionId = useId();

  return (
    <div className="flex min-h-14 items-center justify-between gap-4 py-2.5 first:pt-0 last:pb-0">
      <div className="min-w-0 space-y-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={descriptionId} className="text-muted-foreground text-sm">
          {description}
        </p>
      </div>
      <Switch
        id={id}
        aria-describedby={descriptionId}
        checked={checked}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  );
}
