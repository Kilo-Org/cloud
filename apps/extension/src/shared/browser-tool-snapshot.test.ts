// @vitest-environment jsdom
/* eslint-disable max-lines, require-await, typescript-eslint/no-base-to-string, typescript-eslint/no-unsafe-type-assertion, typescript-eslint/require-await, unicorn/no-useless-undefined, vitest/prefer-describe-function-title, id-length -- Fake CDP session records verbatim commands; Runtime.evaluate is executed in jsdom for the DOM fallback. */
import { describe, expect, it, vi } from 'vitest';
import { TAB_NOT_INSPECTABLE_ERROR } from './tab-debugger';
import {
  MAX_BROWSER_TOOL_NAME_LENGTH,
  buildBrowserAriaSnapshot,
  captureBrowserAriaSnapshot,
  describeUnsupportedFilename,
  readPageBoolean,
  renderBrowserAriaSnapshot,
} from './browser-tool-snapshot';
import type { BrowserAriaNode, BrowserToolPageSession } from './browser-tool-snapshot';
import type { BrowserToolRefEntry } from './browser-tool-session';

interface RecordedCommand {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

const evaluateExpression = async (expression: string): Promise<unknown> => {
  // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- mirrors the tab injection path
  const run = new Function(`return (${expression});`) as () => unknown;

  return run();
};

const createFakeSession = ({
  axNodes = [],
  axResponse,
  axUnsupported = false,
  boxes = {},
  domSnapshot,
  domSnapshotError = false,
  partialAxError = false,
  partialAxResponse,
  refs = {},
  selectorTargets = {},
}: {
  axNodes?: readonly BrowserAriaNode[];
  axResponse?: unknown;
  axUnsupported?: boolean;
  boxes?: Record<number, { content: number[]; height: number; width: number }>;
  domSnapshot?: unknown;
  domSnapshotError?: boolean;
  partialAxError?: boolean;
  partialAxResponse?: unknown;
  refs?: Record<string, number>;
  selectorTargets?: Record<string, string>;
} = {}): {
  commands: RecordedCommand[];
  registeredRefs: BrowserToolRefEntry[][];
  registerOptions: ({ readonly merge?: boolean } | undefined)[];
  resolveCalls: string[];
  session: BrowserToolPageSession;
} => {
  const commands: RecordedCommand[] = [];
  const registeredRefs: BrowserToolRefEntry[][] = [];
  const registerOptions: ({ readonly merge?: boolean } | undefined)[] = [];
  const resolveCalls: string[] = [];

  const session: BrowserToolPageSession = {
    attach: async () => undefined,
    captureViewportImage: async () => undefined,
    consoleMessages: () => [],
    networkRequestsSinceLoad: () => [],
    registerRefs: (entries, options) => {
      registeredRefs.push([...entries]);
      registerOptions.push(options);
    },
    resolveTarget: async (target: string) => {
      resolveCalls.push(target);
      const selector = selectorTargets[target];

      if (selector !== undefined) {
        return { kind: 'selector', nodeId: 42, selector };
      }

      const backendNodeId = refs[target];

      return backendNodeId === undefined ? undefined : { backendNodeId, kind: 'ref', ref: target };
    },
    send: async (
      method: string,
      params?: Record<string, unknown>
    ): Promise<Record<string, unknown>> => {
      commands.push({ method, params });

      if (method === 'Accessibility.getFullAXTree') {
        if (axUnsupported) {
          throw new Error('Accessibility domain is not supported.');
        }

        return axResponse === undefined
          ? { nodes: axNodes }
          : (axResponse as Record<string, unknown>);
      }

      if (method === 'Accessibility.getPartialAXTree') {
        if (axUnsupported) {
          throw new Error('Accessibility domain is not supported.');
        }

        if (partialAxError) {
          throw new Error('Accessibility partial tree is unavailable.');
        }

        return partialAxResponse === undefined
          ? {}
          : (partialAxResponse as Record<string, unknown>);
      }

      if (method === 'DOMSnapshot.captureSnapshot') {
        if (domSnapshotError) {
          throw new Error('DOMSnapshot domain is not supported.');
        }

        return domSnapshot === undefined ? {} : (domSnapshot as Record<string, unknown>);
      }

      if (method === 'DOM.getBoxModel') {
        const backendNodeId = params?.['backendNodeId'];

        return typeof backendNodeId === 'number' && boxes[backendNodeId] !== undefined
          ? { model: boxes[backendNodeId] }
          : {};
      }

      if (method === 'DOM.describeNode') {
        return { node: { backendDOMNodeId: 11 } };
      }

      if (method === 'Runtime.evaluate') {
        const expression = String(params?.['expression'] ?? '');

        return { result: { value: await evaluateExpression(expression) } };
      }

      return {};
    },
  };

  return { commands, registerOptions, registeredRefs, resolveCalls, session };
};

const axNode = (node: {
  backendDOMNodeId?: number;
  childIds?: string[];
  ignored?: boolean;
  name?: string;
  nodeId: string;
  properties?: { name: string; value: string | number | boolean }[];
  role?: string;
}): BrowserAriaNode => ({
  nodeId: node.nodeId,
  ...(node.backendDOMNodeId === undefined ? {} : { backendDOMNodeId: node.backendDOMNodeId }),
  ...(node.childIds === undefined ? {} : { childIds: node.childIds }),
  ...(node.ignored === undefined ? {} : { ignored: node.ignored }),
  ...(node.name === undefined ? {} : { name: { value: node.name } }),
  ...(node.properties === undefined
    ? {}
    : {
        properties: node.properties.map(property => ({
          name: property.name,
          value: { value: property.value },
        })),
      }),
  ...(node.role === undefined ? {} : { role: { value: node.role } }),
});

const SAMPLE_TREE: BrowserAriaNode[] = [
  axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
  axNode({ backendDOMNodeId: 11, childIds: ['4'], name: 'Welcome', nodeId: '2', role: 'heading' }),
  axNode({ backendDOMNodeId: 12, name: 'Submit', nodeId: '3', role: 'button' }),
  axNode({ ignored: true, name: 'Hello', nodeId: '4', role: 'StaticText' }),
];

/**
 * A checkout form as Chrome's accessibility tree reports it: unnamed layout
 * `generic` wrappers, an unnamed `LabelText` and an unnamed status paragraph
 * between the named nodes.
 */
const CHECKOUT_FORM_TREE: BrowserAriaNode[] = [
  axNode({
    backendDOMNodeId: 1,
    childIds: ['2', '9'],
    name: 'Checkout',
    nodeId: '1',
    role: 'RootWebArea',
  }),
  axNode({ backendDOMNodeId: 2, childIds: ['3', '4'], nodeId: '2', role: 'generic' }),
  axNode({
    backendDOMNodeId: 3,
    name: 'Contact',
    nodeId: '3',
    properties: [{ name: 'level', value: 2 }],
    role: 'heading',
  }),
  axNode({ backendDOMNodeId: 4, childIds: ['5', '7'], nodeId: '4', role: 'generic' }),
  axNode({ backendDOMNodeId: 5, childIds: ['6'], nodeId: '5', role: 'LabelText' }),
  axNode({ name: 'Email', nodeId: '6', role: 'StaticText' }),
  axNode({ backendDOMNodeId: 7, name: 'Email', nodeId: '7', role: 'textbox' }),
  axNode({ backendDOMNodeId: 9, childIds: ['10', '11', '14'], nodeId: '9', role: 'generic' }),
  axNode({ backendDOMNodeId: 10, name: 'Submit', nodeId: '10', role: 'button' }),
  axNode({ backendDOMNodeId: 11, childIds: ['12'], nodeId: '11', role: 'generic' }),
  axNode({ backendDOMNodeId: 12, childIds: ['13'], nodeId: '12', role: 'paragraph' }),
  axNode({ name: 'idle', nodeId: '13', role: 'StaticText' }),
  axNode({
    backendDOMNodeId: 14,
    childIds: ['15'],
    name: 'Help',
    nodeId: '14',
    role: 'navigation',
  }),
  axNode({ backendDOMNodeId: 15, name: 'FAQ', nodeId: '15', role: 'link' }),
];

describe('buildBrowserAriaSnapshot', () => {
  it('renders indented lines and refs only the interactive nodes', () => {
    const snapshot = buildBrowserAriaSnapshot(SAMPLE_TREE);

    expect(renderBrowserAriaSnapshot(snapshot)).toBe(
      ['- heading "Welcome"', '- button "Submit" [ref=e12]'].join('\n')
    );
    expect(snapshot.refs).toStrictEqual([{ backendNodeId: 12, ref: 'e12' }]);
  });

  it('normalizes aria names identically to full collapse, trim, and truncation', () => {
    const longText = 'x'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH + 50);
    const names = [
      '',
      ' \t\n\u00A0\uFEFF\u2000\u3000 ',
      '  submit\n\tform  ',
      'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH),
      `${'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH + 10)}   tail`,
      `${'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH - 2)}   b`,
      `${'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH - 1)} \u2028 b`,
      `  leading ${longText}   trailing  `,
      `\u2028\u2029\u202F\u205F${longText}`,
    ];
    const expectedReference = (value: string): string =>
      value.replaceAll(/\s+/gu, ' ').trim().slice(0, MAX_BROWSER_TOOL_NAME_LENGTH);

    for (const name of names) {
      const snapshot = buildBrowserAriaSnapshot([
        axNode({ backendDOMNodeId: 1, name, nodeId: '1', role: 'button' }),
      ]);

      expect(snapshot.lines[0]?.name).toBe(expectedReference(name));
    }
  });

  it('matches the regex whitespace class for every whitespace code point and its neighbors', () => {
    const whitespacePattern = /^\s$/u;
    const whitespaceCodes = [
      9,
      10,
      11,
      12,
      13,
      32,
      160,
      5760,
      ...Array.from({ length: 11 }, (_, index) => 8192 + index),
      8232,
      8233,
      8239,
      8287,
      12_288,
      65_279,
    ];
    const nonWhitespaceCodes = [6158, 8203, 8204, 8205, 8288];
    const candidates = new Set([...whitespaceCodes, ...nonWhitespaceCodes]);

    for (const code of whitespaceCodes) {
      candidates.add(code - 1);
      candidates.add(code + 1);
      expect(whitespacePattern.test(String.fromCodePoint(code))).toBe(true);
    }

    for (const code of candidates) {
      const character = String.fromCodePoint(code);
      const name = `a${character}b`;
      const snapshot = buildBrowserAriaSnapshot([
        axNode({ backendDOMNodeId: 1, name, nodeId: '1', role: 'button' }),
      ]);

      expect(snapshot.lines[0]?.name).toBe(
        name.replaceAll(/\s/gu, ' ').trim().slice(0, MAX_BROWSER_TOOL_NAME_LENGTH)
      );
    }

    for (const code of whitespaceCodes) {
      const character = String.fromCodePoint(code);
      const padded = buildBrowserAriaSnapshot([
        axNode({
          backendDOMNodeId: 1,
          name: `${character}${character}`,
          nodeId: '1',
          role: 'button',
        }),
      ]);

      expect(padded.lines[0]?.name).toBe('');
    }
  });

  it('preserves non-BMP characters and truncates at the exact UTF-16 length', () => {
    const names = [
      `\u{1F600}${'a'.repeat(10)}`,
      'submit \u{1F600} form',
      `${'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH - 2)} \u{1F600} tail`,
      `${'a'.repeat(MAX_BROWSER_TOOL_NAME_LENGTH - 1)}\u{1F600}`,
    ];

    for (const name of names) {
      const snapshot = buildBrowserAriaSnapshot([
        axNode({ backendDOMNodeId: 1, name, nodeId: '1', role: 'button' }),
      ]);

      expect(snapshot.lines[0]?.name).toBe(
        name.replaceAll(/\s+/gu, ' ').trim().slice(0, MAX_BROWSER_TOOL_NAME_LENGTH)
      );
    }
  });

  it('bounds character inspection for oversized aria names', () => {
    const oversizedName = `${'word '.repeat(20_000)}end`;
    const charCodeAtSpy = vi.spyOn(String.prototype, 'charCodeAt');
    const codePointAtSpy = vi.spyOn(String.prototype, 'codePointAt');

    try {
      const snapshot = buildBrowserAriaSnapshot([
        axNode({ backendDOMNodeId: 1, name: oversizedName, nodeId: '1', role: 'heading' }),
      ]);
      const codePointReads = codePointAtSpy.mock.calls.length;
      const characterReads = charCodeAtSpy.mock.calls.length + codePointReads;

      expect(snapshot.lines[0]?.name).toHaveLength(MAX_BROWSER_TOOL_NAME_LENGTH);
      expect(codePointReads).toBeGreaterThan(0);
      expect(characterReads).toBeLessThan(oversizedName.length);
    } finally {
      charCodeAtSpy.mockRestore();
      codePointAtSpy.mockRestore();
    }
  });

  it('does not replace or scan past an oversized aria name beyond the output limit', () => {
    const oversizedName = `  ${'word '.repeat(20_000)}end`;
    const replaceAllSpy = vi.spyOn(String.prototype, 'replaceAll');

    try {
      const snapshot = buildBrowserAriaSnapshot([
        axNode({ backendDOMNodeId: 1, name: oversizedName, nodeId: '1', role: 'heading' }),
      ]);

      expect(snapshot.lines[0]?.name).toBe(
        `word ${'word '.repeat(MAX_BROWSER_TOOL_NAME_LENGTH / 5 - 1)}`.slice(
          0,
          MAX_BROWSER_TOOL_NAME_LENGTH
        )
      );
      const longestReplacedInput = Math.max(
        0,
        ...replaceAllSpy.mock.contexts.map(context => String(context).length)
      );

      expect(longestReplacedInput).toBeLessThan(oversizedName.length);
    } finally {
      replaceAllSpy.mockRestore();
    }
  });

  it('nests a line only under the printed lines above it, never under a node that printed nothing', () => {
    const snapshot = buildBrowserAriaSnapshot(CHECKOUT_FORM_TREE);

    expect(renderBrowserAriaSnapshot(snapshot)).toBe(
      [
        '- RootWebArea "Checkout"',
        '  - heading "Contact"[level=2]',
        '  - text: Email',
        '  - textbox "Email" [ref=e7]',
        '  - button "Submit" [ref=e10]',
        '  - text: idle',
        '  - navigation "Help"',
        '    - link "FAQ" [ref=e15]',
      ].join('\n')
    );
  });

  it('renders text leaves and CDP state attributes', () => {
    const snapshot = buildBrowserAriaSnapshot([
      axNode({
        backendDOMNodeId: 5,
        childIds: ['2'],
        name: 'Question',
        nodeId: '1',
        properties: [{ name: 'level', value: 3 }],
        role: 'heading',
      }),
      axNode({ name: 'Answer', nodeId: '2', role: 'StaticText' }),
      axNode({
        backendDOMNodeId: 6,
        name: 'Accept',
        nodeId: '3',
        properties: [{ name: 'checked', value: true }],
        role: 'checkbox',
      }),
    ]);

    expect(renderBrowserAriaSnapshot(snapshot)).toBe(
      [
        '- heading "Question"[level=3]',
        '  - text: Answer',
        '- checkbox "Accept" [ref=e6][checked]',
      ].join('\n')
    );
  });

  it('counts only printed levels against depth', () => {
    const snapshot = buildBrowserAriaSnapshot(CHECKOUT_FORM_TREE, { depth: 1 });

    expect(renderBrowserAriaSnapshot(snapshot)).toBe(
      [
        '- RootWebArea "Checkout"',
        '  - heading "Contact"[level=2]',
        '  - text: Email',
        '  - textbox "Email" [ref=e7]',
        '  - button "Submit" [ref=e10]',
        '  - text: idle',
        '  - navigation "Help"',
      ].join('\n')
    );
  });

  it('renders only the subtree for a target backend node id', () => {
    const snapshot = buildBrowserAriaSnapshot(SAMPLE_TREE, { rootBackendNodeId: 11 });

    expect(renderBrowserAriaSnapshot(snapshot)).toBe('- heading "Welcome"');
  });

  it('renders nothing for a target the tree does not contain', () => {
    // A hidden element resolves through the DOM but is absent from the accessibility tree; the whole page must not come back.
    const snapshot = buildBrowserAriaSnapshot(SAMPLE_TREE, { rootBackendNodeId: 99 });

    expect(snapshot.lines).toStrictEqual([]);
    expect(snapshot.refs).toStrictEqual([]);
  });

  it('orders AX attributes and keeps the last value for duplicate properties', () => {
    const snapshot = buildBrowserAriaSnapshot([
      axNode({
        backendDOMNodeId: 21,
        name: 'First',
        nodeId: '1',
        properties: [
          { name: 'level', value: 2 },
          { name: 'level', value: 4 },
          { name: 'disabled', value: true },
          { name: 'checked', value: false },
          { name: 'checked', value: 'mixed' },
          { name: 'expanded', value: 'true' },
          { name: 'pressed', value: true },
          { name: 'selected', value: 'true' },
          { name: 'focused', value: true },
          { name: 'disabled', value: 'true' },
        ],
        role: 'checkbox',
      }),
      axNode({
        backendDOMNodeId: 22,
        name: 'Second',
        nodeId: '2',
        properties: [
          { name: 'level', value: '3' },
          { name: 'selected', value: true },
          { name: 'selected', value: false },
        ],
        role: 'button',
      }),
    ]);

    expect(renderBrowserAriaSnapshot(snapshot)).toBe(
      [
        '- checkbox "First" [ref=e21][level=4][disabled][checked][expanded][pressed][selected][active]',
        '- button "Second" [ref=e22]',
      ].join('\n')
    );
  });
});

describe('captureBrowserAriaSnapshot', () => {
  it('registers the emitted refs and keeps a ref stable across snapshots', async () => {
    const { registerOptions, registeredRefs, session } = createFakeSession({
      axNodes: SAMPLE_TREE,
    });

    const first = await captureBrowserAriaSnapshot(session, {});
    const second = await captureBrowserAriaSnapshot(session, {});

    expect(first.text).toBe(second.text);
    expect(first.refs).toStrictEqual([{ backendNodeId: 12, ref: 'e12' }]);
    expect(registerOptions).toStrictEqual([{ merge: false }, { merge: false }]);
    expect(registeredRefs).toStrictEqual([
      [{ backendNodeId: 12, ref: 'e12' }],
      [{ backendNodeId: 12, ref: 'e12' }],
    ]);
  });

  it('adds viewport-relative boxes when boxes is true', async () => {
    const { session } = createFakeSession({
      axNodes: SAMPLE_TREE,
      boxes: { 12: { content: [5, 10, 105, 10, 105, 30, 5, 30], height: 20, width: 100 } },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toContain('- button "Submit" [ref=e12] [box=5,10,100,20]');
  });

  it('resolves every box in one DOMSnapshot call with viewport-relative coordinates', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2', '3', '4', '5'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 11, name: 'First', nodeId: '2', role: 'button' }),
        axNode({ backendDOMNodeId: 12, name: 'Second', nodeId: '3', role: 'button' }),
        axNode({ backendDOMNodeId: 13, name: 'Third', nodeId: '4', role: 'link' }),
        axNode({ backendDOMNodeId: 14, name: 'Detached', nodeId: '5', role: 'button' }),
      ],
      domSnapshot: {
        documents: [
          {
            layout: {
              bounds: [
                [30, 50, 100, 20],
                [60, 90, 25, 15],
                [100, 120, 40, 10.4],
              ],
              nodeIndex: [1, 2, 3],
            },
            nodes: { backendNodeId: [1, 11, 12, 13, 14] },
            scrollOffsetX: 25,
            scrollOffsetY: 40,
          },
        ],
        strings: [],
      },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toBe(
      [
        '- button "First" [ref=e11] [box=30,50,100,20]',
        '- button "Second" [ref=e12] [box=60,90,25,15]',
        '- link "Third" [ref=e13] [box=100,120,40,10]',
        '- button "Detached" [ref=e14]',
      ].join('\n')
    );
    expect(
      commands.filter(command => command.method === 'DOMSnapshot.captureSnapshot')
    ).toStrictEqual([
      {
        method: 'DOMSnapshot.captureSnapshot',
        params: { computedStyles: [] },
      },
    ]);
    expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toStrictEqual([]);
  });

  it('falls back to DOM.getBoxModel when DOMSnapshot throws', async () => {
    const { commands, session } = createFakeSession({
      axNodes: SAMPLE_TREE,
      boxes: { 12: { content: [5, 10, 105, 10, 105, 30, 5, 30], height: 20, width: 100 } },
      domSnapshotError: true,
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toContain('- button "Submit" [ref=e12] [box=5,10,100,20]');
    expect(
      commands.filter(command => command.method === 'DOMSnapshot.captureSnapshot')
    ).toHaveLength(1);
    expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toHaveLength(1);
  });

  it('falls back to DOM.getBoxModel when DOMSnapshot returns no documents', async () => {
    const { commands, session } = createFakeSession({
      axNodes: SAMPLE_TREE,
      boxes: { 12: { content: [5, 10, 105, 10, 105, 30, 5, 30], height: 20, width: 100 } },
      domSnapshot: { documents: [], strings: [] },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toContain('- button "Submit" [ref=e12] [box=5,10,100,20]');
    expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toHaveLength(1);
  });

  it('uses DOMSnapshot boxes only for the main document and falls back for child documents', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 11, name: 'Main', nodeId: '2', role: 'button' }),
        axNode({ backendDOMNodeId: 21, name: 'Frame', nodeId: '3', role: 'button' }),
      ],
      boxes: {
        21: { content: [100, 200, 140, 200, 140, 220, 100, 220], height: 20, width: 40 },
      },
      domSnapshot: {
        documents: [
          {
            layout: { bounds: [[30, 50, 80, 20]], nodeIndex: [1] },
            nodes: { backendNodeId: [1, 11] },
            scrollOffsetX: 10,
            scrollOffsetY: 20,
          },
          {
            layout: { bounds: [[5, 5, 40, 20]], nodeIndex: [1] },
            nodes: { backendNodeId: [1, 21] },
          },
        ],
        strings: [],
      },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toBe(
      [
        '- button "Main" [ref=e11] [box=30,50,80,20]',
        '- button "Frame" [ref=e21] [box=100,200,40,20]',
      ].join('\n')
    );
    expect(
      commands
        .filter(command => command.method === 'DOM.getBoxModel')
        .map(command => command.params)
    ).toStrictEqual([{ backendNodeId: 21 }]);
  });

  it('falls back for targets in an omitted child document', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 11, name: 'Main', nodeId: '2', role: 'button' }),
        axNode({ backendDOMNodeId: 21, name: 'Frame', nodeId: '3', role: 'button' }),
      ],
      boxes: {
        21: { content: [100, 200, 140, 200, 140, 220, 100, 220], height: 20, width: 40 },
      },
      domSnapshot: {
        documents: [
          {
            layout: { bounds: [[30, 50, 80, 20]], nodeIndex: [1] },
            nodes: { backendNodeId: [1, 11] },
          },
        ],
        strings: [],
      },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toBe(
      [
        '- button "Main" [ref=e11] [box=30,50,80,20]',
        '- button "Frame" [ref=e21] [box=100,200,40,20]',
      ].join('\n')
    );
    expect(
      commands
        .filter(command => command.method === 'DOM.getBoxModel')
        .map(command => command.params)
    ).toStrictEqual([{ backendNodeId: 21 }]);
  });

  it('falls back to DOM.getBoxModel when DOMSnapshot documents carry no usable layout data', async () => {
    const scenarios = [
      { documents: [{ nodes: { backendNodeId: [11, 12] } }] },
      { documents: [{ layout: { bounds: [[0, 0, 10, 10]], nodeIndex: [0] } }] },
    ];

    const captures = await Promise.all(
      scenarios.map(async domSnapshot => {
        const { commands, session } = createFakeSession({
          axNodes: SAMPLE_TREE,
          boxes: { 12: { content: [5, 10, 105, 10, 105, 30, 5, 30], height: 20, width: 100 } },
          domSnapshot,
        });
        const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

        return { capture, commands };
      })
    );

    for (const { capture, commands } of captures) {
      expect(capture.text).toContain('- button "Submit" [ref=e12] [box=5,10,100,20]');
      expect(
        commands.filter(command => command.method === 'DOMSnapshot.captureSnapshot')
      ).toHaveLength(1);
      expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toHaveLength(1);
    }
  });

  it('renders a target subtree resolved from a snapshot ref', async () => {
    const { commands, registerOptions, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
        axNode({
          backendDOMNodeId: 11,
          childIds: ['4'],
          name: 'Welcome',
          nodeId: '2',
          role: 'heading',
        }),
        axNode({ backendDOMNodeId: 12, name: 'Submit', nodeId: '3', role: 'button' }),
        axNode({ name: 'Hello', nodeId: '4', role: 'StaticText' }),
      ],
      refs: { e11: 11 },
    });

    const capture = await captureBrowserAriaSnapshot(session, { target: 'e11' });

    expect(capture.text).toBe('- heading "Welcome"\n  - text: Hello');
    expect(registerOptions).toStrictEqual([{ merge: true }]);
    expect(commands.some(command => command.method === 'Accessibility.getFullAXTree')).toBe(true);
  });

  it('fetches only the targeted accessibility subtree when the partial tree is complete', async () => {
    const { commands, session } = createFakeSession({
      axNodes: SAMPLE_TREE,
      partialAxResponse: {
        nodes: [
          axNode({
            backendDOMNodeId: 11,
            childIds: ['2'],
            name: 'Welcome',
            nodeId: '1',
            role: 'heading',
          }),
          axNode({ name: 'Hello', nodeId: '2', role: 'StaticText' }),
        ],
      },
      refs: { e11: 11 },
    });

    const capture = await captureBrowserAriaSnapshot(session, { target: 'e11' });

    expect(capture.text).toBe('- heading "Welcome"\n  - text: Hello');
    expect(commands).toStrictEqual([
      {
        method: 'Accessibility.getPartialAXTree',
        params: { backendNodeId: 11, fetchRelatives: true },
      },
    ]);
  });

  it('falls back to the full accessibility tree when the partial subtree has unresolved children', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({
          backendDOMNodeId: 11,
          childIds: ['2'],
          name: 'Welcome',
          nodeId: '1',
          role: 'heading',
        }),
        axNode({ name: 'Hello', nodeId: '2', role: 'StaticText' }),
      ],
      partialAxResponse: {
        nodes: [
          axNode({
            backendDOMNodeId: 11,
            childIds: ['2', '3'],
            name: 'Welcome',
            nodeId: '1',
            role: 'heading',
          }),
          axNode({ name: 'Hello', nodeId: '2', role: 'StaticText' }),
        ],
      },
      refs: { e11: 11 },
    });

    const capture = await captureBrowserAriaSnapshot(session, { target: 'e11' });

    expect(capture.text).toBe('- heading "Welcome"\n  - text: Hello');
    expect(commands.map(command => command.method)).toStrictEqual([
      'Accessibility.getPartialAXTree',
      'Accessibility.getFullAXTree',
    ]);
  });

  it('falls back to the full accessibility tree when max lines are reached before an unresolved child', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({
          backendDOMNodeId: 11,
          childIds: ['2'],
          name: 'Welcome',
          nodeId: '1',
          role: 'heading',
        }),
        axNode({ name: 'Hello', nodeId: '2', role: 'StaticText' }),
      ],
      partialAxResponse: {
        nodes: [
          axNode({
            backendDOMNodeId: 11,
            childIds: ['2'],
            name: 'Welcome',
            nodeId: '1',
            role: 'heading',
          }),
        ],
      },
      refs: { e11: 11 },
    });

    const capture = await captureBrowserAriaSnapshot(session, { maxLines: 1, target: 'e11' });

    expect(capture.truncated).toBe(true);
    expect(capture.text).toBe('- heading "Welcome"\n... (snapshot truncated at 1 lines)');
    expect(commands.map(command => command.method)).toStrictEqual([
      'Accessibility.getPartialAXTree',
      'Accessibility.getFullAXTree',
    ]);
  });

  it('falls back to the full accessibility tree when the partial tree is unusable', async () => {
    const fullNodes = [
      axNode({
        backendDOMNodeId: 11,
        childIds: ['2'],
        name: 'Welcome',
        nodeId: '1',
        role: 'heading',
      }),
      axNode({ name: 'Hello', nodeId: '2', role: 'StaticText' }),
    ];
    const scenarios = [
      {
        partialAxResponse: {
          nodes: [axNode({ backendDOMNodeId: 22, name: 'Other', nodeId: '1', role: 'heading' })],
        },
      },
      { partialAxResponse: { nodes: 'not-nodes' } },
      { partialAxResponse: {} },
      { partialAxError: true },
    ];

    await Promise.all(
      scenarios.map(async scenario => {
        const { commands, session } = createFakeSession({
          axNodes: fullNodes,
          refs: { e11: 11 },
          ...scenario,
        });

        const capture = await captureBrowserAriaSnapshot(session, { target: 'e11' });

        expect(capture.text).toBe('- heading "Welcome"\n  - text: Hello');
        expect(commands.map(command => command.method)).toStrictEqual([
          'Accessibility.getPartialAXTree',
          'Accessibility.getFullAXTree',
        ]);
      })
    );
  });

  it('errors instead of returning the whole page for a target missing from the accessibility tree', async () => {
    // The ref resolves through the DOM, but the accessibility tree omits the element (hidden); the snapshot must not widen to the page.
    const { session } = createFakeSession({ axNodes: SAMPLE_TREE, refs: { e99: 99 } });

    await expect(captureBrowserAriaSnapshot(session, { target: 'e99' })).rejects.toThrow(
      'The accessibility tree has no node for target'
    );
  });

  it('resolves and formats only layout entries for requested targets', async () => {
    let unrelatedReads = 0;
    const unrelatedRectangle = {
      get height() {
        unrelatedReads += 1;
        return 10;
      },
      get width() {
        unrelatedReads += 1;
        return 10;
      },
      get x() {
        unrelatedReads += 1;
        return 0;
      },
      get y() {
        unrelatedReads += 1;
        return 0;
      },
    };
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2', '3'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 11, name: 'First', nodeId: '2', role: 'button' }),
        axNode({ backendDOMNodeId: 12, name: 'Second', nodeId: '3', role: 'button' }),
      ],
      domSnapshot: {
        documents: [
          {
            layout: {
              bounds: [
                unrelatedRectangle,
                [30, 50, 100, 20],
                { height: 15, width: 25, x: 60, y: 90 },
                unrelatedRectangle,
              ],
              nodeIndex: [0, 1, 2, 3],
            },
            nodes: { backendNodeId: [10, 11, 12, 13] },
          },
        ],
        strings: [],
      },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(unrelatedReads).toBe(0);
    expect(capture.text).toBe(
      [
        '- button "First" [ref=e11] [box=30,50,100,20]',
        '- button "Second" [ref=e12] [box=60,90,25,15]',
      ].join('\n')
    );
    expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toStrictEqual([]);
  });

  it('skips out-of-range layout node indexes instead of discarding valid snapshot boxes', async () => {
    const { commands, session } = createFakeSession({
      axNodes: [
        axNode({ childIds: ['2'], nodeId: '1', role: 'generic' }),
        axNode({ backendDOMNodeId: 12, name: 'Submit', nodeId: '2', role: 'button' }),
      ],
      domSnapshot: {
        documents: [
          {
            layout: {
              bounds: [
                [0, 0, 10, 10],
                [0, 0, 10, 10],
                [30, 50, 100, 20],
              ],
              nodeIndex: [-1, 5, 1],
            },
            nodes: { backendNodeId: [10, 12] },
          },
        ],
        strings: [],
      },
    });

    const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

    expect(capture.text).toBe('- button "Submit" [ref=e12] [box=30,50,100,20]');
    expect(commands.filter(command => command.method === 'DOM.getBoxModel')).toStrictEqual([]);
  });

  it('falls back to the injected DOM walker when accessibility is unavailable', async () => {
    document.body.innerHTML = '<main><h1>Hello</h1><button aria-label="Go">Go</button></main>';

    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toContain('- heading "Hello"[level=1]');
    expect(capture.text).toContain('- button "Go" [ref=e1]');
    expect(capture.refs).toStrictEqual([{ ref: 'e1', selector: 'html > body > main > button' }]);
  });

  it('falls back to the injected DOM walker for malformed accessibility nodes', async () => {
    document.body.innerHTML = '<button>Go</button>';
    const { session } = createFakeSession({
      axResponse: { nodes: [{ nodeId: 7, role: { value: 'button' } }] },
    });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe('- button "Go" [ref=e1]');
  });

  it('treats page-controlled input types and tag names as unknown roles', async () => {
    document.body.innerHTML =
      '<input type="constructor"><input type="__proto__"><constructor>Text</constructor><input>';
    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe(
      ['- textbox [ref=e1]', '- textbox [ref=e2]', '- text: Text', '- textbox [ref=e3]'].join('\n')
    );
  });

  it('does not emit hidden descendant text as a text leaf', async () => {
    document.body.innerHTML =
      '<div>Hi<span style="display:none">secret</span></div><section><button aria-hidden="true">Hidden</button></section>';
    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe('(no accessibility nodes)');
  });

  it('collapses descendant text across element boundaries like textContent', async () => {
    const longName = `${'a'.repeat(290)} <span>${'b'.repeat(20)}</span>`;
    document.body.innerHTML = [
      '<p><span>Hello</span><span>world</span></p>',
      '<p><span>Hello </span><span> world</span></p>',
      '<p>a<span> </span>b</p>',
      '<p>Hi<span style="display:none">secret</span></p>',
      '<p>   </p>',
      '<p>a<!--comment-->b</p>',
      `<p>${longName}</p>`,
    ].join('');
    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe(
      [
        '- paragraph "Helloworld"',
        '  - text: Hello',
        '  - text: world',
        '- paragraph "Hello world"',
        '  - text: Hello',
        '  - text: world',
        '- paragraph "a b"',
        '- paragraph "Hisecret"',
        '- paragraph "ab"',
        `- paragraph "${'a'.repeat(290)} ${'b'.repeat(9)}"`,
        '  - text: bbbbbbbbbbbbbbbbbbbb',
      ].join('\n')
    );
  });

  it('does not rescan descendant textContent for non-emitting wrappers', async () => {
    const nested = `${'<div>'.repeat(40)}<button>Go</button>${'</div>'.repeat(40)}`;
    document.body.innerHTML = `<main>${nested}</main>`;
    const textContent = vi.spyOn(Node.prototype, 'textContent', 'get');
    const { session } = createFakeSession({ axUnsupported: true });

    try {
      const capture = await captureBrowserAriaSnapshot(session, {});

      expect(capture.text).toBe('- button "Go" [ref=e1]');
      expect(textContent).not.toHaveBeenCalled();
    } finally {
      textContent.mockRestore();
    }
  });

  it('scans each text node once while accumulating descendant names', async () => {
    const groups = `${'<div role="group">'.repeat(20)}<span role="paragraph">a<span> </span>b</span>${'</div>'.repeat(20)}`;
    document.body.innerHTML = `<main>${groups}</main>`;
    const nodeValue = vi.spyOn(Node.prototype, 'nodeValue', 'get');
    const { session } = createFakeSession({ axUnsupported: true });

    try {
      const capture = await captureBrowserAriaSnapshot(session, {});
      const textReads = nodeValue.mock.contexts.filter(
        node => (node as Node).nodeType === Node.TEXT_NODE
      ).length;

      expect(textReads).toBe(3);
      expect(capture.text).toContain('- paragraph "a b"');
    } finally {
      nodeValue.mockRestore();
    }
  });

  it('measures boxes only for lines that use them', async () => {
    document.body.innerHTML =
      '<div><p>idle</p><span aria-hidden="true">Hidden</span></div><button>Go</button>';
    const measured: string[] = [];
    const measure = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function measureBox(this: HTMLElement) {
        measured.push(this.tagName);
        return new DOMRect(0, 0, 0, 0);
      });
    const { session } = createFakeSession({ axUnsupported: true });

    try {
      const capture = await captureBrowserAriaSnapshot(session, { boxes: true });

      expect(capture.text).toBe(
        ['- paragraph "idle" [box=0,0,0,0]', '- button "Go" [ref=e1] [box=0,0,0,0]'].join('\n')
      );
    } finally {
      measure.mockRestore();
    }

    expect(measured).toStrictEqual(['P', 'BUTTON']);
  });

  it('checks visibility once per element', async () => {
    document.body.innerHTML = '<main><button>Go</button></main>';
    const computedStyle = vi.spyOn(globalThis, 'getComputedStyle');
    const { session } = createFakeSession({ axUnsupported: true });

    try {
      const capture = await captureBrowserAriaSnapshot(session, {});
      const checked = computedStyle.mock.calls.map(([element]) => element.tagName);

      expect(capture.text).toBe('- button "Go" [ref=e1]');
      expect(checked).toStrictEqual(['BODY', 'MAIN', 'BUTTON']);
    } finally {
      computedStyle.mockRestore();
    }
  });

  it('includes the document root in selectors', async () => {
    document.body.innerHTML = '';
    document.documentElement.setAttribute('aria-label', 'Root');
    document.documentElement.setAttribute('role', 'button');
    const { session } = createFakeSession({
      axUnsupported: true,
      selectorTargets: { html: 'html' },
    });

    try {
      const capture = await captureBrowserAriaSnapshot(session, { target: 'html' });

      expect(capture.text).toBe('- button "Root" [ref=e1]');
      expect(capture.refs).toStrictEqual([{ ref: 'e1', selector: 'html' }]);
    } finally {
      document.documentElement.removeAttribute('aria-label');
      document.documentElement.removeAttribute('role');
    }
  });

  it('reuses the resolved target selector when falling back to the DOM walker', async () => {
    document.body.innerHTML =
      '<main><section id="target"><label>Name <input></label><button aria-hidden="true">Hidden</button><button>Go</button></section><button>Other</button></main>';

    const { resolveCalls, session } = createFakeSession({
      axUnsupported: true,
      selectorTargets: { '#target': '#target' },
    });

    const capture = await captureBrowserAriaSnapshot(session, { target: '#target' });

    expect(capture.text).toBe(['- textbox "Name" [ref=e1]', '- button "Go" [ref=e2]'].join('\n'));
    expect(resolveCalls).toStrictEqual(['#target']);
  });

  it('nests the DOM fallback lines only under printed lines too', async () => {
    document.body.innerHTML = [
      '<main><div><h1>Hello</h1><div><label>Email <input aria-label="Email"></label></div></div>',
      '<div><button>Go</button><div><p>idle</p></div></div>',
      '<nav role="navigation" aria-label="Help"><div><a href="/faq">FAQ</a></div></nav></main>',
    ].join('');

    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe(
      [
        '- heading "Hello"[level=1]',
        '- textbox "Email" [ref=e1]',
        '- button "Go" [ref=e2]',
        '- paragraph "idle"',
        '- navigation "Help"',
        '  - link "FAQ" [ref=e3]',
      ].join('\n')
    );
  });

  it('returns a placeholder instead of an empty result for an empty page', async () => {
    document.body.innerHTML = '';
    const { session } = createFakeSession({ axUnsupported: true });

    const capture = await captureBrowserAriaSnapshot(session, {});

    expect(capture.text).toBe('(no accessibility nodes)');
  });

  it('surfaces an uninspectable tab instead of an empty result', async () => {
    const session: BrowserToolPageSession = {
      attach: async () => undefined,
      captureViewportImage: async () => undefined,
      consoleMessages: () => [],
      networkRequestsSinceLoad: () => [],
      registerRefs: () => undefined,
      resolveTarget: async () => undefined,
      send: async () => {
        throw new Error(TAB_NOT_INSPECTABLE_ERROR);
      },
    };

    await expect(captureBrowserAriaSnapshot(session, {})).rejects.toThrow(
      TAB_NOT_INSPECTABLE_ERROR
    );
  });
});

describe('filename support', () => {
  it('explains that a filename cannot be written', () => {
    expect(describeUnsupportedFilename('snapshot.yaml')).toContain('could not be written');
    expect(describeUnsupportedFilename('snapshot.yaml')).toContain('snapshot.yaml');
  });
});

describe('readPageBoolean', () => {
  it('returns only boolean evaluation results', async () => {
    const { session } = createFakeSession();

    await expect(readPageBoolean(session, 'true')).resolves.toBe(true);
    await expect(readPageBoolean(session, 'false')).resolves.toBe(false);
    await expect(readPageBoolean(session, '"page text"')).resolves.toBeUndefined();
    await expect(readPageBoolean(session, 'null')).resolves.toBeUndefined();
  });
});
