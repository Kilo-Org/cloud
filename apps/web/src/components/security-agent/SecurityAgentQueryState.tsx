'use client';

import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  getSecurityAgentQueryErrorPresentation,
  type SecurityAgentQueryOperation,
} from './security-agent-query-error';

export function SecurityAgentQueryLoadingState({
  operation,
}: {
  operation: SecurityAgentQueryOperation;
}) {
  const label =
    operation === 'permission'
      ? 'Loading GitHub connection status'
      : 'Loading Security Agent settings';

  return (
    <output
      className="bg-card border-border mx-auto block w-full max-w-3xl rounded-xl border p-6"
      aria-busy="true"
      aria-live="polite"
      aria-label={`${label}...`}
    >
      <div className="flex items-start gap-4">
        <div className="border-border bg-surface-overlay flex size-10 shrink-0 items-center justify-center rounded-lg border">
          <Loader2
            className="text-muted-foreground size-5 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <div className="space-y-1.5">
            <p className="type-eyebrow text-muted-foreground">Security Agent</p>
            <h2 className="type-heading">{label}...</h2>
          </div>
          <div className="space-y-2" aria-hidden="true">
            <Skeleton className="h-3 w-full max-w-md motion-reduce:animate-none" />
            <Skeleton className="h-3 w-2/3 max-w-sm motion-reduce:animate-none" />
          </div>
        </div>
      </div>
    </output>
  );
}

export function SecurityAgentQueryErrorState({
  error,
  operation,
  isOrg = false,
  isRetrying = false,
  onRetry,
}: {
  error: unknown;
  operation: SecurityAgentQueryOperation;
  isOrg?: boolean;
  isRetrying?: boolean;
  onRetry?: () => void;
}) {
  const presentation = getSecurityAgentQueryErrorPresentation(error, operation, isOrg);
  const showRetry = presentation.retryable && onRetry !== undefined;

  return (
    <Card
      role="alert"
      className="mx-auto flex w-full max-w-3xl flex-col gap-5 p-6 sm:flex-row sm:items-start"
    >
      <div className="border-status-destructive-border bg-status-destructive-surface flex size-10 shrink-0 items-center justify-center rounded-lg border">
        <AlertCircle className="text-status-destructive-icon size-5" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <p className="type-eyebrow text-status-destructive">
          {presentation.retryable ? 'Connection issue' : 'Access issue'}
        </p>
        <h2 className="type-heading">{presentation.title}</h2>
        <p className="type-body text-muted-foreground">{presentation.description}</p>
        <p className="type-body text-foreground">{presentation.guidance}</p>
        {showRetry && (
          <div className="pt-2">
            <Button
              variant="outline"
              type="button"
              onClick={onRetry}
              disabled={isRetrying}
              className="min-h-control-touch w-full sm:min-h-9 sm:w-auto"
            >
              <RefreshCw
                className={isRetrying ? 'animate-spin motion-reduce:animate-none' : ''}
                aria-hidden="true"
              />
              {isRetrying ? 'Retrying...' : 'Try again'}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}
