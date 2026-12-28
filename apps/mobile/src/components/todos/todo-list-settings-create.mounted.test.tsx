import {
  enterEmoji,
  enterName,
  mount,
  pressDone,
  resetTodoState,
  state,
  unmountSuite,
} from './todo-list-settings-sheet.test-helpers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type TodoList } from '@/lib/todos/todo-types';

const created: TodoList = {
  id: 'list-new',
  organizationId: 'test-organization',
  name: 'Revisão do sprint de outubro com a equipe',
  emoji: '🗓',
  gitUrl: null,
  mode: null,
  model: null,
  variant: null,
  position: 'b',
  archivedAt: null,
  createdAt: '2026-10-22T00:00:00.000Z',
  updatedAt: '2026-10-22T00:00:00.000Z',
  openCount: 0,
  totalCount: 0,
};

beforeEach(async () => {
  await resetTodoState();
  state.create.mockResolvedValue(created);
});

afterEach(() => {
  unmountSuite();
});

describe('To-do list create outcome', () => {
  it('opens the created list instead of returning to the lists view', async () => {
    mount(null, { organizationId: 'test-organization' });

    enterName(created.name);
    enterEmoji(created.emoji ?? '');
    await pressDone();

    expect(state.create).toHaveBeenCalledExactlyOnceWith({
      organizationId: 'test-organization',
      name: created.name,
      emoji: created.emoji,
      gitUrl: null,
      mode: null,
      model: null,
      variant: null,
    });
    expect(state.replace).toHaveBeenCalledExactlyOnceWith('/(app)/todos/list-new');
    expect(state.back).not.toHaveBeenCalled();
  });

  it('returns to the sheet that opened it when the caller asks for that', async () => {
    mount(null, { organizationId: 'test-organization', afterCreate: 'back' });

    enterName(created.name);
    await pressDone();

    expect(state.back).toHaveBeenCalledOnce();
    expect(state.replace).not.toHaveBeenCalled();
  });
});
