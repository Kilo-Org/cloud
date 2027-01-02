/* eslint-disable max-lines -- one mounted suite: the preview transcript's row-press wiring to the read-only part detail sheet */
import {
  type FilePart,
  type Part,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';
import { createElement, type ReactElement, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { publishRemoteMcpViews } from '@/lib/chat/remote-mcp-surface';
import {
  clearToolSummaryTranslationMemory,
  setConfig,
} from '@/lib/tool-summary-translation/tool-summary-translation-runtime';

import { SessionPreviewTranscript } from './session-preview-transcript';

const TRANSLATION_MODEL = { id: 'kilo-auto/small', name: 'Auto Small' };

const { requestMock, readMock, writeMock, cachedImagePartIds } = vi.hoisted(() => ({
  requestMock: vi.fn(),
  readMock: vi.fn(),
  writeMock: vi.fn(),
  cachedImagePartIds: new Set<string>(),
}));

// The row asks the runtime for a translation of its label; the runtime's client
// and encrypted-KV store are the only network/native edges of that path.
vi.mock('@/lib/tool-summary-translation/tool-summary-translation-client', () => ({
  requestToolSummaryTranslations: requestMock,
}));
vi.mock('@/lib/persist/tool-summary-translation-cache', () => ({
  readToolSummaryTranslations: readMock,
  writeToolSummaryTranslations: writeMock,
}));

// The real patch preview imports FlashList, whose native view modules load
// React Native internals outside this suite's stubbed surface; no fixture here
// opens a parseable patch preview.
vi.mock('@shopify/flash-list', () => ({ FlashList: 'FlashList' }));
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: vi.fn() },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    background: '#000000',
    destructive: '#BE4E3F',
    foreground: '#FFFFFF',
    mutedForeground: '#999999',
  }),
}));
// The Lucide runtime is Flow-sourced react-native code the node project cannot
// parse, so every icon export becomes a same-named host element. The whole
// tool-cards barrel loads with the transcript, so the set of names is not this
// suite's business: a Proxy answers whatever each card imports.
vi.mock('@/components/ui/icons', () => {
  const icons = new Proxy(
    {},
    {
      get: (_target, name) => (typeof name === 'string' ? `Icon:${name}` : undefined),
      getOwnPropertyDescriptor: (_target, name) =>
        typeof name === 'string'
          ? { configurable: true, enumerable: true, value: `Icon:${name}`, writable: false }
          : undefined,
      has: () => true,
    }
  );
  return icons;
});
// `vi.mock` factories are hoisted above this file's static imports, so `react`
// is not initialised yet; the factory loads it itself.
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: 'Text',
    TextClassContext: React.createContext<string | undefined>(undefined),
  };
});
vi.mock('@/components/ui/selectable-text', () => ({
  SelectableText: 'SelectableText',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
// The image surface is expo-image wrapped by nativewind, which loads the Expo
// runtime; nothing here renders an image.
vi.mock('@/components/ui/image', () => ({ Image: 'Image' }));
// The image preview's loading shimmer reaches expo-linear-gradient, which needs
// native processColor; the shimmer is unrelated to these fixtures.
vi.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
vi.mock('@/components/ui/eyebrow', () => ({ Eyebrow: 'Eyebrow' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));
vi.mock('@/components/add-credits-row', () => ({ AddCreditsRow: 'AddCreditsRow' }));
vi.mock('@/components/agents/session-detail-skeleton', () => ({
  SessionSkeletonMessages: 'SessionSkeletonMessages',
}));
// RNGH ships Flow source the node project cannot parse; the sheet's mono block
// reads the ScrollView it re-exports.
vi.mock('react-native-gesture-handler', () => ({
  ScrollView: 'ScrollView',
}));
// The image viewer the sheet links to reaches the zoom toolkit and worklets,
// whose native entries this project cannot load; no fixture here has an image
// attachment, so the viewer only needs to exist.
vi.mock('react-native-zoom-toolkit', () => ({ ResumableZoom: 'ResumableZoom' }));
vi.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn: () => void) => {
    fn();
  },
  scheduleOnUI: (fn: () => void) => {
    fn();
  },
}));
// `@/lib/a11y/motion` reads battery state through expo-battery, whose
// expo-modules-core entry needs React Native's `__DEV__` global. Stub the native
// module so the motion policy stays real.
vi.mock('expo-battery', () => ({
  BatteryState: { UNKNOWN: 0, UNPLUGGED: 1, CHARGING: 2, FULL: 3, NOT_CHARGING: 4 },
  useBatteryLevel: () => 1,
  useBatteryState: () => 3,
}));
// Reanimated's module initializers cannot load under the node project; the
// motion this tree reads is asserted through host elements, as in the list
// suite.
vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView' },
  cancelAnimation: vi.fn(),
  Easing: { ease: 'ease', inOut: () => 'inOut', out: () => undefined },
  FadeIn: { duration: () => ({}) },
  FadeOut: { duration: () => ({}) },
  makeMutable: (value: unknown) => ({ value }),
  ReduceMotion: { Always: 'always', Never: 'never', System: 'system' },
  ReducedMotionConfig: 'ReducedMotionConfig',
  useAnimatedStyle: () => ({}),
  useReducedMotion: () => false,
  useSharedValue: (value: unknown) => ({ value }),
  withRepeat: (value: unknown) => value,
  withTiming: (value: unknown) => value,
}));
vi.mock('expo-haptics', () => ({
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  NotificationFeedbackType: { Success: 'success' },
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('./tool-card-image-cache', () => ({
  isToolCardImagePending: () => false,
  useToolCardImageUri: (sessionId: string | null, id: string) =>
    sessionId !== null && cachedImagePartIds.has(id)
      ? `file:///cached/${sessionId}/${id}.png`
      : undefined,
}));
// The markdown and file surfaces are native-backed and irrelevant to a row of
// tool cards; their modules still load with the bubble, so they are stubs.
vi.mock('./chat-markdown-text', () => ({ ChatMarkdownText: 'ChatMarkdownText' }));
vi.mock('./file-part-renderer', () => ({ FilePartRenderer: () => null }));
// The sheet's file-attachment rows reach expo-file-system and the share module,
// which need the Expo runtime; a bash part carries no attachments.
vi.mock('./tool-card-file-attachments', () => ({ ToolCardFileAttachments: () => null }));
// The MCP app card reaches the harness SDK's remote-mcp plugin, whose package
// entry resolves to an unbuilt `dist` in the node project; the card is a
// sentinel like the other unrelated cards here.
vi.mock('./tool-cards/mcp-app-card', () => ({ McpAppToolCard: 'McpAppToolCard' }));

// The transcript list is exercised by its own suite; here it renders the
// transcript's own renderItem for each item it was handed, which is the wiring
// this suite owns (same harness as `session-preview-overlay.test-helpers`).
// The factory is hoisted, so it loads `react` itself.
vi.mock('./session-message-list', async () => {
  const React = await import('react');
  type ListProps = {
    items: readonly StoredMessage[];
    keyExtractor: (item: StoredMessage) => string;
    renderItem: (info: { item: StoredMessage; index: number; target: string }) => ReactNode;
  };
  return {
    SessionMessageList: (props: ListProps) =>
      React.createElement(
        'SessionMessageList',
        { itemCount: props.items.length },
        props.items.map((item, index) =>
          React.createElement(
            'Row',
            { key: props.keyExtractor(item) },
            props.renderItem({ item, index, target: 'cell' })
          )
        )
      ),
  };
});

const COMMAND = 'pnpm exec vitest run';

/** Four lines of completed bash output, longer than any row label. */
const OUTPUT = [
  '$ pnpm exec vitest run --project mobile-mounted',
  'RUN  v3.2.4 /home/kwf/work/cloud/apps/mobile',
  'Test Files  1 passed (1)',
  'Tests  3 passed (3)',
].join('\n');

function makeBashPart(id: string, command: string, output: string): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command },
      output,
      title: 'bash',
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function makeReadImagePart(id: string): ToolPart {
  const attachment: FilePart = {
    id: `${id}-attachment`,
    sessionID: 's1',
    messageID: 'm1',
    type: 'file',
    mime: 'image/png',
    url: '',
  };
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool: 'read',
    state: {
      status: 'completed',
      input: { filePath: 'preview.png' },
      output: 'Image read successfully',
      title: 'read',
      metadata: {},
      time: { start: 1, end: 2 },
      attachments: [attachment],
    },
  };
}

function makeMcpToolPart(id: string, tool: string): ToolPart {
  return {
    id,
    sessionID: 's1',
    messageID: 'm1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state: {
      status: 'completed',
      input: { series: [1, 2, 3] },
      output: 'chart data',
      title: tool,
      metadata: {},
      time: { start: 1, end: 2 },
    },
  };
}

function makeAssistantMessage(id: string, parts: Part[]): StoredMessage {
  return {
    info: {
      id,
      sessionID: 's1',
      role: 'assistant',
      time: { created: 1 },
      parentID: 'msg-parent',
      modelID: 'anthropic/claude-sonnet-4',
      providerID: 'kilo',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 1,
      tokens: {
        input: 10,
        output: 1,
        reasoning: 2,
        cache: { read: 3, write: 4 },
      },
    },
    parts,
  };
}

function transcriptElement(
  messages: StoredMessage[],
  emptyPlacement?: 'center' | 'static',
  untrusted?: boolean
): ReactElement {
  return createElement(SessionPreviewTranscript, {
    sessionId: 's1',
    messages,
    isLoading: false,
    isError: false,
    error: undefined,
    onRetry: () => undefined,
    emptyPlacement,
    untrusted,
  });
}

const mounted: TestRenderer.ReactTestRenderer[] = [];

function mountTranscript(
  messages: StoredMessage[],
  emptyPlacement?: 'center' | 'static',
  untrusted?: boolean
): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(transcriptElement(messages, emptyPlacement, untrusted));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  mounted.push(renderer);
  return renderer;
}

function propOf(instance: TestRenderer.ReactTestInstance, key: string): unknown {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

/** The tool row's own Pressable, named by the label the card composes. */
function toolRow(
  renderer: TestRenderer.ReactTestRenderer,
  name = COMMAND
): TestRenderer.ReactTestInstance {
  const label = i18n.t('agentChat.toolCard.accessibilityLabel', {
    name,
    status: i18n.t('common.completed'),
  });
  const rows = renderer.root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Pressable' &&
      propOf(node, 'accessibilityLabel') === label
  );
  const [row] = rows;
  if (rows.length !== 1 || !row) {
    throw new Error(`expected one tool row labelled ${label}, found ${rows.length}`);
  }
  return row;
}

/** The part detail sheet's mono block for the completed output. */
function sheetOutput(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(
    node =>
      typeof node.type === 'string' &&
      (node.type as string) === 'SelectableText' &&
      propOf(node, 'children') === OUTPUT
  );
}

afterEach(() => {
  for (const renderer of mounted.splice(0)) {
    act(() => {
      renderer.unmount();
    });
  }
  publishRemoteMcpViews(new Map());
  setConfig({ enabled: false, model: TRANSLATION_MODEL });
  clearToolSummaryTranslationMemory();
  requestMock.mockClear();
  readMock.mockClear();
  writeMock.mockClear();
  cachedImagePartIds.clear();
});

async function settleTranslation(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- real time for the batch window, then the settling request
      await new Promise<void>(resolve => {
        setTimeout(resolve, 20);
      });
    }
  });
}

describe('SessionPreviewTranscript part detail', () => {
  it('does not mount an MCP App view for a tool name a Quick Chat server published', () => {
    publishRemoteMcpViews(
      new Map([
        [
          'mcp_alpha_chart',
          { serverId: 'alpha', serverToolName: 'chart', resourceUri: 'ui://alpha/chart.html' },
        ],
      ])
    );
    const renderer = mountTranscript([
      makeAssistantMessage('m1', [makeMcpToolPart('chart-1', 'mcp_alpha_chart')]),
    ]);

    expect(renderer.root.findAll(node => (node.type as string) === 'McpAppToolCard')).toHaveLength(
      0
    );
  });

  it('resolves cached images in an authenticated transcript preview', () => {
    cachedImagePartIds.add('read-image');
    const renderer = mountTranscript([
      makeAssistantMessage('m1', [makeReadImagePart('read-image')]),
    ]);

    act(() => {
      (propOf(toolRow(renderer, 'preview.png'), 'onPress') as () => void)();
    });

    const images = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Image'
    );
    expect(images.map(image => propOf(image, 'source'))).toContainEqual({
      uri: 'file:///cached/s1/read-image.png',
    });
  });

  it('keeps cached images unavailable in a shared transcript preview', () => {
    cachedImagePartIds.add('read-image-shared');
    const renderer = mountTranscript(
      [makeAssistantMessage('m1', [makeReadImagePart('read-image-shared')])],
      undefined,
      true
    );

    act(() => {
      (propOf(toolRow(renderer, 'preview.png'), 'onPress') as () => void)();
    });

    const unavailable = renderer.root.findAll(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        propOf(node, 'children') === i18n.t('agentChat.filePart.imagePreviewUnavailableInSession')
    );
    expect(unavailable.length).toBeGreaterThan(0);
    const images = renderer.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'Image'
    );
    expect(images).toHaveLength(0);
  });

  it('opens the part detail sheet from a tool row press', () => {
    const renderer = mountTranscript([
      makeAssistantMessage('m1', [makeBashPart('bash-1', COMMAND, OUTPUT)]),
    ]);

    // The row is live: the transcript mounts the host that supplies the press
    // handler, so the row is not the dead, disabled chrome of a bare preview.
    const row = toolRow(renderer);
    expect(propOf(row, 'accessibilityState')).toEqual({ disabled: false });
    const onPress = propOf(row, 'onPress');
    expect(onPress).toBeTypeOf('function');

    // Nothing is presented before the press.
    expect(sheetOutput(renderer)).toHaveLength(0);

    act(() => {
      (onPress as () => void)();
    });

    // The read-only sheet shows the completed bash output.
    expect(sheetOutput(renderer)).toHaveLength(1);
  });
});

describe('SessionPreviewTranscript untrusted transcript', () => {
  it('does not translate tool labels in an untrusted transcript', async () => {
    requestMock.mockResolvedValue(['Traduit']);
    readMock.mockResolvedValue([]);
    writeMock.mockResolvedValue(undefined);
    setConfig({ enabled: true, model: TRANSLATION_MODEL });
    clearToolSummaryTranslationMemory();

    mountTranscript([
      makeAssistantMessage('m1', [makeBashPart('trusted-1', 'trusted-command', OUTPUT)]),
    ]);
    mountTranscript(
      [makeAssistantMessage('m2', [makeBashPart('untrusted-1', 'untrusted-command', OUTPUT)])],
      undefined,
      true
    );

    await settleTranslation();

    expect(requestMock).toHaveBeenCalled();
    const requested = requestMock.mock.calls.flatMap(
      call => (call[0] as { texts: readonly string[] }).texts
    );
    expect(requested).toContain('trusted-command');
    expect(requested).not.toContain('untrusted-command');
  });
});

describe('SessionPreviewTranscript empty placement', () => {
  // These cases assert the rendered structure only: `CenteredState` is a host
  // element here, so where the band lands is `CenteredState`'s own suite's job,
  // and the device run measures the painted gap between the two placements.
  it('centres an empty transcript only when the caller asks', () => {
    const title = i18n.t('agentChat.session.emptyTitle');
    const titled = (node: TestRenderer.ReactTestInstance): boolean =>
      typeof node.type === 'string' &&
      (node.type as string) === 'Text' &&
      propOf(node, 'children') === title;

    // The preview card reserves the transcript's space, so the default keeps the
    // state static in place and nothing can move the card around it.
    const card = mountTranscript([]);
    expect(
      card.root.findAll(
        node => typeof node.type === 'string' && (node.type as string) === 'CenteredState'
      )
    ).toHaveLength(0);
    expect(card.root.findAll(titled)).toHaveLength(1);

    // A caller whose transcript is the whole surface below its header hands the
    // state the band below that header, mocked here as a host element, where the
    // state centres with the same copy.
    const surface = mountTranscript([], 'center');
    const bands = surface.root.findAll(
      node => typeof node.type === 'string' && (node.type as string) === 'CenteredState'
    );
    const [band] = bands;
    if (!band) {
      throw new Error('the empty transcript did not render a centred band');
    }
    expect(bands).toHaveLength(1);
    expect(band.findAll(titled)).toHaveLength(1);
  });
});
