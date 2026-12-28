import { AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';

/** Error shown inside one report panel, so the panels that did load stay visible. */
export function UsagePanelError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 text-sm">
      <p className="text-muted-foreground flex items-center gap-2">
        <AlertCircle className="size-4 shrink-0" aria-hidden="true" />
        {message}
      </p>
      {onRetry && (
        <Button variant="secondary" size="sm" className="pointer-coarse:min-h-11" onClick={onRetry}>
          Try again
        </Button>
      )}
    </div>
  );
}
