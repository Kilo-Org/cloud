import type { ReactNode } from 'react';
import { AlertCircle } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The current session failure, attached to the top edge of the composer so it
 * sits beside the send action it blocks, or standalone above an interaction the
 * reader must answer first. Recovery actions render on the right.
 */
export function SessionErrorNotice({
  message,
  hint,
  actions,
  attached = true,
}: {
  message: string;
  hint?: string;
  actions?: ReactNode;
  attached?: boolean;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'border-status-destructive-border bg-status-destructive-surface mx-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-1.5 text-xs',
        attached ? 'rounded-t-lg border border-b-0' : 'rounded-lg border'
      )}
    >
      <AlertCircle className="text-status-destructive-icon size-3.5 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1 py-1 break-words">
        <span className="text-foreground font-medium">{message}</span>
        {hint && <span className="text-muted-foreground"> {hint}</span>}
      </p>
      {actions && <div className="flex flex-wrap items-center gap-1.5">{actions}</div>}
    </div>
  );
}
