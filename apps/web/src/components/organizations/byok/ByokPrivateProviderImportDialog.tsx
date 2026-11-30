'use client';

import { useState } from 'react';
import type { ByokPrivateModel } from '@kilocode/db/schema-types';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ByokPrivateProviderModelSelection } from './ByokPrivateProviderModelSelection';

export function ByokPrivateProviderImportDialog({
  models,
  truncated,
  listedInternalIds,
  capacity,
  onAdd,
  onClose,
}: {
  /** The models the private provider lists. */
  models: ByokPrivateModel[];
  /** The list may hold more models than were read. */
  truncated: boolean;
  /** Upstream ids the private provider already has; they cannot be added twice. */
  listedInternalIds: ReadonlySet<string>;
  /** How many more models the private provider can take. */
  capacity: number;
  onAdd: (models: ByokPrivateModel[]) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const remaining = Math.max(0, capacity - selected.size);

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>Import models</DialogTitle>
          <DialogDescription>
            The private provider lists {models.length} model{models.length === 1 ? '' : 's'}. Select
            the ones to add, then check their limits before saving. {remaining} of {capacity} model
            slot
            {capacity === 1 ? '' : 's'} left.
            {truncated
              ? ' The list was too long to read completely, so some models may be missing. Add those by hand.'
              : ''}
          </DialogDescription>
        </DialogHeader>
        <ByokPrivateProviderModelSelection
          models={models}
          listedInternalIds={listedInternalIds}
          capacity={capacity}
          selected={selected}
          onSelectedChange={setSelected}
          listClassName="-mx-6 px-6"
        />
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={selected.size === 0}
            onClick={() => onAdd(models.filter(model => selected.has(model.internal_id)))}
          >
            Add {selected.size} model{selected.size === 1 ? '' : 's'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
