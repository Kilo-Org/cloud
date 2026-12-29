/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
// Repository queries must not run while the dialog is closed. The dialog's
// other hooks are stubbed, and React Query is replaced with a recorder so the
// test can inspect the options each repository query receives.
import { jest } from '@jest/globals';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
    Block.displayName = `MockPopover${tag}`;
    return Block;
  };
  return { Popover: block('div'), PopoverContent: block('div'), PopoverTrigger: block('button') };
});

jest.mock('@/components/ui/command', () => {
  const block = (tag: string) => {
    const Block = ({ children }: { children?: ReactNode }) => createElement(tag, null, children);
    Block.displayName = `MockCommand${tag}`;
    return Block;
  };
  const CommandItem = ({
    children,
    value,
  }: {
    children?: ReactNode;
    value?: string;
    onSelect?: (value: string) => void;
  }) => createElement('div', { 'data-command-item': value }, children);
  CommandItem.displayName = 'MockCommandItem';
  return {
    Command: block('div'),
    CommandEmpty: block('div'),
    CommandGroup: block('div'),
    CommandInput: block('input'),
    CommandItem,
    CommandList: block('div'),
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

const { RepoProfileBindingsDialog } =
  require('./RepoProfileBindingsDialog') as typeof RepoProfileBindingsDialogModule;
const { RepositoryPicker } = require('./RepositoryPicker') as typeof RepositoryPickerModule;
const repositoryOptions = require('./repo-picker-options') as typeof RepoPickerOptionsModule;

Object.assign(globalThis, { React });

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
    const markup = renderToStaticMarkup(
      createElement(RepositoryPicker, {
        repositories,
        hasMultiplePlatforms: true,
        selectedRepo: '',
        onSelect: jest.fn(),
      })
    );
    const mountedRows = markup.match(/data-command-item=/g) ?? [];
    expect(mountedRows.length).toBeGreaterThan(0);
    expect(mountedRows.length).toBeLessThan(40);
    expect(mountedRows.length).toBeLessThan(repositories.length / 10);
    expect(markup).toContain('GitHub');

    const smallCatalogMarkup = renderToStaticMarkup(
      createElement(RepositoryPicker, {
        repositories: createCatalog(2),
        hasMultiplePlatforms: true,
        selectedRepo: '',
        onSelect: jest.fn(),
      })
    );
    expect(smallCatalogMarkup).toContain('GitHub');
    expect(smallCatalogMarkup).toContain('GitLab');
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
