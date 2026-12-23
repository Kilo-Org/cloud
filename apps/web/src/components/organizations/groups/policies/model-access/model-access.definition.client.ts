import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { Layers } from 'lucide-react';

/** The default policy sets the access of every member. A group policy only adds to it. */
export type ModelAccessPolicyTarget = 'default' | 'group';

export function modelAccessModeLabels(target: ModelAccessPolicyTarget) {
  return {
    all: 'All organization-approved models',
    none: target === 'group' ? 'No additional access' : 'No model access',
    selected: 'Specific models and providers',
  } satisfies Record<OrganizationGroupModelAccessPolicy['data']['mode'], string>;
}

export const modelAccessPolicyClientDefinition = {
  label: 'Model access',
  Icon: Layers,
  summarize({ data }: OrganizationGroupModelAccessPolicy, target: ModelAccessPolicyTarget) {
    if (data.mode !== 'selected') return modelAccessModeLabels(target)[data.mode];
    const models = data.model_allow_list.length;
    const providers = data.provider_allow_list.length;
    if (models && providers) return `${models} models, ${providers} providers`;
    if (models) return `${models} ${models === 1 ? 'model' : 'models'}`;
    return `${providers} ${providers === 1 ? 'provider' : 'providers'}`;
  },
};
