'use client';

import { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { addToImportSelection, countNewModels } from '@/lib/byok/private-provider-form';
import { PRIVATE_PROVIDER_ENDPOINT_LABELS } from '@/lib/byok/private-provider-kind';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';

const PAGE_SIZE = 50;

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
  models: ImportedByokPrivateModel[];
  /** Upstream ids the private provider already has; selecting one updates that model. */
  listedInternalIds: ReadonlySet<string>;
  /** How many more new models the private provider can take. */
  capacity: number;
  selected: ReadonlySet<string>;
  onSelectedChange: (selected: ReadonlySet<string>) => void;
  listClassName?: string;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const indexedModels = useMemo(
    () =>
      models.map(model => ({
        model,
        searchable: [model.id, model.internal_id, model.name ?? ''].map(value =>
          value.toLowerCase()
        ),
      })),
    [models]
  );
  const query = search.trim().toLowerCase();
  const matching = useMemo(() => {
    if (!query) return models;
    return indexedModels
      .filter(entry => entry.searchable.some(value => value.includes(query)))
      .map(entry => entry.model);
  }, [indexedModels, models, query]);

  const totalPages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const pageModels = matching.slice(pageStart, pageStart + PAGE_SIZE);

  const selectedMatchingCount = useMemo(
    () => matching.reduce((count, model) => count + (selected.has(model.internal_id) ? 1 : 0), 0),
    [matching, selected]
  );
  const allMatchingSelected = matching.length > 0 && selectedMatchingCount === matching.length;
  const atCapacity = useMemo(
    () => countNewModels(selected, listedInternalIds) >= capacity,
    [capacity, listedInternalIds, selected]
  );
  const canSelectMore = useMemo(
    () => matching.some(model => listedInternalIds.has(model.internal_id) || !atCapacity),
    [atCapacity, listedInternalIds, matching]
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

  const toggleAllMatching = (checked: boolean) => {
    if (checked) {
      onSelectedChange(
        addToImportSelection(
          selected,
          matching.map(model => model.internal_id),
          capacity,
          listedInternalIds
        )
      );
      return;
    }
    const next = new Set(selected);
    for (const model of matching) next.delete(model.internal_id);
    onSelectedChange(next);
  };

  return (
    <div className="flex min-h-0 flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          value={search}
          onChange={e => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder="Search models"
          aria-label="Search models"
          className="sm:flex-1"
        />
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={
              allMatchingSelected ? true : selectedMatchingCount > 0 ? 'indeterminate' : false
            }
            onCheckedChange={checked => toggleAllMatching(checked === true)}
            disabled={matching.length === 0 || (selectedMatchingCount === 0 && !canSelectMore)}
          />
          Select all{search.trim() ? ' matching' : ''}
        </label>
      </div>
      <ul className={cn('min-h-0 flex-1 overflow-y-auto border-y', listClassName)}>
        {matching.length === 0 ? (
          <li className="text-muted-foreground py-6 text-center text-sm">No models match.</li>
        ) : (
          pageModels.map(model => {
            const listed = listedInternalIds.has(model.internal_id);
            const route = model.endpoint && PRIVATE_PROVIDER_ENDPOINT_LABELS[model.endpoint];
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
                    {route ? (
                      <span className="text-muted-foreground block truncate text-xs">{route}</span>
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
      {matching.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span className="text-muted-foreground tabular-nums">
            Showing {pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, matching.length)} of{' '}
            {matching.length}
          </span>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Previous page"
              onClick={() => setPage(Math.max(1, currentPage - 1))}
              disabled={currentPage <= 1}
            >
              <ChevronLeft className="h-4 w-4" />
              Previous
            </Button>
            <span className="text-muted-foreground tabular-nums">
              Page {currentPage} of {totalPages}
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label="Next page"
              onClick={() => setPage(Math.min(totalPages, currentPage + 1))}
              disabled={currentPage >= totalPages}
            >
              Next
              <ChevronRight className="h-4 w-4" />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
