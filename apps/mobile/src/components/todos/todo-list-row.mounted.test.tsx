import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithProviders } from '@/test/render-with-providers';

import { type TodoList } from '@/lib/todos/todo-types';
import { TodoListRow } from './todo-list-row';

vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/todos/todo-row-touchable', () => ({ RowTouchable: 'RowTouchable' }));
vi.mock('@/components/todos/todo-swipe-row', () => ({ TodoSwipeRow: 'TodoSwipeRow' }));
vi.mock('@/components/ui/icon-tile', () => ({ IconTile: 'IconTile' }));
vi.mock('@/components/ui/row-chevron', () => ({ RowChevron: 'RowChevron' }));
vi.mock('@/components/ui/icons', () => ({
  Archive: 'Archive',
  ArchiveRestore: 'ArchiveRestore',
  ListTodo: 'ListTodo',
  Trash2: 'Trash2',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/agent-color', () => ({ NEUTRAL_TINT: 'neutral' }));

const list: TodoList = {
  id: '00000000-0000-4000-8000-000000000001',
  organizationId: null,
  name: 'Release checklist',
  emoji: null,
  gitUrl: 'https://gitlab.com/kilo-org/cloud',
  mode: null,
  model: null,
  variant: null,
  position: 'a0',
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  openCount: 0,
  totalCount: 0,
};

describe('TodoListRow', () => {
  it('shows the repository project rather than its stored URL', async () => {
    const { renderer, unmount } = await renderWithProviders(
      createElement(TodoListRow, {
        list,
        sortable: false,
        onOpen: () => undefined,
        onToggleArchived: () => undefined,
        onDelete: () => undefined,
      })
    );

    const texts = renderer.root
      .findAll(node => String(node.type) === 'Text')
      .flatMap(node => node.children.filter(child => typeof child === 'string'));
    expect(texts).toContain('kilo-org/cloud');
    expect(texts).not.toContain('https://gitlab.com/kilo-org/cloud');
    unmount();
  });
});
