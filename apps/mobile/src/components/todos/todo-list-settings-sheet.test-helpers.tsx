import { createElement } from 'react';
import { expect, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type TodoList } from '@/lib/todos/todo-types';
import { act, TestRenderer } from '@/test/renderer';

import { TodoListSettingsSheet } from './todo-list-settings-sheet';

const state = vi.hoisted(() => ({
  list: undefined as TodoList | undefined,
  update: vi.fn(),
  create: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
  repositories: [] as { platform: string; fullName: string; isPrivate: boolean }[],
  recents: [] as { platform: string; fullName: string; isPrivate: boolean }[],
  providerQueriesResolved: true,
}));

// This fake mutation toggles isPending around mutateAsync, as the sheet expects.
// The hoisted mock imports React dynamically.
vi.mock('@/lib/hooks/use-todos', async () => {
  const React = await import('react');
  function useFakeMutation(kind: 'update' | 'create') {
    const [isPending, setPending] = React.useState(false);
    const run = kind === 'update' ? state.update : state.create;
    return {
      isPending,
      mutateAsync: async (call: unknown) => {
        setPending(true);
        try {
          const result: unknown = await run(call);
          return result;
        } finally {
          setPending(false);
        }
      },
      mutate: run,
    };
  }
  return {
    reportNothing: () => undefined,
    useTodoLists: () => ({ data: state.list ? [state.list] : [], isSuccess: true }),
    useTodoListMutations: () => ({
      update: useFakeMutation('update'),
      create: useFakeMutation('create'),
    }),
  };
});
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: state.back, push: vi.fn() }),
  useFocusEffect: () => undefined,
}));
// The post-create hand-off goes through the push-then-retire hook that keeps
// Android Fabric alive; its own mechanics have their own suite, so
// here it stands in for the navigation call and the assertions stay about the
// destination href.
vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: state.replace }),
}));
vi.mock('react-native', async () => {
  const React = await import('react');
  function TestTextInput({
    defaultValue = '',
    onChangeText,
    ref,
    ...props
  }: Readonly<{
    defaultValue?: string;
    onChangeText?: (value: string) => void;
    ref?: unknown;
    [key: string]: unknown;
  }>) {
    const [value, setValue] = React.useState(defaultValue);
    React.useImperativeHandle(
      ref as never,
      () => ({
        clear: () => {
          setValue('');
        },
      }),
      []
    );
    return React.createElement('TextInput', {
      ...props,
      value,
      onChangeText: (next: string) => {
        setValue(next);
        onChangeText?.(next);
      },
    });
  }
  return {
    BackHandler: { addEventListener: vi.fn(() => ({ remove: vi.fn() })) },
    I18nManager: { isRTL: false },
    Keyboard: { dismiss: vi.fn() },
    Pressable: 'Pressable',
    ScrollView: 'ScrollView',
    TextInput: TestTextInput,
    View: 'View',
  };
});
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/ui/use-sheet-dismiss-guard', () => ({
  useSheetDismissGuard: () => ({ requestClose: vi.fn(), requestDismiss: () => true, dialog: null }),
}));
vi.mock('@/components/agents/mode-selector', () => ({ ModeSelector: 'ModeSelector' }));
vi.mock('@/components/agents/model-selector', () => ({ ModelSelector: 'ModelSelector' }));
vi.mock('@/components/agents/repo-selector', () => ({ RepoSelector: 'RepoSelector' }));
vi.mock('@/lib/use-new-session-repos', () => ({
  useNewSessionRepos: () => ({
    repositories: state.repositories,
    recents: state.recents,
    groups: [],
    providerQueriesResolved: state.providerQueriesResolved,
  }),
}));
vi.mock('@/lib/hooks/use-organizations-list', () => ({
  useOrganizationsList: () => ({
    data: [{ organizationId: 'test-organization', organizationName: 'Test Organization' }],
    isError: false,
    isFetching: false,
    isFetchedAfterMount: true,
    refetch: vi.fn(),
  }),
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: () => ({ models: [], isLoading: false, isFetched: true }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#111111', mutedForeground: '#666666' }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/accessible-status', async () => {
  const React = await import('react');
  return {
    AccessibleStatus: ({ message }: Readonly<{ message: string | null }>) =>
      message === null ? null : React.createElement('AccessibleStatus', null, message),
  };
});
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', async () => {
  const React = await import('react');
  return {
    StateAction: 'StateAction',
    EmptyState: ({ title, description }: Readonly<{ title: string; description?: string }>) =>
      React.createElement('EmptyState', { title }, description ?? null),
  };
});
vi.mock('@/components/ui/icons', () => ({ Info: 'Info' }));

// `vi.hoisted` results cannot be exported at their declaration (vitest hoists
// them above the export), so they are exported after the declaration instead.
export { state };

export const list: TodoList = {
  id: 'test-list',
  organizationId: null,
  name: 'Saved name',
  emoji: null,
  gitUrl: null,
  mode: null,
  model: null,
  variant: null,
  position: 'a',
  archivedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  openCount: 0,
  totalCount: 0,
};

type HeaderProps = { onDone: () => void; disabled?: boolean; doneDisabled?: boolean };
type TextInputProps = { value: string; onChangeText: (text: string) => void };

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
let mounted:
  | {
      listValue: TodoList | null;
      options: { organizationId?: string | null; afterCreate?: 'open' | 'back' };
    }
  | undefined = undefined;

function mountedElement() {
  if (!mounted) {
    throw new Error('The list settings sheet has not mounted');
  }
  return createElement(TodoListSettingsSheet, {
    listId: mounted.listValue ? mounted.listValue.id : null,
    organizationId: mounted.options.organizationId ?? null,
    ...(mounted.options.afterCreate ? { afterCreate: mounted.options.afterCreate } : {}),
  });
}

export function renderedTree() {
  if (!renderer) {
    throw new Error('The list settings sheet has not mounted');
  }
  return renderer.root;
}

/** Host props reach the test renderer untyped; the sheet's controls are these. */
export function header() {
  return renderedTree().findByType('SheetHeader').props as HeaderProps;
}

export function errorLine(): string | null {
  const status = renderedTree().findAllByType('AccessibleStatus').at(0);
  return status?.children.map(child => (typeof child === 'string' ? child : '')).join('') ?? null;
}

function textInput(label: string) {
  return renderedTree().find(
    node => (node.type as string) === 'TextInput' && node.props.accessibilityLabel === label
  ).props as TextInputProps;
}

export function nameInput() {
  return textInput(i18n.t('todos.listSettings.name'));
}

export function enterName(value: string) {
  const preview = renderedTree()
    .findAll(
      node =>
        (node.type as string) === 'Pressable' &&
        node.props.accessibilityLabel === i18n.t('todos.listSettings.name')
    )
    .at(0);
  if (preview) {
    const props = preview.props as { onPress: () => void };
    act(() => {
      props.onPress();
    });
  }
  act(() => {
    nameInput().onChangeText(value);
  });
}

export function enterEmoji(value: string) {
  act(() => {
    textInput(i18n.t('todos.listSettings.emoji')).onChangeText(value);
  });
}

export function mount(
  listValue: TodoList | null,
  options: { organizationId?: string | null; afterCreate?: 'open' | 'back' } = {}
) {
  state.list = listValue ?? undefined;
  mounted = { listValue, options };
  act(() => {
    renderer = TestRenderer.create(mountedElement());
  });
}

export function rerender() {
  if (!renderer || !mounted) {
    throw new Error('The list settings sheet has not mounted');
  }
  act(() => {
    renderer?.update(mountedElement());
  });
}

/** Run one interaction, then let the promise work it started settle inside act. */
export async function settle(interaction: () => void) {
  await act(async () => {
    interaction();
    await Promise.resolve();
  });
}

export async function pressDone() {
  expect(header().disabled).not.toBe(true);
  await settle(() => {
    header().onDone();
  });
}

/** A mutation call that settles only when the test says so. */
export function deferred() {
  return Promise.withResolvers<unknown>();
}

export async function resetTodoState() {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('en');
  state.list = undefined;
  state.update.mockReset();
  state.create.mockReset();
  state.back.mockReset();
  state.replace.mockReset();
  state.repositories = [];
  state.recents = [];
  state.providerQueriesResolved = true;
}

export function unmountSuite() {
  renderer?.unmount();
  renderer = undefined;
  mounted = undefined;
}
