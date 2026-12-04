'use client';

import { useMemo, useState } from 'react';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  addToImportSelection,
  countNewModels,
  describeImportAction,
  findUnlistedRows,
  removalLeavesNoModel,
  type PrivateModelRow,
} from '@/lib/byok/private-provider-form';
import { ByokPrivateProviderModelSelection } from './ByokPrivateProviderModelSelection';
import { ByokPrivateProviderRemoveUnlisted } from './ByokPrivateProviderRemoveUnlisted';

export function ByokPrivateProviderImportDialog({
  models,
  truncated,
  rows,
  capacity,
  onImport,
  onClose,
}: {
  /** The models the private provider lists. */
  models: ImportedByokPrivateModel[];
  /** The list may hold more models than were read. */
  truncated: boolean;
  /** The models in the form; those the private provider lists are updated, the others added. */
  rows: PrivateModelRow[];
  /** How many more new models the private provider can take. */
  capacity: number;
  /** `removeUnlistedFrom` is set when the models the private provider no longer lists go. */
  onImport: (
    models: ImportedByokPrivateModel[],
    removeUnlistedFrom: ReadonlySet<string> | null
  ) => void;
  onClose: () => void;
}) {
  const listedInternalIds = useMemo(() => new Set(rows.map(row => row.internal_id.trim())), [rows]);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() =>
    addToImportSelection(
      new Set(),
      models.map(model => model.internal_id),
      capacity,
      listedInternalIds
    )
  );
  const [removeUnlisted, setRemoveUnlisted] = useState(false);
  const newCount = countNewModels(selected, listedInternalIds);
  const updateCount = selected.size - newCount;
  const remaining = Math.max(0, capacity - newCount);

  const sourceInternalIds = useMemo(
    () => new Set(models.map(model => model.internal_id)),
    [models]
  );
  const unlisted = useMemo(
    () => findUnlistedRows(rows, sourceInternalIds),
    [rows, sourceInternalIds]
  );
  const unavailableReason = truncated
    ? 'The list is incomplete.'
    : removalLeavesNoModel(rows, unlisted, newCount)
      ? 'This would leave no model.'
      : null;
  const removed = removeUnlisted && !unavailableReason ? unlisted.length : 0;

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>Import models</DialogTitle>
          <DialogDescription>
            The private provider lists {models.length} model{models.length === 1 ? '' : 's'}. Select
            the ones to add or update, then check their limits before saving. {remaining} of{' '}
            {capacity} new model slot
            {capacity === 1 ? '' : 's'} left.
            {truncated
              ? ' The list was too long to read completely, so some models may be missing. Add those by hand.'
              : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3">
          <ByokPrivateProviderModelSelection
            models={models}
            listedInternalIds={listedInternalIds}
            capacity={capacity}
            selected={selected}
            onSelectedChange={setSelected}
            listClassName="-mx-6 px-6"
          />
          <ByokPrivateProviderRemoveUnlisted
            unlisted={unlisted}
            source="/models"
            checked={removeUnlisted}
            onCheckedChange={setRemoveUnlisted}
            unavailableReason={unavailableReason}
          />
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            disabled={selected.size === 0 && removed === 0}
            onClick={() =>
              onImport(
                models.filter(model => selected.has(model.internal_id)),
                removed > 0 ? sourceInternalIds : null
              )
            }
          >
            {describeImportAction({ added: newCount, updated: updateCount, removed })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
