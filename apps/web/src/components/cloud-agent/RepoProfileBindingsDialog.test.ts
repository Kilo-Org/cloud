/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
// Repository queries must not run while the dialog is closed. The dialog's
// other hooks are stubbed, and React Query is replaced with a recorder so the
// test can inspect the options each repository query receives.
import { jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, {
  act,
  createContext,
  createElement,
  forwardRef,
  useContext,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot as createReactRoot } from 'react-dom/client';
import type * as RepoProfileBindingsDialogModule from './RepoProfileBindingsDialog';
import type * as RepositoryPickerModule from './RepositoryPicker';
import type * as RepoPickerOptionsModule from './repo-picker-options';

type RecordedQuery = {
  procedure: string;
  input: Record<string, unknown>;
  queryFn?: () => unknown;
  enabled?: boolean;
};

let mockRecordedQueries: RecordedQuery[] = [];
let mockRepoBindings: {
  repoFullName: string;
  platform: 'github' | 'gitlab';
  profileId: string;
  profileName: string;
}[] = [];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: {
    queryKey?: unknown[];
    queryFn?: () => unknown;
    procedure?: string;
    input?: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    mockRecordedQueries.push({
      procedure: options.procedure ?? '',
      input: options.input ?? {},
      queryFn: options.queryFn,
      enabled: options.enabled,
    });
    return { data: undefined, isLoading: false };
  },
}));

jest.mock('@/lib/trpc/utils', () => {
  const procedure = (procedureName: string) => ({
    queryOptions: (input: Record<string, unknown>) => ({
      queryKey: [procedureName, input],
      procedure: procedureName,
      input,
      queryFn: jest.fn(),
    }),
  });
  return {
    useTRPC: () => ({
      cloudAgentNext: {
        listGitHubRepositories: procedure('personal.listGitHubRepositories'),
        listGitLabRepositories: procedure('personal.listGitLabRepositories'),
      },
      organizations: {
        cloudAgentNext: {
          listGitHubRepositories: procedure('organization.listGitHubRepositories'),
          listGitLabRepositories: procedure('organization.listGitLabRepositories'),
        },
      },
    }),
  };
});

jest.mock('@/hooks/useCloudAgentProfiles', () => ({
  useRepoBindings: () => ({ data: mockRepoBindings, isLoading: false }),
  useBindRepoMutation: () => ({ mutate: jest.fn() }),
  useUnbindRepoMutation: () => ({ mutate: jest.fn() }),
  useProfileMetadata: () => ({ data: [] }),
  useCombinedProfileMetadata: () => ({ data: undefined }),
  useProfiles: () => ({ data: [] }),
  useCombinedProfiles: () => ({ data: undefined }),
}));

jest.mock('@/hooks/useCloudAgentSettings', () => ({
  useCloudAgentSettingsCanManage: () => ({ data: { canManage: true } }),
}));

jest.mock('@/components/ui/dialog', () => {
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
    Block.displayName = `MockDialog${tag}`;
    return Block;
  };
  return {
    Dialog: block('div'),
    DialogContent: block('div'),
    DialogDescription: block('p'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('h2'),
  };
});

jest.mock('@/components/ui/select', () => {
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
    Block.displayName = `MockSelect${tag}`;
    return Block;
  };
  return {
    Select: block('div'),
    SelectContent: block('div'),
    SelectItem: block('div'),
    SelectTrigger: block('button'),
    SelectValue: block('span'),
  };
});

jest.mock('@/components/ui/popover', () => {
  const PopoverContext = createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: false });
  const Popover = ({
    open = false,
    onOpenChange,
    modal = false,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    modal?: boolean;
    children?: ReactNode;
  }) =>
    createElement(
      PopoverContext.Provider,
      { value: { open: Boolean(open), onOpenChange } },
      createElement(
        'div',
        {
          'data-popover': '',
          'data-open': String(Boolean(open)),
          'data-modal': String(Boolean(modal)),
        },
        children
      )
    );
  const PopoverTrigger = ({ children }: { children?: ReactNode; asChild?: boolean }) => {
    const { open, onOpenChange } = useContext(PopoverContext);
    return createElement(
      'span',
      { 'data-popover-trigger': '', onClick: () => onOpenChange?.(!open) },
      children
    );
  };
  const PopoverContent = ({ children }: { children?: ReactNode }) => {
    const { open } = useContext(PopoverContext);
    return open ? createElement('div', { 'data-popover-content': '' }, children) : null;
  };
  return { Popover, PopoverContent, PopoverTrigger };
});

jest.mock('@/components/ui/command', () => {
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
    Block.displayName = `MockCommand${tag}`;
    return Block;
  };
  const CommandInput = ({
    value,
    placeholder,
    onValueChange,
  }: {
    value?: string;
    placeholder?: string;
    onValueChange?: (value: string) => void;
  }) =>
    createElement('input', {
      'data-command-input': '',
      placeholder,
      ...(value !== undefined ? { value } : {}),
      onInput: (event: { target: { value: string } }) => onValueChange?.(event.target.value),
    });
  CommandInput.displayName = 'MockCommandInput';
  const CommandItem = ({
    children,
    value,
    onSelect,
    className,
    style,
  }: {
    children?: ReactNode;
    value?: string;
    onSelect?: (value: string) => void;
    className?: string;
    style?: React.CSSProperties;
  }) =>
    createElement(
      'div',
      {
        'data-command-item': value,
        className,
        style,
        onClick: () => {
          if (value !== undefined) onSelect?.(value);
        },
      },
      children
    );
  CommandItem.displayName = 'MockCommandItem';
  const CommandList = forwardRef<
    HTMLDivElement,
    { children?: ReactNode; className?: string; style?: React.CSSProperties }
  >(({ children, className, style }, ref) =>
    createElement('div', { ref, 'data-command-list': '', className, style }, children)
  );
  CommandList.displayName = 'MockCommandList';
  return {
    Command: block('div'),
    CommandEmpty: block('div'),
    CommandGroup: block('div'),
    CommandInput,
    CommandItem,
    CommandList,
  };
});

jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { children?: ReactNode }) =>
    createElement('button', props, children),
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as LinkedomModule;
const { window: domWindow, document: domDocument } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
const scrollTo = jest.fn();
Object.defineProperty(domWindow.HTMLElement.prototype, 'scrollTo', {
  configurable: true,
  value: scrollTo,
});

Object.assign(globalThis, {
  React,
  window: domWindow,
  document: domDocument,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = requireFromHere('react-dom/client') as {
  createRoot: typeof createReactRoot;
};
const { RepoProfileBindingsDialog } =
  require('./RepoProfileBindingsDialog') as typeof RepoProfileBindingsDialogModule;
const { RepositoryPicker } = require('./RepositoryPicker') as typeof RepositoryPickerModule;
const repositoryOptions = require('./repo-picker-options') as typeof RepoPickerOptionsModule;

const mountedRoots: { unmount: () => void }[] = [];

function mountInteractive(element: React.ReactElement) {
  mockRecordedQueries = [];
  const container = domDocument.createElement('div');
  domDocument.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(element));
  mountedRoots.push({
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  });
  return container;
}

function findButton(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!button) throw new Error(`Button ${text} missing`);
  return button as HTMLButtonElement;
}

afterEach(() => {
  while (mountedRoots.length > 0) mountedRoots.pop()?.unmount();
  scrollTo.mockReset();
});

function renderDialog(open: boolean, organizationId?: string) {
  mockRecordedQueries = [];
  renderToStaticMarkup(
    createElement(RepoProfileBindingsDialog, {
      organizationId,
      open,
      onOpenChange: jest.fn(),
    })
  );
  return mockRecordedQueries;
}

describe('RepoProfileBindingsDialog binding controls', () => {
  it('gives the icon-only remove button an accessible name', () => {
    mockRepoBindings = [
      {
        repoFullName: 'acme/widgets',
        platform: 'github',
        profileId: 'profile-1',
        profileName: 'Production',
      },
    ];

    const markup = renderToStaticMarkup(
      createElement(RepoProfileBindingsDialog, {
        open: true,
        onOpenChange: jest.fn(),
      })
    );

    expect(markup).toContain('aria-label="Remove default profile for acme/widgets"');
    expect(markup).toMatch(
      /<button[^>]*aria-label="Remove default profile for acme\/widgets"[^>]*>[\s\S]*?<svg[^>]*aria-hidden="true"/
    );
    mockRepoBindings = [];
  });
});

describe('RepoProfileBindingsDialog repository queries', () => {
  it.each([
    {
      context: 'personal',
      organizationId: undefined,
      githubProcedure: 'personal.listGitHubRepositories',
      gitlabProcedure: 'personal.listGitLabRepositories',
    },
    {
      context: 'organization',
      organizationId: 'org-1',
      githubProcedure: 'organization.listGitHubRepositories',
      gitlabProcedure: 'organization.listGitLabRepositories',
    },
  ])(
    'disables both repository queries for the $context context while closed',
    ({ organizationId }) => {
      const queries = renderDialog(false, organizationId);

      expect(queries).toHaveLength(2);
      expect(queries.map(query => query.enabled)).toEqual([false, false]);
    }
  );

  it.each([
    {
      context: 'personal',
      organizationId: undefined,
      githubProcedure: 'personal.listGitHubRepositories',
      gitlabProcedure: 'personal.listGitLabRepositories',
    },
    {
      context: 'organization',
      organizationId: 'org-1',
      githubProcedure: 'organization.listGitHubRepositories',
      gitlabProcedure: 'organization.listGitLabRepositories',
    },
  ])(
    'keeps both repository queries for the $context context disabled when opened before Add default',
    ({ organizationId, githubProcedure, gitlabProcedure }) => {
      const queries = renderDialog(true, organizationId);

      expect(queries.map(query => query.procedure)).toEqual([githubProcedure, gitlabProcedure]);
      expect(queries.map(query => query.enabled)).toEqual([false, false]);
      expect(queries.map(query => query.input)).toEqual([
        organizationId ? { organizationId, forceRefresh: false } : { forceRefresh: false },
        organizationId ? { organizationId, forceRefresh: false } : { forceRefresh: false },
      ]);
    }
  );

  it.each([
    {
      context: 'personal',
      organizationId: undefined,
      githubProcedure: 'personal.listGitHubRepositories',
      gitlabProcedure: 'personal.listGitLabRepositories',
    },
    {
      context: 'organization',
      organizationId: 'org-1',
      githubProcedure: 'organization.listGitHubRepositories',
      gitlabProcedure: 'organization.listGitLabRepositories',
    },
  ])(
    'enables both repository queries for the $context context after Add default is clicked',
    ({ organizationId, githubProcedure, gitlabProcedure }) => {
      const container = mountInteractive(
        createElement(RepoProfileBindingsDialog, {
          organizationId,
          open: true,
          onOpenChange: jest.fn(),
        })
      );
      expect(mockRecordedQueries.length).toBeGreaterThan(0);
      expect(mockRecordedQueries.every(query => query.enabled === false)).toBe(true);

      mockRecordedQueries = [];
      act(() => {
        findButton(container, 'Add default').click();
      });

      expect(mockRecordedQueries.map(query => query.procedure)).toEqual([
        githubProcedure,
        gitlabProcedure,
      ]);
      expect(mockRecordedQueries.map(query => query.enabled)).toEqual([true, true]);
      expect(mockRecordedQueries.map(query => query.input)).toEqual([
        organizationId ? { organizationId, forceRefresh: false } : { forceRefresh: false },
        organizationId ? { organizationId, forceRefresh: false } : { forceRefresh: false },
      ]);
    }
  );
});

describe('RepositoryPicker bounded rendering', () => {
  const createCatalog = (count: number) => {
    const repositories = Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      fullName: `acme/repository-${String(index).padStart(5, '0')}`,
      private: index % 3 === 0,
      platform: (index % 2 === 0 ? 'github' : 'gitlab') as 'github' | 'gitlab',
    }));
    return repositories;
  };

  it('filters the full catalog before selecting a bounded mounted window', () => {
    const repositories = createCatalog(2000);
    const index = repositoryOptions.createRepositorySearchIndex(repositories);

    const matches = repositoryOptions.filterRepositorySearchIndex(index, 'repository-01999');
    expect(matches[0]?.fullName).toBe('acme/repository-01999');

    const allGroups = repositoryOptions.groupRepositories(repositories, true);
    expect(allGroups.map((group: { heading?: string }) => group.heading)).toEqual([
      'GitHub',
      'GitLab',
    ]);

    const layout = repositoryOptions.buildRepositoryListLayout(allGroups);
    const windowRange = repositoryOptions.computeRepositoryWindow(layout, 0);
    const mountedEntries = layout.entries.slice(windowRange.start, windowRange.end);
    expect(mountedEntries.length).toBeLessThan(40);
    expect(mountedEntries.length).toBeLessThan(repositories.length / 10);

    const filtered = repositoryOptions.filterRepositorySearchIndex(index, 'repository-01999');
    const filteredLayout = repositoryOptions.buildRepositoryListLayout(
      repositoryOptions.groupRepositories(filtered, true)
    );
    expect(filteredLayout.entries.filter(entry => entry.type === 'option')).toHaveLength(1);
    expect(filteredLayout.entries.find(entry => entry.type === 'option')).toMatchObject({
      repository: { fullName: 'acme/repository-01999', platform: 'gitlab' },
    });
  });

  it('mounts only a bounded number of repository rows for a large rendered catalog', () => {
    const repositories = createCatalog(2000);
    const container = mountInteractive(
      createElement(RepositoryPicker, {
        repositories,
        hasMultiplePlatforms: true,
        selectedRepo: '',
        onSelect: jest.fn(),
      })
    );
    const popover = container.querySelector('[data-popover]');
    expect(popover?.getAttribute('data-modal')).toBe('true');
    expect(container.querySelector('[data-popover-content]')).toBeNull();

    const trigger = container.querySelector('[data-popover-trigger] button');
    if (!trigger) throw new Error('Repository picker trigger missing');
    act(() => (trigger as HTMLButtonElement).click());
    expect(container.querySelector('[data-popover-content]')).not.toBeNull();

    const mountedRows = container.querySelectorAll('[data-command-item]');
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(40);
    expect(mountedRows.length).toBeLessThan(repositories.length / 10);
    expect(container.textContent).toContain('GitHub');

    const smallCatalogContainer = mountInteractive(
      createElement(RepositoryPicker, {
        repositories: createCatalog(2),
        hasMultiplePlatforms: true,
        selectedRepo: '',
        onSelect: jest.fn(),
      })
    );
    const smallTrigger = smallCatalogContainer.querySelector('[data-popover-trigger] button');
    if (!smallTrigger) throw new Error('Small repository picker trigger missing');
    act(() => (smallTrigger as HTMLButtonElement).click());
    expect(smallCatalogContainer.textContent).toContain('GitHub');
    expect(smallCatalogContainer.textContent).toContain('GitLab');
  });

  it('selects a platform-qualified repository key and resets search when reopened', () => {
    const repositories = createCatalog(20);
    const onSelect = jest.fn();
    const container = mountInteractive(
      createElement(RepositoryPicker, {
        repositories,
        hasMultiplePlatforms: true,
        selectedRepo: '',
        onSelect,
      })
    );
    const trigger = container.querySelector('[data-popover-trigger] button');
    if (!trigger) throw new Error('Repository picker trigger missing');
    act(() => (trigger as HTMLButtonElement).click());

    const input = container.querySelector('[data-command-input]');
    if (!(input instanceof domWindow.HTMLInputElement)) throw new Error('Search input missing');
    const valueSetter = Object.getOwnPropertyDescriptor(
      domWindow.HTMLInputElement.prototype,
      'value'
    )?.set;
    if (!valueSetter) throw new Error('Input value setter missing');
    act(() => {
      valueSetter.call(input, 'acme/repository-00019');
      input.dispatchEvent(new domWindow.Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-command-item]')).toHaveLength(1);

    const row = container.querySelector('[data-command-item="gitlab:acme/repository-00019"]');
    if (!row) throw new Error('Matching repository row missing');
    scrollTo.mockReset();
    act(() => (row as HTMLElement).click());

    expect(onSelect).toHaveBeenCalledWith('gitlab:acme/repository-00019');
    expect(container.querySelector('[data-popover-content]')).toBeNull();
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });

    act(() => (trigger as HTMLButtonElement).click());
    expect(container.querySelector('[data-popover-content]')).not.toBeNull();
    const reopenedInput = container.querySelector('[data-command-input]');
    if (!(reopenedInput instanceof domWindow.HTMLInputElement)) {
      throw new Error('Reopened search input missing');
    }
    expect(reopenedInput.value).toBe('');
    expect(container.querySelectorAll('[data-command-item]').length).toBeGreaterThan(1);
  });

  it('matches platform-qualified repository searches in either order', () => {
    const index = repositoryOptions.createRepositorySearchIndex([
      {
        id: 1,
        fullName: 'acme/widgets',
        private: false,
        platform: 'github',
      },
    ]);

    expect(
      repositoryOptions.filterRepositorySearchIndex(index, 'github:acme/widgets')
    ).toHaveLength(1);
    expect(repositoryOptions.filterRepositorySearchIndex(index, 'githubacme')).toHaveLength(1);
    expect(repositoryOptions.filterRepositorySearchIndex(index, 'acme widgets')).toHaveLength(1);
    expect(
      repositoryOptions.filterRepositorySearchIndex(index, 'acme/widgets github')
    ).toHaveLength(1);
    expect(repositoryOptions.filterRepositorySearchIndex(index, 'widgets github')).toHaveLength(1);
  });

  it('round-trips platform-qualified repository keys', () => {
    expect(repositoryOptions.parseRepositoryKey('gitlab:acme/widgets')).toEqual({
      platform: 'gitlab',
      fullName: 'acme/widgets',
    });
    expect(repositoryOptions.parseRepositoryKey('github:acme/widgets')).toEqual({
      platform: 'github',
      fullName: 'acme/widgets',
    });
  });
});
