import { AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';

export type UsageDataErrorStateProps = {
  onRetry?: () => void;
};

export function UsageDataErrorState({ onRetry }: UsageDataErrorStateProps) {
  return (
    <Card>
      <CardContent
        role="alert"
        className="flex min-h-64 flex-col items-center justify-center gap-3 p-6 text-center sm:p-10"
      >
        <AlertCircle className="text-muted-foreground size-5" aria-hidden="true" />
        <div>
          <h2 className="type-heading">Usage data is unavailable</h2>
          <p className="type-body text-muted-foreground mt-1 max-w-md">
            {onRetry
              ? 'The usage report could not be loaded. This is not an empty period — try loading it again.'
              : 'The usage report could not be loaded. This is not an empty period.'}
          </p>
        </div>
        {onRetry && (
          <Button
            variant="secondary"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={onRetry}
          >
            Try again
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
