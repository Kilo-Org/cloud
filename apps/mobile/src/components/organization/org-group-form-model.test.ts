/* eslint-disable max-lines -- group model access rules share this pure model suite with member selection */
import { describe, expect, it, vi } from 'vitest';

import {
  canonicalOrgGroupModelAccessDraft,
  isOrgGroupFormDirty,
  isOrgGroupFormDraft,
  normalizeOrgGroupMemberSearchQuery,
  ORG_GROUP_DESCRIPTION_MAX_LENGTH,
  ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS,
  ORG_GROUP_MEMBER_SEARCH_MAX_LENGTH,
  ORG_GROUP_NAME_MAX_LENGTH,
  orgGroupFormExit,
  orgGroupModelAccessPoliciesForCreate,
  orgGroupModelAccessUpdate,
  orgGroupNameError,
  savedOrgGroupModelAccess,
  selectGroupModelAccessSheetState,
  selectOrgGroupMemberPickerState,
  toggleOrgGroupMember,
  toggleOrgGroupMembers,
} from '@/components/organization/org-group-form-model';

describe('orgGroupNameError', () => {
  it('requires a name that is not only whitespace', () => {
    expect(orgGroupNameError('')).toBe('required');
    expect(orgGroupNameError('   ')).toBe('required');
  });

  it('requires a name whose characters draw nothing', () => {
    expect(orgGroupNameError('\u200B\u200B')).toBe('required');
  });

  it('keeps a name that carries a visible character next to zero-width ones', () => {
    expect(orgGroupNameError('\u200BDesign\u200B')).toBeNull();
  });

  it('keeps the name inside the server bound', () => {
    expect(ORG_GROUP_NAME_MAX_LENGTH).toBe(80);
    expect(ORG_GROUP_DESCRIPTION_MAX_LENGTH).toBe(500);
    expect(orgGroupNameError('Engineering')).toBeNull();
    expect(orgGroupNameError('a'.repeat(80))).toBeNull();
    expect(orgGroupNameError('a'.repeat(81))).toBe('tooLong');
    expect(orgGroupNameError('a'.repeat(ORG_GROUP_NAME_MAX_LENGTH + 1))).toBe('tooLong');
  });

  it('keeps the length bound when the name also holds a zero-width character', () => {
    expect(orgGroupNameError(`${'a'.repeat(ORG_GROUP_NAME_MAX_LENGTH)}\u200B`)).toBe('tooLong');
  });
});

describe('toggleOrgGroupMember', () => {
  it('adds a member once, keeping the selection order', () => {
    expect(toggleOrgGroupMember(['a'], 'b', true)).toEqual(['a', 'b']);
    expect(toggleOrgGroupMember(['a', 'b'], 'b', true)).toEqual(['a', 'b']);
  });

  it('removes a member', () => {
    expect(toggleOrgGroupMember(['a', 'b'], 'a', false)).toEqual(['b']);
  });
});

const nativeArrayIncludes = Reflect.get(Array.prototype, 'includes') as (
  this: readonly unknown[],
  searchElement: unknown,
  fromIndex?: number
) => boolean;
const nativeSetHas = Reflect.get(Set.prototype, 'has') as (
  this: Set<unknown>,
  value: unknown
) => boolean;

/** Counts lookup work: an array scan pays its receiver length, a Set lookup pays one. */
function countSelectionWork(run: () => void): number {
  let work = 0;
  const includesSpy = vi.spyOn(Array.prototype, 'includes');
  includesSpy.mockImplementation(function countIncludes(
    this: readonly unknown[],
    searchElement: unknown,
    fromIndex?: number
  ): boolean {
    work += this.length;
    return nativeArrayIncludes.call(this, searchElement, fromIndex);
  } as never);
  const hasSpy = vi.spyOn(Set.prototype, 'has');
  hasSpy.mockImplementation(function countHas(this: Set<unknown>, value: unknown): boolean {
    work += 1;
    return nativeSetHas.call(this, value);
  } as never);
  try {
    run();
  } finally {
    includesSpy.mockRestore();
    hasSpy.mockRestore();
  }
  return work;
}

describe('toggleOrgGroupMembers', () => {
  it('adds every visible member and keeps the ones the filter hides', () => {
    expect(toggleOrgGroupMembers(['hidden'], ['a', 'b'], true)).toEqual(['hidden', 'a', 'b']);
  });

  it('clears every visible member and keeps the ones the filter hides', () => {
    expect(toggleOrgGroupMembers(['hidden', 'a', 'b'], ['a', 'b'], false)).toEqual(['hidden']);
  });

  it('returns the same selection when everyone visible is already selected', () => {
    expect(toggleOrgGroupMembers(['a', 'b'], ['a', 'b'], true)).toEqual(['a', 'b']);
  });
});

describe('normalizeOrgGroupMemberSearchQuery', () => {
  it('trims whitespace around the query', () => {
    expect(normalizeOrgGroupMemberSearchQuery('  amira  ')).toBe('amira');
    expect(normalizeOrgGroupMemberSearchQuery('   ')).toBe('');
  });

  it('clamps the query to the server length bound', () => {
    const overlong = `  ${'a'.repeat(ORG_GROUP_MEMBER_SEARCH_MAX_LENGTH + 10)}  `;
    expect(normalizeOrgGroupMemberSearchQuery(overlong)).toHaveLength(
      ORG_GROUP_MEMBER_SEARCH_MAX_LENGTH
    );
  });

  it('keeps a debounce window in the hundreds of milliseconds', () => {
    expect(ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS).toBeGreaterThanOrEqual(200);
    expect(ORG_GROUP_MEMBER_SEARCH_DEBOUNCE_MS).toBeLessThanOrEqual(500);
  });
});

describe('selectOrgGroupMemberPickerState', () => {
  const loaded = { isPending: false, isError: false, hasData: true };

  it('reports a pending fetch as loading, never as an empty search', () => {
    expect(
      selectOrgGroupMemberPickerState({ isPending: true, isError: false, hasData: false }, 0)
    ).toEqual({ kind: 'loading' });
  });

  it('reports a failed fetch with no data as an error', () => {
    expect(
      selectOrgGroupMemberPickerState({ isPending: false, isError: true, hasData: false }, 0)
    ).toEqual({ kind: 'error' });
  });

  it('keeps the loaded members when a later fetch fails', () => {
    expect(selectOrgGroupMemberPickerState({ ...loaded, isError: true }, 2)).toEqual({
      kind: 'list',
    });
  });

  it('separates an empty search result from the query states', () => {
    expect(selectOrgGroupMemberPickerState(loaded, 0)).toEqual({ kind: 'empty' });
    expect(selectOrgGroupMemberPickerState(loaded, 1)).toEqual({ kind: 'list' });
  });
});

describe('selection update work', () => {
  it('uses set lookups for large selections instead of per-member array scans', () => {
    const size = 200;
    const ids = Array.from({ length: size }, (_, index) => `u${index}`);
    const reversed = ids.toReversed();
    const initial = { name: 'Design', description: 'Designers', memberIds: ids };
    let added: readonly string[] = [];
    let cleared: readonly string[] = [];
    let unchangedOrderDirty = true;
    let removedDirty = false;

    const work = countSelectionWork(() => {
      added = toggleOrgGroupMembers(ids, reversed, true);
      cleared = toggleOrgGroupMembers(ids, reversed, false);
      unchangedOrderDirty = isOrgGroupFormDirty({ ...initial, memberIds: reversed }, initial);
      removedDirty = isOrgGroupFormDirty({ ...initial, memberIds: ids.slice(1) }, initial);
    });

    expect(added).toHaveLength(size);
    expect(cleared).toEqual([]);
    expect(unchangedOrderDirty).toBe(false);
    expect(removedDirty).toBe(true);
    // One Set lookup per member is O(size); per-member includes scans cost O(size²).
    expect(work).toBeLessThan(size * 6);
  });
});

describe('isOrgGroupFormDirty', () => {
  it('treats any typed text or selected member as a change on a create form', () => {
    expect(isOrgGroupFormDirty({ name: '', description: '', memberIds: [] }, null)).toBe(false);
    expect(isOrgGroupFormDirty({ name: 'Design', description: '', memberIds: [] }, null)).toBe(
      true
    );
    expect(isOrgGroupFormDirty({ name: '', description: '', memberIds: ['u1'] }, null)).toBe(true);
  });

  it('compares an edit form against the group it opened with', () => {
    const initial = { name: 'Design', description: 'Designers', memberIds: ['u1', 'u2'] };
    expect(isOrgGroupFormDirty(initial, initial)).toBe(false);
    expect(isOrgGroupFormDirty({ ...initial, memberIds: ['u2', 'u1'] }, initial)).toBe(false);
    expect(isOrgGroupFormDirty({ ...initial, memberIds: ['u1'] }, initial)).toBe(true);
    expect(isOrgGroupFormDirty({ ...initial, name: 'Designers' }, initial)).toBe(true);
  });
});

describe('orgGroupFormExit', () => {
  const LIST = 'groups';
  const FORM = 'group-form';

  it('returns to the list beneath the form, naming its route key', () => {
    expect(
      orgGroupFormExit({
        routes: [
          { key: 'groups-1', name: LIST },
          { key: 'form-1', name: FORM },
        ],
        currentIndex: 1,
        listRouteName: LIST,
      })
    ).toEqual({ kind: 'list', listRouteKey: 'groups-1' });
  });

  it('returns to the nearest list with screens of other names between them', () => {
    expect(
      orgGroupFormExit({
        routes: [
          { key: 'groups-outer', name: LIST },
          { key: 'modes-1', name: 'modes' },
          { key: 'groups-2', name: LIST },
          { key: 'form-1', name: FORM },
        ],
        currentIndex: 3,
        listRouteName: LIST,
      })
    ).toEqual({ kind: 'list', listRouteKey: 'groups-2' });
  });

  it('ignores a list registered above the form', () => {
    expect(
      orgGroupFormExit({
        routes: [
          { key: 'form-1', name: FORM },
          { key: 'groups-1', name: LIST },
        ],
        currentIndex: 0,
        listRouteName: LIST,
      })
    ).toEqual({ kind: 'push-list' });
  });

  it('goes back when no list is beneath and the stack has one', () => {
    expect(
      orgGroupFormExit({
        routes: [
          { key: 'members-1', name: 'members' },
          { key: 'form-1', name: FORM },
        ],
        currentIndex: 1,
        listRouteName: LIST,
      })
    ).toEqual({ kind: 'back' });
  });

  it('replaces itself with the list when the form is the only route of its stack', () => {
    expect(
      orgGroupFormExit({
        routes: [{ key: 'form-1', name: FORM }],
        currentIndex: 0,
        listRouteName: LIST,
      })
    ).toEqual({ kind: 'push-list' });
  });
});

describe('isOrgGroupFormDraft', () => {
  it('accepts the whole form', () => {
    expect(
      isOrgGroupFormDraft({
        name: 'Workshop',
        description: 'The workshop group',
        memberIds: ['user-1'],
        memberQuery: 'am',
      })
    ).toBe(true);
  });

  it('accepts a stored draft with model access', () => {
    expect(
      isOrgGroupFormDraft({
        name: 'Workshop',
        description: '',
        memberIds: [],
        memberQuery: '',
        modelAccess: {
          mode: 'selected',
          modelAllowList: ['anthropic/claude'],
          providerAllowList: ['anthropic'],
        },
      })
    ).toBe(true);
  });

  it('refuses another build’s value instead of coercing it', () => {
    expect(
      isOrgGroupFormDraft({ name: 'Workshop', description: '', memberIds: [1], memberQuery: '' })
    ).toBe(false);
    // A draft that lost its search has another build's shape, not this one's.
    expect(isOrgGroupFormDraft({ name: 'Workshop', description: '', memberIds: [] })).toBe(false);
    expect(
      isOrgGroupFormDraft({
        name: 'Workshop',
        description: '',
        memberIds: [],
        memberQuery: '',
        extra: true,
      })
    ).toBe(false);
    expect(
      isOrgGroupFormDraft({
        name: 'Workshop',
        description: '',
        memberIds: [],
        memberQuery: '',
        modelAccess: { mode: 'bogus', modelAllowList: [], providerAllowList: [] },
      })
    ).toBe(false);
    expect(isOrgGroupFormDraft(null)).toBe(false);
  });
});

describe('savedOrgGroupModelAccess', () => {
  it('reads each saved mode and falls back to defaults without a policy', () => {
    expect(savedOrgGroupModelAccess(undefined)).toEqual({
      mode: 'default',
      modelAllowList: [],
      providerAllowList: [],
    });
    expect(savedOrgGroupModelAccess({ policies: [] })).toEqual({
      mode: 'default',
      modelAllowList: [],
      providerAllowList: [],
    });
    expect(
      savedOrgGroupModelAccess({
        policies: [{ type: 'model_access', data: { mode: 'all' } }],
      })
    ).toEqual({ mode: 'all', modelAllowList: [], providerAllowList: [] });
    expect(
      savedOrgGroupModelAccess({
        policies: [{ type: 'model_access', data: { mode: 'none' } }],
      })
    ).toEqual({ mode: 'none', modelAllowList: [], providerAllowList: [] });
  });

  it('normalizes and sorts saved selections without dropping catalog-missing entries', () => {
    expect(
      savedOrgGroupModelAccess({
        policies: [
          {
            type: 'model_access',
            data: {
              mode: 'selected',
              model_allow_list: ['openai/gpt-4o:free', 'anthropic/claude', 'openai/gpt-4o'],
              provider_allow_list: ['OpenAI', 'missing-provider', 'openai'],
            },
          },
        ],
      })
    ).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude', 'openai/gpt-4o'],
      providerAllowList: ['missing-provider', 'openai'],
    });
  });
});

describe('canonicalOrgGroupModelAccessDraft', () => {
  it('clears lists outside selected mode and keeps them normalized when selected', () => {
    expect(
      canonicalOrgGroupModelAccessDraft({
        mode: 'all',
        modelAllowList: ['openai/gpt-4o'],
        providerAllowList: ['openai'],
      })
    ).toEqual({ mode: 'all', modelAllowList: [], providerAllowList: [] });
    expect(
      canonicalOrgGroupModelAccessDraft({
        mode: 'selected',
        modelAllowList: ['openai/gpt-4o:free', 'anthropic/claude', 'anthropic/claude'],
        providerAllowList: ['OpenAI', 'openai', 'missing-provider'],
      })
    ).toEqual({
      mode: 'selected',
      modelAllowList: ['anthropic/claude', 'openai/gpt-4o'],
      providerAllowList: ['missing-provider', 'openai'],
    });
  });
});

describe('orgGroupModelAccessUpdate', () => {
  const selected = {
    mode: 'selected' as const,
    modelAllowList: ['anthropic/claude'],
    providerAllowList: ['anthropic'],
  };
  const defaults = { mode: 'default' as const, modelAllowList: [], providerAllowList: [] };

  it('omits the policy when the mode and normalized selections are unchanged', () => {
    expect(
      orgGroupModelAccessUpdate(selected, {
        mode: 'selected',
        modelAllowList: ['anthropic/claude:free', 'anthropic/claude'],
        providerAllowList: ['Anthropic', 'anthropic'],
      })
    ).toBeUndefined();
  });

  it('sends null when resetting to defaults', () => {
    expect(orgGroupModelAccessUpdate(selected, defaults)).toBeNull();
  });

  it('sends all and none modes', () => {
    expect(
      orgGroupModelAccessUpdate(defaults, {
        mode: 'all',
        modelAllowList: [],
        providerAllowList: [],
      })
    ).toEqual({ type: 'model_access', data: { mode: 'all' } });
    expect(
      orgGroupModelAccessUpdate(
        { mode: 'all', modelAllowList: [], providerAllowList: [] },
        { mode: 'none', modelAllowList: [], providerAllowList: [] }
      )
    ).toEqual({ type: 'model_access', data: { mode: 'none' } });
  });

  it('sends sorted unique normalized selected lists', () => {
    expect(
      orgGroupModelAccessUpdate(defaults, {
        mode: 'selected',
        modelAllowList: ['openai/gpt-4o:free', 'anthropic/claude', 'anthropic/claude'],
        providerAllowList: ['OpenAI', 'openai', 'missing-provider'],
      })
    ).toEqual({
      type: 'model_access',
      data: {
        mode: 'selected',
        model_allow_list: ['anthropic/claude', 'openai/gpt-4o'],
        provider_allow_list: ['missing-provider', 'openai'],
      },
    });
  });
});

describe('orgGroupModelAccessPoliciesForCreate', () => {
  it('sends no policy for defaults and one policy for a chosen mode', () => {
    expect(
      orgGroupModelAccessPoliciesForCreate({
        mode: 'default',
        modelAllowList: [],
        providerAllowList: [],
      })
    ).toEqual([]);
    expect(
      orgGroupModelAccessPoliciesForCreate({
        mode: 'selected',
        modelAllowList: ['openai/gpt-4o:free'],
        providerAllowList: ['OpenAI'],
      })
    ).toEqual([
      {
        type: 'model_access',
        data: {
          mode: 'selected',
          model_allow_list: ['openai/gpt-4o'],
          provider_allow_list: ['openai'],
        },
      },
    ]);
  });
});

describe('model access dirty checks', () => {
  it('treats a model access change as dirty and ignores list order or normalization', () => {
    const initial = {
      name: 'Design',
      description: '',
      memberIds: [],
      modelAccess: {
        mode: 'selected' as const,
        modelAllowList: ['anthropic/claude'],
        providerAllowList: ['anthropic'],
      },
    };
    expect(isOrgGroupFormDirty(initial, initial)).toBe(false);
    expect(
      isOrgGroupFormDirty(
        {
          ...initial,
          modelAccess: {
            mode: 'selected',
            modelAllowList: ['anthropic/claude:free', 'anthropic/claude'],
            providerAllowList: ['Anthropic', 'anthropic'],
          },
        },
        initial
      )
    ).toBe(false);
    expect(
      isOrgGroupFormDirty(
        {
          ...initial,
          modelAccess: { mode: 'all', modelAllowList: [], providerAllowList: [] },
        },
        initial
      )
    ).toBe(true);
    expect(
      isOrgGroupFormDirty(
        {
          name: '',
          description: '',
          memberIds: [],
          modelAccess: { mode: 'all', modelAllowList: [], providerAllowList: [] },
        },
        null
      )
    ).toBe(true);
  });
});

describe('selectGroupModelAccessSheetState', () => {
  it('separates loading, error, empty and happy states', () => {
    expect(
      selectGroupModelAccessSheetState({ isPending: true, isError: false, hasData: false }, 0)
    ).toBe('loading');
    expect(
      selectGroupModelAccessSheetState({ isPending: false, isError: true, hasData: false }, 0)
    ).toBe('error');
    expect(
      selectGroupModelAccessSheetState({ isPending: false, isError: false, hasData: true }, 0)
    ).toBe('empty');
    expect(
      selectGroupModelAccessSheetState({ isPending: false, isError: false, hasData: true }, 2)
    ).toBe('happy');
    expect(
      selectGroupModelAccessSheetState({ isPending: false, isError: true, hasData: true }, 2)
    ).toBe('happy');
  });
});
