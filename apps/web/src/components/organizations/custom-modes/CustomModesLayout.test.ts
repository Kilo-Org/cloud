import React, { act, createElement } from 'react';
import type * as ReactModule from 'react';
import type { ComponentProps } from 'react';
import type * as ReactQuery from '@tanstack/react-query';
import { createRequire } from 'node:module';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  accountQueryRetryDelay,
  retryTransientAccountQuery,
} from '@/components/profile/account-query-retry';
import type * as OrganizationHooks from '@/app/api/organizations/hooks';
import type { CustomModesLayout as CustomModesLayoutComponent } from './CustomModesLayout';
import type * as ModeFormModule from './ModeForm';
import type { ModeTemplate } from './useModeTemplates';
import type { OrganizationMode } from '@/lib/organizations/organization-modes';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptionsInput = {
  trpc?: { context?: { skipBatch?: boolean } };
  retry?: (failureCount: number, error: unknown) => boolean;
  retryDelay?: (failureCount: number, error: unknown) => number;
};

type ErrorCardProps = {
  title: string;
  description: string;
  error: unknown;
  onRetry: () => void;
};

const mockModeTemplates: ModeTemplate[] = [
  {
    id: 'template-1',
    name: 'Template One',
    description: 'A template',
    config: {
      name: 'Template Mode',
      slug: 'template-slug',
      roleDefinition: 'Template role',
      description: 'Template description',
      groups: ['read'],
    },
  },
  {
    id: 'template-builtin-collision',
    name: 'Built-in Collision',
    description: 'A template using a built-in slug',
    config: {
      name: 'Code',
      slug: 'code',
      roleDefinition: 'Template role',
      description: 'Template description',
      groups: ['read'],
    },
  },
];

const mockUseModeTemplates = jest.fn(() => ({
  data: mockModeTemplates,
  isLoading: false,
}));

jest.mock('./useModeTemplates', () => ({
  useModeTemplates: () => mockUseModeTemplates(),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: () => ({ data: { data: [] }, isLoading: false, error: null }),
}));

jest.mock('@/components/ui/input', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      React.createElement('input', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/textarea', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) =>
      React.createElement('textarea', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/label', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Label: ({ children, ...props }: { children?: React.ReactNode }) =>
      React.createElement('label', props, children),
  };
});

jest.mock('@/components/ui/checkbox', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  return {
    Checkbox: ({ checked }: { checked?: boolean }) =>
      React.createElement('input', { type: 'checkbox', checked: checked === true, readOnly: true }),
  };
});

jest.mock('@/components/ui/select', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const SelectContext = React.createContext<(value: string) => void>(() => {});
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      children?: React.ReactNode;
    }) =>
      React.createElement(
        SelectContext.Provider,
        { value: (nextValue: string) => onValueChange?.(nextValue) },
        React.createElement('div', { 'data-select-value': value }, children)
      ),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => {
      const onSelect = React.useContext(SelectContext);
      return React.createElement(
        'div',
        { role: 'button', 'data-select-item': value, onClick: () => onSelect(value) },
        children
      );
    },
    SelectTrigger: () => null,
    SelectValue: () => null,
  };
});
const mockUseQuery = jest.fn();
const mockModesListQueryOptions = jest.fn((input: unknown, options?: QueryOptionsInput) => ({
  queryKey: ['organizations', 'modes', 'list', input],
  ...options,
}));
const mockUseOrganizationModes = jest.fn();
const mockUseOrganizationSummary = jest.fn();
const mockUseOrganizationWithMembers = jest.fn();
const mockRefetch = jest.fn<() => Promise<void>>();
const mockErrorCard = jest.fn((_props: ErrorCardProps) => null);
let mockOrganizationAutoFeatureEnabled = false;
let mockOrganizationData:
  | {
      plan: 'teams' | 'enterprise';
      settings: {
        default_model?: string;
        org_auto_model?: { routes: Record<string, string>; fallback_model: string };
      };
    }
  | undefined;
let CustomModesLayout: typeof CustomModesLayoutComponent;
let ModeForm: typeof ModeFormModule.ModeForm;

jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual<typeof ReactQuery>('@tanstack/react-query'),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useMutation: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useQueryClient: () => ({ invalidateQueries: jest.fn(), setQueryData: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      modes: {
        list: { queryOptions: mockModesListQueryOptions },
      },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationModes: (...args: unknown[]) => mockUseOrganizationModes(...args),
  useDeleteOrganizationMode: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useOrganizationSummary: (...args: unknown[]) => mockUseOrganizationSummary(...args),
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
  useOrganizationTrialStatus: () => 'active',
}));

jest.mock('@/components/ErrorCard', () => ({
  ErrorCard: (props: ErrorCardProps) => mockErrorCard(props),
}));

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: () => null,
}));

jest.mock('../LockableContainer', () => ({
  LockableContainer: ({ children }: { children?: React.ReactNode }) =>
    jest
      .requireActual<typeof ReactModule>('react')
      .createElement(jest.requireActual<typeof ReactModule>('react').Fragment, null, children),
}));

jest.mock('../OrganizationContextWrapper', () => ({
  useEffectiveOrganizationRole: () => ({ userRole: 'owner', isKiloAdmin: false }),
}));

jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: () => false,
}));

jest.mock('posthog-js/react', () => ({
  useFeatureFlagEnabled: () => mockOrganizationAutoFeatureEnabled,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('motion/react', () => ({
  motion: {
    div: ({ children }: { children?: React.ReactNode }) =>
      jest.requireActual<typeof ReactModule>('react').createElement('div', null, children),
  },
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => {
    const React = jest.requireActual<typeof ReactModule>('react');
    return React.createElement('button', { type: 'button' }, children);
  },
}));

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => {
    const React = jest.requireActual<typeof ReactModule>('react');
    return React.createElement('span', null, children);
  },
}));

jest.mock('@/components/ui/card', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  const Title = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('h3', null, children);
  return {
    Card: Wrapper,
    CardContent: Wrapper,
    CardHeader: Wrapper,
    CardTitle: Title,
  };
});

jest.mock('@/components/ui/tooltip', () => {
  const React = jest.requireActual<typeof ReactModule>('react');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children);
  return {
    Tooltip: Wrapper,
    TooltipContent: () => null,
    TooltipTrigger: Wrapper,
  };
});

jest.mock('@/components/ui/dialog', () => ({
  Dialog: () => null,
  DialogContent: () => null,
  DialogDescription: () => null,
  DialogFooter: () => null,
  DialogHeader: () => null,
  DialogTitle: () => null,
}));

jest.mock('./ModeDrawer', () => ({
  ModeDrawer: () => null,
}));

jest.mock('./NewModeForm', () => ({
  NewModeForm: () => null,
}));

jest.mock('./EditModeForm', () => ({
  EditModeForm: () => null,
}));

describe('CustomModesLayout', () => {
  beforeAll(async () => {
    ({ CustomModesLayout } = await import('./CustomModesLayout'));
    ({ ModeForm } = await import('./ModeForm'));
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockOrganizationAutoFeatureEnabled = false;
    mockOrganizationData = undefined;
    mockUseOrganizationModes.mockReturnValue({
      data: undefined,
      isLoading: false,
      error: new Error('Failed to fetch'),
      refetch: mockRefetch,
    });
    mockUseOrganizationSummary.mockReturnValue({ data: undefined });
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });
  });

  it('retries loading modes when the error card retry action is clicked', () => {
    renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockErrorCard).toHaveBeenCalledTimes(1);
    const props = mockErrorCard.mock.calls[0]?.[0];
    expect(props).toMatchObject({
      title: 'Custom Modes',
      description: 'Error loading custom modes',
    });

    props?.onRetry();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it('keeps rendering loaded modes when a background refetch fails', () => {
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: new Error('Failed to fetch'),
      refetch: mockRefetch,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockErrorCard).not.toHaveBeenCalled();
    expect(html).toContain('Built-in Modes');
  });

  it('reads plan and settings from the narrow organization summary instead of withMembers', () => {
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    mockUseOrganizationSummary.mockReturnValue({
      data: {
        id: 'org-1',
        name: 'Acme Org',
        plan: 'enterprise',
        settings: { default_model: 'org-auto' },
      },
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(mockUseOrganizationSummary).toHaveBeenCalledWith('org-1', {
      initialData: undefined,
      initialDataUpdatedAt: undefined,
    });
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
    expect(html).toContain('Built-in Modes');
  });

  it('seeds the organization summary query from initialOrganization and keeps it enabled', () => {
    mockOrganizationAutoFeatureEnabled = true;
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    const initialOrganization = {
      id: 'org-1',
      name: 'Acme Org',
      plan: 'teams' as const,
      settings: {
        default_model: 'kilo-auto/org',
        org_auto_model: {
          routes: { architect: 'anthropic/claude-sonnet-4' },
          fallback_model: 'anthropic/claude-sonnet-4',
        },
      },
    };

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization,
      })
    );

    expect(mockUseOrganizationSummary).toHaveBeenCalledWith('org-1', {
      initialData: initialOrganization,
      initialDataUpdatedAt: expect.any(Number),
    });
    expect(html).toContain('Saved Organization Auto route (inactive)');
    expect(html).not.toContain('Organization Auto route<');
  });

  it('prefers fresh summary data over initialOrganization', () => {
    mockOrganizationAutoFeatureEnabled = true;
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    mockUseOrganizationSummary.mockReturnValue({
      data: {
        plan: 'enterprise',
        settings: {
          default_model: 'kilo-auto/org',
          org_auto_model: {
            routes: { architect: 'fresh/model' },
            fallback_model: 'fresh/model',
          },
        },
      },
    });
    const initialOrganization = {
      id: 'org-1',
      name: 'Acme Org',
      plan: 'enterprise' as const,
      settings: {
        default_model: 'kilo-auto/org',
        org_auto_model: {
          routes: { architect: 'stale/model' },
          fallback_model: 'stale/model',
        },
      },
    };

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, {
        organizationId: 'org-1',
        role: 'owner',
        initialOrganization,
      })
    );

    expect(mockUseOrganizationSummary).toHaveBeenCalledWith('org-1', {
      initialData: initialOrganization,
      initialDataUpdatedAt: expect.any(Number),
    });
    expect(html).toContain('Organization Auto route<');
    expect(html).toContain('fresh/model');
    expect(html).not.toContain('stale/model');
  });

  it('queries organization modes unbatched with bounded transient retries', () => {
    const actualHooks = jest.requireActual<typeof OrganizationHooks>(
      '@/app/api/organizations/hooks'
    );

    function ModesHookProbe() {
      actualHooks.useOrganizationModes('org-1');
      return null;
    }
    renderToStaticMarkup(createElement(ModesHookProbe));

    expect(mockModesListQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      {
        trpc: { context: { skipBatch: true } },
        retry: retryTransientAccountQuery,
        retryDelay: accountQueryRetryDelay,
      }
    );
    const options = mockModesListQueryOptions.mock.calls[0]?.[1];
    if (!options) throw new Error('missing organization modes query options');
    expect(options.retry?.(0, new Error('Failed to fetch'))).toBe(true);
    expect(options.retry?.(3, new Error('Failed to fetch'))).toBe(false);
    expect(options.retry?.(0, { data: { code: 'BAD_REQUEST', httpStatus: 400 } })).toBe(false);
  });

  it('renders a saved organization auto route as inactive when the organization is not eligible', () => {
    mockOrganizationAutoFeatureEnabled = true;
    const modeSlug = 'architect';
    mockOrganizationData = {
      plan: 'teams',
      settings: {
        default_model: 'kilo-auto/org',
        org_auto_model: {
          routes: { [modeSlug]: 'anthropic/claude-sonnet-4' },
          fallback_model: 'anthropic/claude-sonnet-4',
        },
      },
    };
    mockUseOrganizationSummary.mockReturnValue({ data: mockOrganizationData });
    mockUseOrganizationModes.mockReturnValue({
      data: { modes: [] },
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });

    const html = renderToStaticMarkup(
      createElement(CustomModesLayout, { organizationId: 'org-1', role: 'owner' })
    );

    expect(html).toContain('Saved Organization Auto route (inactive)');
    expect(html).not.toContain('Organization Auto route<');
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'DocumentFragment',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  const DocumentFragment = function DocumentFragment() {
    return document.createDocumentFragment();
  };
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    DocumentFragment,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    document,
    container,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

function existingMode(slug: string): OrganizationMode {
  return {
    id: `mode-${slug}`,
    organization_id: 'org-1',
    slug,
    name: slug,
    config: { roleDefinition: '', groups: [] },
    created_by: '',
    created_at: '',
    updated_at: '',
  };
}

function setInputValue(field: HTMLInputElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function clickSelectItem(container: HTMLElement, value: string) {
  const item = container.querySelector<HTMLElement>(`[data-select-item="${value}"]`);
  if (!item) throw new Error(`Missing select item: ${value}`);
  item.dispatchEvent(new Event('click', { bubbles: true }));
}

async function withModeForm(
  props: Partial<React.ComponentProps<typeof ModeFormModule.ModeForm>>,
  run: (
    container: HTMLElement,
    rerender: (
      nextProps: Partial<React.ComponentProps<typeof ModeFormModule.ModeForm>>
    ) => Promise<void>
  ) => Promise<void>
) {
  const dom = installDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.container);
  const baseProps: React.ComponentProps<typeof ModeFormModule.ModeForm> = {
    organizationId: 'org-1',
    onSubmit: jest.fn(async () => {}),
    isSubmitting: false,
    ...props,
  };
  const render = async (nextProps = baseProps) => {
    await act(async () => {
      root.render(createElement(ModeForm, nextProps));
    });
  };
  try {
    await render();
    await run(dom.container, async nextProps => {
      await render({ ...baseProps, ...nextProps });
    });
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
}

function inputByLabel(container: HTMLElement, label: string): HTMLInputElement {
  const field = Array.from(container.querySelectorAll<HTMLInputElement>('input')).find(
    input => input.id === label
  );
  if (!field) throw new Error(`Missing input: ${label}`);
  return field;
}

describe('ModeForm slug derivation', () => {
  it('preserves a template-provided slug when a template is selected', async () => {
    await withModeForm({ existingModes: [existingMode('existing-slug')] }, async container => {
      await act(async () => {
        clickSelectItem(container, 'template-1');
      });

      expect(inputByLabel(container, 'name').value).toBe('Template Mode');
      expect(inputByLabel(container, 'slug').value).toBe('template-slug');
    });
  });

  it('derives a free slug when a template slug collides with a built-in mode', async () => {
    await withModeForm({}, async container => {
      await act(async () => {
        clickSelectItem(container, 'template-builtin-collision');
      });

      expect(inputByLabel(container, 'name').value).toBe('Code');
      expect(inputByLabel(container, 'slug').value).toBe('code-2');
    });
  });

  it('derives a free slug when a name collides with a built-in mode', async () => {
    await withModeForm({}, async container => {
      await act(async () => {
        setInputValue(inputByLabel(container, 'name'), 'Code');
      });

      expect(inputByLabel(container, 'slug').value).toBe('code-2');
    });
  });

  it('rejects creating a custom mode with a built-in slug', async () => {
    const onSubmit = jest.fn(async () => {});
    await withModeForm({ onSubmit }, async container => {
      await act(async () => {
        setInputValue(inputByLabel(container, 'name'), 'My Custom Mode');
      });
      await act(async () => {
        setInputValue(inputByLabel(container, 'slug'), 'code');
      });
      const form = container.querySelector('form');
      if (!form) throw new Error('Missing form');
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });

      expect(onSubmit).not.toHaveBeenCalled();
      expect(container.textContent).toContain('reserved for a built-in mode');
    });
  });

  it('keeps a manual slug edit until the mode name is edited', async () => {
    await withModeForm({}, async container => {
      const name = inputByLabel(container, 'name');
      const slug = inputByLabel(container, 'slug');

      await act(async () => {
        setInputValue(name, 'Initial Name');
      });
      expect(slug.value).toBe('initial-name');

      await act(async () => {
        setInputValue(slug, 'custom-slug');
      });
      expect(slug.value).toBe('custom-slug');

      await act(async () => {
        setInputValue(name, 'Renamed Mode');
      });
      expect(slug.value).toBe('renamed-mode');
    });
  });

  it('regenerates and dedupes the slug from a name edit against existing modes', async () => {
    await withModeForm({ existingModes: [existingMode('security-reviewer')] }, async container => {
      const name = inputByLabel(container, 'name');
      const slug = inputByLabel(container, 'slug');

      await act(async () => {
        setInputValue(name, 'Security Reviewer');
      });

      expect(slug.value).toBe('security-reviewer-2');
    });
  });

  it('does not derive a slug when editing an existing mode', async () => {
    await withModeForm(
      {
        mode: {
          ...existingMode('existing-mode'),
          name: 'Existing Mode',
        },
      },
      async container => {
        const name = inputByLabel(container, 'name');
        const slug = inputByLabel(container, 'slug');

        await act(async () => {
          setInputValue(name, 'Renamed Existing Mode');
        });

        expect(slug.value).toBe('existing-mode');
      }
    );
  });

  it('leaves the current slug intact when the mode name is cleared', async () => {
    await withModeForm({}, async container => {
      const name = inputByLabel(container, 'name');
      const slug = inputByLabel(container, 'slug');

      await act(async () => {
        setInputValue(name, 'Initial Name');
      });
      expect(slug.value).toBe('initial-name');

      await act(async () => {
        setInputValue(name, '');
      });
      expect(slug.value).toBe('initial-name');
    });
  });

  it('keeps a manual slug edit when the existing modes list changes', async () => {
    await withModeForm({ existingModes: [] }, async (container, rerender) => {
      const name = inputByLabel(container, 'name');
      const slug = inputByLabel(container, 'slug');

      await act(async () => {
        setInputValue(name, 'Initial Name');
      });
      expect(slug.value).toBe('initial-name');

      await act(async () => {
        setInputValue(slug, 'manual-slug');
      });
      expect(slug.value).toBe('manual-slug');

      await rerender({ existingModes: [existingMode('initial-name')] });
      expect(inputByLabel(container, 'slug').value).toBe('manual-slug');
    });
  });
});
