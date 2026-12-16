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
      Enables on the next sync or model save.
      {onKeepDisabled && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isSaving}
          onClick={event => {
            // In the Models tab the notice sits inside the checkbox label.
            event.preventDefault();
            onKeepDisabled();
          }}
        >
          Keep disabled
        </Button>
      )}
    </div>
  );
}
