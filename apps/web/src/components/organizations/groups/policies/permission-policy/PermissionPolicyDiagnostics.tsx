import { memo, useDeferredValue, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, Layers, Monitor, Search, ShieldCheck, type LucideIcon } from 'lucide-react';
import {
  PermissionPolicyExecutionOsSchema,
  type PermissionPolicyExecutionOs,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { useOrganizationWithMembers } from '@/app/api/organizations/hooks';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { useTRPC } from '@/lib/trpc/utils';
import {
  clientConfigurationFields,
  namedPolicyKindLabels,
  organizationLockField,
  type NamedPolicyKind,
} from './named-policy-ui';
import { permissionScopeLabels } from './permission-policy-json';
import { buildModelSearchIndex, filterModelSearchIndex } from './permission-policy-search';
import { PermissionPolicySupportNotice } from './PermissionPolicySupportNotice';

type ExecutionOsChoice = 'all' | PermissionPolicyExecutionOs;

const executionOsLabels = {
  all: permissionScopeLabels.all,
  linux: permissionScopeLabels.linux,
  macos: permissionScopeLabels.macos,
  windows: permissionScopeLabels.windows,
  other: 'Other',
} satisfies Record<ExecutionOsChoice, string>;

const executionOsOptions = (
  ['all', ...PermissionPolicyExecutionOsSchema.options] as ExecutionOsChoice[]
).map(value => ({ value, label: executionOsLabels[value] }));

function PolicySection({
  title,
  icon: Icon,
  children,
}: {
  title: string;
  icon: LucideIcon;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="grid min-w-0 gap-3 rounded-lg border bg-surface-raised p-4"
    >
      <h3 className="type-body flex items-center gap-2 font-medium">
        <Icon className="size-4 text-muted-foreground" aria-hidden />
        {title}
      </h3>
      {children}
    </section>
  );
}

type PolicySource = { id: string; name: string; kind: NamedPolicyKind };

function PolicySourceList({ label, policies }: { label: string; policies: PolicySource[] }) {
  return (
    <ul aria-label={label} className="grid gap-1.5">
      {policies.map(policy => (
        <li
          key={policy.id}
          className="flex items-center justify-between gap-3 rounded-md border bg-background px-3 py-2"
        >
          <span className="type-label min-w-0 font-medium break-words">{policy.name}</span>
          <Badge variant="outline">{namedPolicyKindLabels[policy.kind]}</Badge>
        </li>
      ))}
    </ul>
  );
}

const ModelAccessInspection = memo(function ModelAccessInspection({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) {
  const api = useTRPC().organizations.groups.adminPermissionPolicy;
  const modelsQuery = useQuery(
    api.modelAccess.queryOptions(
      { organizationId, userId },
      { trpc: { context: { skipBatch: true } } }
    )
  );
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const terms = useMemo(
    () => deferredSearch.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [deferredSearch]
  );
  const models = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const catalog = useMemo(() => buildModelSearchIndex(models), [models]);
  const matching = useMemo(
    () => filterModelSearchIndex(catalog, terms, models),
    [catalog, models, terms]
  );

  return (
    <PolicySection title="Model access" icon={Layers}>
      <p className="type-label text-muted-foreground">
        Policy decisions for the current model catalog. Credentials and runtime availability are not
        checked.
      </p>
      {modelsQuery.isError ? (
        <p role="alert" className="type-label text-status-destructive">
          {modelsQuery.error.message}
        </p>
      ) : modelsQuery.isPending ? (
        <p role="status" className="type-label text-muted-foreground">
          Loading models...
        </p>
      ) : (
        <>
          <label className="relative block">
            <span className="sr-only">Search models</span>
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              type="search"
              value={search}
              onChange={event => setSearch(event.target.value)}
              placeholder="Search by model name or ID..."
              className="pl-9"
            />
          </label>
          <p role="status" className="type-label text-muted-foreground">
            {matching.length} of {models.length} models shown
          </p>
          {matching.length ? (
            <ul
              aria-label="Catalog model decisions"
              className="max-h-56 overflow-y-auto rounded-md border"
            >
              {matching.map(model => (
                <li
                  key={model.id}
                  className="flex items-center justify-between gap-3 border-b px-3 py-2 last:border-b-0"
                >
                  <div className="min-w-0">
                    <p className="type-label font-medium break-words">{model.name}</p>
                    <code className="type-label text-muted-foreground break-all">{model.id}</code>
                  </div>
                  <Badge variant={model.allowed ? 'filled' : 'outline'}>
                    {model.allowed ? 'Allowed' : 'Blocked'}
                  </Badge>
                </li>
              ))}
            </ul>
          ) : (
            <p className="type-label text-muted-foreground">
              {terms.length ? 'No models match your search.' : 'No models in the catalog.'}
            </p>
          )}
        </>
      )}
    </PolicySection>
  );
});

export function PermissionPolicyDiagnostics({ organizationId }: { organizationId: string }) {
  const trpc = useTRPC();
  const [userId, setUserId] = useState('');
  const [os, setOs] = useState<ExecutionOsChoice>('all');
  const executionOs = os === 'all' ? undefined : os;
  const organization = useOrganizationWithMembers(organizationId);
  const members =
    organization.data?.members.flatMap(member =>
      member.status === 'active'
        ? [
            {
              value: member.id,
              label:
                member.name && member.name !== member.email
                  ? `${member.name} (${member.email})`
                  : member.email,
            },
          ]
        : []
    ) ?? [];
  const selectedMember = members.find(member => member.value === userId);
  const diagnostics = useQuery({
    ...trpc.organizations.groups.adminPermissionPolicy.diagnostics.queryOptions({
      organizationId,
      userId,
      executionOs,
    }),
    enabled: Boolean(selectedMember),
  });
  const inspection = diagnostics.data;
  const selectedExecutionOsLabel = executionOsLabels[os];
  const defaultPolicies = inspection?.sources.defaultPolicies ?? [];
  const groupSources = inspection?.sources.groups ?? [];
  const clientConfiguration = inspection?.response.managed
    ? inspection.response.policy.client_configuration
    : undefined;
  const clientConfigurationChecks = [
    ...clientConfigurationFields.map(field => ({
      ...field,
      checked: clientConfiguration?.[field.key] === true,
    })),
    ...(inspection?.organizationLocksEnabled === true
      ? [{ ...organizationLockField, checked: inspection.restrictsToOrganization }]
      : []),
  ];

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4 p-5">
      {inspection?.response.managed === true && <PermissionPolicySupportNotice />}
      <p className="type-body text-muted-foreground">
        Inspect the Cloud-resolved policy input to Core for a direct member. This is not a final
        runtime command decision: Cloud does not evaluate commands or predict what Core will allow.
        Local, MDM, sandbox and hard-agent restrictions are not represented here and can still ask
        or deny.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1.5">
          <span className="type-label font-medium">Member</span>
          <select
            aria-label="Member"
            value={userId}
            disabled={organization.isLoading || members.length === 0}
            onChange={event => setUserId(event.target.value)}
            className="border-input bg-background text-foreground h-9 w-full rounded-md border px-2 text-sm pointer-coarse:h-11"
          >
            <option value="" disabled>
              {organization.isLoading ? 'Loading members…' : 'Choose a direct member'}
            </option>
            {members.map(member => (
              <option key={member.value} value={member.value}>
                {member.label}
              </option>
            ))}
          </select>
        </label>
        <label className="grid min-w-0 gap-1.5">
          <span className="type-label font-medium">Execution OS</span>
          <select
            aria-label="Execution OS"
            value={os}
            onChange={event => {
              const option = executionOsOptions.find(option => option.value === event.target.value);
              if (option) setOs(option.value);
            }}
            className="border-input bg-background text-foreground h-9 w-full rounded-md border px-2 text-sm pointer-coarse:h-11"
          >
            {executionOsOptions.map(option => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {organization.isError && (
        <p role="alert" className="type-body text-status-destructive">
          Unable to load organization members.
        </p>
      )}
      {selectedMember && (
        <ModelAccessInspection key={userId} organizationId={organizationId} userId={userId} />
      )}
      {selectedMember &&
        (diagnostics.isError ? (
          <p role="alert" className="type-body text-status-destructive">
            {diagnostics.error.message || 'Unable to load this member’s policy.'}
          </p>
        ) : !inspection ? (
          <p role="status" className="type-body text-muted-foreground">
            Loading member policy...
          </p>
        ) : !inspection.response.managed ? (
          <p className="type-body text-muted-foreground">
            Permission policies are not enabled for this organization.
          </p>
        ) : (
          <>
            <PolicySection title="Policy sources" icon={FileText}>
              <p className="type-label text-muted-foreground">
                Organization-default and group policies that Cloud resolved for this member. This is
                the Cloud-resolved input to Core, not a final runtime command decision; local, MDM,
                sandbox and hard-agent restrictions are not represented and may be stricter.
              </p>
              {defaultPolicies.length === 0 && groupSources.length === 0 ? (
                <p className="type-label text-muted-foreground">
                  No organization-default or group policies apply to this member.
                </p>
              ) : (
                <div className="grid gap-3">
                  {defaultPolicies.length > 0 && (
                    <div className="grid gap-1.5">
                      <h4 className="type-label font-medium">Organization defaults</h4>
                      <PolicySourceList
                        label="Organization default policy sources"
                        policies={defaultPolicies}
                      />
                    </div>
                  )}
                  {groupSources.map(group => (
                    <div key={group.groupId} className="grid gap-1.5">
                      <h4 className="type-label font-medium break-words">
                        Group: {group.groupName}
                      </h4>
                      <PolicySourceList
                        label={`Group policy sources for ${group.groupName}`}
                        policies={group.policies}
                      />
                    </div>
                  ))}
                </div>
              )}
            </PolicySection>
            <PolicySection title="Agent permissions" icon={ShieldCheck}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="type-label text-muted-foreground">
                  The strictest rule across the applicable layers wins. These are anonymous layers
                  resolved by Cloud for Core.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">Execution OS: {selectedExecutionOsLabel}</Badge>
                  <Badge variant="outline">Revision {inspection.response.revision}</Badge>
                </div>
              </div>
              <pre
                tabIndex={0}
                aria-label="Agent permissions JSON"
                className="max-h-64 overflow-auto rounded-md border bg-background p-3 font-mono text-xs leading-relaxed"
              >
                {JSON.stringify(inspection.response.policy.agent_permissions ?? {}, null, 2)}
              </pre>
            </PolicySection>
            <PolicySection title="Client configuration" icon={Monitor}>
              <p className="type-label text-muted-foreground">
                This is the effective Cloud configuration for this member.
              </p>
              <div className="grid gap-3">
                {clientConfigurationChecks.map(field => (
                  <label
                    key={field.key}
                    className="flex items-start gap-3 rounded-md border bg-background px-3 py-2.5"
                  >
                    <Checkbox
                      checked={field.checked}
                      disabled
                      className="mt-0.5 shrink-0 disabled:opacity-100"
                    />
                    <span className="min-w-0">
                      <span className="type-label block font-medium">{field.label}</span>
                      <span className="type-label block text-muted-foreground">
                        {field.description}
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </PolicySection>
          </>
        ))}
    </div>
  );
}
