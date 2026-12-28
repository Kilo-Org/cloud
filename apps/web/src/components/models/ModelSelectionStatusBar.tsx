'use client';

import { Button } from '@/components/ui/button';
import { Save, X } from 'lucide-react';
import { cn } from '@/lib/utils';

type ModelSelectionActionsProps = {
  hasUnsavedChanges: boolean;
  isSaving?: boolean;
  selectedProvidersCount: number;
  selectedModelsCount: number;
  onSave: () => void;
  onCancel: () => void;
};

function ModelSelectionActions({
  hasUnsavedChanges,
  isSaving = false,
  selectedProvidersCount,
  selectedModelsCount,
  onSave,
  onCancel,
}: ModelSelectionActionsProps) {
  const disabled = !hasUnsavedChanges || isSaving;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-foreground text-sm font-medium">
        {selectedProvidersCount} {selectedProvidersCount === 1 ? 'Provider' : 'Providers'} enabled
        and {selectedModelsCount} {selectedModelsCount === 1 ? 'model' : 'models'} enabled
      </span>
      <div className="flex items-center gap-2 max-sm:w-full">
        <Button
          variant="outline"
          disabled={disabled}
          onClick={onCancel}
          size="sm"
          className="flex items-center gap-2 max-sm:h-11 max-sm:flex-1"
        >
          <X className="h-4 w-4" />
          Discard changes
        </Button>
        <Button
          variant="primary"
          disabled={disabled}
          onClick={onSave}
          size="sm"
          className="flex items-center gap-2 max-sm:h-11 max-sm:flex-1"
        >
          <Save className="h-4 w-4" />
          Save changes
        </Button>
      </div>
    </div>
  );
}

export function ModelSelectionStatusBar({
  isVisible,
  ...actions
}: Omit<ModelSelectionActionsProps, 'hasUnsavedChanges'> & { isVisible: boolean }) {
  return (
    <div
      inert={!isVisible}
      aria-hidden={!isVisible}
      className={cn(
        'bg-accent/95 fixed bottom-6 left-1/2 z-50 mx-6 w-full max-w-6xl max-xl:mx-0 max-xl:w-[calc(100%-2rem)] -translate-x-1/2 rounded-lg border shadow-2xl backdrop-blur-sm transition-all duration-300 ease-in-out',
        isVisible ? 'translate-y-0 opacity-100' : 'translate-y-full opacity-0'
      )}
    >
      <div className="px-6 py-4 max-sm:px-4 max-sm:py-3">
        <ModelSelectionActions hasUnsavedChanges={isVisible} {...actions} />
      </div>
    </div>
  );
}

/**
 * The same actions inside a modal dialog, which covers the page's status bar. Always rendered, so
 * the dialog does not resize when the first change is made.
 */
export function ModelSelectionDialogFooter(props: ModelSelectionActionsProps) {
  return (
    <div className="shrink-0 border-t pt-4">
      <ModelSelectionActions {...props} />
    </div>
  );
}
