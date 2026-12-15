import { describe, expect, it } from 'vitest';
import {
  modelAllowListChanges,
  modelAllowListFromSettings,
  setModelsAllowed,
} from './model-access';

describe('organization model access forms', () => {
  const catalog = ['a/x', 'b/y:free', 'b/y'];

  it('trusts initialized selections over denials and keeps IDs outside the visible catalog', () => {
    const settings = {
      model_allow_list: ['hidden/id', 'a/x:free', 'a/x'],
      model_deny_list: ['a/x'],
    };
    expect(modelAllowListFromSettings(settings, catalog)).toEqual(['a/x', 'hidden/id']);
  });

  it('distinguishes an empty allow list from an uninitialized one', () => {
    expect(modelAllowListFromSettings({ model_allow_list: [] }, catalog)).toEqual([]);
    expect(modelAllowListFromSettings({}, catalog)).toEqual(['a/x', 'b/y']);
    expect(
      modelAllowListFromSettings({ model_deny_list: ['a/x:free', 'gone/id'] }, catalog)
    ).toEqual(['b/y']);
  });

  it('bulk edits affect only the requested models, with one decision per normalized ID', () => {
    const initial = ['a/x', 'hidden/id'];
    const enabled = setModelsAllowed({
      draftModelAllowList: initial,
      modelIds: catalog,
      nextAllowed: true,
    });
    expect(enabled).toEqual(['a/x', 'b/y', 'hidden/id']);
    const draft = setModelsAllowed({
      draftModelAllowList: enabled,
      modelIds: ['a/x:free'],
      nextAllowed: false,
    });
    expect(draft).toEqual(['b/y', 'hidden/id']);
    expect(modelAllowListChanges(initial, draft)).toEqual({ enable: ['b/y'], disable: ['a/x'] });
  });

  it('omits model changes for a provider-only save or when toggles cancel out', () => {
    expect(modelAllowListChanges(['b/y', 'a/x'], ['a/x', 'b/y:free', 'b/y'])).toBeUndefined();
  });
});
