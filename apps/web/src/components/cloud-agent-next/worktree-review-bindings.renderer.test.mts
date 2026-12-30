import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DiffHunksRenderer,
  parsePatchFiles,
  preloadHighlighter,
  type SelectedLineRange,
} from '@pierre/diffs';
import type { WorktreeFileRecord } from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeReviewCapture, WorktreeReviewComment } from './worktree-review';
import type { WorktreeReviewDiffProps } from './WorktreeReviewEditor';
import type {
  WorktreeFileReviewBindings,
  WorktreeReviewAnnotationItem,
} from './worktree-review-bindings';

const require = createRequire(import.meta.url);
const {
  formatWorktreeReviewRange,
  getWorktreeReviewAnnotations,
  getWorktreeReviewSelectedLines,
  worktreeReviewRangeHighlightCSS,
}: typeof import('./worktree-review-bindings') = require('./worktree-review-bindings');
const {
  WorktreeReviewEditor,
}: typeof import('./WorktreeReviewEditor') = require('./WorktreeReviewEditor');

const {
  validateWorktreeReviewRenderedRange,
}: typeof import('./worktree-review-selection') = require('./worktree-review-selection');

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromNext = createRequire(require.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: (window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (window as { Element: typeof Element }).Element,
    Node: (window as { Node: typeof Node }).Node,
    Event: (window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('worktree review test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

class TestNode {
  nodeType = 3;
  childNodes: TestNode[] = [];
  parentNode: TestNode | null = null;
  constructor(private text = '') {}
  get parentElement(): TestElement | null {
    return this.parentNode instanceof TestElement ? this.parentNode : null;
  }
  get previousSibling(): TestNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  get textContent(): string {
    return this.text + this.childNodes.map(node => node.textContent).join('');
  }
  getRootNode(): TestNode {
    return this.parentNode?.getRootNode() ?? this;
  }
  append(...nodes: TestNode[]) {
    for (const node of nodes) {
      node.parentNode = this;
      this.childNodes.push(node);
    }
    const root = this.getRootNode();
    if (root instanceof TestRoot) root.notify({ type: 'childList', target: this });
  }
}

class TestElement extends TestNode {
  nodeType = 1;
  attributes = new Map<string, string>();
  constructor(
    readonly tagName = 'div',
    attributes: Record<string, string> = {}
  ) {
    super();
    for (const [name, value] of Object.entries(attributes)) this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    const root = this.getRootNode();
    if (root instanceof TestRoot) root.attributeReadCount += 1;
    return this.attributes.get(name) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    const root = this.getRootNode();
    if (root instanceof TestRoot) {
      root.notify({ type: 'attributes', attributeName: name, target: this });
    }
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    const root = this.getRootNode();
    if (root instanceof TestRoot) {
      root.notify({ type: 'attributes', attributeName: name, target: this });
    }
  }
  get tabIndex() {
    return Number(this.getAttribute('tabindex') ?? -1);
  }
  set tabIndex(value: number) {
    this.setAttribute('tabindex', String(value));
  }
  matches(selector: string): boolean {
    return selector.split(',').some(part => {
      const segments = part.trim().split(/\s*>\s*/);
      let element: TestElement | null = this;
      for (const segment of segments.reverse()) {
        if (!element) return false;
        const tag = segment.match(/^[a-z]+/)?.[0];
        if (tag && tag !== element.tagName) return false;
        for (const [, attribute] of segment.matchAll(/\[([^\]]+)\]/g)) {
          if (!element.attributes.has(attribute)) return false;
        }
        element = element.parentElement;
      }
      return true;
    });
  }
  closest(selector: string): TestElement | null {
    const root = this.getRootNode();
    if (root instanceof TestRoot) root.closestCallCount += 1;
    return this.matches(selector) ? this : (this.parentElement?.closest(selector) ?? null);
  }
  focus() {
    const root = this.getRootNode();
    if (root instanceof TestRoot) {
      root.activeElement = this;
      root.events.emit('focusin', { target: this });
    }
  }
  scrollIntoView() {}
}

class TestListeners {
  listeners = new Map<string, Set<(event: never) => void>>();
  addEventListener = (type: string, listener: (event: never) => void) => {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  };
  removeEventListener = (type: string, listener: (event: never) => void) => {
    this.listeners.get(type)?.delete(listener);
  };
  emit(type: string, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
  get size() {
    return [...this.listeners.values()].reduce((sum, set) => sum + set.size, 0);
  }
}

type TestMutationRecord = {
  type: 'childList' | 'attributes';
  target: TestNode;
  attributeName?: string;
};

class TestMutationObserver {
  static active = new Set<TestMutationObserver>();
  records: TestMutationRecord[] = [];
  target: TestNode | null = null;
  observing = false;
  constructor(
    readonly callback: (records: TestMutationRecord[], observer: TestMutationObserver) => void
  ) {}
  observe(target: TestNode) {
    this.target = target;
    this.observing = true;
    TestMutationObserver.active.add(this);
  }
  disconnect() {
    this.observing = false;
    this.records = [];
    TestMutationObserver.active.delete(this);
  }
  takeRecords() {
    const records = this.records;
    this.records = [];
    return records;
  }
  receive(record: TestMutationRecord) {
    if (!this.observing || !this.target) return;
    let node: TestNode | null = record.target;
    while (node) {
      if (node === this.target) break;
      node = node.parentNode;
    }
    if (!node) return;
    this.records.push(record);
    if (this.records.length === 1) {
      queueMicrotask(() => {
        if (!this.observing || this.records.length === 0) return;
        this.callback(this.takeRecords(), this);
      });
    }
  }
}

class TestRoot extends TestNode {
  host = { isConnected: true };
  activeElement: TestElement | null = null;
  events = new TestListeners();
  documentEvents = new TestListeners();
  querySelectorAllCount = 0;
  attributeReadCount = 0;
  closestCallCount = 0;
  ownerDocument = {
    defaultView: {
      HTMLElement: TestElement,
      MutationObserver: TestMutationObserver,
    } as Record<string, unknown>,
    addEventListener: this.documentEvents.addEventListener,
    removeEventListener: this.documentEvents.removeEventListener,
  };
  addEventListener = this.events.addEventListener;
  removeEventListener = this.events.removeEventListener;
  notify(record: TestMutationRecord) {
    for (const observer of TestMutationObserver.active) observer.receive(record);
  }
  querySelectorAll(selector: string): TestElement[] {
    this.querySelectorAllCount += 1;
    const elements: TestElement[] = [];
    const visit = (node: TestNode) => {
      if (node instanceof TestElement && node.matches(selector)) elements.push(node);
      node.childNodes.forEach(visit);
    };
    this.childNodes.forEach(visit);
    return elements;
  }
  get dom(): ShadowRoot {
    return this as unknown as ShadowRoot;
  }
}

function renderedRows(
  lines: Array<[number, string, string?]> = [
    [41, 'context'],
    [42, 'change-addition'],
    [43, 'change-addition'],
  ]
) {
  const root = new TestRoot();
  const code = new TestElement('code', { 'data-code': '', 'data-unified': '' });
  const content = new TestElement('div', { 'data-content': '' });
  root.append(code);
  code.append(content);
  const rows = lines.map(([line, type, lineIndex], index) => {
    const row = new TestElement('div', {
      'data-line': String(line),
      'data-line-type': type,
      'data-line-index': lineIndex ?? `${index},${index}`,
    });
    const token = new TestElement('span');
    token.append(new TestNode('source\n'));
    row.append(token);
    content.append(row);
    return row;
  });
  return { root, rows, content };
}

type SplitRowSpec = [number, string, string];

function splitColumn(tag: 'deletions' | 'additions', lines: readonly SplitRowSpec[]) {
  const code = new TestElement('code', { 'data-code': '', [`data-${tag}`]: '' });
  const content = new TestElement('div', { 'data-content': '' });
  code.append(content);
  for (const [line, type, lineIndex] of lines) {
    const row = new TestElement('div', {
      'data-line': String(line),
      'data-line-type': type,
      'data-line-index': lineIndex,
    });
    row.append(new TestNode('source\n'));
    content.append(row);
  }
  return code;
}

function splitRoot({
  deletions,
  additions,
}: {
  deletions?: readonly SplitRowSpec[];
  additions?: readonly SplitRowSpec[];
}) {
  const root = new TestRoot();
  if (deletions) root.append(splitColumn('deletions', deletions));
  if (additions) root.append(splitColumn('additions', additions));
  return root;
}

const capture: WorktreeReviewCapture = {
  userId: 'user-one',
  organizationId: undefined,
  workspaceScope: 'worktree-one',
  sourceCloudAgentSessionId: 'workspace_one',
  revision: 3,
  capturedAt: '2026-09-01T10:00:00Z',
  comparison: {
    baseRef: 'refs/remotes/origin/main',
    mergeBase: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
};

function comment(id: string, startLine = 4): WorktreeReviewComment {
  return {
    id,
    anchor: {
      capture,
      path: 'src/example.ts',
      range: { side: 'additions', startLine, endLine: 5 },
      quote: {
        source: 'saved-patch',
        lines: Array.from({ length: 6 - startLine }, (_, index) => ({
          lineNumber: startLine + index,
          kind: 'addition',
          text: 'saved source\n',
        })),
      },
    },
    text: 'Please simplify this.',
  };
}

describe('worktree review renderer annotations', () => {
  it('groups ranges at the same side and end line into one native slot without changing comments', () => {
    const first = comment('first');
    const second = comment('second', 5);
    const comments = Object.freeze([first, second]);
    const annotations = getWorktreeReviewAnnotations(comments, capture, first.anchor.path);
    assert.deepEqual(annotations, [
      {
        side: 'additions',
        lineNumber: 5,
        metadata: [
          { kind: 'comment', comment: first },
          { kind: 'comment', comment: second },
        ],
      },
    ]);
    assert.equal(annotations[0]?.metadata[0]?.kind, 'comment');
    assert.equal(annotations[0]?.metadata[0]?.comment.anchor, first.anchor);
    assert.equal(first.anchor.range.startLine, 4);
  });

  it('keeps old and new sides at the same line in distinct annotation slots', () => {
    const added = comment('added');
    const deleted = comment('deleted');
    deleted.anchor.quote.lines = deleted.anchor.quote.lines.map(line => ({
      ...line,
      kind: 'deletion',
    }));
    const annotations = getWorktreeReviewAnnotations([added, deleted], capture, added.anchor.path);
    assert.deepEqual(
      annotations.map(({ side, lineNumber }) => ({ side, lineNumber })),
      [
        { side: 'additions', lineNumber: 5 },
        { side: 'deletions', lineNumber: 5 },
      ]
    );
  });

  const otherCaptures: Record<string, WorktreeReviewCapture> = {
    user: { ...capture, userId: 'other' },
    organization: { ...capture, organizationId: 'other' },
    worktree: { ...capture, workspaceScope: 'other' },
    source: { ...capture, sourceCloudAgentSessionId: 'workspace_other' },
    revision: { ...capture, revision: 4 },
    timestamp: { ...capture, capturedAt: '2026-09-01T10:01:00Z' },
    baseRef: { ...capture, comparison: { ...capture.comparison, baseRef: 'origin/other' } },
    mergeBase: { ...capture, comparison: { ...capture.comparison, mergeBase: 'c'.repeat(40) } },
    head: { ...capture, comparison: { ...capture.comparison, head: 'c'.repeat(40) } },
  };
  for (const [field, current] of Object.entries(otherCaptures)) {
    it(`does not attach comments when the displayed ${field} differs`, () => {
      const saved = comment('saved');
      assert.deepEqual(getWorktreeReviewAnnotations([saved], current, saved.anchor.path), []);
      assert.equal(saved.anchor.quote.lines[0]?.text, 'saved source\n');
    });
  }

  it('does not attach a comment from a different file in the same capture', () => {
    assert.deepEqual(getWorktreeReviewAnnotations([comment('saved')], capture, 'other.ts'), []);
  });

  it('shows the whole reviewed range although its annotation sits at the end', () => {
    assert.equal(
      formatWorktreeReviewRange({ side: 'deletions', startLine: 4, endLine: 9 }),
      'Lines 4–9'
    );
    assert.equal(
      formatWorktreeReviewRange({ side: 'additions', startLine: 5, endLine: 5 }),
      'Line 5'
    );
  });

  it('replaces a saved comment with the editor when that comment is being edited', () => {
    const saved = comment('saved');
    const editor = { commentId: saved.id, anchor: saved.anchor, text: saved.text };
    assert.deepEqual(getWorktreeReviewAnnotations([saved], capture, saved.anchor.path, editor), [
      { side: 'additions', lineNumber: 5, metadata: [{ kind: 'editor' }] },
    ]);
  });

  it('does not keep Pierre selection after a comment is saved', () => {
    const saved = comment('saved');
    assert.equal(getWorktreeReviewSelectedLines(capture, saved.anchor.path), null);
    assert.match(
      worktreeReviewRangeHighlightCSS([saved], capture, saved.anchor.path),
      /data-line="4"/
    );
  });

  it('highlights every row in a mixed quote, including its deletion row', () => {
    const mixed = comment('mixed');
    mixed.anchor.quote.lines = [
      { lineNumber: 1, kind: 'context', text: 'context\n' },
      { lineNumber: 2, kind: 'deletion', text: 'old\n' },
      { lineNumber: 2, kind: 'addition', text: 'new\n' },
    ];
    const css = worktreeReviewRangeHighlightCSS([mixed], capture, mixed.anchor.path);
    assert.match(css, /data-line-type="change-deletion"\]\[data-line="2"\]/);
    assert.match(css, /data-line="1"\]:not\(\[data-line-type="change-deletion"\]\)/);
    assert.match(css, /data-line="2"\]:not\(\[data-line-type="change-deletion"\]\)/);
  });

  it('attaches annotations to the side and line of the final quote row', () => {
    const saved = comment('last-deletion');
    saved.anchor.quote.lines = [
      { lineNumber: 4, kind: 'context', text: 'context\n' },
      { lineNumber: 7, kind: 'deletion', text: 'old' },
    ];
    assert.deepEqual(getWorktreeReviewAnnotations([saved], capture, saved.anchor.path), [
      {
        side: 'deletions',
        lineNumber: 7,
        metadata: [{ kind: 'comment', comment: saved }],
      },
    ]);
  });

  it('derives selected lines from the mixed editor quote, including endSide', () => {
    const saved = comment('mixed-selection');
    saved.anchor.quote.lines = [
      { lineNumber: 1, kind: 'context', text: 'context\n' },
      { lineNumber: 2, kind: 'addition', text: 'new\n' },
      { lineNumber: 2, kind: 'deletion', text: 'old' },
    ];
    assert.deepEqual(
      getWorktreeReviewSelectedLines(capture, saved.anchor.path, {
        anchor: saved.anchor,
        text: 'Draft feedback',
      }),
      { side: 'additions', start: 1, end: 2, endSide: 'deletions' }
    );
  });

  it('attaches an unsaved editor at the selected end line after saved comments', () => {
    const saved = comment('saved');
    const editor = { anchor: saved.anchor, text: 'Draft feedback' };
    const annotations = getWorktreeReviewAnnotations([saved], capture, saved.anchor.path, editor);
    assert.deepEqual(annotations[0]?.metadata, [
      { kind: 'comment', comment: saved },
      { kind: 'editor' },
    ]);
  });
});

describe('worktree review DOM range highlight', () => {
  const splitPatch =
    'diff --git a/src/example.ts b/src/example.ts\nindex 1234567..abcdef0 100644\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,4 +1,4 @@\n+X\n A\n B\n C\n-D\n';
  const unifiedPatch =
    'diff --git a/src/example.ts b/src/example.ts\nindex 1234567..abcdef0 100644\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,4 +1,4 @@\n+X\n A\n-B\n C\n D\n';

  async function renderContainer(source: string, diffStyle: 'unified' | 'split') {
    await preloadHighlighter({ langs: ['text'], themes: ['pierre-dark'] });
    const diff = parsePatchFiles(source, undefined, true)[0]?.files[0];
    assert.ok(diff);
    const renderer = new DiffHunksRenderer({
      theme: 'pierre-dark',
      diffStyle,
      disableFileHeader: true,
      overflow: 'wrap',
    });
    const result = renderer.renderDiff(diff);
    assert.ok(result);
    const html = renderer.renderFullHTML(result);
    renderer.cleanUp();
    const dom = installDom();
    dom.container.innerHTML = html;
    return dom;
  }

  function selectorsOf(css: string) {
    const brace = css.indexOf('{');
    assert.ok(brace > 0);
    return css
      .slice(0, brace)
      .split(',')
      .map(selector => selector.trim());
  }

  function quoteComment(
    id: string,
    lineNumber: number,
    kind: 'context' | 'deletion' | 'addition'
  ): WorktreeReviewComment {
    return {
      id,
      anchor: {
        capture,
        path: 'src/example.ts',
        range: {
          side: kind === 'deletion' ? 'deletions' : 'additions',
          startLine: lineNumber,
          endLine: lineNumber,
        },
        quote: {
          source: 'saved-patch',
          lines: [{ lineNumber, kind, text: 'saved source\n' }],
        },
      },
      text: 'Please review.',
    };
  }

  it('deduplicates overlapping comments into unique selectors per side and line', () => {
    const first = comment('first', 4);
    const second = comment('second', 4);
    const duplicateLine = quoteComment('third', 5, 'addition');
    const css = worktreeReviewRangeHighlightCSS(
      [first, second, duplicateLine],
      capture,
      first.anchor.path
    );
    assert.deepEqual(selectorsOf(css), [
      '[data-code][data-unified] [data-line="4"]:not([data-line-type="change-deletion"])',
      '[data-code][data-additions] [data-line="4"]:not([data-line-type="change-deletion"])',
      '[data-code][data-unified] [data-line="5"]:not([data-line-type="change-deletion"])',
      '[data-code][data-additions] [data-line="5"]:not([data-line-type="change-deletion"])',
    ]);
  });

  it('scopes a split context quote to the additions column at the new-side number', async () => {
    const dom = await renderContainer(splitPatch, 'split');
    try {
      const deletionsContext = dom.container.querySelector(
        '[data-code][data-deletions] [data-line="3"]'
      );
      assert.ok(deletionsContext);
      assert.equal(deletionsContext.getAttribute('data-line-type'), 'context');
      const css = worktreeReviewRangeHighlightCSS(
        [quoteComment('context-three', 3, 'context')],
        capture,
        'src/example.ts'
      );
      const matched = [...dom.container.querySelectorAll(selectorsOf(css).join(','))];
      assert.equal(matched.length, 1);
      const [row] = matched;
      assert.equal(row?.getAttribute('data-line'), '3');
      assert.equal(row?.closest('[data-code]')?.getAttribute('data-deletions'), null);
      assert.notEqual(row?.closest('[data-code]')?.getAttribute('data-additions'), null);
      assert.notEqual(row, deletionsContext);
    } finally {
      dom.cleanup();
    }
  });

  it('keeps a split deletion quote on the change-deletion row', async () => {
    const dom = await renderContainer(splitPatch, 'split');
    try {
      const css = worktreeReviewRangeHighlightCSS(
        [quoteComment('deletion-four', 4, 'deletion')],
        capture,
        'src/example.ts'
      );
      const matched = [...dom.container.querySelectorAll(selectorsOf(css).join(','))];
      assert.equal(matched.length, 1);
      assert.equal(matched[0]?.getAttribute('data-line-type'), 'change-deletion');
      assert.equal(matched[0]?.getAttribute('data-line'), '4');
    } finally {
      dom.cleanup();
    }
  });

  it('applies the unified arm to the real DOM without matching the colliding change-deletion row', async () => {
    const dom = await renderContainer(unifiedPatch, 'unified');
    try {
      const changeDeletion = dom.container.querySelector(
        '[data-code][data-unified] [data-line-type="change-deletion"][data-line="2"]'
      );
      assert.ok(changeDeletion);
      const contextCss = worktreeReviewRangeHighlightCSS(
        [quoteComment('unified-context-two', 2, 'context')],
        capture,
        'src/example.ts'
      );
      const contextRows = [...dom.container.querySelectorAll(selectorsOf(contextCss).join(','))];
      assert.equal(contextRows.length, 1);
      assert.equal(contextRows[0]?.getAttribute('data-line'), '2');
      assert.equal(contextRows[0]?.getAttribute('data-line-type'), 'context');
      assert.notEqual(contextRows[0], changeDeletion);
      const additionCss = worktreeReviewRangeHighlightCSS(
        [quoteComment('unified-addition-one', 1, 'addition')],
        capture,
        'src/example.ts'
      );
      const additionRows = [...dom.container.querySelectorAll(selectorsOf(additionCss).join(','))];
      assert.equal(additionRows.length, 1);
      assert.equal(additionRows[0]?.getAttribute('data-line-type'), 'change-addition');
      const deletionCss = worktreeReviewRangeHighlightCSS(
        [quoteComment('unified-deletion-two', 2, 'deletion')],
        capture,
        'src/example.ts'
      );
      const deletionRows = [...dom.container.querySelectorAll(selectorsOf(deletionCss).join(','))];
      assert.equal(deletionRows.length, 1);
      assert.equal(deletionRows[0]?.getAttribute('data-line-type'), 'change-deletion');
      assert.equal(deletionRows[0]?.getAttribute('data-line'), '2');
    } finally {
      dom.cleanup();
    }
  });
});

describe('worktree review rendered selection', () => {
  it('accepts mixed sides and reports an endpoint side when it differs', () => {
    const { root } = renderedRows([
      [1, 'context'],
      [2, 'change-deletion'],
      [2, 'change-addition'],
    ]);
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 1, end: 2 }),
      { ok: true, value: { side: 'additions', start: 1, end: 2 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, {
        side: 'additions',
        start: 1,
        end: 2,
        endSide: 'deletions',
      }),
      { ok: true, value: { side: 'additions', start: 1, end: 2, endSide: 'deletions' } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'deletions', start: 2, end: 2 }),
      {
        ok: true,
        value: { side: 'deletions', start: 2, end: 2 },
      }
    );
  });

  it('resolves each split side to its own column, including colliding line numbers', () => {
    const root = splitRoot({
      deletions: [
        [1, 'context', '1,1'],
        [2, 'context', '2,2'],
        [3, 'context', '3,3'],
        [4, 'change-deletion', '4,4'],
      ],
      additions: [
        [1, 'change-addition', '0,0'],
        [2, 'context', '1,1'],
        [3, 'context', '2,2'],
        [4, 'context', '3,3'],
      ],
    });
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'deletions', start: 4, end: 4 }),
      { ok: true, value: { side: 'deletions', start: 4, end: 4 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 1, end: 1 }),
      { ok: true, value: { side: 'additions', start: 1, end: 1 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'deletions', start: 3, end: 3 }),
      { ok: true, value: { side: 'deletions', start: 3, end: 3 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 3, end: 3 }),
      { ok: true, value: { side: 'additions', start: 3, end: 3 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 4 }),
      { ok: true, value: { side: 'additions', start: 4, end: 4 } }
    );
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'deletions', start: 1, end: 1 }),
      { ok: true, value: { side: 'deletions', start: 1, end: 1 } }
    );
  });

  it('resolves single-column split halves without requiring the other column', () => {
    const deletedOnly = splitRoot({ deletions: [[1, 'change-deletion', '0,0']] });
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(deletedOnly.dom, { side: 'deletions', start: 1, end: 1 }),
      { ok: true, value: { side: 'deletions', start: 1, end: 1 } }
    );
    assert.equal(
      validateWorktreeReviewRenderedRange(deletedOnly.dom, { side: 'additions', start: 1, end: 1 })
        .ok,
      false
    );
    const addedOnly = splitRoot({ additions: [[1, 'change-addition', '0,0']] });
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(addedOnly.dom, { side: 'additions', start: 1, end: 1 }),
      { ok: true, value: { side: 'additions', start: 1, end: 1 } }
    );
    assert.equal(
      validateWorktreeReviewRenderedRange(addedOnly.dom, { side: 'deletions', start: 1, end: 1 })
        .ok,
      false
    );
  });

  it('rejects hidden gaps, unavailable endpoints, invalid coordinates, and oversized ranges', () => {
    const { root } = renderedRows([
      [4, 'context', '0,0'],
      [9, 'context', '5,5'],
    ]);
    assert.deepEqual(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 9 }),
      {
        ok: false,
        error: 'The selection crosses hidden lines. Expand them before commenting.',
      }
    );
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 10 }).ok,
      false
    );
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 0, end: 9 }).ok,
      false
    );
    const missing = renderedRows([
      [4, 'context', '0,0'],
      [5, 'context'],
    ]);
    missing.rows[1]?.removeAttribute('data-line-index');
    assert.equal(
      validateWorktreeReviewRenderedRange(missing.root.dom, {
        side: 'additions',
        start: 4,
        end: 5,
      }).ok,
      false
    );
    const malformed = renderedRows([
      [4, 'context', '0,0'],
      [5, 'context', 'not-a-number,1'],
    ]);
    assert.equal(
      validateWorktreeReviewRenderedRange(malformed.root.dom, {
        side: 'additions',
        start: 4,
        end: 5,
      }).ok,
      false
    );
    const large = renderedRows(Array.from({ length: 101 }, (_, index) => [index + 1, 'context']));
    assert.equal(
      validateWorktreeReviewRenderedRange(large.root.dom, {
        side: 'additions',
        start: 1,
        end: 101,
      }).ok,
      false
    );
  });

  it('reuses the cached row index for repeated selections without rescanning rows', () => {
    const { root } = renderedRows(
      Array.from({ length: 40 }, (_, index) => [index + 1, 'context'] as [number, string])
    );
    const selection = { side: 'additions' as const, start: 1, end: 40 };
    assert.equal(validateWorktreeReviewRenderedRange(root.dom, selection).ok, true);
    assert.equal(root.querySelectorAllCount, 1);
    const scans = root.querySelectorAllCount;
    const attributeReads = root.attributeReadCount;
    const closestCalls = root.closestCallCount;
    assert.equal(validateWorktreeReviewRenderedRange(root.dom, selection).ok, true);
    assert.equal(root.querySelectorAllCount, scans);
    assert.equal(root.attributeReadCount, attributeReads);
    assert.equal(root.closestCallCount, closestCalls);
  });

  it('invalidates cached rows on synchronous attribute mutations', () => {
    const { root, rows } = renderedRows([
      [4, 'context', '0,0'],
      [5, 'context', '1,1'],
    ]);
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 5 }).ok,
      true
    );
    rows[1]?.setAttribute('data-line', '50');
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 5 }).ok,
      false
    );
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 50 }).ok,
      true
    );
  });

  it('invalidates cached rows when pending mutation records are delivered', async () => {
    const { root, content } = renderedRows([
      [4, 'context', '0,0'],
      [5, 'context', '1,1'],
    ]);
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 5 }).ok,
      true
    );
    const row = new TestElement('div', {
      'data-line': '6',
      'data-line-type': 'context',
      'data-line-index': '2,2',
    });
    content.append(row);
    await Promise.resolve();
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 6 }).ok,
      true
    );
  });

  it('scans directly when MutationObserver is unavailable', () => {
    const { root } = renderedRows([
      [4, 'context', '0,0'],
      [5, 'context', '1,1'],
    ]);
    root.ownerDocument.defaultView.MutationObserver = undefined;
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 5 }).ok,
      true
    );
    const scans = root.querySelectorAllCount;
    assert.equal(
      validateWorktreeReviewRenderedRange(root.dom, { side: 'additions', start: 4, end: 5 }).ok,
      true
    );
    assert.equal(root.querySelectorAllCount, scans + 1);
  });
});

describe('worktree review rendering readiness', () => {
  const patch =
    'diff --git a/src/example.ts b/src/example.ts\nindex 1234567..abcdef0 100644\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1,5 +1,5 @@\n first\n second\n third\n-old four\n-old five\n+saved source\n+saved source\n';
  const file: WorktreeFileRecord = {
    schemaVersion: 1,
    revision: capture.revision,
    path: 'src/example.ts',
    diff: { status: 'available', patch },
    content: { status: 'unavailable', reason: 'too_large' },
  };
  const diff = parsePatchFiles(patch, undefined, true)[0]?.files[0];
  assert.ok(diff);

  function createReview(
    editor: WorktreeFileReviewBindings['editor'],
    onEditorChange: WorktreeFileReviewBindings['onEditorChange']
  ) {
    const saved = comment('saved');
    const review: WorktreeFileReviewBindings = Object.freeze({
      comments: Object.freeze([saved]),
      editor,
      onEditorChange,
      onSaveEditor() {
        assert.fail('Rendering must not save comments.');
      },
      onRemoveComment() {
        assert.fail('Rendering must not remove comments.');
      },
    });
    return { saved, review };
  }

  function renderReview(
    renderStatus: 'loading' | 'ready' | 'error',
    editor: WorktreeFileReviewBindings['editor'] = null,
    onEditorChange: WorktreeFileReviewBindings['onEditorChange'] = () => {
      assert.fail('Rendering must not replace a retained editor.');
    },
    displayedFile = file
  ) {
    const { saved, review } = createReview(editor, onEditorChange);
    const emitted: WorktreeReviewDiffProps[] = [];
    const markup = renderToStaticMarkup(
      createElement(WorktreeReviewEditor, {
        file: displayedFile,
        diff,
        capture,
        review,
        renderStatus,
        children(props) {
          emitted.push(props);
          return null;
        },
      })
    );
    const props = emitted[0];
    assert.ok(props);
    assert.equal(review.editor, editor);
    assert.equal(review.disabledReason, undefined);
    assert.equal(saved.anchor.quote.lines[0]?.text, 'saved source\n');
    return { props, markup };
  }

  function mountReview(
    renderStatus: 'loading' | 'ready' | 'error',
    editor: WorktreeFileReviewBindings['editor'] = null,
    onEditorChange: WorktreeFileReviewBindings['onEditorChange'] = () => {
      assert.fail('Rendering must not replace a retained editor.');
    },
    displayedFile = file
  ) {
    const { saved, review } = createReview(editor, onEditorChange);
    const emitted: WorktreeReviewDiffProps[] = [];
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    act(() => {
      root.render(
        createElement(WorktreeReviewEditor, {
          file: displayedFile,
          diff,
          capture,
          review,
          renderStatus,
          children(props) {
            emitted.push(props);
            return null;
          },
        })
      );
    });
    const props = emitted[0];
    assert.ok(props);
    assert.equal(review.editor, editor);
    assert.equal(review.disabledReason, undefined);
    assert.equal(saved.anchor.quote.lines[0]?.text, 'saved source\n');
    return { dom, root, props };
  }

  for (const status of ['loading', 'error'] as const) {
    it(`blocks new anchors while ${status}, but retains annotations and edit/remove actions`, () => {
      const { props, markup } = renderReview(status);
      assert.equal(props.options?.enableLineSelection, false);
      assert.equal(props.options?.enableGutterUtility, false);
      assert.match(markup, /saved diff|saved diff viewer/);
      const annotation = props.lineAnnotations?.[0];
      assert.ok(annotation);
      const card = renderToStaticMarkup(props.renderAnnotation?.(annotation));
      assert.match(card, /aria-label="Comment actions"/);
      assert.doesNotMatch(card, />Edit<\/button>/);
      assert.doesNotMatch(card, />Discard<\/button>/);
      assert.doesNotMatch(card, /disabled=""/);
    });
  }

  it('enables saved-hunk comments after readiness even without full content', () => {
    const { props, markup } = renderReview('ready');
    assert.equal(props.selectedLines, null);
    assert.equal(props.options?.enableLineSelection, false);
    assert.equal(props.options?.enableGutterUtility, true);
    assert.match(props.options?.unsafeCSS ?? '', /data-line="4"/);
    assert.equal(props.options?.onLineNumberClick, undefined);
    assert.doesNotMatch(markup, /select code and choose Comment/);
    assert.doesNotMatch(markup, />Comment<\/button>/);
    assert.doesNotMatch(
      markup,
      /type="number"|inputmode="numeric"|Start line|End line|Use selected lines|role="combobox"/
    );
    assert.equal(props.options?.onLineSelected, undefined);
    assert.equal(typeof props.options?.onGutterUtilityClick, 'function');
    assert.equal(typeof props.options?.onLineSelectionStart, 'function');
    assert.equal(typeof props.options?.onLineSelectionChange, 'function');
    assert.equal(typeof props.options?.onLineSelectionEnd, 'function');
    assert.equal(typeof props.options?.onPostRender, 'function');
  });

  it('opens feedback once on native completion and quotes saved source, never rendered text', () => {
    const editors: WorktreeFileReviewBindings['editor'][] = [];
    const { props } = renderReview('ready', null, editor => editors.push(editor));
    const { root } = renderedRows([
      [4, 'change-addition'],
      [5, 'change-addition'],
    ]);
    const node = { shadowRoot: root.dom } as HTMLElement;
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    props.options?.onPostRender?.(node, instance, 'mount');
    const range: SelectedLineRange = { side: 'additions', start: 5, end: 4 };
    props.options?.onLineSelectionStart?.(range);
    props.options?.onLineSelectionChange?.(range);
    props.options?.onLineSelected?.(range);
    assert.equal(editors.length, 0);
    props.options?.onLineSelectionEnd?.(range);
    props.options?.onLineSelectionEnd?.(range);
    assert.equal(editors.length, 0);
    props.options?.onGutterUtilityClick?.(range);
    props.options?.onGutterUtilityClick?.(range);
    assert.equal(editors.length, 1);
    assert.deepEqual(editors[0]?.anchor.range, { side: 'additions', startLine: 4, endLine: 5 });
    assert.deepEqual(editors[0]?.anchor.capture, capture);
    assert.deepEqual(
      editors[0]?.anchor.quote.lines.map(line => line.text),
      ['saved source\n', 'saved source\n']
    );
    props.options?.onPostRender?.(node, instance, 'unmount');
  });

  it('deduplicates Pierre gutter completion and selection-end callbacks in one tick', () => {
    const editors: WorktreeFileReviewBindings['editor'][] = [];
    const mounted = mountReview('ready', null, editor => editors.push(editor));
    const { root } = renderedRows([
      [4, 'change-addition'],
      [5, 'change-addition'],
    ]);
    const node = { shadowRoot: root.dom } as HTMLElement;
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    try {
      mounted.props.options?.onPostRender?.(node, instance, 'mount');
      const range: SelectedLineRange = { side: 'additions', start: 4, end: 5 };
      act(() => {
        mounted.props.options?.onGutterUtilityClick?.(range);
        mounted.props.options?.onLineSelectionEnd?.(range);
      });
      assert.equal(editors.length, 1);
      assert.deepEqual(editors[0]?.anchor.range, { side: 'additions', startLine: 4, endLine: 5 });
      assert.doesNotMatch(mounted.dom.container.innerHTML, /role="alert"/);
    } finally {
      act(() => {
        mounted.props.options?.onPostRender?.(node, instance, 'unmount');
        mounted.root.unmount();
      });
      mounted.dom.cleanup();
    }
  });

  it('opens a single old line through completion without a competing line-number click handler', () => {
    const editors: WorktreeFileReviewBindings['editor'][] = [];
    const { props } = renderReview('ready', null, editor => editors.push(editor));
    const { root } = renderedRows([
      [4, 'change-deletion'],
      [5, 'change-deletion'],
    ]);
    const node = { shadowRoot: root.dom } as HTMLElement;
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    props.options?.onPostRender?.(node, instance, 'mount');
    props.options?.onLineSelectionEnd?.(null);
    assert.equal(editors.length, 0);
    assert.equal(props.options?.onLineNumberClick, undefined);
    assert.equal(props.options?.enableGutterUtility, true);
    const range: SelectedLineRange = { side: 'deletions', start: 4, end: 4 };
    props.options?.onLineSelectionEnd?.(range);
    props.options?.onLineSelectionEnd?.(range);
    assert.equal(editors.length, 0);
    props.options?.onGutterUtilityClick?.(range);
    assert.equal(editors.length, 1);
    assert.deepEqual(editors[0]?.anchor.range, { side: 'deletions', startLine: 4, endLine: 4 });
    props.options?.onPostRender?.(node, instance, 'unmount');
  });

  it('renders the unsaved editor in the annotation slot without a comment dialog', () => {
    const saved = comment('saved');
    const editor = { anchor: saved.anchor, text: 'Draft feedback' };
    const { props } = renderReview('ready', editor);
    const annotation = props.lineAnnotations?.[0];
    assert.ok(annotation);
    const card = renderToStaticMarkup(props.renderAnnotation?.(annotation));
    assert.match(card, /Draft feedback/);
    assert.match(card, /textarea/);
    assert.doesNotMatch(card, /Quoted saved lines/);
    assert.doesNotMatch(card, /role="dialog"/);
  });

  it('does not attach a text-selection comment bridge', () => {
    const editors: WorktreeFileReviewBindings['editor'][] = [];
    const { props } = renderReview('ready', null, editor => editors.push(editor));
    const first = renderedRows([
      [4, 'change-addition'],
      [5, 'change-addition'],
    ]);
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    const node = { shadowRoot: first.root.dom } as HTMLElement;
    props.options?.onPostRender?.(node, instance, 'mount');
    assert.equal(first.root.events.size, 0);
    assert.equal(first.root.documentEvents.size, 0);
    props.options?.onLineSelectionEnd?.({ side: 'additions', start: 4, end: 5 });
    assert.equal(editors.length, 0);
    props.options?.onPostRender?.(node, instance, 'unmount');
  });

  it('does not open an anchor when the saved file revision no longer matches the capture', () => {
    const editors: WorktreeFileReviewBindings['editor'][] = [];
    const { props } = renderReview('ready', null, editor => editors.push(editor), {
      ...file,
      revision: capture.revision + 1,
    });
    const { root } = renderedRows([
      [4, 'change-addition'],
      [5, 'change-addition'],
    ]);
    const node = { shadowRoot: root.dom } as HTMLElement;
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    props.options?.onPostRender?.(node, instance, 'mount');
    props.options?.onLineSelectionEnd?.({ side: 'additions', start: 4, end: 5 });
    assert.equal(editors.length, 0);
    props.options?.onPostRender?.(node, instance, 'unmount');
  });

  it('never replaces pending feedback or creates anchors for binary files', () => {
    const saved = comment('pending');
    const editor = { anchor: saved.anchor, text: 'Keep this feedback' };
    const retained = renderReview('ready', editor);
    const { root } = renderedRows([
      [4, 'change-addition'],
      [5, 'change-addition'],
    ]);
    const node = { shadowRoot: root.dom } as HTMLElement;
    const instance = {} as import('@pierre/diffs').FileDiff<WorktreeReviewAnnotationItem[]>;
    retained.props.options?.onPostRender?.(node, instance, 'mount');
    retained.props.options?.onLineSelectionEnd?.({ side: 'additions', start: 4, end: 5 });
    assert.equal(editor.text, 'Keep this feedback');
    assert.equal(root.documentEvents.size, 0);
    retained.props.options?.onPostRender?.(node, instance, 'unmount');
    const binary = renderReview('ready', editor, undefined, {
      ...file,
      content: { status: 'unavailable', reason: 'binary' },
    });
    assert.equal(binary.props.options?.enableLineSelection, false);
    assert.match(binary.markup, /Binary files/);
    assert.doesNotMatch(binary.markup, /Continue comment/);
  });

  it('keeps an older editor reachable with its exact quote after rendering fails', () => {
    const saved = comment('old');
    saved.anchor.capture = { ...capture, revision: capture.revision - 1 };
    const editor = Object.freeze({ anchor: saved.anchor, text: 'Unsaved feedback' });
    const { props, markup } = renderReview('error', editor);
    assert.equal(props.options?.enableLineSelection, false);
    assert.doesNotMatch(markup, /Continue comment/);
    assert.equal(editor.anchor.capture.revision, capture.revision - 1);
    assert.equal(editor.text, 'Unsaved feedback');
  });

  it('does not discard an unsaved editor while a newer capture is still loading', () => {
    const editors: Array<WorktreeFileReviewBindings['editor']> = [];
    const staleCapture = {
      ...capture,
      revision: capture.revision - 1,
      capturedAt: '2026-09-01T09:00:00Z',
    };
    const saved = comment('open');
    saved.anchor.capture = staleCapture;
    const editor = { anchor: saved.anchor, text: 'Keep this feedback' };
    const mounted = mountReview('loading', editor, next => editors.push(next));
    assert.deepEqual(editors, []);
    act(() => mounted.root.unmount());
    mounted.dom.cleanup();
  });

  it('does not replace comments from another source chat when this file is ready', () => {
    const replaced: Array<readonly WorktreeReviewComment[]> = [];
    const own = comment('own');
    const other = comment('other');
    other.anchor.capture = { ...capture, sourceCloudAgentSessionId: 'workspace_other' };
    const review: WorktreeFileReviewBindings = Object.freeze({
      comments: Object.freeze([own, other]),
      editor: null,
      onEditorChange() {
        assert.fail('Ready rebase must not change the editor.');
      },
      onSaveEditor() {
        assert.fail('Ready rebase must not save comments.');
      },
      onRemoveComment() {
        assert.fail('Ready rebase must not remove comments.');
      },
      onReplacePathComments(_path, comments) {
        replaced.push(comments);
      },
    });
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    act(() => {
      root.render(
        createElement(WorktreeReviewEditor, {
          file,
          diff,
          capture,
          review,
          renderStatus: 'ready',
          children() {
            return null;
          },
        })
      );
    });
    assert.deepEqual(replaced, []);
    act(() => root.unmount());
    dom.cleanup();
  });

  it('does not drop comments when the highlighter fails', () => {
    const replaced: Array<readonly WorktreeReviewComment[]> = [];
    const stale = comment('stale');
    stale.anchor.capture = { ...capture, revision: capture.revision - 1 };
    const review: WorktreeFileReviewBindings = Object.freeze({
      comments: Object.freeze([stale]),
      editor: null,
      onEditorChange() {
        assert.fail('Highlighter failure must not change the editor.');
      },
      onSaveEditor() {
        assert.fail('Highlighter failure must not save comments.');
      },
      onRemoveComment() {
        assert.fail('Highlighter failure must not remove comments.');
      },
      onReplacePathComments(_path, comments) {
        replaced.push(comments);
      },
    });
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    act(() => {
      root.render(
        createElement(WorktreeReviewEditor, {
          file,
          diff,
          capture,
          review,
          renderStatus: 'error',
          children() {
            return null;
          },
        })
      );
    });
    assert.deepEqual(replaced, []);
    act(() => root.unmount());
    dom.cleanup();
  });

  it('keeps a stale comment at its original capture when its quote cannot be rebased', () => {
    const replaced: Array<readonly WorktreeReviewComment[]> = [];
    const stale = comment('stale-quote');
    stale.anchor.capture = { ...capture, revision: capture.revision - 1 };
    stale.anchor.quote.lines = stale.anchor.quote.lines.map(line => ({
      ...line,
      text: 'missing from the new capture\n',
    }));
    const review: WorktreeFileReviewBindings = Object.freeze({
      comments: Object.freeze([stale]),
      editor: null,
      onEditorChange() {
        assert.fail('Rebasing comments must not change the editor.');
      },
      onSaveEditor() {
        assert.fail('Rebasing comments must not save comments.');
      },
      onRemoveComment() {
        assert.fail('Rebasing comments must not remove comments.');
      },
      onReplacePathComments(_path, comments) {
        replaced.push(comments);
      },
    });
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    act(() => {
      root.render(
        createElement(WorktreeReviewEditor, {
          file,
          diff,
          capture,
          review,
          renderStatus: 'ready',
          children() {
            return null;
          },
        })
      );
    });
    assert.deepEqual(replaced, []);
    assert.equal(stale.anchor.capture.revision, capture.revision - 1);
    act(() => root.unmount());
    dom.cleanup();
  });

  it('keeps an editor whose quote cannot be rebased onto the current capture', () => {
    const editors: Array<WorktreeFileReviewBindings['editor']> = [];
    const stale = comment('stale-editor');
    stale.anchor.capture = { ...capture, revision: capture.revision - 1 };
    stale.anchor.quote.lines = stale.anchor.quote.lines.map(line => ({
      ...line,
      text: 'missing from the new capture\n',
    }));
    const editor = { anchor: stale.anchor, text: 'Unsaved feedback' };
    const mounted = mountReview('ready', editor, next => editors.push(next));
    assert.deepEqual(editors, []);
    assert.equal(editor.text, 'Unsaved feedback');
    assert.equal(
      mounted.props.lineAnnotations?.some(annotation =>
        annotation.metadata.some(item => item.kind === 'editor')
      ),
      false
    );
    act(() => mounted.root.unmount());
    mounted.dom.cleanup();
  });
});
