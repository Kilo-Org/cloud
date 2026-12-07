'use client';

import type {
  ByokPrivateProviderConnection,
  ByokPrivateProviderType,
  CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import { appendByokPrivateProviderApiPath } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/api-path';
import { getByokPrivateProviderBaseUrls } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  PRIVATE_PROVIDER_API_KINDS,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_TYPES,
  PRIVATE_PROVIDER_TYPE_SPECS,
  VERTEX_MISTRAL_GLOBAL_LOCATION_HINT,
  hasVertexMistralInGlobalLocation,
  type ProviderFieldVisibility,
} from '@/lib/byok/private-provider-kind';
import { ApiKindCheckboxes, FieldHint, FieldWarning, OptionSelect } from './fields';

const API_PATHS = {
  chat_completions: '/chat/completions',
  messages: '/messages',
  responses: '/responses',
} as const satisfies Record<CustomLlmApiKind, string>;

const TYPE_OPTIONS = PRIVATE_PROVIDER_TYPES.map(value => ({
  value,
  label: PRIVATE_PROVIDER_TYPE_SPECS[value].label,
}));

function baseUrlPlaceholder(type: ByokPrivateProviderType): string {
  if (type === 'azure') return 'https://my-resource.openai.azure.com/openai/v1';
  return PRIVATE_PROVIDER_TYPE_SPECS[type].defaultBaseUrl ?? 'https://api.example.com/v1';
}

/** The APIs requests to the base URL use, in a stable order. */
function baseUrlApiKinds(form: PrivateProviderForm): CustomLlmApiKind[] {
  switch (form.type) {
    case 'anthropic-compatible':
      return ['messages'];
    case 'mistral':
      return ['chat_completions'];
    default:
      return PRIVATE_PROVIDER_API_KINDS.filter(apiKind => form.api_kinds.includes(apiKind));
  }
}

function BaseUrlHint({ form }: { form: PrivateProviderForm }) {
  if (form.type === 'custom' && form.disable_url_suffix) {
    return <FieldHint>Requests go to this URL as it is.</FieldHint>;
  }
  const baseUrl = form.base_url.trim();
  const [first, ...others] = baseUrlApiKinds(form).map(apiKind => API_PATHS[apiKind]);
  const queryNote =
    form.type === 'azure' ? ' A query such as ?api-version=… stays after the API path.' : '';
  if (baseUrl === '' || first === undefined) {
    return <FieldHint>The API root, without a trailing slash.{queryNote}</FieldHint>;
  }
  return (
    <FieldHint className="break-all">
      Requests go to <code>{appendByokPrivateProviderApiPath(baseUrl, first)}</code>
      {others.length > 0 ? <> and {others.join(', ')}</> : null}.{queryNote}
    </FieldHint>
  );
}

/** The hosts a Bedrock region or Vertex AI location sends requests to, for the hint. */
function connectionHosts(connection: ByokPrivateProviderConnection): string[] {
  const hosts = getByokPrivateProviderBaseUrls(connection).flatMap(url => {
    try {
      return [new URL(url).host];
    } catch {
      return [];
    }
  });
  return [...new Set(hosts)];
}

function HostsHint({ hosts, fallback }: { hosts: string[]; fallback: string }) {
  if (hosts.length === 0) return <FieldHint>{fallback}</FieldHint>;
  return (
    <FieldHint className="break-all">
      Requests go to{' '}
      {hosts.map((host, index) => (
        <span key={host}>
          {index > 0 ? ' and ' : null}
          <code>{host}</code>
        </span>
      ))}
      .
    </FieldHint>
  );
}

export function ConnectionFields({
  form,
  visible,
  onTypeChange,
  onChange,
  onApiKindsChange,
}: {
  form: PrivateProviderForm;
  visible: ProviderFieldVisibility;
  onTypeChange: (type: ByokPrivateProviderType) => void;
  onChange: (update: Partial<PrivateProviderForm>) => void;
  onApiKindsChange: (apiKinds: PrivateProviderForm['api_kinds']) => void;
}) {
  const region = form.region.trim();
  const project = form.project.trim();
  const location = form.location.trim();
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="private-provider-type">Provider type</Label>
          <OptionSelect
            id="private-provider-type"
            value={form.type}
            options={TYPE_OPTIONS}
            onChange={onTypeChange}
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
      {visible.baseUrl ? (
        <div className="space-y-2">
          <Label htmlFor="private-provider-base-url">
            {form.type === 'custom' && form.disable_url_suffix ? 'Request URL' : 'Base URL'}
          </Label>
          <Input
            id="private-provider-base-url"
            value={form.base_url}
            onChange={e => onChange({ base_url: e.target.value })}
            placeholder={baseUrlPlaceholder(form.type)}
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            className="font-mono text-xs"
          />
          <BaseUrlHint form={form} />
        </div>
      ) : null}
      {visible.region ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="private-provider-region">AWS region</Label>
            <Input
              id="private-provider-region"
              value={form.region}
              onChange={e => onChange({ region: e.target.value })}
              placeholder="us-east-1"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div className="sm:col-span-2">
            <HostsHint
              hosts={
                region
                  ? connectionHosts({ type: 'bedrock', credentials_type: 'aws_bedrock', region })
                  : []
              }
              fallback="Requests go to the Bedrock runtime and mantle endpoints in this region."
            />
          </div>
        </div>
      ) : null}
      {visible.vertexLocation ? (
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="private-provider-project">Google Cloud project</Label>
            <Input
              id="private-provider-project"
              value={form.project}
              onChange={e => onChange({ project: e.target.value })}
              placeholder="my-project"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="private-provider-location">Location</Label>
            <Input
              id="private-provider-location"
              value={form.location}
              onChange={e => onChange({ location: e.target.value })}
              placeholder="global"
              autoComplete="off"
              spellCheck={false}
              className="font-mono text-xs"
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <HostsHint
              hosts={
                project && location
                  ? connectionHosts({
                      type: 'vertex',
                      credentials_type: 'service_account',
                      project,
                      location,
                    })
                  : []
              }
              fallback="The location is global or a region such as us-central1."
            />
            {hasVertexMistralInGlobalLocation(form) ? (
              <FieldWarning>{VERTEX_MISTRAL_GLOBAL_LOCATION_HINT}</FieldWarning>
            ) : null}
          </div>
        </div>
      ) : null}
      {visible.apiKinds ? (
        <div className="space-y-2">
          <span className="text-sm font-medium">Supported APIs</span>
          <ApiKindCheckboxes
            idPrefix="private-provider-api-kind"
            options={visible.apiKinds}
            value={form.api_kinds}
            onChange={onApiKindsChange}
          />
          {form.type === 'custom' && form.disable_url_suffix && form.api_kinds.length !== 1 ? (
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
