'use client';

import type { ByokPrivateProviderRequestFormat, CustomLlmApiKind } from '@kilocode/db/schema-types';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  PRIVATE_PROVIDER_API_KINDS,
  PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_KINDS,
  PRIVATE_PROVIDER_KIND_SPECS,
  type PrivateProviderKind,
  type ProviderFieldVisibility,
} from '@/lib/byok/private-provider-kind';
import { ApiKindCheckboxes, FieldHint, FieldWarning, InheritableSelect } from './fields';

/** How the form names Vertex AI request formats: by the models they reach. */
export const VERTEX_MODEL_FAMILY_LABELS = {
  'vertex-anthropic': 'Claude (rawPredict)',
  'vertex-mistral': 'Mistral (rawPredict)',
  standard: 'Other models (OpenAI-compatible endpoint)',
} as const satisfies Record<ByokPrivateProviderRequestFormat, string>;

/** Vertex AI names request formats by model family; Custom by how requests are sent. */
export function requestFormatCopy(kind: PrivateProviderKind) {
  return kind === 'vertex'
    ? { label: 'Models', modelLabel: 'Model family', labels: VERTEX_MODEL_FAMILY_LABELS }
    : {
        label: 'Request format',
        modelLabel: 'Request format',
        labels: PRIVATE_PROVIDER_REQUEST_FORMAT_LABELS,
      };
}

const API_PATHS = {
  chat_completions: '/chat/completions',
  messages: '/messages',
  responses: '/responses',
} as const satisfies Record<CustomLlmApiKind, string>;

const BASE_URL_PLACEHOLDERS: Record<PrivateProviderKind, string> = {
  openai: 'https://api.example.com/v1',
  anthropic: 'https://api.example.com/v1',
  azure: 'https://my-resource.openai.azure.com/openai/v1',
  bedrock: 'https://bedrock-mantle.us-east-1.api.aws/v1',
  vertex: 'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global',
  custom: 'https://api.example.com/v1',
};

function baseUrlPlaceholder(kind: PrivateProviderKind, form: PrivateProviderForm) {
  if (kind !== 'vertex') return BASE_URL_PLACEHOLDERS[kind];
  if (form.request_format === 'standard')
    return `${BASE_URL_PLACEHOLDERS.vertex}/endpoints/openapi`;
  if (form.request_format === 'vertex-mistral') {
    return 'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1';
  }
  return BASE_URL_PLACEHOLDERS.vertex;
}

function BaseUrlHint({ kind, form }: { kind: PrivateProviderKind; form: PrivateProviderForm }) {
  if (form.disable_url_suffix) {
    return <FieldHint>Requests go to this URL as it is.</FieldHint>;
  }
  if (form.request_format !== 'standard') {
    return (
      <FieldHint>
        The <code>…/projects/&lt;project&gt;/locations/&lt;location&gt;</code> root. Requests go to{' '}
        <code>
          /publishers/{form.request_format === 'vertex-anthropic' ? 'anthropic' : 'mistralai'}
          /models/&lt;upstream ID&gt;:rawPredict
        </code>{' '}
        under it.
      </FieldHint>
    );
  }
  switch (kind) {
    case 'azure':
      return (
        <FieldHint>
          The API root. A query such as <code>?api-version=…</code> is kept after the API path.
        </FieldHint>
      );
    case 'bedrock':
      return (
        <FieldHint>
          A bedrock-mantle or bedrock-runtime endpoint in your region, such as{' '}
          <code>…amazonaws.com/anthropic/v1</code>.
        </FieldHint>
      );
    default: {
      const paths = PRIVATE_PROVIDER_API_KINDS.filter(apiKind =>
        form.api_kinds.includes(apiKind)
      ).map(apiKind => API_PATHS[apiKind]);
      return (
        <FieldHint>
          The API root, without a trailing slash.
          {paths.length > 0 ? <> Requests go to {paths.join(', ')} under it.</> : null}
        </FieldHint>
      );
    }
  }
}

export function ConnectionFields({
  form,
  kind,
  visible,
  onKindChange,
  onRequestFormatChange,
  onChange,
  onApiKindsChange,
}: {
  form: PrivateProviderForm;
  kind: PrivateProviderKind;
  visible: ProviderFieldVisibility;
  onKindChange: (kind: PrivateProviderKind) => void;
  onRequestFormatChange: (format: ByokPrivateProviderRequestFormat) => void;
  onChange: (update: Partial<PrivateProviderForm>) => void;
  onApiKindsChange: (apiKinds: PrivateProviderForm['api_kinds']) => void;
}) {
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="private-provider-kind">Provider type</Label>
          <InheritableSelect
            id="private-provider-kind"
            value={kind}
            options={PRIVATE_PROVIDER_KINDS.map(value => ({
              value,
              label: PRIVATE_PROVIDER_KIND_SPECS[value].label,
            }))}
            onChange={next => next && onKindChange(next)}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="private-provider-name">Name</Label>
          <Input
            id="private-provider-name"
            value={form.name}
            onChange={e => onChange({ name: e.target.value })}
            placeholder="Internal gateway"
            maxLength={100}
          />
        </div>
      </div>
      {visible.requestFormats ? (
        <div className="space-y-2">
          <Label htmlFor="private-provider-request-format">{requestFormatCopy(kind).label}</Label>
          <InheritableSelect
            id="private-provider-request-format"
            value={form.request_format}
            options={visible.requestFormats.map(value => ({
              value,
              label: requestFormatCopy(kind).labels[value],
            }))}
            onChange={format => format && onRequestFormatChange(format)}
          />
          <FieldHint>
            {kind === 'vertex'
              ? 'A model can use another family in its overrides.'
              : 'Vertex AI rawPredict formats send requests to the publisher model endpoints.'}
          </FieldHint>
        </div>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor="private-provider-base-url">
          {form.disable_url_suffix ? 'Request URL' : 'Base URL'}
        </Label>
        <Input
          id="private-provider-base-url"
          value={form.base_url}
          onChange={e => onChange({ base_url: e.target.value })}
          placeholder={baseUrlPlaceholder(kind, form)}
          inputMode="url"
          className="font-mono text-xs"
        />
        <BaseUrlHint kind={kind} form={form} />
      </div>
      {visible.apiKinds ? (
        <div className="space-y-2">
          <span className="text-sm font-medium">Supported APIs</span>
          <ApiKindCheckboxes
            idPrefix="private-provider-api-kind"
            options={visible.apiKinds}
            value={form.api_kinds}
            onChange={onApiKindsChange}
          />
          {form.disable_url_suffix && form.api_kinds.length !== 1 ? (
            <FieldWarning>
              A full request URL serves one API. Select exactly one, or turn the full request URL
              off under Advanced.
            </FieldWarning>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
