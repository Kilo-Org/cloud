'use client';

import { useId } from 'react';
import { Checkbox } from '@/components/ui/checkbox';
import type { PrivateModelRow } from '@/lib/byok/private-provider-form';

const MAX_NAMED = 3;

function modelName(row: PrivateModelRow) {
  return row.internal_id.trim() || row.id.trim() || 'Unnamed model';
}

/**
 * An opt-in to remove the models the import source no longer lists. Names the affected models,
 * and says why the option is unavailable when `unavailableReason` is set.
 */
export function ByokPrivateProviderRemoveUnlisted({
  unlisted,
  source,
  checked,
  onCheckedChange,
  unavailableReason,
}: {
  unlisted: readonly PrivateModelRow[];
  /** Where the list comes from, for example `/models`. */
  source: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  unavailableReason: string | null;
}) {
  const id = useId();
  if (unlisted.length === 0) return null;

  const names = unlisted.map(modelName);
  const named = names.slice(0, MAX_NAMED).join(', ');
  const more = names.length - MAX_NAMED;

  return (
    <div className="flex items-start gap-2 text-sm">
      <Checkbox
        id={id}
        className="mt-0.5"
        checked={checked && !unavailableReason}
        disabled={unavailableReason !== null}
        onCheckedChange={value => onCheckedChange(value === true)}
      />
      <div className="min-w-0 space-y-0.5">
        <label htmlFor={id}>
          Remove {unlisted.length} model{unlisted.length === 1 ? '' : 's'} that {source} no longer
          lists
        </label>
        <p className="text-muted-foreground text-xs" title={names.join(', ')}>
          <span className="font-mono">{named}</span>
          {more > 0 ? ` and ${more} more` : ''}
          {unavailableReason ? ` · ${unavailableReason}` : ''}
        </p>
      </div>
    </div>
  );
}
