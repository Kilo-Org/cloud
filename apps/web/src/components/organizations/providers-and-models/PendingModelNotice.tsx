import { Button } from '@/components/ui/button';

export function PendingModelNotice({
  onKeepDisabled,
  isSaving = false,
}: {
  onKeepDisabled?: () => void;
  isSaving?: boolean;
}) {
  return (
    <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-xs whitespace-normal">
      Will be enabled automatically, or when you next save model changes.
      {onKeepDisabled && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isSaving}
          onClick={onKeepDisabled}
        >
          Keep disabled
        </Button>
      )}
    </div>
  );
}
