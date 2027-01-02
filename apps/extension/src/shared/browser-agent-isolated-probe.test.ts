/* eslint-disable import/no-nodejs-modules, max-classes-per-file, max-lines, no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- the probe is injected as its own source; running that exact source against a test DOM is the point, the in-page cases and the mask cases read one fixture set, and the canvas and reader fakes model browser globals */
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  maskIsolatedAgentScreenshot,
  readIsolatedFrames,
  readIsolatedScreenshotMask,
  readIsolatedSensitivePresence,
  readIsolatedSnapshotProbes,
} from './browser-agent-isolated-probe';
import type { IsolatedAgentProbe, IsolatedProbeResult } from './browser-agent-isolated-probe';
import { runIsolatedAgentProbe } from './browser-agent-isolated-probe-script';
import {
  classifyFocusedElement,
  classifyTargetElement,
  ISOLATED_AGENT_PROBE_RULES,
} from './browser-agent-probes';
import { readAgentFrames } from './browser-agent-frames';
import { preflightAgentCall } from './browser-agent-gate';
import { SENSITIVE_REASON } from './browser-agent-checks';
import type { BrowserGrant } from './browser-agent-checks';
import type { WebMcpToolDescriptor } from './tab-debugger';

/** These calls are not `browser_webmcp_call`: the gate reads no descriptor for them. */
const NO_WEB_MCP_TOOLS: readonly WebMcpToolDescriptor[] | undefined = undefined;

const noWebMcpTools = (): Promise<readonly WebMcpToolDescriptor[] | undefined> =>
  Promise.resolve(NO_WEB_MCP_TOOLS);

/** Runs the probe's own serialized source in a jsdom page, the way `scripting.executeScript` ships it. */
const runInPage = (
  html: string,
  kind: string,
  page: {
    /** The document's MIME type; `application/xhtml+xml` makes element names case-sensitive. */
    readonly contentType?: string;
    readonly frameIdOf?: (target: unknown) => number;
    readonly selector?: string;
    /** Builds what markup cannot: shadow roots, layout boxes, Firefox-only element members. */
    readonly setup?: (window: JSDOM['window']) => void;
    /** Chrome's isolated-world closed-root reader, when the case tests it. */
    readonly chrome?:
      | {
          readonly dom?: {
            readonly openOrClosedShadowRoot?: (node: Node) => ShadowRoot | null;
          };
        }
      | undefined;
    /** Overrides the probe rules; `null` simulates a caller that supplied none. */
    readonly rules?: unknown;
  } = {}
): unknown => {
  const dom = new JSDOM(html, {
    contentType: page.contentType ?? 'text/html',
    url: 'https://shop.example.com/cart',
  });
  page.setup?.(dom.window);
  const run = new Function(
    'document',
    'location',
    'window',
    'HTMLIFrameElement',
    'globalThis',
    'kind',
    'selector',
    'rules',
    `return (${runIsolatedAgentProbe.toString()})(kind, selector, null, rules);`
  );

  return JSON.parse(
    String(
      run(
        dom.window.document,
        dom.window.location,
        dom.window,
        dom.window.HTMLIFrameElement,
        {
          browser: { runtime: { getFrameId: page.frameIdOf ?? (() => -1) } },
          chrome: page.chrome,
        },
        kind,
        page.selector ?? '',
        JSON.stringify(page.rules === undefined ? ISOLATED_AGENT_PROBE_RULES : page.rules)
      )
    )
  );
};

const snapshotProbeCalls: {
  readonly frameIds: readonly number[] | undefined;
  readonly kind: string;
  readonly selector: string | undefined;
}[] = [];

const snapshotProbe = (): IsolatedAgentProbe => {
  snapshotProbeCalls.length = 0;

  return (request, frameIds) => {
    snapshotProbeCalls.push({ frameIds, kind: request.kind, selector: request.selector });

    switch (request.kind) {
      case 'snapshot': {
        const parsed: unknown = JSON.parse(request.selector ?? '');
        const candidates: readonly string[] = Array.isArray(parsed)
          ? parsed.filter((value): value is string => typeof value === 'string')
          : [];

        return Promise.resolve([
          {
            frameId: 0,
            result: JSON.stringify({
              hidden: ['Secret', ''].filter(text => candidates.includes(text)),
              values: ['hunter2', ''],
            }),
          },
          {
            frameId: 4,
            result: JSON.stringify({
              hidden: ['Secret', 'Other'].filter(text => candidates.includes(text)),
              values: ['4111 1111 1111 1111'],
            }),
          },
        ]);
      }
      case 'boxes':
      case 'focused':
      case 'frame':
      case 'hidden-text':
      case 'presence':
      case 'target':
      case 'values': {
        return Promise.resolve([]);
      }
    }
  };
};

/** A probe that answers every frame from a fixed table, ignoring frames it was not asked for. */
const fakeProbe =
  (answers: Record<number, Record<string, unknown>>): IsolatedAgentProbe =>
  (request, frameIds) => {
    const results: IsolatedProbeResult[] = [];

    for (const [frameId, byKind] of Object.entries(answers)) {
      const id = Number(frameId);
      const answer = byKind[request.kind];

      if ((frameIds === undefined || frameIds.includes(id)) && answer !== undefined) {
        results.push({ frameId: id, result: JSON.stringify(answer) });
      }
    }

    return Promise.resolve(results);
  };

const sessionWith = (probe: IsolatedAgentProbe) => ({
  isolatedProbe: probe,
  resolveTarget: (target: string) =>
    Promise.resolve({ kind: 'selector' as const, nodeId: 0, selector: target }),
  send: (): Promise<Record<string, unknown> | undefined> =>
    Promise.reject(
      new Error('send is not available in Firefox: this browser exposes no debugger protocol.')
    ),
});

/** Gives the page's `x-card` a closed root only the browser's own reader can open, and every element one visible box. */
const closedCard = (html: string) => {
  const roots = new Map<Node, ShadowRoot>();

  return {
    chrome: { dom: { openOrClosedShadowRoot: (node: Node) => roots.get(node) ?? null } },
    setup: (window: JSDOM['window']): void => {
      const rect = { height: 20, left: 10, top: 10, width: 100 };

      for (const host of window.document.querySelectorAll('x-card')) {
        const root = host.attachShadow({ mode: 'closed' });

        root.innerHTML = html;
        roots.set(host, root);
      }

      // The test DOM has no layout of its own.
      window.Element.prototype.getClientRects = () =>
        [rect] as unknown as ReturnType<Element['getClientRects']>;
    },
  };
};

describe('what a page can hide from the isolated probe', () => {
  it('reports the opaque origin of a sandboxed document, not the origin of its url', async () => {
    const answer = runInPage('<p>Ad</p>', 'frame', {
      setup: window => {
        Object.defineProperty(window, 'origin', { configurable: true, value: 'null' });
      },
    });

    expect(answer).toMatchObject({ origin: 'null', url: 'https://shop.example.com/cart' });

    const shop = 'https://shop.example.com';
    const { frames } = await readIsolatedFrames(
      fakeProbe({
        0: { frame: { origin: shop, owners: [4], parentFrameId: null, url: `${shop}/` } },
        4: { frame: { origin: 'null', owners: [], parentFrameId: 0, url: `${shop}/ad` } },
      })
    );

    // A grant for the shop must not reach the sandboxed frame it hosts under its own url.
    expect(frames.map(frame => frame.origin)).toStrictEqual([shop, 'opaque:null']);
  });

  it.each([
    ['<input id="field" autocomplete="current-password">', ['password']],
    ['<input id="field" name="userPassword" type="text">', ['password']],
    ['<input id="login-pwd" name="code" type="text">', ['password']],
    ['<input id="show-password" type="checkbox">', []],
    ['<button id="show-password">Show</button>', []],
  ])('classifies %s', (html, kinds) => {
    const answer = runInPage(html, 'target', { selector: 'input, button' });

    expect(answer).toMatchObject({ probe: { fields: kinds.map(kind => ({ kind })) } });
  });

  it('finds hidden names and text inside a closed shadow root it can read', () => {
    const answer = runInPage('<x-card></x-card>', 'hidden-text', {
      ...closedCard(
        '<button style="opacity: 0" aria-label="Ghost label"></button>' +
          '<p style="opacity: 0">Ghost text</p><p>Shown text</p>'
      ),
      selector: JSON.stringify(['Ghost label', 'Ghost text', 'Shown text']),
    });

    expect(answer).toStrictEqual({
      hidden: ['Ghost text', 'Ghost label'],
      truncated: false,
      unproven: true,
    });
  });

  it('finds page text a closed shadow root shows only inside a hidden wrapper', () => {
    const page = '<x-card>Slotted text<b>Slotted child</b></x-card><p>Shown text</p>';
    const answer = runInPage(page, 'hidden-text', {
      ...closedCard('<div style="opacity: 0"><slot></slot></div>'),
      selector: JSON.stringify(['Slotted text', 'Slotted child', 'Shown text']),
    });

    expect(answer).toStrictEqual({
      hidden: ['Slotted text', 'Slotted child'],
      truncated: false,
      unproven: true,
    });
  });
});

describe('isolated agent probe in the page', () => {
  it('names a password field as sensitive and a plain button as plain', () => {
    const page = '<form><input id="pw" type="password"><button id="go">Go</button></form>';

    expect(runInPage(page, 'target', { selector: '#pw' })).toStrictEqual({
      probe: { fields: [{ kind: 'password' }], inPaymentForm: false, paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { selector: '#go' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('flags the submit button of a card form', () => {
    const page =
      '<form><input name="card-number" autocomplete="cc-number"><button id="pay">Pay</button></form>';

    expect(runInPage(page, 'target', { selector: '#pay' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: true },
    });
  });

  it('classifies a label by the password field it names', () => {
    const page = '<form><label id="pw-label">Password <input type="password"></label></form>';

    expect(runInPage(page, 'target', { selector: '#pw-label' })).toStrictEqual({
      probe: { fields: [{ kind: 'password' }], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('flags the card-form submit button a descendant targets', () => {
    const page =
      '<form><input name="card-number"><button id="pay"><span id="pay-label">Pay</span></button></form>';

    expect(runInPage(page, 'target', { selector: '#pay-label' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: true },
    });
  });

  it('resolves a payment form owner through the form attribute for external submit controls', () => {
    const page =
      '<form id="checkout"><input name="card-number"></form>' +
      '<button id="pay" form="checkout"><span id="pay-label">Pay</span></button>' +
      '<input id="send" type="submit" form="checkout"' +
      '><input id="image" type="image" form="checkout">' +
      '<label id="pay-caption" for="pay">Pay</label>';

    for (const selector of ['#pay', '#send', '#image', '#pay-label', '#pay-caption']) {
      expect(runInPage(page, 'target', { selector })).toStrictEqual({
        probe: { fields: [], inPaymentForm: true, paymentFormSubmit: true },
      });
    }
  });

  it('counts a payment input associated via the form attribute toward that form', () => {
    const page =
      '<form id="checkout"><button id="inside">Pay</button></form>' +
      '<form id="other"><button id="other-pay">Go</button></form>' +
      '<input id="card" name="card-number" form="checkout">';

    expect(runInPage(page, 'target', { selector: '#inside' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: true },
    });
    expect(runInPage(page, 'target', { selector: '#other-pay' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('re-associates submit controls away from their payment ancestor form', () => {
    const page =
      '<form id="checkout">' +
      '<input name="card-number">' +
      '<button id="moved" form="plain">Pay</button>' +
      '<button id="missing" form="does-not-exist">Pay</button>' +
      '</form>' +
      '<form id="plain"></form>';

    expect(runInPage(page, 'target', { selector: '#moved' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { selector: '#missing' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('reports payment-form ownership for non-submit inputs, including form attribute association', () => {
    const page =
      '<form id="checkout"><input id="name" name="name"><input name="card-number"></form>' +
      '<form id="plain"><input id="email" name="email" form="checkout"><button id="go">Go</button></form>';

    expect(runInPage(page, 'target', { selector: '#name' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { selector: '#email' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: false },
    });
    expect(
      runInPage(
        '<form id="checkout"><input name="card-number"><input id="moved" form="plain" name="name"></form><form id="plain"></form>',
        'target',
        { selector: '#moved' }
      )
    ).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('does not taint an ancestor form with payment inputs associated elsewhere', () => {
    const page =
      '<form id="plain">' +
      '<input name="card-number" form="checkout">' +
      '<button id="go">Go</button>' +
      '</form>' +
      '<form id="checkout"></form>';

    expect(runInPage(page, 'target', { selector: '#go' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('keeps role="button" fallback and ignores non-field form controls in payment detection', () => {
    const rolePage =
      '<form id="checkout"><input name="card-number"><div id="role-pay" role="button">Pay</div></form>';

    expect(runInPage(rolePage, 'target', { selector: '#role-pay' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: true, paymentFormSubmit: true },
    });

    const controlPage =
      '<form id="plain"><button name="card-number">Card</button><button id="go">Go</button></form>';

    expect(runInPage(controlPage, 'target', { selector: '#go' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('treats a focused <frame> with no readable document as a frame', () => {
    expect(
      runInPage('<body></body>', 'focused', {
        frameIdOf: () => 9,
        setup: window => {
          // eslint-disable-next-line typescript/no-deprecated -- the probe handles legacy <frame> elements
          const frame = window.document.createElement('frame');

          frame.id = 'pay';
          window.document.body.append(frame);
          Object.defineProperty(frame, 'contentDocument', { configurable: true, get: () => null });
          Object.defineProperty(window.document, 'activeElement', {
            configurable: true,
            value: frame,
          });
        },
      })
    ).toStrictEqual({ frameId: 9 });
  });

  it('traverses a same-origin frame into a nested frame the page cannot read', () => {
    expect(
      runInPage('<iframe id="outer"></iframe>', 'focused', {
        frameIdOf: () => 12,
        setup: window => {
          const outer = window.document.querySelector<HTMLIFrameElement>('#outer')!;
          const innerDocument = outer.contentDocument!;
          // eslint-disable-next-line react/iframe-missing-sandbox -- a same-origin fixture frame whose document the test writes directly
          const inner = innerDocument.createElement('iframe');

          inner.id = 'inner';
          innerDocument.body.append(inner);
          Object.defineProperty(inner, 'contentDocument', { configurable: true, get: () => null });
          Object.defineProperty(innerDocument, 'activeElement', {
            configurable: true,
            value: inner,
          });
          Object.defineProperty(window.document, 'activeElement', {
            configurable: true,
            value: outer,
          });
        },
      })
    ).toStrictEqual({ frameId: 12 });
  });

  it('answers nothing for a selector that names no single element', () => {
    expect(
      runInPage('<button>a</button><button>b</button>', 'target', { selector: 'button' })
    ).toStrictEqual({});
  });

  it('sees a password field in the frame', () => {
    expect(runInPage('<input type="password">', 'presence')).toStrictEqual({
      closed: false,
      present: true,
    });
  });

  it.each([
    ['closed', JSON.stringify({ closed: false }), 'unknown'],
    ['present', JSON.stringify({ present: false }), 'unknown'],
    ['empty', '{}', 'unknown'],
    ['malformed', JSON.stringify({ closed: false, present: 'no' }), 'unknown'],
  ])('treats a presence reply missing %s as unknown', async (_label, result, expected) => {
    const probe = (): Promise<readonly IsolatedProbeResult[]> =>
      Promise.resolve([{ frameId: 0, result }]);

    await expect(readIsolatedSensitivePresence(probe, '0')).resolves.toBe(expected);
  });

  it('fails closed when the isolated probe rules are missing', () => {
    expect(
      runInPage('<p style="display: none">Secret</p><p>Visible</p>', 'hidden-text', {
        rules: null,
        selector: JSON.stringify(['Secret', 'Visible']),
      })
    ).toStrictEqual({ hidden: ['Secret', 'Visible'], truncated: true, unproven: false });
    expect(runInPage('<div id="host"></div>', 'focused', { rules: null })).toStrictEqual({});
  });

  it('fails closed when the isolated probe rules are malformed', () => {
    expect(
      runInPage('<p style="display: none">Secret</p><p>Visible</p>', 'hidden-text', {
        rules: { ...ISOLATED_AGENT_PROBE_RULES, maxHiddenTextNodes: 1.5 },
        selector: JSON.stringify(['Secret', 'Visible']),
      })
    ).toStrictEqual({ hidden: ['Secret', 'Visible'], truncated: true, unproven: false });
    expect(
      runInPage('<div id="host"></div>', 'focused', {
        rules: { ...ISOLATED_AGENT_PROBE_RULES, shadowHostableHtmlTags: [123] },
      })
    ).toStrictEqual({});
  });

  it('uses the supplied hidden-text node cap', () => {
    const answer = runInPage('<p>Visible</p><p>Late</p>', 'hidden-text', {
      rules: { ...ISOLATED_AGENT_PROBE_RULES, maxHiddenTextNodes: 0 },
      selector: JSON.stringify(['Visible', 'Late']),
      setup: window => {
        window.Element.prototype.getClientRects = function getClientRects() {
          return [{ height: 20, left: 0, top: 0, width: 100 } as DOMRect] as unknown as DOMRectList;
        };
      },
    });

    expect(answer).toStrictEqual({ hidden: ['Visible', 'Late'], truncated: true, unproven: false });
  });

  it('sees a password field inside a readable closed shadow root on a built-in host', () => {
    expect(
      runInPage('<div id="host"></div>', 'presence', {
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<input type="password">';
          const roots: ReadonlyMap<Element, ShadowRoot> = new Map([[host, root]]);

          Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
            configurable: true,
            get(this: Element) {
              return roots.get(this);
            },
          });
        },
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('reports hidden text with the debugger probe rules', () => {
    const page =
      '<p>Visible</p><p style="opacity: 0">Invisible</p><p style="display: none">Gone</p>' +
      '<p aria-hidden="true">Aria hidden</p><p style="visibility: hidden">Unseen</p>';

    expect(
      runInPage(page, 'hidden-text', {
        chrome: { dom: { openOrClosedShadowRoot: () => null } },
        selector: JSON.stringify(['Visible', 'Invisible', 'Gone', 'Aria hidden', 'Unseen']),
        setup: window => {
          window.Element.prototype.getClientRects = function getClientRects() {
            return [
              { height: 20, left: 0, top: 0, width: 100 } as DOMRect,
            ] as unknown as DOMRectList;
          };
        },
      })
    ).toStrictEqual({
      hidden: ['Invisible', 'Gone', 'Aria hidden', 'Unseen'],
      truncated: false,
      unproven: true,
    });
  });

  it('fails closed when closed shadow roots cannot be read on a built-in shadow host', () => {
    const answer = runInPage(
      '<body><div id="host">Slotted text</div><p>Visible</p></body>',
      'hidden-text',
      {
        selector: JSON.stringify(['Slotted text', 'Visible']),
        setup: window => {
          const rect = { height: 20, left: 10, top: 10, width: 100 };

          window.Element.prototype.getClientRects = () =>
            [rect] as unknown as ReturnType<Element['getClientRects']>;
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<div style="opacity: 0"><slot></slot></div>';
        },
      }
    );

    expect(answer).toStrictEqual({
      hidden: ['Slotted text', 'Visible'],
      truncated: true,
      unproven: false,
    });
  });

  it('fails closed when closed shadow roots cannot be read on a custom-element host', () => {
    const answer = runInPage('<body><p>Visible</p><x-card></x-card></body>', 'hidden-text', {
      selector: JSON.stringify(['Visible', 'Could be closed']),
      setup: window => {
        const rect = { height: 20, left: 10, top: 10, width: 100 };

        window.Element.prototype.getClientRects = () =>
          [rect] as unknown as ReturnType<Element['getClientRects']>;
        window.document.querySelector<HTMLElement>('x-card')!.attachShadow({ mode: 'closed' });
      },
    });

    expect(answer).toStrictEqual({
      hidden: ['Visible', 'Could be closed'],
      truncated: true,
      unproven: false,
    });
  });

  it('returns hidden text and sensitive values from one snapshot walk, including past an early match', () => {
    const answer = runInPage(
      '<body><p style="opacity: 0">Early hidden</p><div id="open-host"></div>' +
        '<x-card></x-card><input type="password" value="late-secret"></body>',
      'snapshot',
      {
        selector: JSON.stringify(['Early hidden']),
        setup: window => {
          const rect = { height: 20, left: 10, top: 10, width: 100 };

          window.Element.prototype.getClientRects = () =>
            [rect] as unknown as ReturnType<Element['getClientRects']>;
          const openHost = window.document.querySelector<HTMLElement>('#open-host')!;
          const openRoot = openHost.attachShadow({ mode: 'open' });

          openRoot.innerHTML = '<input type="password" value="open-secret">';
          const closedHost = window.document.querySelector<HTMLElement>('x-card')!;
          const closedRoot = closedHost.attachShadow({ mode: 'closed' });

          closedRoot.innerHTML = '<input type="password" value="closed-secret">';
          const roots: ReadonlyMap<Element, ShadowRoot> = new Map([[closedHost, closedRoot]]);

          Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
            configurable: true,
            get(this: Element) {
              return roots.get(this);
            },
          });
        },
      }
    );

    expect(answer).toStrictEqual({
      hidden: ['Early hidden'],
      truncated: false,
      unproven: false,
      values: ['late-secret', 'open-secret', 'closed-secret'],
    });
  });

  it('collects sensitive values in a snapshot with no hidden candidates', () => {
    const answer = runInPage(
      '<body><input type="password" value="only-secret"></body>',
      'snapshot',
      {
        selector: JSON.stringify([]),
        setup: window => {
          const rect = { height: 20, left: 10, top: 10, width: 100 };

          window.Element.prototype.getClientRects = () =>
            [rect] as unknown as ReturnType<Element['getClientRects']>;
        },
      }
    );

    expect(answer).toStrictEqual({
      hidden: [],
      truncated: false,
      unproven: false,
      values: ['only-secret'],
    });
  });

  it('collects sensitive values after the hidden-text scan reaches its cap', () => {
    const page = `<body>${'<p>xxxxxxxx</p>'.repeat(5001)}<input type="password" value="after-cap"></body>`;

    const answer = runInPage(page, 'snapshot', {
      selector: JSON.stringify(['needle']),
      setup: window => {
        const rect = { height: 20, left: 10, top: 10, width: 100 };

        window.Element.prototype.getClientRects = () =>
          [rect] as unknown as ReturnType<Element['getClientRects']>;
      },
    });

    expect(answer).toStrictEqual({
      hidden: ['needle'],
      truncated: true,
      unproven: false,
      values: ['after-cap'],
    });
  });

  it('reads sensitive values inside open and readable closed shadow roots', () => {
    expect(
      runInPage('<div id="open-host"></div><x-pay id="closed-host"></x-pay>', 'values', {
        setup: window => {
          const openHost = window.document.querySelector<HTMLElement>('#open-host')!;
          const openRoot = openHost.attachShadow({ mode: 'open' });

          openRoot.innerHTML = '<inner-field></inner-field>';
          const inner = openRoot.querySelector<HTMLElement>('inner-field')!;
          const nested = inner.attachShadow({ mode: 'open' });

          nested.innerHTML = '<input type="password" value="nested-secret">';
          const closedHost = window.document.querySelector<HTMLElement>('#closed-host')!;
          const closedRoot = closedHost.attachShadow({ mode: 'closed' });

          closedRoot.innerHTML = '<input type="password" value="closed-secret">';
          const roots: ReadonlyMap<Element, ShadowRoot> = new Map([[closedHost, closedRoot]]);

          Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
            configurable: true,
            get(this: Element) {
              return roots.get(this);
            },
          });
        },
      })
    ).toStrictEqual({ values: ['nested-secret', 'closed-secret'] });
  });

  it('runs one combined snapshot probe across deduplicated readable frames', async () => {
    await expect(
      readIsolatedSnapshotProbes(snapshotProbe(), [0, 4, 0], ['Secret', 'Other'])
    ).resolves.toStrictEqual({
      hiddenText: new Set(['Secret', 'Other']),
      sensitiveValues: ['hunter2', '4111 1111 1111 1111'],
    });
    expect(snapshotProbeCalls).toStrictEqual([
      { frameIds: [0, 4], kind: 'snapshot', selector: JSON.stringify(['Secret', 'Other']) },
    ]);
  });

  it('requests sensitive values with an empty candidate list', async () => {
    await expect(readIsolatedSnapshotProbes(snapshotProbe(), [0, 4], [])).resolves.toStrictEqual({
      hiddenText: new Set(),
      sensitiveValues: ['hunter2', '4111 1111 1111 1111'],
    });
    expect(snapshotProbeCalls).toStrictEqual([
      { frameIds: [0, 4], kind: 'snapshot', selector: JSON.stringify([]) },
    ]);
  });

  it('ignores malformed and unreadable snapshot answers without failing', async () => {
    const probe: IsolatedAgentProbe = () =>
      Promise.resolve([
        { frameId: 0, result: 'not json' },
        { frameId: 1, result: JSON.stringify({ hidden: 'not-an-array', values: [42] }) },
        {
          frameId: 2,
          result: JSON.stringify({ hidden: ['Hidden', ''], values: ['secret', ''] }),
        },
        {
          frameId: 3,
          result: JSON.stringify({ hidden: 'not-an-array', values: ['kept'] }),
        },
        { frameId: 4, result: JSON.stringify({ hidden: ['Hidden'], values: [42] }) },
      ]);

    await expect(
      readIsolatedSnapshotProbes(probe, [0, 1, 2, 3, 4], ['Hidden'])
    ).resolves.toStrictEqual({
      hiddenText: new Set(['Hidden']),
      sensitiveValues: ['secret', 'kept'],
    });
  });

  it('marks snapshot probes unchecked only when a frame reports truncation', async () => {
    const complete: IsolatedAgentProbe = () =>
      Promise.resolve([
        {
          frameId: 0,
          result: JSON.stringify({ hidden: ['Hidden'], truncated: false, values: [] }),
        },
        { frameId: 4, result: JSON.stringify({ hidden: [], unproven: true, values: [] }) },
      ]);
    const truncated: IsolatedAgentProbe = () =>
      Promise.resolve([
        { frameId: 0, result: JSON.stringify({ hidden: [], truncated: true, values: [] }) },
      ]);

    await expect(readIsolatedSnapshotProbes(complete, [0, 4], ['Hidden'])).resolves.toStrictEqual({
      hiddenText: new Set(['Hidden']),
      sensitiveValues: [],
    });
    await expect(readIsolatedSnapshotProbes(truncated, [0], ['Hidden'])).resolves.toStrictEqual({
      hiddenText: new Set(),
      hiddenTextUnchecked: true,
      sensitiveValues: [],
    });
  });

  it('includes sensitive field boxes inside open and readable closed shadow roots', () => {
    expect(
      runInPage('<div id="open-host"></div><div id="closed-host"></div>', 'field-boxes', {
        setup: window => {
          const openHost = window.document.querySelector<HTMLElement>('#open-host')!;
          const openRoot = openHost.attachShadow({ mode: 'open' });

          openRoot.innerHTML = '<input type="password">';
          const closedHost = window.document.querySelector<HTMLElement>('#closed-host')!;
          const closedRoot = closedHost.attachShadow({ mode: 'closed' });

          closedRoot.innerHTML = '<input type="password">';
          const closedField = closedRoot.querySelector('input')!;
          const roots: ReadonlyMap<Element, ShadowRoot> = new Map([[closedHost, closedRoot]]);

          Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
            configurable: true,
            get(this: Element) {
              return roots.get(this);
            },
          });
          window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
            return { height: 20, left: 0, top: 10, width: 30 } as DOMRect;
          };
          closedField.getBoundingClientRect = function getBoundingClientRect() {
            return { height: 20, left: 40, top: 10, width: 30 } as DOMRect;
          };
        },
      })
    ).toStrictEqual({
      boxes: [
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 0, y: 10 },
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 40, y: 10 },
      ],
      scrollX: 0,
      scrollY: 0,
      viewport: { height: 768, width: 1024 },
    });
  });

  it('includes sensitive select, textarea and unreadable closed custom-element boxes in field-boxes', () => {
    expect(
      runInPage(
        '<input id="a" type="password"><select id="bb" name="card-number"></select><textarea id="ccc" autocomplete="cc-number"></textarea><x-pay id="dddd"></x-pay>',
        'field-boxes',
        {
          setup: window => {
            const host = window.document.querySelector<HTMLElement>('#dddd')!;

            host.attachShadow({ mode: 'closed' });
            window.Element.prototype.getBoundingClientRect = function getBoundingClientRect(
              this: Element
            ) {
              const left = this.id.length;

              return { height: 20, left, top: 10, width: 30 } as DOMRect;
            };
          },
        }
      )
    ).toStrictEqual({
      boxes: [
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 1, y: 10 },
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 2, y: 10 },
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 3, y: 10 },
        // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
        { height: 20, width: 30, x: 4, y: 10 },
      ],
      scrollX: 0,
      scrollY: 0,
      viewport: { height: 768, width: 1024 },
    });
  });

  it('includes sensitive select and textarea boxes in boxes', () => {
    expect(
      runInPage(
        '<select autocomplete="cc-number"></select><textarea name="cardnumber"></textarea>',
        'boxes',
        {
          setup: window => {
            window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
              return { height: 20, left: 7, top: 10, width: 30 } as DOMRect;
            };
          },
        }
      )
    ).toMatchObject({
      fields: [
        { height: 20, left: 7, top: 10, width: 30 },
        { height: 20, left: 7, top: 10, width: 30 },
      ],
    });
  });

  it('masks a custom element when chrome.dom.openOrClosedShadowRoot throws', () => {
    expect(
      runInPage('<x-pay id="host"></x-pay>', 'boxes', {
        chrome: {
          dom: {
            openOrClosedShadowRoot() {
              throw new Error('closed roots unavailable');
            },
          },
        },
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<input type="password">';
          window.Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
            return { height: 20, left: 7, top: 10, width: 30 } as DOMRect;
          };
        },
      })
    ).toStrictEqual({
      fields: [{ height: 20, left: 7, top: 10, width: 30 }],
      owners: [],
      viewport: { height: 768, width: 1024 },
    });
  });

  it('follows focus through a readable closed shadow root on a built-in host', () => {
    expect(
      runInPage('<div id="host"></div>', 'focused', {
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<input type="password">';
          const input = root.querySelector('input')!;
          const roots: ReadonlyMap<Element, ShadowRoot> = new Map([[host, root]]);

          Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
            configurable: true,
            get(this: Element) {
              return roots.get(this);
            },
          });
          Object.defineProperty(root, 'activeElement', { configurable: true, value: input });
          Object.defineProperty(window.document, 'activeElement', {
            configurable: true,
            value: host,
          });
        },
      })
    ).toStrictEqual({
      probe: { fields: [{ kind: 'password' }], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('maps each frame element to its frame id', () => {
    const page = '<iframe id="pay" src="https://pay.example.com/"></iframe>';

    expect(runInPage(page, 'boxes', { frameIdOf: () => 9 })).toMatchObject({
      owners: [{ frameId: 9 }],
    });
  });

  describe('screenshot boxes inside shadow roots', () => {
    const laidOut = (window: JSDOM['window']): void => {
      window.Element.prototype.getBoundingClientRect = function getBoundingClientRect(
        this: Element
      ) {
        return { height: 20, left: this.id.length, top: 10, width: 30 } as DOMRect;
      };
    };
    const withComputedStyle = (
      window: JSDOM['window'],
      overrides: Record<string, string>,
      targetId = 'frame'
    ): void => {
      const original = window.getComputedStyle.bind(window);

      window.getComputedStyle = (element: Element) => {
        const style = original(element);

        if (element.id !== targetId) {
          return style;
        }

        return new Proxy(style, {
          get(target, property, receiver) {
            if (property === 'getPropertyValue') {
              return (name: string) => overrides[name] ?? target.getPropertyValue(name);
            }

            if (typeof property === 'string') {
              const key = property.replaceAll(/[A-Z]/gu, letter => `-${letter.toLowerCase()}`);

              if (key in overrides) {
                return overrides[key];
              }
            }

            return Reflect.get(target, property, receiver) as unknown;
          },
        }) as CSSStyleDeclaration;
      };
    };
    const zeroInsets = {
      'border-bottom-width': '0px',
      'border-left-width': '0px',
      'border-right-width': '0px',
      'border-top-width': '0px',
      'padding-bottom': '0px',
      'padding-left': '0px',
      'padding-right': '0px',
      'padding-top': '0px',
    };
    const shadowPage = '<div id="host-a"></div><x-pay id="host-bb"></x-pay>';
    const attach =
      (mode: 'closed' | 'open') =>
      (window: JSDOM['window']): readonly ShadowRoot[] => {
        const roots = ['host-a', 'host-bb'].map(id => {
          const host = window.document.querySelector(`#${id}`);

          if (host === null) {
            throw new Error(`missing ${id}`);
          }

          const root = host.attachShadow({ mode });
          root.innerHTML =
            '<iframe id="frame" style="border:0;padding:0"></iframe><input id="pw" type="password">';
          return root;
        });

        laidOut(window);
        withComputedStyle(window, zeroInsets);
        return roots;
      };

    it('reaches a frame and a password field inside an open shadow root', () => {
      expect(
        runInPage(shadowPage, 'boxes', {
          frameIdOf: () => 4,
          setup: window => {
            attach('open')(window);
          },
        })
      ).toStrictEqual({
        fields: [
          { height: 20, left: 2, top: 10, width: 30 },
          { height: 20, left: 2, top: 10, width: 30 },
        ],
        owners: [
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            contentBox: { height: 20, left: 5, top: 10, width: 30 },
            frameId: 4,
            transformed: false,
          },
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            contentBox: { height: 20, left: 5, top: 10, width: 30 },
            frameId: 4,
            transformed: false,
          },
        ],
        viewport: { height: 768, width: 1024 },
      });
    });

    it('masks a custom element whole when its closed root cannot be opened', () => {
      expect(
        runInPage(shadowPage, 'boxes', {
          setup: window => {
            attach('closed')(window);
          },
        })
      ).toStrictEqual({
        fields: [{ height: 20, left: 7, top: 10, width: 30 }],
        owners: [],
        viewport: { height: 768, width: 1024 },
      });
    });

    it('reads a closed root through Firefox’s openOrClosedShadowRoot', () => {
      expect(
        runInPage(shadowPage, 'boxes', {
          frameIdOf: () => 6,
          setup: window => {
            const roots = attach('closed')(window);
            const byHost = new Map(roots.map(root => [root.host, root]));

            Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
              get(this: Element) {
                return byHost.get(this);
              },
            });
          },
        })
      ).toMatchObject({
        fields: [{ left: 2 }, { left: 2 }],
        owners: [{ frameId: 6 }, { frameId: 6 }],
      });
    });

    it('masks the frame and the password field of an XHTML page, whose element names are lower case', () => {
      const xhtml =
        '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
        '<iframe id="frame" src="https://pay.example.com/" style="border:0;padding:0"></iframe>' +
        '<input id="pw" type="password"/>' +
        '</body></html>';

      expect(
        runInPage(xhtml, 'boxes', {
          contentType: 'application/xhtml+xml',
          frameIdOf: () => 8,
          setup: window => {
            laidOut(window);
            withComputedStyle(window, zeroInsets);
          },
        })
      ).toStrictEqual({
        fields: [{ height: 20, left: 2, top: 10, width: 30 }],
        owners: [
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            contentBox: { height: 20, left: 5, top: 10, width: 30 },
            frameId: 8,
            transformed: false,
          },
        ],
        viewport: { height: 768, width: 1024 },
      });
      expect(
        runInPage(xhtml, 'target', { contentType: 'application/xhtml+xml', selector: '#pw' })
      ).toStrictEqual({
        probe: {
          fields: [{ kind: 'password' }],
          inPaymentForm: false,
          paymentFormSubmit: false,
        },
      });
    });

    it('reports content boxes and transforms inherited through shadow hosts', () => {
      expect(
        runInPage('<iframe id="frame"></iframe>', 'boxes', {
          frameIdOf: () => 11,
          setup: window => {
            laidOut(window);
            withComputedStyle(window, {
              'border-bottom-width': '2px',
              'border-left-width': '2px',
              'border-right-width': '2px',
              'border-top-width': '2px',
              'padding-bottom': '3px',
              'padding-left': '3px',
              'padding-right': '3px',
              'padding-top': '3px',
            });
          },
        })
      ).toMatchObject({
        owners: [
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            contentBox: { height: 10, left: 10, top: 15, width: 20 },
            frameId: 11,
            transformed: false,
          },
        ],
      });

      const transformedPage = '<div id="host"></div>';
      const moved = runInPage(transformedPage, 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'open' });

          root.innerHTML = '<iframe id="frame"></iframe>';
          laidOut(window);
          withComputedStyle(window, { transform: 'matrix(1, 0, 0, 1, 10, 20)' }, 'host');
        },
      });

      expect(moved).toMatchObject({ owners: [{ transformed: false }] });

      const scaled = runInPage(transformedPage, 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'open' });

          root.innerHTML = '<iframe id="frame"></iframe>';
          laidOut(window);
          withComputedStyle(window, { transform: 'matrix(2, 0, 0, 2, 0, 0)' }, 'host');
        },
      });

      expect(scaled).toMatchObject({ owners: [{ transformed: true }] });
    });

    it('counts transforms on a slot wrapper for a slotted frame', () => {
      const slotted = runInPage('<div id="host"><iframe id="frame"></iframe></div>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'open' });

          root.innerHTML = '<div id="wrap"><slot></slot></div>';
          const frame = window.document.querySelector<HTMLElement>('#frame')!;
          const slot = root.querySelector('slot')!;

          Object.defineProperty(frame, 'assignedSlot', { configurable: true, value: slot });
          laidOut(window);
          withComputedStyle(window, { transform: 'scale(0.5)' }, 'wrap');
        },
      });

      expect(slotted).toMatchObject({ owners: [{ transformed: true }] });
    });

    it('counts transforms on a slot wrapper inside a closed shadow root', () => {
      const slotted = runInPage('<div id="host"><iframe id="frame"></iframe></div>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<div id="wrap"><slot></slot></div>';
          const frame = window.document.querySelector<HTMLElement>('#frame')!;
          const slot = root.querySelector('slot')!;

          Object.defineProperty(frame, 'assignedSlot', { configurable: true, value: null });
          Object.defineProperty(slot, 'assignedNodes', {
            configurable: true,
            value: () => [frame],
          });
          Object.defineProperty(host, 'openOrClosedShadowRoot', {
            configurable: true,
            value: root,
          });
          laidOut(window);
          withComputedStyle(window, { transform: 'scale(0.5)' }, 'wrap');
        },
      });

      expect(slotted).toMatchObject({ owners: [{ transformed: true }] });
    });

    it('fails closed on 3D perspective and translation offsets', () => {
      const projected = runInPage('<div id="host"></div>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'open' });

          root.innerHTML = '<iframe id="frame"></iframe>';
          laidOut(window);
          withComputedStyle(window, { perspective: '500px' }, 'host');
          withComputedStyle(window, {
            transform: 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 200, 1)',
          });
        },
      });

      expect(projected).toMatchObject({ owners: [{ transformed: true }] });

      const translated = runInPage('<div id="host"></div>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          const host = window.document.querySelector<HTMLElement>('#host')!;
          const root = host.attachShadow({ mode: 'open' });

          root.innerHTML = '<iframe id="frame"></iframe>';
          laidOut(window);
          withComputedStyle(window, { perspective: '500px' }, 'host');
          withComputedStyle(window, { translate: '0 0 200px' });
        },
      });

      expect(translated).toMatchObject({ owners: [{ transformed: true }] });
    });

    it('parses scientific rotate angles and reports non-1 zoom as transformed', () => {
      const scientific = runInPage('<iframe id="frame"></iframe>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          withComputedStyle(window, { rotate: '1e0deg' });
          laidOut(window);
        },
      });

      expect(scientific).toMatchObject({ owners: [{ transformed: true }] });

      const zoom = runInPage('<iframe id="frame"></iframe>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          withComputedStyle(window, { zoom: '2' });
          laidOut(window);
        },
      });

      expect(zoom).toMatchObject({ owners: [{ transformed: true }] });
    });

    it('treats motion-path offsets and rotations as transformed', () => {
      const onPath = runInPage('<iframe id="frame"></iframe>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          withComputedStyle(window, { 'offset-path': 'path("M 0 0 L 10 10")' });
          laidOut(window);
        },
      });

      expect(onPath).toMatchObject({ owners: [{ transformed: true }] });

      const rotated = runInPage('<iframe id="frame"></iframe>', 'boxes', {
        frameIdOf: () => 11,
        setup: window => {
          withComputedStyle(window, { 'offset-rotate': 'auto 45deg' });
          laidOut(window);
        },
      });

      expect(rotated).toMatchObject({ owners: [{ transformed: true }] });
    });
  });

  it('reports its own url and origin, and the frame each frame element hosts', () => {
    expect(runInPage('<p>x</p>', 'frame')).toStrictEqual({
      origin: 'https://shop.example.com',
      owners: [],
      parentFrameId: null,
      url: 'https://shop.example.com/cart',
    });
    expect(
      runInPage('<iframe></iframe><p><iframe></iframe></p>', 'frame', { frameIdOf: () => 3 })
    ).toMatchObject({ owners: [3, 3] });
  });
});

describe('isolated frame list', () => {
  it('builds the frame tree from one injection per frame, main frame first', async () => {
    const probe = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
      },
      12: {
        frame: {
          origin: 'https://pay.example.com',
          parentFrameId: 0,
          url: 'https://pay.example.com/form',
        },
      },
    });

    await expect(readAgentFrames(sessionWith(probe))).resolves.toStrictEqual({
      childSessions: new Map(),
      complete: true,
      frames: [
        { id: '0', origin: 'https://shop.example.com', url: 'https://shop.example.com/' },
        {
          id: '12',
          origin: 'https://pay.example.com',
          parentId: '0',
          url: 'https://pay.example.com/form',
        },
      ],
      owners: new Map([
        ['0', []],
        ['12', []],
      ]),
    });
  });

  it('is incomplete without the main frame, so the gate fails closed', async () => {
    const probe = fakeProbe({
      12: {
        frame: {
          origin: 'https://pay.example.com',
          parentFrameId: 0,
          url: 'https://pay.example.com/',
        },
      },
    });

    await expect(readIsolatedFrames(probe)).resolves.toMatchObject({ complete: false });
  });

  it('reads an opaque frame as opaque', async () => {
    const probe = fakeProbe({
      0: { frame: { origin: 'null', parentFrameId: null, url: 'about:blank' } },
    });

    await expect(readIsolatedFrames(probe)).resolves.toMatchObject({
      frames: [{ id: '0', origin: 'opaque:null' }],
    });
  });

  it('answers a frame element’s classification and hosted frame, and only classification elsewhere', () => {
    const page =
      '<iframe id="pay" src="https://pay.example.com/"></iframe><button id="go">Go</button>';

    expect(runInPage(page, 'target', { frameIdOf: () => 12, selector: '#pay' })).toStrictEqual({
      frameId: 12,
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { frameIdOf: () => 12, selector: '#go' })).toStrictEqual({
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { frameIdOf: () => -1, selector: '#pay' })).toStrictEqual({
      frameId: null,
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
    });
  });

  it('asks for the hosted frame’s read grant when a call targets its frame element', async () => {
    const probe = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
        target: { frameId: 12 },
      },
      12: {
        frame: {
          origin: 'https://pay.example.com',
          parentFrameId: 0,
          url: 'https://pay.example.com/form',
        },
      },
    });

    await expect(
      preflightAgentCall({
        args: { target: '#pay' },
        authorized: [{ class: 'read', origin: 'https://shop.example.com' }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: { ...sessionWith(probe), takeDownloads: () => [] },
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      failure: {
        items: [{ class: 'read', frame: true, origin: 'https://pay.example.com' }],
        kind: 'needs_permission',
      },
      ok: false,
    });
  });

  it('requires the owner document’s grant for a tool that runs on the frame element there', async () => {
    const probe = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
        target: { frameId: 12 },
      },
      12: {
        frame: {
          origin: 'https://pay.example.com',
          parentFrameId: 0,
          url: 'https://pay.example.com/form',
        },
      },
    });
    const call = (toolName: string, authorized: readonly BrowserGrant[]) =>
      preflightAgentCall({
        args: { function: '(element) => element.ownerDocument.cookie', target: '#pay' },
        authorized,
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: { ...sessionWith(probe), takeDownloads: () => [] },
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName,
      });

    await expect(
      call('browser_evaluate', [{ class: 'act', origin: 'https://pay.example.com' }])
    ).resolves.toStrictEqual({
      failure: {
        items: [{ class: 'act', origin: 'https://shop.example.com' }],
        kind: 'needs_permission',
      },
      ok: false,
    });
    await expect(
      call('browser_take_screenshot', [{ class: 'read', origin: 'https://pay.example.com' }])
    ).resolves.toStrictEqual({
      failure: {
        items: [{ class: 'read', origin: 'https://shop.example.com' }],
        kind: 'needs_permission',
      },
      ok: false,
    });
  });

  it('judges a frame element the browser cannot name by the document that holds it', async () => {
    // A Firefox without runtime.getFrameId cannot name the hosted frame: the element is still the shop document’s.
    const probe = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
        target: { frameId: null },
      },
    });

    await expect(
      preflightAgentCall({
        args: { target: '#pay' },
        authorized: [{ class: 'read', origin: 'https://shop.example.com' }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: { ...sessionWith(probe), takeDownloads: () => [] },
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      class: 'read',
      ok: true,
      origin: 'https://shop.example.com',
      targetOriginFrame: false,
    });
  });
});

describe('isolated sensitive classification', () => {
  it('classifies the targeted field through the probe, not the debugger', async () => {
    const probe = fakeProbe({
      0: { target: { probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false } } },
    });

    await expect(classifyTargetElement(sessionWith(probe), '#pw')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('lets an ordinary button through as plain', async () => {
    const probe = fakeProbe({ 0: { target: { probe: { fields: [], paymentFormSubmit: false } } } });

    await expect(classifyTargetElement(sessionWith(probe), '#go')).resolves.toStrictEqual({
      kind: 'plain',
    });
  });

  it('treats a target the probe could not read as unknown', async () => {
    await expect(classifyTargetElement(sessionWith(fakeProbe({})), '#pw')).resolves.toMatchObject({
      kind: 'unknown',
    });
  });

  it('probes a targeted selector once for frame resolution and classification', async () => {
    const probeKinds: string[] = [];
    const delegate = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
        target: {
          probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false },
        },
      },
    });
    const probe: IsolatedAgentProbe = (request, frameIds) => {
      probeKinds.push(request.kind);

      return delegate(request, frameIds);
    };

    await expect(
      preflightAgentCall({
        args: { target: '#pw' },
        authorized: [{ class: 'act', origin: 'https://shop.example.com' }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: { ...sessionWith(probe), takeDownloads: () => [] },
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_click',
      })
    ).resolves.toMatchObject({
      failure: {
        items: [
          {
            class: 'sensitive',
            origin: 'https://shop.example.com',
            reason: SENSITIVE_REASON.password,
          },
        ],
        kind: 'needs_permission',
      },
      ok: false,
    });

    expect(probeKinds.filter(kind => kind === 'target')).toHaveLength(1);
  });

  it('names the frame that holds focus when the page cannot look into it', async () => {
    const probe = fakeProbe({ 0: { focused: { frameId: 12 } } });

    await expect(classifyFocusedElement(sessionWith(probe))).resolves.toMatchObject({
      frameId: '12',
      kind: 'sensitive',
    });
  });
});

describe('isolated refs inside a child frame', () => {
  const SHOP = 'https://shop.example.com';
  const PAY = 'https://pay.example.com';
  const PASSWORD = { probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false } };
  const PLAIN = { probe: { fields: [], paymentFormSubmit: false } };

  interface FrameTargets {
    readonly pay: unknown;
    readonly shop: unknown;
  }

  /** The shop page embeds the pay frame 4; `body > button` names a button in each document. */
  const framedSession = (targets: FrameTargets) => ({
    ...sessionWith(
      fakeProbe({
        0: {
          frame: { origin: SHOP, owners: [4], parentFrameId: null, url: `${SHOP}/` },
          target: targets.shop,
        },
        4: {
          frame: { origin: PAY, owners: [], parentFrameId: 0, url: `${PAY}/` },
          target: targets.pay,
        },
      })
    ),
    resolveTarget: () =>
      Promise.resolve({
        frameId: 4,
        kind: 'selector' as const,
        nodeId: 0,
        selector: 'body > button',
      }),
    takeDownloads: () => [],
  });

  const clickFrameRef = (
    targets: FrameTargets,
    authorized: readonly { readonly class: 'act'; readonly origin: string }[]
  ) =>
    preflightAgentCall({
      args: { target: 'e3' },
      authorized,
      consumeStepToken: () => ({ ok: false }),
      readWebMcpTools: noWebMcpTools,
      session: framedSession(targets),
      sessionHandle: 'session-1',
      stepTokens: [],
      tabId: 7,
      toolName: 'browser_click',
    });

  it('asks for act on the frame’s origin, which the tab’s act grant does not cover', async () => {
    await expect(
      clickFrameRef({ pay: PLAIN, shop: PLAIN }, [{ class: 'act', origin: SHOP }])
    ).resolves.toStrictEqual({
      failure: { items: [{ class: 'act', frame: true, origin: PAY }], kind: 'needs_permission' },
      ok: false,
    });
  });

  it('runs with act on the frame’s origin, classifying the element in that frame', async () => {
    await expect(
      clickFrameRef({ pay: PLAIN, shop: PASSWORD }, [{ class: 'act', origin: PAY }])
    ).resolves.toStrictEqual({ class: 'act', ok: true, origin: PAY, targetOriginFrame: true });
  });

  it('snapshots a child-frame ref without requiring the top document', async () => {
    await expect(
      preflightAgentCall({
        args: { target: 'e3' },
        authorized: [{ class: 'read', origin: PAY }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: framedSession({ pay: PLAIN, shop: PLAIN }),
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({ class: 'read', ok: true, origin: PAY, targetOriginFrame: true });
  });

  it('requires the main frame’s read grant for a screenshot targeting a child-frame ref', async () => {
    const screenshot = (
      authorized: readonly { readonly class: 'read'; readonly origin: string }[]
    ) =>
      preflightAgentCall({
        args: { target: 'e3' },
        authorized,
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: framedSession({ pay: PLAIN, shop: PLAIN }),
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_take_screenshot',
      });

    await expect(screenshot([{ class: 'read', origin: PAY }])).resolves.toStrictEqual({
      failure: { items: [{ class: 'read', origin: SHOP }], kind: 'needs_permission' },
      ok: false,
    });
    await expect(
      screenshot([
        { class: 'read', origin: SHOP },
        { class: 'read', origin: PAY },
      ])
    ).resolves.toStrictEqual({ class: 'read', ok: true, origin: PAY, targetOriginFrame: true });
  });

  it('classifies a frame ref by the element in its frame, not the top document’s', async () => {
    await expect(
      classifyTargetElement(framedSession({ pay: PASSWORD, shop: PLAIN }), 'e3')
    ).resolves.toStrictEqual({ kind: 'sensitive', reason: SENSITIVE_REASON.password });
  });

  it('asks for the nested frame’s grant when a frame ref is itself an iframe', async () => {
    const ADS = 'https://ads.example.com';
    const session = {
      ...framedSession({ pay: PLAIN, shop: PLAIN }),
      isolatedProbe: fakeProbe({
        0: {
          frame: { origin: SHOP, owners: [4], parentFrameId: null, url: `${SHOP}/` },
        },
        4: {
          frame: { origin: PAY, owners: [6], parentFrameId: 0, url: `${PAY}/` },
          target: { frameId: 6 },
        },
        6: { frame: { origin: ADS, owners: [], parentFrameId: 4, url: `${ADS}/` } },
      }),
    };

    await expect(
      preflightAgentCall({
        args: { target: 'e3' },
        authorized: [{ class: 'read', origin: PAY }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session,
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      failure: { items: [{ class: 'read', frame: true, origin: ADS }], kind: 'needs_permission' },
      ok: false,
    });
  });

  it('asks for both the holder frame’s and the nested frame’s grant for an iframe inside a child frame', async () => {
    const ADS = 'https://ads.example.com';
    const session = {
      ...framedSession({ pay: PLAIN, shop: PLAIN }),
      isolatedProbe: fakeProbe({
        0: {
          frame: { origin: SHOP, owners: [4], parentFrameId: null, url: `${SHOP}/` },
        },
        4: {
          frame: { origin: PAY, owners: [6], parentFrameId: 0, url: `${PAY}/` },
          target: { frameId: 6 },
        },
        6: { frame: { origin: ADS, owners: [], parentFrameId: 4, url: `${ADS}/` } },
      }),
    };

    await expect(
      preflightAgentCall({
        args: { target: 'e3' },
        authorized: [{ class: 'read', origin: SHOP }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session,
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_snapshot',
      })
    ).resolves.toStrictEqual({
      failure: {
        items: [
          { class: 'read', frame: true, origin: PAY },
          { class: 'read', frame: true, origin: ADS },
        ],
        kind: 'needs_permission',
      },
      ok: false,
    });
  });

  it('judges a frame ref by its own frame’s page, not another document of the same origin', async () => {
    const GITHUB = 'https://github.com';
    const session = {
      ...framedSession({ pay: PLAIN, shop: PLAIN }),
      isolatedProbe: fakeProbe({
        0: {
          frame: { origin: GITHUB, owners: [4], parentFrameId: null, url: `${GITHUB}/` },
          target: PLAIN,
        },
        4: {
          frame: {
            origin: GITHUB,
            owners: [],
            parentFrameId: 0,
            url: `${GITHUB}/login/oauth/authorize?client_id=x`,
          },
          target: PLAIN,
        },
      }),
    };

    await expect(
      preflightAgentCall({
        args: { target: 'e3' },
        authorized: [{ class: 'act', origin: GITHUB }],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session,
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_click',
      })
    ).resolves.toMatchObject({
      failure: {
        items: [{ class: 'sensitive', origin: GITHUB, reason: SENSITIVE_REASON.oauthConsent }],
        kind: 'needs_permission',
      },
      ok: false,
    });
  });
});

describe('isolated screenshot mask', () => {
  const SHOP = 'https://shop.example.com';
  const PAY = 'https://pay.example.com';
  const FIELDS = 'https://fields.example.com';
  const MASK_ERROR =
    'The tab’s frames could not be read, so no screenshot was returned. Try again once the page has loaded.';
  const frames = [
    { id: '0', origin: SHOP, url: `${SHOP}/` },
    { id: '12', origin: PAY, parentId: '0', url: `${PAY}/` },
  ];
  const box = { height: 200, left: 10, top: 20, width: 300 };
  const frameOwner = (
    ownerBox: typeof box,
    frameId: number | null,
    options: { readonly contentBox?: typeof box; readonly transformed?: boolean } = {}
  ) => ({
    box: ownerBox,
    contentBox: options.contentBox ?? ownerBox,
    frameId,
    transformed: options.transformed ?? false,
  });
  const owner = frameOwner(box, 12);

  it('blacks out a frame the agent may not read', async () => {
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [owner] } } });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP])).resolves.toStrictEqual({
      boxes: [owner.box],
    });
  });

  it('shows a readable frame but still hides its sensitive fields at their page position', async () => {
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [owner] } },
      12: { boxes: { fields: [{ height: 10, left: 5, top: 6, width: 50 }], owners: [] } },
    });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [{ height: 10, left: 15, top: 26, width: 50 }],
    });
  });

  it('translates child frames by content boxes and clips masks to them', async () => {
    const insetOwner = frameOwner({ height: 200, left: 10, top: 20, width: 300 }, 12, {
      contentBox: { height: 190, left: 14, top: 24, width: 290 },
    });
    const withheld = frameOwner({ height: 8, left: -20, top: 1, width: 50 }, 99);
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [insetOwner] } },
      12: {
        boxes: {
          fields: [
            { height: 10, left: 5, top: 6, width: 50 },
            { height: 4, left: -10, top: 0, width: 30 },
          ],
          owners: [withheld],
        },
      },
    });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [
        { height: 10, left: 19, top: 30, width: 50 },
        { height: 4, left: 14, top: 24, width: 20 },
        { height: 8, left: 14, top: 25, width: 30 },
      ],
    });
  });

  it('masks a transformed readable iframe whole when its subtree hides a sensitive field', async () => {
    const transformedOwner = frameOwner(box, 12, {
      contentBox: { height: 190, left: 14, top: 24, width: 290 },
      transformed: true,
    });
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [transformedOwner] } },
      12: { boxes: { fields: [{ height: 10, left: 5, top: 6, width: 50 }], owners: [] } },
    });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [box],
    });
  });

  it('leaves a clean transformed readable iframe unmasked', async () => {
    const transformedOwner = frameOwner(box, 12, { transformed: true });
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [transformedOwner] } },
      12: { boxes: { fields: [], owners: [] } },
    });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [],
    });
  });

  it('masks a transformed readable iframe whole when it holds a withheld nested frame', async () => {
    const transformedOwner = frameOwner(box, 12, { transformed: true });
    const nested = frameOwner({ height: 20, left: 5, top: 6, width: 30 }, 24);
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [transformedOwner] } },
      12: { boxes: { fields: [], owners: [nested] } },
    });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [box],
    });
  });

  it('clips a transformed readable iframe’s mask to its parent’s content box', async () => {
    const outer = frameOwner({ height: 200, left: 10, top: 20, width: 300 }, 12, {
      contentBox: { height: 100, left: 14, top: 24, width: 120 },
    });
    const inner = frameOwner({ height: 80, left: 50, top: 10, width: 200 }, 24, {
      transformed: true,
    });
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [outer] } },
      12: { boxes: { fields: [], owners: [inner] } },
      24: { boxes: { fields: [{ height: 5, left: 1, top: 2, width: 6 }], owners: [] } },
    });

    await expect(
      readIsolatedScreenshotMask(
        probe,
        [...frames, { id: '24', origin: FIELDS, parentId: '12', url: `${FIELDS}/` }],
        [SHOP, PAY, FIELDS]
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 80, left: 64, top: 34, width: 70 }] });
  });

  it('blacks out a frame element whose document was never seen', async () => {
    const unseen = frameOwner({ height: 50, left: 0, top: 0, width: 50 }, null);
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [unseen] } } });

    await expect(readIsolatedScreenshotMask(probe, frames, [SHOP, PAY])).resolves.toStrictEqual({
      boxes: [unseen.box],
    });
  });

  it('scales mask boxes by the captured PNG scale on HiDPI screens', async () => {
    const pngBytes = new Uint8Array(24);
    pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    pngBytes.set([73, 72, 68, 82], 12);
    const view = new DataView(pngBytes.buffer);
    view.setUint32(16, 200);
    view.setUint32(20, 200);
    const dataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;
    const fillRect = vi.fn();
    const bitmap = { close: vi.fn(), height: 200, width: 200 };
    class FakeOffscreenCanvas {
      readonly height: number;
      readonly width: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext = () => ({ drawImage: vi.fn(), fillRect, fillStyle: '' });
      convertToBlob = () => Promise.resolve(new Blob([new Uint8Array([1])], { type: 'image/png' }));
    }
    class FakeFileReader {
      error: Error | null = null;
      result: string | null = null;
      readonly listeners: Record<string, (() => void)[]> = { abort: [], error: [], load: [] };

      addEventListener(type: string, listener: () => void) {
        this.listeners[type]!.push(listener);
      }

      readAsDataURL() {
        queueMicrotask(() => {
          this.result = 'data:image/png;base64,bWFza2Vk';
          for (const listener of this.listeners['load']!) {
            listener();
          }
        });
      }
    }
    vi.stubGlobal('FileReader', FakeFileReader);
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(() => Promise.resolve(bitmap))
    );
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({ blob: () => Promise.resolve(new Blob([], { type: 'image/png' })) })
      )
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const probe = fakeProbe({
      0: {
        boxes: {
          fields: [{ height: 20, left: 10, top: 10, width: 20 }],
          owners: [],
          viewport: { height: 100, width: 100 },
        },
      },
    });

    await expect(
      maskIsolatedAgentScreenshot({
        capture: { ok: true, value: { dataUrl } },
        frames,
        probe,
        readableOrigins: [SHOP],
      })
    ).resolves.toMatchObject({ ok: true });
    expect(fillRect).toHaveBeenCalledWith(20, 20, 40, 40);
  });

  it('fails closed when the screenshot scale cannot be proven', async () => {
    const probe = fakeProbe({
      0: {
        boxes: {
          fields: [{ height: 20, left: 10, top: 10, width: 20 }],
          owners: [],
          viewport: { height: 100, width: 100 },
        },
      },
    });

    await expect(
      maskIsolatedAgentScreenshot({
        capture: { ok: true, value: { dataUrl: 'data:image/png;base64,AAAA' } },
        frames,
        probe,
        readableOrigins: [SHOP],
      })
    ).resolves.toStrictEqual({
      error: 'The screenshot could not be masked for this caller.',
      ok: false,
    });
  });

  it('returns no image when the page geometry cannot be read', async () => {
    await expect(
      maskIsolatedAgentScreenshot({
        capture: { ok: true, value: { dataUrl: 'data:image/png;base64,AAAA' } },
        frames,
        probe: fakeProbe({}),
        readableOrigins: [SHOP],
      })
    ).resolves.toMatchObject({ ok: false });
  });

  it('probes only the main frame and readable frames', async () => {
    const unreadableOwner = frameOwner({ height: 40, left: 5, top: 7, width: 60 }, 13);
    const probeCalls: (readonly number[] | undefined)[] = [];
    const delegate = fakeProbe({
      0: { boxes: { fields: [], owners: [owner, unreadableOwner] } },
      12: { boxes: { fields: [{ height: 10, left: 5, top: 6, width: 50 }], owners: [] } },
      13: { boxes: { fields: [{ height: 1, left: 0, top: 0, width: 1 }], owners: [] } },
    });
    const probe: IsolatedAgentProbe = (request, frameIds) => {
      probeCalls.push(frameIds);

      return delegate(request, frameIds);
    };

    await expect(
      readIsolatedScreenshotMask(
        probe,
        [
          ...frames,
          {
            id: '13',
            origin: 'https://evil.example.com',
            parentId: '0',
            url: 'https://evil.example.com/',
          },
        ],
        [SHOP, PAY]
      )
    ).resolves.toStrictEqual({
      boxes: [
        { height: 40, left: 5, top: 7, width: 60 },
        { height: 10, left: 15, top: 26, width: 50 },
      ],
    });
    expect(probeCalls).toStrictEqual([[0, 12]]);
  });

  it('probes nested readable frames and translates their fields by cumulative offsets', async () => {
    const outerOwner = frameOwner({ height: 200, left: 10, top: 20, width: 300 }, 12);
    const innerOwner = frameOwner({ height: 100, left: 30, top: 40, width: 200 }, 24);
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [outerOwner] } },
      12: { boxes: { fields: [], owners: [innerOwner] } },
      24: { boxes: { fields: [{ height: 5, left: 1, top: 2, width: 6 }], owners: [] } },
    });

    await expect(
      readIsolatedScreenshotMask(
        probe,
        [
          { id: '0', origin: SHOP, url: `${SHOP}/` },
          { id: '12', origin: PAY, parentId: '0', url: `${PAY}/` },
          { id: '24', origin: FIELDS, parentId: '12', url: `${FIELDS}/` },
        ],
        [SHOP, PAY, FIELDS]
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 5, left: 41, top: 62, width: 6 }] });
  });

  it('fails closed when the main frame is absent from the frame list', async () => {
    const probeCalls: (readonly number[] | undefined)[] = [];
    const probe: IsolatedAgentProbe = (request, frameIds) => {
      probeCalls.push(frameIds);

      return fakeProbe({ 0: { boxes: { fields: [], owners: [] } } })(request, frameIds);
    };

    await expect(readIsolatedScreenshotMask(probe, [], [SHOP])).resolves.toStrictEqual({
      error: MASK_ERROR,
    });
    expect(probeCalls).toStrictEqual([]);
  });

  it('fails closed when the main frame’s origin is not readable', async () => {
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [] } } });

    await expect(readIsolatedScreenshotMask(probe, frames, [PAY])).resolves.toStrictEqual({
      error: MASK_ERROR,
    });
  });

  it('fails closed when a readable frame has no geometry', async () => {
    await expect(
      readIsolatedScreenshotMask(
        fakeProbe({ 0: { boxes: { fields: [], owners: [owner] } } }),
        frames,
        [SHOP, PAY]
      )
    ).resolves.toStrictEqual({ error: MASK_ERROR });
  });
});
