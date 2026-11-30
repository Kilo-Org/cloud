'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ByokPrivateModel } from '@kilocode/db/schema-types';
import { Info, TriangleAlert } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  applyModelsDevPlaceholders,
  listModelsDevPlaceholders,
  type ModelsDevPlaceholder,
} from '@/lib/byok/private-provider-models-dev-placeholders';
import {
  addToImportSelection,
  PRIVATE_PROVIDER_REASONING_FORMAT_LABELS,
  PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS,
  privateProviderClientProviderLabel,
} from '@/lib/byok/private-provider-form';
import type {
  ByokPrivateProviderModelsDevProposal,
  ModelsDevProviderSummary,
  ProposedByokPrivateProviderDefinition,
} from '@/lib/byok/types';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import { useTRPC } from '@/lib/trpc/utils';
import { ByokPrivateProviderModelSelection } from './ByokPrivateProviderModelSelection';

export type AppliedModelsDevProposal = {
  /** With the placeholders filled in. */
  definition: ProposedByokPrivateProviderDefinition;
  /** The models the user selected. */
  models: ByokPrivateModel[];
  credentials_type: ByokPrivateProviderModelsDevProposal['credentials_type'];
};

const DESCRIPTION =
  'Fills the form once from models.dev. Nothing is synced afterwards, and models.dev has no credentials: you still enter them yourself.';

function matchesProvider(provider: ModelsDevProviderSummary, search: string) {
  const query = search.trim().toLowerCase();
  if (!query) return true;
  return [provider.name, provider.id].some(value => value.toLowerCase().includes(query));
}

function ProviderStep({
  organizationId,
  onSelect,
  onClose,
}: {
  organizationId: string;
  onSelect: (provider: ModelsDevProviderSummary) => void;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const { data, isLoading, error, refetch } = useQuery(
    trpc.byok.listModelsDevProvidersForPrivateProvider.queryOptions({ organizationId })
  );
  const visible = data?.filter(provider => matchesProvider(provider, search)) ?? [];

  return (
    <>
      <DialogHeader>
        <DialogTitle>Import from models.dev</DialogTitle>
        <DialogDescription>Choose the provider to start from. {DESCRIPTION}</DialogDescription>
      </DialogHeader>
      <div className="-mx-6 flex min-h-0 flex-col gap-2 px-6">
        <Input
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search providers"
          aria-label="Search providers"
          disabled={!data}
        />
        {error ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>Failed to load the models.dev providers: {error.message}</span>
              <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        ) : isLoading ? (
          <p className="text-muted-foreground py-6 text-center text-sm">Loading providers…</p>
        ) : (
          <ul className="min-h-0 flex-1 overflow-y-auto border-y">
            {visible.length === 0 ? (
              <li className="text-muted-foreground py-6 text-center text-sm">
                No providers match.
              </li>
            ) : (
              visible.map(provider => (
                <li key={provider.id} className="border-b last:border-0">
                  <button
                    type="button"
                    onClick={() => onSelect(provider)}
                    className="hover:bg-muted/50 focus-visible:ring-ring/50 flex w-full items-center gap-3 px-1 py-2 text-left text-sm focus-visible:ring-2 focus-visible:outline-none"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{provider.name}</span>
                      <span className="text-muted-foreground block truncate font-mono text-xs">
                        {provider.id}
                      </span>
                    </span>
                    <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                      {provider.model_count} model{provider.model_count === 1 ? '' : 's'}
                    </span>
                  </button>
                </li>
              ))
            )}
          </ul>
        )}
      </div>
      <DialogFooter className="gap-2">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
      </DialogFooter>
    </>
  );
}

function initialPlaceholderValues(placeholders: ModelsDevPlaceholder[]) {
  return Object.fromEntries(
    placeholders.map(placeholder => [placeholder.name, placeholder.default_value ?? ''])
  );
}

function SettingsPreview({ definition }: { definition: ProposedByokPrivateProviderDefinition }) {
  return (
    <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_minmax(0,1fr)]">
      <dt className="text-muted-foreground">Base URL</dt>
      <dd className="font-mono text-xs break-all">
        {definition.base_url || <span className="font-sans">Not known</span>}
      </dd>
      {definition.request_format && definition.request_format !== 'standard' ? (
        <>
          <dt className="text-muted-foreground">Request format</dt>
          <dd>{PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS[definition.request_format]}</dd>
        </>
      ) : null}
      <dt className="text-muted-foreground">Supported APIs</dt>
      <dd>{definition.api_kinds.map(kind => API_KIND_LABELS[kind]).join(', ')}</dd>
      <dt className="text-muted-foreground">Preferred client API</dt>
      <dd>{privateProviderClientProviderLabel(definition.client_provider)}</dd>
      <dt className="text-muted-foreground">Reasoning format</dt>
      <dd>{PRIVATE_PROVIDER_REASONING_FORMAT_LABELS[definition.reasoning_format]}</dd>
    </dl>
  );
}

function ProposalStep({
  provider,
  proposal,
  listedInternalIds,
  capacity,
  onApply,
  onBack,
  onClose,
}: {
  provider: ModelsDevProviderSummary;
  proposal: ByokPrivateProviderModelsDevProposal;
  listedInternalIds: ReadonlySet<string>;
  capacity: number;
  onApply: (proposal: AppliedModelsDevProposal) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const [values, setValues] = useState(() => initialPlaceholderValues(proposal.placeholders));
  const [selected, setSelected] = useState<ReadonlySet<string>>(() =>
    addToImportSelection(
      new Set(),
      proposal.definition.models
        .filter(model => !listedInternalIds.has(model.internal_id))
        .map(model => model.internal_id),
      capacity
    )
  );

  const definition = applyModelsDevPlaceholders(proposal, values);
  // Only the base URLs that will be applied need their values.
  const neededNames = new Set(
    listModelsDevPlaceholders([
      proposal.definition.base_url,
      ...proposal.definition.models
        .filter(model => selected.has(model.internal_id))
        .map(model => model.base_url),
    ]).map(placeholder => placeholder.name)
  );
  const missing = proposal.placeholders.filter(
    placeholder =>
      neededNames.has(placeholder.name) && (values[placeholder.name] ?? '').trim() === ''
  );
  const remaining = Math.max(0, capacity - selected.size);

  return (
    <>
      <DialogHeader>
        <DialogTitle>Import from {provider.name}</DialogTitle>
        <DialogDescription>{DESCRIPTION}</DialogDescription>
      </DialogHeader>
      <div className="-mx-6 min-h-0 space-y-6 overflow-y-auto px-6 py-4">
        {proposal.placeholders.length > 0 ? (
          <fieldset className="space-y-3">
            <legend className="type-label mb-2">Values for the base URL</legend>
            <div className="grid gap-4 sm:grid-cols-2">
              {proposal.placeholders.map(placeholder => (
                <div key={placeholder.name} className="space-y-2">
                  <Label htmlFor={`models-dev-placeholder-${placeholder.name}`}>
                    <code>{placeholder.name}</code>
                  </Label>
                  <Input
                    id={`models-dev-placeholder-${placeholder.name}`}
                    value={values[placeholder.name] ?? ''}
                    onChange={e =>
                      setValues(current => ({ ...current, [placeholder.name]: e.target.value }))
                    }
                    placeholder={
                      neededNames.has(placeholder.name)
                        ? (placeholder.default_value ?? 'Required')
                        : 'Not used by the selected models'
                    }
                    autoComplete="off"
                    spellCheck={false}
                    className="font-mono text-xs"
                  />
                </div>
              ))}
            </div>
            <p className="text-muted-foreground text-xs">
              The base URLs of {provider.name} depend on these values. Enter each one the selected
              models use to continue.
            </p>
          </fieldset>
        ) : null}

        <section className="space-y-3" aria-labelledby="models-dev-settings-heading">
          <h3 id="models-dev-settings-heading" className="type-label">
            Settings to apply
          </h3>
          <SettingsPreview definition={definition} />
          {definition.base_url === '' ? (
            <Alert>
              <Info className="size-4" />
              <AlertDescription>
                models.dev does not list a base URL for {provider.name}. The form keeps its base
                URL; enter the private provider&apos;s API root there before saving.
              </AlertDescription>
            </Alert>
          ) : null}
        </section>

        <section className="space-y-3" aria-labelledby="models-dev-models-heading">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 id="models-dev-models-heading" className="type-label">
              Models{' '}
              <span className="text-muted-foreground font-normal">
                ({definition.models.length})
              </span>
            </h3>
            <p className="text-muted-foreground text-xs tabular-nums">
              {selected.size} selected · {remaining} of {capacity} model slot
              {capacity === 1 ? '' : 's'} left
            </p>
          </div>
          <ByokPrivateProviderModelSelection
            models={definition.models}
            listedInternalIds={listedInternalIds}
            capacity={capacity}
            selected={selected}
            onSelectedChange={setSelected}
            listClassName="max-h-72 rounded-md border px-3"
          />
        </section>
      </div>
      <DialogFooter className="gap-2">
        {missing.length > 0 ? (
          <p className="text-muted-foreground mr-auto flex items-center gap-1.5 text-xs">
            <TriangleAlert className="size-3.5" />
            Enter {missing.map(placeholder => placeholder.name).join(', ')} to continue.
          </p>
        ) : selected.size === 0 ? (
          <p className="text-muted-foreground mr-auto text-xs">Select at least one model.</p>
        ) : null}
        <Button variant="outline" onClick={onBack}>
          Back
        </Button>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={selected.size === 0 || missing.length > 0}
          onClick={() =>
            onApply({
              definition,
              models: definition.models.filter(model => selected.has(model.internal_id)),
              credentials_type: proposal.credentials_type,
            })
          }
        >
          Fill form with {selected.size} model{selected.size === 1 ? '' : 's'}
        </Button>
      </DialogFooter>
    </>
  );
}

function ProposalLoader({
  organizationId,
  provider,
  listedInternalIds,
  capacity,
  onApply,
  onBack,
  onClose,
}: {
  organizationId: string;
  provider: ModelsDevProviderSummary;
  listedInternalIds: ReadonlySet<string>;
  capacity: number;
  onApply: (proposal: AppliedModelsDevProposal) => void;
  onBack: () => void;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const { data, error, refetch } = useQuery(
    trpc.byok.proposePrivateProviderFromModelsDev.queryOptions({
      organizationId,
      modelsDevProviderId: provider.id,
    })
  );

  if (data) {
    return (
      <ProposalStep
        provider={provider}
        proposal={data}
        listedInternalIds={listedInternalIds}
        capacity={capacity}
        onApply={onApply}
        onBack={onBack}
        onClose={onClose}
      />
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Import from {provider.name}</DialogTitle>
        <DialogDescription>{DESCRIPTION}</DialogDescription>
      </DialogHeader>
      <div className="-mx-6 min-h-0 px-6 py-4">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>
                Failed to load {provider.name} from models.dev: {error.message}
              </span>
              <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <p className="text-muted-foreground py-6 text-center text-sm">Loading {provider.name}…</p>
        )}
      </div>
      <DialogFooter className="gap-2">
        <Button variant="outline" onClick={onBack}>
          Back
        </Button>
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Starts a private provider from a models.dev provider: pick the provider, fill in the values its
 * base URL needs, pick the models. Applying fills the form once; nothing is stored or synced.
 */
export function ByokPrivateProviderModelsDevDialog({
  organizationId,
  listedInternalIds,
  capacity,
  onApply,
  onClose,
}: {
  organizationId: string;
  /** Upstream ids the private provider already has; they cannot be added twice. */
  listedInternalIds: ReadonlySet<string>;
  /** How many more models the private provider can take. */
  capacity: number;
  onApply: (proposal: AppliedModelsDevProposal) => void;
  onClose: () => void;
}) {
  const [provider, setProvider] = useState<ModelsDevProviderSummary | null>(null);

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-3xl grid-rows-[auto_minmax(0,1fr)_auto]">
        {provider ? (
          <ProposalLoader
            key={provider.id}
            organizationId={organizationId}
            provider={provider}
            listedInternalIds={listedInternalIds}
            capacity={capacity}
            onApply={onApply}
            onBack={() => setProvider(null)}
            onClose={onClose}
          />
        ) : (
          <ProviderStep organizationId={organizationId} onSelect={setProvider} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}
