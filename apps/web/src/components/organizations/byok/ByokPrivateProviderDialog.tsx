'use client';

import { Fragment, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import {
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Info,
  Library,
  Plus,
  Trash2,
  ArrowRight,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  BYOK_PRIVATE_PROVIDER_REQUEST_FORMAT_API_KINDS,
  type ByokPrivateProviderDefinition,
  type ByokPrivateProviderReasoningFormat,
  type ByokPrivateProviderRequestFormat,
  type CustomLlmApiKind,
  type CustomLlmProvider,
  type ReasoningEffort,
  type ReasoningOption,
} from '@kilocode/db/schema-types';
import { useTRPC } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import {
  DEFAULT_REASONING_OPTIONS,
  EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
  PRIVATE_PROVIDER_API_KINDS,
  PRIVATE_PROVIDER_CLIENT_PROVIDERS,
  PRIVATE_PROVIDER_EXTRA_HEADER_NAMES,
  PRIVATE_PROVIDER_REASONING_EFFORTS,
  privateProviderClientProviderLabel,
  PRIVATE_PROVIDER_CREDENTIALS_TYPE_LABELS,
  PRIVATE_PROVIDER_REASONING_FORMAT_LABELS,
  PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS,
  buildPrivateProviderCredentials,
  applyModelsDevProposal,
  buildPrivateProviderDefinition,
  getCatalogModeModelIds,
  getImportCapacity,
  getReasoningOptionEfforts,
  hasReasoningToggleOption,
  isPrivateModelInCatalogMode,
  mergeImportedModels,
  sendsPromptCacheKeyOver,
  setPrivateModelFlag,
  setReasoningOptionEffort,
  setReasoningToggleOption,
  settingsForRequestFormat,
  suggestCredentialsType,
  toPrivateProviderForm,
  toPrivateModelRow,
  type ByokPrivateProviderCredentialsType,
  type EffortMapRow,
  type HeaderRow,
  type PrivateProviderCredentialsForm,
  type PrivateProviderForm,
  type PrivateModelRow,
} from '@/lib/byok/private-provider-form';
import { findPrivateProviderOriginChanges } from '@/lib/byok/private-provider-origin';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
import { ByokPrivateProviderImportDialog } from './ByokPrivateProviderImportDialog';
import { ByokPrivateProviderModelsDevDialog } from './ByokPrivateProviderModelsDevDialog';
import {
  usePrivateProviderCatalogModelIds,
  type PrivateProviderCatalogModelIds,
} from './usePrivateProviderCatalogModelIds';

export type ByokPrivateProviderDialogKey = {
  id: string;
  private_provider: ByokPrivateProviderDefinition | null;
  serve_catalog_models: boolean;
  /** Whether the caller may change catalog mode; for a private provider key it follows the role. */
  can_change_catalog_mode: boolean;
};

const INHERIT = 'inherit';

function toggleApiKind(kinds: CustomLlmApiKind[], kind: CustomLlmApiKind, checked: boolean) {
  const next = checked ? [...kinds, kind] : kinds.filter(k => k !== kind);
  return PRIVATE_PROVIDER_API_KINDS.filter(k => next.includes(k));
}

function ApiKindCheckboxes({
  idPrefix,
  value,
  onChange,
}: {
  idPrefix: string;
  value: CustomLlmApiKind[];
  onChange: (kinds: CustomLlmApiKind[]) => void;
}) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      {PRIVATE_PROVIDER_API_KINDS.map(kind => (
        <label
          key={kind}
          htmlFor={`${idPrefix}-${kind}`}
          className="flex items-center gap-2 text-sm"
        >
          <Checkbox
            id={`${idPrefix}-${kind}`}
            checked={value.includes(kind)}
            onCheckedChange={checked => onChange(toggleApiKind(value, kind, checked))}
          />
          {API_KIND_LABELS[kind]}
        </label>
      ))}
    </div>
  );
}

function ClientProviderSelect({
  id,
  value,
  onChange,
  inheritLabel,
}: {
  id: string;
  value: CustomLlmProvider | null;
  onChange: (value: CustomLlmProvider | null) => void;
  inheritLabel?: string;
}) {
  return (
    <Select
      value={value ?? INHERIT}
      onValueChange={next => onChange(next === INHERIT ? null : (next as CustomLlmProvider))}
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {inheritLabel ? <SelectItem value={INHERIT}>{inheritLabel}</SelectItem> : null}
        {PRIVATE_PROVIDER_CLIENT_PROVIDERS.map(provider => (
          <SelectItem key={provider} value={provider}>
            {privateProviderClientProviderLabel(provider)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function ReasoningFormatSelect({
  id,
  value,
  onChange,
  inheritLabel,
}: {
  id: string;
  value: ByokPrivateProviderReasoningFormat | null;
  onChange: (value: ByokPrivateProviderReasoningFormat | null) => void;
  inheritLabel?: string;
}) {
  return (
    <Select
      value={value ?? INHERIT}
      onValueChange={next =>
        onChange(next === INHERIT ? null : (next as ByokPrivateProviderReasoningFormat))
      }
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {inheritLabel ? <SelectItem value={INHERIT}>{inheritLabel}</SelectItem> : null}
        {Object.entries(PRIVATE_PROVIDER_REASONING_FORMAT_LABELS).map(([format, label]) => (
          <SelectItem key={format} value={format}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function RequestFormatSelect({
  id,
  value,
  onChange,
  inheritLabel,
}: {
  id: string;
  value: ByokPrivateProviderRequestFormat | null;
  onChange: (value: ByokPrivateProviderRequestFormat | null) => void;
  inheritLabel?: string;
}) {
  return (
    <Select
      value={value ?? INHERIT}
      onValueChange={next =>
        onChange(next === INHERIT ? null : (next as ByokPrivateProviderRequestFormat))
      }
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {inheritLabel ? <SelectItem value={INHERIT}>{inheritLabel}</SelectItem> : null}
        {Object.entries(PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS).map(([format, label]) => (
          <SelectItem key={format} value={format}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const SEND = 'send';
const OMIT = 'omit';

function PromptCacheKeySelect({
  id,
  value,
  onChange,
}: {
  id: string;
  value: boolean | null;
  onChange: (value: boolean | null) => void;
}) {
  return (
    <Select
      value={value === null ? INHERIT : value ? SEND : OMIT}
      onValueChange={next => onChange(next === INHERIT ? null : next === SEND)}
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT}>Private provider setting</SelectItem>
        <SelectItem value={SEND}>Send</SelectItem>
        <SelectItem value={OMIT}>Do not send</SelectItem>
      </SelectContent>
    </Select>
  );
}

const ON = 'on';
const OFF = 'off';

function FullRequestUrlSelect({
  id,
  value,
  providerValue,
  onChange,
}: {
  id: string;
  value: boolean | null;
  providerValue: boolean;
  onChange: (value: boolean | null) => void;
}) {
  return (
    <Select
      value={value === null ? INHERIT : value ? ON : OFF}
      onValueChange={next => onChange(next === INHERIT ? null : next === ON)}
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT}>
          Private provider setting ({providerValue ? 'on' : 'off'})
        </SelectItem>
        <SelectItem value={ON}>On: the base URL is the full request URL</SelectItem>
        <SelectItem value={OFF}>Off: append the API path</SelectItem>
      </SelectContent>
    </Select>
  );
}

function HeaderRowsEditor({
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
  return (
    <div className="space-y-2">
      {rows.map((row, index) => {
        const names: string[] = [...PRIVATE_PROVIDER_EXTRA_HEADER_NAMES];
        if (row.name !== '' && !names.includes(row.name)) names.push(row.name);
        return (
          <div key={index} className="flex items-center gap-2">
            <Select value={row.name} onValueChange={name => update(index, { name })}>
              <SelectTrigger
                id={`${idPrefix}-name-${index}`}
                aria-label={`Header name ${index + 1}`}
                className="h-8 w-52 shrink-0 font-mono text-xs"
              >
                <SelectValue placeholder="Header" />
              </SelectTrigger>
              <SelectContent>
                {names.map(name => (
                  <SelectItem
                    key={name}
                    value={name}
                    disabled={rows.some(
                      (other, i) => i !== index && other.name.toLowerCase() === name.toLowerCase()
                    )}
                    className="font-mono text-xs"
                  >
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={row.value}
              onChange={e => update(index, { value: e.target.value })}
              placeholder="Value"
              aria-label={`Header value ${index + 1}`}
              maxLength={1000}
              autoComplete="off"
              spellCheck={false}
              className="h-8 font-mono text-xs"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
              aria-label={`Remove header ${index + 1}`}
            >
              <Trash2 />
            </Button>
          </div>
        );
      })}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onChange([...rows, { name: '', value: '' }])}
        disabled={rows.length >= PRIVATE_PROVIDER_EXTRA_HEADER_NAMES.length}
      >
        <Plus />
        Add header
      </Button>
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
    <Select value={value} onValueChange={next => onChange(next as ReasoningEffort)}>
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

function EffortMapEditor({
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
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => onChange([...rows, { from: '', to: '' }])}
        disabled={rows.length >= PRIVATE_PROVIDER_REASONING_EFFORTS.length}
      >
        <Plus />
        Add mapping
      </Button>
    </div>
  );
}

function ExtraBodyTextarea({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Textarea
      id={id}
      value={value}
      onChange={e => onChange(e.target.value)}
      rows={4}
      placeholder={'{\n  "top_k": 40\n}'}
      spellCheck={false}
      className="font-mono text-xs"
    />
  );
}

function RemoveFromBodyTextarea({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Textarea
      id={id}
      value={value}
      onChange={e => onChange(e.target.value)}
      rows={3}
      placeholder="tools.*.function.strict"
      spellCheck={false}
      className="font-mono text-xs"
    />
  );
}

function ReasoningOptionsField({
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
        Set reasoning options
      </label>
      {value ? (
        <div className="flex flex-wrap gap-x-4 gap-y-2">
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
                  onChange(setReasoningOptionEffort(value, effort, checked === true))
                }
              />
              {effort}
            </label>
          ))}
          <label htmlFor={`${idPrefix}-toggle`} className="flex items-center gap-2 text-sm">
            <Checkbox
              id={`${idPrefix}-toggle`}
              checked={hasReasoningToggleOption(value)}
              onCheckedChange={checked =>
                onChange(setReasoningToggleOption(value, checked === true))
              }
            />
            On/off toggle
          </label>
        </div>
      ) : null}
      <p className="text-muted-foreground text-xs">
        {value
          ? 'The reasoning effort levels clients offer for this model, and whether they offer an on/off toggle.'
          : 'Without them, clients guess the reasoning effort levels from the model ID.'}
      </p>
    </div>
  );
}

function OverrideField({
  label,
  overridden,
  onToggle,
  hint,
  children,
}: {
  label: string;
  overridden: boolean;
  onToggle: (overridden: boolean) => void;
  hint: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={overridden} onCheckedChange={checked => onToggle(checked === true)} />
        Override {label}
      </label>
      {overridden ? children : null}
      <p className="text-muted-foreground text-xs">{hint}</p>
    </div>
  );
}

function SecretInput({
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

function CredentialsFields({
  value,
  onChange,
  notice,
  onKeepSaved,
}: {
  value: PrivateProviderCredentialsForm;
  onChange: (update: Partial<PrivateProviderCredentialsForm>) => void;
  /** Why the credentials must be entered, when they must. */
  notice?: ReactNode;
  /** Goes back to the saved credentials; absent when they cannot be kept. */
  onKeepSaved?: () => void;
}) {
  return (
    <fieldset className="space-y-3">
      <legend className="type-label mb-2">Credentials</legend>
      {notice}
      <div className="space-y-2">
        <Label htmlFor="private-provider-credentials-type">Authentication</Label>
        <Select
          value={value.type}
          onValueChange={type => onChange({ type: type as ByokPrivateProviderCredentialsType })}
        >
          <SelectTrigger id="private-provider-credentials-type">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(PRIVATE_PROVIDER_CREDENTIALS_TYPE_LABELS).map(([type, label]) => (
              <SelectItem key={type} value={type}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {value.type === 'api_key' || value.type === 'x-api-key' ? (
        <div className="space-y-2">
          <Label htmlFor="private-provider-api-key">API key</Label>
          <SecretInput
            id="private-provider-api-key"
            value={value.api_key}
            onChange={api_key => onChange({ api_key })}
            placeholder="Enter API key"
          />
          <p className="text-muted-foreground text-xs">
            {value.type === 'api_key'
              ? 'Sent as Authorization: Bearer <key>.'
              : 'Sent in the x-api-key header, as Anthropic expects.'}
          </p>
        </div>
      ) : null}
      {value.type === 'aws_bedrock' ? (
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="private-provider-aws-region">Region</Label>
            <Input
              id="private-provider-aws-region"
              value={value.region}
              onChange={e => onChange({ region: e.target.value })}
              placeholder="us-east-1"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="private-provider-aws-access-key-id">Access key ID</Label>
            <SecretInput
              id="private-provider-aws-access-key-id"
              value={value.access_key_id}
              onChange={access_key_id => onChange({ access_key_id })}
              placeholder="AKIA…"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="private-provider-aws-secret">Secret access key</Label>
            <SecretInput
              id="private-provider-aws-secret"
              value={value.secret_access_key}
              onChange={secret_access_key => onChange({ secret_access_key })}
              placeholder="Secret access key"
            />
          </div>
          <p className="text-muted-foreground text-xs sm:col-span-3">
            Requests are signed with AWS Signature Version 4, for Amazon Bedrock private providers
            such as bedrock-runtime or bedrock-mantle.
          </p>
        </div>
      ) : null}
      {value.type === 'service_account' ? (
        <div className="space-y-2">
          <Label htmlFor="private-provider-service-account">Service account key</Label>
          <SecretInput
            id="private-provider-service-account"
            value={value.service_account_json}
            onChange={service_account_json => onChange({ service_account_json })}
            placeholder='{"type": "service_account", "project_id": "...", ...}'
            multiline
          />
          <p className="text-muted-foreground text-xs">
            Paste the key file JSON. Requests use a short-lived Google access token as the Bearer
            token.
          </p>
        </div>
      ) : null}
      <p className="text-muted-foreground text-xs">
        Credentials are encrypted and stored securely. Once saved, they cannot be viewed again.
      </p>
      {onKeepSaved ? (
        <Button type="button" variant="ghost" size="sm" onClick={onKeepSaved}>
          Keep saved credentials
        </Button>
      ) : null}
    </fieldset>
  );
}

const CATALOG_ON = 'on';
const CATALOG_OFF = 'off';

function CatalogModeSelect({
  id,
  value,
  keyCatalogMode,
  disabled,
  onChange,
}: {
  id: string;
  value: boolean | null;
  keyCatalogMode: boolean;
  disabled: boolean;
  onChange: (value: boolean | null) => void;
}) {
  return (
    <Select
      value={value === null ? INHERIT : value ? CATALOG_ON : CATALOG_OFF}
      onValueChange={next => onChange(next === INHERIT ? null : next === CATALOG_ON)}
      disabled={disabled}
    >
      <SelectTrigger id={id}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={INHERIT}>
          Private provider setting ({keyCatalogMode ? 'on' : 'off'})
        </SelectItem>
        <SelectItem value={CATALOG_ON}>On: serve under its Kilo catalog ID only</SelectItem>
        <SelectItem value={CATALOG_OFF}>Off: serve as private-…/&lt;model ID&gt;</SelectItem>
      </SelectContent>
    </Select>
  );
}

/** What a Vertex AI request format decides in place of the API settings it hides. */
function RequestFormatSettingsNote({
  format,
}: {
  format: Exclude<ByokPrivateProviderRequestFormat, 'standard'>;
}) {
  return (
    <>
      Uses {API_KIND_LABELS[BYOK_PRIVATE_PROVIDER_REQUEST_FORMAT_API_KINDS[format]]} only. The
      reasoning format and prompt cache key do not apply.
    </>
  );
}

function ModelOverrides({
  row,
  privateProviderRequestFormat,
  privateProviderApiKinds,
  privateProviderDisableUrlSuffix,
  keyCatalogMode,
  canChangeCatalogMode,
  onChange,
}: {
  row: PrivateModelRow;
  privateProviderRequestFormat: ByokPrivateProviderRequestFormat;
  privateProviderApiKinds: CustomLlmApiKind[];
  privateProviderDisableUrlSuffix: boolean;
  /** Whether the key serves Kilo catalog model IDs; a model without a setting follows it. */
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  onChange: (update: Partial<PrivateModelRow>) => void;
}) {
  const idPrefix = `private-model-${row.rowKey}`;
  const requestFormat = row.request_format ?? privateProviderRequestFormat;
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-request-format`}>Request format</Label>
        <RequestFormatSelect
          id={`${idPrefix}-request-format`}
          value={row.request_format}
          onChange={request_format => onChange({ request_format })}
          inheritLabel="Private provider setting"
        />
        {requestFormat === 'standard' ? null : (
          <p className="text-muted-foreground text-xs">
            <RequestFormatSettingsNote format={requestFormat} />
          </p>
        )}
      </div>
      {requestFormat === 'standard' ? (
        <>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={row.api_kinds !== null}
                onCheckedChange={checked =>
                  onChange({ api_kinds: checked ? privateProviderApiKinds : null })
                }
              />
              Override supported APIs
            </label>
            {row.api_kinds ? (
              <ApiKindCheckboxes
                idPrefix={`${idPrefix}-api`}
                value={row.api_kinds}
                onChange={api_kinds => onChange({ api_kinds })}
              />
            ) : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-client`}>Preferred client API</Label>
            <ClientProviderSelect
              id={`${idPrefix}-client`}
              value={row.client_provider}
              onChange={client_provider => onChange({ client_provider })}
              inheritLabel="Private provider setting"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-reasoning`}>Reasoning format</Label>
            <ReasoningFormatSelect
              id={`${idPrefix}-reasoning`}
              value={row.reasoning_format}
              onChange={reasoning_format => onChange({ reasoning_format })}
              inheritLabel="Private provider setting"
            />
          </div>
          {sendsPromptCacheKeyOver(row.api_kinds ?? privateProviderApiKinds) ? (
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-prompt-cache-key`}>Prompt cache key</Label>
              <PromptCacheKeySelect
                id={`${idPrefix}-prompt-cache-key`}
                value={row.send_prompt_cache_key}
                onChange={send_prompt_cache_key => onChange({ send_prompt_cache_key })}
              />
            </div>
          ) : null}
        </>
      ) : null}
      <div className="space-y-2 sm:col-span-2">
        <Label htmlFor={`${idPrefix}-base-url`}>Base URL</Label>
        <Input
          id={`${idPrefix}-base-url`}
          value={row.base_url}
          onChange={e => onChange({ base_url: e.target.value })}
          placeholder="Private provider base URL"
          inputMode="url"
          className="font-mono text-xs"
        />
        <p className="text-muted-foreground text-xs">
          The API root for this model, optionally with a query such as ?api-version=…; empty uses
          the private provider base URL. Saved credentials are sent to this URL too.
        </p>
      </div>
      {requestFormat === 'standard' ? (
        <div className="space-y-2">
          <Label htmlFor={`${idPrefix}-full-url`}>Base URL as full request URL</Label>
          <FullRequestUrlSelect
            id={`${idPrefix}-full-url`}
            value={row.disable_url_suffix}
            providerValue={privateProviderDisableUrlSuffix}
            onChange={disable_url_suffix => onChange({ disable_url_suffix })}
          />
          <p className="text-muted-foreground text-xs">
            Needs exactly one supported API for this model.
          </p>
        </div>
      ) : null}
      <div className="sm:col-span-3">
        <OverrideField
          label="extra headers"
          overridden={row.extra_headers !== null}
          onToggle={overridden => onChange({ extra_headers: overridden ? [] : null })}
          hint="Replaces the private provider's extra headers for this model."
        >
          <HeaderRowsEditor
            idPrefix={`${idPrefix}-header`}
            rows={row.extra_headers ?? []}
            onChange={extra_headers => onChange({ extra_headers })}
          />
        </OverrideField>
      </div>
      <div className="grid gap-4 sm:col-span-3 sm:grid-cols-2">
        <OverrideField
          label="extra body fields"
          overridden={row.extra_body !== null}
          onToggle={overridden => onChange({ extra_body: overridden ? '' : null })}
          hint="A JSON object; replaces the private provider's extra body fields for this model."
        >
          <ExtraBodyTextarea
            id={`${idPrefix}-extra-body`}
            value={row.extra_body ?? ''}
            onChange={extra_body => onChange({ extra_body })}
          />
        </OverrideField>
        <OverrideField
          label="fields removed from the body"
          overridden={row.remove_from_body !== null}
          onToggle={overridden => onChange({ remove_from_body: overridden ? '' : null })}
          hint="One path per line; replaces the private provider's paths for this model."
        >
          <RemoveFromBodyTextarea
            id={`${idPrefix}-remove-from-body`}
            value={row.remove_from_body ?? ''}
            onChange={remove_from_body => onChange({ remove_from_body })}
          />
        </OverrideField>
      </div>
      <div className="sm:col-span-3">
        <OverrideField
          label="reasoning effort map"
          overridden={row.reasoning_effort_map !== null}
          onToggle={overridden => onChange({ reasoning_effort_map: overridden ? [] : null })}
          hint="Replaces the private provider's reasoning effort map for this model."
        >
          <EffortMapEditor
            rows={row.reasoning_effort_map ?? []}
            onChange={reasoning_effort_map => onChange({ reasoning_effort_map })}
          />
        </OverrideField>
      </div>
      {row.flags.includes('reasoning') ? (
        <div className="sm:col-span-3">
          <ReasoningOptionsField
            idPrefix={`${idPrefix}-reasoning-options`}
            value={row.reasoning_options}
            onChange={reasoning_options => onChange({ reasoning_options })}
          />
        </div>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor={`${idPrefix}-catalog`}>Kilo catalog model ID</Label>
        <CatalogModeSelect
          id={`${idPrefix}-catalog`}
          value={row.serve_catalog_models}
          keyCatalogMode={keyCatalogMode}
          disabled={!canChangeCatalogMode}
          onChange={serve_catalog_models => onChange({ serve_catalog_models })}
        />
        {canChangeCatalogMode ? null : (
          <p className="text-muted-foreground text-xs">
            Only organization owners and admins can change this.
          </p>
        )}
      </div>
    </div>
  );
}

function hasOverrides(row: PrivateModelRow) {
  return (
    row.base_url.trim() !== '' ||
    row.serve_catalog_models !== null ||
    row.request_format !== null ||
    row.api_kinds !== null ||
    row.client_provider !== null ||
    row.reasoning_format !== null ||
    row.send_prompt_cache_key !== null ||
    row.disable_url_suffix !== null ||
    row.extra_headers !== null ||
    row.extra_body !== null ||
    row.remove_from_body !== null ||
    row.reasoning_effort_map !== null ||
    row.reasoning_options !== null
  );
}

function ModelsTable({
  rows,
  privateProviderRequestFormat,
  privateProviderApiKinds,
  privateProviderDisableUrlSuffix,
  keyCatalogMode,
  canChangeCatalogMode,
  catalogModelIds,
  onChange,
}: {
  rows: PrivateModelRow[];
  privateProviderRequestFormat: ByokPrivateProviderRequestFormat;
  privateProviderApiKinds: CustomLlmApiKind[];
  privateProviderDisableUrlSuffix: boolean;
  /** Whether the key serves Kilo catalog model IDs; a model without a setting follows it. */
  keyCatalogMode: boolean;
  canChangeCatalogMode: boolean;
  /** Set once looked up, when a model is in catalog mode. */
  catalogModelIds: PrivateProviderCatalogModelIds | null;
  onChange: (rows: PrivateModelRow[]) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const update = (rowKey: string, change: Partial<PrivateModelRow>) =>
    onChange(rows.map(row => (row.rowKey === rowKey ? { ...row, ...change } : row)));
  const toggleExpanded = (rowKey: string) =>
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  const cellInput = 'h-8 text-xs';

  return (
    <div className="overflow-x-auto rounded-md border">
      <table className="w-full min-w-[56rem] text-sm">
        <thead className="bg-muted/50 text-left text-xs">
          <tr>
            <th className="w-8 p-2" aria-label="Overrides" />
            <th className="p-2 font-medium">Model ID</th>
            <th className="p-2 font-medium">Upstream model ID</th>
            <th className="p-2 font-medium">Name</th>
            <th className="w-28 p-2 font-medium">Context window</th>
            <th className="w-28 p-2 font-medium">Max output</th>
            <th className="w-16 p-2 text-center font-medium">Images</th>
            <th className="w-20 p-2 text-center font-medium">Reasoning</th>
            <th className="w-10 p-2" aria-label="Remove" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const isExpanded = expanded.has(row.rowKey);
            const label = row.id.trim() || `model ${index + 1}`;
            return (
              <Fragment key={row.rowKey}>
                <tr className="border-t align-middle">
                  <td className="p-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => toggleExpanded(row.rowKey)}
                      aria-expanded={isExpanded}
                      aria-label={`Overrides for ${label}`}
                      className={hasOverrides(row) ? 'text-foreground' : 'text-muted-foreground'}
                    >
                      {isExpanded ? <ChevronDown /> : <ChevronRight />}
                    </Button>
                  </td>
                  <td className="p-2">
                    <Input
                      value={row.id}
                      onChange={e => update(row.rowKey, { id: e.target.value })}
                      placeholder="my-model"
                      aria-label={`Model ID of ${label}`}
                      className={`${cellInput} font-mono`}
                    />
                    {isPrivateModelInCatalogMode(row, keyCatalogMode) &&
                    catalogModelIds?.checked.has(row.id.trim()) &&
                    !catalogModelIds.served.has(row.id.trim()) ? (
                      <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
                        Not a Kilo catalog model id — not served in catalog mode
                      </p>
                    ) : null}
                  </td>
                  <td className="p-2">
                    <Input
                      value={row.internal_id}
                      onChange={e => update(row.rowKey, { internal_id: e.target.value })}
                      placeholder="Upstream ID"
                      aria-label={`Upstream model ID of ${label}`}
                      className={`${cellInput} font-mono`}
                    />
                  </td>
                  <td className="p-2">
                    <Input
                      value={row.name}
                      onChange={e => update(row.rowKey, { name: e.target.value })}
                      placeholder="Optional"
                      aria-label={`Name of ${label}`}
                      className={cellInput}
                    />
                  </td>
                  <td className="p-2">
                    <Input
                      value={row.context_length}
                      onChange={e => update(row.rowKey, { context_length: e.target.value })}
                      inputMode="numeric"
                      placeholder="200000"
                      aria-label={`Context window of ${label}`}
                      className={`${cellInput} tabular-nums`}
                    />
                  </td>
                  <td className="p-2">
                    <Input
                      value={row.max_completion_tokens}
                      onChange={e => update(row.rowKey, { max_completion_tokens: e.target.value })}
                      inputMode="numeric"
                      placeholder="32000"
                      aria-label={`Max output tokens of ${label}`}
                      className={`${cellInput} tabular-nums`}
                    />
                  </td>
                  <td className="p-2 text-center">
                    <Checkbox
                      checked={row.flags.includes('vision')}
                      onCheckedChange={checked =>
                        update(row.rowKey, {
                          flags: setPrivateModelFlag(row.flags, 'vision', checked),
                        })
                      }
                      aria-label={`${label} accepts images`}
                    />
                  </td>
                  <td className="p-2 text-center">
                    <Checkbox
                      checked={row.flags.includes('reasoning')}
                      onCheckedChange={checked =>
                        update(row.rowKey, {
                          flags: setPrivateModelFlag(row.flags, 'reasoning', checked),
                        })
                      }
                      aria-label={`${label} supports reasoning`}
                    />
                  </td>
                  <td className="p-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onChange(rows.filter(r => r.rowKey !== row.rowKey))}
                      disabled={rows.length === 1}
                      aria-label={`Remove ${label}`}
                    >
                      <Trash2 />
                    </Button>
                  </td>
                </tr>
                {isExpanded ? (
                  <tr className="bg-muted/20">
                    <td />
                    <td colSpan={8} className="p-3">
                      <ModelOverrides
                        row={row}
                        privateProviderRequestFormat={privateProviderRequestFormat}
                        privateProviderApiKinds={privateProviderApiKinds}
                        privateProviderDisableUrlSuffix={privateProviderDisableUrlSuffix}
                        keyCatalogMode={keyCatalogMode}
                        canChangeCatalogMode={canChangeCatalogMode}
                        onChange={change => update(row.rowKey, change)}
                      />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ByokPrivateProviderForm({
  organizationId,
  editingKey,
  canChangeCatalogMode: callerCanChangeCatalogMode,
  onClose,
  onSaved,
}: {
  organizationId: string;
  editingKey: ByokPrivateProviderDialogKey | null;
  canChangeCatalogMode: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const trpc = useTRPC();
  const isEditing = editingKey !== null;
  const [form, setForm] = useState<PrivateProviderForm>(() =>
    toPrivateProviderForm(editingKey?.private_provider ?? null)
  );
  const [credentials, setCredentials] = useState(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM);
  const [replacingCredentials, setReplacingCredentials] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [importedModels, setImportedModels] = useState<{
    models: ImportedByokPrivateModel[];
    truncated: boolean;
  } | null>(null);
  const [modelsDevOpen, setModelsDevOpen] = useState(false);
  const updateForm = (update: Partial<PrivateProviderForm>) =>
    setForm(current => ({ ...current, ...update }));
  // Saved credentials only go to the host they were saved for.
  const hostChanged = editingKey
    ? !editingKey.private_provider ||
      findPrivateProviderOriginChanges(editingKey.private_provider, form).length > 0
    : false;
  // Saved credentials are kept only when the user has not asked to replace them.
  const keepsSavedCredentials = isEditing && !hostChanged && !replacingCredentials;
  const handleRequestFormatChange = (request_format: ByokPrivateProviderRequestFormat) => {
    updateForm({ request_format, ...settingsForRequestFormat(request_format) });
    if (request_format !== 'standard' && !keepsSavedCredentials) {
      setCredentials(current => suggestCredentialsType(current, 'service_account'));
    }
  };
  const keyCatalogMode = editingKey?.serve_catalog_models ?? false;
  const canChangeCatalogMode = editingKey
    ? editingKey.can_change_catalog_mode
    : callerCanChangeCatalogMode;
  const catalogModeModelIds = getCatalogModeModelIds(form.models, keyCatalogMode);
  const catalogModelIds = usePrivateProviderCatalogModelIds(
    organizationId,
    catalogModeModelIds,
    catalogModeModelIds.length > 0
  );

  const mutationOptions = {
    onSuccess: () => {
      toast.success(isEditing ? 'Private provider updated' : 'Private provider added');
      onSaved();
    },
    onError: (error: { message: string }) => setErrors([error.message]),
  };
  const createMutation = useMutation(
    trpc.byok.createPrivateProvider.mutationOptions(mutationOptions)
  );
  const updateMutation = useMutation(
    trpc.byok.updatePrivateProvider.mutationOptions(mutationOptions)
  );
  const listModelsMutation = useMutation(
    trpc.byok.listModelsFromPrivateProvider.mutationOptions({
      onSuccess: ({ models, truncated }) => {
        if (models.length === 0) {
          toast.error('The private provider lists no chat models.');
          return;
        }
        setImportedModels({ models, truncated });
      },
      onError: error => toast.error(`Failed to import models: ${error.message}`),
    })
  );
  const isSaving = createMutation.isPending || updateMutation.isPending;

  const handleImport = () => {
    const builtCredentials = buildPrivateProviderCredentials(credentials, {
      keepSaved: keepsSavedCredentials,
    });
    if (!builtCredentials.success) {
      setErrors(builtCredentials.errors);
      return;
    }
    setErrors([]);
    listModelsMutation.mutate({
      organizationId,
      base_url: form.base_url.trim(),
      ...(builtCredentials.data
        ? { credentials: builtCredentials.data }
        : editingKey && { id: editingKey.id }),
    });
  };

  const handleSave = () => {
    const definition = buildPrivateProviderDefinition(form);
    const builtCredentials = buildPrivateProviderCredentials(credentials, {
      keepSaved: keepsSavedCredentials,
    });
    const nextErrors = [
      ...(definition.success ? [] : definition.errors),
      ...(builtCredentials.success ? [] : builtCredentials.errors),
    ];
    setErrors(nextErrors);
    if (!definition.success || !builtCredentials.success) return;
    if (editingKey) {
      updateMutation.mutate({
        organizationId,
        id: editingKey.id,
        definition: definition.data,
        ...(builtCredentials.data && { credentials: builtCredentials.data }),
      });
    } else if (builtCredentials.data) {
      createMutation.mutate({
        organizationId,
        definition: definition.data,
        credentials: builtCredentials.data,
      });
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isEditing ? 'Edit private provider' : 'Add private provider'}</DialogTitle>
        <DialogDescription>
          Route requests to your own OpenAI- or Anthropic-compatible API. Requests use your private
          provider&apos;s billing instead of your Kilo balance.
        </DialogDescription>
      </DialogHeader>

      <div className="-mx-6 min-h-0 space-y-6 overflow-y-auto px-6 py-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="private-provider-name">Name</Label>
            <Input
              id="private-provider-name"
              value={form.name}
              onChange={e => updateForm({ name: e.target.value })}
              placeholder="Internal gateway"
              maxLength={100}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="private-provider-base-url">Base URL</Label>
            <Input
              id="private-provider-base-url"
              value={form.base_url}
              onChange={e => updateForm({ base_url: e.target.value })}
              placeholder={
                form.request_format === 'standard'
                  ? 'https://api.example.com/v1'
                  : 'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1'
              }
              inputMode="url"
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="private-provider-request-format">Request format</Label>
            <RequestFormatSelect
              id="private-provider-request-format"
              value={form.request_format}
              onChange={request_format =>
                request_format && handleRequestFormatChange(request_format)
              }
            />
          </div>
          <p className="text-muted-foreground text-xs sm:col-span-2">
            {form.request_format === 'standard' ? (
              <>
                The API root, without a trailing slash; requests go to /chat/completions, /messages,
                or /responses under it. It may end with a query such as ?api-version=2025-04-01; the
                API path is then inserted before the query.
              </>
            ) : (
              <>
                The Vertex AI root, ending at <code>/locations/&lt;location&gt;</code> without a
                trailing slash. Requests go to{' '}
                <code>
                  &lt;base URL&gt;/publishers/
                  {form.request_format === 'vertex-anthropic' ? 'anthropic' : 'mistralai'}
                  /models/&lt;upstream model ID&gt;:rawPredict
                </code>
                , or <code>:streamRawPredict</code> when streaming. Use a Google service account key
                as the credentials. Individual models can override the request format.
              </>
            )}
          </p>
          {form.request_format === 'standard' ? (
            <div className="space-y-1 sm:col-span-2">
              <label
                htmlFor="private-provider-disable-url-suffix"
                className="flex items-center gap-2 text-sm"
              >
                <Checkbox
                  id="private-provider-disable-url-suffix"
                  checked={form.disable_url_suffix}
                  onCheckedChange={checked => updateForm({ disable_url_suffix: checked === true })}
                />
                Use the base URL as the full request URL
              </label>
              <p className="text-muted-foreground text-xs">
                Sends requests to the base URL as it is, without adding an API path. Use it for
                deployment URLs such as Azure OpenAI&apos;s, for example{' '}
                <code>
                  https://example.openai.azure.com/openai/deployments/gpt/chat/completions?api-version=2025-04-01
                </code>
                . It needs exactly one supported API.
              </p>
              {form.disable_url_suffix && form.api_kinds.length !== 1 ? (
                <p className="text-xs text-amber-600 dark:text-amber-500">
                  Select exactly one supported API below.
                </p>
              ) : null}
            </div>
          ) : null}
          <p className="text-muted-foreground text-xs sm:col-span-2">
            Kilo does not verify or enforce the private provider&apos;s data retention or zero data
            retention, including for Kilo catalog model IDs that are served by it. Your organization
            is responsible for choosing a private provider that meets its requirements.
          </p>
        </div>

        {!keepsSavedCredentials ? (
          <CredentialsFields
            value={credentials}
            onChange={update => setCredentials(current => ({ ...current, ...update }))}
            notice={
              isEditing && hostChanged ? (
                <Alert>
                  <Info className="size-4" />
                  <AlertDescription>
                    A base URL points to a host the saved credentials were not saved for. Enter the
                    credentials again; saved credentials are never sent to another host.
                  </AlertDescription>
                </Alert>
              ) : undefined
            }
            onKeepSaved={
              isEditing && !hostChanged
                ? () => {
                    setCredentials(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM);
                    setReplacingCredentials(false);
                  }
                : undefined
            }
          />
        ) : (
          <fieldset className="space-y-3">
            <legend className="type-label mb-2">Credentials</legend>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-muted-foreground text-sm">
                Saved credentials are kept. They cannot be viewed.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setReplacingCredentials(true)}
              >
                Replace credentials
              </Button>
            </div>
          </fieldset>
        )}

        <fieldset className="space-y-4">
          <legend className="type-label mb-2">APIs</legend>
          {form.request_format === 'standard' ? (
            <>
              <div className="space-y-2">
                <span className="text-sm">Supported APIs</span>
                <ApiKindCheckboxes
                  idPrefix="private-provider-api-kind"
                  value={form.api_kinds}
                  onChange={api_kinds => updateForm({ api_kinds })}
                />
                <p className="text-muted-foreground text-xs">
                  The APIs the private provider serves. Requests over other APIs are not sent to it.
                </p>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="private-provider-client-provider">Preferred client API</Label>
                  <ClientProviderSelect
                    id="private-provider-client-provider"
                    value={form.client_provider}
                    onChange={client_provider => client_provider && updateForm({ client_provider })}
                  />
                  <p className="text-muted-foreground text-xs">
                    The API Kilo clients use for these models. It must be a supported API.
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="private-provider-reasoning-format">Reasoning format</Label>
                  <ReasoningFormatSelect
                    id="private-provider-reasoning-format"
                    value={form.reasoning_format}
                    onChange={reasoning_format =>
                      reasoning_format && updateForm({ reasoning_format })
                    }
                  />
                  <p className="text-muted-foreground text-xs">
                    How the private provider returns reasoning in Chat Completions responses.
                  </p>
                </div>
              </div>
              {sendsPromptCacheKeyOver(form.api_kinds) ? (
                <div className="space-y-1">
                  <label
                    htmlFor="private-provider-prompt-cache-key"
                    className="flex items-center gap-2 text-sm"
                  >
                    <Checkbox
                      id="private-provider-prompt-cache-key"
                      checked={form.send_prompt_cache_key}
                      onCheckedChange={checked =>
                        updateForm({ send_prompt_cache_key: checked === true })
                      }
                    />
                    Send prompt cache key
                  </label>
                  <p className="text-muted-foreground text-xs">
                    Sends <code>prompt_cache_key</code> with Chat Completions and Responses
                    requests, which helps the private provider reuse cached prompts. Leave it off if
                    the private provider rejects unknown fields.
                  </p>
                </div>
              ) : null}
            </>
          ) : (
            <p className="text-muted-foreground text-sm">
              <RequestFormatSettingsNote format={form.request_format} />
            </p>
          )}
        </fieldset>

        <Collapsible
          defaultOpen={
            form.extra_headers.length > 0 ||
            form.extra_body.trim() !== '' ||
            form.remove_from_body.trim() !== '' ||
            form.reasoning_effort_map.length > 0
          }
          className="group space-y-4"
        >
          <CollapsibleTrigger className="type-label focus-visible:ring-ring/50 flex items-center gap-1 rounded-sm focus-visible:ring-2 focus-visible:outline-none">
            <ChevronRight className="size-4 transition-transform group-data-[state=open]:rotate-90" />
            Request options
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-4">
            <p className="text-muted-foreground text-xs">
              Settings applied to every model. A model can replace each one in its overrides.
            </p>
            <div className="space-y-2">
              <span className="text-sm">Extra headers</span>
              <HeaderRowsEditor
                idPrefix="private-provider-header"
                rows={form.extra_headers}
                onChange={extra_headers => updateForm({ extra_headers })}
              />
              <p className="text-muted-foreground text-xs">
                Only these non-secret headers are allowed, because the private provider definition
                is not encrypted. Put credentials in the credentials section.
              </p>
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="private-provider-extra-body">Extra body fields</Label>
                <ExtraBodyTextarea
                  id="private-provider-extra-body"
                  value={form.extra_body}
                  onChange={extra_body => updateForm({ extra_body })}
                />
                <p className="text-muted-foreground text-xs">
                  A JSON object whose fields are added to the top level of every request body. Kilo
                  sets <code>model</code>, <code>stream</code>, and the user and session fields
                  itself, so they are not allowed.
                </p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="private-provider-remove-from-body">Remove from body</Label>
                <RemoveFromBodyTextarea
                  id="private-provider-remove-from-body"
                  value={form.remove_from_body}
                  onChange={remove_from_body => updateForm({ remove_from_body })}
                />
                <p className="text-muted-foreground text-xs">
                  Fields to delete from every request body, one path per line. Use * for any key or
                  array item, for example <code>tools.*.function.strict</code>. Removal happens
                  before the extra body fields are added.
                </p>
              </div>
            </div>
            <div className="space-y-2">
              <span className="text-sm">Reasoning effort map</span>
              <EffortMapEditor
                rows={form.reasoning_effort_map}
                onChange={reasoning_effort_map => updateForm({ reasoning_effort_map })}
              />
              <p className="text-muted-foreground text-xs">
                For private providers that reject some reasoning efforts: each requested effort is
                replaced by the one you choose, for example xhigh → high.
              </p>
            </div>
          </CollapsibleContent>
        </Collapsible>

        <section className="space-y-3" aria-labelledby="private-models-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="private-models-heading" className="type-label">
              Models{' '}
              <span className="text-muted-foreground font-normal">({form.models.length})</span>
            </h3>
            <div className="flex gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleImport}
                disabled={
                  !form.base_url.trim() ||
                  form.request_format !== 'standard' ||
                  form.disable_url_suffix ||
                  listModelsMutation.isPending
                }
              >
                <Download />
                {listModelsMutation.isPending ? 'Importing…' : 'Import from /models'}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setModelsDevOpen(true)}
              >
                <Library />
                Import from models.dev
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => updateForm({ models: [...form.models, toPrivateModelRow()] })}
                disabled={form.models.length >= BYOK_PRIVATE_PROVIDER_MAX_MODELS}
              >
                <Plus />
                Add model
              </Button>
            </div>
          </div>
          {form.disable_url_suffix ? (
            <p className="text-muted-foreground text-xs">
              Import from /models is unavailable while the base URL is the full request URL: there
              is no /models under it.
            </p>
          ) : null}
          <Alert>
            <Info className="size-4" />
            <AlertDescription className="space-y-1">
              {keyCatalogMode ? (
                <p>
                  This private provider uses Kilo catalog model IDs: each model ID must be a Kilo
                  catalog ID, such as <code>anthropic/claude-sonnet-4.5</code>, and requests for
                  that catalog model are served by this private provider with the upstream model ID.
                  Organization model restrictions apply.
                </p>
              ) : (
                <p>
                  Clients select these models as <code>private-…/&lt;model ID&gt;</code>. The
                  upstream model ID is what the private provider receives.
                </p>
              )}
              <p>
                Kilo catalog model IDs are turned {keyCatalogMode ? 'on' : 'off'} for the whole
                private provider in the key list. To serve a single model the other way, expand its
                overrides and set Kilo catalog model ID. A model in catalog mode is served only
                under its Kilo catalog ID; any other model only as{' '}
                <code>private-…/&lt;model ID&gt;</code>.
              </p>
            </AlertDescription>
          </Alert>
          <ModelsTable
            rows={form.models}
            privateProviderRequestFormat={form.request_format}
            privateProviderApiKinds={form.api_kinds}
            privateProviderDisableUrlSuffix={form.disable_url_suffix}
            keyCatalogMode={keyCatalogMode}
            canChangeCatalogMode={canChangeCatalogMode}
            catalogModelIds={catalogModelIds}
            onChange={models => updateForm({ models })}
          />
        </section>

        {errors.length > 0 ? (
          <Alert variant="destructive" id="private-provider-errors">
            <AlertDescription>
              <ul className="list-disc space-y-0.5 pl-4">
                {errors.map(error => (
                  <li key={error} className="whitespace-break-spaces">
                    {error}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        ) : null}
      </div>

      <DialogFooter className="gap-2">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={handleSave} disabled={isSaving}>
          {isSaving ? 'Saving…' : isEditing ? 'Save private provider' : 'Add private provider'}
        </Button>
      </DialogFooter>

      {modelsDevOpen ? (
        <ByokPrivateProviderModelsDevDialog
          organizationId={organizationId}
          form={form}
          capacity={getImportCapacity(form.models)}
          onClose={() => setModelsDevOpen(false)}
          onApply={({ definition, models, removeUnlistedFrom, credentials_type }) => {
            const nextForm = applyModelsDevProposal(form, definition, models, {
              ...(removeUnlistedFrom && { removeUnlistedFrom }),
            });
            setForm(nextForm);
            // Saved credentials that stay in use are not shown; anything the user typed stays.
            const keepsSaved =
              !!editingKey &&
              !!editingKey.private_provider &&
              findPrivateProviderOriginChanges(editingKey.private_provider, nextForm).length ===
                0 &&
              !replacingCredentials;
            if (!keepsSaved) {
              setCredentials(current => suggestCredentialsType(current, credentials_type));
            }
            setModelsDevOpen(false);
          }}
        />
      ) : null}

      {importedModels ? (
        <ByokPrivateProviderImportDialog
          models={importedModels.models}
          truncated={importedModels.truncated}
          rows={form.models}
          capacity={getImportCapacity(form.models)}
          onClose={() => setImportedModels(null)}
          onImport={(models, removeUnlistedFrom) => {
            setForm(current => ({
              ...current,
              models: mergeImportedModels(current.models, models, {
                ...(removeUnlistedFrom && { removeUnlistedFrom }),
              }),
            }));
            setImportedModels(null);
          }}
        />
      ) : null}
    </>
  );
}

export function ByokPrivateProviderDialog({
  organizationId,
  open,
  editingKey,
  canChangeCatalogMode,
  onOpenChange,
  onSaved,
}: {
  organizationId: string;
  open: boolean;
  /** The private provider key being edited, or null to add one. */
  editingKey: ByokPrivateProviderDialogKey | null;
  /** Whether the caller is an owner or admin; for an edited key, its own flag decides. */
  canChangeCatalogMode: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-5xl grid-rows-[auto_minmax(0,1fr)_auto]">
        {open ? (
          <ByokPrivateProviderForm
            key={editingKey?.id ?? 'new'}
            organizationId={organizationId}
            editingKey={editingKey}
            canChangeCatalogMode={canChangeCatalogMode}
            onClose={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
