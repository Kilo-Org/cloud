import { act, type ReactTestInstance } from '@/test/renderer';

import { FormField } from '@/components/ui/form-field';
import { type OrgMode } from '@/components/organization/org-mode-form-model';

type WidgetProps = Record<string, unknown>;

export function storedMode(id: string, name: string, slug: string): OrgMode {
  return {
    id,
    organization_id: 'org-1',
    name,
    slug,
    created_by: 'user-1',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    config: {
      roleDefinition: `You are the ${name} mode.`,
      description: '',
      whenToUse: '',
      customInstructions: '',
      groups: ['read'],
    },
  };
}

export const existingModes: readonly OrgMode[] = [
  storedMode('mode-1', 'Architect', 'architect'),
  storedMode('mode-2', 'Reviewer', 'reviewer'),
];

export function findField(root: ReactTestInstance, label: string): ReactTestInstance {
  const field = root
    .findAll(node => node.type === FormField)
    .find(node => (node.props as WidgetProps).label === label);
  if (!field) {
    throw new Error(`field ${label} was not rendered`);
  }
  return field;
}

function textHandler(value: unknown): (text: string) => void {
  if (typeof value !== 'function') {
    throw new TypeError('expected a change handler');
  }
  return value as (text: string) => void;
}

export function changeField(root: ReactTestInstance, label: string, value: string): void {
  const onChangeText = textHandler((findField(root, label).props as WidgetProps).onChangeText);
  act(() => {
    onChangeText(value);
  });
}
