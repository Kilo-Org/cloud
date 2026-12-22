import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DataCollection,
  DataCollectionSelect as DataCollectionSelectComponent,
} from './OrganizationDataCollectionCard';

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({ data: undefined, isLoading: true }),
  useUpdateOrganizationDataCollection: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));
jest.mock('./OrganizationContext', () => ({ useUserOrganizationRole: () => 'owner' }));

const previousReact = Reflect.get(globalThis, 'React');
let DataCollectionSelect: typeof DataCollectionSelectComponent;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ DataCollectionSelect } = await import('./OrganizationDataCollectionCard'));
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function render(value: DataCollection, disabled = false) {
  return renderToStaticMarkup(
    createElement(DataCollectionSelect, { id: 'policy', organizationId: 'org', value, disabled })
  );
}

describe('DataCollectionSelect', () => {
  it.each([
    [null, 'Kilo default'],
    ['allow', 'Allow data collection'],
    ['deny', 'Deny data collection'],
  ] as const)('shows a stored %s as "%s"', (value, label) => {
    expect(render(value)).toContain(label);
  });

  it('disables the control for readers who cannot edit', () => {
    expect(render('deny', true)).toContain('disabled=""');
    expect(render('deny')).not.toContain('disabled=""');
  });
});
