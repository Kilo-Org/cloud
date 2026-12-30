import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { DEFAULT_MODES } from './default-modes';
import type * as NewModeFormModule from './NewModeForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type RenderedModeFormProps = {
  mode?: { slug: string };
  isEditingBuiltIn?: boolean;
};

let mockSearchParams = new URLSearchParams('defaultMode=code');
let renderedModeFormProps: RenderedModeFormProps | undefined;
let NewModeForm: typeof NewModeFormModule.NewModeForm;

jest.mock('next/navigation', () => ({
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useClearOrganizationAutoRoute: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useCreateOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useOrganizationModes: () => ({ data: { modes: [] } }),
  useOrganizationWithMembers: () => ({
    data: { settings: { org_auto_model: { routes: {} } } },
  }),
  useSetOrganizationAutoRoute: () => ({ isPending: false, mutateAsync: jest.fn() }),
}));

jest.mock('./ModeForm', () => ({
  ModeForm: (props: RenderedModeFormProps) => {
    renderedModeFormProps = props;
    return null;
  },
}));

jest.mock('./EditModeForm', () => ({
  matchesBuiltInModeState: () => false,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

beforeAll(async () => {
  ({ NewModeForm } = await import('./NewModeForm'));
});

beforeEach(() => {
  mockSearchParams = new URLSearchParams('defaultMode=code');
  renderedModeFormProps = undefined;
});

describe('NewModeForm', () => {
  test('ignores an ambient defaultMode query parameter when no prop is provided', () => {
    renderToStaticMarkup(createElement(NewModeForm, { organizationId: 'org-1' }));

    expect(renderedModeFormProps?.mode).toBeUndefined();
    expect(renderedModeFormProps?.isEditingBuiltIn).toBe(false);
  });

  test('uses an explicit defaultModeSlug prop for built-in mode overrides', () => {
    const codeMode = DEFAULT_MODES.find(mode => mode.slug === 'code')!;

    renderToStaticMarkup(
      createElement(NewModeForm, { organizationId: 'org-1', defaultModeSlug: codeMode.slug })
    );

    expect(renderedModeFormProps?.mode?.slug).toBe(codeMode.slug);
    expect(renderedModeFormProps?.isEditingBuiltIn).toBe(true);
  });
});
