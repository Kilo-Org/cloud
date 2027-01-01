/* eslint-disable max-lines -- one mounted suite covers the save contract, the refusal copy and the two-tab draft rules of one form. */
// The save contract of the providers-and-models form. An organization with no
// saved provider allow list allows every provider, including BYOK-only ones the
// mobile catalog cannot name, so a save that only touched the Models tab must
// omit that list (`updateAllowLists` reads an omitted list as unchanged). An
// edit on the Providers tab writes it, and an empty list is refused because it
// blocks every Kilo route.

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';

import { i18n } from '@/i18n';
import { ModelAccessForm } from './model-access-form';
import {
  type AvailableModel,
  type CatalogModel,
  type ModelAccessDraft,
  setModelsAllowed,
  setProvidersAllowed,
  toggleModel,
  toggleProvider,
} from '@/lib/organization/model-access';
import {
  type ProviderDetailsState,
  type ProviderMetadataState,
} from '@/lib/organization/provider-filters';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';

const saved = vi.hoisted(() => ({ mutateAsync: vi.fn() }));

/**
 * What the durable draft answers. Both states carry `save`/`clear`: the real
 * hook writes through while it still reports `loading`, before the identity or
 * the store has answered.
 */
const draftStore = vi.hoisted(() => ({
  kind: 'loading' as 'loading' | 'ready',
  value: null as unknown,
  save: vi.fn(),
  clear: vi.fn(),
}));

vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgModelAccess: () => ({ mutateAsync: saved.mutateAsync, isPending: false }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1', isLoading: false }),
}));
// The durable draft is the account-scoped encrypted store, which mounts its own
// providers; this suite drives the form's use of it, not the store.
vi.mock('@/lib/persist/use-form-draft', () => ({
  useFormDraft: () =>
    draftStore.kind === 'ready'
      ? {
          kind: 'ready',
          value: draftStore.value,
          save: draftStore.save,
          clear: draftStore.clear,
        }
      : { kind: 'loading', save: draftStore.save, clear: draftStore.clear },
}));
// The real module opens the encrypted SQLCipher store, which this Node project
// cannot import; the form reads only its key helper.
vi.mock('@/lib/persist/drafts', () => ({
  orgModelAccessFormDraftKey: (organizationId: string) => `org-model-access-form:${organizationId}`,
}));
// The screen hands the form the reader's role; this harness passes the money
// role, because this suite's subject is the refusal copy a billing role reads
// and no billing step is rendered here.

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Button', props, props.children as never),
  };
});
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});
vi.mock('@/components/organization/model-access-lists', () => ({
  ModelAllowList: 'ModelAllowList',
  ProviderAllowList: 'ProviderAllowList',
}));
vi.mock('@/components/organization/providers-gateways-section', () => ({
  GatewaySettingsSection: 'GatewaySettingsSection',
}));
vi.mock('@/components/organization/auto-routing-handoff-section', () => ({
  AutoRoutingHandoffSection: 'AutoRoutingHandoffSection',
}));
// The form's leave guard needs a navigator; this suite asserts the save
// contract, the refusal copy and the draft rules, so it stubs the guard and
// ignores the `isDirty` derivation the stub takes no part in.
vi.mock('@/components/profiles/use-metadata-leave-guard', () => ({
  useMetadataLeaveGuard: () => ({
    handleDirtyChange: vi.fn(),
    leaveWithoutAsking: vi.fn(),
    dialog: null,
  }),
}));

function model(id: string, providers: readonly string[]): CatalogModel {
  return { id, name: id, inference_provider_ids: [...providers] } satisfies CatalogModel;
}

const CATALOG = [model('anthropic/claude', ['anthropic']), model('openai/gpt', ['openai'])];

/** The catalog plus a model no saved deny list names, so an edit stays valid. */
const WIDE_CATALOG = [...CATALOG, model('google/gemini', ['google'])];

/** One entry as `organizations.settings.listAvailableModels` answers it. */
function availableModel(id: string, providers: readonly string[]): AvailableModel {
  return {
    id,
    name: id,
    created: 0,
    description: '',
    architecture: { input_modalities: ['text'], output_modalities: ['text'], tokenizer: 'test' },
    top_provider: { is_moderated: false },
    pricing: { prompt: '0', completion: '0' },
    context_length: 0,
    inference_provider_ids: [...providers],
  };
}

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

function element(
  providerAllowList: readonly string[] | undefined,
  overrides: {
    canEdit?: boolean;
    catalogIsPending?: boolean;
    catalogUnavailable?: boolean;
    catalogIsFetching?: boolean;
    onRetryCatalog?: () => void;
    modelAllowList?: readonly string[];
    modelDenyList?: readonly string[];
    disableNewModels?: boolean;
    catalog?: readonly CatalogModel[];
    models?: readonly AvailableModel[];
    providerDetails?: ProviderDetailsState;
    providerDetailsIsFetching?: boolean;
    onRetryProviderDetails?: () => void;
  } = {}
) {
  return createElement(ModelAccessForm, {
    organizationId: 'org-1',
    canEdit: overrides.canEdit ?? true,
    canManageBilling: true,
    models: overrides.models ?? [],
    catalog: overrides.catalogUnavailable === true ? [] : (overrides.catalog ?? CATALOG),
    catalogIsPending: overrides.catalogIsPending ?? false,
    catalogUnavailable: overrides.catalogUnavailable === true,
    catalogIsFetching: overrides.catalogIsFetching ?? false,
    onRetryCatalog: overrides.onRetryCatalog ?? (() => undefined),
    providerAllowList,
    modelAllowList: overrides.modelAllowList,
    modelDenyList: overrides.modelDenyList ?? [],
    disableNewModels: overrides.disableNewModels,
    providerNames: {},
    providerDetails: overrides.providerDetails,
    providerDetailsIsFetching: overrides.providerDetailsIsFetching,
    onRetryProviderDetails: overrides.onRetryProviderDetails,
    gateway: undefined,
    gatewayIsError: false,
    gatewayIsFetching: false,
    onRetryGateway: () => undefined,
  });
}

function render(
  providerAllowList: readonly string[] | undefined,
  overrides: Parameters<typeof element>[1] = {}
) {
  saved.mutateAsync.mockImplementation(input => Promise.resolve({ settings: input }));
  act(() => {
    renderer = TestRenderer.create(element(providerAllowList, overrides));
  });
  if (!renderer) {
    throw new Error('Missing form renderer');
  }
  return renderer.root;
}

/** Render the same form again with the catalog now loaded. */
function renderWithCatalog(
  providerAllowList: readonly string[] | undefined,
  overrides: Parameters<typeof element>[1] = {}
) {
  if (!renderer) {
    throw new Error('Missing form renderer');
  }
  act(() => {
    renderer?.update(element(providerAllowList, overrides));
  });
  return renderer.root;
}

/** Re-render the same form, so a mocked draft load can land after mount. */
function rerender(
  providerAllowList: readonly string[] | undefined,
  overrides: { canEdit?: boolean } = {}
) {
  if (!renderer) {
    throw new Error('Missing form renderer');
  }
  act(() => {
    renderer?.update(element(providerAllowList, overrides));
  });
  return renderer.root;
}

function list(root: ReactTestInstance, type: 'ModelAllowList' | 'ProviderAllowList') {
  return root.findByType(type as never);
}

function modelDraft(root: ReactTestInstance) {
  return list(root, 'ModelAllowList').props.draft as ModelAccessDraft;
}

function selectTab(root: ReactTestInstance, tab: 'models' | 'providers') {
  act(() => {
    (root.findByType('SegmentedControl' as never).props.onChange as (next: string) => void)(tab);
  });
}

function changeDraft(root: ReactTestInstance, next: ModelAccessDraft) {
  act(() => {
    (
      root.findByType('ModelAllowList' as never).props.onChange as (draft: ModelAccessDraft) => void
    )(next);
  });
}

function changeProviders(root: ReactTestInstance, next: ModelAccessDraft) {
  act(() => {
    (
      root.findByType('ProviderAllowList' as never).props.onChange as (
        draft: ModelAccessDraft
      ) => void
    )(next);
  });
}

async function pressSave(root: ReactTestInstance) {
  const buttons = root.findAllByType('Button' as never);
  const save = buttons.at(-1);
  if (!save) {
    throw new Error('save button not found');
  }
  await act(async () => {
    (save.props.onPress as () => void)();
    await Promise.resolve();
  });
  return save;
}

/** The Cancel action: the outline button the form draws beside Save. */
function pressCancel(root: ReactTestInstance) {
  const cancel = root
    .findAllByType('Button' as never)
    .find(node => node.props.variant === 'outline');
  if (!cancel) {
    throw new Error('cancel button not found');
  }
  act(() => {
    (cancel.props.onPress as () => void)();
  });
}

function statusMessage(root: ReactTestInstance): unknown {
  return root.findByType('AccessibleStatus' as never).props.message;
}

/** The one button that carries `label`, so a state's way out is unambiguous. */
function buttonWithLabel(root: ReactTestInstance, label: string) {
  const button = root
    .findAllByType('Button' as never)
    .find(node =>
      node.findAllByType('Text' as never).some(child => child.props.children === label)
    );
  if (button === undefined) {
    throw new Error(`button ${label} missing`);
  }
  return button;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  saved.mutateAsync.mockReset();
  draftStore.kind = 'loading';
  draftStore.value = null;
  draftStore.save.mockReset();
  draftStore.clear.mockReset();
});

describe('ModelAccessForm work reuse', () => {
  it('does not rescan or sort the catalog on model toggles and tab switches', () => {
    const reads = { count: 0 };
    const countedModel = (id: string, providers: readonly string[]): CatalogModel => ({
      name: id,
      get id() {
        reads.count += 1;
        return id;
      },
      get inference_provider_ids() {
        reads.count += 1;
        return [...providers];
      },
    });
    const catalog = Array.from({ length: 64 }, (_, index) =>
      countedModel(`provider${index}/model-${index}`, [`provider${index}`])
    );
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      const root = render(undefined, { catalog });
      const afterMount = reads.count;
      expect(afterMount).toBeGreaterThan(0);
      compare.mockClear();

      changeDraft(root, toggleModel(modelDraft(root), 'provider0/model-0', false));
      changeDraft(root, toggleModel(modelDraft(root), 'provider1/model-1', false));
      selectTab(root, 'providers');
      selectTab(root, 'models');

      expect(reads.count).toBe(afterMount);
      for (const call of compare.mock.calls) {
        expect(
          call.some(argument => typeof argument === 'string' && /^provider\d+$/.test(argument))
        ).toBe(false);
      }
    } finally {
      compare.mockRestore();
    }
  });
});

describe('ModelAccessForm save', () => {
  it('persists and sends an explicit bulk disable for an unseen model even though it starts off', async () => {
    const root = render(undefined, {
      catalog: WIDE_CATALOG,
      modelAllowList: ['anthropic/claude'],
      modelDenyList: ['google/gemini:free'],
      disableNewModels: false,
    });
    expect(modelDraft(root).modelAllowList).toEqual(['anthropic/claude']);
    changeDraft(
      root,
      setModelsAllowed(modelDraft(root), ['google/gemini', 'openai/gpt:free', 'openai/gpt'], false)
    );
    expect(buttonWithLabel(root, i18n.t('common.save')).props.disabled).toBe(false);
    const changes = { enable: [], disable: ['openai/gpt'] };
    expect(draftStore.save).toHaveBeenCalledWith({ modelChanges: changes });
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: changes,
    });
  });

  it('keeps a deliberate on-then-off choice for an unseen model across a catalog gap', async () => {
    const policy = { modelAllowList: ['anthropic/claude'], disableNewModels: false };
    const root = render(undefined, policy);
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', true));
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt:free', false));
    renderWithCatalog(undefined, { ...policy, catalogUnavailable: true });
    renderWithCatalog(undefined, { ...policy, catalog: WIDE_CATALOG });
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('restores an explicit disable before the catalog loads without disabling other new models', async () => {
    const policy = { modelAllowList: ['anthropic/claude'] };
    draftStore.kind = 'ready';
    draftStore.value = { modelChanges: { enable: [], disable: ['openai/gpt:free'] } };
    const root = render(undefined, { ...policy, catalogUnavailable: true });
    renderWithCatalog(undefined, { ...policy, catalog: WIDE_CATALOG });
    expect(modelDraft(root).pendingAutoEnable).toEqual(['google/gemini']);
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('rebases the legacy fallback and new-model setting even when the enabled ids stay the same', () => {
    const root = render(undefined, { modelDenyList: ['openai/gpt'] });
    const disable = () => {
      changeDraft(root, setModelsAllowed(modelDraft(root), ['openai/gpt'], false));
    };
    const saveDisabled = () => buttonWithLabel(root, i18n.t('common.save')).props.disabled;
    disable();
    expect(saveDisabled()).toBe(true);
    renderWithCatalog(undefined, { modelAllowList: ['anthropic/claude'], disableNewModels: true });
    disable();
    expect(saveDisabled()).toBe(true);
    renderWithCatalog(undefined, { modelAllowList: ['anthropic/claude'], disableNewModels: false });
    expect(saveDisabled()).toBe(true);
    disable();
    expect(saveDisabled()).toBe(false);
    renderWithCatalog(undefined, {
      modelAllowList: ['anthropic/claude'],
      modelDenyList: ['openai/gpt:free'],
    });
    expect(saveDisabled()).toBe(true);
  });

  it('counts pending auto-enable models when aggregating provider policy metadata', () => {
    const providerDetails: ProviderDetailsState = {
      status: 'ready',
      providers: [
        {
          slug: 'openai',
          displayName: 'OpenAI',
          headquarters: 'US',
          byokOnly: false,
          noTraining: true,
          zdr: true,
          safetyRetention: false,
          models: [
            {
              modelId: 'openai/gpt',
              variantId: 'openai/gpt',
              modelName: 'GPT',
              description: '',
              author: 'OpenAI',
              inputModalities: ['text'],
              outputModalities: ['text'],
              promptPrice: '0',
              completionPrice: '0',
              noTraining: true,
              zdr: true,
              safetyRetention: false,
              openRouterRequired: false,
              inferenceRegions: [],
            },
          ],
        },
      ],
    };
    const root = render(undefined, {
      catalog: CATALOG,
      modelAllowList: ['anthropic/claude'],
      disableNewModels: false,
      providerDetails,
    });

    selectTab(root, 'providers');
    const metadata = list(root, 'ProviderAllowList').props.metadata as ProviderMetadataState;
    expect(metadata).toMatchObject({ status: 'ready' });
    if (metadata.status === 'ready') {
      expect(metadata.bySlug.get('openai')).toMatchObject({
        noTraining: true,
        zdr: true,
      });
    }
  });

  it('uses the saved new-model setting after a provider-only save without sending pending ids', async () => {
    const root = render(undefined, {
      modelAllowList: ['anthropic/claude'],
      disableNewModels: false,
    });
    expect(modelDraft(root).pendingAutoEnable).toEqual(['openai/gpt']);
    selectTab(root, 'providers');
    const draft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(draft, 'openai', false));
    saved.mutateAsync.mockResolvedValueOnce({
      settings: {
        provider_allow_list: ['anthropic'],
        model_allow_list: ['anthropic/claude'],
        disable_new_models: true,
      },
    });
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
    });
    selectTab(root, 'models');
    expect(modelDraft(root).pendingAutoEnable).toBeUndefined();
    expect(buttonWithLabel(root, i18n.t('common.save')).props.disabled).toBe(true);
  });

  it('rebases only explicit changes while another admin changes an unrelated model', async () => {
    const root = render(undefined, {
      catalog: WIDE_CATALOG,
      modelAllowList: ['anthropic/claude', 'openai/gpt:free'],
      modelDenyList: ['openai/gpt'],
    });
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));
    renderWithCatalog(undefined, {
      catalog: WIDE_CATALOG,
      modelAllowList: ['anthropic/claude', 'openai/gpt', 'google/gemini'],
    });
    expect(modelDraft(root).modelAllowList).toEqual(['anthropic/claude', 'google/gemini']);
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('adopts server-classified models after save and stays clean', async () => {
    const root = render(undefined, { catalog: WIDE_CATALOG, modelAllowList: ['anthropic/claude'] });
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt:free', true));
    saved.mutateAsync.mockResolvedValueOnce({
      settings: { model_allow_list: ['anthropic/claude', 'google/gemini', 'openai/gpt'] },
    });
    await pressSave(root);
    expect(modelDraft(root).modelAllowList).toEqual([
      'anthropic/claude',
      'google/gemini',
      'openai/gpt',
    ]);
    expect(buttonWithLabel(root, i18n.t('common.save')).props.disabled).toBe(true);
  });

  it('keeps a provider-only edit model-free across a policy and catalog refresh', async () => {
    const root = render(undefined);
    selectTab(root, 'providers');
    const draft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(draft, 'openai', false));
    renderWithCatalog(undefined, { catalog: WIDE_CATALOG, modelAllowList: ['anthropic/claude'] });
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
    });
  });

  it('enables a model missing from an initialized empty allow list', async () => {
    const root = render(undefined, { modelAllowList: [], modelDenyList: [] });
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'openai/gpt:free', true));
    expect(buttonWithLabel(root, i18n.t('common.save')).props.disabled).toBe(false);
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: ['openai/gpt'], disable: [] },
    });
  });

  it('omits provider_allow_list when an absent list was not edited', async () => {
    const root = render(undefined);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);

    expect(saved.mutateAsync).toHaveBeenCalledTimes(1);
    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('sends no model fields for a provider-only save', async () => {
    const root = render(undefined);
    selectTab(root, 'providers');
    const providersDraft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(providersDraft, 'openai', false));
    await pressSave(root);

    expect(saved.mutateAsync).toHaveBeenCalledTimes(1);
    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
    });
  });

  it('writes the whole list once the Providers tab changed', async () => {
    const root = render(undefined);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    selectTab(root, 'providers');
    const providersDraft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    act(() => {
      (list(root, 'ProviderAllowList').props.onChange as (next: ModelAccessDraft) => void)(
        toggleProvider(providersDraft, 'openai', false)
      );
    });
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('always writes a list the organization already saved', async () => {
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('refuses an empty list that would block every route', async () => {
    const root = render(undefined);
    selectTab(root, 'providers');
    const providersDraft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    act(() => {
      (list(root, 'ProviderAllowList').props.onChange as (next: ModelAccessDraft) => void)(
        setProvidersAllowed(providersDraft, providersDraft.providerAllowList, false)
      );
    });

    const save = await pressSave(root);

    expect(save.props.disabled).toBe(true);
    expect(saved.mutateAsync).not.toHaveBeenCalled();
    expect(String(statusMessage(root))).toContain('Allow at least one provider');
  });

  it.each(['hasUserByokAvailable', 'isCustomLlm'] as const)(
    'allows disabling the last catalog model while a dedicated %s route remains',
    async flag => {
      const root = render(undefined, {
        models: [{ ...availableModel('dedicated/one:free', []), [flag]: true }],
        modelAllowList: ['openai/gpt'],
      });
      changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt:exacto', false));
      await pressSave(root);
      expect(saved.mutateAsync).toHaveBeenCalledWith({
        organizationId: 'org-1',
        model_changes: { enable: [], disable: ['openai/gpt'] },
      });
    }
  );

  it('does not count a virtual router or a disabled public BYOK-capable row as a remaining route', async () => {
    const root = render(undefined, {
      models: [
        availableModel('kilo-auto/free', []),
        { ...availableModel('anthropic/claude:free', ['anthropic']), hasUserByokAvailable: true },
      ],
      modelAllowList: ['openai/gpt', 'kilo-auto/free'],
    });
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));
    const save = await pressSave(root);
    expect(save.props.disabled).toBe(true);
    expect(saved.mutateAsync).not.toHaveBeenCalled();
    expect(String(statusMessage(root))).toContain('Leave at least one model on');
  });

  it('refuses two taps that would deny every model', async () => {
    const root = render(undefined);
    const draft = modelDraft(root);

    changeDraft(root, setModelsAllowed(draft, ['anthropic/claude', 'openai/gpt'], false));

    const save = await pressSave(root);

    expect(save.props.disabled).toBe(true);
    expect(saved.mutateAsync).not.toHaveBeenCalled();
    expect(String(statusMessage(root))).toContain('Leave at least one model on');
  });

  it('locks tab changes while a save is in flight so its result stays visible', async () => {
    const root = render(undefined);
    let settle: ((value: unknown) => void) | undefined = undefined;
    saved.mutateAsync.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          settle = resolve;
        })
    );
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));
    await pressSave(root);

    const control = root.findByType('SegmentedControl' as never);
    expect(control.props.disabled).toBe(true);
    act(() => {
      (control.props.onChange as (next: string) => void)('auto-routing');
    });
    expect(root.findAllByType('AutoRoutingHandoffSection' as never)).toHaveLength(0);

    await act(async () => {
      settle?.({
        settings: {
          provider_allow_list: undefined,
          model_allow_list: ['anthropic/claude'],
          model_deny_list: [],
          disable_new_models: false,
        },
      });
      await Promise.resolve();
    });
    expect(root.findByType('SegmentedControl' as never).props.disabled).toBe(false);
  });
});

describe('ModelAccessForm with a pending catalog', () => {
  const MODELS = [
    availableModel('anthropic/claude', ['anthropic']),
    availableModel('openai/gpt', ['openai']),
  ];

  it('renders no notice or caption, keeps provider switches locked, and saves model edits', async () => {
    const root = render(['anthropic'], {
      catalog: [],
      catalogIsPending: true,
      models: MODELS,
      modelAllowList: ['anthropic/claude', 'openai/gpt'],
    });

    const texts = () => root.findAllByType('Text' as never).map(node => node.props.children);
    expect(texts()).not.toContain(i18n.t('organizationModelAccess.providersUnavailable'));
    expect(texts()).not.toContain(i18n.t('organizationModelAccess.catalogUnavailable'));

    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));
    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.disabled).toBe(true);
    expect(texts()).not.toContain(i18n.t('organizationModelAccess.providersNeedCatalog'));

    selectTab(root, 'models');
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('rebases in place and preserves an in-flight model edit when the catalog arrives', () => {
    const root = render(['anthropic'], {
      catalog: [],
      catalogIsPending: true,
      models: MODELS,
    });
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));

    const mounted = renderWithCatalog(['anthropic'], {
      catalog: WIDE_CATALOG,
      catalogIsPending: false,
      models: MODELS,
    });

    expect(modelDraft(mounted).modelAllowList).toEqual(['anthropic/claude', 'google/gemini']);
    selectTab(mounted, 'providers');
    expect(list(mounted, 'ProviderAllowList').props.disabled).toBe(false);
  });

  it('keeps the failure notice and loading retry visible while the retry runs', () => {
    const root = render(['anthropic'], { catalogUnavailable: true });
    expect(buttonWithLabel(root, i18n.t('common.retry')).props.loading).toBe(false);

    renderWithCatalog(['anthropic'], {
      catalog: [],
      catalogIsPending: true,
      catalogIsFetching: true,
    });

    const texts = root.findAllByType('Text' as never).map(node => node.props.children);
    expect(texts).toContain(i18n.t('organizationModelAccess.catalogUnavailable'));
    expect(buttonWithLabel(root, i18n.t('common.retry')).props.loading).toBe(true);
  });
});

describe('ModelAccessForm without the catalog', () => {
  it('keeps a legacy model edit through a catalog gap and adds newly loaded rows without editing them', async () => {
    const root = render(undefined);
    changeDraft(root, toggleModel(modelDraft(root), 'openai/gpt', false));
    renderWithCatalog(undefined, { catalogUnavailable: true });
    expect(buttonWithLabel(root, i18n.t('common.save')).props.disabled).toBe(false);
    renderWithCatalog(undefined, { catalog: WIDE_CATALOG });
    expect(modelDraft(root).modelAllowList).toEqual(['anthropic/claude', 'google/gemini']);
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('restores an edit made on partial data without narrowing either list', async () => {
    draftStore.kind = 'ready';
    draftStore.value = { modelChanges: { enable: ['openai/gpt:free'], disable: [] } };
    const root = render(undefined, { catalogUnavailable: true, modelDenyList: ['openai/gpt'] });
    renderWithCatalog(undefined, { catalog: WIDE_CATALOG, modelDenyList: ['openai/gpt'] });
    expect(modelDraft(root).modelAllowList).toEqual([
      'anthropic/claude',
      'google/gemini',
      'openai/gpt',
    ]);
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      model_changes: { enable: ['openai/gpt'], disable: [] },
    });
  });

  it('keeps the saved lists editable and offers a retry instead of a full-screen error', async () => {
    const onRetryCatalog = vi.fn<() => void>();
    const root = render(['anthropic'], { catalogUnavailable: true, onRetryCatalog });

    const copy = root
      .findAllByType('Text' as never)
      .map(node => node.props.children)
      .find(value => typeof value === 'string' && value.includes('full model catalog'));
    expect(copy).toBeDefined();
    expect(modelDraft(root)).toBeDefined();
    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic']);

    const buttons = root.findAllByType('Button' as never);
    const retry = buttons[0];
    if (retry === undefined) {
      throw new Error('retry button missing');
    }
    await act(async () => {
      (retry.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(onRetryCatalog).toHaveBeenCalledTimes(1);
  });

  it('locks the Providers tab and saves no provider list while the catalog is unavailable', async () => {
    // A saved slug is what gives the locked tab a row to hold: without the
    // catalog and without a saved list the tab has no rows at all, so it renders
    // no list at all.
    const root = render(['anthropic'], {
      catalogUnavailable: true,
      modelAllowList: ['anthropic/claude'],
    });

    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.disabled).toBe(true);
    const notice = root
      .findAllByType('Text' as never)
      .map(node => node.props.children)
      .find(value => typeof value === 'string' && value.includes('read-only until'));
    expect(notice).toBeDefined();

    selectTab(root, 'models');
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'anthropic/claude', false));
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['anthropic/claude'] },
    });
  });

  it('leaves a saved provider list alone while the catalog is unavailable', async () => {
    const root = render(['anthropic'], {
      catalogUnavailable: true,
      modelAllowList: ['openai/gpt'],
    });
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('rebases the provider rows on the whole catalog once it loads', async () => {
    render(undefined, { catalogUnavailable: true });
    const root = renderWithCatalog(undefined);

    selectTab(root, 'providers');
    const providers = root.findByType('ProviderAllowList' as never);
    expect(providers.props.providers).toEqual(['anthropic', 'openai']);
    expect(providers.props.disabled).toBe(false);

    act(() => {
      (providers.props.onChange as (draft: ModelAccessDraft) => void)(
        toggleProvider(providers.props.draft as ModelAccessDraft, 'openai', false)
      );
    });
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
    });
  });
});

describe('ModelAccessForm with both rebases in one render', () => {
  it('keeps the deny list a refetch brought when the catalog arrives with it', async () => {
    // The catalog can arrive in the same payload update as a newer saved deny
    // list, so both rebases land in one render.
    render(undefined, { catalogUnavailable: true, catalog: WIDE_CATALOG });
    const root = renderWithCatalog(undefined, {
      modelDenyList: ['openai/gpt'],
      catalog: WIDE_CATALOG,
    });

    selectTab(root, 'providers');
    const providerRowsShown = list(root, 'ProviderAllowList').props.providers;
    expect(providerRowsShown).toEqual(['anthropic', 'google', 'openai']);
    selectTab(root, 'models');
    const draft = modelDraft(root);
    expect(draft.modelAllowList).toEqual(['anthropic/claude', 'google/gemini']);

    // The form is clean on what the server answered, so save is off.
    const cleanSave = root.findAllByType('Button' as never).at(-1);
    expect(cleanSave?.props.disabled).toBe(true);

    // The refetch is not part of this edit.
    changeDraft(root, toggleModel(draft, 'anthropic/claude', false));
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['anthropic/claude'] },
    });
  });
});

describe('ModelAccessForm save copy', () => {
  it('shows the localized trial-ended line for the lapsed-plan refusal', async () => {
    const root = render(undefined);
    saved.mutateAsync.mockRejectedValue(
      Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
        data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
      })
    );
    const draft = modelDraft(root);

    changeDraft(root, setModelsAllowed(draft, ['anthropic/claude'], false));
    await pressSave(root);

    // The form renders no billing step beside the failure line, so even the
    // role that can change the plan reads the sentence that names the
    // destination instead of one that claims an owner must act.
    expect(String(statusMessage(root))).toBe(
      i18n.t('common.organizationTrialEndedBillingAtKiloAi')
    );
  });

  it('falls back to the status-failed line for an unrecognized refusal', async () => {
    const root = render(undefined);
    saved.mutateAsync.mockRejectedValue(
      Object.assign(new Error('Failed to update allow lists'), {
        data: { code: 'PATCH_FAILED', message: 'Failed to update allow lists' },
      })
    );
    const draft = modelDraft(root);

    changeDraft(root, setModelsAllowed(draft, ['anthropic/claude'], false));
    await pressSave(root);

    expect(String(statusMessage(root))).toBe(i18n.t('organizationGuardrails.statusFailed'));
  });
});

describe('ModelAccessForm with no provider rows', () => {
  // The rows come from the gateway catalog plus the saved list, so an empty row
  // set means that data has not arrived. The screen must say so at the top and
  // offer the catalog retry, and the Providers tab must not render a list whose
  // only row would read as an organization policy that allows no provider.
  it('offers the catalog retry at the top and no empty provider list', async () => {
    const onRetryCatalog = vi.fn<() => void>();
    const root = render(undefined, { catalog: [], onRetryCatalog });

    // The notice is screen-level, so it is on the default tab already. It reads
    // as body text on the warning tile, not as a muted caption.
    const noticeText = root
      .findAllByType('Text' as never)
      .find(node => node.props.children === i18n.t('organizationModelAccess.providersUnavailable'));
    expect(noticeText?.props.variant).not.toBe('caption');
    expect(noticeText?.props.className).toContain('text-foreground');
    const noticeTile = root
      .findAllByType('View' as never)
      .find(node => String(node.props.className).includes('bg-warn-tile-bg'));
    expect(noticeTile?.props.className).toContain('border-warn-tile-border');

    selectTab(root, 'providers');
    expect(root.findAllByType('ProviderAllowList' as never)).toHaveLength(0);

    const retry = buttonWithLabel(root, i18n.t('common.retry'));
    expect(retry.props.loading).toBe(false);
    await act(async () => {
      (retry.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(onRetryCatalog).toHaveBeenCalledTimes(1);
  });

  it('saves no provider list when the row set empties under an edited draft', async () => {
    // The gateway's provider data disappears after an edit: the baseline rebases
    // to the empty rows while the draft keeps the providers the admin saw, so
    // the next save must leave the stored allow list alone.
    const root = render(undefined);
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'openai/gpt', false));

    renderWithCatalog(undefined, {
      catalog: [model('openai/gpt', []), model('anthropic/claude', [])],
    });

    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('rebases the provider list when the rows arrive under an edited draft', async () => {
    // The draft started while the gateway named no provider. The rows arrive
    // with a model edit in flight: the provider list must rebase to the catalog,
    // or Save stays blocked and the first toggle writes a narrow list.
    const root = render(undefined, {
      catalog: [model('openai/gpt', []), model('anthropic/claude', [])],
    });
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'openai/gpt', false));

    renderWithCatalog(undefined, { catalog: CATALOG });
    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic', 'openai']);
    selectTab(root, 'models');

    await pressSave(root);

    expect(saved.mutateAsync).toHaveBeenCalledTimes(1);
    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('keeps a provider toggle made while the rows were complete', async () => {
    // The admin turns a provider off, the gateway's provider data disappears,
    // and it comes back: the toggle was made against the whole catalog, so the
    // arrival rebase must not discard it.
    const root = render(undefined);
    selectTab(root, 'providers');
    const draft = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    (list(root, 'ProviderAllowList').props.onChange as (next: ModelAccessDraft) => void)(
      toggleProvider(draft, 'openai', false)
    );
    selectTab(root, 'models');

    renderWithCatalog(undefined, {
      catalog: [model('openai/gpt', []), model('anthropic/claude', [])],
    });
    renderWithCatalog(undefined, { catalog: CATALOG });

    await pressSave(root);

    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic'],
    });
  });

  it('takes the arriving catalog after a reverted provider toggle', () => {
    // A switch turned off and back on leaves no choice behind, so a later row
    // gap must not keep the pre-gap list against the arriving catalog.
    const root = render(undefined);
    selectTab(root, 'providers');
    const start = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(start, 'openai', false));
    const off = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    expect(off.providerAllowList).toEqual(['anthropic']);
    changeProviders(root, toggleProvider(off, 'openai', true));
    const reverted = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    expect(reverted.providerAllowList).toEqual(['anthropic', 'openai']);
    selectTab(root, 'models');
    // A model edit keeps the form dirty, so the draft itself survives the gap.
    changeDraft(root, toggleModel(reverted, 'anthropic/claude', false));

    renderWithCatalog(undefined, {
      catalog: [model('openai/gpt', []), model('anthropic/claude', [])],
    });
    renderWithCatalog(undefined, { catalog: WIDE_CATALOG });

    selectTab(root, 'providers');
    const arrived = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;

    expect(arrived.providerAllowList).toEqual(['anthropic', 'google', 'openai']);
  });

  it('shows the retry as loading while the catalog request runs', () => {
    const root = render(undefined, { catalog: [], catalogIsFetching: true });

    expect(buttonWithLabel(root, i18n.t('common.retry')).props.loading).toBe(true);
  });

  it('keeps a saved provider row the catalog does not name', () => {
    const root = render(['anthropic'], { catalog: [] });

    selectTab(root, 'providers');

    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic']);
    // A saved slug is the only row and covers no provider the catalog left out,
    // so the tab says the provider list did not load instead of passing the row
    // off as the whole universe.
    expect(root.findAllByType('Text' as never).map(node => node.props.children)).toContain(
      i18n.t('organizationModelAccess.providersUnavailable')
    );
  });
});

describe('ModelAccessForm with a catalog that names no provider', () => {
  // The catalog's own provider slugs are the phone's only provider evidence. A
  // saved slug gives the tab a row to hold, but it says nothing about the
  // providers a policy filter dropped, so the rows are not the whole universe:
  // the tab stays read-only and a save leaves the stored list alone.
  const UNNAMED = [model('anthropic/claude', []), model('openai/gpt', [])];

  it('keeps the saved rows visible and locked until the catalog names providers', () => {
    const root = render(['anthropic', 'openai'], { catalog: UNNAMED });

    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic', 'openai']);
    expect(list(root, 'ProviderAllowList').props.disabled).toBe(true);
    expect(root.findAllByType('Text' as never).map(node => node.props.children)).toContain(
      i18n.t('organizationModelAccess.providersNeedCatalog')
    );
    // The caption sends the reader to the retry above, so the notice tile that
    // carries the Retry button shows here even though the saved list gave the
    // tab rows.
    expect(root.findAllByType('Text' as never).map(node => node.props.children)).toContain(
      i18n.t('organizationModelAccess.providersUnavailable')
    );
  });

  it('writes no provider list when only the organization own models name a provider', async () => {
    // The saved policy holds no provider list, so a save may omit it; the rows
    // are the organization's own models alone, which drop every provider a
    // policy filter hides. Writing them would persist that narrow list as the
    // organization's whole allow list, so the save leaves the stored one unset.
    const root = render(undefined, {
      catalog: [model('anthropic/claude', []), model('openai/gpt', [])],
      models: [availableModel('anthropic/claude-sonnet', ['anthropic'])],
    });

    selectTab(root, 'providers');
    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic']);
    selectTab(root, 'models');
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);

    expect(saved.mutateAsync).toHaveBeenCalledTimes(1);
    expect(saved.mutateAsync.mock.calls[0]?.[0]).toEqual({
      organizationId: 'org-1',
      model_changes: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('refuses a provider edit when a refetch names no provider', async () => {
    // The admin turns a provider off against the whole catalog, and a refetch
    // answers no provider ids. The rows behind the edit are no longer the whole
    // universe, so the save cannot write them and must not report the edit as
    // saved: it is refused until the catalog names providers again.
    const root = render(['anthropic', 'openai']);

    selectTab(root, 'providers');
    const start = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(start, 'openai', false));
    renderWithCatalog(['anthropic', 'openai'], { catalog: UNNAMED });
    await pressSave(root);

    expect(saved.mutateAsync).not.toHaveBeenCalled();
    expect(statusMessage(root)).toBe(i18n.t('organizationModelAccess.providersNeedCatalog'));
    // The status line under the tabs carries that sentence, so the list must
    // not print the same sentence again as its caption. The status is stubbed
    // to a non-Text node here, so no Text may hold the sentence at all.
    const rendered = root
      .findAllByType('Text' as never)
      .filter(
        node => node.props.children === i18n.t('organizationModelAccess.providersNeedCatalog')
      );
    expect(rendered).toHaveLength(0);
  });

  it('keeps the read-only caption when a failed save owns the status line', async () => {
    // A failure outranks the refusal in the status line, so the sentence that
    // explains the disabled switches has no other home: the caption must stay.
    // The order matters: an edit retires an earlier failure, so the failed save
    // has to come after the provider toggle.
    const root = render(['anthropic', 'openai']);
    saved.mutateAsync.mockRejectedValueOnce(
      Object.assign(new Error('Failed to update allow lists'), {
        data: { code: 'INTERNAL_SERVER_ERROR', message: 'Failed to update allow lists' },
      })
    );

    selectTab(root, 'providers');
    changeProviders(
      root,
      toggleProvider(
        list(root, 'ProviderAllowList').props.draft as ModelAccessDraft,
        'openai',
        false
      )
    );
    await pressSave(root);
    expect(saved.mutateAsync).toHaveBeenCalledTimes(1);

    renderWithCatalog(['anthropic', 'openai'], { catalog: UNNAMED });

    expect(String(statusMessage(root))).not.toBe(
      i18n.t('organizationModelAccess.providersNeedCatalog')
    );
    expect(statusMessage(root)).toBeDefined();
    const rendered = root
      .findAllByType('Text' as never)
      .filter(
        node => node.props.children === i18n.t('organizationModelAccess.providersNeedCatalog')
      );
    expect(rendered).toHaveLength(1);
  });
});

describe('ModelAccessForm with a catalog that names every provider', () => {
  it('keeps a provider saved off as a row with its switch off, and allows it again', async () => {
    // The finding's own promise: the catalog names the provider, so turning it
    // off writes the list without it while the row stays, switched off, and the
    // same row turns it back on.
    const root = render(['anthropic', 'openai']);

    selectTab(root, 'providers');
    const start = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    changeProviders(root, toggleProvider(start, 'openai', false));
    await pressSave(root);

    // The form rebases on the saved policy, and the row the provider lost is
    // still there: rows come from the catalog plus the saved list. A row's
    // switch reads the draft, so the row listed without `openai` is the switch
    // drawn off.
    expect(list(root, 'ProviderAllowList').props.providers).toEqual(['anthropic', 'openai']);
    const off = list(root, 'ProviderAllowList').props.draft as ModelAccessDraft;
    expect(off.providerAllowList).toEqual(['anthropic']);

    changeProviders(root, toggleProvider(off, 'openai', true));
    await pressSave(root);

    expect(saved.mutateAsync.mock.calls.at(-1)?.[0]).toEqual({
      organizationId: 'org-1',
      provider_allow_list: ['anthropic', 'openai'],
    });
  });
});

describe('ModelAccessForm durable draft', () => {
  it('seeds an untouched form from the stored draft', () => {
    const stored = {
      providerAllowList: ['openai'],
      modelChanges: { enable: [], disable: ['anthropic/claude'] },
    };
    draftStore.kind = 'ready';
    draftStore.value = stored;

    const root = render(['anthropic']);

    expect(modelDraft(root)).toEqual({
      providerAllowList: ['openai'],
      modelAllowList: ['openai/gpt'],
    });
    // The restored lists differ from the saved ones, so the save is armed.
    expect(root.findAllByType('Button' as never).at(-1)?.props.disabled).toBe(false);
    // Nothing was typed, so nothing is written back over the restored draft.
    expect(draftStore.save).not.toHaveBeenCalled();
  });

  it('keeps an edit made before the stored draft lands', () => {
    const root = render(['anthropic']);
    const draft = modelDraft(root);
    changeDraft(root, toggleModel(draft, 'openai/gpt', false));

    // The hook writes through while it still reports `loading`, so the edit
    // reached the store before the load settled.
    expect(draftStore.save).toHaveBeenCalledTimes(1);
    expect(draftStore.save.mock.calls[0]?.[0]).toEqual({
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });

    // The load settles after the edit: the person's change wins.
    draftStore.kind = 'ready';
    draftStore.value = { modelChanges: { enable: [], disable: ['anthropic/claude'] } };
    const rerendered = rerender(['anthropic']);

    expect(modelDraft(rerendered)).toEqual({
      providerAllowList: ['anthropic'],
      modelAllowList: ['anthropic/claude'],
    });
  });

  it('keeps the tab the person chose when the stored draft lands afterwards', () => {
    const root = render(['anthropic']);
    selectTab(root, 'providers');

    draftStore.kind = 'ready';
    draftStore.value = { providerAllowList: ['openai'], modelChanges: { enable: [], disable: [] } };
    const rerendered = rerender(['anthropic']);
    selectTab(rerendered, 'models');

    expect(modelDraft(rerendered)).toEqual({
      providerAllowList: ['anthropic'],
      modelAllowList: ['anthropic/claude', 'openai/gpt'],
    });
  });

  it('keeps a restored provider list when the catalog arrives afterwards', () => {
    // The store answers before the catalog does: the draft restores onto the
    // provisional rows, and the catalog's arrival must not overwrite it with
    // the saved list.
    draftStore.kind = 'ready';
    draftStore.value = { providerAllowList: ['openai'], modelChanges: { enable: [], disable: [] } };
    render(['anthropic'], { catalogUnavailable: true });

    const root = renderWithCatalog(['anthropic']);
    selectTab(root, 'providers');
    const providers = list(root, 'ProviderAllowList');

    expect(providers.props.providers).toEqual(['anthropic', 'openai']);
    expect((providers.props.draft as ModelAccessDraft).providerAllowList).toEqual(['openai']);
  });

  it('persists only explicit changes on every edit', () => {
    draftStore.kind = 'ready';
    draftStore.value = null;
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));

    expect(draftStore.save).toHaveBeenCalledTimes(1);
    expect(draftStore.save.mock.calls[0]?.[0]).toEqual({
      modelChanges: { enable: [], disable: ['openai/gpt'] },
    });
  });

  it('clears the stored draft once a save settles', async () => {
    draftStore.kind = 'ready';
    draftStore.value = null;
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);
    await act(async () => {
      await Promise.resolve();
    });

    expect(draftStore.clear).toHaveBeenCalledTimes(1);
  });

  it('clears the stored draft when a save settles before the draft answers', async () => {
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    await pressSave(root);
    await act(async () => {
      await Promise.resolve();
    });

    expect(draftStore.clear).toHaveBeenCalledTimes(1);
  });

  it('drops the stored draft on Cancel before the draft answers', () => {
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    pressCancel(root);

    // The store had not settled yet, and Cancel still drops the durable copy:
    // the hook writes that clear through while it reports `loading`.
    expect(draftStore.clear).toHaveBeenCalledTimes(1);
  });

  it('drops the stored draft when the person cancels their edits', () => {
    draftStore.kind = 'ready';
    draftStore.value = null;
    const root = render(['anthropic']);
    const draft = modelDraft(root);

    changeDraft(root, toggleModel(draft, 'openai/gpt', false));
    expect(draftStore.save).toHaveBeenCalledTimes(1);
    expect(modelDraft(root)).toEqual({
      providerAllowList: ['anthropic'],
      modelAllowList: ['anthropic/claude'],
    });

    pressCancel(root);

    // Cancel threw the edit away on purpose, so the durable copy goes with it:
    // a language-direction reload must not bring the edit back.
    expect(draftStore.clear).toHaveBeenCalledTimes(1);
    expect(modelDraft(root)).toEqual({
      providerAllowList: ['anthropic'],
      modelAllowList: ['anthropic/claude', 'openai/gpt'],
    });
  });

  describe('ModelAccessForm for a viewer who may not manage the organization', () => {
    // The lists are disabled for this viewer, so a stored draft cannot be
    // theirs: the form shows the saved policy, Save stays off, and the draft
    // stays in the store for a later session that holds the role again.
    const stored = {
      providerAllowList: ['openai'],
      modelChanges: { enable: [], disable: ['anthropic/claude'] },
    };

    function renderAsViewer() {
      draftStore.kind = 'ready';
      draftStore.value = stored;
      return render(['anthropic'], {
        canEdit: false,
        modelAllowList: ['anthropic/claude:free'],
        modelDenyList: ['anthropic/claude'],
      });
    }

    it('shows the saved lists instead of the stored draft', () => {
      const root = renderAsViewer();

      expect(modelDraft(root)).toEqual({
        providerAllowList: ['anthropic'],
        modelAllowList: ['anthropic/claude'],
        pendingAutoEnable: ['openai/gpt'],
      });
    });

    it('leaves Save disabled', () => {
      const root = renderAsViewer();

      expect(root.findAllByType('Button' as never).at(-1)?.props.disabled).toBe(true);
    });

    it('keeps the stored draft for a later editor session', () => {
      renderAsViewer();

      expect(draftStore.clear).not.toHaveBeenCalled();
    });

    it('writes nothing when Save is pressed', async () => {
      const root = renderAsViewer();

      await pressSave(root);

      expect(saved.mutateAsync).not.toHaveBeenCalled();
    });

    it('turns Save off when the role resolves to viewer under a dirty draft', async () => {
      const root = render(['anthropic']);
      const draft = modelDraft(root);
      changeDraft(root, toggleModel(draft, 'openai/gpt', false));
      expect(root.findAllByType('Button' as never).at(-1)?.props.disabled).toBe(false);

      // The edit is still there, so the dirty flag alone no longer refuses the
      // write: the role has to, or the person could save from a screen that
      // told them the policy is read-only.
      const viewerRoot = rerender(['anthropic'], { canEdit: false });

      expect(viewerRoot.findAllByType('Button' as never).at(-1)?.props.disabled).toBe(true);
      // The demoted session shows the organization's saved policy, not the edit
      // it made while it held the role.
      expect(modelDraft(viewerRoot)).toEqual({
        providerAllowList: ['anthropic'],
        modelAllowList: ['anthropic/claude', 'openai/gpt'],
      });
      // A clean draft disables Cancel, so no viewer press can clear the account's
      // stored copy of the person's work.
      const cancel = viewerRoot
        .findAllByType('Button' as never)
        .find(node => node.props.variant === 'outline');
      expect(cancel?.props.disabled).toBe(true);
      expect(draftStore.clear).not.toHaveBeenCalled();
      await pressSave(viewerRoot);
      expect(saved.mutateAsync).not.toHaveBeenCalled();
    });

    it('shows the person their edits again when the role returns to editor in the same mount', () => {
      const root = render(['anthropic']);
      const draft = modelDraft(root);
      changeDraft(root, toggleModel(draft, 'openai/gpt', false));

      rerender(['anthropic'], { canEdit: false });
      const editorRoot = rerender(['anthropic'], { canEdit: true });

      // The demoted render only hid the edit: it never discarded it, so coming
      // back to the role restores what the person still had in the form.
      expect(modelDraft(editorRoot)).toEqual({
        providerAllowList: ['anthropic'],
        modelAllowList: ['anthropic/claude'],
      });
    });

    it('adopts the stored draft when the role returns after a viewer changes tab', () => {
      // The tab control stays available to a viewer, and looking at another
      // tab is not an edit: the viewer's tab change must not count as touching
      // the form, or the stored draft would never be adopted once the role
      // arrives in the same mount and the person's next edit would overwrite
      // the account's unfinished work.
      draftStore.kind = 'ready';
      draftStore.value = {
        providerAllowList: ['openai'],
        modelChanges: { enable: [], disable: [] },
      };
      const root = render(['anthropic'], { canEdit: false });

      selectTab(root, 'providers');
      const editorRoot = rerender(['anthropic'], { canEdit: true });

      expect(list(editorRoot, 'ProviderAllowList').props.draft).toEqual({
        providerAllowList: ['openai'],
        modelAllowList: ['anthropic/claude', 'openai/gpt'],
      });
    });

    it('ignores a stored draft that lands while the person is still a viewer', () => {
      // A draft the store answers late belongs to a session that held the role:
      // it must not move the lists a viewer is reading, and it stays in the
      // store for the editor mount that will hold the role again.
      const root = render(['anthropic'], { canEdit: false });

      selectTab(root, 'providers');

      draftStore.kind = 'ready';
      draftStore.value = stored;
      const viewerRoot = rerender(['anthropic'], { canEdit: false });
      // The model list renders only on its own tab, so this reads the pair the
      // form still shows the viewer.
      selectTab(viewerRoot, 'models');

      expect(modelDraft(viewerRoot)).toEqual({
        providerAllowList: ['anthropic'],
        modelAllowList: ['anthropic/claude', 'openai/gpt'],
      });
      expect(draftStore.clear).not.toHaveBeenCalled();
    });
  });
});

describe('provider details query state', () => {
  it('forwards the provider details payload and retry to the providers list', () => {
    const onRetryProviderDetails = vi.fn<() => void>();
    const providerDetails: ProviderDetailsState = {
      status: 'ready',
      providers: [],
    };
    const root = render(['anthropic'], {
      providerDetails,
      providerDetailsIsFetching: true,
      onRetryProviderDetails,
    });
    selectTab(root, 'providers');

    expect(list(root, 'ProviderAllowList').props).toMatchObject({
      providerDetails: { providers: [] },
      providerDetailsIsPending: false,
      providerDetailsIsError: false,
      providerDetailsIsFetching: true,
      onRetryProviderDetails,
    });
  });

  it('marks provider details loading while the catalog is pending', () => {
    const root = render(['anthropic'], {
      providerDetails: { status: 'loading' },
      catalogIsPending: true,
    });
    selectTab(root, 'providers');

    expect(list(root, 'ProviderAllowList').props).toMatchObject({
      providerDetails: undefined,
      providerDetailsIsPending: true,
      providerDetailsIsError: false,
    });
  });

  it('marks provider details failed when the catalog is unavailable', () => {
    const root = render(['anthropic'], {
      providerDetails: { status: 'error' },
      catalogUnavailable: true,
    });
    selectTab(root, 'providers');

    expect(list(root, 'ProviderAllowList').props).toMatchObject({
      providerDetails: undefined,
      providerDetailsIsPending: false,
      providerDetailsIsError: true,
    });
  });
});
