/* eslint-disable id-length, jest/max-expects, jest/no-conditional-in-test, jest/no-hooks, max-lines, require-await, sort-keys, typescript-eslint/no-base-to-string, typescript-eslint/no-unsafe-assignment, typescript-eslint/no-unsafe-type-assertion, typescript-eslint/require-await, unicorn/no-useless-undefined -- Fake CDP session returns verbatim responses for assertions; masked-output tests assert many unrelated fields at once. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { TAB_NOT_INSPECTABLE_ERROR } from './tab-debugger';
import { pngScanlinesOf, writeRgbPng } from './browser-png-test-images';
import {
  READ_BROWSER_TOOL_NAMES,
  isReadBrowserToolName,
  runReadBrowserTool,
} from './browser-tool-read-actions';
import { captureBrowserAriaSnapshot } from './browser-tool-snapshot';
import type { BrowserAriaNode, BrowserToolPageSession } from './browser-tool-snapshot';
import { UNCHECKED_TEXT_NOTE, captureAgentSnapshotView } from './browser-agent-frames';
import type { AgentFrameInventory, BrowserAgentFrame } from './browser-agent-frames';
import type { BrowserConsoleMessage, BrowserNetworkRequest } from './browser-tool-session';
import type { ScreenshotMaskInput, ScreenshotMaskResult } from './browser-screenshot-masking';

interface RecordedCommand {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

interface FakePageBody {
  readonly innerText?: string | null;
  readonly textContent?: string | null;
}

const evaluatePageExpression = (expression: string, body: FakePageBody | null): unknown => {
  // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- evaluates the generated in-page predicate against a mock document
  const run = new Function('document', `return (${expression});`) as (document: unknown) => unknown;

  return run({ body });
};

const axNode = (node: {
  backendDOMNodeId?: number;
  childIds?: string[];
  name?: string;
  nodeId: string;
  role?: string;
}): BrowserAriaNode => ({
  nodeId: node.nodeId,
  ...(node.backendDOMNodeId === undefined ? {} : { backendDOMNodeId: node.backendDOMNodeId }),
  ...(node.childIds === undefined ? {} : { childIds: node.childIds }),
  ...(node.name === undefined ? {} : { name: { value: node.name } }),
  ...(node.role === undefined ? {} : { role: { value: node.role } }),
});

const SAMPLE_TREE: BrowserAriaNode[] = [
  axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
  axNode({ backendDOMNodeId: 11, name: 'Welcome', nodeId: '2', role: 'heading' }),
  axNode({ backendDOMNodeId: 12, name: 'Submit', nodeId: '3', role: 'button' }),
];

const createSession = ({
  attachError,
  axNodes = SAMPLE_TREE,
  axNodesByFrame,
  boxes = {},
  consoleMessages = [],
  consoleMessagesSinceNavigation = consoleMessages,
  frameOwnerBackendNodeId = 99,
  frameTree,
  freshFrame,
  layoutMetrics,
  layoutMetricsError = false,
  requestsSinceLoad = [],
  pageBody = (): FakePageBody | null => ({ innerText: '' }),
  responseBody,
  runtimeResult,
  screenshot = 'QUJD',
}: {
  attachError?: Error;
  axNodes?: BrowserAriaNode[];
  axNodesByFrame?: Record<string, BrowserAriaNode[]>;
  boxes?: Record<number, { content: number[]; height: number; width: number }>;
  consoleMessages?: BrowserConsoleMessage[];
  /** What `consoleMessages({ all: false })` returns after a navigation; defaults to the whole buffer. */
  consoleMessagesSinceNavigation?: BrowserConsoleMessage[];
  frameOwnerBackendNodeId?: number;
  frameTree?: Record<string, unknown>;
  /** The frame the tab's screencast would hand back; absent means the session could not force one. */
  freshFrame?: string;
  layoutMetrics?: Record<string, unknown>;
  layoutMetricsError?: boolean;
  requestsSinceLoad?: BrowserNetworkRequest[];
  pageBody?: () => FakePageBody | null;
  responseBody?: { base64Encoded?: boolean; body?: string };
  runtimeResult?: (
    expression: string
  ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  screenshot?: string;
} = {}): {
  commands: RecordedCommand[];
  freshRequests: string[];
  /** The pixel size each forced frame asked the screencast for: undefined means the tab's own device pixels. */
  freshSizes: ({ readonly height: number; readonly width: number } | undefined)[];
  session: BrowserToolPageSession;
} => {
  const commands: RecordedCommand[] = [];
  const freshRequests: string[] = [];
  const freshSizes: ({ readonly height: number; readonly width: number } | undefined)[] = [];

  const session: BrowserToolPageSession = {
    attach: async () => {
      if (attachError !== undefined) {
        throw attachError;
      }
    },
    captureViewportImage: async (format, options) => {
      freshRequests.push(format);
      freshSizes.push(options?.size);

      return freshFrame;
    },
    consoleMessages: options =>
      options?.all === true ? consoleMessages : consoleMessagesSinceNavigation,
    networkRequestsSinceLoad: () => requestsSinceLoad,
    registerRefs: () => undefined,
    resolveTarget: async (target: string) => {
      if (target === 'e12') {
        return { backendNodeId: 12, kind: 'ref', ref: 'e12' };
      }

      return target === '#go' ? { kind: 'selector', nodeId: 42, selector: '#go' } : undefined;
    },
    send: async (method, params) => {
      commands.push({ method, params });

      if (method === 'Accessibility.getFullAXTree') {
        const frameId = params?.['frameId'];

        return {
          nodes: (typeof frameId === 'string' ? axNodesByFrame?.[frameId] : undefined) ?? axNodes,
        };
      }

      if (method === 'DOM.getBoxModel') {
        const backendNodeId = params?.['backendNodeId'];

        return typeof backendNodeId === 'number' && boxes[backendNodeId] !== undefined
          ? { model: boxes[backendNodeId] }
          : { model: { content: [1, 2, 3, 2, 3, 4, 1, 4], height: 2, width: 2 } };
      }

      if (method === 'Page.captureScreenshot') {
        return { data: screenshot };
      }

      if (method === 'Page.getFrameTree') {
        return frameTree ?? {};
      }

      if (method === 'Page.getLayoutMetrics') {
        if (layoutMetricsError) {
          throw new Error('layout metrics unavailable');
        }

        return layoutMetrics ?? {};
      }

      if (method === 'DOM.getFrameOwner') {
        return { backendNodeId: frameOwnerBackendNodeId };
      }

      if (method === 'Network.getResponseBody') {
        return responseBody ?? {};
      }

      if (method === 'Runtime.evaluate') {
        const expression = String(params?.['expression'] ?? '');

        if (runtimeResult !== undefined) {
          return runtimeResult(expression);
        }

        return { result: { value: evaluatePageExpression(expression, pageBody()) } };
      }

      return {};
    },
  };

  return { commands, freshRequests, freshSizes, session };
};

const flushMicrotasks = async (): Promise<void> => {
  for (let turn = 0; turn < 20; turn += 1) {
    // eslint-disable-next-line no-await-in-loop -- each await drains one microtask turn of the handler chain
    await Promise.resolve();
  }
};

interface FakeMutationObserverRecord {
  readonly callback: MutationCallback;
  disconnected: boolean;
  observedOptions: MutationObserverInit | undefined;
  observedTarget: unknown;
}

interface FakePage {
  readonly document: {
    readonly body: { readonly innerText: unknown; readonly textContent: unknown } | null;
  };
  readonly MutationObserver: new (callback: MutationCallback) => {
    disconnect: () => void;
    observe: (target: unknown, options?: MutationObserverInit) => void;
  };
  readonly observers: FakeMutationObserverRecord[];
  readonly reads: { innerTextCount: number; replacements: number; textContent: number };
  notifyMutation: () => void;
  replaceBody: (innerText: string | null, textContent?: string | null) => void;
  setInnerText: (value: string | null, notify?: boolean) => void;
  setTextContent: (value: string | null, notify?: boolean) => void;
}

const createFakePage = (
  initial: {
    readonly innerText?: string | null;
    readonly textContent?: string | null;
    readonly missingBody?: boolean;
  } = {}
): FakePage => {
  const reads = { innerTextCount: 0, replacements: 0, textContent: 0 };
  const observers: FakeMutationObserverRecord[] = [];
  // eslint-disable-next-line unicorn/prefer-dom-node-text-content -- fake DOM property mirrors the browser API
  const { innerText: initialInnerText, textContent: initialTextContent } = initial;
  let innerText: string | null = initialInnerText ?? '';
  let textContent = initialTextContent;
  let innerTextSource: { readonly source: unknown; readonly value: string } | undefined = undefined;
  let textContentSource: { readonly source: unknown; readonly value: string } | undefined =
    undefined;

  const sourceFor = (
    value: string,
    previous: { readonly source: unknown; readonly value: string } | undefined
  ): { readonly source: unknown; readonly value: string } => {
    if (previous?.value === value) {
      return previous;
    }

    const source =
      value.length === 0
        ? ''
        : {
            length: value.length,
            replace(pattern: RegExp, replacement: string): string {
              reads.replacements += 1;
              return value.replace(pattern, replacement);
            },
          };

    return { source, value };
  };

  const makeBody = () => ({
    get innerText() {
      reads.innerTextCount += 1;

      if (innerText === null) {
        return null;
      }

      innerTextSource = sourceFor(innerText, innerTextSource);

      return innerTextSource.source;
    },
    get textContent() {
      reads.textContent += 1;

      if (textContent === null || textContent === undefined) {
        return textContent;
      }

      textContentSource = sourceFor(textContent, textContentSource);

      return textContentSource.source;
    },
  });

  let body: ReturnType<typeof makeBody> | null = initial.missingBody === true ? null : makeBody();
  const pageDocument = {
    get body() {
      return body;
    },
  };

  const notifyMutation = (): void => {
    for (const observer of observers) {
      if (!observer.disconnected) {
        observer.callback(
          [{ type: 'childList' } as MutationRecord],
          observer as unknown as MutationObserver
        );
      }
    }
  };

  class FakeMutationObserver {
    readonly record: FakeMutationObserverRecord;

    constructor(onMutations: MutationCallback) {
      this.record = {
        callback: onMutations,
        disconnected: false,
        observedOptions: undefined,
        observedTarget: undefined,
      };
      observers.push(this.record);
    }

    observe(target: unknown, options?: MutationObserverInit): void {
      this.record.observedTarget = target;
      this.record.observedOptions = options;
    }

    disconnect(): void {
      this.record.disconnected = true;
    }
  }

  return {
    MutationObserver: FakeMutationObserver,
    document: pageDocument,
    notifyMutation,
    observers,
    reads,
    replaceBody: (nextInnerText, nextTextContent = null) => {
      innerText = nextInnerText;
      textContent = nextTextContent;
      body = makeBody();
    },
    setInnerText: (value, notify = false) => {
      innerText = value;

      if (notify) {
        notifyMutation();
      }
    },
    setTextContent: (value, notify = false) => {
      textContent = value;

      if (notify) {
        notifyMutation();
      }
    },
  };
};

const evaluateInFakePage = async (page: FakePage, expression: string): Promise<unknown> => {
  // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- evaluates the generated in-page expression against the fake page document
  const run = new Function('document', 'MutationObserver', `return (${expression});`) as (
    document: unknown,
    MutationObserver: unknown
  ) => unknown;

  return run(page.document, page.MutationObserver);
};

const createFakePageSession = (page: FakePage) =>
  createSession({
    runtimeResult: async expression => ({
      result: { value: await evaluateInFakePage(page, expression) },
    }),
  });

const startFakeWait = (
  page: FakePage,
  arguments_: Record<string, unknown>,
  options: Parameters<typeof runReadBrowserTool>[3] = {}
): {
  readonly commands: RecordedCommand[];
  readonly result: ReturnType<typeof runReadBrowserTool>;
} => {
  const { commands, session } = createFakePageSession(page);

  return {
    commands,
    result: runReadBrowserTool('browser_wait_for', arguments_, session, options),
  };
};

/** The next of several buffer reads, and an empty buffer after the last. */
const nextRead = <Entry>(reads: Entry[][]): Entry[] => reads.shift() ?? [];

const consoleMessage = (
  level: string,
  text: string,
  timestamp?: number
): BrowserConsoleMessage => ({
  level,
  text,
  ...(timestamp === undefined ? {} : { timestamp }),
});

const networkRequest = (
  requestId: string,
  overrides: Partial<BrowserNetworkRequest> = {}
): BrowserNetworkRequest => ({
  requestId,
  url: `https://example.com/${requestId}`,
  ...overrides,
});

describe('read browser tool names', () => {
  it('covers the whole read-only surface and accepts the kilo_ prefix', () => {
    expect(READ_BROWSER_TOOL_NAMES).toHaveLength(7);
    expect(isReadBrowserToolName('browser_snapshot')).toBe(true);
    expect(isReadBrowserToolName('browser_click')).toBe(false);
    expect(READ_BROWSER_TOOL_NAMES).not.toContain('browser_webmcp_list');
  });

  it('rejects an unknown tool without throwing', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_click', {}, session);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: expect.stringContaining('Unknown read-only browser tool'),
    });
  });

  it('rejects browser_webmcp_list because the page-actions family owns it', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_webmcp_list', {}, session);

    expect(isReadBrowserToolName('browser_webmcp_list')).toBe(false);
    expect(result).toStrictEqual({
      error: 'Unknown read-only browser tool: browser_webmcp_list.',
      ok: false,
    });
  });
});

describe('browser_snapshot', () => {
  it('returns the snapshot inline and notes an unusable filename', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool(
      'kilo_browser_snapshot',
      { filename: 'page.yaml' },
      session
    );

    expect(result.ok).toBe(true);
    const text = result.ok ? String(result.value) : '';
    expect(text).toContain('- button "Submit" [ref=e12]');
    expect(text).toContain('could not be written');
    expect(text.length).toBeGreaterThan(0);
  });

  it('reports an uninspectable tab as a tool error', async () => {
    const { session } = createSession({ attachError: new Error(TAB_NOT_INSPECTABLE_ERROR) });
    const result = await runReadBrowserTool('browser_snapshot', {}, session);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringContaining('cannot be inspected') });
  });

  it('translates the debugger\u2019s own chrome:// refusal', async () => {
    const { session } = createSession({ attachError: new Error('Cannot access a chrome:// URL') });
    const result = await runReadBrowserTool('browser_snapshot', {}, session);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringContaining('cannot be inspected') });
  });

  it('reads a granted iframe through its own document when the call targets its ref', async () => {
    const { session } = createSession({
      axNodesByFrame: {
        child: [
          axNode({ childIds: ['2'], nodeId: '1', role: 'RootWebArea' }),
          axNode({
            backendDOMNodeId: 21,
            name: 'card marker-42',
            nodeId: '2',
            role: 'StaticText',
          }),
        ],
      },
      frameOwnerBackendNodeId: 12,
      frameTree: {
        frameTree: {
          childFrames: [
            {
              frame: {
                id: 'child',
                parentId: 'main',
                securityOrigin: 'https://pay.example.com',
                url: 'https://pay.example.com/widget',
              },
            },
          ],
          frame: {
            id: 'main',
            securityOrigin: 'https://app.example.com',
            url: 'https://app.example.com/dashboard',
          },
        },
      },
    });

    const result = await runReadBrowserTool('browser_snapshot', { target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] },
    });

    expect(result.ok).toBe(true);
    const text = result.ok ? String(result.value) : '';

    expect(text).toContain('card marker-42');
    expect(text).not.toContain('Submit');
  });
});

describe('shared frame reader', () => {
  const AGENT_FRAMES: readonly BrowserAgentFrame[] = [
    { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/dashboard' },
    {
      id: 'child',
      origin: 'https://pay.example.com',
      parentId: 'main',
      url: 'https://pay.example.com/widget',
    },
  ];
  const asAppFrame = (frame: BrowserAgentFrame): BrowserAgentFrame => ({
    ...frame,
    origin: 'https://app.example.com',
  });
  const frameInventory = (): AgentFrameInventory => ({
    childSessions: new Map(),
    complete: true,
    frames: AGENT_FRAMES,
  });
  const MAIN_ONLY_FRAME_TREE = {
    frameTree: {
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  };
  const CHILD_FRAME_TREE = {
    frameTree: {
      childFrames: [
        {
          frame: {
            id: 'child',
            parentId: 'main',
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
        },
      ],
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  };
  const getFrameTreeCalls = (commands: readonly RecordedCommand[]): number =>
    commands.filter(command => command.method === 'Page.getFrameTree').length;
  const trackReadFrames = (): {
    readonly calls: () => number;
    readonly readFrames: () => Promise<AgentFrameInventory>;
  } => {
    let calls = 0;

    return {
      calls: () => calls,
      readFrames: async () => {
        calls += 1;

        return frameInventory();
      },
    };
  };
  const childSnapshotNodes = [
    axNode({ childIds: ['2'], nodeId: '1', role: 'RootWebArea' }),
    axNode({
      backendDOMNodeId: 21,
      name: 'card marker-42',
      nodeId: '2',
      role: 'StaticText',
    }),
  ];

  it('reuses the provided frame reader for a targeted snapshot', async () => {
    const { commands, session } = createSession({
      axNodesByFrame: { child: childSnapshotNodes },
      frameOwnerBackendNodeId: 12,
      frameTree: CHILD_FRAME_TREE,
    });
    const { calls, readFrames } = trackReadFrames();

    const result = await runReadBrowserTool('browser_snapshot', { target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] },
      readFrames,
    });

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('card marker-42');
    expect(calls()).toBeGreaterThan(0);
    // The one read of its own checks that no frame navigated while its tree was read.
    expect(getFrameTreeCalls(commands)).toBe(1);
  });

  it('reads the frame tree before and after a targeted snapshot without a provided reader', async () => {
    const { commands, session } = createSession({
      axNodesByFrame: { child: childSnapshotNodes },
      frameOwnerBackendNodeId: 12,
      frameTree: CHILD_FRAME_TREE,
    });

    const result = await runReadBrowserTool('browser_snapshot', { target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] },
    });

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('card marker-42');
    expect(getFrameTreeCalls(commands)).toBe(2);
  });

  it('reuses the provided frame reader for browser_find', async () => {
    const { commands, session } = createSession({ frameTree: MAIN_ONLY_FRAME_TREE });
    const { calls, readFrames } = trackReadFrames();

    const result = await runReadBrowserTool('browser_find', { text: 'submit' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      readFrames,
    });

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('Submit');
    expect(calls()).toBeGreaterThan(0);
    expect(getFrameTreeCalls(commands)).toBe(1);
  });

  it('reuses the provided frame reader for browser_console_messages', async () => {
    const { commands, session } = createSession({
      consoleMessages: [
        {
          frameId: 'child',
          level: 'info',
          text: 'from child',
          url: 'https://pay.example.com/widget.js',
        },
        {
          frameId: 'main',
          level: 'info',
          text: 'from main',
          url: 'https://app.example.com/app.js',
        },
      ],
      frameTree: MAIN_ONLY_FRAME_TREE,
    });
    const { calls, readFrames } = trackReadFrames();

    const result = await runReadBrowserTool('browser_console_messages', {}, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      readFrames,
    });

    const text = String(result.ok ? result.value : '');
    expect(text).toContain('from main');
    expect(text).not.toContain('from child');
    expect(calls()).toBeGreaterThan(0);
    expect(getFrameTreeCalls(commands)).toBe(1);
  });

  it('hides the entries of a frame that became readable or unreadable during the call', async () => {
    const { session } = createSession({
      consoleMessages: [
        { frameId: 'child', level: 'info', text: 'from the document that left' },
        { frameId: 'main', level: 'info', text: 'from main' },
      ],
      // By now the frame shows a document this agent may not read.
      frameTree: CHILD_FRAME_TREE,
    });

    const result = await runReadBrowserTool('browser_console_messages', {}, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      readFrames: async () => ({
        ...frameInventory(),
        frames: AGENT_FRAMES.map(frame => asAppFrame(frame)),
      }),
    });

    expect(result).toStrictEqual({ ok: true, value: '[info] from main' });
  });

  it('hides the entries of a frame that went to another origin and came back during the call', async () => {
    const { session } = createSession({ frameTree: CHILD_FRAME_TREE });
    const readable = networkRequest('main', { frameId: 'main', resourceType: 'XHR' });
    // The session drops a child frame's entries when it changes origin, so the second read no longer has them.
    const requestReads = [
      [networkRequest('evil', { frameId: 'child', resourceType: 'XHR' }), readable],
      [readable],
    ];
    const messageReads = [[{ frameId: 'child', level: 'info', text: 'from evil' }], []];
    const roundTrip: BrowserToolPageSession = {
      ...session,
      consoleMessages: () => nextRead(messageReads),
      networkRequestsSinceLoad: () => nextRead(requestReads),
    };
    const options = { agentScope: { readableOrigins: ['https://*'] } };

    await expect(
      runReadBrowserTool('browser_console_messages', {}, roundTrip, options)
    ).resolves.toStrictEqual({ ok: true, value: 'No console messages.' });

    const requests = await runReadBrowserTool('browser_network_requests', {}, roundTrip, options);

    expect(JSON.stringify(requests)).toContain('https://example.com/main');
    expect(JSON.stringify(requests)).not.toContain('https://example.com/evil');
  });

  it('reuses the provided frame reader for browser_network_requests', async () => {
    const { commands, session } = createSession({
      frameTree: MAIN_ONLY_FRAME_TREE,
      requestsSinceLoad: [
        networkRequest('child', {
          frameId: 'child',
          resourceType: 'XHR',
          status: 200,
          url: 'https://pay.example.com/charge',
        }),
        networkRequest('main', {
          frameId: 'main',
          resourceType: 'XHR',
          status: 200,
          url: 'https://app.example.com/api',
        }),
      ],
    });
    const { calls, readFrames } = trackReadFrames();

    const result = await runReadBrowserTool('browser_network_requests', {}, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      readFrames,
    });

    const text = String(result.ok ? result.value : '');
    expect(text).toContain('https://app.example.com/api');
    expect(text).not.toContain('pay.example.com/charge');
    expect(calls()).toBeGreaterThan(0);
    expect(getFrameTreeCalls(commands)).toBe(1);
  });

  it('reuses the provided frame reader for browser_network_request', async () => {
    const { commands, session } = createSession({
      frameTree: MAIN_ONLY_FRAME_TREE,
      requestsSinceLoad: [
        networkRequest('child', {
          frameId: 'child',
          resourceType: 'XHR',
          status: 200,
          url: 'https://pay.example.com/charge',
        }),
        networkRequest('main', {
          frameId: 'main',
          resourceType: 'XHR',
          status: 200,
          url: 'https://app.example.com/api',
        }),
      ],
    });
    const { calls, readFrames } = trackReadFrames();

    const result = await runReadBrowserTool('browser_network_request', { index: 1 }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      readFrames,
    });

    const text = String(result.ok ? result.value : '');
    expect(text).toContain('Request #1: GET https://app.example.com/api');
    expect(text).not.toContain('pay.example.com/charge');
    expect(calls()).toBeGreaterThan(0);
    expect(getFrameTreeCalls(commands)).toBe(1);
  });

  it('drops console and network records from detached or unknown frames even when no withheld frames remain', async () => {
    const { session } = createSession({
      consoleMessages: [
        {
          frameId: 'detached-pay',
          level: 'info',
          text: 'detached frame secret',
          url: 'https://app.example.com/fake.js',
        },
        {
          level: 'error',
          text: 'detached origin error',
          url: 'https://pay.example.com/widget.js',
        },
        {
          level: 'info',
          text: 'unattributed secret',
        },
        {
          frameId: 'main',
          level: 'info',
          text: 'active main log',
          url: 'https://app.example.com/app.js',
        },
      ],
      frameTree: MAIN_ONLY_FRAME_TREE,
      requestsSinceLoad: [
        networkRequest('detached', {
          frameId: 'detached-pay',
          resourceType: 'XHR',
          status: 200,
          url: 'https://pay.example.com/secret',
        }),
        networkRequest('unattributed', {
          resourceType: 'XHR',
          status: 200,
          url: 'https://cdn.example.com/orphan',
        }),
        networkRequest('main', {
          frameId: 'main',
          resourceType: 'XHR',
          status: 200,
          url: 'https://app.example.com/api',
        }),
      ],
    });
    const scope = { agentScope: { readableOrigins: ['https://app.example.com'] } };

    const consoleResult = await runReadBrowserTool('browser_console_messages', {}, session, scope);
    const consoleText = String(consoleResult.ok ? consoleResult.value : '');
    expect(consoleText).toContain('active main log');
    expect(consoleText).not.toContain('detached frame secret');
    expect(consoleText).not.toContain('detached origin error');
    expect(consoleText).not.toContain('unattributed secret');

    const listResult = await runReadBrowserTool('browser_network_requests', {}, session, scope);
    const listText = String(listResult.ok ? listResult.value : '');
    expect(listText).toContain('https://app.example.com/api');
    expect(listText).not.toContain('pay.example.com/secret');
    expect(listText).not.toContain('cdn.example.com/orphan');

    const detailResult = await runReadBrowserTool(
      'browser_network_request',
      { requestId: 'detached' },
      session,
      scope
    );
    expect(detailResult.ok).toBe(false);
  });

  it('reads a fresh frame inventory for browser_take_screenshot masking', async () => {
    const { commands, session } = createSession({
      frameTree: CHILD_FRAME_TREE,
      freshFrame: 'RlJFU0g=',
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 300, clientWidth: 400 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 300, clientWidth: 400 },
      },
    });
    const { calls, readFrames } = trackReadFrames();
    const maskedInputs: ScreenshotMaskInput[] = [];

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: async input => {
        maskedInputs.push(input);

        return { dataUrl: 'data:image/png;base64,TUFTS0VE', ok: true };
      },
      readFrames: async () => {
        const stale = await readFrames();

        return {
          ...stale,
          frames: stale.frames.filter(frame => frame.id === 'main'),
        };
      },
    });

    expect(result.ok).toBe(true);
    expect(calls()).toBe(0);
    expect(getFrameTreeCalls(commands)).toBeGreaterThan(0);
    expect(maskedInputs).toHaveLength(1);
    expect(maskedInputs[0]?.boxes.length).toBeGreaterThan(0);
  });
});

describe('hostile and sensitive input to the read tools', () => {
  it('refuses a regex whose worst case never ends, and still runs an ordinary one', async () => {
    const { session } = createSession();
    const nested = await runReadBrowserTool('browser_find', { regex: '(e+)+$' }, session);
    const ordinary = await runReadBrowserTool('browser_find', { regex: 'Wel.*e$' }, session);

    expect(nested.ok).toBe(false);
    expect(nested.ok ? '' : nested.error).toContain('could take too long to run');
    expect(String(ordinary.ok ? ordinary.value : '')).toContain('heading "Welcome"');
  });

  it('prints and filters request URLs without the credentials they carry', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('one', {
          resourceType: 'XHR',
          status: 200,
          url: 'https://api.example.com/items?page=2&access_token=SYN_QUERY_VALUE',
        }),
      ],
    });
    const listed = await runReadBrowserTool('browser_network_requests', {}, session);
    const detail = await runReadBrowserTool('browser_network_request', { index: 1 }, session);
    const probed = await runReadBrowserTool(
      'browser_network_requests',
      { filter: 'SYN_QUERY' },
      session
    );

    expect(String(listed.ok ? listed.value : '')).toContain(
      'https://api.example.com/items?page=2&access_token=[REDACTED]'
    );
    expect(String(detail.ok ? detail.value : '')).not.toContain('SYN_QUERY_VALUE');
    // A filter on the raw URL would tell the caller what the redaction hid.
    expect(probed).toStrictEqual({ ok: true, value: 'No network requests.' });
  });

  it('cuts a full-page capture of an endless page to a size it can render', async () => {
    const { commands, session } = createSession({
      layoutMetrics: { cssContentSize: { height: 5_000_000, width: 1000 } },
    });
    const result = await runReadBrowserTool('browser_take_screenshot', { fullPage: true }, session);
    const capture = commands.find(command => command.method === 'Page.captureScreenshot');

    expect(capture?.params?.['clip']).toStrictEqual({
      height: 16_384,
      scale: 1,
      width: 1000,
      // eslint-disable-next-line id-length -- CDP `clip` fields are named x and y
      x: 0,
      // eslint-disable-next-line id-length -- see above
      y: 0,
    });
    expect(result.ok ? JSON.stringify(result.value) : '').toContain('1000x16384 CSS pixels');
  });
});

describe('browser_find', () => {
  it('finds text case-insensitively under the node path', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_find', { text: 'submit' }, session);

    expect(result.ok).toBe(true);
    const text = result.ok ? String(result.value) : '';
    expect(text).toContain('Found 1 match(es) for "submit"');
    expect(text).toContain("Path: button 'Submit'");
    expect(text).toContain('- button "Submit" [ref=e12]');
  });

  it('keeps the refs of the last snapshot: a find only adds to the registry', async () => {
    const { session } = createSession();
    const registrations: unknown[] = [];
    const recording: BrowserToolPageSession = {
      ...session,
      registerRefs: (_refs, options) => {
        registrations.push(options);
      },
    };

    await runReadBrowserTool('browser_find', { text: 'submit' }, recording);
    await runReadBrowserTool('browser_find', { text: 'submit' }, recording, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
    });
    await runReadBrowserTool('browser_snapshot', {}, recording);

    expect(registrations).toStrictEqual([{ merge: true }, { merge: true }, { merge: false }]);
  });

  it('finds by regex', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_find', { regex: '/wel+come/i' }, session);

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('heading "Welcome"');
  });

  it('keeps every match for a global-flag regex', async () => {
    const { session } = createSession({
      axNodes: [
        axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 11, name: 'First', nodeId: '2', role: 'button' }),
        axNode({ backendDOMNodeId: 12, name: 'Second', nodeId: '3', role: 'button' }),
      ],
    });
    const result = await runReadBrowserTool('browser_find', { regex: '/button/gu' }, session);

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('Found 2 match(es)');
  });

  it('returns a successful no-match result', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_find', { text: 'nothing-here' }, session);

    expect(result.ok).toBe(true);
    expect(String(result.ok ? result.value : '')).toContain('No matches for "nothing-here"');
  });

  it('says when text was left out of what it searched', async () => {
    const { session } = createSession({
      frameTree: MAIN_ONLY_FRAME_TREE,
      runtimeResult: () => ({
        result: { value: JSON.stringify({ hidden: ['Submit'], truncated: true, values: [] }) },
      }),
    });
    const agentSession: BrowserToolPageSession = {
      ...session,
      send: (method, params) =>
        method === 'Page.createIsolatedWorld'
          ? Promise.resolve({ executionContextId: 5 })
          : session.send(method, params),
    };
    const find = async (text: string): Promise<string> => {
      const result = await runReadBrowserTool('browser_find', { text }, agentSession, {
        agentScope: { readableOrigins: ['https://app.example.com'] },
      });

      return result.ok ? String(result.value) : '';
    };

    await expect(find('submit')).resolves.toBe(
      `No matches for "submit" in the current page snapshot.\n${UNCHECKED_TEXT_NOTE}`
    );
    const found = await find('welcome');

    expect(found).toContain('Found 1 match(es) for "welcome"');
    expect(found).toContain(UNCHECKED_TEXT_NOTE);
  });

  it('rejects both or neither query', async () => {
    const { session } = createSession();

    await expect(runReadBrowserTool('browser_find', {}, session)).resolves.toMatchObject({
      ok: false,
    });
    await expect(
      runReadBrowserTool('browser_find', { regex: 'a', text: 'a' }, session)
    ).resolves.toMatchObject({ ok: false });
  });

  // More printed lines than one snapshot shows, short enough that all of them fit one result: the needle is the 2,102nd line.
  const LONG_TREE: BrowserAriaNode[] = [
    axNode({
      childIds: [
        ...[...Array.from({ length: 2100 }).keys()].map(index => `i${String(index)}`),
        'n',
      ],
      nodeId: 'root',
      role: 'generic',
    }),
    ...[...Array.from({ length: 2100 }).keys()].map(index =>
      axNode({
        backendDOMNodeId: 1000 + index,
        name: String(index),
        nodeId: `i${String(index)}`,
        role: 'button',
      })
    ),
    axNode({ backendDOMNodeId: 99_999, name: 'Needle 777', nodeId: 'n', role: 'button' }),
  ];
  const MAIN_ONLY_FRAME_TREE = {
    frameTree: {
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  };

  it('finds a match past the lines one snapshot prints, with its ref', async () => {
    const { session } = createSession({ axNodes: LONG_TREE });
    const result = await runReadBrowserTool('browser_find', { text: 'Needle 777' }, session);

    expect(String(result.ok ? result.value : '')).toContain('Found 1 match(es) for "Needle 777"');
    expect(String(result.ok ? result.value : '')).toContain('- button "Needle 777" [ref=e99999]');
  });

  it('finds a match past the printed lines for an agent caller and registers its ref', async () => {
    const registered: string[][] = [];
    const { session } = createSession({ axNodes: LONG_TREE, frameTree: MAIN_ONLY_FRAME_TREE });
    const result = await runReadBrowserTool(
      'browser_find',
      { text: 'Needle 777' },
      {
        ...session,
        registerRefs: entries => {
          registered.push(entries.map(entry => entry.ref));
        },
      },
      { agentScope: { readableOrigins: ['https://app.example.com'] } }
    );

    expect(String(result.ok ? result.value : '')).toContain('- button "Needle 777" [ref=e99999]');
    expect(registered.at(-1)).toContain('e99999');
  });

  it('leaves browser_snapshot capped at the printed-line limit', async () => {
    const { session } = createSession({ axNodes: LONG_TREE, frameTree: MAIN_ONLY_FRAME_TREE });
    const panel = await runReadBrowserTool('browser_snapshot', {}, session);
    const agent = await runReadBrowserTool('browser_snapshot', {}, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
    });

    for (const result of [panel, agent]) {
      expect(String(result.ok ? result.value : '')).toContain('(snapshot truncated at 2000 lines)');
      expect(String(result.ok ? result.value : '')).not.toContain('Needle 777');
    }
  });

  it('walks the same number of lines on the DOM-walker fallback as on the accessibility tree', async () => {
    // An empty accessibility tree sends the capture to the injected DOM walker.
    const { commands, session } = createSession({ axNodes: [] });
    await runReadBrowserTool('browser_find', { text: 'Needle' }, session);
    const walker = commands.find(
      command =>
        command.method === 'Runtime.evaluate' &&
        String(command.params?.['expression']).includes('"maxNameLength"')
    );

    expect(String(walker?.params?.['expression'])).toContain('"maxLines":50000');
  });

  it('names the line bound a capture actually stopped at', async () => {
    const { session } = createSession({ axNodes: LONG_TREE, frameTree: MAIN_ONLY_FRAME_TREE });
    const panel = await captureBrowserAriaSnapshot(session, { maxLines: 5 });
    const agent = await captureAgentSnapshotView(
      session,
      { readableOrigins: ['https://app.example.com'] },
      { maxLines: 5 }
    );

    for (const text of [panel.text, agent.text]) {
      expect(text).toContain('(snapshot truncated at 5 lines)');
    }
  });

  // More lines than a search reads: the needle sits past the search's line bound.
  const PAST_FIND_BOUND_TREE: BrowserAriaNode[] = [
    axNode({
      childIds: [
        ...[...Array.from({ length: 50_005 }).keys()].map(index => `b${String(index)}`),
        'n',
      ],
      nodeId: 'root',
      role: 'generic',
    }),
    ...[...Array.from({ length: 50_005 }).keys()].map(index =>
      axNode({
        backendDOMNodeId: 1000 + index,
        name: `Item ${String(index)}`,
        nodeId: `b${String(index)}`,
        role: 'button',
      })
    ),
    axNode({ backendDOMNodeId: 999_999, name: 'Needle 9', nodeId: 'n', role: 'button' }),
  ];

  it('says a search that hit its line bound stopped there, and where, instead of "No matches"', async () => {
    const { session } = createSession({
      axNodes: PAST_FIND_BOUND_TREE,
      frameTree: MAIN_ONLY_FRAME_TREE,
    });
    const panel = await runReadBrowserTool('browser_find', { text: 'Needle 9' }, session);
    const agent = await runReadBrowserTool('browser_find', { text: 'Needle 9' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
    });

    for (const result of [panel, agent]) {
      const text = String(result.ok ? result.value : '');

      expect(text).not.toContain('No matches');
      expect(text).toContain(
        'No match for "Needle 9" in the first 50000 lines of the page snapshot. The search stopped there, after button \'Item 49999\'; the rest of the page was not searched.'
      );
    }
  });

  it('notes where a search that hit its line bound stopped when it still found matches', async () => {
    const { session } = createSession({ axNodes: PAST_FIND_BOUND_TREE });
    const result = await runReadBrowserTool('browser_find', { text: 'Item 4999' }, session);
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('Found 11 match(es) for "Item 4999"');
    expect(text).toContain(
      "The search stopped after 50000 lines, at button 'Item 49999'; the rest of the page was not searched."
    );
  });
});

describe('browser_take_screenshot', () => {
  const FRAME_TREE_WITH_PAY = {
    frameTree: {
      childFrames: [
        {
          frame: {
            id: 'f1',
            parentId: 'main',
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
        },
      ],
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  };

  const recordMask = (): {
    readonly inputs: ScreenshotMaskInput[];
    readonly mask: (input: ScreenshotMaskInput) => Promise<ScreenshotMaskResult>;
  } => {
    const inputs: ScreenshotMaskInput[] = [];

    return {
      inputs,
      mask: input => {
        inputs.push(input);

        return Promise.resolve({ dataUrl: 'data:image/png;base64,TUFTS0VE', ok: true });
      },
    };
  };

  const frameTreeWithChild = (
    childOrigin: string | undefined,
    childUrl?: string
  ): Record<string, unknown> => ({
    frameTree: {
      ...(childOrigin === undefined
        ? {}
        : {
            childFrames: [
              {
                frame: {
                  id: 'f1',
                  parentId: 'main',
                  securityOrigin: childOrigin,
                  url: childUrl ?? `${childOrigin}/widget`,
                },
              },
            ],
          }),
      frame: {
        id: 'main',
        securityOrigin: 'https://app.example.com',
        url: 'https://app.example.com/dashboard',
      },
    },
  });

  const frameTreeWithMain = (origin: string, url: string): Record<string, unknown> => ({
    frameTree: {
      frame: {
        id: 'main',
        securityOrigin: origin,
        url,
      },
    },
  });

  interface FieldBoxPayload {
    readonly height: number;
    readonly width: number;
    readonly x: number;
    readonly y: number;
  }

  const sessionChangingFieldsOnCapture = (
    before: {
      readonly fieldBoxes: Readonly<Record<string, readonly FieldBoxPayload[]>>;
      readonly frameTree: Record<string, unknown>;
    },
    after: {
      readonly fieldBoxes: Readonly<Record<string, readonly FieldBoxPayload[]>>;
      readonly frameTree: Record<string, unknown>;
    },
    readableFrames = 2
  ): BrowserToolPageSession => {
    let afterCapture = false;
    let preReads = 0;
    let nextContextId = 1;
    const preReadsDone = Promise.withResolvers<void>();
    const contextFrames = new Map<number, string>();
    const base = createSession({
      boxes: { 99: { content: [40, 120, 440, 120, 440, 320, 40, 320], height: 200, width: 400 } },
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });
    const current = () => (afterCapture ? after : before);

    return {
      ...base.session,
      send: async (method, params) => {
        if (method === 'Page.getFrameTree') {
          return current().frameTree;
        }

        if (method === 'Page.createIsolatedWorld') {
          const executionContextId = nextContextId;

          nextContextId += 1;
          contextFrames.set(executionContextId, String(params?.['frameId'] ?? ''));

          return { executionContextId };
        }

        if (
          method === 'Runtime.evaluate' &&
          String(params?.['expression'] ?? '').includes('field-boxes')
        ) {
          const frameId = contextFrames.get(Number(params?.['contextId'])) ?? '';
          const payload = {
            boxes: current().fieldBoxes[frameId] ?? [],
            scrollX: 0,
            scrollY: 0,
          };

          if (!afterCapture) {
            preReads += 1;

            if (preReads === readableFrames) {
              preReadsDone.resolve();
            }
          }

          return { result: { value: JSON.stringify(payload) } };
        }

        if (method === 'Page.captureScreenshot') {
          await preReadsDone.promise;
          afterCapture = true;
        }

        return base.session.send(method, params);
      },
    };
  };

  const sessionChangingFramesOnCapture = (
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ): BrowserToolPageSession => {
    let current = before;
    const base = createSession({
      boxes: { 99: { content: [0, 0, 100, 0, 100, 50, 0, 50], height: 50, width: 100 } },
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });

    return {
      ...base.session,
      send: async (method, params) => {
        if (method === 'Page.captureScreenshot') {
          current = after;
        }

        if (method === 'Page.getFrameTree') {
          await base.session.send(method, params);

          return current;
        }

        return base.session.send(method, params);
      },
    };
  };

  const captureAcrossFrameChange = async (
    before: Record<string, unknown>,
    after: Record<string, unknown>
  ): Promise<{
    readonly error: string;
    readonly inputs: readonly ScreenshotMaskInput[];
    readonly ok: boolean;
  }> => {
    const session = sessionChangingFramesOnCapture(before, after);
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    return { error: result.ok ? '' : result.error, inputs, ok: result.ok };
  };

  it('masks a frame inserted while the screenshot is being captured', async () => {
    const { inputs, ok } = await captureAcrossFrameChange(
      frameTreeWithChild(undefined),
      frameTreeWithChild('https://pay.example.com')
    );

    expect(ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 50, left: 0, top: 0, width: 100 }]);
  });

  it('masks a frame moved to another origin while the screenshot is being captured', async () => {
    const { inputs, ok } = await captureAcrossFrameChange(
      frameTreeWithChild('https://app.example.com'),
      frameTreeWithChild('https://pay.example.com')
    );

    expect(ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 50, left: 0, top: 0, width: 100 }]);
  });

  it('masks a field introduced by a same-origin frame navigation during capture', async () => {
    const session = sessionChangingFieldsOnCapture(
      {
        fieldBoxes: {},
        frameTree: frameTreeWithChild('https://app.example.com', 'https://app.example.com/step-1'),
      },
      {
        fieldBoxes: { f1: [{ height: 40, width: 120, x: 10, y: 20 }] },
        frameTree: frameTreeWithChild('https://app.example.com', 'https://app.example.com/step-2'),
      }
    );
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 40, left: 50, top: 140, width: 120 }]);
  });

  it('keeps covering a field that moves while the screenshot is being captured', async () => {
    const frameTree = frameTreeWithChild('https://app.example.com');
    const session = sessionChangingFieldsOnCapture(
      {
        fieldBoxes: { f1: [{ height: 40, width: 120, x: 10, y: 20 }] },
        frameTree,
      },
      {
        fieldBoxes: { f1: [{ height: 40, width: 120, x: 70, y: 90 }] },
        frameTree,
      }
    );
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.boxes).toStrictEqual([
      { height: 40, left: 50, top: 140, width: 120 },
      { height: 40, left: 110, top: 210, width: 120 },
    ]);
  });

  it('fails closed when the main frame navigates outside the read scope during capture', async () => {
    const { error, inputs, ok } = await captureAcrossFrameChange(
      frameTreeWithMain('https://app.example.com', 'https://app.example.com/dashboard'),
      frameTreeWithMain('https://pay.example.com', 'https://pay.example.com/checkout')
    );

    expect(ok).toBe(false);
    expect(error).toContain('no screenshot was returned');
    expect(inputs).toStrictEqual([]);
  });

  it('starts mask-box probes while the screenshot capture is still pending', async () => {
    const base = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });
    const captureGate = Promise.withResolvers<void>();
    const session: BrowserToolPageSession = {
      ...base.session,
      send: async (method, params) => {
        if (method === 'Page.captureScreenshot') {
          await captureGate.promise;
        }

        return base.session.send(method, params);
      },
    };
    const pending = runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: async () => ({ dataUrl: 'data:image/png;base64,TUFTS0VE', ok: true }),
    });

    await flushMicrotasks();
    const probesStarted = base.commands.some(command => command.method === 'Page.getFrameTree');
    captureGate.resolve();
    const result = await pending;

    expect(probesStarted).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('measures an element box and layout metrics concurrently', async () => {
    const base = createSession({
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });
    const boxGate = Promise.withResolvers<void>();
    const metricsGate = Promise.withResolvers<void>();
    let boxStarted = false;
    let metricsStarted = false;
    const session: BrowserToolPageSession = {
      ...base.session,
      send: async (method, params) => {
        if (method === 'DOM.getBoxModel') {
          boxStarted = true;
          await boxGate.promise;
        }

        if (method === 'Page.getLayoutMetrics') {
          metricsStarted = true;
          await metricsGate.promise;
        }

        return base.session.send(method, params);
      },
    };
    const pending = runReadBrowserTool('browser_take_screenshot', { target: 'e12' }, session);

    await flushMicrotasks();
    const bothStarted = boxStarted && metricsStarted;
    boxGate.resolve();
    metricsGate.resolve();
    const result = await pending;

    expect(bothStarted).toBe(true);
    expect(result.ok).toBe(true);
  });

  it('takes the frame the tab can force instead of waiting for the next presented one', async () => {
    const { commands, freshRequests, session } = createSession({ freshFrame: 'RlJFU0g=' });

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session);

    expect(result.ok).toBe(true);
    expect(freshRequests).toStrictEqual(['png']);
    // The forced frame is the image: no plain capture went out.
    expect(commands.some(command => command.method === 'Page.captureScreenshot')).toBe(false);
    expect(result.ok ? result.value : undefined).toMatchObject({
      dataUrl: 'data:image/png;base64,RlJFU0g=',
      mediaType: 'image/png',
    });
  });

  it('re-deflates the forced frame for size without changing its scanlines', async () => {
    const png = writeRgbPng({ level: 0, size: { height: 120, width: 200 } });
    const frame = Buffer.from(png).toString('base64');
    const { session } = createSession({ freshFrame: frame });

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session);
    const { dataUrl } = z
      .object({ dataUrl: z.string() })
      .parse(result.ok ? result.value : undefined);
    const base64 = dataUrl.replace('data:image/png;base64,', '');

    expect(base64.length).toBeGreaterThan(0);
    expect(base64.length).toBeLessThan(frame.length);
    expect(pngScanlinesOf(Buffer.from(base64, 'base64')).equals(pngScanlinesOf(png))).toBe(true);
  });

  it('re-deflates a masked image the masker encoded for speed', async () => {
    const png = writeRgbPng({ level: 0, size: { height: 120, width: 200 } });
    const masked = Buffer.from(png).toString('base64');
    const { session } = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      freshFrame: 'RlJFU0g=',
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 120, clientWidth: 200 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 120, clientWidth: 200 },
      },
    });

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: async () => ({ dataUrl: `data:image/png;base64,${masked}`, ok: true }),
    });
    const { dataUrl } = z
      .object({ dataUrl: z.string() })
      .parse(result.ok ? result.value : undefined);
    const base64 = dataUrl.replace('data:image/png;base64,', '');

    expect(base64.length).toBeLessThan(masked.length);
    expect(pngScanlinesOf(Buffer.from(base64, 'base64')).equals(pngScanlinesOf(png))).toBe(true);
  });

  it('falls back to a plain capture when the tab cannot force a frame', async () => {
    const { commands, session } = createSession({ screenshot: 'UExBSU4=' });

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session);

    expect(result.ok ? result.value : undefined).toMatchObject({
      dataUrl: 'data:image/png;base64,UExBSU4=',
    });
    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: { format: 'png', fromSurface: true },
    });
  });

  it('never takes a forced frame for a full-page or an element capture', async () => {
    const { freshRequests, session } = createSession({ freshFrame: 'RlJFU0g=' });

    await runReadBrowserTool('browser_take_screenshot', { fullPage: true, type: 'png' }, session);
    await runReadBrowserTool('browser_take_screenshot', { target: 'e12' }, session);

    expect(freshRequests).toStrictEqual([]);
  });

  it('keeps a webp request off the forced frame, which has no webp format', async () => {
    const { commands, freshRequests, session } = createSession({
      freshFrame: 'RlJFU0g=',
      screenshot: 'V0VCUA==',
    });

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'webp' }, session);

    // `Page.startScreencast` would answer with png or jpeg bytes; the plain capture is the one that honours webp.
    expect(freshRequests).toStrictEqual([]);
    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: { format: 'webp', fromSurface: true },
    });
    expect(result.ok ? result.value : undefined).toMatchObject({
      dataUrl: 'data:image/webp;base64,V0VCUA==',
      mediaType: 'image/webp',
    });
  });

  it('reads frame owners only for withheld frame chains when other readable children have no fields', async () => {
    const { commands, session } = createSession({
      frameTree: {
        frameTree: {
          childFrames: [
            {
              frame: {
                id: 'f1',
                parentId: 'main',
                securityOrigin: 'https://pay.example.com',
                url: 'https://pay.example.com/widget',
              },
            },
            {
              frame: {
                id: 'f2',
                parentId: 'main',
                securityOrigin: 'https://app.example.com',
                url: 'https://app.example.com/plain',
              },
            },
          ],
          frame: {
            id: 'main',
            securityOrigin: 'https://app.example.com',
            url: 'https://app.example.com/dashboard',
          },
        },
      },
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });
    const { mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    const ownerReads = commands
      .filter(command => command.method === 'DOM.getFrameOwner')
      .map(command => command.params?.['frameId']);

    expect(ownerReads.length).toBeGreaterThan(0);
    expect(ownerReads.every(frameId => frameId === 'f1')).toBe(true);
  });

  it('masks the forced frame with the viewport geometry, in the image the mask is applied to', async () => {
    const { session } = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      freshFrame: 'RlJFU0g=',
      // A masked css capture needs a proven scale: the CSS viewport is what makes the image CSS-sized.
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 400, clientWidth: 800 },
      },
    });
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.dataUrl).toBe('data:image/png;base64,RlJFU0g=');
  });

  it('masks a withheld frame inside an element capture in the clip coordinate space', async () => {
    // The clip is the iframe's own rect, so its page-space box lands at the image origin.
    const iframeRect = { content: [40, 120, 440, 120, 440, 320, 40, 320], height: 200, width: 400 };
    const { session } = createSession({
      boxes: { 12: iframeRect, 99: iframeRect },
      frameTree: FRAME_TREE_WITH_PAY,
    });
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 200, left: 0, top: 0, width: 400 }]);
    expect(inputs[0]?.scale).toBe(1);
  });

  it('renders a device-scale element capture at the device pixel ratio', async () => {
    const iframeRect = { content: [40, 120, 440, 120, 440, 320, 40, 320], height: 200, width: 400 };
    const { commands, session } = createSession({
      boxes: { 12: iframeRect, 99: iframeRect },
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        cssLayoutViewport: { clientWidth: 400 },
        layoutViewport: { clientWidth: 800 },
      },
    });
    const { inputs, mask } = recordMask();

    await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'device', target: 'e12' },
      session,
      {
        agentScope: { readableOrigins: ['https://app.example.com'] },
        maskScreenshot: mask,
      }
    );

    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: {
        clip: { height: 200, scale: 2, width: 400, x: 40, y: 120 },
        format: 'png',
        fromSurface: true,
      },
    });
    expect(inputs[0]?.scale).toBe(2);
  });

  it('renders a device-scale element capture for a panel caller too', async () => {
    const { commands, session } = createSession({
      boxes: { 12: { content: [10, 20, 110, 20, 110, 70, 10, 70], height: 50, width: 100 } },
      layoutMetrics: {
        cssLayoutViewport: { clientWidth: 400 },
        layoutViewport: { clientWidth: 800 },
      },
    });

    // The side panel and a workflow run have no agent scope, and still asked for device pixels.
    await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'device', target: 'e12' },
      session
    );

    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: {
        clip: { height: 50, scale: 2, width: 100, x: 10, y: 20 },
        format: 'png',
        fromSurface: true,
      },
    });
  });

  it('reports the masked image as PNG whatever the capture type was', async () => {
    const iframeRect = { content: [40, 120, 440, 120, 440, 320, 40, 320], height: 200, width: 400 };
    const { session } = createSession({
      boxes: { 12: iframeRect, 99: iframeRect },
      frameTree: FRAME_TREE_WITH_PAY,
    });
    const { mask } = recordMask();

    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'css', target: 'e12', type: 'jpeg' },
      session,
      { agentScope: { readableOrigins: ['https://app.example.com'] }, maskScreenshot: mask }
    );

    expect(result).toMatchObject({
      ok: true,
      value: { dataUrl: 'data:image/png;base64,TUFTS0VE', mediaType: 'image/png' },
    });
  });

  it('keeps the capture media type when nothing is masked', async () => {
    const { session } = createSession({ frameTree: FRAME_TREE_WITH_PAY });

    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'css', type: 'jpeg' },
      session,
      {
        agentScope: { readableOrigins: ['https://app.example.com', 'https://pay.example.com'] },
        maskScreenshot: () =>
          Promise.resolve({ dataUrl: 'data:image/png;base64,TUFTS0VE', ok: true }),
      }
    );

    expect(result).toMatchObject({
      ok: true,
      value: { dataUrl: 'data:image/jpeg;base64,QUJD', mediaType: 'image/jpeg' },
    });
  });

  it('captures and masks a scrolled element in document space', async () => {
    // The box model reports viewport coordinates; the clip the capture takes is document-space.
    const viewportRect = {
      content: [40, 120, 440, 120, 440, 320, 40, 320],
      height: 200,
      width: 400,
    };
    const { commands, session } = createSession({
      boxes: { 12: viewportRect, 99: viewportRect },
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        cssLayoutViewport: { clientWidth: 400 },
        cssVisualViewport: { pageX: 100, pageY: 50 },
        layoutViewport: { clientWidth: 400 },
      },
    });
    const { inputs, mask } = recordMask();

    await runReadBrowserTool('browser_take_screenshot', { scale: 'css', target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: {
        clip: { height: 200, scale: 1, width: 400, x: 140, y: 170 },
        format: 'png',
        fromSurface: true,
      },
    });
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 200, left: 0, top: 0, width: 400 }]);
  });

  it('masks a scrolled viewport capture where the frame paints in the image', async () => {
    const viewportRect = {
      content: [40, 120, 440, 120, 440, 320, 40, 320],
      height: 200,
      width: 400,
    };
    const { session } = createSession({
      boxes: { 99: viewportRect },
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 200, clientWidth: 400 },
        cssVisualViewport: { pageX: 100, pageY: 50 },
        layoutViewport: { clientHeight: 200, clientWidth: 400 },
      },
    });
    const { inputs, mask } = recordMask();

    await runReadBrowserTool('browser_take_screenshot', { scale: 'css' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    // The withheld frame sits at viewport (40,120); the viewport image starts at the scroll position.
    expect(inputs[0]?.boxes).toStrictEqual([{ height: 200, left: 40, top: 120, width: 400 }]);
  });

  it('takes a css-scale viewport capture at the CSS size on a 2x tab, and masks at that scale', async () => {
    const { freshSizes, session } = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      freshFrame: 'RlJFU0g=',
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 800, clientWidth: 1600 },
      },
    });
    const { inputs, mask } = recordMask();

    await runReadBrowserTool('browser_take_screenshot', { scale: 'css', type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    // The image is the viewport in CSS pixels: the screencast is asked for that size, not the tab's 2x pixels.
    expect(freshSizes).toStrictEqual([{ height: 400, width: 800 }]);
    // The mask boxes are CSS pixels, so they map onto that image one for one.
    expect(inputs[0]?.scale).toBe(1);
  });

  it('refuses a masked css capture when the CSS viewport is unknown, instead of masking at a guess', async () => {
    const { session } = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        // The layout viewport is in device pixels; without a CSS width there is neither a viewport nor a ratio.
        layoutViewport: { clientHeight: 800, clientWidth: 1600 },
      },
    });
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'css', type: 'png' },
      session,
      { agentScope: { readableOrigins: ['https://app.example.com'] }, maskScreenshot: mask }
    );

    // A 1x mask over a device-pixel image would leave a withheld frame's pixels visible: fail closed instead.
    expect(result.ok).toBe(false);
    expect(inputs).toStrictEqual([]);
    expect(result.ok ? '' : result.error).toContain('viewport could not be measured');
  });

  it('clips a device-scale viewport capture at the tab\u2019s ratio and masks at the same scale', async () => {
    const { commands, freshSizes, session } = createSession({
      frameTree: FRAME_TREE_WITH_PAY,
      layoutMetrics: {
        cssLayoutViewport: { clientHeight: 400, clientWidth: 800 },
        cssVisualViewport: { pageX: 0, pageY: 0 },
        layoutViewport: { clientHeight: 800, clientWidth: 1600 },
      },
    });
    const { inputs, mask } = recordMask();

    await runReadBrowserTool('browser_take_screenshot', { scale: 'device', type: 'png' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    // A device-pixel capture is the viewport rendered at the tab's own ratio: no css size is asked for, and the
    // Plain capture cuts exactly that region.
    expect(freshSizes).toStrictEqual([undefined]);
    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: {
        clip: { height: 400, scale: 2, width: 800, x: 0, y: 0 },
        format: 'png',
        fromSurface: true,
      },
    });
    expect(inputs[0]?.scale).toBe(2);
  });

  it('drops a withheld frame that the element clip does not overlap', async () => {
    const { session } = createSession({
      boxes: {
        12: { content: [0, 0, 200, 0, 200, 100, 0, 100], height: 100, width: 200 },
        99: { content: [300, 400, 500, 400, 500, 500, 300, 500], height: 100, width: 200 },
      },
      frameTree: FRAME_TREE_WITH_PAY,
    });
    const { inputs, mask } = recordMask();

    const result = await runReadBrowserTool('browser_take_screenshot', { target: 'e12' }, session, {
      agentScope: { readableOrigins: ['https://app.example.com'] },
      maskScreenshot: mask,
    });

    expect(result.ok).toBe(true);
    expect(inputs).toHaveLength(0);
    expect(result).toMatchObject({ value: { dataUrl: 'data:image/png;base64,QUJD' } });
  });

  it('returns the image and a text line', async () => {
    const { commands, session } = createSession();
    const result = await runReadBrowserTool('browser_take_screenshot', { type: 'png' }, session);

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      value: { dataUrl: 'data:image/png;base64,QUJD', mediaType: 'image/png' },
    });
    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: { format: 'png', fromSurface: true },
    });
  });

  it('captures beyond the viewport for fullPage', async () => {
    const { commands, session } = createSession();
    await runReadBrowserTool('browser_take_screenshot', { fullPage: true }, session);

    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: { captureBeyondViewport: true, format: 'png', fromSurface: true },
    });
  });

  it('clips to an element target', async () => {
    const { commands, session } = createSession({
      boxes: { 12: { content: [3, 4, 13, 4, 13, 14, 3, 14], height: 10, width: 10 } },
    });
    const result = await runReadBrowserTool('browser_take_screenshot', { target: 'e12' }, session);

    expect(result.ok).toBe(true);
    expect(commands).toContainEqual({
      method: 'Page.captureScreenshot',
      params: {
        clip: { height: 10, scale: 1, width: 10, x: 3, y: 4 },
        format: 'png',
        fromSurface: true,
      },
    });
  });

  it('keeps a panel element capture working when layout metrics fail', async () => {
    const { session } = createSession({ layoutMetricsError: true });

    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'css', target: 'e12', type: 'png' },
      session
    );

    expect(result.ok).toBe(true);
  });

  it('fails an agent element capture closed when layout metrics fail', async () => {
    const { session } = createSession({ layoutMetricsError: true });

    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { scale: 'css', target: 'e12', type: 'png' },
      session,
      { agentScope: { readableOrigins: ['https://app.example.com'] } }
    );

    expect(result.ok).toBe(false);
  });

  it('captures no full page for an agent when the size of the page cannot be read', async () => {
    const { commands, session } = createSession({
      layoutMetrics: { cssLayoutViewport: { clientHeight: 600, clientWidth: 800 } },
    });
    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { fullPage: true },
      session,
      { agentScope: { readableOrigins: ['https://app.example.com'] } }
    );

    expect(result.ok).toBe(false);
    expect(commands.map(command => command.method)).not.toContain('Page.captureScreenshot');
  });

  it('rejects fullPage combined with a target', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { fullPage: true, target: 'e12' },
      session
    );

    expect(result.ok).toBe(false);
  });

  it('notes an unusable filename', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool(
      'browser_take_screenshot',
      { filename: 'shot.png' },
      session
    );

    expect(result).toMatchObject({
      value: { text: expect.stringContaining('could not be written') },
    });
  });
});

describe('browser_wait_for', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits the requested time', async () => {
    let nowMs = 0;
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_wait_for', { time: 2 }, session, {
      now: () => nowMs,
      sleep: async milliseconds => {
        nowMs += milliseconds;
      },
    });

    expect(result).toMatchObject({ ok: true, value: 'Waited 2.0 seconds.' });
  });

  it('runs one page evaluation, returns on a throttled DOM mutation check and cleans up', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: '' });
    const { commands, result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 5000,
      }
    );
    await flushMicrotasks();

    expect(page.observers).toHaveLength(1);
    expect(page.observers[0]?.observedOptions).toMatchObject({
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });

    await vi.advanceTimersByTimeAsync(100);
    page.setInnerText('Ready', true);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.ok ? result.value : '').toBe('Text "Ready" appeared after 0.2 seconds.');

    const evaluations = commands.filter(command => command.method === 'Runtime.evaluate');

    expect(evaluations).toHaveLength(1);
    for (const evaluation of evaluations) {
      expect(evaluation.params?.['returnByValue']).toBe(true);
      expect(String(evaluation.params?.['expression'])).toContain('normalized.includes(');
      expect(String(evaluation.params?.['expression'])).not.toContain('Ready');
    }

    expect(page.observers[0]?.disconnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('matches text case-insensitively and across whitespace, like the scripting backend', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'READY   to\nstart' });
    const { result } = startFakeWait(
      page,
      { text: 'ready to start' },
      { pollIntervalMs: 100, waitTimeoutMs: 5000 }
    );
    const outcome = await result;

    expect(outcome.ok).toBe(true);
    expect(String(outcome.ok ? outcome.value : '')).toContain('Text "ready to start" appeared');
  });

  it('matches textGone case-insensitively too', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { result: pending } = startFakeWait(
      page,
      { textGone: 'LOADING' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 1000,
      }
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: 'Timed out waiting for text "LOADING" to disappear after 1.0 seconds.',
    });
  });

  it('names the text and the elapsed seconds on a timeout', async () => {
    vi.useFakeTimers();
    const page = createFakePage();
    const { result: pending } = startFakeWait(
      page,
      { text: 'Never' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 5000,
      }
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(5000);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Never" after 5.0 seconds.',
    });
  });

  it('reports a timed-out disappearance too', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Still here' });
    const { result: pending } = startFakeWait(
      page,
      { textGone: 'Still here' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 1000,
      }
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Still here" to disappear after 1.0 seconds.',
    });
  });

  it('matches special characters literally via the escaped in-page needle', async () => {
    vi.useFakeTimers();
    const needle = String.raw`She said "a\b".* [x]+ (y)`;
    const page = createFakePage({ innerText: needle });
    const { result } = startFakeWait(
      page,
      { text: needle },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 5000,
      }
    );

    const outcome = await result;
    expect(outcome.ok).toBe(true);
  });

  it('matches an empty or whitespace-only text immediately and never waits for its disappearance', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'content' });
    const { result: appearedPending } = startFakeWait(
      page,
      { text: '   ' },
      { pollIntervalMs: 100, waitTimeoutMs: 1000 }
    );
    const appeared = await appearedPending;

    expect(appeared.ok).toBe(true);

    const { result: stillTherePending } = startFakeWait(
      page,
      { textGone: '' },
      { pollIntervalMs: 100, waitTimeoutMs: 1000 }
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(1000);
    const stillThere = await stillTherePending;

    expect(stillThere.ok).toBe(false);
  });

  it('falls back to textContent when innerText is empty and tolerates a missing body', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: '', textContent: 'Ready' });
    const { result: fallbackPending } = startFakeWait(
      page,
      { text: 'ready' },
      { pollIntervalMs: 100, waitTimeoutMs: 1000 }
    );
    const fallback = await fallbackPending;

    expect(fallback.ok).toBe(true);

    const noBodyPage = createFakePage({ missingBody: true });
    const { result: noBodyPending } = startFakeWait(
      noBodyPage,
      { text: '' },
      { pollIntervalMs: 100, waitTimeoutMs: 1000 }
    );
    const emptyWithNoBody = await noBodyPending;

    expect(emptyWithNoBody.ok).toBe(true);
  });

  it('treats a non-boolean CDP evaluation result as the old empty-string fallback', async () => {
    let nowMs = 0;
    const { session } = createSession({ runtimeResult: () => ({ result: { value: 'Ready' } }) });
    const notMatched = await runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      now: () => nowMs,
      pollIntervalMs: 100,
      sleep: async milliseconds => {
        nowMs += milliseconds;
      },
      waitTimeoutMs: 1000,
    });

    expect(notMatched.ok).toBe(false);

    const emptyMatched = await runReadBrowserTool('browser_wait_for', { text: '' }, session, {
      now: () => nowMs,
      pollIntervalMs: 100,
      sleep: async milliseconds => {
        nowMs += milliseconds;
      },
      waitTimeoutMs: 1000,
    });

    expect(emptyMatched.ok).toBe(true);
  });

  it('evaluates condition after the time wait, then text, then textGone in order', async () => {
    vi.useFakeTimers();
    let nowMs = 0;
    const page = createFakePage({ innerText: 'Ready' });
    const { result } = startFakeWait(
      page,
      { text: 'Ready', textGone: 'Busy', time: 1 },
      {
        now: () => nowMs,
        pollIntervalMs: 100,
        sleep: async milliseconds => {
          nowMs += milliseconds;
        },
        waitTimeoutMs: 1000,
      }
    );
    const outcome = await result;

    expect(outcome).toMatchObject({
      ok: true,
      value:
        'Waited 1.0 seconds. Text "Ready" appeared after 0.0 seconds. Text "Busy" disappeared after 0.0 seconds.',
    });
  });

  it('performs the initial and deadline checks and caches normalization for unchanged samples', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { commands, result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 1000,
      }
    );
    await flushMicrotasks();

    expect(page.reads.replacements).toBe(1);

    for (let poll = 0; poll < 9; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll advances the wait's sampling cadence
      await vi.advanceTimersByTimeAsync(100);
      // eslint-disable-next-line no-await-in-loop -- each poll's check runs in a microtask
      await flushMicrotasks();
      expect(page.reads.replacements).toBe(1);
    }

    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 1.0 seconds.',
      ok: false,
    });
    expect(commands.filter(command => command.method === 'Runtime.evaluate')).toHaveLength(1);
    expect(page.reads.replacements).toBe(1);
    expect(page.observers.every(observer => observer.disconnected)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('throttles and coalesces mutation-driven checks within one interval', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { commands, result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 5000,
        waitTimeoutMs: 5000,
      }
    );
    await flushMicrotasks();

    const readsBeforeMutating = page.reads.innerTextCount;

    page.notifyMutation();
    page.notifyMutation();
    page.notifyMutation();
    await flushMicrotasks();

    expect(page.reads.innerTextCount).toBe(readsBeforeMutating);
    expect(page.reads.replacements).toBe(1);

    await vi.advanceTimersByTimeAsync(99);
    await flushMicrotasks();
    expect(page.reads.innerTextCount).toBe(readsBeforeMutating);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();
    expect(page.reads.innerTextCount).toBe(readsBeforeMutating + 1);
    expect(page.reads.replacements).toBe(2);

    page.notifyMutation();
    page.notifyMutation();
    page.setInnerText('Ready', true);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.ok ? result.value : '').toBe('Text "Ready" appeared after 0.2 seconds.');
    expect(commands.filter(command => command.method === 'Runtime.evaluate')).toHaveLength(1);
    expect(page.observers[0]?.disconnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('samples rendering-only changes and invalidates cached normalization when text changes', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 5000,
      }
    );
    await flushMicrotasks();

    page.setInnerText('Still loading');
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(page.reads.replacements).toBe(2);

    page.setInnerText('Ready');
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.ok ? result.value : '').toBe('Text "Ready" appeared after 0.2 seconds.');
    expect(page.reads.replacements).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('invalidates cached normalization on body replacement and matches at the deadline', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 1000,
      }
    );
    await flushMicrotasks();

    page.replaceBody('Loading');
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(page.reads.replacements).toBe(2);

    await vi.advanceTimersByTimeAsync(898);
    await flushMicrotasks();
    expect(page.reads.replacements).toBe(2);

    page.replaceBody('Ready');
    await vi.advanceTimersByTimeAsync(2);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.ok ? result.value : '').toBe('Text "Ready" appeared after 1.0 seconds.');
    expect(page.reads.replacements).toBe(3);
    expect(page.observers.every(observer => observer.disconnected)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('normalizes oversized text uncached on every sample', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'x'.repeat(200_000) });
    const { result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 300,
      }
    );
    await flushMicrotasks();

    expect(page.reads.replacements).toBe(1);

    for (let poll = 0; poll < 2; poll += 1) {
      // eslint-disable-next-line no-await-in-loop -- each poll advances the wait's sampling cadence
      await vi.advanceTimersByTimeAsync(100);
      // eslint-disable-next-line no-await-in-loop -- each poll's check runs in a microtask
      await flushMicrotasks();
      expect(page.reads.replacements).toBe(poll + 2);
    }

    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 0.3 seconds.',
      ok: false,
    });
    expect(page.reads.replacements).toBe(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('re-issues the wait in the new document after a navigation destroys the context', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: '' });
    let evaluations = 0;
    const { commands, session } = createSession({
      runtimeResult: async expression => {
        evaluations += 1;

        if (evaluations === 1) {
          throw new Error('Execution context was destroyed.');
        }

        return { result: { value: await evaluateInFakePage(page, expression) } };
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 1000,
    });
    await flushMicrotasks();
    expect(page.observers).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(page.observers).toHaveLength(1);

    page.setInnerText('Ready', true);
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(result.ok ? result.value : '').toBe('Text "Ready" appeared after 0.2 seconds.');
    expect(commands.filter(command => command.method === 'Runtime.evaluate')).toHaveLength(2);
    expect(page.observers).toHaveLength(1);
    expect(page.observers[0]?.disconnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds repeated navigation errors by the wait deadline', async () => {
    vi.useFakeTimers();
    const { session } = createSession({
      runtimeResult: () => {
        throw new Error('Execution context was destroyed.');
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 500,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(600);
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 0.5 seconds.',
      ok: false,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('enforces the timeout from the host when page timers and clock are frozen', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { commands, session } = createSession({
      runtimeResult: async expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: await evaluateInFakePage(page, expression) } };
        }

        // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- evaluates the generated in-page wait with frozen page clock and timers
        const run = new Function(
          'document',
          'MutationObserver',
          'Date',
          'setTimeout',
          'clearTimeout',
          `return (${expression});`
        ) as (...args: unknown[]) => unknown;
        const neverScheduled = (): number => 0;

        return {
          result: {
            value: await run(
              page.document,
              page.MutationObserver,
              { now: () => 0 },
              neverScheduled,
              neverScheduled
            ),
          },
        };
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 1000,
    });
    await flushMicrotasks();

    expect(page.observers).toHaveLength(1);
    expect(page.observers[0]?.disconnected).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(page.observers[0]?.disconnected).toBe(false);

    await vi.advanceTimersByTimeAsync(50);
    await flushMicrotasks();
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 1.0 seconds.',
      ok: false,
    });
    expect(page.observers[0]?.disconnected).toBe(true);
    const evaluations = commands.filter(command => command.method === 'Runtime.evaluate');

    expect(evaluations).toHaveLength(2);
    expect(evaluations[0]?.params?.['timeout']).toBe(2050);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('observes a late page evaluation rejection after the host watchdog times out', async () => {
    vi.useFakeTimers();
    const rejectors: ((error: Error) => void)[] = [];
    const { session } = createSession({
      runtimeResult: expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        // eslint-disable-next-line promise/avoid-new -- deferred rejection models a CDP call failing after the watchdog wins
        return new Promise((_resolve, reject) => {
          rejectors.push(reject);
        });
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 500,
    });
    await flushMicrotasks();

    await vi.advanceTimersByTimeAsync(550);
    await flushMicrotasks();
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 0.5 seconds.',
      ok: false,
    });
    expect(rejectors).toHaveLength(1);

    expect(vi.getTimerCount()).toBe(0);

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandled.push(reason);
    };

    vi.useRealTimers();
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      rejectors[0]?.(new Error('Execution context was destroyed.'));
      await flushMicrotasks();
      // eslint-disable-next-line promise/avoid-new -- yields a macrotask so Node emits any unhandled rejection
      await new Promise<void>(resolve => {
        setImmediate(resolve);
      });
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(unhandled).toStrictEqual([]);
  });

  it('checks a DOM mutation when page timers and clock are frozen', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: '' });
    const { session } = createSession({
      runtimeResult: async expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- evaluates the generated in-page wait with frozen page clock and timers
        const run = new Function(
          'document',
          'MutationObserver',
          'Date',
          'setTimeout',
          'clearTimeout',
          `return (${expression});`
        ) as (...args: unknown[]) => unknown;
        const neverScheduled = (): number => 0;

        return {
          result: {
            value: await run(
              page.document,
              page.MutationObserver,
              { now: () => 0 },
              neverScheduled,
              neverScheduled
            ),
          },
        };
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 1000,
    });
    await flushMicrotasks();
    expect(page.observers).toHaveLength(1);

    page.setInnerText('Ready', true);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(page.observers[0]?.disconnected).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears a pending mutation timer once a poll check runs', async () => {
    vi.useFakeTimers();
    const page = createFakePage({ innerText: 'Loading' });
    const { result: pending } = startFakeWait(
      page,
      { text: 'Ready' },
      {
        pollIntervalMs: 100,
        waitTimeoutMs: 300,
      }
    );
    await flushMicrotasks();
    const readsBeforeMutating = page.reads.innerTextCount;

    page.notifyMutation();
    await flushMicrotasks();
    expect(page.reads.innerTextCount).toBe(readsBeforeMutating);

    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    expect(page.reads.innerTextCount).toBe(readsBeforeMutating + 1);

    await vi.advanceTimersByTimeAsync(200);
    const result = await pending;

    expect(result.ok).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds fallback predicate evaluations with the remaining wait deadline', async () => {
    vi.useFakeTimers();
    const { commands, session } = createSession({
      runtimeResult: expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        if (expression.includes('const cancelKey =')) {
          return { result: { value: 'not-a-boolean' } };
        }

        // eslint-disable-next-line promise/avoid-new -- deferred read models a page that stops responding during fallback polling
        return new Promise(() => {});
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 500,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(550);
    await flushMicrotasks();
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" after 0.5 seconds.',
      ok: false,
    });
    const fallbackEvaluations = commands.filter(
      command =>
        command.method === 'Runtime.evaluate' &&
        String(command.params?.['expression']).includes('document.body && document.body')
    );

    expect(fallbackEvaluations.length).toBeGreaterThan(0);
    for (const command of fallbackEvaluations) {
      const timeout = command.params?.['timeout'];
      expect(timeout).toBeTypeOf('number');
      expect(Number(timeout)).toBeGreaterThan(0);
      expect(Number(timeout)).toBeLessThanOrEqual(1550);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out an inverted wait when a fallback evaluation hits the host watchdog', async () => {
    vi.useFakeTimers();
    const { commands, session } = createSession({
      runtimeResult: expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        if (expression.includes('const cancelKey =')) {
          return { result: { value: 'not-a-boolean' } };
        }

        // eslint-disable-next-line promise/avoid-new -- deferred read models a page that stops responding during fallback polling
        return new Promise(() => {});
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { textGone: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 500,
    });
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(550);
    await flushMicrotasks();
    const result = await pending;

    expect(result).toMatchObject({
      error: 'Timed out waiting for text "Ready" to disappear after 0.5 seconds.',
      ok: false,
    });
    const fallbackEvaluations = commands.filter(
      command =>
        command.method === 'Runtime.evaluate' &&
        String(command.params?.['expression']).includes('document.body && document.body')
    );

    expect(fallbackEvaluations.length).toBeGreaterThan(0);
    for (const command of fallbackEvaluations) {
      const timeout = command.params?.['timeout'];
      expect(timeout).toBeTypeOf('number');
      expect(Number(timeout)).toBeGreaterThan(0);
      expect(Number(timeout)).toBeLessThanOrEqual(1550);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries fallback predicate polling after a navigation destroys the context', async () => {
    vi.useFakeTimers();
    let predicateEvaluations = 0;
    const { session } = createSession({
      runtimeResult: expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        if (expression.includes('const cancelKey =')) {
          return { result: { value: 'not-a-boolean' } };
        }

        predicateEvaluations += 1;

        if (predicateEvaluations === 1) {
          throw new Error('Execution context was destroyed.');
        }

        return { result: { value: true } };
      },
    });
    const pending = runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 500,
    });
    await flushMicrotasks();
    expect(predicateEvaluations).toBe(1);

    await vi.advanceTimersByTimeAsync(100);
    await flushMicrotasks();
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(predicateEvaluations).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes the page cancel hook when wait setup throws', async () => {
    const cancelKeys = (): string[] =>
      Object.keys(globalThis).filter(key => key.startsWith('__kiloBrowserWaitCancel_'));
    const before = cancelKeys();
    const page = createFakePage();
    const throwingDocument = {};
    Object.defineProperty(throwingDocument, 'body', {
      get: () => {
        throw new Error('the page getter failed');
      },
    });
    const { session } = createSession({
      runtimeResult: async expression => {
        if (expression.includes('const cancel = globalThis[')) {
          return { result: { value: true } };
        }

        // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- evaluates the generated in-page wait against a throwing document getter
        const run = new Function('document', 'MutationObserver', `return (${expression});`) as (
          document: unknown,
          mutationObserver: unknown
        ) => unknown;

        return { result: { value: await run(throwingDocument, page.MutationObserver) } };
      },
    });
    const result = await runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 1000,
    });

    expect(result).toMatchObject({ error: 'the page getter failed', ok: false });
    expect(cancelKeys()).toStrictEqual(before);
  });

  it('propagates unrelated page evaluation errors unchanged', async () => {
    const { session } = createSession({
      runtimeResult: () => {
        throw new Error('The page returned a malformed value.');
      },
    });
    const result = await runReadBrowserTool('browser_wait_for', { text: 'Ready' }, session, {
      pollIntervalMs: 100,
      waitTimeoutMs: 1000,
    });

    expect(result).toMatchObject({ error: 'The page returned a malformed value.', ok: false });
  });
});

describe('browser_console_messages', () => {
  it('each level includes the more severe ones', async () => {
    const { session } = createSession({
      consoleMessages: [
        consoleMessage('debug', 'debug line'),
        consoleMessage('info', 'info line'),
        consoleMessage('warning', 'warning line'),
        consoleMessage('error', 'error line'),
      ],
    });

    const info = await runReadBrowserTool('browser_console_messages', {}, session);
    const error = await runReadBrowserTool('browser_console_messages', { level: 'error' }, session);

    expect(String(info.ok ? info.value : '')).toContain('info line');
    expect(String(info.ok ? info.value : '')).toContain('error line');
    expect(String(info.ok ? info.value : '')).not.toContain('debug line');
    expect(String(error.ok ? error.value : '')).toContain('error line');
    expect(String(error.ok ? error.value : '')).not.toContain('warning line');
  });

  it('shows CDP log messages at the default info level and keeps verbose at debug', async () => {
    const { session } = createSession({
      consoleMessages: [
        consoleMessage('log', 'console.log line'),
        consoleMessage('verbose', 'verbose line'),
      ],
    });

    const info = await runReadBrowserTool('browser_console_messages', {}, session);
    const text = String(info.ok ? info.value : '');

    expect(text).toContain('console.log line');
    expect(text).not.toContain('verbose line');
  });

  it('scopes buffered messages through the session navigation boundary without evaluating performance.timeOrigin', async () => {
    const { commands, session } = createSession({
      consoleMessages: [
        consoleMessage('info', 'before nav', 100),
        consoleMessage('info', 'after nav', 200),
      ],
      consoleMessagesSinceNavigation: [consoleMessage('info', 'after nav', 200)],
    });

    const since = await runReadBrowserTool('browser_console_messages', {}, session);
    const all = await runReadBrowserTool('browser_console_messages', { all: true }, session);

    expect(String(since.ok ? since.value : '')).not.toContain('before nav');
    expect(String(since.ok ? since.value : '')).toContain('after nav');
    expect(String(all.ok ? all.value : '')).toContain('before nav');
    expect(String(all.ok ? all.value : '')).toContain('after nav');
    expect(
      commands.filter(
        command =>
          command.method === 'Runtime.evaluate' &&
          String(command.params?.['expression'] ?? '').includes('performance.timeOrigin')
      )
    ).toStrictEqual([]);
  });

  it('returns the empty sentinel', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_console_messages', {}, session);

    expect(result).toMatchObject({ ok: true, value: 'No console messages.' });
  });
});

describe('browser_network_requests', () => {
  it('lists requests since load and hides successful static resources by default', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('doc', { resourceType: 'Document', url: 'https://example.com/' }),
        networkRequest('css', {
          resourceType: 'Stylesheet',
          status: 200,
          url: 'https://example.com/a.css',
        }),
        networkRequest('api', {
          method: 'POST',
          resourceType: 'XHR',
          status: 200,
          url: 'https://example.com/api',
        }),
      ],
    });

    const result = await runReadBrowserTool('browser_network_requests', {}, session);
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('1. GET https://example.com/');
    expect(text).toContain('3. POST https://example.com/api [XHR] 200');
    expect(text).not.toContain('a.css');
  });

  it('numbers every request by its position in the full list, so browser_network_request can index a static request', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('doc', { resourceType: 'Document', url: 'https://example.com/' }),
        networkRequest('css', {
          resourceType: 'Stylesheet',
          status: 200,
          url: 'https://example.com/a.css',
        }),
        networkRequest('api', {
          resourceType: 'XHR',
          status: 200,
          url: 'https://example.com/api',
        }),
      ],
    });

    const listed = await runReadBrowserTool('browser_network_requests', { static: true }, session);
    const text = String(listed.ok ? listed.value : '');

    expect(text).toContain('1. GET https://example.com/');
    expect(text).toContain('2. GET https://example.com/a.css');
    expect(text).toContain('3. GET https://example.com/api');

    const detail = await runReadBrowserTool('browser_network_request', { index: 2 }, session);

    expect(String(detail.ok ? detail.value : '')).toContain(
      'Request #2: GET https://example.com/a.css'
    );
  });

  it('includes static resources when asked and filters by regex', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('css', {
          resourceType: 'Stylesheet',
          status: 200,
          url: 'https://example.com/a.css',
        }),
        networkRequest('api', { resourceType: 'XHR', status: 200, url: 'https://example.com/api' }),
      ],
    });

    const result = await runReadBrowserTool(
      'browser_network_requests',
      { filter: 'a\\.css$', static: true },
      session
    );
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('a.css');
    expect(text).not.toContain('/api');
  });

  it('returns the empty sentinel', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_network_requests', {}, session);

    expect(result).toMatchObject({ ok: true, value: 'No network requests.' });
  });

  it('keeps the main document in the list when a subframe document follows', async () => {
    // The session's since-load boundary is the last main-frame document; a subframe's document request must not hide it or shift numbering.
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('doc', {
          frameId: 'main',
          resourceType: 'Document',
          url: 'https://example.com/',
        }),
        networkRequest('frame-doc', {
          frameId: 'frame-1',
          resourceType: 'Document',
          url: 'https://example.com/embed',
        }),
      ],
    });

    const result = await runReadBrowserTool('browser_network_requests', {}, session);
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('1. GET https://example.com/');
    expect(text).toContain('2. GET https://example.com/embed');
  });

  it('withholds unattributed network requests when a cross-origin frame is withheld', async () => {
    const { session } = createSession({
      frameTree: {
        frameTree: {
          childFrames: [
            {
              frame: {
                id: 'pay',
                parentId: 'main',
                securityOrigin: 'https://pay.example.com',
                url: 'https://pay.example.com/widget',
              },
            },
          ],
          frame: {
            id: 'main',
            securityOrigin: 'https://app.example.com',
            url: 'https://app.example.com/dashboard',
          },
        },
      },
      requestsSinceLoad: [
        networkRequest('pay-request', {
          frameId: 'pay',
          resourceType: 'XHR',
          url: 'https://pay.example.com/charge',
        }),
        networkRequest('unattributed', {
          resourceType: 'XHR',
          url: 'https://pay.example.com/leak',
        }),
        networkRequest('readable', {
          frameId: 'main',
          resourceType: 'XHR',
          url: 'https://app.example.com/api',
        }),
      ],
    });
    const agentScope = { readableOrigins: ['https://app.example.com'] };

    const listed = await runReadBrowserTool('browser_network_requests', {}, session, {
      agentScope,
    });
    const listText = String(listed.ok ? listed.value : '');

    expect(listText).toContain('https://app.example.com/api');
    expect(listText).not.toContain('pay.example.com');

    const byIndex = await runReadBrowserTool('browser_network_request', { index: 1 }, session, {
      agentScope,
    });
    expect(String(byIndex.ok ? byIndex.value : '')).toContain('https://app.example.com/api');

    const byRequestId = await runReadBrowserTool(
      'browser_network_request',
      { requestId: 'unattributed' },
      session,
      { agentScope }
    );
    expect(byRequestId.ok).toBe(false);
  });
});

describe('browser_network_request', () => {
  it('returns one request with redacted headers and no request body by default', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('api', {
          method: 'POST',
          postData: '{"a":1}',
          requestHeaders: { 'x-test': '1' },
          resourceType: 'XHR',
          responseHeaders: { 'content-type': 'application/json' },
          status: 200,
          statusText: 'OK',
          url: 'https://example.com/api',
        }),
      ],
    });

    const result = await runReadBrowserTool('browser_network_request', { index: 1 }, session);
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('Request #1: POST https://example.com/api');
    expect(text).toContain('  x-test: 1');
    expect(text).toContain("(use part: 'request-body')");
    expect(text).not.toContain('{"a":1}');
  });

  it('replaces listed header values in the default view', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('authed', {
          method: 'POST',
          postData: 'user=ada&password=hunter2',
          requestHeaders: {
            authorization: 'Bearer fixture-auth-value',
            cookie: 'session=fixture-cookie-1',
            'content-type': 'application/x-www-form-urlencoded',
          },
          responseHeaders: { 'set-cookie': 'sid=response-fixture-cookie' },
          status: 200,
          url: 'https://example.com/login',
        }),
      ],
    });

    const result = await runReadBrowserTool('browser_network_request', { index: 1 }, session);
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('  authorization: [REDACTED]');
    expect(text).toContain('  cookie: [REDACTED]');
    expect(text).toContain('  set-cookie: [REDACTED]');
    expect(text).toContain('  content-type: application/x-www-form-urlencoded');
    expect(text).not.toContain('fixture-auth-value');
    expect(text).not.toContain('fixture-cookie-1');
    expect(text).not.toContain('hunter2');
  });

  it('replaces listed header values and request body fields for explicit parts', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('authed', {
          method: 'POST',
          postData: 'user=ada&password=hunter2',
          requestHeaders: { authorization: 'Bearer fixture-auth-value', 'x-test': '1' },
          resourceType: 'XHR',
          status: 200,
        }),
      ],
      responseBody: { body: '{"ok":true,"refreshToken":"rt-fixture-1"}' },
    });

    const headers = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'request-headers' },
      session
    );
    const requestBody = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'request-body' },
      session
    );
    const responseHeaders = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-headers' },
      session
    );
    const body = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-body' },
      session
    );

    const headerText = String(headers.ok ? headers.value : '');

    expect(headerText).toContain('request-headers for request #1:');
    expect(headerText).toContain('  x-test: 1');
    expect(headerText).toContain('  authorization: [REDACTED]');
    expect(headerText).not.toContain('fixture-auth-value');

    const requestBodyText = String(requestBody.ok ? requestBody.value : '');

    expect(requestBodyText).toContain('user=ada');
    expect(requestBodyText).toContain('password=[REDACTED]');
    expect(requestBodyText).not.toContain('hunter2');

    expect(String(responseHeaders.ok ? responseHeaders.value : '')).toContain(
      'response-headers for request #1:'
    );
    const responseBodyText = String(body.ok ? body.value : '');

    expect(responseBodyText).toContain('"refreshToken": "[REDACTED]"');
    expect(responseBodyText).not.toContain('rt-fixture-1');
  });

  it('renders a base64 body with its marker', async () => {
    const { session } = createSession({
      requestsSinceLoad: [networkRequest('blob', { resourceType: 'XHR', status: 200 })],
      responseBody: { base64Encoded: true, body: 'eyJvayI6dHJ1ZX0=' },
    });

    const result = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-body' },
      session
    );

    expect(String(result.ok ? result.value : '')).toContain('(base64) eyJvayI6dHJ1ZX0=');
  });

  it('replaces listed keys inside a base64 response body', async () => {
    const { session } = createSession({
      requestsSinceLoad: [networkRequest('blob', { resourceType: 'XHR', status: 200 })],
      responseBody: {
        base64Encoded: true,
        body: btoa('{"ok":true,"refreshToken":"rt-base64-1"}'),
      },
    });

    const result = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-body' },
      session
    );
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('(base64, decoded)');
    expect(text).toContain('"refreshToken": "[REDACTED]"');
    expect(text).not.toContain('rt-base64-1');
  });

  it('replaces listed keys in JSON request bodies returned for the explicit part', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('login', {
          method: 'POST',
          postData: '{"email":"ada@example.com","apiKey":"ak-fixture-1"}',
          resourceType: 'XHR',
          status: 200,
        }),
      ],
    });

    const requestBody = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'request-body' },
      session
    );
    const text = String(requestBody.ok ? requestBody.value : '');

    expect(text).toContain('"email": "ada@example.com"');
    expect(text).toContain('"apiKey": "[REDACTED]"');
    expect(text).not.toContain('ak-fixture-1');
  });

  it('hides private-key material in a response body under any field name', async () => {
    const { session } = createSession({
      requestsSinceLoad: [networkRequest('account', { resourceType: 'XHR', status: 200 })],
      responseBody: {
        body: JSON.stringify({
          account: 'svc@example.com',
          material: '-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody',
        }),
      },
    });

    const result = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-body' },
      session
    );
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('"account": "svc@example.com"');
    expect(text).toContain('"material": "[REDACTED]"');
    expect(text).not.toContain('MIIEfixtureBody');
  });

  it('hides a plain text response body that carries a pem block', async () => {
    const { session } = createSession({
      requestsSinceLoad: [networkRequest('download', { resourceType: 'Other', status: 200 })],
      responseBody: { body: '-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody' },
    });

    const result = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'response-body' },
      session
    );
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('MIIEfixtureBody');
  });

  it('hides a request body that carries a pem block', async () => {
    const { session } = createSession({
      requestsSinceLoad: [
        networkRequest('upload', {
          method: 'POST',
          postData: 'upload-name=material\n-----BEGIN RSA PRIVATE KEY-----MIIEfixtureBody',
          resourceType: 'XHR',
          status: 200,
        }),
      ],
    });

    const result = await runReadBrowserTool(
      'browser_network_request',
      { index: 1, part: 'request-body' },
      session
    );
    const text = String(result.ok ? result.value : '');

    expect(text).toContain('[REDACTED]');
    expect(text).not.toContain('MIIEfixtureBody');
  });

  it('errors on an out-of-range number', async () => {
    const { session } = createSession();
    const result = await runReadBrowserTool('browser_network_request', { index: 9 }, session);

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ error: expect.stringContaining('No request #9') });
  });
});
