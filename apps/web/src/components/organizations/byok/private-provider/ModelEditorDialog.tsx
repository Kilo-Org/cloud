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
  ByokPrivateBedrockEndpointSchema,
  ByokPrivateVertexModelFamilySchema,
} from '@kilocode/db/schema-types';
import {
  setPrivateModelFlag,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_BEDROCK_ENDPOINT_LABELS,
  PRIVATE_PROVIDER_VERTEX_FAMILY_LABELS,
  countModelOverrides,
  getModelBedrockEndpoint,
  getModelFieldVisibility,
  getModelVertexFamily,
} from '@/lib/byok/private-provider-kind';
import {
  AdvancedSection,
  BooleanOverrideSelect,
  CodeTextarea,
  EffortMapEditor,
  EXTRA_BODY_PLACEHOLDER,
  FieldHint,
  HeaderRowsEditor,
  OptionSelect,
  REMOVE_FROM_BODY_PLACEHOLDER,
  ReasoningOptionsField,
} from './fields';

const BEDROCK_ENDPOINT_OPTIONS = ByokPrivateBedrockEndpointSchema.options.map(value => ({
  value,
  label: PRIVATE_PROVIDER_BEDROCK_ENDPOINT_LABELS[value],
}));

const VERTEX_FAMILY_OPTIONS = ByokPrivateVertexModelFamilySchema.options.map(value => ({
  value,
  label: PRIVATE_PROVIDER_VERTEX_FAMILY_LABELS[value],
}));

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
  const catalogLabel = (on: boolean) => (on ? 'Kilo catalog ID only' : 'private-…/<model ID> only');

  return (
    <AdvancedSection
      label="Overrides"
      setCount={countModelOverrides(row)}
      description="Settings that replace the private provider's for this model."
    >
      {showCatalogMode ? (
        <div className="space-y-2 sm:w-1/2 sm:pr-2">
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
  // An empty upstream id saves as the model id, which also picks the suggested endpoint or family.
  const savedRow = { ...row, internal_id: row.internal_id.trim() || row.id.trim() };
  const save = () => onSave(savedRow);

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
            {visible.endpoint ? (
              <div className="space-y-2">
                <Label htmlFor={`${idPrefix}-endpoint`}>Endpoint</Label>
                <OptionSelect
                  id={`${idPrefix}-endpoint`}
                  value={getModelBedrockEndpoint(savedRow)}
                  options={BEDROCK_ENDPOINT_OPTIONS}
                  onChange={endpoint => update({ endpoint })}
                />
                {row.endpoint === null ? (
                  <FieldHint>Suggested from the upstream model ID.</FieldHint>
                ) : null}
              </div>
            ) : null}
            {visible.family ? (
              <div className="space-y-2">
                <Label htmlFor={`${idPrefix}-family`}>Model family</Label>
                <OptionSelect
                  id={`${idPrefix}-family`}
                  value={getModelVertexFamily(savedRow)}
                  options={VERTEX_FAMILY_OPTIONS}
                  onChange={family => update({ family })}
                />
                {row.family === null ? (
                  <FieldHint>Suggested from the upstream model ID.</FieldHint>
                ) : null}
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
          <Button onClick={save} disabled={row.id.trim() === ''}>
            {isNew ? 'Add model' : 'Done'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
