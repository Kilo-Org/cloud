import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { NoteWithAdminUser, UserDetailProps } from '@/types/admin';
import type { UserAdminNotes as UserAdminNotesComponent } from './UserAdminNotes';

(globalThis as { React: typeof React }).React = React;

const mockRouterRefresh = jest.fn();
const mockAddNote = jest.fn();
const mockDeleteNote = jest.fn();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRouterRefresh }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      users: {
        addNote: {
          mutationOptions: (options: unknown) => ({ ...(options as object), kind: 'addNote' }),
        },
        deleteNote: {
          mutationOptions: (options: unknown) => ({ ...(options as object), kind: 'deleteNote' }),
        },
        updateBlockStatus: {
          mutationOptions: (options: unknown) => ({ ...(options as object), kind: 'block' }),
        },
      },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: { kind?: string; onSuccess?: () => void }) => ({
    isPending: false,
    mutate: (variables: unknown) => {
      if (options.kind === 'addNote') mockAddNote(variables);
      if (options.kind === 'deleteNote') mockDeleteNote(variables);
      options.onSuccess?.();
    },
    mutateAsync: async () => options.onSuccess?.(),
  }),
}));
jest.mock('@kilocode/db/user-soft-delete-reasons', () => ({
  ...(jest.requireActual('@kilocode/db/user-soft-delete-reasons') as object),
  isGoneOrDeletingBlockedReason: () => false,
  isRetiredInternalBotBlockedReason: () => false,
}));
jest.mock('@/lib/admin-utils', () => ({
  formatDate: () => '2026-01-01',
}));
jest.mock('lucide-react', () => ({
  ExternalLink: () => null,
  Trash2: () => null,
}));
jest.mock('@/components/ui/card', () => {
  const Container = ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: Container,
    CardContent: Container,
    CardDescription: Container,
    CardHeader: Container,
    CardTitle: Container,
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    'aria-label': ariaLabel,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
  }) => createElement('button', { onClick, disabled, 'aria-label': ariaLabel }, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
    open ? createElement('div', { 'data-dialog': 'open' }, children) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogDescription: ({ children }: { children?: ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogHeader: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DialogTitle: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: ReactNode }) => createElement('label', null, children),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: ({
    id,
    value,
    onChange,
    placeholder,
  }: {
    id?: string;
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
    placeholder?: string;
  }) =>
    createElement('textarea', {
      id,
      value,
      placeholder,
      onInput: (event: { target: { value: string } }) => onChange?.(event),
    }),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location) {
    Object.defineProperty(window, 'location', {
      value: new URL('https://example.test/'),
      configurable: true,
    });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    location: window.location,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function note(id: string, content: string, createdAt: string): NoteWithAdminUser {
  return {
    id,
    note_content: content,
    created_at: createdAt,
    admin_kilo_user: null,
  } as NoteWithAdminUser;
}

function userProps(id: string, notes: NoteWithAdminUser[]): UserDetailProps {
  return {
    id,
    google_user_email: 'user@example.com',
    blocked_reason: null,
    admin_notes: notes,
  } as unknown as UserDetailProps;
}

describe('UserAdminNotes', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let createRoot: typeof createReactRoot;
  let UserAdminNotes: typeof UserAdminNotesComponent;

  function deleteButtons() {
    return Array.from(
      dom.container.querySelectorAll<HTMLButtonElement>('button[aria-label="Delete note"]')
    );
  }

  async function render(props: UserDetailProps) {
    await act(async () => {
      root.render(createElement(UserAdminNotes, props));
      await Promise.resolve();
    });
  }

  async function click(element: Element) {
    await act(async () => {
      (element as HTMLElement).click();
      await Promise.resolve();
    });
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockRouterRefresh.mockReset();
    mockAddNote.mockReset();
    mockDeleteNote.mockReset();
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminNotes } = await import('./UserAdminNotes'));
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  });

  it('renders notes from server props in descending created_at order and updates on refresh', async () => {
    await render(
      userProps('user-1', [
        note('older', 'older note', '2026-01-01T00:00:00.000Z'),
        note('newer', 'newer note', '2026-02-01T00:00:00.000Z'),
      ])
    );

    const initialText = dom.container.textContent ?? '';
    expect(initialText.indexOf('newer note')).toBeGreaterThanOrEqual(0);
    expect(initialText.indexOf('newer note')).toBeLessThan(initialText.indexOf('older note'));

    await render(
      userProps('user-1', [
        note('older', 'older note', '2026-01-01T00:00:00.000Z'),
        note('newer', 'newer note', '2026-02-01T00:00:00.000Z'),
        note('refreshed', 'refreshed note', '2026-03-01T00:00:00.000Z'),
      ])
    );

    const refreshedText = dom.container.textContent ?? '';
    expect(refreshedText).toContain('refreshed note');
    expect(refreshedText.indexOf('refreshed note')).toBeLessThan(
      refreshedText.indexOf('newer note')
    );
  });

  it('closes the delete dialog when switched to a user without the pending note', async () => {
    await render(
      userProps('user-1', [note('note-a', 'user one note', '2026-01-01T00:00:00.000Z')])
    );

    const deleteButton = deleteButtons()[0];
    if (!deleteButton) throw new Error('Delete button missing');
    await click(deleteButton);
    expect(dom.container.querySelector('[data-dialog="open"]')).not.toBeNull();

    await render(
      userProps('user-2', [note('note-b', 'user two note', '2026-01-01T00:00:00.000Z')])
    );

    expect(dom.container.querySelector('[data-dialog="open"]')).toBeNull();
    expect(dom.container.textContent).not.toContain('user one note');
    expect(dom.container.textContent).toContain('user two note');
  });

  it('locks the block control for deleted service accounts', async () => {
    await render({
      ...userProps('user-1', [note('note-a', 'existing note', '2026-01-01T00:00:00.000Z')]),
      blocked_reason: 'service-account-deleted',
    } as UserDetailProps);

    expect(dom.container.textContent).toContain('Add a new note');
    expect(dom.container.textContent).not.toContain('Add a new note or unblock user');
    expect(
      Array.from(dom.container.querySelectorAll('button')).some(button =>
        button.textContent?.includes('Unblock User')
      )
    ).toBe(false);
  });

  it('clears the draft and refreshes after adding, and refreshes after deleting', async () => {
    await render(
      userProps('user-1', [note('note-a', 'existing note', '2026-01-01T00:00:00.000Z')])
    );

    const textarea = dom.container.querySelector<HTMLTextAreaElement>('textarea');
    if (!textarea) throw new Error('Textarea missing');
    await act(async () => {
      textarea.value = 'draft note';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
    });

    const addButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Add Note')
    );
    if (!addButton) throw new Error('Add button missing');
    await click(addButton);

    expect(mockAddNote).toHaveBeenCalledWith({
      kilo_user_id: 'user-1',
      noteContent: 'draft note',
    });
    expect(textarea.value).toBe('');
    expect(mockRouterRefresh).toHaveBeenCalledTimes(1);

    const deleteButton = deleteButtons()[0];
    if (!deleteButton) throw new Error('Delete button missing');
    await click(deleteButton);
    const confirmButton = Array.from(dom.container.querySelectorAll('button')).find(button =>
      button.textContent?.includes('Yes, delete it')
    );
    if (!confirmButton) throw new Error('Confirm button missing');
    await click(confirmButton);

    expect(mockDeleteNote).toHaveBeenCalledWith({ note_id: 'note-a' });
    expect(mockRouterRefresh).toHaveBeenCalledTimes(2);
  });
});
