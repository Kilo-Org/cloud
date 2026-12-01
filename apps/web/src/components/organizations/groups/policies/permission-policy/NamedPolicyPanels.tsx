import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { useTRPC } from '@/lib/trpc/utils';
import { NamedPolicyDocumentSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';
import { parsePlainJsonDocument } from './permission-policy-json';
import {
  clientConfigurationFields,
  newNamedPolicy,
  type NamedPolicyEditorValue,
  type NamedPolicyKind,
} from './named-policy-ui';

type ClientConfiguration = Extract<
  NamedPolicyEditorValue,
  { kind: 'client_configuration' }
>['document'];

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
  const list = useQuery(api.list.queryOptions({ organizationId }));
  const queryClient = useQueryClient();
  const invalidate = () => queryClient.invalidateQueries({ queryKey: api.pathKey() });
  const create = useMutation(api.create.mutationOptions({ onSuccess: invalidate }));
  const update = useMutation(api.update.mutationOptions({ onSuccess: invalidate }));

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
  const existing = policyId ? list.data.policies.find(policy => policy.id === policyId) : undefined;
  if (policyId && !existing) {
    return (
      <p role="alert" className="type-body text-muted-foreground p-5">
        Policy not found.
      </p>
    );
  }

  return (
    <NamedPolicyEditorForm
      policy={existing ?? newNamedPolicy(defaultKind, list.data.policies)}
      selectNameOnOpen={!existing}
      busy={create.isPending || update.isPending}
      submitLabel={existing ? 'Save changes' : 'Create policy'}
      onSubmit={async policy => {
        if (existing) {
          await update.mutateAsync({
            organizationId,
            policyId: existing.id,
            name: policy.name,
            document: policy.document,
          });
        } else {
          await create.mutateAsync({ organizationId, ...policy });
        }
        toast.success('Policy saved.');
        onClose();
      }}
      onClose={onClose}
    />
  );
}

export function NamedPolicyEditorForm({
  policy,
  selectNameOnOpen = false,
  busy = false,
  submitLabel,
  onSubmit,
  onClose,
}: {
  policy: NamedPolicyEditorValue;
  selectNameOnOpen?: boolean;
  busy?: boolean;
  submitLabel: string;
  onSubmit: (policy: NamedPolicyEditorValue) => void | Promise<void>;
  onClose: () => void;
}) {
  const kind = policy.kind;
  const [name, setName] = useState(policy.name);
  const [text, setText] = useState(() =>
    JSON.stringify(policy.kind === 'agent_permissions' ? policy.document : {}, null, 2)
  );
  const [clientConfiguration, setClientConfiguration] = useState<ClientConfiguration>(
    policy.kind === 'client_configuration' ? policy.document : {}
  );
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // The drawer layer focuses itself on mount (parent effect runs after this
    // one), so defer a frame to keep the name selected and focused.
    const frame = requestAnimationFrame(() => {
      const input = nameInputRef.current;
      if (!input) return;
      input.focus();
      if (selectNameOnOpen) input.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [selectNameOnOpen]);

  async function save() {
    setError(null);
    let document: unknown;
    if (kind === 'agent_permissions') {
      const parsed = parsePlainJsonDocument(text);
      if (!parsed.ok) {
        setError(parsed.error);
        return;
      }
      document = parsed.value;
    } else {
      document = Object.fromEntries(
        clientConfigurationFields
          .filter(field => clientConfiguration[field.key])
          .map(field => [field.key, true])
      );
    }
    const validated = NamedPolicyDocumentSchema.safeParse({ kind, document });
    if (!validated.success) {
      const issue = validated.error.issues[0];
      setError(`${issue.path.join('.') || 'document'}: ${issue.message}`);
      return;
    }
    try {
      await onSubmit({ ...validated.data, name: name.trim() });
    } catch (mutationError) {
      setError(
        mutationError instanceof Error ? mutationError.message : 'Could not save the policy.'
      );
    }
  }

  return (
    <div className="grid gap-4 p-5">
      <div className="grid gap-1.5">
        <Label htmlFor="named-policy-name">Name</Label>
        <Input
          ref={nameInputRef}
          id="named-policy-name"
          value={name}
          maxLength={80}
          disabled={busy}
          onChange={event => setName(event.target.value)}
        />
      </div>
      {kind === 'agent_permissions' ? (
        <div className="grid gap-1.5">
          <Label htmlFor="named-policy-json">Policy JSON</Label>
          <Textarea
            id="named-policy-json"
            spellCheck={false}
            rows={14}
            className="font-mono"
            value={text}
            disabled={busy}
            onChange={event => setText(event.target.value)}
          />
          <p className="type-label text-muted-foreground">
            Use plain JSON. Top-level rules apply to every OS. Use <code>by_os</code> to add
            OS-specific rules. Do not include the policy name or kind here.
          </p>
        </div>
      ) : (
        <fieldset className="grid gap-3">
          <legend className="type-label mb-1 font-medium">Client configuration</legend>
          {clientConfigurationFields.map(field => (
            <label key={field.key} className="flex items-start gap-3">
              <Checkbox
                className="mt-0.5"
                checked={clientConfiguration[field.key] === true}
                disabled={busy}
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
        </fieldset>
      )}
      {error && (
        <p role="alert" className="type-label text-status-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || !name.trim()} onClick={() => void save()}>
          {submitLabel}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
