/* eslint-disable import/no-nodejs-modules, max-lines, no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion, vitest/no-conditional-in-test -- the probe is page-side source; running that exact string against a test DOM is the point, and the fixture branches per shadow-root mode */
import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION } from './browser-agent-probes';

/*
 * The presence probe is page-side source: it runs in the tab's isolated world.
 * These tests execute that exact expression against a real DOM (jsdom) with
 * open and closed shadow roots, so a walk that stops at `document` fails here
 * instead of silently letting a web component's password field through.
 */

const PAYLOAD_SCHEMA = { closed: false, present: false };

type Payload = typeof PAYLOAD_SCHEMA;

const probe = (build: (document: Document, window: JSDOM['window']) => void): Payload => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const { document } = dom.window;

  build(document, dom.window);

  // Same expression the extension sends; only the globals it needs are bound.
  const run = new Function('document', `return ${SENSITIVE_FIELD_PRESENCE_PROBE_EXPRESSION};`);

  return JSON.parse(String(run(document))) as Payload;
};

const attach = (document: Document, mode: ShadowRootMode, html: string): void => {
  const host = document.createElement('my-widget');

  document.body.append(host);
  host.attachShadow({ mode }).innerHTML = html;
};

describe('sensitive field presence probe', () => {
  it('sees a password field in the page itself', () => {
    expect(
      probe(document => {
        const input = document.createElement('input');

        input.type = 'password';
        document.body.append(input);
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('sees a password field inside an open shadow root', () => {
    expect(
      probe(document => {
        attach(document, 'open', '<label>Pin<input type="password"></label>');
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('sees a card field two open shadow roots deep', () => {
    expect(
      probe(document => {
        attach(document, 'open', '<inner-widget><span slot="x"></span></inner-widget>');

        const [host] = [...document.querySelectorAll('my-widget')];
        const inner = host?.shadowRoot?.querySelector('inner-widget');

        inner?.attachShadow({ mode: 'open' }).append(
          ((): Element => {
            const input = document.createElement('input');

            input.setAttribute('autocomplete', 'cc-number');

            return input;
          })()
        );
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('reports a custom element with a closed root as possibly sensitive', () => {
    expect(
      probe(document => {
        attach(document, 'closed', '<input type="password">');
      })
    ).toStrictEqual({ closed: true, present: false });
  });

  it('sees a password field inside a readable closed shadow root on a built-in host', () => {
    expect(
      probe((document, window) => {
        const host = document.createElement('div');

        document.body.append(host);
        const root = host.attachShadow({ mode: 'closed' });

        root.innerHTML = '<input type="password">';
        const roots = new Map<Element, ShadowRoot>([[host, root]]);

        Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
          configurable: true,
          get(this: Element) {
            return roots.get(this) ?? null;
          },
        });
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('scans a readable closed shadow root on a custom element instead of reporting closed', () => {
    expect(
      probe((document, window) => {
        const host = document.createElement('my-widget');

        document.body.append(host);
        const root = host.attachShadow({ mode: 'closed' });

        root.innerHTML = '<input type="password">';
        const roots = new Map<Element, ShadowRoot>([[host, root]]);

        Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
          configurable: true,
          get(this: Element) {
            return roots.get(this) ?? null;
          },
        });
      })
    ).toStrictEqual({ closed: false, present: true });
  });

  it('stays plain when a readable closed shadow root holds no sensitive field', () => {
    expect(
      probe((document, window) => {
        const host = document.createElement('div');

        document.body.append(host);
        const root = host.attachShadow({ mode: 'closed' });

        root.innerHTML = '<p>hello</p>';
        const roots = new Map<Element, ShadowRoot>([[host, root]]);

        Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
          configurable: true,
          get(this: Element) {
            return roots.get(this) ?? null;
          },
        });
      })
    ).toStrictEqual({ closed: false, present: false });
  });

  it('does not report a shadowless custom element as closed when closed roots are readable', () => {
    expect(
      probe((document, window) => {
        const host = document.createElement('my-widget');

        document.body.append(host);
        Object.defineProperty(window.Element.prototype, 'openOrClosedShadowRoot', {
          configurable: true,
          get() {
            return null;
          },
        });
      })
    ).toStrictEqual({ closed: false, present: false });
  });

  it('reads a built-in closed shadow host through chrome.dom.openOrClosedShadowRoot', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

    try {
      expect(
        probe(document => {
          const host = document.createElement('div');

          document.body.append(host);
          const root = host.attachShadow({ mode: 'closed' });

          root.innerHTML = '<input type="password">';
          Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: {
              dom: {
                openOrClosedShadowRoot(node: Node) {
                  return node === host ? root : null;
                },
              },
            },
          });
        })
      ).toStrictEqual({ closed: false, present: true });
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Object.defineProperty(globalThis, 'chrome', previous);
      }
    }
  });

  it('does not report a shadowless custom element as closed through chrome.dom', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

    try {
      expect(
        probe(document => {
          const host = document.createElement('my-widget');

          document.body.append(host);
          Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: { dom: { openOrClosedShadowRoot: () => null } },
          });
        })
      ).toStrictEqual({ closed: false, present: false });
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Object.defineProperty(globalThis, 'chrome', previous);
      }
    }
  });

  it('falls back to open shadow roots when chrome.dom.openOrClosedShadowRoot throws', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

    try {
      expect(
        probe(document => {
          const openHost = document.createElement('div');

          document.body.append(openHost);
          openHost.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
          Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: {
              dom: {
                openOrClosedShadowRoot() {
                  throw new Error('closed roots unavailable');
                },
              },
            },
          });
        })
      ).toStrictEqual({ closed: false, present: true });
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Object.defineProperty(globalThis, 'chrome', previous);
      }
    }
  });

  it('falls back to open shadow roots when chrome.dom.openOrClosedShadowRoot returns null', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

    try {
      expect(
        probe(document => {
          const openHost = document.createElement('div');

          document.body.append(openHost);
          openHost.attachShadow({ mode: 'open' }).innerHTML = '<input type="password">';
          Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: { dom: { openOrClosedShadowRoot: () => null } },
          });
        })
      ).toStrictEqual({ closed: false, present: true });
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Object.defineProperty(globalThis, 'chrome', previous);
      }
    }
  });

  it('reports a custom element as closed when chrome.dom.openOrClosedShadowRoot throws', () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');

    try {
      expect(
        probe(document => {
          const host = document.createElement('my-widget');

          document.body.append(host);
          host.attachShadow({ mode: 'closed' }).innerHTML = '<input type="password">';
          Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: {
              dom: {
                openOrClosedShadowRoot() {
                  throw new Error('closed roots unavailable');
                },
              },
            },
          });
        })
      ).toStrictEqual({ closed: true, present: false });
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'chrome');
      } else {
        Object.defineProperty(globalThis, 'chrome', previous);
      }
    }
  });

  it('does not treat a non-HTML hyphenated element as a closed custom element', () => {
    expect(
      probe(document => {
        const element = document.createElementNS('http://www.w3.org/2000/svg', 'my-shape');

        document.body.append(element);
      })
    ).toStrictEqual({ closed: false, present: false });
  });

  it('stays plain on a page with no protected field and no custom element', () => {
    expect(
      probe(document => {
        const input = document.createElement('input');

        input.type = 'email';
        document.body.append(input);
      })
    ).toStrictEqual({ closed: false, present: false });
  });
});
