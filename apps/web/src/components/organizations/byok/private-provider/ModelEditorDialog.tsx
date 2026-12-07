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
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import {
  PRIVATE_PROVIDER_REASONING_FORMAT_LABELS,
  privateProviderClientProviderLabel,
  setPrivateModelFlag,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  countModelOverrides,
  getModelApiKinds,
  getModelFieldVisibility,
  withModelApiKinds,
  type PrivateProviderKind,
} from '@/lib/byok/private-provider-kind';
import { requestFormatCopy } from './ConnectionFields';
import {
  AdvancedSection,
  ApiKindCheckboxes,
  BooleanOverrideSelect,
  CodeTextarea,
  EffortMapEditor,
  EXTRA_BODY_PLACEHOLDER,
  FieldHint,
  HeaderRowsEditor,
  InheritableSelect,
  REMOVE_FROM_BODY_PLACEHOLDER,
  ReasoningOptionsField,
  clientProviderOptions,
} from './fields';
import { REASONING_FORMAT_OPTIONS } from './ProviderAdvancedSettings';

/** An override that replaces the private provider's setting while its checkbox is on. */
function ReplaceField({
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
        Replace {label}
      </label>
      {overridden ? <div className="pl-6">{children}</div> : null}
    </div>
  );
}

function ModelOverrides({
  row,
  form,
  kind,
  keyCatalogMode,
  canChangeCatalogMode,
  onChange,
}: {
  row: PrivateModelRow;
  form: PrivateProviderForm;
  kind: PrivateProviderKind;
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  onChange: (update: Partial<PrivateModelRow>) => void;
}) {
  const visible = getModelFieldVisibility(row, form, kind);
  const apiKinds = getModelApiKinds(row, form);
  const formatCopy = requestFormatCopy(kind);
  const idPrefix = `private-model-${row.rowKey}`;
  const showCatalogMode = canChangeCatalogMode || row.serve_catalog_models !== null;
  const catalogLabel = (on: boolean) => (on ? 'Kilo catalog ID only' : 'private-…/<model ID> only');

  return (
    <AdvancedSection
      label="Overrides"
      setCount={countModelOverrides(row)}
      description="Settings that differ from the private provider's for this model."
    >
      <div className="grid gap-4 sm:grid-cols-2">
        {visible.requestFormats ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-request-format`}>{formatCopy.modelLabel}</Label>
            <InheritableSelect
              id={`${idPrefix}-request-format`}
              value={row.request_format}
              options={visible.requestFormats.map(value => ({
                value,
                label: formatCopy.labels[value],
              }))}
              inheritLabel={`Inherit (${formatCopy.labels[form.request_format]})`}
              onChange={request_format => onChange({ request_format })}
            />
          </div>
        ) : null}
        <div className="space-y-2 sm:col-span-2">
          <Label htmlFor={`${idPrefix}-base-url`}>Base URL</Label>
          <Input
            id={`${idPrefix}-base-url`}
            value={row.base_url}
            onChange={e => onChange({ base_url: e.target.value })}
            placeholder={form.base_url.trim() || 'Private provider base URL'}
            inputMode="url"
            className="font-mono text-xs"
          />
          <FieldHint>
            Empty uses the private provider's. The saved credentials go here too.
          </FieldHint>
        </div>
        {visible.apiKinds ? (
          <div className="space-y-2 sm:col-span-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={row.api_kinds !== null}
                onCheckedChange={checked =>
                  onChange(withModelApiKinds(row, form, checked ? form.api_kinds : null))
                }
              />
              Replace supported APIs
            </label>
            {row.api_kinds ? (
              <div className="pl-6">
                <ApiKindCheckboxes
                  idPrefix={`${idPrefix}-api`}
                  options={visible.apiKinds}
                  value={row.api_kinds}
                  onChange={api_kinds => onChange(withModelApiKinds(row, form, api_kinds))}
                />
              </div>
            ) : null}
          </div>
        ) : null}
        {visible.clientProvider ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-client`}>Preferred client API</Label>
            <InheritableSelect
              id={`${idPrefix}-client`}
              value={row.client_provider}
              options={clientProviderOptions(apiKinds)}
              inheritLabel={`Inherit (${privateProviderClientProviderLabel(form.client_provider)})`}
              onChange={client_provider => onChange({ client_provider })}
            />
          </div>
        ) : null}
        {visible.reasoningFormat ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-reasoning`}>Reasoning format</Label>
            <InheritableSelect
              id={`${idPrefix}-reasoning`}
              value={row.reasoning_format}
              options={REASONING_FORMAT_OPTIONS}
              inheritLabel={`Inherit (${PRIVATE_PROVIDER_REASONING_FORMAT_LABELS[form.reasoning_format]})`}
              onChange={reasoning_format => onChange({ reasoning_format })}
            />
          </div>
        ) : null}
        {visible.promptCacheKey ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-prompt-cache-key`}>Prompt cache key</Label>
            <BooleanOverrideSelect
              id={`${idPrefix}-prompt-cache-key`}
              value={row.send_prompt_cache_key}
              inheritedValue={form.send_prompt_cache_key}
              onLabel="Send"
              offLabel="Do not send"
              onChange={send_prompt_cache_key => onChange({ send_prompt_cache_key })}
            />
          </div>
        ) : null}
        {visible.fullRequestUrl ? (
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-full-url`}>Base URL as full request URL</Label>
            <BooleanOverrideSelect
              id={`${idPrefix}-full-url`}
              value={row.disable_url_suffix}
              inheritedValue={form.disable_url_suffix}
              onLabel="On"
              offLabel="Off"
              onChange={disable_url_suffix => onChange({ disable_url_suffix })}
            />
            {apiKinds.length !== 1 ? (
              <FieldHint>
                Needs exactly one supported API ({apiKinds.map(k => API_KIND_LABELS[k]).join(', ')}{' '}
                now).
              </FieldHint>
            ) : null}
          </div>
        ) : null}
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
                {catalogLabel(row.serve_catalog_models ?? keyCatalogMode)}
                <span className="text-muted-foreground"> · set by an owner or admin</span>
              </p>
            )}
          </div>
        ) : null}
      </div>
      <ReplaceField
        label="extra headers"
        overridden={row.extra_headers !== null}
        onToggle={overridden => onChange({ extra_headers: overridden ? [] : null })}
      >
        <HeaderRowsEditor
          idPrefix={`${idPrefix}-header`}
          rows={row.extra_headers ?? []}
          names={visible.extraHeaderNames}
          onChange={extra_headers => onChange({ extra_headers })}
        />
      </ReplaceField>
      <ReplaceField
        label="extra body fields"
        overridden={row.extra_body !== null}
        onToggle={overridden => onChange({ extra_body: overridden ? '' : null })}
      >
        <CodeTextarea
          id={`${idPrefix}-extra-body`}
          value={row.extra_body ?? ''}
          placeholder={EXTRA_BODY_PLACEHOLDER}
          rows={4}
          onChange={extra_body => onChange({ extra_body })}
        />
      </ReplaceField>
      <ReplaceField
        label="fields removed from the body"
        overridden={row.remove_from_body !== null}
        onToggle={overridden => onChange({ remove_from_body: overridden ? '' : null })}
      >
        <CodeTextarea
          id={`${idPrefix}-remove-from-body`}
          value={row.remove_from_body ?? ''}
          placeholder={REMOVE_FROM_BODY_PLACEHOLDER}
          onChange={remove_from_body => onChange({ remove_from_body })}
        />
      </ReplaceField>
      {visible.reasoningEffortMap ? (
        <ReplaceField
          label="reasoning effort map"
          overridden={row.reasoning_effort_map !== null}
          onToggle={overridden => onChange({ reasoning_effort_map: overridden ? [] : null })}
        >
          <EffortMapEditor
            rows={row.reasoning_effort_map ?? []}
            onChange={reasoning_effort_map => onChange({ reasoning_effort_map })}
          />
        </ReplaceField>
      ) : null}
    </AdvancedSection>
  );
}

/** Adds or edits one model; changes apply to the form only when saved. */
export function ModelEditorDialog({
  initialRow,
  isNew,
  form,
  kind,
  keyCatalogMode,
  canChangeCatalogMode,
  onSave,
  onClose,
}: {
  initialRow: PrivateModelRow;
  isNew: boolean;
  form: PrivateProviderForm;
  kind: PrivateProviderKind;
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  onSave: (row: PrivateModelRow) => void;
  onClose: () => void;
}) {
  const [row, setRow] = useState(initialRow);
  const update = (change: Partial<PrivateModelRow>) =>
    setRow(current => ({ ...current, ...change }));
  const visible = getModelFieldVisibility(row, form, kind);
  const idPrefix = `private-model-${row.rowKey}`;
  const save = () => onSave({ ...row, internal_id: row.internal_id.trim() || row.id.trim() });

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
                placeholder={keyCatalogMode ? 'anthropic/claude-sonnet-4.5' : 'my-model'}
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
          <ModelOverrides
            row={row}
            form={form}
            kind={kind}
            keyCatalogMode={keyCatalogMode}
            canChangeCatalogMode={canChangeCatalogMode}
            onChange={update}
          />
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={save} disabled={row.id.trim() === ''}>
            {isNew ? 'Add model' : 'Done'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
