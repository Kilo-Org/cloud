import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { NamedPolicyV2Document } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useTRPC } from '@/lib/trpc/utils';
import {
  AgentPermissionsEditor,
  validatePermissionDraft,
  type PermissionDraft,
} from './AgentPermissionsEditor';
import {
  clientConfigurationFields,
  newNamedPolicy,
  organizationLockChange,
  organizationLockField,
  type NamedPolicyEditorValue,
  type NamedPolicyKind,
} from './named-policy-ui';

type ClientConfiguration = Extract<
  NamedPolicyEditorValue,
  { kind: 'client_configuration' }
>['document'];

function toEditorValue(policy: {
  kind: NamedPolicyKind;
  name: string;
  document: NamedPolicyV2Document['document'];
}): NamedPolicyEditorValue {
  return {
    kind: policy.kind,
    name: policy.name,
    schema_version: 2,
    document: policy.document,
  } as NamedPolicyEditorValue;
}

function InvalidNamedPolicyMessage({
  policy,
  activeSchemaVersion,
}: {
  policy: { schema_version: number; compatible: false };
  activeSchemaVersion: number;
}) {
  return (
    <p role="alert" className="type-body text-muted-foreground p-5">
      {policy.schema_version === activeSchemaVersion
        ? `This schema ${policy.schema_version} policy cannot be edited because its document is invalid.`
        : `This schema ${policy.schema_version} policy cannot be edited while schema ${activeSchemaVersion} is active.`}
    </p>
  );
}

export function NamedPolicyEditorPanel({
  organizationId,
  policyId,
  defaultKind,
  onClose,
}: {
  organizationId: string;
  policyId: string | null;
  defaultKind: NamedPolicyKind;
  onClose: () => void;
}) {
  return policyId === null ? (
    <NewNamedPolicyEditorPanel
      organizationId={organizationId}
      defaultKind={defaultKind}
      onClose={onClose}
    />
  ) : (
    <ExistingNamedPolicyEditorPanel
      organizationId={organizationId}
      policyId={policyId}
      onClose={onClose}
    />
  );
}

function NewNamedPolicyEditorPanel({
  organizationId,
  defaultKind,
  onClose,
}: {
  organizationId: string;
  defaultKind: NamedPolicyKind;
  onClose: () => void;
}) {
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const list = useQuery(api.list.queryOptions({ organizationId }));
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: api.pathKey() });
  const create = useMutation(api.create.mutationOptions({ onSuccess: invalidate }));

  if (list.isError) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        Unable to load policies.
      </p>
    );
  }
  if (!list.data) {
    return (
      <p role="status" className="type-body text-muted-foreground p-5">
        Loading policy...
      </p>
    );
  }

  return (
    <NamedPolicyEditorForm
      policy={newNamedPolicy(defaultKind, list.data.policies)}
      storedOrganizationLock={false}
      organizationLocksEnabled={list.data.organizationLocksEnabled === true}
      readOnly={!list.data.writesEnabled}
      selectNameOnOpen
      busy={create.isPending}
      submitLabel="Create policy"
      onSubmit={async ({ kind, schema_version: _schemaVersion, ...policy }) => {
        await create.mutateAsync({ organizationId, kind, ...policy });
        toast.success('Policy saved.');
        onClose();
      }}
      onClose={onClose}
    />
  );
}

function ExistingNamedPolicyEditorPanel({
  organizationId,
  policyId,
  onClose,
}: {
  organizationId: string;
  policyId: string;
  onClose: () => void;
}) {
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const query = useQuery(api.get.queryOptions({ organizationId, policyId }));
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: api.pathKey() });
  const update = useMutation(api.update.mutationOptions({ onSuccess: invalidate }));

  if (query.isError) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        Unable to load policies.
      </p>
    );
  }
  if (!query.data) {
    return (
      <p role="status" className="type-body text-muted-foreground p-5">
        Loading policy...
      </p>
    );
  }
  const { policy } = query.data;
  if (!policy) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        Policy not found.
      </p>
    );
  }
  if (!policy.compatible) {
    return (
      <InvalidNamedPolicyMessage
        policy={policy}
        activeSchemaVersion={query.data.activeSchemaVersion}
      />
    );
  }

  return (
    <NamedPolicyEditorForm
      policy={toEditorValue(policy)}
      storedOrganizationLock={policy.restrict_to_organization === true}
      organizationLocksEnabled={query.data.organizationLocksEnabled === true}
      readOnly={!query.data.writesEnabled}
      busy={update.isPending}
      submitLabel="Save changes"
      onSubmit={async ({ kind: _kind, schema_version: _schemaVersion, ...edited }) => {
        await update.mutateAsync({ organizationId, policyId, ...edited });
        toast.success('Policy saved.');
        onClose();
      }}
      onClose={onClose}
    />
  );
}

export function NamedPolicyDraftEditorPanel({
  organizationId,
  policyId,
  policy: localPolicy,
  storedOrganizationLock,
  organizationLocksEnabled,
  writesEnabled,
  onApply,
  onClose,
}: {
  organizationId: string;
  policyId: string;
  policy?: NamedPolicyEditorValue;
  storedOrganizationLock: boolean;
  organizationLocksEnabled: boolean;
  writesEnabled: boolean;
  onApply: (policy: NamedPolicyEditorValue) => void;
  onClose: () => void;
}) {
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const query = useQuery({
    ...api.get.queryOptions({ organizationId, policyId }),
    enabled: localPolicy === undefined,
  });

  let editor: {
    policy: NamedPolicyEditorValue;
    storedOrganizationLock: boolean;
    organizationLocksEnabled: boolean;
    writesEnabled: boolean;
  };
  if (localPolicy) {
    editor = {
      policy: localPolicy,
      storedOrganizationLock,
      organizationLocksEnabled,
      writesEnabled,
    };
  } else {
    if (query.isError) {
      return (
        <p role="alert" className="type-body text-muted-foreground p-5">
          Unable to load policies.
        </p>
      );
    }
    if (!query.data) {
      return (
        <p role="status" className="type-body text-muted-foreground p-5">
          Loading policy...
        </p>
      );
    }
    const { policy } = query.data;
    if (!policy) {
      return (
        <p role="alert" className="type-body text-muted-foreground p-5">
          Policy not found.
        </p>
      );
    }
    if (!policy.compatible) {
      return (
        <InvalidNamedPolicyMessage
          policy={policy}
          activeSchemaVersion={query.data.activeSchemaVersion}
        />
      );
    }
    editor = {
      policy: toEditorValue(policy),
      storedOrganizationLock: policy.restrict_to_organization === true,
      organizationLocksEnabled: query.data.organizationLocksEnabled === true,
      writesEnabled: query.data.writesEnabled,
    };
  }

  return (
    <NamedPolicyEditorForm
      policy={editor.policy}
      storedOrganizationLock={editor.storedOrganizationLock}
      organizationLocksEnabled={editor.organizationLocksEnabled}
      readOnly={!editor.writesEnabled}
      submitLabel="Apply"
      onSubmit={edited => {
        onApply(edited);
        onClose();
      }}
      onClose={onClose}
    />
  );
}

function NamedPolicyEditorForm({
  policy,
  storedOrganizationLock,
  organizationLocksEnabled,
  readOnly = false,
  selectNameOnOpen = false,
  busy = false,
  submitLabel,
  onSubmit,
  onClose,
}: {
  policy: NamedPolicyEditorValue;
  storedOrganizationLock: boolean;
  organizationLocksEnabled: boolean;
  readOnly?: boolean;
  selectNameOnOpen?: boolean;
  busy?: boolean;
  submitLabel: string;
  onSubmit: (policy: NamedPolicyEditorValue) => void | Promise<void>;
  onClose: () => void;
}) {
  const kind = policy.kind;
  const disabled = readOnly || busy;
  const lockFieldId = useId();
  const [name, setName] = useState(policy.name);
  const [permissionsDraft, setPermissionsDraft] = useState<PermissionDraft>(() => {
    return {
      schemaVersion: 2,
      view: 'rules',
      document: policy.kind === 'agent_permissions' ? policy.document : {},
    };
  });
  const [clientConfiguration, setClientConfiguration] = useState<ClientConfiguration>(
    policy.kind === 'client_configuration' ? policy.document : {}
  );
  const [restrictToOrganization, setRestrictToOrganization] = useState(
    policy.restrictToOrganization
  );
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // The drawer layer focuses itself on mount (parent effect runs after this
    // one), so defer a frame to keep the name selected and focused.
    const frame = requestAnimationFrame(() => {
      const input = nameInputRef.current;
      if (!input || input.disabled) return;
      input.focus();
      if (selectNameOnOpen) input.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [selectNameOnOpen]);

  async function save() {
    if (disabled) return;
    setError(null);
    const trimmedName = name.trim();
    try {
      if (kind === 'agent_permissions') {
        const parsed = validatePermissionDraft(permissionsDraft);
        if (!parsed.ok) {
          setError(parsed.error);
          return;
        }
        await onSubmit({ kind, name: trimmedName, schema_version: 2, document: parsed.value });
      } else {
        const document = Object.fromEntries(
          clientConfigurationFields
            .filter(field => clientConfiguration[field.key])
            .map(field => [field.key, true])
        );
        const next = {
          kind,
          name: trimmedName,
          document,
          ...organizationLockChange(organizationLocksEnabled, restrictToOrganization),
        };
        await onSubmit({ ...next, schema_version: 2 });
      }
    } catch (mutationError) {
      setError(
        mutationError instanceof Error ? mutationError.message : 'Could not save the policy.'
      );
    }
  }

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-1 flex-col gap-4 p-5">
        {readOnly && <p className="type-label text-muted-foreground">Read only.</p>}
        <div className="grid gap-1.5">
          <Label htmlFor="named-policy-name">Name</Label>
          <Input
            ref={nameInputRef}
            id="named-policy-name"
            value={name}
            maxLength={80}
            disabled={disabled}
            onChange={event => setName(event.target.value)}
          />
        </div>
        {kind === 'agent_permissions' ? (
          <AgentPermissionsEditor
            draft={permissionsDraft}
            busy={disabled}
            onChange={draft => {
              setPermissionsDraft(draft);
              setError(null);
            }}
          />
        ) : (
          <fieldset className="grid gap-3">
            <legend className="type-label mb-1 font-medium">Client configuration</legend>
            {clientConfigurationFields.map(field => (
              <label key={field.key} className="flex items-start gap-3">
                <Checkbox
                  className="mt-0.5"
                  checked={clientConfiguration[field.key] === true}
                  disabled={disabled}
                  onCheckedChange={checked =>
                    setClientConfiguration(current => ({ ...current, [field.key]: checked }))
                  }
                />
                <span className="grid gap-0.5">
                  <span className="type-body font-medium">{field.label}</span>
                  <span className="type-label text-muted-foreground">{field.description}</span>
                </span>
              </label>
            ))}
            {organizationLocksEnabled && (
              <label className="flex items-start gap-3">
                <Checkbox
                  className="mt-0.5 shrink-0"
                  aria-labelledby={`${lockFieldId}-label`}
                  aria-describedby={`${lockFieldId}-description`}
                  checked={restrictToOrganization ?? storedOrganizationLock}
                  disabled={disabled}
                  onCheckedChange={setRestrictToOrganization}
                />
                <span className="grid gap-0.5">
                  <span id={`${lockFieldId}-label`} className="type-body font-medium">
                    {organizationLockField.label}
                  </span>
                  <span
                    id={`${lockFieldId}-description`}
                    className="type-label text-muted-foreground"
                  >
                    {organizationLockField.description}
                  </span>
                </span>
              </label>
            )}
          </fieldset>
        )}
      </div>
      <div className="bg-surface-raised sticky bottom-0 grid gap-2 border-t px-5 py-3">
        {error && (
          <p role="alert" className="type-label text-status-destructive wrap-anywhere">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {readOnly ? 'Close' : 'Cancel'}
          </Button>
          {!readOnly && (
            <Button disabled={busy || !name.trim()} onClick={() => void save()}>
              {submitLabel}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
