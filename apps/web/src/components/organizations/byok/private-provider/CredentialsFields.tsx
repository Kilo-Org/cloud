'use client';

import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  PRIVATE_PROVIDER_CREDENTIALS_TYPE_LABELS,
  type ByokPrivateProviderCredentialsType,
  type PrivateProviderCredentialsForm,
} from '@/lib/byok/private-provider-form';
import { FieldHint, InheritableSelect, SecretInput } from './fields';

export function CredentialsTypeSelect({
  types,
  value,
  onChange,
}: {
  types: readonly ByokPrivateProviderCredentialsType[];
  value: ByokPrivateProviderCredentialsType;
  onChange: (type: ByokPrivateProviderCredentialsType) => void;
}) {
  return (
    <div className="space-y-2">
      <Label htmlFor="private-provider-credentials-type">Authentication</Label>
      <InheritableSelect
        id="private-provider-credentials-type"
        value={value}
        options={types.map(type => ({
          value: type,
          label: PRIVATE_PROVIDER_CREDENTIALS_TYPE_LABELS[type],
        }))}
        onChange={type => type && onChange(type)}
      />
    </div>
  );
}

/** The secret fields of a credentials type. */
export function CredentialsFields({
  value,
  onChange,
  typeSelect,
  notice,
  onKeepSaved,
}: {
  value: PrivateProviderCredentialsForm;
  onChange: (update: Partial<PrivateProviderCredentialsForm>) => void;
  /** The type select, when it is a basic setting. */
  typeSelect?: ReactNode;
  /** Why the credentials must be entered again, when they must. */
  notice?: ReactNode;
  /** Goes back to the saved credentials; absent when they cannot be kept. */
  onKeepSaved?: () => void;
}) {
  return (
    <fieldset className="space-y-3">
      <legend className="type-label mb-2">Credentials</legend>
      {notice}
      {typeSelect}
      {value.type === 'api_key' || value.type === 'x-api-key' ? (
        <div className="space-y-2">
          <Label htmlFor="private-provider-api-key">API key</Label>
          <SecretInput
            id="private-provider-api-key"
            value={value.api_key}
            onChange={api_key => onChange({ api_key })}
            placeholder="Enter API key"
          />
        </div>
      ) : null}
      {value.type === 'aws_bedrock' ? (
        <div className="grid gap-3 sm:grid-cols-[10rem_minmax(0,1fr)_minmax(0,1fr)]">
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
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldHint>
          {value.type === 'service_account' ? 'Paste the key file JSON. ' : ''}
          Credentials are encrypted and cannot be viewed after saving.
        </FieldHint>
        {onKeepSaved ? (
          <Button type="button" variant="ghost" size="sm" onClick={onKeepSaved}>
            Keep saved credentials
          </Button>
        ) : null}
      </div>
    </fieldset>
  );
}

export function SavedCredentials({ onReplace }: { onReplace: () => void }) {
  return (
    <fieldset className="space-y-3">
      <legend className="type-label mb-2">Credentials</legend>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground text-sm">Saved credentials are kept.</p>
        <Button type="button" variant="outline" size="sm" onClick={onReplace}>
          Replace credentials
        </Button>
      </div>
    </fieldset>
  );
}
