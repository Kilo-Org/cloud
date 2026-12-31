/* eslint-disable max-lines -- keeps the mounted agent form behavior and refused-save scroll checks together */
import { createElement, type ReactNode, type Ref } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentFormSheet, type AgentSaveFailure } from '@/components/profiles/agent-form-sheet';
import { type AgentSource, PERMISSION_TOOLS } from '@/components/profiles/profile-agents-model';
import { i18n } from '@/i18n';
import {
  booleanHandler,
  changeText,
  findAll,
  findField,
  findOne,
  layoutField,
  pressSheetCancel as pressCancel,
  pressSheetDone as pressDone,
} from '@/test/mounted-tree.test-helpers';
import { act, type ReactTestInstance, TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { MAX_PROFILE_AGENTS } from '@/lib/agent-profile-forms';
import { resetFormDraftsForTests, writeFormDraft } from '@/lib/form-draft';

const h = vi.hoisted(() => ({
  useAvailableModels: vi.fn(),
  onSave:
    vi.fn<(payload: { slug: string; name: string; config: Record<string, unknown> }) => void>(),
  onClose: vi.fn(),
  confirm: vi.fn(),
  scrollTo: vi.fn(),
}));

vi.mock('@/lib/hooks/use-available-models', () => ({
  useAvailableModels: (...args: unknown[]) => h.useAvailableModels(...args),
  thinkingEffortLabel: (variant: string) => variant,
}));
// A mock factory is hoisted above this file's imports, so React comes in through a
// dynamic import there (the pattern this suite's harness already relies on). The
// stub exposes `scrollTo`, which a refused Save drives, so tests can observe it.
vi.mock('react-native', async () => {
  const {
    createElement: createMockElement,
    forwardRef,
    useImperativeHandle,
  } = await import('react');
  return {
    Platform: { OS: 'ios' },
    useColorScheme: () => 'light',
    View: 'View',
    Pressable: 'Pressable',
    Switch: 'Switch',
    ScrollView: forwardRef(function ScrollViewStub(
      props: { children?: ReactNode },
      ref: Ref<{ scrollTo: typeof h.scrollTo }>
    ) {
      useImperativeHandle(ref, () => ({ scrollTo: h.scrollTo }));
      return createMockElement('ScrollView', props, props.children);
    }),
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/agents/session-page-sheet', () => ({ SessionPageSheet: 'SessionPageSheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
// The choice row fires its own selection haptic; the wrapper's real module reaches
// `expo-haptics` and then `expo`, whose async-require setup reads the app-only
// `__DEV__` global. Mocking the wrapper keeps `expo` out of the suite.
vi.mock('@/lib/haptics', () => ({
  selectionHaptic: vi.fn(),
  impactHaptic: vi.fn(),
  notificationHaptic: vi.fn(),
}));
// The choice row's selection mark reaches the icon barrel, whose lucide modules
// this project cannot parse in the mounted environment; every sibling form suite
// mocks it the same way.
vi.mock('@/components/ui/icons', () => ({ Check: 'Check' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({
    confirm: (request: unknown) => {
      h.confirm(request);
    },
    dialog: null,
  }),
}));

function agentSource(overrides: Partial<AgentSource> = {}): AgentSource {
  return {
    id: 'agent-1',
    slug: 'reviewer',
    name: 'Reviewer',
    config: {
      description: 'Reviews code',
      mode: 'primary',
      model: 'anthropic/claude',
      prompt: 'You review',
    },
    ...overrides,
  };
}

/** The per-tool switches, one per entry in the tool list. */
function toolSwitches(root: ReactTestInstance): ReactTestInstance[] {
  return findAll(root, 'Switch').filter(node =>
    PERMISSION_TOOLS.includes(node.props.accessibilityLabel as string)
  );
}

function pressVariant(root: ReactTestInstance, variant: string): void {
  const pressable = findAll(root, 'Pressable').find(node =>
    String(node.props.accessibilityLabel).startsWith(`${variant} thinking effort`)
  );
  if (!pressable) {
    throw new Error(`variant ${variant} was not rendered`);
  }
  act(() => {
    (pressable.props as { onPress: () => void }).onPress();
  });
}

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  onConfirm: () => void;
};

function confirmRequest(index: number): ConfirmRequest | undefined {
  return h.confirm.mock.calls[index]?.[0];
}

function modelOption(id: string, variants: string[]) {
  return { id, name: id, variants, isPreferred: false };
}

function trackedModelOptions(options: ReturnType<typeof modelOption>[]) {
  const reads = { id: 0, variants: 0 };
  const models = options.map(
    option =>
      new Proxy(option, {
        get(target, property, receiver) {
          if (property === 'id') {
            reads.id += 1;
          }
          if (property === 'variants') {
            reads.variants += 1;
          }
          return Reflect.get(target, property, receiver);
        },
      })
  );
  return { models, reads };
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
function mountSheet(
  agent: AgentSource | null,
  existingSlugs: readonly string[] = [],
  draftScope?: string
) {
  return mountSheetWith(agent, { existingSlugs, draftScope });
}

// eslint-disable-next-line typescript-eslint/promise-function-async -- returning the harness promise unchanged
function mountSheetWith(
  agent: AgentSource | null,
  options: {
    existingSlugs?: readonly string[];
    draftScope?: string;
    saveFailure?: AgentSaveFailure | null;
    onFieldEdited?: () => void;
  } = {}
) {
  const { existingSlugs = [], draftScope, saveFailure = null, onFieldEdited } = options;
  return renderWithProviders(
    createElement(AgentFormSheet, {
      draftScope,
      agent,
      existingSlugs,
      organizationId: undefined,
      isSaving: false,
      saveFailure,
      onFieldEdited: onFieldEdited ?? (() => undefined),
      onClose: () => {
        h.onClose();
      },
      onSave: payload => {
        h.onSave(payload);
        return Promise.resolve();
      },
    })
  );
}

describe('AgentFormSheet parity fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.useAvailableModels.mockReturnValue({ models: [] });
  });

  it('renders the sampling labels alongside the model field', async () => {
    const { renderer, unmount } = await mountSheet(null);

    expect(findField(renderer.root, 'Max steps')).toBeTruthy();
    expect(findField(renderer.root, 'Temperature')).toBeTruthy();
    expect(findField(renderer.root, 'Top P')).toBeTruthy();

    unmount();
  });

  it('reaches a screen reader as one named switch per tool, with no duplicate text stop', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());

    for (const tool of PERMISSION_TOOLS) {
      // The visible name is painted only: the switch beside it carries the name
      // and the state, so a screen reader meets each tool once.
      const labelTexts = findAll(renderer.root, 'Text').filter(
        node => node.props.children === tool
      );
      expect(labelTexts).toHaveLength(1);
      expect(labelTexts[0]?.props).toMatchObject({
        accessible: false,
        importantForAccessibility: 'no',
      });
      const switches = findAll(renderer.root, 'Switch').filter(
        node => node.props.accessibilityLabel === tool
      );
      expect(switches).toHaveLength(1);
    }

    unmount();
  });

  it('shows a whole-agent rule as read-only switches with a note naming it', async () => {
    const wholeRule = agentSource();
    const { renderer, unmount } = await mountSheet({
      ...wholeRule,
      config: { ...wholeRule.config, permission: 'ask' },
    });

    const switches = toolSwitches(renderer.root);
    expect(switches).toHaveLength(PERMISSION_TOOLS.length);
    for (const node of switches) {
      expect(node.props.disabled).toBe(true);
      expect(node.props.value).toBe(true);
    }
    // The note renders the catalog sentence with the stored action filled in.
    const note = i18n.t('profiles.agents.wholeToolRule', { rule: 'ask' });
    expect(findAll(renderer.root, 'Text').some(node => node.props.children === note)).toBe(true);

    unmount();
  });

  it('denies every tool when the stored whole-agent rule is an outright denial', async () => {
    const base = agentSource();
    const { renderer, unmount } = await mountSheet({
      ...base,
      config: { ...base.config, permission: 'deny' },
    });

    for (const node of toolSwitches(renderer.root)) {
      expect(node.props.disabled).toBe(true);
      expect(node.props.value).toBe(false);
    }

    unmount();
  });

  it('leaves a per-tool map editable', async () => {
    const base = agentSource();
    const { renderer, unmount } = await mountSheet({
      ...base,
      config: { ...base.config, permission: { bash: 'deny', read: 'ask' } },
    });

    const switches = toolSwitches(renderer.root);
    expect(switches).toHaveLength(PERMISSION_TOOLS.length);
    for (const node of switches) {
      expect(node.props.disabled).toBe(false);
    }

    unmount();
  });

  it('names the stored rules a switch cannot show, on the row and on the switch', async () => {
    const base = agentSource();
    const { renderer, unmount } = await mountSheet({
      ...base,
      config: {
        ...base.config,
        permission: { bash: { 'git *': 'allow', '*': 'ask' }, read: 'ask' },
      },
    });

    const notePrefix = i18n.t('profiles.agents.toolRule', { rule: '' });
    const notes = findAll(renderer.root, 'Text')
      .map(node => node.props.children)
      .filter(
        (child): child is string => typeof child === 'string' && child.startsWith(notePrefix)
      );

    expect(notes).toEqual([
      i18n.t('profiles.agents.toolRule', { rule: 'ask' }),
      i18n.t('profiles.agents.toolRule', { rule: 'git *: allow · *: ask' }),
    ]);

    for (const node of toolSwitches(renderer.root)) {
      expect(node.props.disabled).toBe(false);
    }
    const switchFor = (label: string): ReactTestInstance | undefined =>
      toolSwitches(renderer.root).find(node => node.props.accessibilityLabel === label);
    expect(switchFor('bash')?.props.accessibilityHint).toBe(
      i18n.t('profiles.agents.toolRule', { rule: 'git *: allow · *: ask' })
    );
    // `edit` stores no rule, so neither its row nor its switch carries a note.
    expect(switchFor('edit')?.props.accessibilityHint).toBeUndefined();

    unmount();
  });

  it('types a model with the same variants without catalog reads or a sheet rerender', async () => {
    const tracked = trackedModelOptions([
      modelOption('anthropic/claude', ['low', 'high']),
      modelOption('openai/gpt', ['low', 'high']),
    ]);
    h.useAvailableModels.mockReturnValue({ models: tracked.models });

    const { renderer, unmount } = await mountSheet(agentSource());
    pressVariant(renderer.root, 'high');
    const readsAfterMount = tracked.reads.id + tracked.reads.variants;
    const handlerBefore = findField(renderer.root, 'Model override').props.onChangeText;

    changeText(renderer.root, 'Model override', 'openai/gpt');

    expect(tracked.reads.id + tracked.reads.variants).toBe(readsAfterMount);
    expect(findField(renderer.root, 'Model override').props.onChangeText).toBe(handlerBefore);
    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'openai/gpt', variant: 'high' },
    });

    unmount();
  });

  it('clears a selected effort when the typed model does not offer it', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [
        modelOption('anthropic/claude', ['low', 'high']),
        modelOption('openai/gpt', ['low']),
      ],
    });

    const { renderer, unmount } = await mountSheet(agentSource());
    pressVariant(renderer.root, 'high');

    changeText(renderer.root, 'Model override', 'openai/gpt');

    const labels = findAll(renderer.root, 'Pressable').map(node =>
      String(node.props.accessibilityLabel)
    );
    expect(labels).toContain('low thinking effort');
    expect(labels).not.toContain('high thinking effort');
    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'openai/gpt' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');

    unmount();
  });

  it('updates available variants when the catalog refreshes without remounting', () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low'])],
    });
    const base = agentSource();
    function SheetHost({ agent }: Readonly<{ agent: AgentSource }>) {
      return createElement(AgentFormSheet, {
        agent,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: () => Promise.resolve(),
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost, { agent: base }));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }
    const labels = () =>
      findAll(renderer.root, 'Pressable').map(node => String(node.props.accessibilityLabel));
    expect(labels()).toContain('low thinking effort');
    expect(labels()).not.toContain('high thinking effort');

    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low', 'high'])],
    });
    act(() => {
      renderer.update(
        createElement(SheetHost, {
          agent: { ...base, name: 'Refreshed' },
        })
      );
    });

    expect(labels()).toContain('high thinking effort');
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a selected effort when a catalog refresh drops it', () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low', 'high'])],
    });
    const base = agentSource();
    function SheetHost() {
      return createElement(AgentFormSheet, {
        agent: base,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: payload => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }
    pressVariant(renderer.root, 'high');

    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low'])],
    });
    act(() => {
      renderer.update(createElement(SheetHost));
    });

    const labels = findAll(renderer.root, 'Pressable').map(node =>
      String(node.props.accessibilityLabel)
    );
    expect(labels).toContain('low thinking effort');
    expect(labels).not.toContain('high thinking effort');
    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'anthropic/claude' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a stored stale effort on mount when the model offers other variants', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low'])],
    });
    const stale = agentSource({
      config: {
        description: 'Reviews code',
        mode: 'primary',
        model: 'anthropic/claude',
        prompt: 'You review',
        variant: 'high',
      },
    });

    const { renderer, unmount } = await mountSheet(stale);
    pressDone(renderer.root);

    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'anthropic/claude' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');

    unmount();
  });

  it('clears a stored stale effort on mount when the model offers no variants', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', [])],
    });
    const stale = agentSource({
      config: {
        description: 'Reviews code',
        mode: 'primary',
        model: 'anthropic/claude',
        prompt: 'You review',
        variant: 'high',
      },
    });

    const { renderer, unmount } = await mountSheet(stale);
    pressDone(renderer.root);

    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'anthropic/claude' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');

    unmount();
  });

  it('does not mark an untouched form dirty after auto-clearing a stale variant', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', [])],
    });
    const stale = agentSource({
      config: {
        description: 'Reviews code',
        mode: 'primary',
        model: 'anthropic/claude',
        prompt: 'You review',
        variant: 'high',
      },
    });

    const { renderer, unmount } = await mountSheet(stale);
    pressCancel(renderer.root);

    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('keeps a selected effort when the catalog temporarily becomes unavailable', () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low', 'high'])],
    });
    const base = agentSource();
    function SheetHost() {
      return createElement(AgentFormSheet, {
        agent: base,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: payload => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }
    pressVariant(renderer.root, 'high');

    h.useAvailableModels.mockReturnValue({ models: [] });
    act(() => {
      renderer.update(createElement(SheetHost));
    });

    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'anthropic/claude', variant: 'high' },
    });
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a stale effort after a draft rebind exposes the same variant list', () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low']), modelOption('openai/gpt', ['low'])],
    });
    writeFormDraft('profiles:agents:rebound', 'model', 'openai/gpt');
    const agent = agentSource({
      config: {
        description: 'Reviews code',
        mode: 'primary',
        model: 'anthropic/claude',
        prompt: 'You review',
        variant: 'high',
      },
    });
    function ScopedSheet({ scope }: Readonly<{ scope: string }>) {
      return createElement(AgentFormSheet, {
        agent,
        draftScope: scope,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: payload => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(
        createElement(ScopedSheet, { scope: 'profiles:agents:current' })
      );
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }

    act(() => {
      renderer.update(createElement(ScopedSheet, { scope: 'profiles:agents:rebound' }));
    });

    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'openai/gpt' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');
    act(() => {
      renderer.unmount();
    });
  });

  it('clears a stale effort when the draft scope rebinds to another model', () => {
    h.useAvailableModels.mockReturnValue({
      models: [
        modelOption('anthropic/claude', ['low', 'high']),
        modelOption('openai/gpt', ['medium']),
      ],
    });
    writeFormDraft('profiles:agents:rebound', 'model', 'openai/gpt');
    const agent = agentSource({
      config: {
        description: 'Reviews code',
        mode: 'primary',
        model: 'anthropic/claude',
        prompt: 'You review',
        variant: 'high',
      },
    });
    function ScopedSheet({ scope }: Readonly<{ scope: string }>) {
      return createElement(AgentFormSheet, {
        agent,
        draftScope: scope,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: payload => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(
        createElement(ScopedSheet, { scope: 'profiles:agents:current' })
      );
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }
    const hasEffort = (effort: string) =>
      findAll(renderer.root, 'Pressable').some(node =>
        String(node.props.accessibilityLabel).startsWith(`${effort} thinking effort`)
      );
    expect(hasEffort('high')).toBe(true);

    act(() => {
      renderer.update(createElement(ScopedSheet, { scope: 'profiles:agents:rebound' }));
    });

    expect(hasEffort('medium')).toBe(true);
    expect(hasEffort('high')).toBe(false);
    pressDone(renderer.root);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      config: { model: 'openai/gpt' },
    });
    expect(h.onSave.mock.calls[0]?.[0].config).not.toHaveProperty('variant');
    act(() => {
      renderer.unmount();
    });
  });

  it('happy: lists the model variants and saves the picked effort', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low', 'high'])],
    });

    const { renderer, unmount } = await mountSheet(agentSource());

    pressVariant(renderer.root, 'high');
    pressDone(renderer.root);

    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      slug: 'reviewer',
      name: 'Reviewer',
      config: { model: 'anthropic/claude', variant: 'high' },
    });

    unmount();
  });

  it('hides the effort control when the model list errors and still saves the typed values', async () => {
    h.useAvailableModels.mockReturnValue({ models: [], isError: true });

    const { renderer, unmount } = await mountSheet(agentSource());

    expect(
      findAll(renderer.root, 'Pressable').some(node =>
        String(node.props.accessibilityLabel).includes('thinking effort')
      )
    ).toBe(false);

    changeText(renderer.root, 'Max steps', '50');
    changeText(renderer.root, 'Temperature', '0.2');
    changeText(renderer.root, 'Top P', '0.95');
    pressDone(renderer.root);

    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      slug: 'reviewer',
      config: { steps: 50, temperature: 0.2, top_p: 0.95 },
    });

    unmount();
  });

  it('hides the effort control while the model list loads and still saves the typed values', async () => {
    h.useAvailableModels.mockReturnValue({ models: [], isLoading: true });

    const { renderer, unmount } = await mountSheet(agentSource());

    expect(
      findAll(renderer.root, 'Pressable').some(node =>
        String(node.props.accessibilityLabel).includes('thinking effort')
      )
    ).toBe(false);

    changeText(renderer.root, 'Max steps', '40');
    pressDone(renderer.root);

    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      slug: 'reviewer',
      config: { steps: 40 },
    });

    unmount();
  });

  it('hides the effort control when the typed model has no variants', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', [])],
    });

    const { renderer, unmount } = await mountSheet(agentSource());

    expect(
      findAll(renderer.root, 'Pressable').some(node =>
        String(node.props.accessibilityLabel).includes('thinking effort')
      )
    ).toBe(false);

    unmount();
  });

  it('refuses an over-long description inline and keeps the sheet open', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());

    changeText(renderer.root, 'Agent description', 'd'.repeat(2001));
    layoutField(renderer.root, 'Agent name', 120);
    layoutField(renderer.root, 'Agent description', 280);
    pressDone(renderer.root);

    expect(h.onSave).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Agent description').props.error).toBe(
      'Use at most 2000 characters'
    );
    expect(h.scrollTo).toHaveBeenCalledWith({ y: 268, animated: true });

    unmount();
  });

  it('closes without asking when nothing changed', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());

    pressCancel(renderer.root);

    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.confirm).not.toHaveBeenCalled();

    unmount();
  });

  it('refuses a non-ASCII slug with the character rule instead of calling it empty', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());

    changeText(renderer.root, 'Agent slug', 'नमूना एजेंट स्लग');
    pressDone(renderer.root);

    expect(h.onSave).not.toHaveBeenCalled();
    expect(findField(renderer.root, 'Agent slug').props.error).toBe(
      'Slug must start with a lowercase ASCII letter and use only ASCII lowercase letters, digits, and dashes, up to 50 characters'
    );

    unmount();
  });

  it('asks Keep editing / Discard when Cancel would drop typed fields', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());

    changeText(renderer.root, 'Max steps', '50');
    pressCancel(renderer.root);

    expect(h.onClose).not.toHaveBeenCalled();
    expect(h.confirm).toHaveBeenCalledTimes(1);
    const request = h.confirm.mock.calls[0]?.[0];
    expect(request).toMatchObject({
      title: i18n.t('common.discardChangesTitle'),
      message: i18n.t('common.discardChangesMessage'),
      confirmLabel: i18n.t('common.discard'),
      cancelLabel: i18n.t('common.keepEditing'),
    });

    // Discard closes; Keep editing never reaches this callback.
    confirmRequest(0)?.onConfirm();
    expect(h.onClose).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('keeps Android Back while dirty for the confirm, and lets it close a clean form', async () => {
    const { renderer, unmount } = await mountSheet(agentSource());
    const requestDismiss = booleanHandler(
      findOne(renderer.root, 'SessionPageSheet').props.onRequestDismiss
    );

    expect(requestDismiss()).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();

    changeText(renderer.root, 'Max steps', '50');
    expect(requestDismiss()).toBe(false);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(h.onClose).not.toHaveBeenCalled();

    unmount();
  });
});

describe('AgentFormSheet refused save', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.useAvailableModels.mockReturnValue({ models: [] });
  });

  it('scrolls to the slug field when it is missing', async () => {
    const { renderer, unmount } = await mountSheet(null);
    layoutField(renderer.root, 'Agent slug', 240);

    pressDone(renderer.root);

    expect(h.scrollTo).toHaveBeenCalledWith({ y: 228, animated: true });
    expect(h.onSave).not.toHaveBeenCalled();

    unmount();
  });

  it('scrolls to the name field when the slug is valid but the name is not', async () => {
    const { renderer, unmount } = await mountSheet(null);
    changeText(renderer.root, 'Agent slug', 'quality-review');
    layoutField(renderer.root, 'Agent name', 520);

    pressDone(renderer.root);

    expect(h.scrollTo).toHaveBeenCalledWith({ y: 508, animated: true });
    expect(h.onSave).not.toHaveBeenCalled();

    unmount();
  });
});

describe('AgentFormSheet save refusal copy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.useAvailableModels.mockReturnValue({ models: [] });
  });

  it('names the cap in the warn tone when a create is refused past it', async () => {
    const { renderer, unmount } = await mountSheetWith(null, { saveFailure: { kind: 'limit' } });

    const cap = i18n.t('profiles.agents.limitReached', { max: MAX_PROFILE_AGENTS });
    const status = findAll(renderer.root, 'Text').find(node => node.props.children === cap);

    expect(status?.props.className).toContain('text-warn');
    expect(status?.props.className).not.toContain('text-destructive');

    unmount();
  });

  it('asks the screen to drop a server-reported slug conflict once the slug changes', async () => {
    const onFieldEdited = vi.fn<() => void>();
    const { renderer, unmount } = await mountSheetWith(null, {
      saveFailure: { kind: 'slug-conflict' },
      onFieldEdited,
    });

    expect(findField(renderer.root, 'Agent slug').props.error).toBe(
      i18n.t('profiles.agents.slugConflict')
    );

    changeText(renderer.root, 'Agent slug', 'another-agent');

    expect(onFieldEdited).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('shows any other refused create in the destructive tone', async () => {
    const { renderer, unmount } = await mountSheetWith(null, { saveFailure: { kind: 'refused' } });

    const failed = i18n.t('profiles.agents.saveFailed');
    const status = findAll(renderer.root, 'Text').find(node => node.props.children === failed);

    expect(status?.props.className).toContain('text-destructive');

    unmount();
  });
});

describe('AgentFormSheet draft', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.useAvailableModels.mockReturnValue({ models: [] });
  });

  it('restores every typed field when the sheet is mounted again', async () => {
    const first = await mountSheet(null, [], 'profiles:agents:test');
    changeText(first.renderer.root, 'Agent slug', 'portal-agent');
    changeText(first.renderer.root, 'Agent name', 'Portal agent');
    changeText(first.renderer.root, 'System prompt', 'You answer the portal');
    changeText(first.renderer.root, 'Max steps', '12');
    first.unmount();

    const second = await mountSheet(null, [], 'profiles:agents:test');
    expect(findField(second.renderer.root, 'Agent slug').props.defaultValue).toBe('portal-agent');
    expect(findField(second.renderer.root, 'Agent name').props.defaultValue).toBe('Portal agent');
    expect(findField(second.renderer.root, 'System prompt').props.defaultValue).toBe(
      'You answer the portal'
    );
    expect(findField(second.renderer.root, 'Max steps').props.defaultValue).toBe('12');
    second.unmount();
  });

  it('saves the restored draft, so a remount never loses what was typed', async () => {
    const first = await mountSheet(null, [], 'profiles:agents:test');
    changeText(first.renderer.root, 'Agent slug', 'portal-agent');
    changeText(first.renderer.root, 'Agent name', 'Portal agent');
    first.unmount();

    const second = await mountSheet(null, [], 'profiles:agents:test');
    pressDone(second.renderer.root);

    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      slug: 'portal-agent',
      name: 'Portal agent',
    });
    second.unmount();
  });

  it('a mount without a draft scope starts empty again', async () => {
    const first = await mountSheet(null, [], 'profiles:agents:test');
    changeText(first.renderer.root, 'Agent slug', 'portal-agent');
    first.unmount();

    const second = await mountSheet(null);
    expect(findField(second.renderer.root, 'Agent slug').props.defaultValue).toBe('');
    second.unmount();
  });

  it('derives the variant picker from the rebound draft when the scope changes', () => {
    h.useAvailableModels.mockReturnValue({
      models: [modelOption('anthropic/claude', ['low']), modelOption('openai/gpt', ['medium'])],
    });
    writeFormDraft('profiles:agents:rebound', 'model', 'openai/gpt');
    function ScopedSheet({ scope }: Readonly<{ scope: string }>) {
      return createElement(AgentFormSheet, {
        agent: agentSource(),
        draftScope: scope,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: () => Promise.resolve(),
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(
        createElement(ScopedSheet, { scope: 'profiles:agents:current' })
      );
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }
    const labels = () =>
      findAll(renderer.root, 'Pressable').map(node => String(node.props.accessibilityLabel));
    expect(labels()).toContain('low thinking effort');
    expect(labels()).not.toContain('medium thinking effort');

    act(() => {
      renderer.update(createElement(ScopedSheet, { scope: 'profiles:agents:rebound' }));
    });

    expect(labels()).toContain('medium thinking effort');
    expect(labels()).not.toContain('low thinking effort');
    act(() => {
      renderer.unmount();
    });
  });

  it('derives the variant picker from the restored model draft', async () => {
    h.useAvailableModels.mockReturnValue({
      models: [
        modelOption('anthropic/claude', ['low', 'high']),
        modelOption('openai/gpt', ['medium']),
      ],
    });

    const first = await mountSheet(agentSource(), [], 'profiles:agents:test');
    changeText(first.renderer.root, 'Model override', 'openai/gpt');
    first.unmount();

    const second = await mountSheet(agentSource(), [], 'profiles:agents:test');
    expect(findField(second.renderer.root, 'Model override').props.defaultValue).toBe('openai/gpt');
    const effortLabels = findAll(second.renderer.root, 'Pressable').map(node =>
      String(node.props.accessibilityLabel)
    );
    expect(effortLabels).toContain('medium thinking effort');
    expect(effortLabels).not.toContain('high thinking effort');
    second.unmount();
  });
});

describe('AgentFormSheet refetched agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetFormDraftsForTests();
    h.useAvailableModels.mockReturnValue({ models: [] });
  });

  it('keeps the mount snapshot when the profile refetches while open', () => {
    const base = agentSource();
    const mountedAgent: AgentSource = {
      ...base,
      config: { ...base.config, permission: 'ask', disable: true },
    };
    /* One host whose `agent` prop the case replaces, so the sheet stays mounted
       the way a refetch leaves it. */
    function SheetHost({ agent }: Readonly<{ agent: AgentSource }>) {
      return createElement(AgentFormSheet, {
        agent,
        existingSlugs: [],
        organizationId: undefined,
        isSaving: false,
        onFieldEdited: () => undefined,
        onClose: () => {
          h.onClose();
        },
        onSave: payload => {
          h.onSave(payload);
          return Promise.resolve();
        },
      });
    }
    const mounted: { renderer?: TestRenderer.ReactTestRenderer } = {};
    act(() => {
      mounted.renderer = TestRenderer.create(createElement(SheetHost, { agent: mountedAgent }));
    });
    const renderer = mounted.renderer;
    if (!renderer) {
      throw new Error('the sheet did not mount');
    }

    act(() => {
      renderer.update(
        createElement(SheetHost, {
          agent: {
            ...base,
            name: 'Renamed',
            config: { ...base.config, permission: { bash: 'deny' }, disable: false },
          },
        })
      );
    });

    // The fields, title, and permission note stay on what the sheet mounted with.
    expect(findOne(renderer.root, 'SheetHeader').props.title).toBe('Reviewer');
    expect(findField(renderer.root, 'Agent name').props.defaultValue).toBe('Reviewer');
    expect(findField(renderer.root, 'Model override').props.defaultValue).toBe('anthropic/claude');
    for (const node of toolSwitches(renderer.root)) {
      expect(node.props.disabled).toBe(true);
    }
    expect(
      findAll(renderer.root, 'Text').some(
        node => node.props.children === i18n.t('profiles.agents.wholeToolRule', { rule: 'ask' })
      )
    ).toBe(true);

    // An untouched sheet is not dirty against the mount snapshot.
    pressCancel(renderer.root);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);

    // Save merges the mount-time hidden config and permission, not the refetched ones.
    pressDone(renderer.root);
    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(h.onSave.mock.calls[0]?.[0]).toMatchObject({
      slug: 'reviewer',
      name: 'Reviewer',
      config: {
        disable: true,
        permission: 'ask',
        model: 'anthropic/claude',
      },
    });

    act(() => {
      renderer.unmount();
    });
  });
});
