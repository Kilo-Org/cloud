/* eslint-disable max-lines -- The chip's copy regressions (long name, vendor prefix, unlisted model) stay beside each other. */
import { type ComponentProps, createElement } from 'react';
import { TestRenderer } from '@/test/renderer';
import { describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import type * as AvailableModels from '@/lib/hooks/use-available-models';
import { toModelOptions } from '@/lib/hooks/use-available-models';
import {
  buildSessionModelOptions,
  type SessionModelOption,
} from '@/lib/hooks/use-session-model-options';

import { ChatToolbar } from './chat-toolbar';

vi.mock('react-native', () => ({
  Keyboard: { dismiss: vi.fn() },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
// The real `use-available-models` (used below to run the reported catalogue
// name through `toModelOptions`) reaches `expo-secure-store` through the auth
// token owner; stub it as the pure `use-available-models.test.ts` does.
vi.mock('expo-secure-store', () => ({}));
vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: vi.fn() }),
}));
// The composer's pickers open through the guarded push; nothing here asserts it.
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => vi.fn(),
}));
vi.mock('@/components/ui/icons', () => ({
  BookOpenCheck: 'BookOpenCheck',
  Bot: 'Bot',
  Brain: 'Brain',
  Bug: 'Bug',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  ClipboardPaste: 'ClipboardPaste',
  Code: 'Code',
  HelpCircle: 'HelpCircle',
  NotebookPen: 'NotebookPen',
  Star: 'Star',
  Workflow: 'Workflow',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-available-models', async importOriginal => {
  const actual = await importOriginal<typeof AvailableModels>();
  return { ...actual, thinkingEffortLabel: (variant: string) => variant };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    foreground: '#111827',
    mutedForeground: '#6F6A61',
    primary: '#4F5A10',
    warn: '#9F6612',
  }),
}));
vi.mock('@/lib/picker-bridge', () => ({}));
vi.mock('@/lib/route-registry', () => ({
  modePickerSlot: { get: () => undefined, set: vi.fn() },
  modelPickerSlot: { set: vi.fn() },
  UNFENCED_ROUTE_KEY: 'unfenced',
}));
vi.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
}));

// The catalogue name the explorer capture reported, exactly as the gateway
// sends it: `<Vendor>: <Model>`. The chip truncated it to
// `DeepSeek: DeepSeek V4.1 F...` once the `Low` effort badge rendered.
const CATALOGUE_MODEL_NAME = 'DeepSeek: DeepSeek V4.1 Flash';
// The 19-character label the chip must render in full: wider than one nowrap
// toolbar row leaves after the shrink-0 mode chip and the effort badge. The row
// must truncate it via `numberOfLines={1}` instead of letting it wrap.
const LONG_MODEL_NAME = 'DeepSeek V4.1 Flash';

const MODEL_OPTIONS: SessionModelOption[] = [
  {
    id: 'deepseek/deepseek-v4.1-flash',
    name: LONG_MODEL_NAME,
    displayId: 'deepseek/deepseek-v4.1-flash',
    variants: ['low', 'medium'],
    isPreferred: false,
    showGatewayMetadata: true,
  },
];

/**
 * Builds the chip's option the way the app does: the raw gateway catalogue
 * name goes through `toModelOptions`, which strips `<Vendor>: `, and then
 * `buildSessionModelOptions`, which projects the `ModelOption` onto the
 * `SessionModelOption` the chip reads. This test never strips the prefix
 * itself, so deleting the strip from `toModelOptions` fails the assertion
 * below.
 */
function reportedModelOptions(): SessionModelOption[] {
  const gatewayModels = toModelOptions(
    {
      data: [
        {
          id: 'deepseek/deepseek-v4.1-flash',
          name: CATALOGUE_MODEL_NAME,
          opencode: { variants: { low: {}, medium: {} } },
        },
      ],
    },
    'en'
  );
  return buildSessionModelOptions({
    activeSessionType: null,
    remoteModelState: { ownerConnectionId: null, protocol: 'unknown', refresh: 'idle' },
    observedModel: null,
    remoteModelOverride: null,
    gatewayModels,
    gatewayModelsLoading: false,
  }).options;
}

// The remote CLI catalog repeats the vendor inside the display name
// ("DeepSeek: DeepSeek V4 Flash 0731"), the string the explorer captured on the
// composed chip.
const CLI_PREFIXED_MODEL_NAME = 'DeepSeek: DeepSeek V4 Flash 0731';
const CLI_STRIPPED_MODEL_NAME = 'DeepSeek V4 Flash 0731';

function cliCatalogModelOptions(): SessionModelOption[] {
  return buildSessionModelOptions({
    activeSessionType: 'remote',
    remoteModelState: {
      ownerConnectionId: 'cli-owner',
      protocol: 'v1',
      refresh: 'idle',
      catalog: {
        protocolVersion: 1,
        truncated: false,
        providers: [
          {
            id: 'kilo',
            name: 'Kilo',
            models: [
              {
                id: 'deepseek/deepseek-v4-flash-0731',
                name: CLI_PREFIXED_MODEL_NAME,
                variants: [],
                capabilities: { attachment: false, reasoning: true },
                limits: { context: 200_000, output: 8192 },
              },
            ],
          },
        ],
      },
    },
    observedModel: null,
    remoteModelOverride: null,
    gatewayModels: [],
    gatewayModelsLoading: false,
    organizationId: 'org-persisted',
  }).options;
}

// The gateway catalogue names the reported model `DeepSeek: DeepSeek V4.1 Flash
// 1017`. The session that reported it was a CLI session whose catalogue could
// not name the model, so the chip fell back to the raw reference.
const REPORTED_RAW_MODEL_ID = 'deepseek/deepseek-v4.1-flash-1017';

function reportedRemoteOptions(): SessionModelOption[] {
  const gatewayModels = toModelOptions(
    { data: [{ id: REPORTED_RAW_MODEL_ID, name: 'DeepSeek: DeepSeek V4.1 Flash 1017' }] },
    'en'
  );
  return buildSessionModelOptions({
    activeSessionType: 'remote',
    remoteModelState: { ownerConnectionId: 'cli-owner', protocol: 'unknown', refresh: 'idle' },
    observedModel: { model: { providerID: 'kilo', modelID: REPORTED_RAW_MODEL_ID } },
    remoteModelOverride: null,
    gatewayModels,
    gatewayModelsLoading: false,
  }).options;
}

function renderToolbar(
  model = 'deepseek/deepseek-v4.1-flash',
  modelOptions: SessionModelOption[] = MODEL_OPTIONS,
  overrides: Partial<ComponentProps<typeof ChatToolbar>> = {}
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  TestRenderer.act(() => {
    ref.current = TestRenderer.create(
      createElement(ChatToolbar, {
        modeControl: { mode: 'code', onModeChange: vi.fn<(mode: string) => void>() },
        model,
        variant: 'low',
        modelOptions,
        onModelSelect: vi.fn<(modelId: string, variant: string) => void>(),
        onPaste: vi.fn<() => void>(),
        ...overrides,
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function findPressable(
  renderer: TestRenderer.ReactTestRenderer,
  matchesLabel: (label: string) => boolean
): TestRenderer.ReactTestInstance | undefined {
  return renderer.root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      typeof node.props.accessibilityLabel === 'string' &&
      matchesLabel(node.props.accessibilityLabel)
  )[0];
}

function ancestorsOf(
  node: TestRenderer.ReactTestInstance | undefined
): TestRenderer.ReactTestInstance[] {
  const chain: TestRenderer.ReactTestInstance[] = [];
  for (
    let current: TestRenderer.ReactTestInstance | null | undefined = node;
    current;
    current = current.parent
  ) {
    chain.push(current);
  }
  return chain;
}

/** The nearest row an ancestor of both nodes lays out in. */
function nearestSharedAncestor(
  a: TestRenderer.ReactTestInstance | undefined,
  b: TestRenderer.ReactTestInstance | undefined
): TestRenderer.ReactTestInstance | undefined {
  const ancestorSet = new Set(ancestorsOf(b));
  return ancestorsOf(a).find(candidate => ancestorSet.has(candidate));
}

describe('ChatToolbar chip for a model the CLI catalogue cannot name', () => {
  it('shows the catalogue name instead of the raw model reference', () => {
    const options = reportedRemoteOptions();
    const renderer = renderToolbar('remote-unavailable-model', options);

    // The chip names the catalogue's model and states that it is unavailable;
    // what matters here is that the raw reference never appears.
    const modelChip = findPressable(renderer, label =>
      label.startsWith('DeepSeek V4.1 Flash 1017')
    );
    expect(modelChip).toBeDefined();

    const rawReference = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === REPORTED_RAW_MODEL_ID
    );
    expect(rawReference).toHaveLength(0);
  });
});

describe('ChatToolbar long model name', () => {
  it('keeps the toolbar a single nowrap row', () => {
    const renderer = renderToolbar();
    const modeChip = findPressable(renderer, label => label.startsWith('Mode: '));
    const modelChip = findPressable(renderer, label => label.startsWith(LONG_MODEL_NAME));
    expect(modeChip).toBeDefined();
    expect(modelChip).toBeDefined();

    // The mode chip and the model chip share the toolbar row. A wrapping row
    // would drop the model chip onto a second line as soon as the long name
    // outgrows the first, so the shared row must be a plain nowrap row.
    const toolbarRow = nearestSharedAncestor(modeChip, modelChip);
    expect(toolbarRow).toBeDefined();
    expect(toolbarRow?.props.className).toContain('flex-row');
    expect(toolbarRow?.props.className).not.toContain('flex-wrap');
  });

  it('draws no mode chip without a mode control and keeps the paste button on the model line', () => {
    const renderer = renderToolbar(undefined, undefined, { modeControl: undefined });
    const modelChip = findPressable(renderer, label => label.startsWith(LONG_MODEL_NAME));
    const pasteButton = findPressable(renderer, label => label === 'Paste from clipboard');

    expect(findPressable(renderer, label => label.startsWith('Mode: '))).toBeUndefined();
    expect(modelChip).toBeDefined();
    expect(pasteButton).toBeDefined();
    expect(nearestSharedAncestor(modelChip, pasteButton)?.props.className).toContain('flex-row');
  });

  it('hands the full model name to the chip label, never a pre-shortened string', () => {
    const renderer = renderToolbar();
    const label = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === LONG_MODEL_NAME
    );
    expect(label).toHaveLength(1);
    expect(label[0]?.props.numberOfLines).toBe(1);
  });

  it('renders the reported catalogue name whole beside the low effort badge', () => {
    // Pins the exact reported input end to end: the gateway catalogue's
    // `DeepSeek: DeepSeek V4.1 Flash` goes through the real option builders
    // (`toModelOptions` then `buildSessionModelOptions`) and the resulting
    // option reaches the chip. This test never strips the prefix itself, so
    // deleting the strip from `toModelOptions` fails here.
    const reportedOptions = reportedModelOptions();
    expect(reportedOptions[0]?.name).toBe(LONG_MODEL_NAME);

    const renderer = renderToolbar('deepseek/deepseek-v4.1-flash', reportedOptions, {
      variant: 'low',
    });

    // The whole name, not `DeepSeek V4.1 F...`, and clipped to one line.
    const modelLabel = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === LONG_MODEL_NAME
    );
    expect(modelLabel).toHaveLength(1);
    expect(modelLabel[0]?.props.numberOfLines).toBe(1);
    expect(modelLabel[0]?.props.children).toBe('DeepSeek V4.1 Flash');

    // The `Low` effort badge (the trigger for the truncation) is present.
    const effortLabel = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === 'low'
    );
    expect(effortLabel).toHaveLength(1);

    // The toolbar never wraps: the chip keeps the whole name on the one row and
    // clips it there, instead of shedding characters under the shrink-0 mode
    // chip and the effort badge.
    const wrappedRows = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        typeof node.props.className === 'string' &&
        node.props.className.includes('flex-wrap')
    );
    expect(wrappedRows).toHaveLength(0);
  });

  it('packs the paste button into the model chip row so it stays on the chip line', () => {
    const renderer = renderToolbar();
    const modelChip = findPressable(renderer, label => label.startsWith(LONG_MODEL_NAME));
    const pasteButton = findPressable(renderer, label => label === 'Paste from clipboard');
    expect(modelChip).toBeDefined();
    expect(pasteButton).toBeDefined();

    // The nearest shared ancestor is the row the chip and the button lay out in.
    // It must be a plain row: a wrapping row would let the button leave the
    // chip's line on its own.
    const chipRow = nearestSharedAncestor(modelChip, pasteButton);
    expect(chipRow).toBeDefined();
    expect(chipRow?.props.className).toContain('flex-row');
    expect(chipRow?.props.className).not.toContain('flex-wrap');
    // The row must also shrink, or the long name overflows the row instead of
    // truncating (React Native defaults `flexShrink` to 0).
    expect(chipRow?.props.className).toContain('shrink');
    expect(chipRow?.props.className).toContain('min-w-0');

    // The button still ends the chip's line at its trailing edge.
    expect(pasteButton?.props.className).toContain('ml-auto');
  });

  it('renders the vendor-stripped CLI model name in the chip, never the repeated prefix', () => {
    const options = cliCatalogModelOptions();
    const option = options[0];
    if (!option) {
      throw new Error('Expected one CLI catalog option');
    }

    const renderer = renderToolbar(option.id, options, { variant: '' });

    const labels = renderer.root
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
      .map(node => node.props.children);

    expect(labels).toContain(CLI_STRIPPED_MODEL_NAME);
    expect(labels.some(label => typeof label === 'string' && label.includes('DeepSeek:'))).toBe(
      false
    );
  });
});

describe('ChatToolbar model chip while the model list loads', () => {
  it('holds the name slot with a skeleton and a busy label while the model list loads', () => {
    const renderer = renderToolbar('deepseek/deepseek-v4.1-flash', MODEL_OPTIONS, {
      isLoadingModels: true,
    });

    // The chip must read as the control it is without printing a placeholder
    // model name: a skeleton holds the name slot, and the wrapper's busy
    // accessibility label is what assistive tech announces.
    const chip = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'View' &&
        (node.props.accessibilityState as { busy?: boolean } | undefined)?.busy === true
    )[0];
    expect(chip).toBeDefined();
    expect(chip?.props.accessible).toBe(true);
    expect(chip?.props.accessibilityRole).toBe('button');
    expect(chip?.props.accessibilityState).toEqual({ busy: true, disabled: true });
    expect(chip?.props.accessibilityLabel).toBe(i18n.t('common.model'));

    expect(renderer.root.findAllByType('Skeleton')).toHaveLength(1);
    const labels = renderer.root
      .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
      .map(node => node.props.children);
    expect(labels).not.toContain(i18n.t('common.model'));
  });
});
