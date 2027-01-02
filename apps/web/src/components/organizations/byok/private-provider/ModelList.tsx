'use client';

import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, Download, Library, Pencil, Plus, Trash2 } from 'lucide-react';
import { BYOK_PRIVATE_PROVIDER_MAX_MODELS } from '@kilocode/db/schema-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import {
  isPrivateModelInCatalogMode,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_ENDPOINT_LABELS,
  countModelOverrides,
  formatTokenCount,
  getModelEndpoint,
  getModelFieldVisibility,
} from '@/lib/byok/private-provider-kind';
import type { PrivateProviderCatalogModelIds } from '../usePrivateProviderCatalogModelIds';
import { FieldHint } from './fields';

const SEARCH_THRESHOLD = 8;
const PAGE_SIZE = 25;

export type ModelSources = {
  /** Set when the provider's /models list can be read. */
  onImport: (() => void) | null;
  importPending: boolean;
  /** Why the /models import cannot run yet. */
  importBlocker: string | null;
  onModelsDev: () => void;
  onAdd: () => void;
};

function AddModelsMenu({ sources, full }: { sources: ModelSources; full: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" disabled={sources.importPending}>
          <Plus />
          {sources.importPending ? 'Importing…' : 'Add models'}
          <ChevronDown />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {sources.onImport ? (
          <DropdownMenuItem
            onSelect={sources.onImport}
            disabled={sources.importBlocker !== null}
            title={sources.importBlocker ?? undefined}
          >
            <Download />
            Import from the provider
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem onSelect={sources.onModelsDev}>
          <Library />
          Choose from models.dev
        </DropdownMenuItem>
        {full ? null : (
          <DropdownMenuItem onSelect={sources.onAdd}>
            <Pencil />
            Add manually
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function matches(row: PrivateModelRow, query: string) {
  if (!query) return true;
  return [row.id, row.internal_id, row.name].some(value => value.toLowerCase().includes(query));
}

type ProviderContext = Pick<PrivateProviderForm, 'type' | 'api_kinds'>;

type VisibleModelRow = { row: PrivateModelRow; index: number };

const ModelRow = memo(function ModelRow({
  row,
  providerContext,
  index,
  catalogWarning,
  onEdit,
  onRemove,
}: {
  row: PrivateModelRow;
  providerContext: ProviderContext;
  index: number;
  catalogWarning: boolean;
  onEdit: (rowKey: string) => void;
  onRemove: (rowKey: string) => void;
}) {
  const id = row.id.trim();
  const upstream = row.internal_id.trim();
  const label = id || `model ${index + 1}`;
  const context = formatTokenCount(row.context_length);
  const output = formatTokenCount(row.max_completion_tokens);
  const incomplete = id === '' || context === null || output === null;
  const rates = row.pricing?.internalId === upstream ? row.pricing.tiers[0] : null;
  const visibility = getModelFieldVisibility(row, providerContext);
  const overrides = countModelOverrides(row, providerContext, visibility);
  const endpoint = getModelEndpoint(row, providerContext.type);
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">{row.name.trim() || id || 'Untitled model'}</div>
        <div className="text-muted-foreground truncate font-mono text-xs">
          {id || '—'}
          {upstream && upstream !== id ? ` → ${upstream}` : ''}
        </div>
        {rates && (
          <div className="text-muted-foreground text-xs tabular-nums">
            ${rates.input} input · ${rates.output} output / 1M tokens
          </div>
        )}
        {catalogWarning ? (
          <p className="text-status-warning text-xs">
            Not a Kilo catalog model ID, so it is not served in catalog mode
          </p>
        ) : null}
        {visibility.apiKinds?.length === 0 ? (
          <p className="text-status-warning text-xs">
            No selected API is available. Edit this model or enable its API on the provider.
          </p>
        ) : null}
      </div>
      <div className="hidden shrink-0 flex-wrap items-center justify-end gap-1.5 sm:flex">
        {incomplete ? <Badge variant="warning">Incomplete</Badge> : null}
        {endpoint ? (
          <Badge variant="outline">{PRIVATE_PROVIDER_ENDPOINT_LABELS[endpoint]}</Badge>
        ) : null}
        {row.flags.includes('vision') ? <Badge variant="secondary">Images</Badge> : null}
        {row.flags.includes('reasoning') ? <Badge variant="secondary">Reasoning</Badge> : null}
        {overrides > 0 ? (
          <Badge variant="outline">
            {overrides} override{overrides === 1 ? '' : 's'}
          </Badge>
        ) : null}
      </div>
      <span className="text-muted-foreground w-28 shrink-0 text-right text-xs tabular-nums">
        {context && output ? `${context} · ${output} out` : null}
      </span>
      <div className="flex shrink-0 gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => onEdit(row.rowKey)}
          aria-label={`Edit ${label}`}
        >
          <Pencil />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => onRemove(row.rowKey)}
          aria-label={`Remove ${label}`}
        >
          <Trash2 />
        </Button>
      </div>
    </li>
  );
});

const ModelRowsList = memo(function ModelRowsList({
  visible,
  providerContext,
  keyCatalogMode,
  catalogModelIds,
  onEdit,
  onRemove,
}: {
  visible: VisibleModelRow[];
  providerContext: ProviderContext;
  keyCatalogMode: boolean;
  catalogModelIds: PrivateProviderCatalogModelIds | null;
  onEdit: (rowKey: string) => void;
  onRemove: (rowKey: string) => void;
}) {
  return (
    <ul className="max-h-[28rem] divide-y overflow-y-auto rounded-md border">
      {visible.length === 0 ? (
        <li className="text-muted-foreground py-6 text-center text-sm">No models match.</li>
      ) : (
        visible.map(({ row, index }) => {
          const id = row.id.trim();
          return (
            <ModelRow
              key={row.rowKey}
              row={row}
              providerContext={providerContext}
              index={index}
              catalogWarning={
                isPrivateModelInCatalogMode(row, keyCatalogMode) &&
                !!catalogModelIds?.checked.has(id) &&
                !catalogModelIds.served.has(id)
              }
              onEdit={onEdit}
              onRemove={onRemove}
            />
          );
        })
      )}
    </ul>
  );
});

export function ModelList({
  form,
  keyCatalogMode,
  catalogModelIds,
  sources,
  onEdit,
  onRemove,
}: {
  form: PrivateProviderForm;
  /** Whether the key serves Kilo catalog model IDs; a model without a setting follows it. */
  keyCatalogMode: boolean;
  catalogModelIds: PrivateProviderCatalogModelIds | null;
  sources: ModelSources;
  onEdit: (rowKey: string) => void;
  onRemove: (rowKey: string) => void;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const rows = form.models;
  const providerContext = useMemo<ProviderContext>(
    () => ({ type: form.type, api_kinds: form.api_kinds }),
    [form.type, form.api_kinds]
  );
  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    const matched: VisibleModelRow[] = [];
    rows.forEach((row, index) => {
      if (matches(row, query)) matched.push({ row, index });
    });
    return matched;
  }, [rows, search]);
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const activePage = Math.min(page, pageCount - 1);
  const pageStart = activePage * PAGE_SIZE;
  const pageRows = useMemo(
    () => visible.slice(pageStart, pageStart + PAGE_SIZE),
    [visible, pageStart]
  );
  const full = rows.length >= BYOK_PRIVATE_PROVIDER_MAX_MODELS;
  useEffect(() => {
    if (activePage !== page) setPage(activePage);
  }, [activePage, page]);

  return (
    <section className="space-y-3" aria-labelledby="private-models-heading">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="private-models-heading" className="type-label">
          Models <span className="text-muted-foreground font-normal">({rows.length})</span>
        </h3>
        <AddModelsMenu sources={sources} full={full} />
      </div>
      <FieldHint>
        {keyCatalogMode ? (
          <>
            Model IDs are Kilo catalog IDs, such as <code>anthropic/claude-sonnet-4.5</code>;
            requests for them use this provider.
          </>
        ) : (
          <>
            Clients select these models as <code>private-…/&lt;model ID&gt;</code>. The provider
            receives the upstream ID.
          </>
        )}
      </FieldHint>
      {rows.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-md border border-dashed px-4 py-8 text-center">
          <p className="text-muted-foreground text-sm">No models yet.</p>
          <div className="flex flex-wrap justify-center gap-2">
            {sources.onImport ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={sources.onImport}
                disabled={sources.importBlocker !== null || sources.importPending}
                title={sources.importBlocker ?? undefined}
              >
                <Download />
                {sources.importPending ? 'Importing…' : 'Import from the provider'}
              </Button>
            ) : null}
            <Button type="button" variant="outline" size="sm" onClick={sources.onModelsDev}>
              <Library />
              Choose from models.dev
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={sources.onAdd}>
              <Plus />
              Add manually
            </Button>
          </div>
        </div>
      ) : (
        <>
          {/* Stays while a search filters the list, so it can always be cleared. */}
          {rows.length > SEARCH_THRESHOLD || search !== '' ? (
            <Input
              value={search}
              onChange={e => {
                setSearch(e.target.value);
                setPage(0);
              }}
              placeholder="Search models"
              aria-label="Search models"
              className="h-8"
            />
          ) : null}
          <ModelRowsList
            visible={pageRows}
            providerContext={providerContext}
            keyCatalogMode={keyCatalogMode}
            catalogModelIds={catalogModelIds}
            onEdit={onEdit}
            onRemove={onRemove}
          />
          {pageCount > 1 ? (
            <div className="flex items-center justify-between gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activePage === 0}
                onClick={() => setPage(activePage - 1)}
                aria-label="Previous page"
              >
                Previous
              </Button>
              <span className="text-muted-foreground text-xs tabular-nums">
                Page {activePage + 1} of {pageCount}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={activePage >= pageCount - 1}
                onClick={() => setPage(activePage + 1)}
                aria-label="Next page"
              >
                Next
              </Button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
