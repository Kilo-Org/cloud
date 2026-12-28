import { describe, expect, it } from 'vitest';
import {
  CUSTOM_ROUTER_MODEL_PREFIX,
  KILO_AUTO_MODEL_NAMESPACE_PREFIX,
  KILO_AUTO_MODEL_TIERS,
  KILO_AUTO_MODEL_PREFIX,
  KILOCODE_KILO_PROVIDER_PREFIX,
  KILOCLAW_KILO_PROVIDER_PREFIX,
  LATEST_ALIAS_PREFIX,
  ORG_CUSTOM_ROUTER_MODEL_PREFIX,
  RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES,
  RESERVED_USER_CUSTOM_ROUTER_SLUG,
  modelAllowListChanges,
  modelSelectionFromSettings,
  setModelsAllowed,
} from './model-access';

describe('canonical model namespace prefixes', () => {
  it('derives custom-router prefixes from the virtual auto-model namespace', () => {
    expect(KILO_AUTO_MODEL_PREFIX).toBe(KILO_AUTO_MODEL_NAMESPACE_PREFIX);
    expect(CUSTOM_ROUTER_MODEL_PREFIX).toBe(`${KILO_AUTO_MODEL_NAMESPACE_PREFIX}custom/`);
    expect(ORG_CUSTOM_ROUTER_MODEL_PREFIX).toBe(
      `${KILO_AUTO_MODEL_NAMESPACE_PREFIX}custom/${RESERVED_USER_CUSTOM_ROUTER_SLUG}/`
    );
  });

  it('keeps reserved custom LLM prefixes aligned with the Kilo-owned namespaces', () => {
    expect(RESERVED_CUSTOM_LLM_PUBLIC_ID_PREFIXES).toEqual([
      KILOCODE_KILO_PROVIDER_PREFIX,
      KILO_AUTO_MODEL_NAMESPACE_PREFIX,
      KILOCLAW_KILO_PROVIDER_PREFIX,
    ]);
  });

  it('pins the canonical latest-alias prefix', () => {
    expect(LATEST_ALIAS_PREFIX).toBe('~');
  });
});

describe('canonical auto-model tiers', () => {
  it('derives every tier id from the auto-model namespace with unique ids', () => {
    const tiers = Object.values(KILO_AUTO_MODEL_TIERS);
    const ids = tiers.map(tier => tier.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const tier of tiers) {
      expect(tier.id.startsWith(KILO_AUTO_MODEL_NAMESPACE_PREFIX)).toBe(true);
      expect(tier.name.length).toBeGreaterThan(0);
    }
    expect(KILO_AUTO_MODEL_TIERS.organization.id).toBe(`${KILO_AUTO_MODEL_NAMESPACE_PREFIX}org`);
  });
});

describe('organization model access forms', () => {
  it('normalizes pending variants and sends one disable per model', () => {
    const initial = { modelAllowList: ['a/x'], pendingAutoEnable: ['a/x:free', 'b/y:free'] };
    const draft = setModelsAllowed(initial, ['a/x', 'b/y'], false);
    expect(modelAllowListChanges(initial, draft)).toEqual({ enable: [], disable: ['a/x', 'b/y'] });
  });

  const catalog = ['a/x', 'b/y:free', 'b/y'];

  it('trusts initialized selections over denials and keeps IDs outside the visible catalog', () => {
    const settings = {
      model_allow_list: ['hidden/id', 'a/x:free', 'a/x'],
      model_deny_list: ['a/x'],
    };
    expect(modelSelectionFromSettings(settings, catalog)).toEqual({
      modelAllowList: ['a/x', 'hidden/id'],
      pendingAutoEnable: ['b/y'],
    });
  });

  it('distinguishes an explicit deny-all from an omitted list', () => {
    expect(modelSelectionFromSettings({ model_allow_list: [] }, catalog)).toEqual({
      modelAllowList: [],
    });
    expect(
      modelSelectionFromSettings({ model_allow_list: [], model_deny_list: ['a/x'] }, catalog)
    ).toEqual({ modelAllowList: [] });
    expect(modelSelectionFromSettings({}, catalog)).toEqual({ modelAllowList: ['a/x', 'b/y'] });
    expect(
      modelSelectionFromSettings({ model_deny_list: ['a/x:free', 'gone/id'] }, catalog)
    ).toEqual({ modelAllowList: ['b/y'] });
  });

  it('bulk edits affect only the requested models, with one decision per normalized ID', () => {
    const initial = { modelAllowList: ['a/x', 'hidden/id'] };
    const enabled = setModelsAllowed(initial, catalog, true);
    expect(enabled.modelAllowList).toEqual(['a/x', 'b/y', 'hidden/id']);
    const draft = setModelsAllowed(enabled, ['a/x:free'], false);
    expect(draft.modelAllowList).toEqual(['b/y', 'hidden/id']);
    expect(modelAllowListChanges(initial, draft)).toEqual({ enable: ['b/y'], disable: ['a/x'] });
  });

  it('omits model changes for a provider-only save or when toggles cancel out', () => {
    expect(
      modelAllowListChanges(
        { modelAllowList: ['b/y', 'a/x'] },
        { modelAllowList: ['a/x', 'b/y:free', 'b/y'] }
      )
    ).toBeUndefined();
  });

  it('records a pending opt-out only for explicitly targeted models', () => {
    const initial = modelSelectionFromSettings(
      { model_allow_list: ['c/z'], model_deny_list: ['a/x:free'] },
      [...catalog, 'hidden/id']
    );
    expect(modelAllowListChanges(initial, initial)).toBeUndefined();
    const disabled = setModelsAllowed(initial, catalog, false);
    expect(modelAllowListChanges(initial, disabled)).toEqual({ enable: [], disable: ['b/y'] });
    const enabled = setModelsAllowed(disabled, ['b/y'], true);
    expect(modelAllowListChanges(initial, enabled)).toEqual({ enable: ['b/y'], disable: [] });
    expect(setModelsAllowed(enabled, ['b/y:free'], false)).toEqual(disabled);
  });

  it('does not send extra denials when new models are already disabled by policy', () => {
    const initial = modelSelectionFromSettings(
      { model_allow_list: ['a/x'], disable_new_models: true },
      catalog
    );
    expect(modelAllowListChanges(initial, setModelsAllowed(initial, catalog, false))).toEqual({
      enable: [],
      disable: ['a/x'],
    });
  });
});
