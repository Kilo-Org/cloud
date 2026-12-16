import {
  NAMED_POLICY_EXECUTION_OSES,
  type NamedPolicyDocument,
  type NamedPolicyV2Document,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';

export const namedPolicyKindLabels = {
  agent_permissions: 'Agent permissions',
  client_configuration: 'Client configuration',
} as const;

export type NamedPolicyKind = keyof typeof namedPolicyKindLabels;
export type NamedPolicyEditorValue = (
  | (NamedPolicyDocument & { schema_version: 1 })
  | (NamedPolicyV2Document & { schema_version: 2 })
) & { name: string; restrictToOrganization?: boolean };

export function newNamedPolicy(
  kind: NamedPolicyKind,
  policies: readonly { name: string }[],
  schemaVersion: 1 | 2
): NamedPolicyEditorValue {
  const name = nextPolicyName(kind, policies);
  if (schemaVersion === 2) {
    return kind === 'agent_permissions'
      ? {
          kind,
          name,
          schema_version: schemaVersion,
          document: namedPolicyV2Defaults.agent_permissions,
        }
      : {
          kind,
          name,
          schema_version: schemaVersion,
          document: namedPolicyV2Defaults.client_configuration,
        };
  }
  return kind === 'agent_permissions'
    ? {
        kind,
        name,
        schema_version: schemaVersion,
        document: namedPolicyV1Defaults.agent_permissions,
      }
    : {
        kind,
        name,
        schema_version: schemaVersion,
        document: namedPolicyV1Defaults.client_configuration,
      };
}

export const clientConfigurationFields = [
  {
    key: 'disable_auto_approve',
    label: 'Disable auto-approve',
    description:
      'Members can still turn auto-approve on locally, but it cannot loosen the enforced permission settings.',
  },
  {
    key: 'disable_telemetry',
    label: 'Disable telemetry',
    description: 'Stop the client from sending usage and diagnostic telemetry.',
  },
  {
    key: 'hide_session_dollar_values',
    label: 'Hide session costs',
    description: 'Hide dollar amounts in sessions.',
  },
  {
    key: 'disable_client_byok',
    label: 'Disable client BYOK',
    description: 'Disallow bring-your-own-key (BYOK) use in Kilo clients.',
  },
] as const;

export const organizationLockField = {
  key: 'restrictToOrganization',
  label: 'Block other organizations and personal profiles',
  description: 'Applies only in Kilo CLI versions that enforce organization locks.',
} as const;

export function organizationLockChange(
  organizationLocksEnabled: boolean,
  restrictToOrganization: boolean | undefined
): { restrictToOrganization?: boolean } {
  return organizationLocksEnabled && restrictToOrganization !== undefined
    ? { restrictToOrganization }
    : {};
}

function nextPolicyName(kind: NamedPolicyKind, policies: readonly { name: string }[]) {
  const base = namedPolicyKindLabels[kind];
  const names = new Set(policies.map(policy => policy.name.trim().toLowerCase()));
  const normalizedBase = base.toLowerCase();
  if (!names.has(normalizedBase)) return base;
  let index = 2;
  while (names.has(`${normalizedBase} ${index}`)) index += 1;
  return `${base} ${index}`;
}

const namedPolicyV1Defaults = {
  agent_permissions: {
    tools: {},
    by_os: Object.fromEntries(NAMED_POLICY_EXECUTION_OSES.map(os => [os, { tools: {} }])),
  },
  client_configuration: {},
} satisfies Record<NamedPolicyKind, NamedPolicyDocument['document']>;

const namedPolicyV2Defaults = {
  agent_permissions: {},
  client_configuration: {},
} satisfies Record<NamedPolicyKind, NamedPolicyV2Document['document']>;
