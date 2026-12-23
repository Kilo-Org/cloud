import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import type {
  NamedPolicyEditorValue,
  NamedPolicyKind,
} from '../policies/permission-policy/named-policy-ui';

export type OrganizationGroupsDrawerRef =
  | { type: 'group-details'; mode: 'create'; showNamedPolicies: boolean }
  | { type: 'group-details'; mode: 'edit'; groupId: string; showNamedPolicies: boolean }
  | { type: 'group-details'; mode: 'defaults'; canEdit: boolean; showNamedPolicies: boolean }
  | {
      type: 'model-access-draft';
      policy: OrganizationGroupModelAccessPolicy;
      onApply: (policy: OrganizationGroupModelAccessPolicy) => void;
    }
  | {
      type: 'named-policy-editor';
      policyId: string | null;
      defaultKind: NamedPolicyKind;
    }
  | {
      type: 'named-policy-draft';
      policyId: string;
      policy?: NamedPolicyEditorValue;
      storedOrganizationLock: boolean;
      organizationLocksEnabled: boolean;
      writesEnabled: boolean;
      onApply: (policy: NamedPolicyEditorValue) => void;
    }
  | { type: 'permission-policy-diagnostics' };
