// @vitest-environment jsdom
/* eslint-disable id-length, jest/no-conditional-expect, jest/no-conditional-in-test, jest/prefer-strict-equal, max-lines, no-new-func, require-await, typescript/no-implied-eval, typescript/no-unsafe-call, typescript-eslint/no-base-to-string, typescript-eslint/no-unsafe-type-assertion, typescript-eslint/require-await, unicorn/prefer-array-find, vitest/prefer-describe-function-title -- Fake CDP session records verbatim commands and runs the page-side function strings against the jsdom document; assertions check conditional error branches. */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  INTERACT_BROWSER_TOOL_NAMES,
  isInteractBrowserToolName,
  runInteractBrowserTool,
} from './browser-tool-interact-actions';
import type { BrowserToolInteractSession } from './browser-tool-interact-actions';
import type { BrowserToolResolvedTarget } from './browser-tool-session';

/** A field attached to the document: what a fresh snapshot ref resolves to. */
const attachedField = (): HTMLInputElement => {
  const field = document.createElement('input');
  document.body.append(field);

  return field;
};

/** Runs a `Runtime.callFunctionOn` declaration the way the page does: `this` is the node. */
const callOnNode = (node: Element, declaration: string, args: unknown[]): unknown =>
  (
    new Function('ShadowRoot', `return (${declaration});`)(globalThis.ShadowRoot) as (
      ...values: unknown[]
    ) => unknown
  ).apply(node, args);

interface RecordedCommand {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

const REF_BOX = [10, 20, 30, 20, 30, 40, 10, 40];
const END_BOX = [110, 220, 130, 220, 130, 240, 110, 240];

const createFakeSession = ({
  boxModelError,
  boxes = {},
  node = attachedField(),
  nodes,
  resolveNodeError,
  targets = {},
}: {
  /** A CDP rejection, as when the ref's node was removed without a navigation. */
  boxModelError?: string;
  boxes?: Record<number, number[]>;
  /** The node `DOM.resolveNode` hands back when no `nodes` map is given; `Runtime.callFunctionOn` runs on it. */
  node?: Element;
  /** Per-target nodes, keyed by backend node id or node id, for multi-field scenarios. */
  nodes?: Record<string, Element>;
  /** A CDP rejection while resolving the ref's node to a remote object. */
  resolveNodeError?: string;
  targets?: Record<string, BrowserToolResolvedTarget>;
} = {}): { commands: RecordedCommand[]; session: BrowserToolInteractSession } => {
  const commands: RecordedCommand[] = [];
  const remoteNodes = new Map<string, Element>();
  let nextObjectId = 0;

  const session: BrowserToolInteractSession = {
    resolveTarget: async (target: string) => targets[target],
    send: async (method, params) => {
      commands.push({ method, params });

      if (method === 'DOM.getBoxModel') {
        if (boxModelError !== undefined) {
          throw new Error(boxModelError);
        }

        const backendNodeId = params?.['backendNodeId'];
        const nodeId = params?.['nodeId'];
        const box =
          (typeof backendNodeId === 'number' ? boxes[backendNodeId] : undefined) ??
          (typeof nodeId === 'number' ? boxes[nodeId] : undefined) ??
          REF_BOX;

        return { model: { content: box } };
      }

      if (method === 'DOM.pushNodesByBackendIdsToFrontend') {
        // What Chrome answers in a session that never sent `DOM.getDocument`, which a snapshot never does.
        throw new Error('Document needs to be requested first');
      }

      if (method === 'DOM.resolveNode') {
        if (resolveNodeError !== undefined) {
          throw new Error(resolveNodeError);
        }

        if (nodes !== undefined) {
          const key = String(params?.['backendNodeId'] ?? params?.['nodeId']);
          const resolvedNode = nodes[key];

          if (resolvedNode === undefined) {
            return {};
          }

          nextObjectId += 1;
          const objectId = `kilo-node-object-${String(nextObjectId)}`;

          remoteNodes.set(objectId, resolvedNode);

          return { object: { objectId } };
        }

        remoteNodes.set('kilo-node-object', node);

        return { object: { objectId: 'kilo-node-object' } };
      }

      if (method === 'Runtime.callFunctionOn') {
        const args = (params?.['arguments'] as readonly { value: unknown }[] | undefined) ?? [];
        const objectId = String(params?.['objectId'] ?? '');
        const resolvedNode = remoteNodes.get(objectId);

        if (resolvedNode === undefined && nodes !== undefined) {
          throw new Error(`Unknown remote object: ${objectId}`);
        }

        const targetNode = resolvedNode ?? node;
        const value = callOnNode(
          targetNode,
          String(params?.['functionDeclaration'] ?? ''),
          args.map(arg => arg.value)
        );

        return { result: value === undefined ? {} : { value } };
      }

      if (method === 'Runtime.releaseObject') {
        remoteNodes.delete(String(params?.['objectId'] ?? ''));

        return {};
      }

      return {};
    },
  };

  return { commands, session };
};

/** A ref error must name no tool: the side panel and the CLI call the snapshot tool by different names. */
const expectFreshSnapshotHint = (error: string): void => {
  expect(error).toContain('Take a new page snapshot and use a ref from it');
  expect(error).not.toMatch(/kilo_browser_|browser_snapshot/u);
};

const ref = (backendNodeId: number): BrowserToolResolvedTarget => ({
  backendNodeId,
  kind: 'ref',
  ref: `e${String(backendNodeId)}`,
});

const selector = (nodeId: number, css: string): BrowserToolResolvedTarget => ({
  kind: 'selector',
  nodeId,
  selector: css,
});

const mouseEvents = (commands: RecordedCommand[]): Record<string, unknown>[] =>
  commands
    .filter(command => command.method === 'Input.dispatchMouseEvent')
    .map(command => command.params ?? {});

const keyEvents = (commands: RecordedCommand[]): Record<string, unknown>[] =>
  commands
    .filter(command => command.method === 'Input.dispatchKeyEvent')
    .map(command => command.params ?? {});

describe('isInteractBrowserToolName', () => {
  it('accepts the upstream and kilo_ names of every interaction tool', () => {
    for (const name of INTERACT_BROWSER_TOOL_NAMES) {
      expect(isInteractBrowserToolName(name)).toBe(true);
      expect(isInteractBrowserToolName(`kilo_${name}`)).toBe(true);
    }
    expect(isInteractBrowserToolName('browser_navigate')).toBe(false);
  });
});

describe('browser_click', () => {
  it('scrolls, resolves the ref centre, and presses and releases the left button', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_click',
      { element: 'Sign in', target: 'e70' },
      session
    );

    expect(result).toEqual({ ok: true, value: 'Clicked "Sign in" with the left button.' });
    expect(commands.map(command => command.method)).toEqual([
      'DOM.scrollIntoViewIfNeeded',
      'DOM.getBoxModel',
      'Input.dispatchMouseEvent',
      'Input.dispatchMouseEvent',
    ]);
    const [pressed, released] = mouseEvents(commands);
    expect(pressed).toMatchObject({ button: 'left', type: 'mousePressed', x: 20, y: 30 });
    expect(released).toMatchObject({ button: 'left', type: 'mouseReleased', x: 20, y: 30 });
  });

  it('uses the box model centre directly, since getBoxModel is viewport-relative', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    await runInteractBrowserTool('browser_click', { target: 'e70' }, session);

    expect(commands.map(command => command.method)).not.toContain('Page.getLayoutMetrics');
    const [pressed] = mouseEvents(commands);
    expect(pressed).toMatchObject({ type: 'mousePressed', x: 20, y: 30 });
  });

  it('resolves a unique CSS selector target', async () => {
    const { commands, session } = createFakeSession({ targets: { '#go': selector(5, '#go') } });

    const result = await runInteractBrowserTool('browser_click', { target: '#go' }, session);

    expect(result.ok).toBe(true);
    expect(commands.some(command => command.method === 'DOM.getBoxModel')).toBe(true);
  });

  it('double clicks with the second pair at clickCount 2', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    await runInteractBrowserTool('browser_click', { doubleClick: true, target: 'e70' }, session);

    const presses = mouseEvents(commands).filter(event => event['type'] === 'mousePressed');
    expect(presses.map(event => event['clickCount'])).toEqual([1, 2]);
  });

  it('applies modifier bits and the requested button', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    await runInteractBrowserTool(
      'browser_click',
      { button: 'right', modifiers: ['Alt', 'Shift'], target: 'e70' },
      session
    );

    const [pressed] = mouseEvents(commands);
    expect(pressed).toMatchObject({ button: 'right', modifiers: 9 });
  });

  it('reports a stale or unknown ref with the fresh-snapshot hint', async () => {
    const { session } = createFakeSession();

    const result = await runInteractBrowserTool('browser_click', { target: 'e404' }, session);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('stale or unknown');
      expectFreshSnapshotHint(result.error);
    }
  });

  it('reports a selector that matches several elements', async () => {
    const { session } = createFakeSession({
      targets: {
        '#many': { kind: 'ambiguous', matches: 3, selector: '#many' },
      },
    });

    const result = await runInteractBrowserTool('browser_click', { target: '#many' }, session);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(
        'The selector matches 3 elements. Use a snapshot ref or a selector that matches one element.'
      );
    }
  });

  it('reports a stale ref when the node is gone before the box model call', async () => {
    const { session } = createFakeSession({
      boxModelError: 'Could not find node with given id',
      targets: { e70: ref(70) },
    });

    const result = await runInteractBrowserTool('browser_click', { target: 'e70' }, session);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('stale or unknown');
      expectFreshSnapshotHint(result.error);
    }
  });

  it('reports an unmatched selector', async () => {
    const { session } = createFakeSession();

    const result = await runInteractBrowserTool('browser_click', { target: '#missing' }, session);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('No element matches the selector "#missing"');
    }
  });
});

describe('browser_hover', () => {
  it('moves the mouse onto the element centre', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool('browser_hover', { target: 'e70' }, session);

    expect(result.ok).toBe(true);
    const [moved] = mouseEvents(commands);
    expect(moved).toMatchObject({ button: 'none', type: 'mouseMoved', x: 20, y: 30 });
  });
});

describe('browser_drag', () => {
  it('presses, moves in steps, and releases between the two targets', async () => {
    const { commands, session } = createFakeSession({
      boxes: { 1: REF_BOX, 2: END_BOX },
      targets: { e1: ref(1), e2: ref(2) },
    });

    const result = await runInteractBrowserTool(
      'browser_drag',
      { endTarget: 'e2', startTarget: 'e1' },
      session
    );

    expect(result.ok).toBe(true);
    const events = mouseEvents(commands);
    expect(events[0]).toMatchObject({ type: 'mouseMoved', x: 20, y: 30 });
    expect(events[1]).toMatchObject({ buttons: 1, type: 'mousePressed', x: 20, y: 30 });
    expect(events.filter(event => event['type'] === 'mouseMoved')).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({ type: 'mouseReleased', x: 120, y: 230 });
  });
});

describe('browser_drop', () => {
  it('rejects a drop with neither paths nor data using the upstream wording', async () => {
    const { session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool('browser_drop', { target: 'e70' }, session);

    expect(result).toEqual({
      error: 'At least one of "paths" or "data" must be provided.',
      ok: false,
    });
  });

  it('drops MIME-typed data through enter, over, and drop phases', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { data: { 'text/plain': 'hello' }, target: 'e70' },
      session
    );

    expect(result.ok).toBe(true);
    const drags = commands.filter(command => command.method === 'Input.dispatchDragEvent');
    expect(drags.map(command => command.params?.['type'])).toEqual([
      'dragEnter',
      'dragOver',
      'drop',
    ]);
    expect(drags[0]?.params?.['data']).toMatchObject({
      items: [{ data: 'hello', mimeType: 'text/plain' }],
    });
  });

  it('refuses a path list whose entries name no file', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { paths: [''], target: 'e70' },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('browser_drop: invalid arguments.');
      expect(result.error).toContain('paths');
      expect(result.error).not.toContain('At least one of');
    }
    expect(commands.filter(command => command.method === 'Input.dispatchDragEvent')).toEqual([]);
  });

  it('refuses local file paths without upload approval before resolving the target or dispatching', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { paths: ['/tmp/secret.txt'], target: 'e70' },
      session
    );

    expect(result).toEqual({
      error: 'browser_drop: dropping local file paths requires upload approval.',
      ok: false,
    });
    expect(commands).toEqual([]);
  });

  it('refuses local file paths mixed with data without upload approval', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { data: { 'text/plain': 'hello' }, paths: ['/tmp/secret.txt'], target: 'e70' },
      session
    );

    expect(result.ok).toBe(false);
    expect(commands.filter(command => command.method === 'Input.dispatchDragEvent')).toEqual([]);
  });

  it('drops local file paths when upload approval is explicit', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { paths: ['/tmp/receipt.pdf'], target: 'e70' },
      session,
      { allowLocalFilePaths: true }
    );

    expect(result.ok).toBe(true);
    const drags = commands.filter(command => command.method === 'Input.dispatchDragEvent');
    expect(drags).toHaveLength(3);
    expect(drags[0]?.params?.['data']).toMatchObject({ files: ['/tmp/receipt.pdf'] });
  });

  it('still drops data alongside an empty paths list', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { data: { 'text/plain': 'hello' }, paths: [], target: 'e70' },
      session
    );

    expect(result.ok).toBe(true);
    const drags = commands.filter(command => command.method === 'Input.dispatchDragEvent');
    expect(drags.map(command => command.params?.['type'])).toEqual([
      'dragEnter',
      'dragOver',
      'drop',
    ]);
  });

  it('keeps the upstream wording for an empty paths list with no data', async () => {
    const { commands, session } = createFakeSession({ targets: { e70: ref(70) } });

    const result = await runInteractBrowserTool(
      'browser_drop',
      { paths: [], target: 'e70' },
      session
    );

    expect(result).toEqual({
      error: 'At least one of "paths" or "data" must be provided.',
      ok: false,
    });
    expect(commands.filter(command => command.method === 'Input.dispatchDragEvent')).toEqual([]);
  });
});

interface DomTypingFixture {
  readonly commands: RecordedCommand[];
  readonly events: string[];
  readonly field: (id: string) => HTMLElement;
  readonly session: BrowserToolInteractSession;
}

const isEditableHost = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement &&
  element.closest('[contenteditable]:not([contenteditable="false"])') !== null;

/**
 * Email and number inputs expose no selection offsets, so jsdom cannot report
 * what `select()` covered; Chrome selects the whole value. The fake records it.
 */
const wholeValueSelected = new WeakSet<HTMLInputElement>();

const recordWholeValueSelection = (input: HTMLInputElement): void => {
  const select = input.select.bind(input);

  input.select = () => {
    select();
    wholeValueSelected.add(input);
  };
  input.addEventListener('blur', () => wholeValueSelected.delete(input));
};

/** What a browser does with text that reaches the focused element: it replaces the selection. */
const insertAtSelection = (text: string): void => {
  const active = document.activeElement;

  if (active instanceof HTMLInputElement && active.selectionStart === null) {
    active.value = wholeValueSelected.has(active) ? text : `${active.value}${text}`;
    wholeValueSelected.delete(active);
    active.dispatchEvent(new Event('input', { bubbles: true }));

    return;
  }

  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    active.setRangeText(text, active.selectionStart ?? 0, active.selectionEnd ?? 0, 'end');
    active.dispatchEvent(new Event('input', { bubbles: true }));

    return;
  }

  if (!isEditableHost(active)) {
    return;
  }

  const selection = globalThis.getSelection();

  if (selection === null) {
    return;
  }

  if (selection.rangeCount === 0 || !active.contains(selection.getRangeAt(0).startContainer)) {
    const caret = document.createRange();
    caret.setStart(active, 0);
    caret.collapse(true);
    selection.removeAllRanges();
    selection.addRange(caret);
  }

  const range = selection.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  active.dispatchEvent(new Event('input', { bubbles: true }));
};

/**
 * A tab whose CDP commands run against a real jsdom document: functions the
 * tool calls on a node run with that element as `this`, and inserted text or
 * typed keys land where the browser would put them.
 */
const createDomTypingSession = (html: string): DomTypingFixture => {
  // The `isContentEditable` getter is missing from jsdom, which does implement contenteditable focus and selection.
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return isEditableHost(this);
    },
  });
  document.body.innerHTML = html;
  const commands: RecordedCommand[] = [];
  const events: string[] = [];
  const elements = [...document.body.querySelectorAll<HTMLElement>('[id]')];

  for (const input of document.body.querySelectorAll('input')) {
    recordWholeValueSelection(input);
  }
  const backendIdOf = (element: HTMLElement): number => 100 + elements.indexOf(element);
  const elementOf = (params: Record<string, unknown> | undefined): HTMLElement | undefined => {
    const objectId = params?.['objectId'];
    const backendNodeId =
      typeof objectId === 'string'
        ? Number(objectId.replace('node-', ''))
        : params?.['backendNodeId'];

    return typeof backendNodeId === 'number' ? elements[backendNodeId - 100] : undefined;
  };

  for (const element of elements) {
    for (const type of ['input', 'change', 'keydown']) {
      element.addEventListener(type, event => {
        const key = event instanceof KeyboardEvent ? `:${event.key}` : '';
        events.push(`${element.id}:${type}${key}`);
      });
    }
  }

  const session: BrowserToolInteractSession = {
    resolveTarget: async target => {
      const element = document.querySelector<HTMLElement>(`#${target}`);

      return element === null ? undefined : ref(backendIdOf(element));
    },
    send: async (method, params) => {
      commands.push({ method, params });

      switch (method) {
        case 'DOM.getBoxModel': {
          return { model: { content: REF_BOX } };
        }
        case 'DOM.focus': {
          elementOf(params)?.focus();

          return {};
        }
        case 'DOM.resolveNode': {
          const element = elementOf(params);

          return element === undefined
            ? undefined
            : { object: { objectId: `node-${String(backendIdOf(element))}` } };
        }
        case 'Runtime.callFunctionOn': {
          const element = elementOf(params);
          const declaration = String(params?.['functionDeclaration'] ?? '');
          const callArguments = z
            .array(z.object({ value: z.unknown() }))
            .parse(params?.['arguments'] ?? []);
          // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- runs the page function the way Runtime.callFunctionOn does
          const declare = new Function(`return (${declaration});`) as () => (
            ...values: unknown[]
          ) => unknown;
          const run = declare();

          try {
            return {
              result: {
                value: run.apply(
                  element,
                  callArguments.map(entry => entry.value)
                ),
              },
            };
          } catch (error) {
            return { exceptionDetails: { exception: { description: String(error) } } };
          }
        }
        case 'Input.insertText': {
          insertAtSelection(String(params?.['text'] ?? ''));

          return {};
        }
        case 'Input.dispatchKeyEvent': {
          const key = String(params?.['key'] ?? '');

          if (params?.['type'] === 'keyDown') {
            document.activeElement?.dispatchEvent(
              new KeyboardEvent('keydown', { bubbles: true, key })
            );

            if (key === 'Delete') {
              insertAtSelection('');
            } else if (key !== 'Enter' && typeof params['text'] === 'string') {
              insertAtSelection(params['text']);
            }
          }

          return {};
        }
        default: {
          return {};
        }
      }
    },
  };

  return {
    commands,
    events,
    field: id => {
      const element = document.querySelector<HTMLElement>(`#${id}`);

      if (element === null) {
        throw new Error(`no fixture element #${id}`);
      }

      return element;
    },
    session,
  };
};

const valueOf = (element: HTMLElement): string =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
    ? element.value
    : (element.textContent ?? '');

const typeInto = (
  fixture: DomTypingFixture,
  args: { slowly?: boolean; submit?: boolean; target: string; text: string }
) => runInteractBrowserTool('browser_type', args, fixture.session);

describe('browser_type', () => {
  it.each([
    ['an input', '<input id="field" value="draft">', ['c2', 'c6', 'c10']],
    [
      'an email input',
      '<input id="field" type="email" value="draft@example.com">',
      ['c2@example.com', 'c6@example.com', 'c10@example.com'],
    ],
    ['a number input', '<input id="field" type="number" value="42">', ['2', '6', '10']],
    ['a textarea', '<textarea id="field">draft</textarea>', ['c2', 'c6', 'c10']],
    [
      'a contenteditable element',
      '<div id="field" contenteditable="true">draft</div>',
      ['c2', 'c6', 'c10'],
    ],
  ])('replaces what %s holds on every call, like Playwright fill', async (_label, html, texts) => {
    const fixture = createDomTypingSession(html);

    for (const text of texts) {
      // eslint-disable-next-line no-await-in-loop -- each call types into the field the previous call left
      const result = await typeInto(fixture, { target: 'field', text });

      expect(result.ok).toBe(true);
      expect(valueOf(fixture.field('field'))).toBe(text);
    }

    expect(fixture.events.filter(event => event === 'field:input')).toHaveLength(3);
  });

  it('clears the field when the text is empty', async () => {
    const fixture = createDomTypingSession('<input id="field" value="draft">');

    const result = await typeInto(fixture, { target: 'field', text: '' });

    expect(result.ok).toBe(true);
    expect(valueOf(fixture.field('field'))).toBe('');
  });

  it('sets a date input the way fill does, firing input and change', async () => {
    const fixture = createDomTypingSession('<input id="when" type="date" value="2026-01-01">');

    const result = await typeInto(fixture, { target: 'when', text: '2026-11-19' });

    expect(result.ok).toBe(true);
    expect(valueOf(fixture.field('when'))).toBe('2026-11-19');
    expect(fixture.events).toStrictEqual(['when:input', 'when:change']);
  });

  it('fills the control a label names when the target is the label', async () => {
    const fixture = createDomTypingSession(
      '<label id="label">Email <input id="email" value="old@example.com"></label>'
    );

    await typeInto(fixture, { target: 'label', text: 'new@example.com' });

    expect(valueOf(fixture.field('email'))).toBe('new@example.com');
  });

  it('fails instead of reporting typed text for an element that cannot take it, with or without slowly', async () => {
    const fixture = createDomTypingSession(
      '<p id="status">idle</p><input id="locked" value="kept" readonly><textarea id="off" disabled>kept</textarea>'
    );

    const outcomes = [];

    for (const slowly of [false, true]) {
      for (const target of ['status', 'locked', 'off']) {
        // eslint-disable-next-line no-await-in-loop -- one call per target, each against an untouched page
        outcomes.push(await typeInto(fixture, { slowly, target, text: 'x' }));
      }
    }

    const notEditable = {
      error: 'Element is not an <input>, <textarea> or [contenteditable] element',
      ok: false,
    };
    const readOnly = {
      error: 'The element is not editable: it is disabled or read-only.',
      ok: false,
    };

    expect(outcomes).toStrictEqual([
      notEditable,
      readOnly,
      readOnly,
      notEditable,
      readOnly,
      readOnly,
    ]);
    expect(valueOf(fixture.field('status'))).toBe('idle');
    expect(valueOf(fixture.field('locked'))).toBe('kept');
    expect(valueOf(fixture.field('off'))).toBe('kept');
    expect(keyEvents(fixture.commands)).toHaveLength(0);
  });

  it('refuses a number input text that is not a number, leaving its value', async () => {
    const fixture = createDomTypingSession('<input id="count" type="number" value="42">');

    const result = await typeInto(fixture, { target: 'count', text: 'many' });

    expect(result).toStrictEqual({
      error: 'Cannot type text into input[type=number]',
      ok: false,
    });
    expect(valueOf(fixture.field('count'))).toBe('42');
  });

  it('presses Enter on the field after replacing its text when submit is set', async () => {
    const fixture = createDomTypingSession('<input id="query" value="old">');

    const result = await typeInto(fixture, { submit: true, target: 'query', text: 'new' });

    expect(result.ok).toBe(true);
    expect(valueOf(fixture.field('query'))).toBe('new');
    expect(fixture.events.at(-1)).toBe('query:keydown:Enter');
  });

  it('types slowly at the caret a fresh focus gives, then keeps appending while focused', async () => {
    const fixture = createDomTypingSession('<input id="other"><input id="field" value="abc">');
    fixture.field('other').focus();

    await typeInto(fixture, { slowly: true, target: 'field', text: 'x' });

    // Playwright's pressSequentially puts the caret at the start of an input it focuses.
    expect(valueOf(fixture.field('field'))).toBe('xabc');

    await typeInto(fixture, { slowly: true, target: 'field', text: 'yz' });

    expect(valueOf(fixture.field('field'))).toBe('xyzabc');
    expect(fixture.events.filter(event => event.startsWith('field:keydown:'))).toStrictEqual([
      'field:keydown:x',
      'field:keydown:y',
      'field:keydown:z',
    ]);
  });

  it('types punctuation in slowly mode instead of dropping it', async () => {
    const fixture = createDomTypingSession('<input id="field">');

    await typeInto(fixture, { slowly: true, target: 'field', text: 'a.b' });

    expect(valueOf(fixture.field('field'))).toBe('a.b');
    expect(fixture.commands.some(command => command.method === 'Input.insertText')).toBe(false);
    expect(keyEvents(fixture.commands)[2]).toMatchObject({
      code: 'Period',
      text: '.',
      type: 'keyDown',
      windowsVirtualKeyCode: 190,
    });
  });

  it('inserts a character the US layout cannot type when slowly is set', async () => {
    const fixture = createDomTypingSession('<input id="field">');

    await typeInto(fixture, { slowly: true, target: 'field', text: 'é' });

    expect(keyEvents(fixture.commands)).toHaveLength(0);
    expect(valueOf(fixture.field('field'))).toBe('é');
  });
});

describe('browser_press_key', () => {
  it('dispatches keydown and keyup for a named key', async () => {
    const { commands, session } = createFakeSession();

    const result = await runInteractBrowserTool('browser_press_key', { key: 'ArrowLeft' }, session);

    expect(result).toEqual({ ok: true, value: 'Pressed "ArrowLeft".' });
    expect(keyEvents(commands)).toHaveLength(2);
    expect(keyEvents(commands)[0]).toMatchObject({
      code: 'ArrowLeft',
      key: 'ArrowLeft',
      type: 'keyDown',
      windowsVirtualKeyCode: 37,
    });
  });

  it('maps a shifted symbol to its US-layout physical key and VK', async () => {
    const { commands, session } = createFakeSession();

    const result = await runInteractBrowserTool('browser_press_key', { key: '#' }, session);

    expect(result).toEqual({ ok: true, value: 'Pressed "#".' });
    const events = keyEvents(commands);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      code: 'Digit3',
      key: '#',
      modifiers: 8,
      text: '#',
      type: 'keyDown',
      windowsVirtualKeyCode: 51,
    });
    expect(events[1]).toMatchObject({
      code: 'Digit3',
      key: '#',
      modifiers: 8,
      type: 'keyUp',
      windowsVirtualKeyCode: 51,
    });
  });

  it('maps punctuation to its physical key instead of the colliding ASCII code', async () => {
    const { commands, session } = createFakeSession();

    await runInteractBrowserTool('browser_press_key', { key: '.' }, session);

    const [down] = keyEvents(commands);
    expect(down).toMatchObject({ code: 'Period', key: '.', type: 'keyDown' });
    expect(down?.['windowsVirtualKeyCode']).toBe(190);
    expect(down?.['windowsVirtualKeyCode']).not.toBe(46);
  });

  it('holds the modifier through a chord', async () => {
    const { commands, session } = createFakeSession();

    await runInteractBrowserTool('browser_press_key', { key: 'Control+A' }, session);

    const events = keyEvents(commands);
    expect(events.map(event => event['key'])).toEqual(['Control', 'A', 'A', 'Control']);
    expect(events[1]?.['modifiers']).toBe(2);
    expect(events[3]?.['modifiers']).toBe(0);
  });

  it('rejects an unknown key name instead of silently doing nothing', async () => {
    const { commands, session } = createFakeSession();

    const result = await runInteractBrowserTool(
      'browser_press_key',
      { key: 'Frobnicate' },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Unknown key "Frobnicate"');
    }
    expect(commands).toHaveLength(0);
  });
});

const makeSelect = (labels: readonly string[], multiple = false): HTMLSelectElement => {
  const select = document.createElement('select');

  select.multiple = multiple;

  for (const label of labels) {
    const option = document.createElement('option');

    option.value = label.toLowerCase();
    option.textContent = label;
    select.append(option);
  }
  document.body.append(select);

  return select;
};

const recordEventsInParent = (element: Element): string[] => {
  const parent = document.createElement('div');
  const events: string[] = [];

  parent.append(element);
  parent.addEventListener('input', () => events.push('input'));
  parent.addEventListener('change', () => events.push('change'));
  document.body.append(parent);

  return events;
};

describe('browser_select_option', () => {
  it('selects a value directly on the resolved node and dispatches bubbling events', async () => {
    const select = makeSelect(['Tea', 'Coffee']);
    const events = recordEventsInParent(select);
    const { commands, session } = createFakeSession({
      nodes: { '5': select },
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Coffee'] },
      session
    );

    expect(result).toEqual({ ok: true, value: 'Selected "Coffee" in "#drink".' });
    expect(select.value).toBe('coffee');
    expect(events).toEqual(['input', 'change']);
    expect(commands.map(command => command.method)).toEqual([
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
      'Runtime.releaseObject',
    ]);
    expect(JSON.stringify(commands)).not.toContain('data-kilo-tool-target');
  });

  it('surfaces the real options when nothing matches without mutating the selection', async () => {
    const select = makeSelect(['Tea', 'Coffee']);

    select.value = 'coffee';
    const { commands, session } = createFakeSession({
      nodes: { '5': select },
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Cola'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('No option matches "Cola". Available options: Tea, Coffee');
    }
    expect(select.value).toBe('coffee');
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
  });

  it('selects multiple values case-insensitively and clears options that were not requested', async () => {
    const select = makeSelect(['Tea', 'Coffee', 'Water'], true);

    select.options[1]!.selected = true;
    const events = recordEventsInParent(select);
    const { session } = createFakeSession({
      nodes: { '5': select },
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['  tEa ', 'WATER'] },
      session
    );

    expect(result.ok).toBe(true);
    expect([...select.selectedOptions].map(option => option.textContent)).toEqual(['Tea', 'Water']);
    expect(events).toEqual(['input', 'change']);
  });

  it('validates every requested value before mutating any selection', async () => {
    const select = makeSelect(['Tea', 'Coffee', 'Water'], true);

    select.value = 'water';
    const { session } = createFakeSession({
      nodes: { '5': select },
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Tea', 'Cola'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('No option matches "Cola"');
    }
    expect([...select.selectedOptions].map(option => option.textContent)).toEqual(['Water']);
  });

  it('selects through a snapshot ref in a session that never requested the document', async () => {
    const select = makeSelect(['Tea', 'Coffee']);
    const { commands, session } = createFakeSession({
      nodes: { '70': select },
      targets: { e70: ref(70) },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { element: 'Drink', target: 'e70', values: ['Coffee'] },
      session
    );

    expect(result).toEqual({ ok: true, value: 'Selected "Coffee" in "Drink".' });
    expect(commands).toContainEqual({
      method: 'DOM.resolveNode',
      params: { backendNodeId: 70 },
    });
    expect(select.value).toBe('coffee');
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
    expect(JSON.stringify(commands)).not.toContain('data-kilo-tool-target');
  });

  it('works when the page disables Element.prototype.setAttribute', async () => {
    const select = makeSelect(['Tea', 'Coffee']);

    select.setAttribute = () => {
      throw new Error('setAttribute is disabled');
    };
    const { session } = createFakeSession({
      nodes: { '5': select },
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Coffee'] },
      session
    );

    expect(result).toEqual({ ok: true, value: 'Selected "Coffee" in "#drink".' });
    expect(select.value).toBe('coffee');
  });

  it('reports a stale ref when the ref node is detached from the document', async () => {
    const { commands, session } = createFakeSession({
      node: document.createElement('select'),
      targets: { e70: ref(70) },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: 'e70', values: ['Tea'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('stale or unknown');
      expectFreshSnapshotHint(result.error);
    }
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
    expect(commands).toContainEqual({
      method: 'Runtime.releaseObject',
      params: { objectId: 'kilo-node-object' },
    });
  });

  it('reports a detached selector target with the detached-element hint', async () => {
    const { session } = createFakeSession({
      node: document.createElement('select'),
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Tea'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('no longer in the page');
      expect(result.error).not.toContain('stale or unknown');
      expectFreshSnapshotHint(result.error);
    }
  });

  it('reports a stale ref when the node cannot be resolved to a remote object', async () => {
    const { session } = createFakeSession({
      resolveNodeError: 'Could not find node with given id',
      targets: { e70: ref(70) },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: 'e70', values: ['Tea'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('stale or unknown');
      expectFreshSnapshotHint(result.error);
    }
  });

  it('rejects a target that is not a select element', async () => {
    const { session } = createFakeSession({
      node: attachedField(),
      targets: { '#drink': selector(5, '#drink') },
    });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: '#drink', values: ['Tea'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('The target element is not a <select> element.');
    }
  });

  it('reports a non-select built-in shadow part with guidance', async () => {
    const host = document.createElement('div');
    const part = document.createElement('div');

    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    const { session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: 'e1', values: ['Tea'] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Target the control itself with a CSS selector');
    }
  });
});

describe('browser_fill_form', () => {
  it('reports a per-field outcome for each descriptor', async () => {
    const input = attachedField();
    const checkbox = document.createElement('input');

    checkbox.type = 'checkbox';
    document.body.append(checkbox);
    const { commands, session } = createFakeSession({
      nodes: { '1': input, '2': checkbox },
      targets: { e1: ref(1), e2: ref(2) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      {
        fields: [
          { name: 'Email', target: 'e1', type: 'textbox', value: 'a@b.c' },
          { name: 'Agree', target: 'e2', type: 'checkbox', value: 'true' },
        ],
      },
      session
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toContain('Email: ok');
      expect(result.value).toContain('Agree: ok');
    }
    expect(input.value).toBe('a@b.c');
    expect(commands.some(command => command.method === 'Input.dispatchMouseEvent')).toBe(true);
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
  });

  it('fills a snapshot ref directly on the resolved node and dispatches bubbling events', async () => {
    const input = attachedField();
    const events = recordEventsInParent(input);
    const { commands, session } = createFakeSession({
      node: input,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Email', target: 'e1', type: 'textbox', value: 'a@b.c' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nEmail: ok — filled with "a@b.c"',
    });
    expect(input.value).toBe('a@b.c');
    expect(events).toEqual(['input', 'change']);
    expect(commands.map(command => command.method)).toEqual([
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
      'Runtime.releaseObject',
    ]);
    expect({
      params: commands[2]?.params,
      tagsNode: JSON.stringify(commands).includes('data-kilo-tool-target'),
    }).toEqual({ params: { objectId: 'kilo-node-object' }, tagsNode: false });
  });

  it('fills combobox options by normalized option text and dispatches events', async () => {
    const select = makeSelect(['Tea', 'Coffee']);
    const events = recordEventsInParent(select);
    const { commands, session } = createFakeSession({
      node: select,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Drink', target: 'e1', type: 'combobox', value: '  cOfFeE ' }] },
      session
    );

    expect(result.ok).toBe(true);
    expect(select.value).toBe('coffee');
    expect(events).toEqual(['input', 'change']);
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
  });

  it('reports available options when a combobox value does not match', async () => {
    const select = makeSelect(['Tea', 'Coffee']);
    const { session } = createFakeSession({
      node: select,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Drink', target: 'e1', type: 'combobox', value: 'Cola' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Drink: failed');
      expect(result.error).toContain('No option matches "Cola". Options: Tea, Coffee');
    }
  });

  it('fills a slider input through the native value setter', async () => {
    const slider = document.createElement('input');

    slider.type = 'range';
    slider.min = '0';
    slider.max = '100';
    document.body.append(slider);
    const { session } = createFakeSession({
      node: slider,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Volume', target: 'e1', type: 'slider', value: '42' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nVolume: ok — filled with "42"',
    });
    expect(slider.value).toBe('42');
  });

  it('fills a contenteditable element via its textContent', async () => {
    const editor = document.createElement('div');

    editor.setAttribute('contenteditable', 'true');
    const events = recordEventsInParent(editor);
    const { session } = createFakeSession({
      node: editor,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Note', target: 'e1', type: 'textbox', value: 'Hello' }] },
      session
    );

    expect(result.ok).toBe(true);
    expect(editor.textContent).toBe('Hello');
    expect(events).toEqual(['input', 'change']);
  });

  it('reports the non-fillable input error for a non-fillable element outside a shadow root', async () => {
    const element = document.createElement('div');

    document.body.append(element);
    const { session } = createFakeSession({
      node: element,
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Note', target: 'e1', type: 'textbox', value: 'Hello' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('The matched element is not a fillable input');
    }
  });

  it('reports every field while failing when one field cannot resolve', async () => {
    const input = attachedField();
    const { session } = createFakeSession({
      nodes: { '1': input },
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      {
        fields: [
          { name: 'Email', target: 'e1', type: 'textbox', value: 'a@b.c' },
          { name: 'Missing', target: 'e404', type: 'textbox', value: 'x' },
        ],
      },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Email: ok');
      expect(result.error).toContain('Missing: failed');
    }
    expect(input.value).toBe('a@b.c');
  });

  it('reports a detached ref as a field failure directly on the resolved node', async () => {
    const { commands, session } = createFakeSession({
      node: document.createElement('input'),
      targets: { e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Email', target: 'e1', type: 'textbox', value: 'a@b.c' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Email: failed');
      expect(result.error).toContain('stale or unknown');
    }
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
    expect(commands).toContainEqual({
      method: 'Runtime.releaseObject',
      params: { objectId: 'kilo-node-object' },
    });
  });

  it('fills a control on a page that disables setAttribute without marking the DOM', async () => {
    const input = attachedField();

    // A page can override the setter its own tree uses; filling must still work directly on the live node.
    input.setAttribute = () => {
      throw new Error('setAttribute is disabled');
    };
    const { commands, session } = createFakeSession({
      node: input,
      targets: { e70: ref(70) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Email', target: 'e70', type: 'textbox', value: 'a@b.c' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nEmail: ok — filled with "a@b.c"',
    });
    expect(input.value).toBe('a@b.c');
    expect(commands.map(command => command.method)).toEqual([
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
      'Runtime.releaseObject',
    ]);
    expect(JSON.stringify(commands)).not.toContain('data-kilo-tool-target');
  });

  it('toggles an unchecked checkbox directly on the resolved node and releases it before clicking', async () => {
    const node = attachedField();
    const { commands, session } = createFakeSession({ node, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
    expect({
      evaluatesPage: commands.some(command => command.method === 'Runtime.evaluate'),
      tagsNode: JSON.stringify(commands).includes('data-kilo-tool-target'),
    }).toEqual({ evaluatesPage: false, tagsNode: false });
    const resolve = commands.findIndex(command => command.method === 'DOM.resolveNode');
    const read = commands.findIndex(command => command.method === 'Runtime.callFunctionOn');
    const release = commands.findIndex(command => command.method === 'Runtime.releaseObject');
    const click = commands.findIndex(command => command.method === 'Input.dispatchMouseEvent');
    expect(commands[resolve]?.params).toEqual({ backendNodeId: 1 });
    expect(String(commands[read]?.params?.['functionDeclaration'])).toContain('this.checked');
    expect(release > read && click > release).toBe(true);
  });

  it('does not wait for the Runtime.releaseObject acknowledgment before clicking a checkbox and completing', async () => {
    const node = attachedField();

    node.type = 'checkbox';
    const { commands, session: baseSession } = createFakeSession({
      node,
      targets: { e1: ref(1) },
    });
    const releaseGate = Promise.withResolvers<void>();
    let releaseIssued = false;
    const session: BrowserToolInteractSession = {
      ...baseSession,
      send: async (method, params) => {
        if (method === 'Runtime.releaseObject') {
          releaseIssued = true;
          commands.push({ method, params });
          await releaseGate.promise;

          return {};
        }

        return baseSession.send(method, params);
      },
    };

    const action = runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;

    expect(releaseIssued).toBe(true);
    const releaseIndex = commands.findIndex(command => command.method === 'Runtime.releaseObject');
    const clickIndex = commands.findIndex(command => command.method === 'Input.dispatchMouseEvent');
    expect(releaseIndex !== -1 && clickIndex > releaseIndex).toBe(true);

    releaseGate.resolve();
    await expect(action).resolves.toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
  });

  it('swallows a rejected Runtime.releaseObject acknowledgment without changing the result', async () => {
    const node = attachedField();

    node.type = 'checkbox';
    node.checked = true;
    const { commands, session: baseSession } = createFakeSession({
      node,
      targets: { e1: ref(1) },
    });
    let releaseIssued = false;
    const session: BrowserToolInteractSession = {
      ...baseSession,
      send: (method, params) => {
        if (method === 'Runtime.releaseObject') {
          releaseIssued = true;
          commands.push({ method, params });

          return Promise.reject(new Error('Execution context was destroyed'));
        }

        return baseSession.send(method, params);
      },
    };

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
    expect(releaseIssued).toBe(true);
    const tick = Promise.withResolvers<void>();
    setTimeout(tick.resolve, 0);
    await tick.promise;
  });

  it('swallows a synchronously thrown Runtime.releaseObject request without changing the result', async () => {
    const node = attachedField();

    node.type = 'checkbox';
    node.checked = true;
    const { commands, session: baseSession } = createFakeSession({
      node,
      targets: { e1: ref(1) },
    });
    let releaseIssued = false;
    const session: BrowserToolInteractSession = {
      ...baseSession,
      send: (method, params) => {
        if (method === 'Runtime.releaseObject') {
          releaseIssued = true;
          commands.push({ method, params });
          throw new Error('Session closed');
        }

        return baseSession.send(method, params);
      },
    };

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
    expect(releaseIssued).toBe(true);
  });

  it('does not click a checkbox that is already in the desired state but still releases its remote object', async () => {
    const node = attachedField();

    (node as HTMLInputElement).checked = true;
    const { commands, session } = createFakeSession({ node, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
    expect(mouseEvents(commands)).toHaveLength(0);
    expect(commands).toContainEqual({
      method: 'Runtime.releaseObject',
      params: { objectId: 'kilo-node-object' },
    });
  });

  it('reads and toggles a radio selector target by nodeId without evaluating the page helper', async () => {
    const node = attachedField();

    node.setAttribute = () => {
      throw new Error('setAttribute is disabled');
    };
    const { commands, session } = createFakeSession({
      node,
      targets: { '#choice': selector(5, '#choice') },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Choice', target: '#choice', type: 'radio', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nChoice: ok — set to true',
    });
    expect(commands).toContainEqual({ method: 'DOM.resolveNode', params: { nodeId: 5 } });
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
    expect(mouseEvents(commands).map(event => event['type'])).toEqual([
      'mousePressed',
      'mouseReleased',
    ]);
  });

  it('fails a detached checkbox ref with the stale ref error, releases it, and continues to later fields', async () => {
    const detached = document.createElement('input');
    const email = attachedField();
    const { commands, session } = createFakeSession({
      nodes: { '1': detached, '6': email },
      targets: { '#email': selector(6, '#email'), e1: ref(1) },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      {
        fields: [
          { name: 'Gone', target: 'e1', type: 'checkbox', value: 'true' },
          { name: 'Email', target: '#email', type: 'textbox', value: 'a@b.c' },
        ],
      },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Gone: failed');
      expect(result.error).toMatch(/stale or unknown.*Email: ok/su);
      expectFreshSnapshotHint(result.error);
    }
    expect(email.value).toBe('a@b.c');
    expect(mouseEvents(commands)).toHaveLength(0);
    expect(commands).toContainEqual({
      method: 'Runtime.releaseObject',
      params: { objectId: 'kilo-node-object-1' },
    });
  });

  it('fails a detached checkbox selector with the detached-element hint and no click', async () => {
    const detached = document.createElement('input');
    const { commands, session } = createFakeSession({
      node: detached,
      targets: { '#agree': selector(5, '#agree') },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: '#agree', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Agree: failed.*no longer in the page/su);
      expectFreshSnapshotHint(result.error);
      expect(result.error).not.toContain('stale or unknown');
    }
    expect(mouseEvents(commands)).toHaveLength(0);
    expect(commands).toContainEqual({
      method: 'Runtime.releaseObject',
      params: { objectId: 'kilo-node-object' },
    });
  });

  it('fails an unresolvable checkbox selector with the detached-element hint', async () => {
    const { session } = createFakeSession({
      resolveNodeError: 'Could not find node with given id',
      targets: { '#agree': selector(5, '#agree') },
    });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: '#agree', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Agree: failed');
      expect(result.error).toContain('no longer in the page');
      expectFreshSnapshotHint(result.error);
    }
  });

  it('toggles a checkbox inside a shadow root without tagging or page-helper evaluation', async () => {
    const host = document.createElement('div');
    const part = document.createElement('input');
    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    const { commands, session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Agree', target: 'e1', type: 'checkbox', value: 'true' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nAgree: ok — set to true',
    });
    expect(part.dataset['kiloToolTarget']).toBeUndefined();
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
    expect(mouseEvents(commands).map(event => event['type'])).toEqual([
      'mousePressed',
      'mouseReleased',
    ]);
  });

  it('fills a control inside a shadow root directly on the resolved node', async () => {
    const host = document.createElement('div');
    const part = document.createElement('input');
    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    const { commands, session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Month', target: 'e1', type: 'textbox', value: '05' }] },
      session
    );

    expect(result).toEqual({
      ok: true,
      value: 'Filled 1 field(s).\nMonth: ok — filled with "05"',
    });
    expect(part.value).toBe('05');
    expect(part.dataset['kiloToolTarget']).toBeUndefined();
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
  });

  it('composes input events so shadow-root fills reach host listeners', async () => {
    const host = document.createElement('div');
    const part = document.createElement('input');
    const events: string[] = [];

    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    host.addEventListener('input', () => events.push('input'));
    const { session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Month', target: 'e1', type: 'textbox', value: '05' }] },
      session
    );

    expect(result.ok).toBe(true);
    expect(events).toEqual(['input']);
  });

  it('selects the matching option when options share the same value', async () => {
    const select = document.createElement('select');
    const placeholder = document.createElement('option');
    const target = document.createElement('option');

    placeholder.value = '';
    placeholder.textContent = 'Choose';
    target.value = '';
    target.textContent = 'Other';
    select.append(placeholder, target);
    document.body.append(select);
    const { session } = createFakeSession({ node: select, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Choice', target: 'e1', type: 'combobox', value: 'Other' }] },
      session
    );

    expect(result.ok).toBe(true);
    expect(select.selectedOptions[0]).toBe(target);
  });

  it('composes input events so shadow-root selections reach host listeners', async () => {
    const host = document.createElement('div');
    const part = makeSelect(['Tea', 'Coffee']);
    const events: string[] = [];

    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    host.addEventListener('input', () => events.push('input'));
    const { session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_select_option',
      { target: 'e1', values: ['Coffee'] },
      session
    );

    expect(result.ok).toBe(true);
    expect(events).toEqual(['input']);
  });

  it('reports a non-fillable built-in shadow part at once with guidance', async () => {
    const host = document.createElement('div');
    const part = document.createElement('div');
    document.body.append(host);
    host.attachShadow({ mode: 'closed' }).append(part);
    const { commands, session } = createFakeSession({ node: part, targets: { e1: ref(1) } });

    const result = await runInteractBrowserTool(
      'browser_fill_form',
      { fields: [{ name: 'Month', target: 'e1', type: 'textbox', value: '05' }] },
      session
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Month: failed');
      expect(result.error).toContain('Target the control itself with a CSS selector');
    }
    expect(part.dataset['kiloToolTarget']).toBeUndefined();
    expect(commands.some(command => command.method === 'Runtime.evaluate')).toBe(false);
  });
});

const redirectFocusIntoShadow = ({
  host,
  inner,
  shadow,
  source,
}: {
  readonly host: HTMLElement;
  readonly inner: HTMLElement;
  readonly shadow: ShadowRoot;
  readonly source: HTMLElement;
}): (() => void) => {
  const previousDocActive = Object.getOwnPropertyDescriptor(document, 'activeElement');
  const previousShadowActive = Object.getOwnPropertyDescriptor(shadow, 'activeElement');

  source.addEventListener('focus', () => {
    inner.focus();
    Object.defineProperty(document, 'activeElement', { configurable: true, value: host });
    Object.defineProperty(shadow, 'activeElement', { configurable: true, value: inner });
  });

  return () => {
    if (previousDocActive === undefined) {
      Reflect.deleteProperty(document, 'activeElement');
    } else {
      Object.defineProperty(document, 'activeElement', previousDocActive);
    }

    if (previousShadowActive === undefined) {
      Reflect.deleteProperty(shadow, 'activeElement');
    } else {
      Object.defineProperty(shadow, 'activeElement', previousShadowActive);
    }
  };
};

describe('agentInteractGuard target binding and pre-dispatch sensitivity re-check', () => {
  const createGuardedSession = ({
    nodes,
    onCommand,
    onKeyUp,
    onResolveTarget,
  }: {
    readonly nodes: Record<string, Element>;
    readonly onCommand?: (
      method: string,
      params: Record<string, unknown> | undefined
    ) => Promise<void> | void;
    readonly onKeyUp?: () => void;
    readonly onResolveTarget?: () => void;
  }) => {
    const commands: RecordedCommand[] = [];
    const remoteNodes = new Map<string, Element>();
    let nextObjectId = 0;

    const session: BrowserToolInteractSession = {
      resolveTarget: async () => {
        onResolveTarget?.();
      },
      send: async (method, params) => {
        commands.push({ method, params });
        await onCommand?.(method, params);

        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 3 };
        }

        if (method === 'DOM.getBoxModel') {
          return { model: { content: REF_BOX } };
        }

        if (method === 'DOM.resolveNode') {
          const key = String(params?.['backendNodeId'] ?? params?.['nodeId']);
          const resolvedNode = nodes[key];

          if (resolvedNode === undefined) {
            return {};
          }

          nextObjectId += 1;
          const objectId = `guarded-obj-${String(nextObjectId)}`;
          remoteNodes.set(objectId, resolvedNode);

          return { object: { objectId } };
        }

        if (method === 'Runtime.callFunctionOn') {
          const args = (params?.['arguments'] as readonly { value: unknown }[] | undefined) ?? [];
          const objectId = String(params?.['objectId'] ?? '');
          const resolvedNode = remoteNodes.get(objectId);

          if (resolvedNode === undefined) {
            throw new Error(`Unknown remote object: ${objectId}`);
          }

          const value = callOnNode(
            resolvedNode,
            String(params?.['functionDeclaration'] ?? ''),
            args.map(arg => arg.value)
          );

          return { result: value === undefined ? {} : { value } };
        }

        if (method === 'Runtime.evaluate') {
          const expression = String(params?.['expression'] ?? '');
          const value = (new Function(`return (${expression});`) as () => unknown)();

          return { result: value === undefined ? {} : { value } };
        }

        if (method === 'Runtime.releaseObject') {
          remoteNodes.delete(String(params?.['objectId'] ?? ''));
          return {};
        }

        if (method === 'Input.dispatchKeyEvent' && params?.['type'] === 'keyUp') {
          onKeyUp?.();
        }

        return {};
      },
    };

    return { commands, session };
  };

  it('binds to preflight verifiedTargets instead of re-resolving a swapped selector', async () => {
    const original = attachedField();
    const swapped = document.createElement('input');
    swapped.type = 'password';
    document.body.append(swapped);

    let reResolved = false;
    const { commands, session } = createGuardedSession({
      nodes: { '10': original, '99': swapped },
      onResolveTarget: () => {
        reResolved = true;
      },
    });

    const result = await runInteractBrowserTool(
      'browser_type',
      { target: '#field', text: 'hello' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#field', { kind: 'selector', nodeId: 10, selector: '#field' }],
          ]),
        },
      }
    );

    expect(result.ok).toBe(true);
    expect(reResolved).toBe(false);
    expect(
      commands
        .filter(command => command.method === 'DOM.resolveNode')
        .every(command => command.params?.['nodeId'] === 10)
    ).toBe(true);
  });

  it('blocks dispatch fail-closed when a bound target mutates into a password or payment submit before acting', async () => {
    const field = attachedField();
    field.type = 'password';

    const form = document.createElement('form');
    const card = document.createElement('input');
    card.setAttribute('autocomplete', 'cc-number');
    const payButton = document.createElement('button');
    payButton.type = 'submit';
    payButton.textContent = 'Pay';
    form.append(card, payButton);
    document.body.append(form);

    const { commands, session } = createGuardedSession({
      nodes: { '10': field, '20': payButton },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { target: '#field', text: 'secret' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#field', { kind: 'selector', nodeId: 10, selector: '#field' }],
          ]),
        },
      }
    );

    const clicked = await runInteractBrowserTool('browser_click', { target: 'e20' }, session, {
      agentInteractGuard: {
        mainFrameId: 'main',
        verifiedTargets: new Map([['e20', { backendNodeId: 20, kind: 'ref', ref: 'e20' }]]),
      },
    });

    field.focus();
    const pressed = await runInteractBrowserTool('browser_press_key', { key: 'Enter' }, session, {
      agentInteractGuard: { mainFrameId: 'main' },
    });

    expect([typed.ok, clicked.ok, pressed.ok]).toEqual([false, false, false]);
    expect(
      commands.some(command =>
        ['Input.insertText', 'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent'].includes(
          command.method
        )
      )
    ).toBe(false);
  });

  it('allows an explicitly approved sensitive target to proceed on its bound node', async () => {
    const field = attachedField();
    field.type = 'password';
    const { commands, session } = createGuardedSession({
      nodes: { '10': field },
    });

    const approved = await runInteractBrowserTool(
      'browser_type',
      { target: '#field', text: 'secret' },
      session,
      {
        agentInteractGuard: {
          approvedSensitive: '#field',
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#field', { kind: 'selector', nodeId: 10, selector: '#field' }],
          ]),
        },
      }
    );

    expect(approved.ok).toBe(true);
    expect(commands.some(command => command.method === 'Input.insertText')).toBe(true);
  });

  it('blocks browser_type when a decoy input redirects focus to a password field before Input.insertText or Enter', async () => {
    const decoy = attachedField();
    const secret = document.createElement('input');
    secret.type = 'password';
    document.body.append(secret);
    decoy.addEventListener('focus', () => {
      secret.focus();
    });

    const { commands, session } = createGuardedSession({
      nodes: { '10': decoy },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { submit: true, target: '#decoy', text: 'hunter2' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#decoy', { kind: 'selector', nodeId: 10, selector: '#decoy' }],
          ]),
        },
      }
    );

    expect(typed.ok).toBe(false);
    expect(
      commands.some(command =>
        ['Input.insertText', 'Input.dispatchKeyEvent'].includes(command.method)
      )
    ).toBe(false);
  });

  it('blocks browser_type slowly and submit when focus shifts to a sensitive element mid-typing', async () => {
    const decoy = attachedField();
    const secret = document.createElement('input');
    secret.type = 'password';
    document.body.append(secret);

    let keysDispatched = 0;
    const { commands, session } = createGuardedSession({
      nodes: { '10': decoy },
      onKeyUp: () => {
        keysDispatched += 1;
        secret.focus();
      },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { slowly: true, submit: true, target: '#decoy', text: 'ab' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#decoy', { kind: 'selector', nodeId: 10, selector: '#decoy' }],
          ]),
        },
      }
    );

    expect(typed.ok).toBe(false);
    expect(keysDispatched).toBe(1);
    expect(
      commands.some(
        command =>
          command.method === 'Input.dispatchKeyEvent' && command.params?.['key'] === 'Enter'
      )
    ).toBe(false);
  });

  it('blocks browser_type when a decoy input redirects focus into a shadow-root password input', async () => {
    const decoy = attachedField();
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const innerPassword = document.createElement('input');
    innerPassword.type = 'password';
    shadow.append(innerPassword);
    document.body.append(host);
    const restoreFocus = redirectFocusIntoShadow({
      host,
      inner: innerPassword,
      shadow,
      source: decoy,
    });

    try {
      const { commands, session } = createGuardedSession({
        nodes: { '10': decoy },
      });

      const typed = await runInteractBrowserTool(
        'browser_type',
        { submit: true, target: '#decoy', text: 'hunter2' },
        session,
        {
          agentInteractGuard: {
            mainFrameId: 'main',
            verifiedTargets: new Map([
              ['#decoy', { kind: 'selector', nodeId: 10, selector: '#decoy' }],
            ]),
          },
        }
      );

      expect(typed.ok).toBe(false);
      expect(
        commands.some(command =>
          ['Input.insertText', 'Input.dispatchKeyEvent'].includes(command.method)
        )
      ).toBe(false);
    } finally {
      restoreFocus();
    }
  });

  it('blocks direct-fill browser_type when a date input mutates into a password field during focus', async () => {
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    document.body.append(dateInput);
    const events: string[] = [];
    dateInput.addEventListener('focus', () => {
      dateInput.type = 'password';
    });
    dateInput.addEventListener('input', () => {
      events.push('input');
    });

    const { commands, session } = createGuardedSession({
      nodes: { '10': dateInput },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { submit: true, target: '#when', text: '2026-12-23' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#when', { kind: 'selector', nodeId: 10, selector: '#when' }],
          ]),
        },
      }
    );

    expect(typed.ok).toBe(false);
    expect([dateInput.value, events]).toEqual(['', []]);
    expect(commands.some(command => command.method === 'Input.dispatchKeyEvent')).toBe(false);
  });

  it('probes the focused element while the post-focus target probe is still pending', async () => {
    const field = attachedField();

    let isolatedResolves = 0;
    let focusIssuedWhileTargetPending = false;
    const { commands, session } = createGuardedSession({
      nodes: { '10': field },
      onCommand: async (method, params) => {
        if (method !== 'DOM.resolveNode' || params?.['executionContextId'] === undefined) {
          return;
        }

        isolatedResolves += 1;

        if (isolatedResolves !== 2) {
          return;
        }

        const settled = Promise.withResolvers<void>();
        setTimeout(settled.resolve, 0);
        await settled.promise;
        focusIssuedWhileTargetPending = commands.some(
          command => command.method === 'Runtime.evaluate'
        );
      },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { target: '#field', text: 'hello' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#field', { kind: 'selector', nodeId: 10, selector: '#field' }],
          ]),
        },
      }
    );

    expect(typed.ok).toBe(true);
    expect(isolatedResolves).toBe(2);
    expect(focusIssuedWhileTargetPending).toBe(true);
  });

  it('reports the target error when both the target and focus become sensitive after focusing', async () => {
    const decoy = attachedField();
    const secret = document.createElement('input');
    secret.type = 'password';
    document.body.append(secret);
    decoy.addEventListener('focus', () => {
      decoy.type = 'password';
      secret.focus();
    });

    const { commands, session } = createGuardedSession({
      nodes: { '10': decoy },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { target: '#decoy', text: 'hunter2' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#decoy', { kind: 'selector', nodeId: 10, selector: '#decoy' }],
          ]),
        },
      }
    );

    expect(typed).toEqual({
      error:
        'The target element changed into a sensitive field before the action ran, so it was blocked. Take a new page snapshot and retry.',
      ok: false,
    });
    expect(
      commands.some(command =>
        ['Input.insertText', 'Input.dispatchKeyEvent'].includes(command.method)
      )
    ).toBe(false);
  });

  it('reports the focus error when only the focused element becomes sensitive after focusing', async () => {
    const decoy = attachedField();
    const secret = document.createElement('input');
    secret.type = 'password';
    document.body.append(secret);
    decoy.addEventListener('focus', () => {
      secret.focus();
    });

    const { commands, session } = createGuardedSession({
      nodes: { '10': decoy },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { target: '#decoy', text: 'hunter2' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#decoy', { kind: 'selector', nodeId: 10, selector: '#decoy' }],
          ]),
        },
      }
    );

    expect(typed).toEqual({
      error:
        'The focused element changed into a sensitive field before the key press ran, so it was blocked. Take a new page snapshot and retry.',
      ok: false,
    });
    expect(
      commands.some(command =>
        ['Input.insertText', 'Input.dispatchKeyEvent'].includes(command.method)
      )
    ).toBe(false);
  });

  it('commits direct-fill browser_type on a date input that remains plain after focus', async () => {
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    document.body.append(dateInput);

    const { session } = createGuardedSession({
      nodes: { '10': dateInput },
    });

    const typed = await runInteractBrowserTool(
      'browser_type',
      { target: '#when', text: '2026-12-23' },
      session,
      {
        agentInteractGuard: {
          mainFrameId: 'main',
          verifiedTargets: new Map([
            ['#when', { kind: 'selector', nodeId: 10, selector: '#when' }],
          ]),
        },
      }
    );

    expect(typed.ok).toBe(true);
    expect(dateInput.value).toBe('2026-12-23');
  });
});
