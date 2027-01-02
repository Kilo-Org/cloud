import {
  list,
  mount,
  renderedTree,
  rerender,
  resetTodoState,
  state,
  unmountSuite,
} from './todo-list-settings-sheet.test-helpers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { repoPickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';
import { act } from '@/test/renderer';

const gitlabList = {
  ...list,
  gitUrl: 'group/project',
};

beforeEach(async () => {
  await resetTodoState();
  repoPickerSlot.clearAll();
  mount(gitlabList);
});

afterEach(() => {
  unmountSuite();
  repoPickerSlot.clearAll();
});

function repoSelectorProps() {
  return renderedTree().findByType('RepoSelector').props as {
    value: string;
    isLoading: boolean;
    onOpen: () => void;
    onChange: (repo: string) => void;
  };
}

describe('To-do list settings deferred repository field', () => {
  it('keeps a saved GitLab repository platform-neutral until the picker opens', () => {
    expect(repoSelectorProps().value).toBe('group/project');
  });

  it('uses the bounded provider-resolved state for the field loading flag', () => {
    state.providerQueriesResolved = false;
    rerender();
    act(() => {
      repoSelectorProps().onOpen();
    });
    expect(repoSelectorProps().isLoading).toBe(true);

    state.providerQueriesResolved = true;
    rerender();
    expect(repoSelectorProps().isLoading).toBe(false);
  });

  it('recomputes the open picker selection from rows loaded after opening', () => {
    const bridge = {
      sections: [],
      currentValue: `github:${gitlabList.gitUrl}`,
      organizationId: null,
      onSelect: () => undefined,
      isLoading: true,
    };
    repoPickerSlot.set(UNFENCED_ROUTE_KEY, bridge);
    act(() => {
      repoSelectorProps().onOpen();
    });

    state.repositories = [{ platform: 'gitlab', fullName: 'group/project', isPrivate: false }];
    rerender();

    expect(repoPickerSlot.get(UNFENCED_ROUTE_KEY)).toMatchObject({
      currentValue: 'gitlab:group/project',
    });
    expect(repoSelectorProps().value).toBe('gitlab:group/project');
  });
});
