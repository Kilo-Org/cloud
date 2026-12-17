import { type NamedPolicyV2Document } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.schema';

export const namedPolicyKindLabels = {
  agent_permissions: 'Agent permissions',
  client_configuration: 'Client configuration',
} as const;

export type NamedPolicyKind = keyof typeof namedPolicyKindLabels;
export type NamedPolicyEditorValue = NamedPolicyV2Document & {
  schema_version: 2;
  name: string;
  restrictToOrganization?: boolean;
};

export function newNamedPolicy(
  kind: NamedPolicyKind,
  policies: readonly { name: string }[]
): NamedPolicyEditorValue {
  const name = nextPolicyName(kind, policies);
  return kind === 'agent_permissions'
    ? {
        kind,
        name,
        schema_version: 2,
        document: {
          shell: {
            allowed_shells: ['bash', 'powershell', 'zsh'],
            fallback: 'ask',
            rules: [],
          },
        },
      }
    : {
        kind,
        name,
        schema_version: 2,
        document: {},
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
