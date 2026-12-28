'use client';

import { useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  PRIVATE_PROVIDER_REASONING_FORMAT_LABELS,
  setPrivateModelFlag,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_ENDPOINT_LABELS,
  PRIVATE_PROVIDER_ENDPOINTS,
  countModelOverrides,
  getModelEndpoint,
  getModelFieldVisibility,
} from '@/lib/byok/private-provider-kind';
import {
  AdvancedSection,
  ApiKindCheckboxes,
  BooleanOverrideSelect,
  CodeTextarea,
  EffortMapEditor,
  EXTRA_BODY_PLACEHOLDER,
  FieldHint,
  HeaderRowsEditor,
  OptionSelect,
  OverrideSelect,
  REMOVE_FROM_BODY_PLACEHOLDER,
  ReasoningOptionsField,
} from './fields';
import { REASONING_FORMAT_OPTIONS } from './ProviderAdvancedSettings';
import { ModelPricing } from './ModelPricing';
import { editTier, parseModelPricing, type PriceDraft } from '@/lib/byok/private-model-pricing';

function RequestOverride({
  label,
  overridden,
  onToggle,
  children,
}: {
  label: string;
  overridden: boolean;
  onToggle: (overridden: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={overridden} onCheckedChange={onToggle} />
        Customize {label}
      </label>
      {overridden ? <div className="pl-6">{children}</div> : null}
    </div>
  );
}

function ModelOverrides({
  row,
  form,
  keyCatalogMode,
  canChangeCatalogMode,
  onChange,
}: {
  row: PrivateModelRow;
  form: PrivateProviderForm;
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  onChange: (update: Partial<PrivateModelRow>) => void;
}) {
  const visible = getModelFieldVisibility(row, form);
  const idPrefix = `private-model-${row.rowKey}`;
  const showCatalogMode = canChangeCatalogMode || row.serve_catalog_models !== null;
  const catalogMode = row.serve_catalog_models ?? keyCatalogMode;
  const catalogLabel = (on: boolean) => (on ? 'Kilo catalog ID' : 'Private model ID');

  return (
    <AdvancedSection
      label="Overrides"
      setCount={countModelOverrides(row, form)}
      description="This model follows the provider defaults unless you choose a different value."
    >
      {form.type === 'standard' && (form.api_kinds.length > 1 || row.api_kinds !== null) ? (
        <RequestOverride
          label="supported APIs"
          overridden={row.api_kinds !== null}
          onToggle={enabled => onChange({ api_kinds: enabled ? form.api_kinds : null })}
        >
          <ApiKindCheckboxes
            idPrefix={`${idPrefix}-api-kind`}
            options={form.api_kinds}
            value={visible.apiKinds ?? form.api_kinds}
            onChange={api_kinds => onChange({ api_kinds })}
          />
        </RequestOverride>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2">
        {showCatalogMode ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-catalog`}>Served as</Label>
            {canChangeCatalogMode ? (
              <BooleanOverrideSelect
                id={`${idPrefix}-catalog`}
                value={row.serve_catalog_models}
                inheritedValue={keyCatalogMode}
                onLabel={catalogLabel(true)}
                offLabel={catalogLabel(false)}
                onChange={serve_catalog_models => onChange({ serve_catalog_models })}
              />
            ) : (
              <p id={`${idPrefix}-catalog`} className="text-sm">
                {catalogLabel(catalogMode)}
                <span className="text-muted-foreground"> · set by an owner or admin</span>
              </p>
            )}
            <FieldHint>
              {catalogMode
                ? 'Use the Kilo catalog ID. Model access rules apply.'
                : 'Use private-…/ followed by the model ID.'}
            </FieldHint>
          </div>
        ) : null}
        {visible.reasoningFormat ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-format`}>Reasoning format</Label>
            <OverrideSelect
              id={`${idPrefix}-format`}
              value={row.reasoning_format}
              inheritedLabel={PRIVATE_PROVIDER_REASONING_FORMAT_LABELS[form.reasoning_format]}
              options={REASONING_FORMAT_OPTIONS}
              onChange={reasoning_format => onChange({ reasoning_format })}
            />
            <FieldHint>How Chat Completions returns reasoning.</FieldHint>
          </div>
        ) : null}
        {visible.maxCompletionTokens ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-token-field`}>Output token field</Label>
            <BooleanOverrideSelect
              id={`${idPrefix}-token-field`}
              value={row.send_max_completion_tokens}
              inheritedValue={form.send_max_completion_tokens}
              onLabel="max_completion_tokens"
              offLabel="max_tokens"
              onChange={send_max_completion_tokens => onChange({ send_max_completion_tokens })}
            />
            <FieldHint>How Chat Completions sends the output limit.</FieldHint>
          </div>
        ) : null}
        {visible.promptCacheKey ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-cache`}>Prompt cache key</Label>
            <BooleanOverrideSelect
              id={`${idPrefix}-cache`}
              value={row.send_prompt_cache_key}
              inheritedValue={form.send_prompt_cache_key}
              onLabel="Send"
              offLabel="Omit"
              onChange={send_prompt_cache_key => onChange({ send_prompt_cache_key })}
            />
            <FieldHint>For Chat Completions and Responses.</FieldHint>
          </div>
        ) : null}
      </div>
      <div className="space-y-3">
        <FieldHint>
          Check a setting to copy the provider’s values. Clear the values to disable that setting
          for this model, or uncheck to use the provider defaults again.
        </FieldHint>
        <RequestOverride
          label="extra headers"
          overridden={row.extra_headers !== null}
          onToggle={overridden =>
            onChange({ extra_headers: overridden ? form.extra_headers : null })
          }
        >
          <HeaderRowsEditor
            idPrefix={`${idPrefix}-header`}
            rows={row.extra_headers ?? []}
            onChange={extra_headers => onChange({ extra_headers })}
          />
        </RequestOverride>
        <RequestOverride
          label="extra body fields"
          overridden={row.extra_body !== null}
          onToggle={overridden => onChange({ extra_body: overridden ? form.extra_body : null })}
        >
          <CodeTextarea
            id={`${idPrefix}-extra-body`}
            label="Extra body fields (JSON)"
            value={row.extra_body ?? ''}
            placeholder={EXTRA_BODY_PLACEHOLDER}
            rows={4}
            onChange={extra_body => onChange({ extra_body })}
          />
        </RequestOverride>
        <RequestOverride
          label="body fields to remove"
          overridden={row.remove_from_body !== null}
          onToggle={overridden =>
            onChange({ remove_from_body: overridden ? form.remove_from_body : null })
          }
        >
          <CodeTextarea
            id={`${idPrefix}-remove-from-body`}
            label="Body fields to remove"
            value={row.remove_from_body ?? ''}
            placeholder={REMOVE_FROM_BODY_PLACEHOLDER}
            onChange={remove_from_body => onChange({ remove_from_body })}
          />
          <FieldHint>One path per line. Use * to match any key or item.</FieldHint>
        </RequestOverride>
        {visible.reasoningEffortMap ? (
          <RequestOverride
            label="reasoning effort map"
            overridden={row.reasoning_effort_map !== null}
            onToggle={overridden =>
              onChange({ reasoning_effort_map: overridden ? form.reasoning_effort_map : null })
            }
          >
            <EffortMapEditor
              rows={row.reasoning_effort_map ?? []}
              onChange={reasoning_effort_map => onChange({ reasoning_effort_map })}
            />
          </RequestOverride>
        ) : null}
      </div>
    </AdvancedSection>
  );
}

/** Adds or edits one model; changes apply to the form only when saved. */
export function ModelEditorDialog({
  initialRow,
  isNew,
  form,
  keyCatalogMode,
  canChangeCatalogMode,
  onSave,
  onClose,
}: {
  initialRow: PrivateModelRow;
  isNew: boolean;
  form: PrivateProviderForm;
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  onSave: (row: PrivateModelRow) => void;
  onClose: () => void;
}) {
  const [row, setRow] = useState(initialRow);
  const update = (change: Partial<PrivateModelRow>) =>
    setRow(current => ({ ...current, ...change }));
  const visible = getModelFieldVisibility(row, form);
  const idPrefix = `private-model-${row.rowKey}`;
  const endpoint = getModelEndpoint(row, form.type);
  // An empty upstream id saves as the model id, which also picks the suggested endpoint.
  const savedRow = { ...row, internal_id: row.internal_id.trim() || row.id.trim() };
  const [editedPrices, setEditedPrices] = useState<PriceDraft[] | null>(null);
  const [showPricingErrors, setShowPricingErrors] = useState(false);
  const prices =
    editedPrices ??
    (row.pricing?.internalId === savedRow.internal_id ? row.pricing.tiers.map(editTier) : []);
  const pricing = parseModelPricing(prices);
  const save = () => {
    if (!pricing.success) {
      setShowPricingErrors(true);
      requestAnimationFrame(() =>
        document
          .querySelector<HTMLInputElement>(`[id^="${idPrefix}-pricing-"][aria-invalid=true]`)
          ?.focus()
      );
      return;
    }
    onSave({
      ...savedRow,
      pricing: pricing.data ? { internalId: savedRow.internal_id, tiers: pricing.data } : null,
    });
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto]">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Add model' : 'Edit model'}</DialogTitle>
        </DialogHeader>
        <div className="-mx-6 min-h-0 space-y-5 overflow-y-auto px-6 py-2">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-id`}>Model ID</Label>
              <Input
                id={`${idPrefix}-id`}
                value={row.id}
                onChange={e => update({ id: e.target.value })}
                placeholder={
                  (row.serve_catalog_models ?? keyCatalogMode)
                    ? 'anthropic/claude-sonnet-4.5'
                    : 'my-model'
                }
                className="font-mono text-xs"
                autoFocus={isNew}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-internal-id`}>Upstream model ID</Label>
              <Input
                id={`${idPrefix}-internal-id`}
                value={row.internal_id}
                onChange={e => update({ internal_id: e.target.value })}
                placeholder={row.id.trim() || 'Same as the model ID'}
                className="font-mono text-xs"
              />
            </div>
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-name`}>Name</Label>
              <Input
                id={`${idPrefix}-name`}
                value={row.name}
                onChange={e => update({ name: e.target.value })}
                placeholder="Optional"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-context`}>Context window</Label>
              <Input
                id={`${idPrefix}-context`}
                value={row.context_length}
                onChange={e => update({ context_length: e.target.value })}
                inputMode="numeric"
                placeholder="200000"
                className="tabular-nums"
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-max-output`}>Max output tokens</Label>
              <Input
                id={`${idPrefix}-max-output`}
                value={row.max_completion_tokens}
                onChange={e => update({ max_completion_tokens: e.target.value })}
                inputMode="numeric"
                placeholder="32000"
                className="tabular-nums"
              />
            </div>
            {endpoint ? (
              <div className="space-y-2 sm:col-span-2">
                <Label htmlFor={`${idPrefix}-endpoint`}>Endpoint</Label>
                <OptionSelect
                  id={`${idPrefix}-endpoint`}
                  value={endpoint}
                  options={PRIVATE_PROVIDER_ENDPOINTS[form.type].map(value => ({
                    value,
                    label: PRIVATE_PROVIDER_ENDPOINT_LABELS[value],
                  }))}
                  onChange={endpoint => update({ endpoint })}
                />
                <FieldHint>
                  {row.endpoint !== endpoint ? 'Suggested from the upstream model ID. ' : null}
                  {endpoint === 'raw-predict-messages'
                    ? 'Uses the anthropic publisher path.'
                    : null}
                  {endpoint === 'raw-predict-chat' ? 'Uses the mistralai publisher path.' : null}
                  {endpoint === 'openapi-chat-and-generate-content'
                    ? 'Uses the google publisher path for generateContent.'
                    : null}
                </FieldHint>
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-x-6 gap-y-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={row.flags.includes('vision')}
                onCheckedChange={checked =>
                  update({ flags: setPrivateModelFlag(row.flags, 'vision', checked) })
                }
              />
              Accepts images
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={row.flags.includes('reasoning')}
                onCheckedChange={checked =>
                  update({ flags: setPrivateModelFlag(row.flags, 'reasoning', checked) })
                }
              />
              Supports reasoning
            </label>
          </div>
          {visible.reasoningOptions ? (
            <ReasoningOptionsField
              idPrefix={`${idPrefix}-reasoning-options`}
              value={row.reasoning_options}
              onChange={reasoning_options => update({ reasoning_options })}
            />
          ) : null}
          <ModelPricing
            id={`${idPrefix}-pricing`}
            tiers={prices}
            onChange={setEditedPrices}
            error={showPricingErrors ? pricing.error?.issues[0] : undefined}
          />
          <ModelOverrides
            row={row}
            form={form}
            keyCatalogMode={keyCatalogMode}
            canChangeCatalogMode={canChangeCatalogMode}
            onChange={update}
          />
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={row.id.trim() === '' || visible.apiKinds?.length === 0}>
            {isNew ? 'Add model' : 'Done'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
