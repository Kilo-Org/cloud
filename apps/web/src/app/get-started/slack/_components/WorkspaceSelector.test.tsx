import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { WorkspaceSelector } from './WorkspaceSelector';

// @swc/jest compiles JSX with the classic runtime, and WorkspaceSelector imports
// no React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

jest.mock('@kilocode/organization-entitlement', () => ({
  ORGANIZATION_TRIAL_DURATION_DAYS: 21,
}));

jest.mock('@/components/ui/card', () => {
  const element =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      React.createElement(tag, null, children);
  return {
    Card: element('div'),
    CardContent: element('div'),
    CardDescription: element('p'),
    CardTitle: element('h3'),
  };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('button', null, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) =>
    React.createElement('input', props),
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('motion/react', () => ({
  AnimatePresence: ({ children }: { children?: React.ReactNode }) => children ?? null,
  motion: new Proxy(
    {},
    {
      get:
        () =>
        ({ children }: { children?: React.ReactNode }) =>
          children ?? null,
    }
  ),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useCreateOrganization: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'] }) },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: [], isLoading: false }),
}));

describe('WorkspaceSelector organization trial copy', () => {
  it('renders the trial length from the shared entitlement constant', () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkspaceSelector, { onSelect: () => {} })
    ).replace(/<!--.*?-->/g, '');

    expect(html).toContain('Share Kilo for Slack with your team. Starts with a 21-day free trial');
    expect(html).not.toContain('14-day');
  });
});
