/* eslint-disable eslint/max-lines, no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion, typescript/unbound-method -- the probe is page-side source; running that exact string against a test DOM is the point */
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  MAX_HIDDEN_TEXT_NODES,
  createIsolatedWorldCache,
  hiddenTextProbeExpression,
  invalidateIsolatedWorldCache,
  readFrameHiddenText,
} from './browser-agent-probes';

/*
 * The hidden-text probe is page-side source: it runs in the tab's isolated
 * world. These tests execute it against a jsdom document, next to the probe it
 * replaced, which checked every text node and returned every hidden text. The
 * new probe checks only the names the snapshot prints, so on every one of
 * those names both must give the same answer.
 */
const UNSCOPED_HIDDEN_TEXT_PROBE = `(() => {
  var HIDDEN = [];
  var seen = typeof Set === 'function' ? new Set() : null;
  var collapse = function (value) { return String(value == null ? '' : value).replace(/\\s+/g, ' ').trim(); };
  var add = function (value) { var text = collapse(value); if (text === '') { return; } if (seen !== null) { if (seen.has(text)) { return; } seen.add(text); } HIDDEN.push(text); };
  var colorEqualsBackground = function (element) {
    var own = getComputedStyle(element);
    var color = own.color;
    var node = element;
    while (node !== null && node.nodeType === 1) {
      var style = getComputedStyle(node);
      var background = style.backgroundColor;
      var transparent = background === '' || background === 'transparent' || /rgba\\(\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*\\d+\\s*,\\s*0\\s*\\)/.test(background);
      if (!transparent) { return color === background; }
      node = node.parentElement;
    }
    return false;
  };
  var isHiddenElement = function (element) {
    if (element.closest('[aria-hidden="true"]') !== null) { return true; }
    var style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') { return true; }
    var rects = element.getClientRects();
    if (rects.length === 0) { return true; }
    var rect = rects[0];
    if (rect.width === 0 || rect.height === 0) { return true; }
    var doc = document.documentElement;
    var scrollHeight = Math.max(doc ? doc.scrollHeight : 0, window.innerHeight || 0);
    var scrollWidth = Math.max(doc ? doc.scrollWidth : 0, window.innerWidth || 0);
    var left = rect.left + (window.scrollX || 0);
    var top = rect.top + (window.scrollY || 0);
    if (left + rect.width < 0 || top + rect.height < 0) { return true; }
    if (left > scrollWidth || top > scrollHeight) { return true; }
    return colorEqualsBackground(element);
  };
  var root = document.body || document.documentElement;
  if (root === null) { return JSON.stringify({ hidden: [] }); }
  if (isHiddenElement(root)) { add(root.textContent); return JSON.stringify({ hidden: HIDDEN }); }
  var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  var node = walker.nextNode();
  while (node !== null) {
    var parent = node.parentElement;
    if (parent !== null && collapse(node.data) !== '' && isHiddenElement(parent)) { add(node.data); }
    node = walker.nextNode();
  }
  return JSON.stringify({ hidden: HIDDEN });
})()`;

interface ProbePage {
  readonly document: Document;
  /** Every distinct collapsed text in the page: the names a snapshot of it could print. */
  readonly texts: readonly string[];
  /** Runs one probe expression in the page; returns its hidden texts and the work it did. */
  readonly run: (expression: string) => {
    /** The probe's own answer, as the string the debugger returns. */
    readonly answer: string;
    readonly ariaHiddenAttributeReads: number;
    readonly closestCalls: number;
    readonly getComputedStyleCalls: number;
    readonly hidden: ReadonlySet<string>;
    readonly viewportReads: number;
    readonly viewportReadsByKey: Readonly<Record<string, number>>;
    readonly whitespaceReplacements: number;
  };
  readonly elementCount: number;
}

interface ProbePageOptions {
  /** Builds what markup cannot, such as a shadow root. */
  readonly setup?: (document: Document) => void;
  readonly htmlAttributes?: Readonly<Record<string, string>>;
  readonly scroll?: { readonly scrollX: number; readonly scrollY: number };
}

/**
 * A jsdom page for the probe. The page has no layout, so an element's
 * `data-rect="left,top,width,height"` (or `none`) stands in for its client
 * rect; any other element gets a visible 100×20 box.
 */
const probePage = (
  html: string,
  bodyAttributes: Readonly<Record<string, string>> = {},
  options: ProbePageOptions = {}
): ProbePage => {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  const { window } = dom;
  const { document } = window;

  for (const [name, value] of Object.entries(options.htmlAttributes ?? {})) {
    document.documentElement.setAttribute(name, value);
  }

  for (const [name, value] of Object.entries(bodyAttributes)) {
    document.body.setAttribute(name, value);
  }

  options.setup?.(document);

  const { scroll } = options;

  if (scroll !== undefined) {
    Object.defineProperty(window, 'scrollX', { configurable: true, get: () => scroll.scrollX });
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scroll.scrollY });
  }

  const rectList = (
    rects: readonly {
      readonly height: number;
      readonly left: number;
      readonly top: number;
      readonly width: number;
    }[]
  ): DOMRectList => {
    const list: Record<number | 'item' | 'length', unknown> = {
      item: (index: number) => rects[index] ?? null,
      length: rects.length,
    };

    rects.forEach((rect, index) => {
      list[index] = rect;
    });

    return list as unknown as DOMRectList;
  };

  vi.spyOn(window.Element.prototype, 'getClientRects').mockImplementation(function getClientRects(
    this: Element
  ) {
    const spec = this instanceof window.HTMLElement ? this.dataset['rect'] : undefined;

    if (spec === 'none') {
      return rectList([]);
    }

    const [left = 10, top = 10, width = 100, height = 20] = (spec ?? '').split(',').map(Number);

    return rectList([{ height, left, top, width }]);
  });

  const texts = new Set<string>();
  const walker = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT);

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node.textContent ?? '').replaceAll(/\s+/gu, ' ').trim();

    if (text !== '') {
      texts.add(text);
    }
  }

  let ariaHiddenAttributeReads = 0;
  let closestCalls = 0;
  let viewportReads = 0;
  const viewportReadsByKey = new Map<string, number>();
  const originalGetAttribute = window.Element.prototype.getAttribute;
  const originalClosest = window.Element.prototype.closest;

  vi.spyOn(window.Element.prototype, 'getAttribute').mockImplementation(function getAttribute(
    this: Element,
    name: string
  ) {
    if (name === 'aria-hidden') {
      ariaHiddenAttributeReads += 1;
    }

    return originalGetAttribute.call(this, name);
  });
  vi.spyOn(window.Element.prototype, 'closest').mockImplementation(function closest(
    this: Element,
    selector: string
  ) {
    closestCalls += 1;

    return originalClosest.call(this, selector);
  });

  const instrumentGetter = (target: object, key: string): void => {
    let owner: object | null = target;
    let descriptor: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(target, key);

    while (owner !== null && descriptor === undefined) {
      descriptor = Object.getOwnPropertyDescriptor(owner, key);
      owner = Object.getPrototypeOf(owner) as object | null;
    }

    if (descriptor === undefined) {
      return;
    }

    const getter = descriptor.get;

    if (getter === undefined) {
      return;
    }

    Object.defineProperty(target, key, {
      configurable: true,
      enumerable: descriptor.enumerable ?? false,
      get(this: object) {
        viewportReads += 1;
        viewportReadsByKey.set(key, (viewportReadsByKey.get(key) ?? 0) + 1);

        return getter.call(this) as unknown;
      },
    });
  };

  for (const key of ['scrollHeight', 'scrollWidth']) {
    instrumentGetter(document.documentElement, key);
  }

  for (const key of ['innerHeight', 'innerWidth', 'scrollX', 'scrollY']) {
    instrumentGetter(window, key);
  }

  return {
    document,
    elementCount: document.querySelectorAll('*').length,
    run: expression => {
      let getComputedStyleCalls = 0;
      let whitespaceReplacements = 0;
      const countingGetComputedStyle = (element: Element): CSSStyleDeclaration => {
        getComputedStyleCalls += 1;

        return window.getComputedStyle(element);
      };
      const evaluate = new Function(
        'document',
        'window',
        'getComputedStyle',
        'NodeFilter',
        `return ${expression};`
      );
      const originalReplace = String.prototype.replace;
      const replaceSpy = vi.spyOn(String.prototype, 'replace').mockImplementation(function replace(
        this: string,
        search: string | RegExp,
        replacement: string
      ) {
        if (search instanceof RegExp && String(search) === String.raw`/\s+/g`) {
          whitespaceReplacements += 1;
        }

        return (
          originalReplace as (this: string, search: string | RegExp, replacement: string) => string
        ).call(this, search, replacement);
      } as typeof String.prototype.replace);

      ariaHiddenAttributeReads = 0;
      closestCalls = 0;
      viewportReads = 0;
      viewportReadsByKey.clear();

      let answer = '';

      try {
        answer = String(evaluate(document, window, countingGetComputedStyle, window.NodeFilter));
      } finally {
        replaceSpy.mockRestore();
      }

      const payload = JSON.parse(answer) as { hidden: string[] };

      return {
        answer,
        ariaHiddenAttributeReads,
        closestCalls,
        getComputedStyleCalls,
        hidden: new Set(payload.hidden),
        viewportReads,
        viewportReadsByKey: Object.fromEntries(viewportReadsByKey),
        whitespaceReplacements,
      };
    },
    texts: [...texts],
  };
};

/** Runs both probes and checks the scoped one answers every candidate as the unscoped one does. */
const expectAgreement = (page: ProbePage, candidates: readonly string[]): ReadonlySet<string> => {
  const unscoped = page.run(UNSCOPED_HIDDEN_TEXT_PROBE).hidden;
  const scoped = page.run(hiddenTextProbeExpression(candidates)).hidden;

  expect(candidates.filter(candidate => scoped.has(candidate))).toStrictEqual(
    candidates.filter(candidate => unscoped.has(candidate))
  );
  expect([...scoped].every(text => candidates.includes(text))).toBe(true);

  return scoped;
};

const HIDDEN_FIXTURE = `
<h1>Heading text</h1>
<p>Visible line</p>
<p style="display: none">Display none text</p>
<p style="visibility: hidden">Visibility hidden text</p>
<p style="opacity: 0">Opacity zero text</p>
<div aria-hidden="true"><span>Aria hidden child</span></div>
<p data-rect="none">No box text</p>
<p data-rect="10,10,0,20">Zero width text</p>
<p data-rect="-5000,10,100,20">Offscreen left text</p>
<p data-rect="10,-5000,100,20">Offscreen top text</p>
<p data-rect="5000,10,100,20">Past the right edge text</p>
<p style="color: rgb(255, 255, 255); background-color: rgb(255, 255, 255)">Same as own background</p>
<div style="background-color: rgb(10, 20, 30)"><div style="background-color: rgba(0, 0, 0, 0)"><span style="color: rgb(10, 20, 30)">Same as ancestor background</span></div></div>
<div style="background-color: rgb(10, 20, 30)"><span style="color: rgb(11, 20, 30)">Near ancestor background</span></div>
<div style="background-color: rgb(10, 20, 30)"><span style="color: rgb(10, 20, 30)">Shared parent one</span> <b style="color: rgb(10, 20, 30)">Shared parent two</b></div>
<p>Duplicated text</p><p style="display: none">Duplicated text</p>
<p style="display: none">Hidden first copy</p><p>Hidden first copy</p>
<button>Shown button</button><button style="opacity: 0">Ghost button</button>
<p>  Spaced
   out   text </p>
`;

const rowsPage = (cells: string): ProbePage =>
  probePage(
    [...Array.from({ length: 50 }).keys()]
      .map(
        index => `<div><section><p><span>Row ${String(index)}</span>${cells}</p></section></div>`
      )
      .join('')
  );

/** Gives each named element of the page an open shadow root with this markup. */
const attachShadows = (document: Document, shadows: Readonly<Record<string, string>>): void => {
  for (const [name, html] of Object.entries(shadows)) {
    for (const host of document.querySelectorAll(name)) {
      host.attachShadow({ mode: 'open' }).innerHTML = html;
    }
  }
};

describe('hidden text outside the light text nodes', () => {
  it('finds text a component hides in its open shadow root, or whose host is hidden', () => {
    const page = probePage(
      '<x-card></x-card><x-gone style="opacity: 0"></x-gone><x-slot><i>Slotted text</i></x-slot>',
      {},
      {
        setup: document => {
          attachShadows(document, {
            'x-card':
              '<p style="display: none">Shadow secret</p><p>Shadow shown</p><x-inner></x-inner>',
            'x-gone': '<p>Hidden host text</p>',
            'x-slot': '<div aria-hidden="true"><slot></slot></div>',
          });
        },
      }
    );

    expect(
      page.run(
        hiddenTextProbeExpression([
          'Shadow secret',
          'Shadow shown',
          'Hidden host text',
          'Slotted text',
        ])
      ).hidden
    ).toStrictEqual(new Set(['Shadow secret', 'Hidden host text', 'Slotted text']));
  });

  it('reads the closed shadow roots the debugger handed to its world', () => {
    const roots = new WeakMap<Element, ShadowRoot>();
    const page = probePage(
      '<x-card>Slotted text</x-card>',
      {},
      {
        setup: document => {
          for (const host of document.querySelectorAll('x-card')) {
            const root = host.attachShadow({ mode: 'closed' });

            root.innerHTML =
              '<p style="display: none">Closed secret</p><p>Closed shown</p><div aria-hidden="true"><slot></slot></div>';
            roots.set(host, root);
          }
        },
      }
    );

    vi.stubGlobal('__kiloClosedRoots', roots);
    const { hidden } = page.run(
      hiddenTextProbeExpression(['Closed secret', 'Closed shown', 'Slotted text'])
    );
    vi.unstubAllGlobals();

    expect(hidden).toStrictEqual(new Set(['Closed secret', 'Slotted text']));
  });

  it('finds the names of hidden elements, and keeps a name a visible element shares', () => {
    const page = probePage(
      '<button style="opacity: 0" aria-label="Ghost  label"></button>' +
        '<img style="visibility: hidden" alt="Ghost image">' +
        '<input data-rect="none" placeholder="Ghost field">' +
        '<a aria-hidden="true" title="Ghost title"></a>' +
        '<button style="display: none" aria-label="Close"></button>' +
        '<button aria-label="Close"></button><button aria-label="Shown label"></button>'
    );

    expect(
      page.run(
        hiddenTextProbeExpression([
          'Ghost label',
          'Ghost image',
          'Ghost field',
          'Ghost title',
          'Close',
          'Shown label',
        ])
      ).hidden
    ).toStrictEqual(new Set(['Ghost label', 'Ghost image', 'Ghost field', 'Ghost title']));
  });
});

describe('candidate-scoped hidden text probe', () => {
  it('agrees with the unscoped probe on every text of a page with each kind of hidden text', () => {
    const page = probePage(HIDDEN_FIXTURE);
    const hidden = expectAgreement(page, [...page.texts, 'Not on the page']);

    expect([...hidden].toSorted()).toStrictEqual(
      [
        'Aria hidden child',
        'Display none text',
        'Duplicated text',
        'Ghost button',
        'Hidden first copy',
        'No box text',
        'Offscreen left text',
        'Offscreen top text',
        'Opacity zero text',
        'Past the right edge text',
        'Same as ancestor background',
        'Same as own background',
        'Shared parent one',
        'Shared parent two',
        'Visibility hidden text',
        'Zero width text',
      ].toSorted()
    );
  });

  it('agrees with the unscoped probe on a subset of the texts', () => {
    const page = probePage(HIDDEN_FIXTURE);

    expect([
      ...expectAgreement(page, [
        'Visible line',
        'Duplicated text',
        'Spaced out text',
        'Ghost button',
      ]),
    ]).toStrictEqual(['Duplicated text', 'Ghost button']);
  });

  it('agrees with the unscoped probe when the whole body is hidden', () => {
    const page = probePage('<p>Only</p>', { 'aria-hidden': 'true' });

    expect([...expectAgreement(page, ['Only', 'Elsewhere'])]).toStrictEqual(['Only']);
  });

  it('reads no style but the body’s for a page whose text the snapshot does not print', () => {
    const page = rowsPage('');

    // The body is still checked: a hidden body hides its whole text at once.
    expect(
      page.run(hiddenTextProbeExpression(['Not on the page'])).getComputedStyleCalls
    ).toBeLessThanOrEqual(2);
  });

  it('reads each element’s style at most once, however many printed texts share it', () => {
    const page = rowsPage('<b>cell</b><i>cell</i>');

    // The unscoped probe read every text's parent and then its whole ancestor chain again for each text node.
    expect(
      page.run(hiddenTextProbeExpression(page.texts)).getComputedStyleCalls
    ).toBeLessThanOrEqual(page.elementCount);
  });

  it('agrees on case-sensitive and nested aria-hidden attributes', () => {
    const page = probePage(`
      <p aria-hidden="false">False attribute</p>
      <p aria-hidden="TRUE">Uppercase attribute</p>
      <div aria-hidden="true"><section><p aria-hidden="false">Nested false</p></section></div>
      <div aria-hidden="true"><div><span>Deep hidden</span></div></div>
    `);
    const hidden = expectAgreement(page, [...page.texts, 'Missing']);

    expect([...hidden].toSorted()).toStrictEqual(['Deep hidden', 'Nested false']);
  });

  it('inspects each ancestor for aria-hidden at most once with no closest() calls', () => {
    const page = rowsPage('<b>cell</b>');
    const result = page.run(hiddenTextProbeExpression(page.texts));

    expect(result.closestCalls).toBe(0);
    expect(result.ariaHiddenAttributeReads).toBeLessThanOrEqual(page.elementCount);
  });

  it('reads viewport and document scroll bounds at most once per probe', () => {
    const page = rowsPage('<b>cell</b>');
    const result = page.run(hiddenTextProbeExpression(page.texts));

    expect(result.viewportReads).toBeGreaterThan(0);
    expect(result.viewportReads).toBeLessThanOrEqual(6);
    expect(Math.max(...Object.values(result.viewportReadsByKey))).toBeLessThanOrEqual(1);

    const hiddenBody = probePage('<p>Only</p>', { 'aria-hidden': 'true' });

    expect(hiddenBody.run(hiddenTextProbeExpression(['Only'])).viewportReads).toBe(0);
  });

  it('agrees when the document element is aria-hidden or the viewport is scrolled', () => {
    const rootHidden = probePage(
      '<p>Root hidden</p>',
      {},
      { htmlAttributes: { 'aria-hidden': 'true' } }
    );

    expect([...expectAgreement(rootHidden, rootHidden.texts)]).toStrictEqual(['Root hidden']);

    const scrolled = probePage(
      '<p data-rect="-150,10,100,20">Scrolled into view</p><p data-rect="-301,10,100,20">Still offscreen</p>',
      {},
      { scroll: { scrollX: 200, scrollY: 0 } }
    );

    expect([...expectAgreement(scrolled, scrolled.texts)]).toStrictEqual(['Still offscreen']);
  });

  it('does not run whitespace-collapsing replacements on trivial text nodes', () => {
    const page = probePage('<p>Alpha</p> <p>Beta</p><p style="display: none">Gamma</p>');
    const result = page.run(hiddenTextProbeExpression(['Alpha', 'Beta', 'Gamma']));

    expect([...result.hidden]).toStrictEqual(['Gamma']);
    expect(result.whitespaceReplacements).toBe(0);
  });

  it('skips text inside non-rendered element subtrees', () => {
    const page = probePage(`
      <script style="display: none">Script secret</script>
      <style style="display: none">Style secret</style>
      <noscript style="display: none">Noscript secret</noscript>
      <template style="display: none"><p>Template secret</p></template>
      <p style="display: none">Rendered hidden</p>
    `);
    const result = page.run(
      hiddenTextProbeExpression([
        'Script secret',
        'Style secret',
        'Noscript secret',
        'Template secret',
        'Rendered hidden',
      ])
    );

    expect([...result.hidden]).toStrictEqual(['Rendered hidden']);
    expect(result.getComputedStyleCalls).toBeLessThanOrEqual(3);
  });

  it('fails closed and reports unresolved candidates when the text-node scan cap is reached', () => {
    const filler = `<i>${'x'.repeat(11)}</i>`.repeat(MAX_HIDDEN_TEXT_NODES);
    const page = probePage(`${filler}<p style="display: none">Late hidden</p>`);
    const result = page.run(hiddenTextProbeExpression(['Late hidden', 'Absent name']));

    expect([...result.hidden].toSorted()).toStrictEqual(['Absent name', 'Late hidden']);
    expect(JSON.parse(result.answer)).toMatchObject({ truncated: true });

    const early = probePage(
      `<p style="display: none">Early hidden</p>${'<i>xxxxxxxxxxx</i>'.repeat(MAX_HIDDEN_TEXT_NODES)}`
    );
    const found = early.run(hiddenTextProbeExpression(['Early hidden']));

    expect([...found.hidden]).toStrictEqual(['Early hidden']);
    // The scan had its answer before the cap, so nothing was left out unchecked.
    expect(JSON.parse(found.answer)).toMatchObject({ truncated: false });
  });

  it('does not count short or whitespace-only text nodes toward the scan cap', () => {
    const page = probePage(
      `${'<i>x</i>'.repeat(MAX_HIDDEN_TEXT_NODES + 1)}<p style="display: none">Late hidden</p>`
    );
    const result = page.run(hiddenTextProbeExpression(['Late hidden', 'Absent name']));

    expect([...result.hidden]).toStrictEqual(['Late hidden']);
  });

  it('does not report a visibility-visible descendant of a hidden body as hidden', () => {
    const page = probePage('<p style="visibility: visible">Visible child</p>', {
      style: 'visibility: hidden',
    });
    const result = page.run(hiddenTextProbeExpression(['Visible child']));

    expect([...result.hidden]).toStrictEqual([]);
  });

  it('reports text hidden by root opacity or root box clipping', () => {
    const bodyOpacity = probePage('<p>Body opacity</p>', { style: 'opacity: 0' });

    expect([...bodyOpacity.run(hiddenTextProbeExpression(['Body opacity'])).hidden]).toStrictEqual([
      'Body opacity',
    ]);

    const rootOpacity = probePage(
      '<p>Root opacity</p>',
      {},
      { htmlAttributes: { style: 'opacity: 0' } }
    );

    expect([...rootOpacity.run(hiddenTextProbeExpression(['Root opacity'])).hidden]).toStrictEqual([
      'Root opacity',
    ]);

    const clippedBody = probePage('<p>Clipped body</p>', { 'data-rect': 'none' });

    expect([...clippedBody.run(hiddenTextProbeExpression(['Clipped body'])).hidden]).toStrictEqual([
      'Clipped body',
    ]);
  });

  it('reports text under an opacity-zero ancestor as hidden', () => {
    const page = probePage('<div style="opacity: 0"><span>Nested opacity</span></div>');

    expect([...page.run(hiddenTextProbeExpression(['Nested opacity'])).hidden]).toStrictEqual([
      'Nested opacity',
    ]);
  });

  it('bounds normalization of oversized and whitespace-only text nodes without replacements', () => {
    const page = probePage(
      `<p style="display: none">${'A'.repeat(200_000)}</p><p style="display: none">${' '.repeat(200_000)}</p><p style="display: none">Short</p>`
    );
    const result = page.run(hiddenTextProbeExpression(['Short', 'Absent']));

    expect([...result.hidden]).toStrictEqual(['Short']);
    expect(result.whitespaceReplacements).toBe(0);
  });

  it('stops after every non-empty candidate is found', () => {
    const page = probePage(
      `<p style="display: none">First</p><p style="display: none">Second</p>${'<i>later</i>'.repeat(20)}`
    );
    const result = page.run(hiddenTextProbeExpression(['First', '']));

    expect([...result.hidden]).toStrictEqual(['First']);
    expect(result.getComputedStyleCalls).toBeLessThanOrEqual(3);
  });
});

/** The debugger's answers for a page whose document holds one closed shadow root; `keepRoot` runs when the probe's world gets it. */
const closedRootSend =
  (page: ProbePage, keepRoot: () => void, hasRoot: () => boolean = () => true) =>
  (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    switch (method) {
      case 'DOM.describeNode': {
        const shadowRoots =
          hasRoot() && params['objectId'] === 'document-1'
            ? [{ backendNodeId: 4, shadowRootType: 'closed' }]
            : [];

        return Promise.resolve({ node: { shadowRoots } });
      }
      case 'DOM.resolveNode': {
        return Promise.resolve({ object: { objectId: 'root-4' } });
      }
      case 'Page.createIsolatedWorld': {
        return Promise.resolve({ executionContextId: 9 });
      }
      case 'Runtime.callFunctionOn': {
        keepRoot();

        return Promise.resolve({});
      }
      case 'Runtime.evaluate': {
        const result =
          params['objectGroup'] === undefined
            ? { value: page.run(String(params['expression'])).answer }
            : { objectId: 'document-1' };

        return Promise.resolve({ result });
      }
      default: {
        return Promise.resolve({});
      }
    }
  };

/** Records debugger calls for a page whose document holds no closed shadow roots. */
const noClosedRootsSend =
  (page: ProbePage, sends: string[]) =>
  (method: string, params: Record<string, unknown> = {}) => {
    sends.push(method);

    switch (method) {
      case 'DOM.describeNode': {
        return Promise.resolve({ node: {} });
      }
      case 'Page.createIsolatedWorld': {
        return Promise.resolve({ executionContextId: 9 });
      }
      case 'Runtime.evaluate': {
        return Promise.resolve({
          result:
            params['objectGroup'] === undefined
              ? { value: page.run(String(params['expression'])).answer }
              : { objectId: 'document-1' },
        });
      }
      default: {
        return Promise.resolve({});
      }
    }
  };

const closedRootDiscoveryCalls = (sends: readonly string[]): number =>
  sends.filter(method =>
    ['DOM.describeNode', 'DOM.resolveNode', 'Runtime.callFunctionOn'].includes(method)
  ).length;

type TestSend = (
  method: string,
  params?: Record<string, unknown>
) => Promise<Record<string, unknown>>;

/** Pauses the first `DOM.describeNode` until `gate` resolves, then delegates normally. */
const pauseFirstDescribeNode = (
  rawSend: TestSend,
  started: PromiseWithResolvers<void>,
  gate: PromiseWithResolvers<void>
): TestSend => {
  let pending = true;

  return async (method, params = {}) => {
    if (method === 'DOM.describeNode' && pending) {
      pending = false;
      started.resolve();
      await gate.promise;
    }

    return rawSend(method, params);
  };
};

/** Rejects the first `DOM.resolveNode` with `error`, then delegates normally. */
const failFirstResolveNode = (rawSend: TestSend, error: Error): TestSend => {
  let pending = true;

  return (method, params = {}) => {
    if (method === 'DOM.resolveNode' && pending) {
      pending = false;
      return Promise.reject(error);
    }

    return rawSend(method, params);
  };
};

describe('reading a frame’s hidden text', () => {
  it('hides light text that a closed shadow root shows inside a hidden wrapper', async () => {
    const roots = new WeakMap<Element, ShadowRoot>();
    const page = probePage(
      '<x-card>Slotted text</x-card><p>Shown text</p>',
      {},
      {
        setup: document => {
          for (const host of document.querySelectorAll('x-card')) {
            const root = host.attachShadow({ mode: 'closed' });

            root.innerHTML =
              '<p style="display: none">Closed secret</p><div aria-hidden="true"><slot></slot></div>';
            roots.set(host, root);
          }
        },
      }
    );
    const send = closedRootSend(page, () => {
      vi.stubGlobal('__kiloClosedRoots', roots);
    });

    try {
      // The page's own tree shows the slotted text under a visible host, so the first answer calls it visible.
      await expect(
        readFrameHiddenText({ send }, 'main', ['Slotted text', 'Shown text', 'Closed secret'])
      ).resolves.toStrictEqual(new Set(['Slotted text', 'Closed secret']));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('finds hidden text a built-in shadow-hostable element keeps in its closed root', async () => {
    const roots = new WeakMap<Element, ShadowRoot>();
    const page = probePage(
      '<div id="host">Visible</div>',
      {},
      {
        setup: document => {
          for (const host of document.querySelectorAll('#host')) {
            const root = host.attachShadow({ mode: 'closed' });

            root.innerHTML = '<p style="display: none">Visible</p>';
            roots.set(host, root);
          }
        },
      }
    );
    const send = closedRootSend(page, () => {
      vi.stubGlobal('__kiloClosedRoots', roots);
    });

    try {
      await expect(readFrameHiddenText({ send }, 'main', ['Visible'])).resolves.toStrictEqual(
        new Set(['Visible'])
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('skips closed-root discovery when the candidate scan truncated', async () => {
    const page = probePage(`${'<i>xxxxxxxxxxx</i>'.repeat(MAX_HIDDEN_TEXT_NODES)}<p>Visible</p>`);
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);

    await expect(readFrameHiddenText({ send }, 'main', ['Absent'])).resolves.toStrictEqual(
      new Set(['Absent'])
    );
    expect(closedRootDiscoveryCalls(sends)).toBe(0);
    expect(sends.filter(method => method === 'Runtime.evaluate')).toHaveLength(1);
  });

  it('discovers closed roots once for a frame with none, then reuses the bounded cache entry', async () => {
    const page = probePage('<p>Visible one</p><p>Visible two</p>');
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);
    const probeWorlds = createIsolatedWorldCache();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one', 'Visible two'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);

    const sendsBeforeSecondRead = sends.length;

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one', 'Visible two'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);
    expect(sends.slice(sendsBeforeSecondRead)).toStrictEqual(['Runtime.evaluate']);
  });

  it('rediscovers closed roots after the document mutates', async () => {
    const page = probePage('<p>Visible one</p>');
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);
    const probeWorlds = createIsolatedWorldCache();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);

    const added = page.document.createElement('div');

    added.textContent = 'Added';
    page.document.body.append(added);
    await Promise.resolve();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(2);
  });

  it('rediscovers closed roots after one attaches inside an open root the early-stopping scan never visited', async () => {
    const roots = new WeakMap<Element, ShadowRoot>();
    let closedRootMounted = false;
    const page = probePage(
      '<p style="display: none">Visible one</p><x-shell></x-shell>',
      {},
      {
        setup: document => {
          document.querySelector('x-shell')?.attachShadow({ mode: 'open' });
        },
      }
    );
    const sends: string[] = [];
    const rawSend = closedRootSend(
      page,
      () => {
        vi.stubGlobal('__kiloClosedRoots', roots);
      },
      () => closedRootMounted
    );
    const send: TestSend = (method, params) => {
      sends.push(method);

      return rawSend(method, params);
    };
    const probeWorlds = createIsolatedWorldCache();

    try {
      // The hidden duplicate stops the walk before x-shell, so its open root is never observed.
      await expect(
        readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
      ).resolves.toStrictEqual(new Set(['Visible one']));
      const discoveriesBeforeMount = closedRootDiscoveryCalls(sends);

      const host = page.document.createElement('div');
      const root = host.attachShadow({ mode: 'closed' });

      root.innerHTML = '<p style="display: none">Closed secret</p>';
      roots.set(host, root);
      page.document.querySelector('x-shell')?.shadowRoot?.append(host);
      closedRootMounted = true;

      await expect(
        readFrameHiddenText({ probeWorlds, send }, 'main', ['Closed secret'])
      ).resolves.toStrictEqual(new Set(['Closed secret']));
      expect(closedRootDiscoveryCalls(sends)).toBeGreaterThan(discoveriesBeforeMount);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rediscovers closed roots after the document mutates inside an open shadow root', async () => {
    const page = probePage(
      '<x-shell></x-shell><p>Visible one</p>',
      {},
      {
        setup: document => {
          document.querySelector('x-shell')?.attachShadow({ mode: 'open' });
        },
      }
    );
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);
    const probeWorlds = createIsolatedWorldCache();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);

    const added = page.document.createElement('div');

    added.textContent = 'Added';
    page.document.querySelector('x-shell')?.shadowRoot?.append(added);
    await Promise.resolve();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(2);
  });

  it('does not cache closed-root absence when a shadow root attaches during the scan', async () => {
    const page = probePage('<p>Visible one</p>');
    const sends: string[] = [];
    const rawSend = noClosedRootsSend(page, sends);
    const probeWorlds = createIsolatedWorldCache();
    const scanStarted = Promise.withResolvers<void>();
    const scanGate = Promise.withResolvers<void>();
    const send = pauseFirstDescribeNode(rawSend, scanStarted, scanGate);

    const firstRead = readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one']);
    await scanStarted.promise;
    // A shadow root attaching mid-scan invalidates the absence this scan is about to record.
    probeWorlds.forgetClosedRootsAbsence();
    scanGate.resolve();
    await expect(firstRead).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(2);
  });

  it('rediscovers closed roots after the cache TTL expires', async () => {
    const page = probePage('<p>Visible one</p>');
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);
    let now = 0;
    const probeWorlds = createIsolatedWorldCache({ now: () => now });

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    now += 10_000;
    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(2);
  });

  it('forgets a cached absence when the isolated world is invalidated', async () => {
    const page = probePage('<p>Visible one</p>');
    const sends: string[] = [];
    const send = noClosedRootsSend(page, sends);
    const probeWorlds = createIsolatedWorldCache();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(1);

    invalidateIsolatedWorldCache({ probeWorlds }, 'main');

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(closedRootDiscoveryCalls(sends)).toBe(2);
    expect(sends.filter(method => method === 'Page.createIsolatedWorld')).toHaveLength(2);
  });

  it('does not reuse closed-root absence after a failed scan', async () => {
    const page = probePage('<p>Visible one</p>');
    const sends: string[] = [];
    const rootSend = closedRootSend(page, () => {});
    const send = failFirstResolveNode((method, params = {}) => {
      sends.push(method);

      return rootSend(method, params);
    }, new Error('transient debugger failure'));
    const probeWorlds = createIsolatedWorldCache();

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set(['Visible one']));
    const describesBeforeSecondRead = sends.filter(method => method === 'DOM.describeNode').length;

    await expect(
      readFrameHiddenText({ probeWorlds, send }, 'main', ['Visible one'])
    ).resolves.toStrictEqual(new Set());
    expect(sends.filter(method => method === 'DOM.describeNode').length).toBeGreaterThan(
      describesBeforeSecondRead
    );
  });

  it('keeps closed-root discovery for unread shadow hosts while walking open roots', () => {
    const visiblePage = probePage('<p>Visible one</p><p>Visible two</p>');
    const unprovenOf = (page: ProbePage, candidates: readonly string[]): boolean =>
      (JSON.parse(page.run(hiddenTextProbeExpression(candidates)).answer) as { unproven?: boolean })
        .unproven === true;

    // Built-in shadow-hostable elements may host a closed root too.
    expect(unprovenOf(visiblePage, ['Visible one', 'Visible two'])).toBe(true);
    expect(unprovenOf(visiblePage, ['Visible one', 'Absent'])).toBe(true);

    const truncatedPage = probePage(
      `${'<i>xxxxxxxxxxx</i>'.repeat(MAX_HIDDEN_TEXT_NODES)}<span>Visible</span>`
    );

    // Truncation already counts every unresolved candidate as hidden, so closed roots add nothing.
    expect(unprovenOf(truncatedPage, ['Absent'])).toBe(false);

    const unreadHostPage = probePage('<x-card>Visible</x-card>');
    const customizedHostPage = probePage('<button is="x-button">Visible</button>');

    expect(unprovenOf(unreadHostPage, ['Visible'])).toBe(true);
    expect(unprovenOf(customizedHostPage, ['Visible'])).toBe(true);
  });

  it('sends nothing when the snapshot prints no name', async () => {
    const send = vi.fn();

    await expect(readFrameHiddenText({ send }, 'main', [])).resolves.toStrictEqual(new Set());
    expect(send).not.toHaveBeenCalled();
  });
});
