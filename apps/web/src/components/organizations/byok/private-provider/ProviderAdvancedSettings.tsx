'use client';

import type { ReactNode } from 'react';
import { ByokPrivateProviderReasoningFormatSchema } from '@kilocode/db/schema-types';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import {
  PRIVATE_PROVIDER_REASONING_FORMAT_LABELS,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import { getClientApiKinds, type ProviderFieldVisibility } from '@/lib/byok/private-provider-kind';
import { API_KIND_LABELS } from '@/lib/api-kind-labels';
import {
  AdvancedSection,
  CodeTextarea,
  EffortMapEditor,
  EXTRA_BODY_PLACEHOLDER,
  FieldHint,
  HeaderRowsEditor,
  OptionSelect,
  REMOVE_FROM_BODY_PLACEHOLDER,
} from './fields';

const REASONING_FORMAT_OPTIONS = ByokPrivateProviderReasoningFormatSchema.options.map(value => ({
  value,
  label: PRIVATE_PROVIDER_REASONING_FORMAT_LABELS[value],
}));

function CheckboxField({
  id,
  label,
  checked,
  hint,
  onChange,
}: {
  id: string;
  label: string;
  checked: boolean;
  hint: ReactNode;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="flex items-center gap-2 text-sm">
        <Checkbox id={id} checked={checked} onCheckedChange={onChange} />
        {label}
      </label>
      <FieldHint className="pl-6">{hint}</FieldHint>
    </div>
  );
}

/** The private provider settings most upstreams do not need, collapsed until one is set. */
export function ProviderAdvancedSettings({
  form,
  visible,
  setCount,
  onChange,
}: {
  form: PrivateProviderForm;
  visible: ProviderFieldVisibility;
  setCount: number;
  onChange: (update: Partial<PrivateProviderForm>) => void;
}) {
  return (
    <AdvancedSection
      setCount={setCount}
      description="Every model uses these settings; a model can replace its request options."
    >
      {visible.clientApi || visible.reasoningFormat ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {visible.clientApi ? (
            <div className="space-y-2">
              <Label htmlFor="private-provider-client-api">Preferred client API</Label>
              <OptionSelect
                id="private-provider-client-api"
                value={form.client_api}
                options={getClientApiKinds(form.api_kinds).map(value => ({
                  value,
                  label: API_KIND_LABELS[value],
                }))}
                onChange={client_api => onChange({ client_api })}
              />
              <FieldHint>The API Kilo clients call these models with.</FieldHint>
            </div>
          ) : null}
          {visible.reasoningFormat ? (
            <div className="space-y-2">
              <Label htmlFor="private-provider-reasoning-format">Reasoning format</Label>
              <OptionSelect
                id="private-provider-reasoning-format"
                value={form.reasoning_format}
                options={REASONING_FORMAT_OPTIONS}
                onChange={reasoning_format => onChange({ reasoning_format })}
              />
              <FieldHint>
                How Chat Completions responses carry reasoning. Mistral thinking chunks only apply
                to models marked as reasoning.
              </FieldHint>
            </div>
          ) : null}
        </div>
      ) : null}
      {visible.promptCacheKey ? (
        <CheckboxField
          id="private-provider-prompt-cache-key"
          label="Send prompt cache key"
          checked={form.send_prompt_cache_key}
          onChange={send_prompt_cache_key => onChange({ send_prompt_cache_key })}
          hint={
            <>
              Sends <code>prompt_cache_key</code> so the provider can reuse cached prompts. Leave it
              off if the provider rejects unknown fields.
            </>
          }
        />
      ) : null}
      {visible.maxCompletionTokens ? (
        <CheckboxField
          id="private-provider-max-completion-tokens"
          label="Send max_completion_tokens instead of max_tokens"
          checked={form.send_max_completion_tokens}
          onChange={send_max_completion_tokens => onChange({ send_max_completion_tokens })}
          hint={
            <>
              For Chat Completions requests. OpenAI&apos;s and Azure&apos;s reasoning models reject{' '}
              <code>max_tokens</code>.
            </>
          }
        />
      ) : null}
      {visible.fullRequestUrl ? (
        <CheckboxField
          id="private-provider-disable-url-suffix"
          label="Use the base URL as the full request URL"
          checked={form.disable_url_suffix}
          onChange={disable_url_suffix => onChange({ disable_url_suffix })}
          hint={
            <>
              For upstreams that serve their one API at a fixed URL rather than under an API root.
              Needs exactly one supported API.
            </>
          }
        />
      ) : null}
      <div className="space-y-2">
        <span className="text-sm font-medium">Extra headers</span>
        <HeaderRowsEditor
          idPrefix="private-provider-header"
          rows={form.extra_headers}
          names={visible.extraHeaderNames}
          onChange={extra_headers => onChange({ extra_headers })}
        />
        <FieldHint>Only non-secret headers. Put keys in the credentials.</FieldHint>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="private-provider-extra-body">Extra body fields</Label>
          <CodeTextarea
            id="private-provider-extra-body"
            value={form.extra_body}
            placeholder={EXTRA_BODY_PLACEHOLDER}
            rows={4}
            onChange={extra_body => onChange({ extra_body })}
          />
          <FieldHint>A JSON object added to every request body.</FieldHint>
        </div>
        <div className="space-y-2">
          <Label htmlFor="private-provider-remove-from-body">Remove from body</Label>
          <CodeTextarea
            id="private-provider-remove-from-body"
            value={form.remove_from_body}
            placeholder={REMOVE_FROM_BODY_PLACEHOLDER}
            rows={4}
            onChange={remove_from_body => onChange({ remove_from_body })}
          />
          <FieldHint>One path per line; * matches any key or item.</FieldHint>
        </div>
      </div>
      {visible.reasoningEffortMap ? (
        <div className="space-y-2">
          <span className="text-sm font-medium">Reasoning effort map</span>
          <EffortMapEditor
            rows={form.reasoning_effort_map}
            onChange={reasoning_effort_map => onChange({ reasoning_effort_map })}
          />
          <FieldHint>Replaces efforts the provider rejects, for example xhigh → high.</FieldHint>
        </div>
      ) : null}
    </AdvancedSection>
  );
}
