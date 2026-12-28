'use client';

import { useState, type ReactNode } from 'react';
import { ChevronRight, Monitor, ShieldCheck } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { NAMED_POLICY_KINDS, namedPolicyKindLabels, type NamedPolicyKind } from './named-policy-ui';

const optionDetails = {
  agent_permissions: {
    Icon: ShieldCheck,
    description: 'Control which tools agents may run.',
  },
  client_configuration: {
    Icon: Monitor,
    description: 'Control auto-approval, telemetry, and cost display.',
  },
} satisfies Record<NamedPolicyKind, { Icon: typeof ShieldCheck; description: string }>;

const options = NAMED_POLICY_KINDS.map(kind => ({ kind, ...optionDetails[kind] }));

export function NamedPolicyKindPicker({
  trigger,
  onSelect,
  align = 'end',
}: {
  trigger: ReactNode;
  onSelect: (kind: NamedPolicyKind) => void;
  align?: 'start' | 'center' | 'end';
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align={align} className="z-[70] p-1">
        {options.map(({ kind, Icon, description }) => (
          <button
            key={kind}
            type="button"
            className="flex w-full cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-left hover:bg-surface-hover"
            onClick={() => {
              setOpen(false);
              onSelect(kind);
            }}
          >
            <Icon className="size-4 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="type-body block font-medium">{namedPolicyKindLabels[kind]}</span>
              <span className="type-label text-muted-foreground block">{description}</span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
          </button>
        ))}
      </PopoverContent>
    </Popover>
  );
}
