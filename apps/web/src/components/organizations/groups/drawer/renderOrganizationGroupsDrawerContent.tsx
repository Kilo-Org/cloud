import type { DrawerRenderResult, DrawerStackHelpers } from '@/components/drawer';
import { GroupDetailsPanel } from './GroupDetailsPanel';
import type { OrganizationGroupsDrawerRef } from './types';
import { ModelAccessPolicyEditor } from '../policies/model-access/ModelAccessPolicyEditor';
import {
  NamedPolicyDraftEditorPanel,
  NamedPolicyEditorPanel,
} from '../policies/permission-policy/NamedPolicyPanels';
import { PermissionPolicyDiagnostics } from '../policies/permission-policy/PermissionPolicyDiagnostics';

export function renderOrganizationGroupsDrawerContent(
  organizationId: string,
  entry: OrganizationGroupsDrawerRef,
  helpers: DrawerStackHelpers<OrganizationGroupsDrawerRef>
): DrawerRenderResult {
  switch (entry.type) {
    case 'named-policy-editor':
      return {
        header: (
          <h2 className="type-body font-medium">
            {entry.policyId ? 'Edit policy' : 'Create policy'}
          </h2>
        ),
        body: (
          <NamedPolicyEditorPanel
            organizationId={organizationId}
            policyId={entry.policyId}
            defaultKind={entry.defaultKind}
            onClose={helpers.pop}
          />
        ),
      };
    case 'named-policy-draft':
      return {
        header: <h2 className="type-body font-medium">Edit policy</h2>,
        body: (
          <NamedPolicyDraftEditorPanel
            organizationId={organizationId}
            policyId={entry.policyId}
            policy={entry.policy}
            storedOrganizationLock={entry.storedOrganizationLock}
            organizationLocksEnabled={entry.organizationLocksEnabled}
            writesEnabled={entry.writesEnabled}
            onApply={entry.onApply}
            onClose={helpers.pop}
          />
        ),
      };
    case 'permission-policy-diagnostics':
      return {
        header: <h2 className="type-body font-medium">Effective member policy</h2>,
        body: <PermissionPolicyDiagnostics organizationId={organizationId} />,
      };
    case 'group-details':
      return {
        header: (
          <h2 className="type-body font-medium">
            {entry.mode === 'defaults'
              ? 'Default policies'
              : entry.mode === 'create'
                ? 'Create group'
                : 'Group details'}
          </h2>
        ),
        body: <GroupDetailsPanel organizationId={organizationId} entry={entry} helpers={helpers} />,
      };
    case 'model-access-draft':
      return {
        header: <h2 className="type-body font-medium">Configure model access</h2>,
        body: (
          <ModelAccessPolicyEditor
            organizationId={organizationId}
            policy={entry.policy}
            onCancel={helpers.pop}
            onSave={policy => {
              entry.onApply(policy);
              helpers.pop();
            }}
          />
        ),
      };
  }
}
