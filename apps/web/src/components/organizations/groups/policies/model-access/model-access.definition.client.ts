import type { OrganizationGroupModelAccessPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies';
import { Layers } from 'lucide-react';

export const modelAccessModeLabels = {
  all: 'All organization-approved models',
  none: 'No model access',
  selected: 'Specific models and providers',
} satisfies Record<OrganizationGroupModelAccessPolicy['data']['mode'], string>;

export const modelAccessPolicyClientDefinition = {
  label: 'Model access',
  Icon: Layers,
  summarize({ data }: OrganizationGroupModelAccessPolicy) {
    if (data.mode !== 'selected') return modelAccessModeLabels[data.mode];
    const models = data.model_allow_list.length;
    const providers = data.provider_allow_list.length;
    if (models && providers) return `${models} models, ${providers} providers`;
    if (models) return `${models} ${models === 1 ? 'model' : 'models'}`;
    return `${providers} ${providers === 1 ? 'provider' : 'providers'}`;
  },
};
