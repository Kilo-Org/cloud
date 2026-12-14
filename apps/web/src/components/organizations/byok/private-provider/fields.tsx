'use client';

import { useState, type ReactNode } from 'react';
import { ArrowRight, ChevronRight, Eye, EyeOff, Plus, Trash2 } from 'lucide-react';
import {
  BYOK_PRIVATE_PROVIDER_MAX_HEADERS,
  BYOK_PRIVATE_PROVIDER_HEADER_NAME_MAX_LENGTH,
  isAllowedByokPrivateProviderHeaderName,
  type CustomLlmApiKind,
  type ReasoningEffort,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import { cn } from '@/lib/utils';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  DEFAULT_REASONING_OPTIONS,
  PRIVATE_PROVIDER_REASONING_EFFORTS,
  getReasoningOptionEfforts,
  hasReasoningToggleOption,
  setReasoningOptionEffort,
  setReasoningToggleOption,
  type EffortMapRow,
  type HeaderRow,
} from '@/lib/byok/private-provider-form';

export function FieldHint({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('text-muted-foreground text-xs', className)}>{children}</p>;
}

export function FieldWarning({ children }: { children: ReactNode }) {
  return <p className="text-status-warning text-xs">{children}</p>;
}

type SelectOption<T extends string> = { value: T; label: string };

const INHERIT = 'inherit';
const OTHER = 'other';
const labelOrder = new Intl.Collator('en', { sensitivity: 'base', ignorePunctuation: true });

function optionRank(value: string) {
  if (value === INHERIT) return -1;
  if (value === OTHER) return 1;
  return 0;
}

/** Sort the display labels without changing defaults or the order of stored settings. */
export function OptionSelect<T extends string>({
  id,
  ariaLabel,
  placeholder,
  value,
  options,
  onChange,
}: {
  id: string;
  ariaLabel?: string;
  placeholder?: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
}) {
  const sorted = [...options].sort(
    (a, b) => optionRank(a.value) - optionRank(b.value) || labelOrder.compare(a.label, b.label)
  );
  return (
    <Select
      value={value}
      onValueChange={next => {
        const option = options.find(candidate => candidate.value === next);
        if (option) onChange(option.value);
      }}
    >
      <SelectTrigger id={id} aria-label={ariaLabel} className="w-full">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {sorted.map(option => (
          <SelectItem key={option.value} value={option.value}>
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const ON = 'on';
const OFF = 'off';

export function OverrideSelect<T extends string>({
  id,
  value,
  inheritedLabel,
  options,
  onChange,
}: {
  id: string;
  value: T | null;
  inheritedLabel: string;
  options: readonly SelectOption<T>[];
  onChange: (value: T | null) => void;
}) {
  return (
    <OptionSelect<T | typeof INHERIT>
      id={id}
      value={value ?? INHERIT}
      options={[{ value: INHERIT, label: `Provider: ${inheritedLabel}` }, ...options]}
      onChange={next => onChange(next === INHERIT ? null : next)}
    />
  );
}

/** An on/off override of a boolean setting, or the inherited value. */
export function BooleanOverrideSelect({
  id,
  value,
  inheritedValue,
  onLabel,
  offLabel,
  onChange,
}: {
  id: string;
  value: boolean | null;
  inheritedValue: boolean;
  onLabel: string;
  offLabel: string;
  onChange: (value: boolean | null) => void;
}) {
  return (
    <OverrideSelect
      id={id}
      value={value === null ? null : value ? ON : OFF}
      inheritedLabel={inheritedValue ? onLabel : offLabel}
      options={[
        { value: ON, label: onLabel },
        { value: OFF, label: offLabel },
      ]}
      onChange={next => onChange(next === null ? null : next === ON)}
    />
  );
}

export function ApiKindCheckboxes({
  idPrefix,
  options,
  value,
  onChange,
}: {
  idPrefix: string;
  options: readonly CustomLlmApiKind[];
  value: CustomLlmApiKind[];
  onChange: (kinds: CustomLlmApiKind[]) => void;
}) {
  const toggle = (kind: CustomLlmApiKind, checked: boolean) => {
    onChange(checked ? [...value, kind] : value.filter(k => k !== kind));
  };
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {options.map(kind => (
          <label
            key={kind}
            htmlFor={`${idPrefix}-${kind}`}
            className="flex items-center gap-2 text-sm"
          >
            <Checkbox
              id={`${idPrefix}-${kind}`}
              checked={value.includes(kind)}
              onCheckedChange={checked => toggle(kind, checked)}
            />
            {API_KIND_LABELS[kind]}
          </label>
        ))}
      </div>
      {value.length === 0 ? (
        <FieldWarning>Select at least one API.</FieldWarning>
      ) : value.length > 1 ? (
        <FieldHint>The first API selected is the default: {API_KIND_LABELS[value[0]]}.</FieldHint>
      ) : null}
    </div>
  );
}

const HEADER_PRESETS = [
  'anthropic-beta',
  'anthropic-version',
  'openai-beta',
  'openai-organization',
  'openai-project',
  'x-goog-user-project',
];

export function HeaderRowsEditor({
  idPrefix,
  rows,
  onChange,
}: {
  idPrefix: string;
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
}) {
  const update = (index: number, change: Partial<HeaderRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  const canAdd = rows.length < BYOK_PRIVATE_PROVIDER_MAX_HEADERS;
  const used = new Set(rows.map(row => row.name.trim().toLowerCase()));
  return (
    <div className="space-y-2">
      {rows.map((row, index) => {
        const name = row.name.trim();
        const lower = name.toLowerCase();
        const custom = row.custom || (name !== '' && !HEADER_PRESETS.includes(lower));
        const presets = HEADER_PRESETS.filter(header => header === lower || !used.has(header));
        const invalid = name !== '' && !isAllowedByokPrivateProviderHeaderName(name);
        const errorId = `${idPrefix}-error-${index}`;
        return (
          <div
            key={index}
            className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[13rem_minmax(0,1fr)_auto]"
          >
            <OptionSelect
              id={`${idPrefix}-name-${index}`}
              ariaLabel={`Header name ${index + 1}`}
              placeholder="Header name"
              value={custom ? OTHER : lower}
              options={[
                ...presets.map(value => ({ value, label: value })),
                { value: OTHER, label: 'Other' },
              ]}
              onChange={choice =>
                update(index, { name: choice === OTHER ? '' : choice, custom: choice === OTHER })
              }
            />
            <div
              className={cn(
                'col-span-2 grid min-w-0 gap-2 sm:col-span-1',
                custom && 'sm:grid-cols-2'
              )}
            >
              {custom ? (
                <Input
                  aria-label={`Custom header name ${index + 1}`}
                  aria-invalid={invalid}
                  aria-describedby={invalid ? errorId : undefined}
                  value={row.name}
                  onChange={e => update(index, { name: e.target.value, custom: true })}
                  maxLength={BYOK_PRIVATE_PROVIDER_HEADER_NAME_MAX_LENGTH}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="X-Project-ID"
                  className="h-9 font-mono text-xs"
                />
              ) : null}
              <Input
                value={row.value}
                onChange={e => update(index, { value: e.target.value })}
                placeholder="Value"
                aria-label={`Header value ${index + 1}`}
                maxLength={1000}
                autoComplete="off"
                spellCheck={false}
                className="h-9 font-mono text-xs"
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
              aria-label={`Remove header ${index + 1}`}
              className="col-start-2 row-start-1 sm:col-start-3"
            >
              <Trash2 />
            </Button>
            {invalid ? (
              <p id={errorId} className="text-destructive col-span-full text-xs">
                Invalid or reserved header name. Use a non-secret metadata header.
              </p>
            ) : null}
          </div>
        );
      })}
      {canAdd ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onChange([...rows, { name: '', value: '' }])}
        >
          <Plus />
          Add header
        </Button>
      ) : null}
      <FieldHint>Headers are stored in plain text. Use Credentials for API keys.</FieldHint>
    </div>
  );
}

function EffortSelect({
  label,
  value,
  placeholder,
  onChange,
}: {
  label: string;
  value: ReasoningEffort | '';
  placeholder: string;
  onChange: (value: ReasoningEffort) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        const effort = PRIVATE_PROVIDER_REASONING_EFFORTS.find(candidate => candidate === next);
        if (effort) onChange(effort);
      }}
    >
      <SelectTrigger aria-label={label} className="h-8 w-32 text-xs">
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {PRIVATE_PROVIDER_REASONING_EFFORTS.map(effort => (
          <SelectItem key={effort} value={effort}>
            {effort}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function EffortMapEditor({
  rows,
  onChange,
}: {
  rows: EffortMapRow[];
  onChange: (rows: EffortMapRow[]) => void;
}) {
  const update = (index: number, change: Partial<EffortMapRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...change } : row)));
  return (
    <div className="space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2">
          <EffortSelect
            label={`Requested effort ${index + 1}`}
            placeholder="Requested"
            value={row.from}
            onChange={from => update(index, { from })}
          />
          <ArrowRight className="text-muted-foreground size-4 shrink-0" aria-hidden />
          <EffortSelect
            label={`Effort sent instead ${index + 1}`}
            placeholder="Sent"
            value={row.to}
            onChange={to => update(index, { to })}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onChange(rows.filter((_, i) => i !== index))}
            aria-label={`Remove effort mapping ${index + 1}`}
          >
            <Trash2 />
          </Button>
        </div>
      ))}
      {rows.length < PRIVATE_PROVIDER_REASONING_EFFORTS.length ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onChange([...rows, { from: '', to: '' }])}
        >
          <Plus />
          Add mapping
        </Button>
      ) : null}
    </div>
  );
}

export function CodeTextarea({
  id,
  label,
  value,
  placeholder,
  rows = 3,
  onChange,
}: {
  id: string;
  label?: string;
  value: string;
  placeholder: string;
  rows?: number;
  onChange: (value: string) => void;
}) {
  return (
    <Textarea
      id={id}
      aria-label={label}
      value={value}
      onChange={e => onChange(e.target.value)}
      rows={rows}
      placeholder={placeholder}
      spellCheck={false}
      className="font-mono text-xs"
    />
  );
}

export const EXTRA_BODY_PLACEHOLDER = '{\n  "top_k": 40\n}';
export const REMOVE_FROM_BODY_PLACEHOLDER = 'tools.*.function.strict';

export function SecretInput({
  id,
  value,
  onChange,
  placeholder,
  multiline = false,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  multiline?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  const secretProps = {
    id,
    value,
    placeholder,
    autoComplete: 'off',
    spellCheck: false,
    'data-1p-ignore': 'true',
    'data-lpignore': 'true',
  };
  return (
    <div className="relative">
      {multiline ? (
        <Textarea
          {...secretProps}
          onChange={e => onChange(e.target.value)}
          rows={5}
          className={cn(
            'pr-10 font-mono text-xs',
            !revealed && '[-webkit-text-security:disc] [text-security:disc]'
          )}
        />
      ) : (
        <Input
          {...secretProps}
          type={revealed ? 'text' : 'password'}
          onChange={e => onChange(e.target.value)}
          className="pr-10"
        />
      )}
      <button
        type="button"
        aria-label={revealed ? 'Hide value' : 'Reveal value'}
        aria-pressed={revealed}
        onClick={() => setRevealed(v => !v)}
        className={cn(
          'text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 absolute top-0 right-0 flex w-10 items-center justify-center rounded-r-md focus-visible:ring-2 focus-visible:outline-none',
          multiline ? 'h-10' : 'h-full'
        )}
      >
        {revealed ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
      </button>
    </div>
  );
}

export function ReasoningOptionsField({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: ReasoningOption[] | null;
  onChange: (value: ReasoningOption[] | null) => void;
}) {
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={value !== null}
          onCheckedChange={checked => onChange(checked ? DEFAULT_REASONING_OPTIONS : null)}
        />
        Set reasoning effort levels
      </label>
      {value ? (
        <div className="flex flex-wrap gap-x-4 gap-y-2 pl-6">
          {PRIVATE_PROVIDER_REASONING_EFFORTS.map(effort => (
            <label
              key={effort}
              htmlFor={`${idPrefix}-${effort}`}
              className="flex items-center gap-2 text-sm"
            >
              <Checkbox
                id={`${idPrefix}-${effort}`}
                checked={getReasoningOptionEfforts(value).includes(effort)}
                onCheckedChange={checked =>
                  onChange(setReasoningOptionEffort(value, effort, checked))
                }
              />
              {effort}
            </label>
          ))}
          <label htmlFor={`${idPrefix}-toggle`} className="flex items-center gap-2 text-sm">
            <Checkbox
              id={`${idPrefix}-toggle`}
              checked={hasReasoningToggleOption(value)}
              onCheckedChange={checked => onChange(setReasoningToggleOption(value, checked))}
            />
            On/off toggle
          </label>
        </div>
      ) : (
        <FieldHint>Otherwise clients guess the levels from the model ID.</FieldHint>
      )}
    </div>
  );
}

/** A collapsed group of settings that opens on its own when one of them is set. */
export function AdvancedSection({
  label = 'Advanced',
  setCount,
  description,
  children,
}: {
  label?: string;
  /** How many of the settings inside differ from their defaults. */
  setCount: number;
  description?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(setCount > 0);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="group space-y-4">
      <CollapsibleTrigger className="type-label focus-visible:ring-ring/50 flex items-center gap-1.5 rounded-sm focus-visible:ring-2 focus-visible:outline-none">
        <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90" />
        {label}
        {setCount > 0 ? <Badge variant="secondary">{setCount} set</Badge> : null}
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-5 border-l pl-5">
        {description ? <FieldHint>{description}</FieldHint> : null}
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}
