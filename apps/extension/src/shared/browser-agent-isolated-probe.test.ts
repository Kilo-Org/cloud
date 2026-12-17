/* eslint-disable import/no-nodejs-modules, max-lines, no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- the probe is injected as its own source; running that exact source against a test DOM is the point, and the in-page cases and the mask cases read one fixture set */
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  maskIsolatedAgentScreenshot,
  readIsolatedFrames,
  readIsolatedScreenshotMask,
} from './browser-agent-isolated-probe';
import type { IsolatedAgentProbe, IsolatedProbeResult } from './browser-agent-isolated-probe';
import { runIsolatedAgentProbe } from './browser-agent-isolated-probe-script';
import { classifyFocusedElement, classifyTargetElement } from './browser-agent-probes';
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
    `return (${runIsolatedAgentProbe.toString()})(kind, selector);`
  );

  return JSON.parse(
    String(
      run(
        dom.window.document,
        dom.window.location,
        dom.window,
        dom.window.HTMLIFrameElement,
        { browser: { runtime: { getFrameId: page.frameIdOf ?? (() => -1) } } },
        kind,
        page.selector ?? ''
      )
    )
  );
};

interface TestRect {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

/** Stubs computed styles and layout rectangles for the probe's geometry tests. */
const stubGeometry = (
  window: JSDOM['window'],
  styleOf: (element: Element) => Readonly<Record<string, string>>,
  rectOf: (element: Element) => TestRect
): void => {
  const defaults: Readonly<Record<string, string>> = {
    'border-bottom-width': '0px',
    'border-left-width': '0px',
    'border-right-width': '0px',
    'border-top-width': '0px',
    'box-sizing': 'content-box',
    'padding-bottom': '0px',
    'padding-left': '0px',
    'padding-right': '0px',
    'padding-top': '0px',
  };

  window.Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element) {
    const rect = rectOf(this);

    return {
      bottom: rect.top + rect.height,
      height: rect.height,
      left: rect.left,
      right: rect.left + rect.width,
      top: rect.top,
      width: rect.width,
      x: rect.left,
      y: rect.top,
    } as DOMRect;
  };
  window.getComputedStyle = ((element: Element) =>
    ({
      getPropertyValue: (name: string) => styleOf(element)[name] ?? defaults[name] ?? '',
    }) as CSSStyleDeclaration) as typeof window.getComputedStyle;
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

describe('isolated agent probe in the page', () => {
  it('names a password field as sensitive and a plain button as plain', () => {
    const page = '<form><input id="pw" type="password"><button id="go">Go</button></form>';

    expect(runInPage(page, 'target', { selector: '#pw' })).toStrictEqual({
      probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false },
    });
    expect(runInPage(page, 'target', { selector: '#go' })).toStrictEqual({
      probe: { fields: [], paymentFormSubmit: false },
    });
  });

  it('flags the submit button of a card form', () => {
    const page =
      '<form><input name="card-number" autocomplete="cc-number"><button id="pay">Pay</button></form>';

    expect(runInPage(page, 'target', { selector: '#pay' })).toStrictEqual({
      probe: { fields: [], paymentFormSubmit: true },
    });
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
          root.innerHTML = '<iframe id="frame"></iframe><input id="pw" type="password">';
          return root;
        });

        laidOut(window);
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
            content: { a: 1, b: 0, c: 0, d: 1, e: 7, f: 12, height: 16, width: 26 },
            frameId: 4,
          },
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            content: { a: 1, b: 0, c: 0, d: 1, e: 7, f: 12, height: 16, width: 26 },
            frameId: 4,
          },
        ],
      });
    });

    it('masks a custom element whole when its closed root cannot be opened', () => {
      expect(
        runInPage(shadowPage, 'boxes', {
          setup: window => {
            attach('closed')(window);
          },
        })
      ).toStrictEqual({ fields: [{ height: 20, left: 7, top: 10, width: 30 }], owners: [] });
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
        '<iframe id="frame" src="https://pay.example.com/"></iframe>' +
        '<input id="pw" type="password"/>' +
        '</body></html>';

      expect(
        runInPage(xhtml, 'boxes', {
          contentType: 'application/xhtml+xml',
          frameIdOf: () => 8,
          setup: laidOut,
        })
      ).toStrictEqual({
        fields: [{ height: 20, left: 2, top: 10, width: 30 }],
        owners: [
          {
            box: { height: 20, left: 5, top: 10, width: 30 },
            content: { a: 1, b: 0, c: 0, d: 1, e: 7, f: 12, height: 16, width: 26 },
            frameId: 8,
          },
        ],
      });
      expect(
        runInPage(xhtml, 'target', { contentType: 'application/xhtml+xml', selector: '#pw' })
      ).toStrictEqual({ probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false } });
    });
  });

  describe('frame content geometry', () => {
    const emptyRect = { height: 0, left: 0, top: 0, width: 0 };
    const boxesFor = (
      html: string,
      styles: Readonly<Record<string, Readonly<Record<string, string>>>>,
      rects: Readonly<Record<string, TestRect>>,
      setup?: (window: JSDOM['window']) => void
    ): unknown =>
      runInPage(html, 'boxes', {
        frameIdOf: () => 12,
        setup: window => {
          setup?.(window);
          stubGeometry(
            window,
            element => styles[element.getAttribute('id') ?? ''] ?? {},
            element => rects[element.getAttribute('id') ?? ''] ?? emptyRect
          );
        },
      });

    it('maps border, padding, translate, scale and zoom into the iframe content box', () => {
      const styles = {
        frame: {
          'border-bottom-width': '10px',
          'border-left-width': '10px',
          'border-right-width': '10px',
          'border-top-width': '10px',
          transform: 'translate(100px, 100px) scale(2, 3)',
          height: '170px',
          'padding-bottom': '5px',
          'padding-left': '5px',
          'padding-right': '5px',
          'padding-top': '5px',
          width: '270px',
          zoom: '2',
        },
      };
      const rects = { frame: { height: 1200, left: 40, top: 50, width: 1200 } };

      expect(boxesFor('<iframe id="frame"></iframe>', styles, rects)).toStrictEqual({
        fields: [],
        owners: [
          {
            box: rects.frame,
            content: { a: 4, b: 0, c: 0, d: 6, e: 100, f: 140, height: 170, width: 270 },
            frameId: 12,
          },
        ],
      });
    });

    it('accepts a 2D-compatible matrix3d transform', () => {
      const styles = {
        frame: {
          height: '50px',
          transform: 'matrix3d(0,1,0,0, -1,0,0,0, 0,0,1,0, 0,0,0,1)',
          width: '100px',
        },
      };
      const rects = { frame: { height: 100, left: 10, top: 20, width: 50 } };

      expect(boxesFor('<iframe id="frame"></iframe>', styles, rects)).toStrictEqual({
        fields: [],
        owners: [
          {
            box: rects.frame,
            content: { a: 0, b: 1, c: -1, d: 0, e: 60, f: 20, height: 50, width: 100 },
            frameId: 12,
          },
        ],
      });
    });

    it('composes individual rotate and scale properties', () => {
      const styles = {
        frame: {
          height: '50px',
          rotate: '90deg',
          scale: '2',
          width: '100px',
        },
      };
      const rects = { frame: { height: 200, left: 10, top: 20, width: 100 } };
      const result = boxesFor('<iframe id="frame"></iframe>', styles, rects) as {
        readonly owners: readonly {
          readonly box: TestRect;
          readonly content: {
            readonly a: number;
            readonly b: number;
            readonly c: number;
            readonly d: number;
            readonly e: number;
            readonly f: number;
            readonly height: number;
            readonly width: number;
          };
          readonly frameId: number;
        }[];
      };
      const [owner] = result.owners;

      expect(owner?.box).toStrictEqual(rects.frame);
      expect(owner?.frameId).toBe(12);
      expect(owner?.content).toMatchObject({ e: 110, f: 20, height: 50, width: 100 });
      expect(owner?.content.a).toBeCloseTo(0);
      expect(owner?.content.b).toBeCloseTo(2);
      expect(owner?.content.c).toBeCloseTo(-2);
      expect(owner?.content.d).toBeCloseTo(0);
    });

    it('includes transforms on shadow DOM ancestors', () => {
      const styles = {
        frame: { height: '50px', width: '100px' },
        host: { transform: 'scale(2)' },
      };
      const rects = { frame: { height: 100, left: 10, top: 20, width: 200 } };

      expect(
        boxesFor('<div id="host"></div>', styles, rects, window => {
          const host = window.document.querySelector('#host');

          if (host === null) {
            throw new Error('missing host');
          }

          const shadow = host.attachShadow({ mode: 'open' });
          shadow.innerHTML = '<iframe id="frame"></iframe>';
        })
      ).toStrictEqual({
        fields: [],
        owners: [
          {
            box: rects.frame,
            content: { a: 2, b: 0, c: 0, d: 2, e: 10, f: 20, height: 50, width: 100 },
            frameId: 12,
          },
        ],
      });
    });

    const unmappableCases: readonly (readonly [string, Readonly<Record<string, string>>])[] = [
      ['3D rotate', { transform: 'rotateX(30deg)' }],
      ['perspective matrix3d', { transform: 'matrix3d(1,0,0,0.001, 0,1,0,0, 0,0,1,0, 0,0,0,1)' }],
      ['3D translate', { transform: 'translateZ(10px)' }],
      ['3D scale', { transform: 'scale3d(1,1,2)' }],
      ['perspective', { perspective: '500px' }],
      ['offset path', { 'offset-path': 'path("M 0 0 L 10 10")' }],
      ['3D rotate property', { rotate: 'x 30deg' }],
      ['3D scale property', { scale: '1 1 2' }],
      ['3D translate property', { translate: '10px 20px 30px' }],
      ['geometry mismatch', {}],
    ];

    it('emits no content mapping for unmappable transforms and geometry mismatches', () => {
      for (const [name, extra] of unmappableCases) {
        const styles = {
          frame: { height: '50px', width: '100px', ...extra },
        };
        const rects = {
          frame: {
            height: 50,
            left: 10,
            top: 20,
            width: name === 'geometry mismatch' ? 200 : 100,
          },
        };

        expect(boxesFor('<iframe id="frame"></iframe>', styles, rects), name).toMatchObject({
          owners: [{ content: null, frameId: 12 }],
        });
      }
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

  it('names the frame a frame element hosts, and nothing for any other element', () => {
    const page =
      '<iframe id="pay" src="https://pay.example.com/"></iframe><button id="go">Go</button>';

    expect(runInPage(page, 'hosted', { frameIdOf: () => 12, selector: '#pay' })).toStrictEqual({
      frameId: 12,
    });
    expect(runInPage(page, 'hosted', { frameIdOf: () => 12, selector: '#go' })).toStrictEqual({});
  });

  it('asks for the hosted frame’s read grant when a call targets its frame element', async () => {
    const probe = fakeProbe({
      0: {
        frame: {
          origin: 'https://shop.example.com',
          parentFrameId: null,
          url: 'https://shop.example.com/',
        },
        hosted: { frameId: 12 },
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
        hosted: { frameId: 12 },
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
        hosted: { frameId: null },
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
          hosted: {},
          target: targets.shop,
        },
        4: {
          frame: { origin: PAY, owners: [], parentFrameId: 0, url: `${PAY}/` },
          hosted: {},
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
          hosted: {},
        },
        4: {
          frame: { origin: PAY, owners: [6], parentFrameId: 0, url: `${PAY}/` },
          hosted: { frameId: 6 },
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
          hosted: {},
        },
        4: {
          frame: { origin: PAY, owners: [6], parentFrameId: 0, url: `${PAY}/` },
          hosted: { frameId: 6 },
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
          hosted: {},
          target: PLAIN,
        },
        4: {
          frame: {
            origin: GITHUB,
            owners: [],
            parentFrameId: 0,
            url: `${GITHUB}/login/oauth/authorize?client_id=x`,
          },
          hosted: {},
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

  it('requires the main frame read grant for a Firefox screenshot targeting a child-frame ref', async () => {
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
        toolName: 'browser_take_screenshot',
      })
    ).resolves.toStrictEqual({
      failure: {
        items: [{ class: 'read', origin: SHOP }],
        kind: 'needs_permission',
      },
      ok: false,
    });
  });

  it('allows a Firefox child-frame screenshot when both the main and child frames are readable', async () => {
    await expect(
      preflightAgentCall({
        args: { target: 'e3' },
        authorized: [
          { class: 'read', origin: SHOP },
          { class: 'read', origin: PAY },
        ],
        consumeStepToken: () => ({ ok: false }),
        readWebMcpTools: noWebMcpTools,
        session: framedSession({ pay: PLAIN, shop: PLAIN }),
        sessionHandle: 'session-1',
        stepTokens: [],
        tabId: 7,
        toolName: 'browser_take_screenshot',
      })
    ).resolves.toStrictEqual({ class: 'read', ok: true, origin: PAY, targetOriginFrame: true });
  });
});

describe('isolated screenshot mask', () => {
  const frames = [
    { id: '0', origin: 'https://shop.example.com', url: 'https://shop.example.com/' },
    { id: '12', origin: 'https://pay.example.com', parentId: '0', url: 'https://pay.example.com/' },
  ];
  const owner = {
    box: { height: 200, left: 10, top: 20, width: 300 },
    content: { a: 1, b: 0, c: 0, d: 1, e: 10, f: 20, height: 200, width: 300 },
    frameId: 12,
  };
  const ERROR =
    'The tab’s frames could not be read, so no screenshot was returned. Try again once the page has loaded.';

  it('blacks out a frame the agent may not read', async () => {
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [owner] } } });

    await expect(
      readIsolatedScreenshotMask(probe, frames, ['https://shop.example.com'])
    ).resolves.toStrictEqual({
      boxes: [owner.box],
    });
  });

  it('shows a readable frame but still hides its sensitive fields at their page position', async () => {
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [owner] } },
      12: { boxes: { fields: [{ height: 10, left: 5, top: 6, width: 50 }], owners: [] } },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ boxes: [{ height: 10, left: 15, top: 26, width: 50 }] });
  });

  it('blacks out a frame element whose document was never seen', async () => {
    const unseen = { box: { height: 50, left: 0, top: 0, width: 50 }, frameId: null };
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [unseen] } } });

    await expect(
      readIsolatedScreenshotMask(probe, frames, ['https://shop.example.com'])
    ).resolves.toStrictEqual({ boxes: [unseen.box] });
  });

  it('returns no image when the page geometry cannot be read', async () => {
    await expect(
      maskIsolatedAgentScreenshot({
        capture: { ok: true, value: { dataUrl: 'data:image/png;base64,AAAA' } },
        frames,
        probe: fakeProbe({}),
        readableOrigins: ['https://shop.example.com'],
      })
    ).resolves.toMatchObject({ ok: false });
  });

  it('probes only the main frame and readable frames', async () => {
    const unreadableOwner = {
      box: { height: 40, left: 5, top: 7, width: 60 },
      content: { a: 1, b: 0, c: 0, d: 1, e: 5, f: 7, height: 40, width: 60 },
      frameId: 13,
    };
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
        ['https://shop.example.com', 'https://pay.example.com']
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
    const outerOwner = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: { a: 1, b: 0, c: 0, d: 1, e: 10, f: 20, height: 200, width: 300 },
      frameId: 12,
    };
    const innerOwner = {
      box: { height: 100, left: 30, top: 40, width: 200 },
      content: { a: 1, b: 0, c: 0, d: 1, e: 30, f: 40, height: 100, width: 200 },
      frameId: 24,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [outerOwner] } },
      12: { boxes: { fields: [], owners: [innerOwner] } },
      24: { boxes: { fields: [{ height: 5, left: 1, top: 2, width: 6 }], owners: [] } },
    });

    await expect(
      readIsolatedScreenshotMask(
        probe,
        [
          { id: '0', origin: 'https://shop.example.com', url: 'https://shop.example.com/' },
          {
            id: '12',
            origin: 'https://pay.example.com',
            parentId: '0',
            url: 'https://pay.example.com/',
          },
          {
            id: '24',
            origin: 'https://fields.example.com',
            parentId: '12',
            url: 'https://fields.example.com/',
          },
        ],
        ['https://shop.example.com', 'https://pay.example.com', 'https://fields.example.com']
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 5, left: 41, top: 62, width: 6 }] });
  });

  it('still probes the main frame when there are no child frames', async () => {
    const probeCalls: (readonly number[] | undefined)[] = [];
    const probe: IsolatedAgentProbe = (request, frameIds) => {
      probeCalls.push(frameIds);

      return fakeProbe({ 0: { boxes: { fields: [], owners: [] } } })(request, frameIds);
    };

    await expect(
      readIsolatedScreenshotMask(probe, [frames[0]!], ['https://shop.example.com'])
    ).resolves.toStrictEqual({ boxes: [] });
    expect(probeCalls).toStrictEqual([[0]]);
  });

  it('fails closed when a readable frame has no geometry', async () => {
    await expect(
      readIsolatedScreenshotMask(
        fakeProbe({ 0: { boxes: { fields: [], owners: [owner] } } }),
        frames,
        ['https://shop.example.com', 'https://pay.example.com']
      )
    ).resolves.toStrictEqual({ error: ERROR });
  });

  it('fails closed when the main frame is not covered by a read grant', async () => {
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [] } } });

    await expect(
      readIsolatedScreenshotMask(probe, frames, ['https://pay.example.com'])
    ).resolves.toStrictEqual({ error: ERROR });
  });

  it('fails closed when the main frame is missing from the frame list', async () => {
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [] } } });

    await expect(
      readIsolatedScreenshotMask(probe, [frames[1]!], ['https://shop.example.com'])
    ).resolves.toStrictEqual({ error: ERROR });
  });

  it('clips child fields to the iframe content box and maps border/padding insets', async () => {
    const bordered = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: { a: 1, b: 0, c: 0, d: 1, e: 25, f: 35, height: 170, width: 270 },
      frameId: 12,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [bordered] } },
      12: {
        boxes: {
          fields: [
            { height: 10, left: 5, top: 6, width: 50 },
            { height: 20, left: 260, top: 160, width: 20 },
            { height: 10, left: 280, top: 10, width: 10 },
          ],
          owners: [],
        },
      },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({
      boxes: [
        { height: 10, left: 30, top: 41, width: 50 },
        { height: 10, left: 285, top: 195, width: 10 },
      ],
    });
  });

  it('maps child fields through a scaled and zoomed iframe content transform', async () => {
    const scaled = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: { a: 2, b: 0, c: 0, d: 3, e: 40, f: 50, height: 50, width: 100 },
      frameId: 12,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [scaled] } },
      12: {
        boxes: {
          fields: [{ height: 10, left: 10, top: 5, width: 10 }],
          owners: [],
        },
      },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ boxes: [{ height: 30, left: 60, top: 65, width: 20 }] });
  });

  it('maps child fields through a rotated iframe content transform as an axis-aligned box', async () => {
    const rotated = {
      box: { height: 100, left: 0, top: 0, width: 100 },
      content: { a: 0, b: 1, c: -1, d: 0, e: 100, f: 0, height: 100, width: 100 },
      frameId: 12,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [rotated] } },
      12: {
        boxes: {
          fields: [{ height: 40, left: 10, top: 20, width: 30 }],
          owners: [],
        },
      },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ boxes: [{ height: 30, left: 40, top: 10, width: 40 }] });
  });

  it('maps withheld nested frame boxes through the readable ancestor transform', async () => {
    const scaled = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: { a: 2, b: 0, c: 0, d: 2, e: 10, f: 20, height: 100, width: 100 },
      frameId: 12,
    };
    const withheld = {
      box: { height: 10, left: 5, top: 6, width: 20 },
      content: null,
      frameId: 24,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [scaled] } },
      12: { boxes: { fields: [], owners: [withheld] } },
    });

    await expect(
      readIsolatedScreenshotMask(
        probe,
        [
          ...frames,
          {
            id: '24',
            origin: 'https://ads.example.com',
            parentId: '12',
            url: 'https://ads.example.com/',
          },
        ],
        ['https://shop.example.com', 'https://pay.example.com']
      )
    ).resolves.toStrictEqual({ boxes: [{ height: 20, left: 20, top: 32, width: 40 }] });
  });

  it('masks the whole outer owner when a transform is not 2D-mappable', async () => {
    const unmappable = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: null,
      frameId: 12,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [unmappable] } },
      12: {
        boxes: {
          fields: [{ height: 10, left: 5, top: 6, width: 50 }],
          owners: [],
        },
      },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ boxes: [unmappable.box] });
  });

  it('does not mask an unmappable owner whose readable subtree has nothing to hide', async () => {
    const unmappable = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: null,
      frameId: 12,
    };
    const probe = fakeProbe({
      0: { boxes: { fields: [], owners: [unmappable] } },
      12: { boxes: { fields: [], owners: [] } },
    });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ boxes: [] });
  });

  it('fails closed when an unmappable owner hides a readable frame without geometry', async () => {
    const unmappable = {
      box: { height: 200, left: 10, top: 20, width: 300 },
      content: null,
      frameId: 12,
    };
    const probe = fakeProbe({ 0: { boxes: { fields: [], owners: [unmappable] } } });

    await expect(
      readIsolatedScreenshotMask(probe, frames, [
        'https://shop.example.com',
        'https://pay.example.com',
      ])
    ).resolves.toStrictEqual({ error: ERROR });
  });
});
