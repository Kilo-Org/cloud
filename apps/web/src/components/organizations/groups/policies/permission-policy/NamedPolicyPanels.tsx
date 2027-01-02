import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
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
import { PermissionPolicySupportNotice } from './PermissionPolicySupportNotice';

type ClientConfiguration = Extract<
  NamedPolicyEditorValue,
  { kind: 'client_configuration' }
>['document'];

const EMPTY_POLICY_ID = '00000000-0000-0000-0000-000000000000';

function isNotFoundError(error: unknown) {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as {
    code?: unknown;
    data?: { code?: unknown };
    shape?: { data?: { code?: unknown } };
  };
  return (
    candidate.code === 'NOT_FOUND' ||
    candidate.data?.code === 'NOT_FOUND' ||
    candidate.shape?.data?.code === 'NOT_FOUND'
  );
}

function incompatiblePolicyMessage(schemaVersion: number, activeSchemaVersion: number) {
  return schemaVersion === activeSchemaVersion
    ? `This schema ${schemaVersion} policy cannot be edited because its document is invalid.`
    : `This schema ${schemaVersion} policy cannot be edited while schema ${activeSchemaVersion} is active.`;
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
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const isEdit = policyId !== null;
  const list = useQuery({
    ...api.list.queryOptions({ organizationId }),
    enabled: !isEdit,
  });
  const selected = useQuery({
    ...api.get.queryOptions({ organizationId, policyId: policyId ?? EMPTY_POLICY_ID }),
    enabled: isEdit,
  });
  const queryClient = useQueryClient();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: api.pathKey() });
  };
  const create = useMutation(api.create.mutationOptions({ onSuccess: invalidate }));
  const update = useMutation(api.update.mutationOptions({ onSuccess: invalidate }));

  if (isEdit) {
    if (selected.isError) {
      return (
        <p role="alert" className="type-body text-muted-foreground p-5">
          {isNotFoundError(selected.error) ? 'Policy not found.' : 'Unable to load policy.'}
        </p>
      );
    }
    if (!selected.data) {
      return (
        <p role="status" className="type-body text-muted-foreground p-5">
          Loading policy...
        </p>
      );
    }
    const response = selected.data;
    const policy = response.policy;
    const existing =
      policy.compatible && policy.schema_version === response.activeSchemaVersion
        ? policy
        : undefined;
    if (!existing) {
      return (
        <p role="alert" className="type-body text-muted-foreground p-5">
          {incompatiblePolicyMessage(policy.schema_version, response.activeSchemaVersion)}
        </p>
      );
    }
    return (
      <NamedPolicyEditorForm
        policy={existing}
        basePolicyRevision={response.policyRevision}
        showSupportNotice={response.managed === true}
        storedOrganizationLock={existing.restrict_to_organization === true}
        organizationLocksEnabled={response.organizationLocksEnabled === true}
        readOnly={!response.writesEnabled}
        busy={create.isPending || update.isPending}
        submitLabel="Save changes"
        onSubmit={async (
          { kind: _kind, schema_version: _schemaVersion, ...policy },
          expectedPolicyRevision
        ) => {
          await update.mutateAsync({
            organizationId,
            policyId: existing.id,
            ...policy,
            expectedPolicyRevision,
          });
          toast.success('Policy saved.');
          onClose();
        }}
        onClose={onClose}
      />
    );
  }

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
      showSupportNotice={list.data.managed === true}
      storedOrganizationLock={false}
      organizationLocksEnabled={list.data.organizationLocksEnabled === true}
      readOnly={!list.data.writesEnabled}
      selectNameOnOpen
      busy={create.isPending || update.isPending}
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

export function NamedPolicyDraftEditorPanel({
  organizationId,
  policyId,
  policy,
  onApply,
  onClose,
}: {
  organizationId: string;
  policyId: string;
  policy?: NamedPolicyEditorValue & { id: string; expectedPolicyRevision?: number };
  onApply: (policy: NamedPolicyEditorValue, expectedPolicyRevision?: number) => void;
  onClose: () => void;
}) {
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const hasDraft = policy !== undefined;
  const list = useQuery({
    ...api.list.queryOptions({ organizationId }),
    enabled: hasDraft,
    refetchOnMount: false,
  });
  const fetched = useQuery({
    ...api.get.queryOptions({ organizationId, policyId }),
    enabled: !hasDraft,
  });

  if (policy !== undefined) {
    if (list.isError) {
      return (
        <p role="alert" className="type-body text-muted-foreground p-5">
          Unable to load policy.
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
    const response = list.data;
    const storedOrganizationLock =
      response.policies.find(saved => saved.id === policyId)?.restrict_to_organization === true;
    return (
      <NamedPolicyEditorForm
        policy={policy}
        basePolicyRevision={policy.expectedPolicyRevision}
        showSupportNotice={response.managed === true}
        storedOrganizationLock={storedOrganizationLock}
        organizationLocksEnabled={response.organizationLocksEnabled === true}
        readOnly={!response.writesEnabled}
        submitLabel="Apply"
        onSubmit={(edited, expectedPolicyRevision) => {
          onApply(edited, expectedPolicyRevision);
          onClose();
        }}
        onClose={onClose}
      />
    );
  }

  if (fetched.isError) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        {isNotFoundError(fetched.error) ? 'Policy not found.' : 'Unable to load policy.'}
      </p>
    );
  }
  if (!fetched.data) {
    return (
      <p role="status" className="type-body text-muted-foreground p-5">
        Loading policy...
      </p>
    );
  }

  const { policy: fetchedPolicy, activeSchemaVersion } = fetched.data;
  if (!fetchedPolicy.compatible || fetchedPolicy.schema_version !== activeSchemaVersion) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        {incompatiblePolicyMessage(fetchedPolicy.schema_version, activeSchemaVersion)}
      </p>
    );
  }

  return (
    <NamedPolicyEditorForm
      policy={fetchedPolicy}
      basePolicyRevision={fetched.data.policyRevision}
      showSupportNotice={fetched.data.managed === true}
      storedOrganizationLock={fetchedPolicy.restrict_to_organization === true}
      organizationLocksEnabled={fetched.data.organizationLocksEnabled === true}
      readOnly={!fetched.data.writesEnabled}
      submitLabel="Apply"
      onSubmit={(edited, expectedPolicyRevision) => {
        onApply(edited, expectedPolicyRevision);
        onClose();
      }}
      onClose={onClose}
    />
  );
}

function NamedPolicyEditorForm({
  policy,
  basePolicyRevision,
  showSupportNotice,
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
  basePolicyRevision?: number;
  showSupportNotice: boolean;
  storedOrganizationLock: boolean;
  organizationLocksEnabled: boolean;
  readOnly?: boolean;
  selectNameOnOpen?: boolean;
  busy?: boolean;
  submitLabel: string;
  onSubmit: (
    policy: NamedPolicyEditorValue,
    expectedPolicyRevision?: number
  ) => void | Promise<void>;
  onClose: () => void;
}) {
  const kind = policy.kind;
  const disabled = readOnly || busy;
  const lockFieldId = useId();
  const [expectedPolicyRevision] = useState(basePolicyRevision);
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
        await onSubmit(
          { kind, name: trimmedName, schema_version: 2, document: parsed.value },
          expectedPolicyRevision
        );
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
        await onSubmit({ ...next, schema_version: 2 }, expectedPolicyRevision);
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
        {showSupportNotice && <PermissionPolicySupportNotice />}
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
