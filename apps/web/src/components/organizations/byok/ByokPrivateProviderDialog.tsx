'use client';

import { Dialog, DialogContent } from '@/components/ui/dialog';
import {
  ByokPrivateProviderForm,
  type ByokPrivateProviderDialogKey,
} from './private-provider/ByokPrivateProviderForm';

export type { ByokPrivateProviderDialogKey };

export function ByokPrivateProviderDialog({
  organizationId,
  open,
  editingKey,
  canChangeCatalogMode,
  onOpenChange,
  onSaved,
}: {
  organizationId: string;
  open: boolean;
  /** The private provider key being edited, or null to add one. */
  editingKey: ByokPrivateProviderDialogKey | null;
  /** Whether the caller is an owner or admin; for an edited key, its own flag decides. */
  canChangeCatalogMode: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto]">
        {open ? (
          <ByokPrivateProviderForm
            key={editingKey?.id ?? 'new'}
            organizationId={organizationId}
            editingKey={editingKey}
            canChangeCatalogMode={canChangeCatalogMode}
            onClose={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
