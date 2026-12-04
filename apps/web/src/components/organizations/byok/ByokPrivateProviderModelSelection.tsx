'use client';

import { useState } from 'react';
import type { ByokPrivateModel } from '@kilocode/db/schema-types';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import {
  PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS,
  addToImportSelection,
  countNewModels,
} from '@/lib/byok/private-provider-form';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';

function matchesSearch(model: ByokPrivateModel, search: string) {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [model.id, model.internal_id, model.name ?? ''].some(value =>
    value.toLowerCase().includes(query)
  );
}

/** What a model sets itself, for the list: its own base URL and APIs. */
function describeOverrides(model: ByokPrivateModel): string | null {
  const parts = [
    model.base_url,
    model.request_format && PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS[model.request_format],
    model.api_kinds?.map(kind => API_KIND_LABELS[kind]).join(', '),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * A searchable list of models to pick from, selected by upstream id, with a limit on how many can
 * be picked. Models whose upstream id is already listed update that model and take no slot.
 */
export function ByokPrivateProviderModelSelection({
  models,
  listedInternalIds,
  capacity,
  selected,
  onSelectedChange,
  listClassName,
}: {
  models: ByokPrivateModel[];
  /** Upstream ids the private provider already has; selecting one updates that model. */
  listedInternalIds: ReadonlySet<string>;
  /** How many more new models the private provider can take. */
  capacity: number;
  selected: ReadonlySet<string>;
  onSelectedChange: (selected: ReadonlySet<string>) => void;
  listClassName?: string;
}) {
  const [search, setSearch] = useState('');

  const visible = models.filter(model => matchesSearch(model, search));
  const selectable = visible;
  const selectedVisible = selectable.filter(model => selected.has(model.internal_id)).length;
  const allVisibleSelected = selectable.length > 0 && selectedVisible === selectable.length;
  const atCapacity = countNewModels(selected, listedInternalIds) >= capacity;
  const canSelectMore = selectable.some(
    model => listedInternalIds.has(model.internal_id) || !atCapacity
  );

  const toggle = (internalId: string, checked: boolean) => {
    if (checked) {
      onSelectedChange(addToImportSelection(selected, [internalId], capacity, listedInternalIds));
      return;
    }
    const next = new Set(selected);
    next.delete(internalId);
    onSelectedChange(next);
  };

  const toggleAllVisible = (checked: boolean) => {
    if (checked) {
      onSelectedChange(
        addToImportSelection(
          selected,
          selectable.map(model => model.internal_id),
          capacity,
          listedInternalIds
        )
      );
      return;
    }
    const next = new Set(selected);
    for (const model of selectable) next.delete(model.internal_id);
    onSelectedChange(next);
  };

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search models"
          aria-label="Search models"
          className="sm:flex-1"
        />
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={allVisibleSelected ? true : selectedVisible > 0 ? 'indeterminate' : false}
            onCheckedChange={checked => toggleAllVisible(checked === true)}
            disabled={selectable.length === 0 || (selectedVisible === 0 && !canSelectMore)}
          />
          Select all{search.trim() ? ' matching' : ''}
        </label>
      </div>
      <ul className={cn('min-h-0 flex-1 overflow-y-auto border-y', listClassName)}>
        {visible.length === 0 ? (
          <li className="text-muted-foreground py-6 text-center text-sm">No models match.</li>
        ) : (
          visible.map(model => {
            const listed = listedInternalIds.has(model.internal_id);
            const overrides = describeOverrides(model);
            return (
              <li key={model.internal_id} className="border-b last:border-0">
                <label className="flex items-center gap-3 py-2 text-sm">
                  <Checkbox
                    checked={selected.has(model.internal_id)}
                    disabled={!listed && atCapacity && !selected.has(model.internal_id)}
                    onCheckedChange={checked => toggle(model.internal_id, checked)}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{model.name ?? model.internal_id}</span>
                    <span className="text-muted-foreground block truncate font-mono text-xs">
                      {model.id === model.internal_id
                        ? model.id
                        : `${model.id} · upstream ${model.internal_id}`}
                    </span>
                    {overrides ? (
                      <span className="text-muted-foreground block truncate font-mono text-xs">
                        {overrides}
                      </span>
                    ) : null}
                  </span>
                  {listed ? <Badge variant="secondary">Update</Badge> : null}
                  <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                    {model.context_length.toLocaleString()} tokens
                  </span>
                </label>
              </li>
            );
          })
        )}
      </ul>
    </div>
  );
}
