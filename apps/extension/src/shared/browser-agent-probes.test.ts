/* eslint-disable max-lines, vitest/max-expects, vitest/no-conditional-in-test, require-await, typescript/require-await -- Probe fixtures branch on CDP methods, assert each round trip, and satisfy async session contracts. */
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import {
  KEEP_CLOSED_ROOT_FUNCTION,
  boundedDocumentExpression,
  classifyFocusedElement,
  classifyProbeValue,
  classifyTargetElement,
  createIsolatedWorldCache,
  frameExecutionContext,
  invalidateIsolatedWorldCache,
  readFrameAgentProbes,
  sensitiveTargetsOf,
  targetArgumentsOf,
} from './browser-agent-probes';
import type { BrowserToolPageSession } from './browser-tool-snapshot';

interface RecordedSend {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
  readonly sessionId?: string;
}

const PASSWORD = JSON.stringify({ fields: [{ kind: 'password' }], paymentFormSubmit: false });
const CLEAN = JSON.stringify({ fields: [], paymentFormSubmit: false });

/** A target resolver that never resolves a target; debugger-path tests classify focus without one. */
const unresolvedTarget = (): Promise<undefined> =>
  // eslint-disable-next-line unicorn/no-useless-undefined -- the session contract's target resolution result is undefined
  Promise.resolve(undefined);

/** A page whose one secret sits in a closed shadow root: the probe finds it once `keptRoots` were handed over. */
const answerWithClosedRoot = (
  params: Record<string, unknown> | undefined,
  keptRoots: number
): Record<string, unknown> => {
  // Only the read of the document takes a handle.
  if (params?.['objectGroup'] !== undefined) {
    return { result: { objectId: 'document-1' } };
  }

  const answer = keptRoots === 0 ? { hidden: ['gone'], unproven: true } : { hidden: ['secret'] };

  return { result: { value: JSON.stringify(answer) } };
};

const createSession = (
  handlers: Record<
    string,
    (params: Record<string, unknown> | undefined) => Record<string, unknown>
  >,
  resolveTarget: (
    target: string
  ) => Promise<{ backendNodeId: number; kind: 'ref'; ref: string } | undefined> = target =>
    Promise.resolve(target === 'e12' ? { backendNodeId: 12, kind: 'ref', ref: 'e12' } : undefined)
): {
  readonly sends: RecordedSend[];
  readonly session: Pick<BrowserToolPageSession, 'probeWorlds' | 'resolveTarget' | 'send'>;
} => {
  const sends: RecordedSend[] = [];

  return {
    sends,
    session: {
      resolveTarget,
      send: (method, params, sessionId) => {
        sends.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) });

        const handler = handlers[method];

        return handler === undefined
          ? Promise.reject(new Error(`unexpected CDP method ${method}`))
          : Promise.resolve(handler(params));
      },
    },
  };
};

const targetHandlers = (overrides: Record<string, () => Record<string, unknown>> = {}) => ({
  'DOM.resolveNode': () => ({ object: { objectId: 'obj-9' } }),
  'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
  'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main' } } }),
  'Runtime.callFunctionOn': () => ({ result: { value: PASSWORD } }),
  ...overrides,
});

const focusedHandlers = (
  overrides: Record<
    string,
    (params: Record<string, unknown> | undefined) => Record<string, unknown>
  > = {}
) => ({
  'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
  'Runtime.evaluate': () => ({ result: { value: PASSWORD } }),
  'Runtime.releaseObject': () => ({}),
  ...overrides,
});

/** Queries a required fixture element, so tests never branch on a missing fixture. */
const queryElement = <ElementType extends Element>(
  document: Document,
  selector: string
): ElementType => {
  const element = document.querySelector<ElementType>(selector);

  if (element === null) {
    throw new Error(`no fixture element ${selector}`);
  }

  return element;
};

/** Reads a same-origin frame document, so tests never branch on a missing document. */
const contentDocumentOf = (frame: HTMLIFrameElement): Document => {
  const document = frame.contentDocument;

  if (document === null) {
    throw new Error('expected a same-origin iframe document');
  }

  return document;
};

/** A `contentDocument` getter emulating unreadable cross-origin frame access. */
const unreadableContentDocument = (behavior: 'null' | 'throws') => (): Document | null => {
  if (behavior === 'throws') {
    throw new Error('cross-origin access denied');
  }

  return null;
};

/** Emulates `Runtime.evaluate` with `returnByValue: false`: strings come back inline, DOM nodes as handles. */
const evaluateDomHandlers = (
  dom: JSDOM,
  overrides: Record<
    string,
    (params: Record<string, unknown> | undefined) => Record<string, unknown>
  > = {}
) =>
  focusedHandlers({
    'DOM.describeNode': () => ({ node: { backendNodeId: 41, nodeName: 'IFRAME' } }),
    'Runtime.evaluate': params => {
      // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-type-assertion -- runs the page-side probe source against a real DOM
      const run = new Function('document', `return (${String(params?.['expression'])})`) as (
        document: Document
      ) => unknown;
      const value = run(dom.window.document);

      return value !== null && typeof value === 'object'
        ? { result: { objectId: 'obj-focused' } }
        : { result: { value } };
    },
    ...overrides,
  });

describe('sensitive target arguments', () => {
  it('collects every target key and fill_form target once in argument order', () => {
    expect(
      sensitiveTargetsOf('browser_fill_form', {
        fields: [{ target: 'e2' }, { target: 'e1' }],
        startTarget: 'e3',
        target: 'e1',
      })
    ).toStrictEqual(['e1', 'e3', 'e2']);
  });

  it('extracts fill_form targets despite non-string properties and malformed entries', () => {
    const args = {
      fields: [
        { element: 7, name: false, target: 'e2', type: null, value: true },
        { target: 'e1', value: 42 },
        'not-a-field',
        null,
        { target: '', value: 'x' },
        { target: 'e2', value: { nested: true } },
      ],
    };

    expect(targetArgumentsOf(args, ['target'])).toStrictEqual(['e2', 'e1']);
    expect(sensitiveTargetsOf('browser_fill_form', args)).toStrictEqual(['e2', 'e1']);
  });
});

describe('page-side target probe source', () => {
  it('classifies a focused label by the password field it names', async () => {
    const dom = new JSDOM(
      '<!doctype html><body><form><label id="pw-label">Password <input type="password"></label></form></body>'
    );
    const label = queryElement<HTMLElement>(dom.window.document, '#pw-label');

    Object.defineProperty(dom.window.document, 'activeElement', {
      configurable: true,
      value: label,
    });
    const { sends, session } = createSession(evaluateDomHandlers(dom));

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
  });
});

describe('sensitive classification', () => {
  it('classifies a well-formed payload or says the element is plain', () => {
    expect(classifyProbeValue(PASSWORD)).toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(
      classifyProbeValue(
        JSON.stringify({ fields: [{ kind: 'payment' }], paymentFormSubmit: false })
      )
    ).toMatchObject({
      kind: 'sensitive',
    });
    expect(
      classifyProbeValue(JSON.stringify({ fields: [], paymentFormSubmit: true }))
    ).toMatchObject({ kind: 'sensitive' });
    expect(classifyProbeValue(CLEAN)).toStrictEqual({ kind: 'plain' });
  });

  it('classifies submission of a payment form and fails closed without membership', () => {
    const inForm = JSON.stringify({
      fields: [],
      inPaymentForm: true,
      paymentFormSubmit: false,
    });
    const outside = JSON.stringify({
      fields: [],
      inPaymentForm: false,
      paymentFormSubmit: false,
    });
    const missing = JSON.stringify({ fields: [], paymentFormSubmit: false });

    expect(classifyProbeValue(inForm, { submitsForm: true })).toStrictEqual({
      kind: 'sensitive',
      reason: 'submitting a form with payment fields',
    });
    expect(classifyProbeValue(outside, { submitsForm: true })).toStrictEqual({ kind: 'plain' });
    expect(classifyProbeValue(inForm)).toStrictEqual({ kind: 'plain' });
    expect(classifyProbeValue(missing, { submitsForm: true }).kind).toBe('unknown');
  });

  it('classifies CDP targets from the DOM payment-form ownership the probe reports', async () => {
    const dom = new JSDOM(
      '<!doctype html><body>' +
        '<form id="checkout"><input id="name" name="name"><input name="card-number"></form>' +
        '<form id="plain"><input id="email" name="email" form="checkout"><button id="go">Go</button></form>' +
        '<form><input name="card-number"><input id="moved" name="name" form="plain"></form>' +
        '<input id="loose" name="name">' +
        '</body>'
    );
    const elements = new Map<string, Element>([
      ['obj-name', queryElement(dom.window.document, '#name')],
      ['obj-email', queryElement(dom.window.document, '#email')],
      ['obj-go', queryElement(dom.window.document, '#go')],
      ['obj-moved', queryElement(dom.window.document, '#moved')],
      ['obj-loose', queryElement(dom.window.document, '#loose')],
    ]);
    const { session } = createSession({
      'Runtime.callFunctionOn': params => {
        const element = elements.get(String(params?.['objectId']));

        if (element === undefined) {
          throw new Error(`unexpected probe object ${String(params?.['objectId'])}`);
        }

        // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-type-assertion -- runs the page-side probe source against a real DOM element
        const load = new Function(`return (${String(params?.['functionDeclaration'])})`) as () => (
          this: Element
        ) => string;

        return { result: { value: load().call(element) } };
      },
    });
    const classify = (objectId: string, submitsForm: boolean) =>
      classifyTargetElement(
        session,
        'e12',
        'main',
        { backendNodeId: 12, kind: 'ref', objectId, ref: 'e12' },
        undefined,
        { submitsForm }
      );

    await expect(classify('obj-name', true)).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'submitting a form with payment fields',
    });
    await expect(classify('obj-email', true)).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'submitting a form with payment fields',
    });
    await expect(classify('obj-name', false)).resolves.toStrictEqual({ kind: 'plain' });
    await expect(classify('obj-go', true)).resolves.toStrictEqual({ kind: 'plain' });
    await expect(classify('obj-moved', true)).resolves.toStrictEqual({ kind: 'plain' });
    await expect(classify('obj-loose', true)).resolves.toStrictEqual({ kind: 'plain' });
  });

  // Every failure shape must count as sensitive: only a fully parsed probe that positively describes an ordinary field may be plain.
  it.each([
    ['no text', null],
    ['a non-string value', { fields: [] }],
    ['malformed JSON', '{not json'],
    ['a JSON scalar', '"text"'],
    ['missing keys', '{}'],
    ['a wrong field type', JSON.stringify({ fields: 'password' })],
    ['an unknown field kind', JSON.stringify({ fields: [{ kind: 'bogus' }] })],
  ])('treats %s as sensitive, never plain', (_label, value) => {
    expect(classifyProbeValue(value).kind).not.toBe('plain');
  });

  it('treats every target-probe failure as sensitive', async () => {
    const failures = [
      createSession(targetHandlers(), () => Promise.reject(new Error('resolve failed'))),
      createSession(targetHandlers({ 'DOM.resolveNode': () => ({ object: {} }) })),
      createSession(targetHandlers({ 'Page.createIsolatedWorld': () => ({}) })),
      createSession(targetHandlers({ 'Page.getFrameTree': () => ({}) })),
      createSession(targetHandlers({ 'Runtime.callFunctionOn': () => ({ result: {} }) })),
      createSession(
        targetHandlers({ 'Runtime.callFunctionOn': () => ({ result: { value: '{x' } }) })
      ),
      createSession(
        targetHandlers({
          'Runtime.callFunctionOn': () => {
            throw new Error('probe failed');
          },
        })
      ),
    ];

    for (const { session } of failures) {
      // eslint-disable-next-line no-await-in-loop -- each failure shape is independent
      const verdict = await classifyTargetElement(session, 'e12');

      expect(verdict.kind).not.toBe('plain');
    }
  });

  it('classifies a focused field in the isolated world in two round-trips', async () => {
    const { sends, session } = createSession(focusedHandlers());
    const verdict = await classifyFocusedElement(session, 'main');

    expect(verdict).toStrictEqual({ kind: 'sensitive', reason: 'typing a password' });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
    expect(sends[0]?.params).toStrictEqual({
      frameId: 'main',
      grantUniveralAccess: false,
      worldName: 'kilo-agent-probe',
    });
    expect(sends[1]?.params).toMatchObject({ contextId: 9, returnByValue: false });
    expect(String(sends[1]?.params?.['expression'])).toMatch(
      /activeElement[\s\S]*paymentFormSubmit/
    );
  });

  it('resolves the main frame only when the caller does not supply its id', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'fallback-frame' } } }),
      })
    );

    await expect(classifyFocusedElement(session)).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(sends[0]).toStrictEqual({ method: 'Page.getFrameTree', params: undefined });
    expect(sends[1]?.params).toMatchObject({ frameId: 'fallback-frame' });
  });

  it('treats every focused-probe failure as sensitive', async () => {
    const failures = [
      createSession(focusedHandlers({ 'Page.createIsolatedWorld': () => ({}) })),
      createSession(focusedHandlers({ 'Runtime.evaluate': () => ({ result: {} }) })),
      createSession(
        focusedHandlers({
          'Runtime.evaluate': () => ({
            exceptionDetails: { text: 'TypeError' },
            result: { value: PASSWORD },
          }),
        })
      ),
      createSession(focusedHandlers({ 'Runtime.evaluate': () => ({ result: { value: '{}' } }) })),
      createSession(focusedHandlers({ 'Runtime.evaluate': () => ({ result: { value: null } }) })),
      createSession(focusedHandlers({ 'Runtime.evaluate': () => ({ result: 'not an object' }) })),
      createSession(focusedHandlers({ 'Runtime.evaluate': () => ({ result: { objectId: 7 } }) })),
      createSession(
        focusedHandlers({
          'DOM.describeNode': () => ({ node: { nodeName: 'VIDEO' } }),
          'Runtime.evaluate': () => ({ result: { objectId: 'obj-focused' } }),
        })
      ),
      createSession(
        focusedHandlers({
          'DOM.describeNode': () => ({ node: { nodeName: 'IFRAME' } }),
          'Runtime.evaluate': () => ({ result: { objectId: 'obj-focused' } }),
        })
      ),
      createSession(
        focusedHandlers({
          'Runtime.evaluate': () => {
            throw new Error('evaluate failed');
          },
        })
      ),
    ];

    for (const { session } of failures) {
      // eslint-disable-next-line no-await-in-loop -- each failure shape is independent
      const verdict = await classifyFocusedElement(session, 'main');

      expect(verdict.kind).not.toBe('plain');
    }
  });

  it('treats an unreadable main frame fallback as sensitive', async () => {
    const { session } = createSession(
      focusedHandlers({
        'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
        'Page.getFrameTree': () => ({}),
      })
    );

    await expect(classifyFocusedElement(session)).resolves.toMatchObject({ kind: 'unknown' });
  });

  it('classifies a valid clean focused probe as plain', async () => {
    const { session } = createSession(
      focusedHandlers({
        'Runtime.evaluate': () => ({ result: { value: CLEAN } }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({ kind: 'plain' });
  });

  it('classifies the focused element by evaluating the probe expression against the DOM', async () => {
    const dom = new JSDOM(
      '<!doctype html><body><input id="plain" type="text"><input id="pw" type="password"></body>'
    );
    const { session } = createSession(evaluateDomHandlers(dom));
    const plain = queryElement<HTMLElement>(dom.window.document, '#plain');
    const password = queryElement<HTMLElement>(dom.window.document, '#pw');

    plain.focus();
    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      kind: 'plain',
    });

    password.focus();
    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
  });

  it('descends open shadow roots to classify a focused password field inside a shadow host', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
    const host = queryElement<HTMLElement>(dom.window.document, '#host');
    const shadow = host.attachShadow({ mode: 'open' });
    const inner = dom.window.document.createElement('input');

    inner.type = 'password';
    shadow.append(inner);
    Object.defineProperty(dom.window.document, 'activeElement', {
      configurable: true,
      value: host,
    });
    Object.defineProperty(shadow, 'activeElement', {
      configurable: true,
      value: inner,
    });
    const { session } = createSession(evaluateDomHandlers(dom));

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
  });

  it('fails closed when the focused element hosts an unreadable closed shadow root', async () => {
    const customDom = new JSDOM('<!doctype html><body><my-login id="host"></my-login></body>');
    const customHost = queryElement<HTMLElement>(customDom.window.document, '#host');

    customHost.attachShadow({ mode: 'closed' }).innerHTML = '<input type="password">';
    Object.defineProperty(customDom.window.document, 'activeElement', {
      configurable: true,
      value: customHost,
    });
    const customSession = createSession(evaluateDomHandlers(customDom)).session;

    await expect(classifyFocusedElement(customSession, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });

    const builtinDom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
    const builtinHost = queryElement<HTMLElement>(builtinDom.window.document, '#host');

    builtinHost.attachShadow({ mode: 'closed' }).innerHTML = '<input type="password">';
    Object.defineProperty(builtinDom.window.document, 'activeElement', {
      configurable: true,
      value: builtinHost,
    });
    const builtinSession = createSession(evaluateDomHandlers(builtinDom)).session;

    await expect(classifyFocusedElement(builtinSession, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });

    const focusableHostDom = new JSDOM(
      '<!doctype html><body><div id="host" tabindex="0"></div></body>'
    );
    const focusableHost = queryElement<HTMLElement>(focusableHostDom.window.document, '#host');

    focusableHost.attachShadow({ mode: 'closed' }).innerHTML = '<input type="password">';
    Object.defineProperty(focusableHostDom.window.document, 'activeElement', {
      configurable: true,
      value: focusableHost,
    });
    const focusableClosedSession = createSession(
      evaluateDomHandlers(focusableHostDom, {
        'DOM.describeNode': () => ({
          node: { nodeName: 'DIV', shadowRoots: [{ shadowRootType: 'closed' }] },
        }),
      })
    ).session;

    await expect(classifyFocusedElement(focusableClosedSession, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });
  });

  it('inspects document.body via DOM.describeNode to fail closed on a closed shadow root while keeping plain body plain', async () => {
    const closedBodyDom = new JSDOM('<!doctype html><body><slot></slot></body>');
    closedBodyDom.window.document.body.attachShadow({ mode: 'closed' }).innerHTML =
      '<input type="password">';
    Object.defineProperty(closedBodyDom.window.document, 'activeElement', {
      configurable: true,
      value: closedBodyDom.window.document.body,
    });
    const closedBodySession = createSession(
      evaluateDomHandlers(closedBodyDom, {
        'DOM.describeNode': () => ({
          node: { nodeName: 'BODY', shadowRoots: [{ shadowRootType: 'closed' }] },
        }),
      })
    ).session;

    await expect(classifyFocusedElement(closedBodySession, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });

    const plainBodyDom = new JSDOM('<!doctype html><body><p>Hello</p></body>');
    Object.defineProperty(plainBodyDom.window.document, 'activeElement', {
      configurable: true,
      value: plainBodyDom.window.document.body,
    });
    const plainBodySession = createSession(
      evaluateDomHandlers(plainBodyDom, {
        'DOM.describeNode': () => ({
          node: { nodeName: 'BODY' },
        }),
        'Runtime.callFunctionOn': () => ({
          result: { value: JSON.stringify({ fields: [], paymentFormSubmit: false }) },
        }),
      })
    ).session;

    await expect(classifyFocusedElement(plainBodySession, 'main')).resolves.toStrictEqual({
      kind: 'plain',
    });
  });

  it('walks into a same-origin focused frame to classify its focused field', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');
    // eslint-disable-next-line react/iframe-missing-sandbox -- a same-origin fixture frame whose document the test writes directly
    const iframe = dom.window.document.createElement('iframe');

    dom.window.document.body.append(iframe);
    const innerDocument = contentDocumentOf(iframe);

    innerDocument.body.innerHTML = '<input id="inner" type="password">';
    const inner = queryElement<HTMLElement>(innerDocument, '#inner');

    inner.focus();
    iframe.focus();
    const { sends, session } = createSession(evaluateDomHandlers(dom));

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
  });

  it.each(['null', 'throws'] as const)(
    'marks a focused cross-origin frame sensitive when contentDocument %s',
    async behavior => {
      const dom = new JSDOM('<!doctype html><body></body>');
      // eslint-disable-next-line react/iframe-missing-sandbox -- an unreadable frame fixture whose contentDocument is overridden
      const iframe = dom.window.document.createElement('iframe');

      dom.window.document.body.append(iframe);
      Object.defineProperty(iframe, 'contentDocument', {
        configurable: true,
        get: unreadableContentDocument(behavior),
      });
      iframe.focus();
      const { sends, session } = createSession(evaluateDomHandlers(dom));

      await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
        frameBackendNodeId: 41,
        kind: 'sensitive',
        reason: 'typing into a field inside a frame the page cannot read',
      });
      expect(sends.map(entry => entry.method)).toStrictEqual([
        'Page.createIsolatedWorld',
        'Runtime.evaluate',
        'DOM.describeNode',
        'Runtime.releaseObject',
      ]);
      expect(sends[3]?.params).toStrictEqual({ objectId: 'obj-focused' });
    }
  );

  it('treats a focused frame with a lowercase tagName as an unreadable frame', async () => {
    const dom = new JSDOM(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><iframe id="frame"/></body></html>',
      { contentType: 'application/xhtml+xml' }
    );
    const iframe = queryElement<HTMLElement>(dom.window.document, '#frame');

    Object.defineProperty(iframe, 'contentDocument', { configurable: true, get: () => null });
    iframe.focus();
    const { session } = createSession(evaluateDomHandlers(dom));

    expect(iframe.tagName).toBe('iframe');
    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      frameBackendNodeId: 41,
      kind: 'sensitive',
      reason: 'typing into a field inside a frame the page cannot read',
    });
  });

  it('treats a null focused element as sensitive', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');

    Object.defineProperty(dom.window.document, 'activeElement', {
      configurable: true,
      value: null,
    });
    const { session } = createSession(evaluateDomHandlers(dom));

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      cause: 'the probe returned no text',
      kind: 'unknown',
    });
  });

  it('marks a focused cross-origin frame sensitive with its owner node', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'DOM.describeNode': () => ({ node: { backendNodeId: 41, nodeName: 'IFRAME' } }),
        'Runtime.evaluate': () => ({ result: { objectId: 'obj-frame' } }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      frameBackendNodeId: 41,
      kind: 'sensitive',
      reason: 'typing into a field inside a frame the page cannot read',
    });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
      'DOM.describeNode',
      'Runtime.releaseObject',
    ]);
    expect(sends[3]?.params).toStrictEqual({ objectId: 'obj-frame' });
  });

  it('releases the focused frame handle exactly once when the description fails', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'DOM.describeNode': () => {
          throw new Error('description failed');
        },
        'Runtime.evaluate': () => ({ result: { objectId: 'obj-frame' } }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });
    expect(sends.filter(entry => entry.method === 'Runtime.releaseObject')).toStrictEqual([
      { method: 'Runtime.releaseObject', params: { objectId: 'obj-frame' } },
    ]);
  });

  it('releases the focused frame handle when evaluation reports an exception', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'Runtime.evaluate': () => ({
          exceptionDetails: { text: 'TypeError' },
          result: { objectId: 'obj-exception' },
        }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
      'Runtime.releaseObject',
    ]);
    expect(sends[2]?.params).toStrictEqual({ objectId: 'obj-exception' });
  });

  it('releases the focused frame handle when its owner has no backend node id', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'DOM.describeNode': () => ({ node: { nodeName: 'IFRAME' } }),
        'Runtime.evaluate': () => ({ result: { objectId: 'obj-frame' } }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });
    expect(sends.filter(entry => entry.method === 'Runtime.releaseObject')).toStrictEqual([
      { method: 'Runtime.releaseObject', params: { objectId: 'obj-frame' } },
    ]);
  });

  it('keeps the frame verdict when releasing the focused handle fails', async () => {
    const { sends, session } = createSession(
      focusedHandlers({
        'DOM.describeNode': () => ({ node: { backendNodeId: 41, nodeName: 'IFRAME' } }),
        'Runtime.evaluate': () => ({ result: { objectId: 'obj-frame' } }),
        'Runtime.releaseObject': () => {
          throw new Error('context destroyed');
        },
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toStrictEqual({
      frameBackendNodeId: 41,
      kind: 'sensitive',
      reason: 'typing into a field inside a frame the page cannot read',
    });
    expect(sends.filter(entry => entry.method === 'Runtime.releaseObject')).toStrictEqual([
      { method: 'Runtime.releaseObject', params: { objectId: 'obj-frame' } },
    ]);
  });
});

describe('isolated-world caching', () => {
  it('reuses one isolated world across probes on the same frame', async () => {
    let nextContextId = 9;
    const { sends, session } = createSession(
      focusedHandlers({
        'Page.createIsolatedWorld': () => ({ executionContextId: nextContextId++ }),
      })
    );

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });

    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(1);
    expect(
      sends
        .filter(entry => entry.method === 'Runtime.evaluate')
        .map(entry => entry.params?.['contextId'])
    ).toStrictEqual([9, 9]);
  });

  it('deduplicates concurrent isolated-world requests for one frame', async () => {
    const gate = Promise.withResolvers<Record<string, unknown>>();
    const sends: RecordedSend[] = [];
    const session = {
      resolveTarget: unresolvedTarget,
      send: async (method: string, params: Record<string, unknown> | undefined) => {
        sends.push({ method, params });

        if (method === 'Page.createIsolatedWorld') {
          return gate.promise;
        }

        if (method === 'Runtime.evaluate') {
          return { result: { value: PASSWORD } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    const first = classifyFocusedElement(session, 'main');
    const second = classifyFocusedElement(session, 'main');

    await Promise.resolve();
    await Promise.resolve();
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(1);
    gate.resolve({ executionContextId: 12 });

    await expect(first).resolves.toMatchObject({ kind: 'sensitive' });
    await expect(second).resolves.toMatchObject({ kind: 'sensitive' });
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(1);
  });

  it('deduplicates concurrent main-frame lookups across target probes', async () => {
    const gate = Promise.withResolvers<Record<string, unknown>>();
    const sends: RecordedSend[] = [];
    const session = {
      resolveTarget: (target: string) =>
        Promise.resolve(
          target === 'e12' ? { backendNodeId: 12, kind: 'ref' as const, ref: 'e12' } : undefined
        ),
      send: async (method: string, params: Record<string, unknown> | undefined) => {
        sends.push({ method, params });

        if (method === 'Page.getFrameTree') {
          return gate.promise;
        }

        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 9 };
        }

        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-9' } };
        }

        if (method === 'Runtime.callFunctionOn') {
          return { result: { value: PASSWORD } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    const first = classifyTargetElement(session, 'e12');
    const second = classifyTargetElement(session, 'e12');

    await Promise.resolve();
    await Promise.resolve();
    expect(sends.filter(entry => entry.method === 'Page.getFrameTree')).toHaveLength(1);
    gate.resolve({ frameTree: { frame: { id: 'main' } } });

    await expect(first).resolves.toMatchObject({ kind: 'sensitive' });
    await expect(second).resolves.toMatchObject({ kind: 'sensitive' });
    expect(sends.filter(entry => entry.method === 'Page.getFrameTree')).toHaveLength(1);
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(1);
  });

  it('keeps an in-flight main-frame lookup for subframe and child-session invalidations', async () => {
    const cache = createIsolatedWorldCache({ now: () => 0 });
    const gate = Promise.withResolvers<string>();
    const create = vi.fn(() => gate.promise);

    const first = cache.obtainMainFrameId(create);
    cache.invalidate('child');
    cache.invalidate(undefined, 'child-session');
    const second = cache.obtainMainFrameId(create);

    // eslint-disable-next-line vitest/prefer-called-once -- exact lookup count is the assertion.
    expect(create).toHaveBeenCalledTimes(1);
    gate.resolve('main');
    await expect(first).resolves.toBe('main');
    await expect(second).resolves.toBe('main');
    expect(cache.peekMainFrameId()).toBe('main');
  });

  it('does not cache a main frame id invalidated while its lookup is in flight', async () => {
    const gate = Promise.withResolvers<Record<string, unknown>>();
    let frameTreeCalls = 0;
    const session = {
      probeWorlds: undefined,
      resolveTarget: (target: string) =>
        Promise.resolve(
          target === 'e12' ? { backendNodeId: 12, kind: 'ref' as const, ref: 'e12' } : undefined
        ),
      send: async (method: string) => {
        if (method === 'Page.getFrameTree') {
          frameTreeCalls += 1;
          return frameTreeCalls === 1 ? gate.promise : { frameTree: { frame: { id: 'main' } } };
        }

        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 9 + frameTreeCalls };
        }

        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-9' } };
        }

        if (method === 'Runtime.callFunctionOn') {
          return { result: { value: PASSWORD } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    const pending = classifyTargetElement(session, 'e12');

    await Promise.resolve();
    await Promise.resolve();
    invalidateIsolatedWorldCache(session);
    gate.resolve({ frameTree: { frame: { id: 'main' } } });
    await expect(pending).resolves.toMatchObject({ kind: 'sensitive' });

    await expect(classifyTargetElement(session, 'e12')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    expect(frameTreeCalls).toBe(2);
  });

  it('classifies the focused element inline in one evaluation on a warm cache', async () => {
    const { sends, session } = createSession(focusedHandlers());

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    const warmStart = sends.length;
    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    expect(sends.slice(warmStart).map(entry => entry.method)).toStrictEqual(['Runtime.evaluate']);
  });

  it('caches the main frame id across target probes and forgets it when the cache is invalidated', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(classifyTargetElement(session, 'e12')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    await expect(classifyTargetElement(session, 'e12')).resolves.toMatchObject({
      kind: 'sensitive',
    });

    expect(sends.filter(entry => entry.method === 'Page.getFrameTree')).toHaveLength(1);
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(1);

    invalidateIsolatedWorldCache(session);
    await expect(classifyTargetElement(session, 'e12')).resolves.toMatchObject({
      kind: 'sensitive',
    });

    expect(sends.filter(entry => entry.method === 'Page.getFrameTree')).toHaveLength(2);
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(2);
  });

  it('uses a target the caller already resolved without resolving it again', async () => {
    let resolves = 0;
    const { session } = createSession(targetHandlers(), target => {
      resolves += 1;

      return Promise.resolve(
        target === 'e12' ? { backendNodeId: 12, kind: 'ref' as const, ref: 'e12' } : undefined
      );
    });

    await expect(
      classifyTargetElement(session, 'e12', 'main', {
        backendNodeId: 12,
        kind: 'ref',
        ref: 'e12',
      })
    ).resolves.toMatchObject({ kind: 'sensitive' });
    expect(resolves).toBe(0);
  });

  it('classifies a pre-resolved ref handle without resolving the node again', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(
      classifyTargetElement(session, 'e12', 'main', {
        backendNodeId: 12,
        kind: 'ref',
        objectId: 'obj-pre-resolved',
        ref: 'e12',
      })
    ).resolves.toStrictEqual({ kind: 'sensitive', reason: 'typing a password' });
    expect(sends.filter(entry => entry.method === 'DOM.resolveNode')).toStrictEqual([]);
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toStrictEqual([]);
    expect(sends.filter(entry => entry.method === 'Runtime.callFunctionOn')).toMatchObject([
      { method: 'Runtime.callFunctionOn', params: { objectId: 'obj-pre-resolved' } },
    ]);
  });

  it('fails closed on a malformed pre-resolved probe payload without retrying', async () => {
    const { sends, session } = createSession(
      targetHandlers({ 'Runtime.callFunctionOn': () => ({ result: { value: 42 } }) })
    );

    await expect(
      classifyTargetElement(session, 'e12', 'main', {
        backendNodeId: 12,
        kind: 'ref',
        objectId: 'obj-pre-resolved',
        ref: 'e12',
      })
    ).resolves.toStrictEqual({ cause: 'the probe returned no text', kind: 'unknown' });
    expect(sends.filter(entry => entry.method === 'DOM.resolveNode')).toStrictEqual([]);
    expect(sends.filter(entry => entry.method === 'Runtime.callFunctionOn')).toHaveLength(1);
  });

  it('falls back to resolving the node when the pre-resolved handle call throws', async () => {
    const { sends, session } = createSession({
      ...targetHandlers(),
      'Runtime.callFunctionOn': params => {
        if (params?.['objectId'] === 'obj-pre-resolved') {
          throw new Error('stale handle');
        }

        return { result: { value: PASSWORD } };
      },
    });

    await expect(
      classifyTargetElement(session, 'e12', 'main', {
        backendNodeId: 12,
        kind: 'ref',
        objectId: 'obj-pre-resolved',
        ref: 'e12',
      })
    ).resolves.toStrictEqual({ kind: 'sensitive', reason: 'typing a password' });
    expect(sends.filter(entry => entry.method === 'DOM.resolveNode')).toHaveLength(1);
    expect(sends.filter(entry => entry.method === 'Runtime.callFunctionOn')).toHaveLength(2);
  });

  it('scopes context invalidation to the session that reported the context', async () => {
    const cache = createIsolatedWorldCache();
    const create = () => Promise.resolve(42);

    await cache.resolve({ create, frameId: 'main' });
    await cache.resolve({ create, frameId: 'oopif', sessionId: 'child-session' });

    cache.invalidateContext(42, 'child-session');

    expect(cache.peek('main')).toBe(42);
    expect(cache.peek('oopif', 'child-session')).toBeUndefined();

    await cache.resolve({ create, frameId: 'oopif', sessionId: 'child-session' });
    cache.invalidateContext(42);

    expect(cache.peek('main')).toBeUndefined();
    expect(cache.peek('oopif', 'child-session')).toBe(42);
  });

  it('drops cached closed-root scans on expiry, invalidation, eviction and LRU eviction', async () => {
    let clock = 0;
    let nextContextId = 1;
    const cache = createIsolatedWorldCache({ maxEntries: 2, now: () => clock, ttlMs: 100 });
    const create = () => Promise.resolve(nextContextId++);
    const remember = (frameId: string, executionContextId: number): void => {
      const generation = cache.closedRootScanGeneration({ executionContextId, frameId });

      if (generation === undefined) {
        throw new Error('expected a live isolated world');
      }

      cache.rememberClosedRootScan({
        executionContextId,
        frameId,
        generation,
        result: 'none',
        revision: 7,
      });
    };
    const read = (frameId: string, executionContextId: number, revision = 7) =>
      cache.readClosedRootScan({ executionContextId, frameId, revision });
    const contextIdOf = (result: { readonly executionContextId: number | undefined }): number => {
      if (result.executionContextId === undefined) {
        throw new Error('expected an isolated world context');
      }

      return result.executionContextId;
    };

    const main = await cache.resolve({ create, frameId: 'main' });
    const mainContext = contextIdOf(main);
    remember('main', mainContext);
    expect(read('main', mainContext)).toBe('none');
    expect(read('main', mainContext, 8)).toBeUndefined();
    expect(read('main', mainContext + 1)).toBeUndefined();

    cache.invalidateClosedRootScan('main');
    expect(cache.peek('main')).toBe(mainContext);
    expect(read('main', mainContext)).toBeUndefined();
    remember('main', mainContext);

    clock = 100;
    const renewed = await cache.resolve({ create, frameId: 'main' });
    const renewedContext = contextIdOf(renewed);
    expect(renewed.cached).toBe(false);
    expect(renewedContext).not.toBe(mainContext);
    expect(read('main', mainContext)).toBeUndefined();
    remember('main', renewedContext);
    expect(read('main', renewedContext)).toBe('none');

    cache.evict('main');
    expect(read('main', renewedContext)).toBeUndefined();

    const frameA = await cache.resolve({ create, frameId: 'a' });
    const frameB = await cache.resolve({ create, frameId: 'b' });
    const contextA = contextIdOf(frameA);
    const contextB = contextIdOf(frameB);
    remember('a', contextA);
    remember('b', contextB);
    await cache.resolve({ create, frameId: 'a' });
    await cache.resolve({ create, frameId: 'c' });
    expect(read('a', contextA)).toBe('none');
    expect(read('b', contextB)).toBeUndefined();

    cache.invalidate('a');
    expect(read('a', contextA)).toBeUndefined();

    const child = await cache.resolve({
      create,
      frameId: 'child',
      sessionId: 'child-session',
    });
    const childContext = contextIdOf(child);
    const childGeneration = cache.closedRootScanGeneration({
      executionContextId: childContext,
      frameId: 'child',
      sessionId: 'child-session',
    });

    if (childGeneration === undefined) {
      throw new Error('expected a live child isolated world');
    }

    cache.rememberClosedRootScan({
      executionContextId: childContext,
      frameId: 'child',
      generation: childGeneration,
      result: 'kept',
      revision: 7,
      sessionId: 'child-session',
    });
    cache.invalidateContext(childContext, 'child-session');
    expect(
      cache.readClosedRootScan({
        executionContextId: childContext,
        frameId: 'child',
        revision: 7,
        sessionId: 'child-session',
      })
    ).toBeUndefined();
  });

  it('discards a scan remembered after its invalidation generation changed', async () => {
    const cache = createIsolatedWorldCache();
    const { executionContextId } = await cache.resolve({
      create: () => Promise.resolve(5),
      frameId: 'main',
    });

    if (executionContextId === undefined) {
      throw new Error('expected an isolated world context');
    }

    const generation = cache.closedRootScanGeneration({ executionContextId, frameId: 'main' });

    if (generation === undefined) {
      throw new Error('expected a live isolated world');
    }

    cache.invalidateClosedRootScan();
    const nextGeneration = cache.closedRootScanGeneration({
      executionContextId,
      frameId: 'main',
    });

    expect(nextGeneration).not.toBe(generation);
    cache.rememberClosedRootScan({
      executionContextId,
      frameId: 'main',
      generation,
      result: 'none',
      revision: 3,
    });
    expect(
      cache.readClosedRootScan({ executionContextId, frameId: 'main', revision: 3 })
    ).toBeUndefined();

    if (nextGeneration === undefined) {
      throw new Error('expected a live isolated world');
    }

    cache.rememberClosedRootScan({
      executionContextId,
      frameId: 'main',
      generation: nextGeneration,
      result: 'none',
      revision: 3,
    });
    expect(cache.readClosedRootScan({ executionContextId, frameId: 'main', revision: 3 })).toBe(
      'none'
    );
  });

  it('invalidates closed-root scans for the exact session only', async () => {
    const cache = createIsolatedWorldCache();

    await cache.resolve({ create: () => Promise.resolve(1), frameId: 'main' });
    await cache.resolve({
      create: () => Promise.resolve(2),
      frameId: 'oopif',
      sessionId: 'child-session',
    });
    const remember = (
      frameId: string,
      sessionId: string | undefined,
      executionContextId: number
    ) => {
      const input = {
        executionContextId,
        frameId,
        ...(sessionId === undefined ? {} : { sessionId }),
      };
      const generation = cache.closedRootScanGeneration(input);

      if (generation === undefined) {
        throw new Error('expected a live isolated world');
      }

      cache.rememberClosedRootScan({ ...input, generation, result: 'none', revision: 3 });
    };
    const read = (frameId: string, sessionId: string | undefined, executionContextId: number) =>
      cache.readClosedRootScan({
        executionContextId,
        frameId,
        revision: 3,
        ...(sessionId === undefined ? {} : { sessionId }),
      });

    remember('main', undefined, 1);
    remember('oopif', 'child-session', 2);
    cache.invalidateClosedRootScan();
    expect(read('main', undefined, 1)).toBeUndefined();
    expect(read('oopif', 'child-session', 2)).toBe('none');

    remember('main', undefined, 1);
    cache.invalidateClosedRootScan(undefined, 'child-session');
    expect(read('main', undefined, 1)).toBe('none');
    expect(read('oopif', 'child-session', 2)).toBeUndefined();
  });

  it('reports discarded entries for observer cleanup on expiry and eviction', async () => {
    let clock = 0;
    const discarded: {
      readonly executionContextId: number;
      readonly frameId: string;
      readonly sessionId: string | undefined;
    }[] = [];
    const cache = createIsolatedWorldCache({
      maxEntries: 2,
      now: () => clock,
      onDiscard: entry => {
        discarded.push(entry);
      },
      ttlMs: 100,
    });
    let nextContextId = 1;
    const create = () => Promise.resolve(nextContextId++);

    await cache.resolve({ create, frameId: 'main' });
    clock = 100;
    await cache.resolve({ create, frameId: 'main' });
    await cache.resolve({ create, frameId: 'child', sessionId: 'child-session' });
    await cache.resolve({ create, frameId: 'third' });
    cache.evict('child', 'child-session', 3);

    expect(discarded).toStrictEqual([
      { executionContextId: 1, frameId: 'main', sessionId: undefined },
      { executionContextId: 2, frameId: 'main', sessionId: undefined },
      { executionContextId: 3, frameId: 'child', sessionId: 'child-session' },
    ]);
  });

  it('reports discarded entries for observer cleanup on invalidation', async () => {
    const discarded: {
      readonly executionContextId: number;
      readonly frameId: string;
      readonly sessionId: string | undefined;
    }[] = [];
    const cache = createIsolatedWorldCache({
      onDiscard: entry => {
        discarded.push(entry);
      },
    });
    let nextContextId = 1;
    const create = () => Promise.resolve(nextContextId++);

    await cache.resolve({ create, frameId: 'main' });
    await cache.resolve({ create, frameId: 'child', sessionId: 'child-session' });
    cache.invalidate('main');
    cache.invalidateContext(2, 'child-session');

    expect(discarded).toStrictEqual([
      { executionContextId: 1, frameId: 'main', sessionId: undefined },
      { executionContextId: 2, frameId: 'child', sessionId: 'child-session' },
    ]);
  });

  it('bounds cache entries with LRU eviction and expires them by TTL', async () => {
    let clock = 0;
    const cache = createIsolatedWorldCache({ maxEntries: 2, now: () => clock, ttlMs: 100 });
    let nextContextId = 1;
    const create = () => Promise.resolve(nextContextId++);

    await expect(cache.resolve({ create, frameId: 'a' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 1,
    });
    await expect(cache.resolve({ create, frameId: 'b' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 2,
    });
    // Touch 'a' so 'b' is the least recently used entry.
    await expect(cache.resolve({ create, frameId: 'a' })).resolves.toStrictEqual({
      cached: true,
      executionContextId: 1,
    });
    await expect(cache.resolve({ create, frameId: 'c' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 3,
    });
    await expect(cache.resolve({ create, frameId: 'b' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 4,
    });
    await expect(cache.resolve({ create, frameId: 'c' })).resolves.toStrictEqual({
      cached: true,
      executionContextId: 3,
    });

    clock = 200;
    await expect(cache.resolve({ create, frameId: 'c' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 5,
    });
  });

  it('never caches failed creations and skips caching an invalidated in-flight world', async () => {
    let failing = true;
    const cache = createIsolatedWorldCache({ now: () => 0 });
    const create = vi.fn(() =>
      failing ? Promise.reject(new Error('frame gone')) : Promise.resolve(7)
    );

    await expect(cache.resolve({ create, frameId: 'main' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: undefined,
    });
    failing = false;
    await expect(cache.resolve({ create, frameId: 'main' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 7,
    });
    await expect(cache.resolve({ create, frameId: 'main' })).resolves.toStrictEqual({
      cached: true,
      executionContextId: 7,
    });

    const gate = Promise.withResolvers<number>();
    const pendingCreate = vi.fn(() => gate.promise);
    const first = cache.resolve({ create: pendingCreate, frameId: 'child' });
    const second = cache.resolve({ create: pendingCreate, frameId: 'child' });

    cache.invalidate('child');
    gate.resolve(11);
    await expect(first).resolves.toStrictEqual({ cached: false, executionContextId: 11 });
    await expect(second).resolves.toStrictEqual({ cached: false, executionContextId: 11 });
    // eslint-disable-next-line vitest/prefer-called-once -- exact CDP call count is the assertion.
    expect(pendingCreate).toHaveBeenCalledTimes(1);

    const freshCreate = vi.fn(() => Promise.resolve(12));
    await expect(cache.resolve({ create: freshCreate, frameId: 'child' })).resolves.toStrictEqual({
      cached: false,
      executionContextId: 12,
    });
    // eslint-disable-next-line vitest/prefer-called-once -- exact CDP call count is the assertion.
    expect(freshCreate).toHaveBeenCalledTimes(1);
  });

  it('retries once in a fresh world when a cached context rejects', async () => {
    let worlds = 0;
    const contexts: number[] = [];
    let evaluations = 0;
    const session = {
      resolveTarget: unresolvedTarget,
      send: async (method: string, params: Record<string, unknown> | undefined) => {
        if (method === 'Page.createIsolatedWorld') {
          worlds += 1;
          return { executionContextId: 9 + worlds - 1 };
        }

        if (method === 'Runtime.evaluate') {
          evaluations += 1;
          contexts.push(Number(params?.['contextId']));

          if (evaluations === 2) {
            throw new Error('Cannot find context with specified id');
          }

          return { result: { value: PASSWORD } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });
    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'sensitive',
    });

    expect(worlds).toBe(2);
    expect(contexts).toStrictEqual([9, 9, 10]);
  });

  it('does not retry a fresh non-cached context failure', async () => {
    let worlds = 0;
    let evaluations = 0;
    const session = {
      resolveTarget: unresolvedTarget,
      send: async (method: string) => {
        if (method === 'Page.createIsolatedWorld') {
          worlds += 1;
          return { executionContextId: 9 };
        }

        if (method === 'Runtime.evaluate') {
          evaluations += 1;
          throw new Error('evaluation failed');
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    await expect(classifyFocusedElement(session, 'main')).resolves.toMatchObject({
      kind: 'unknown',
    });
    expect(worlds).toBe(1);
    expect(evaluations).toBe(1);
  });

  it('invalidates a standalone session cache on demand', async () => {
    let nextContextId = 9;
    const { sends, session } = createSession(
      focusedHandlers({
        'Page.createIsolatedWorld': () => ({ executionContextId: nextContextId++ }),
      })
    );
    const creates = () => sends.filter(entry => entry.method === 'Page.createIsolatedWorld').length;

    await classifyFocusedElement(session, 'main');
    await classifyFocusedElement(session, 'main');
    expect(creates()).toBe(1);

    invalidateIsolatedWorldCache(session, 'main');
    await classifyFocusedElement(session, 'main');
    expect(creates()).toBe(2);
  });

  it('uses a supplied frame id for target classification without reading the frame tree', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(classifyTargetElement(session, 'e12', 'main')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(sends.map(entry => entry.method)).not.toContain('Page.getFrameTree');
    expect(sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toStrictEqual([
      {
        method: 'Page.createIsolatedWorld',
        params: {
          frameId: 'main',
          grantUniveralAccess: false,
          worldName: 'kilo-agent-probe',
        },
      },
    ]);
  });

  it('overlaps target resolution with isolated-world creation', async () => {
    const gate = Promise.withResolvers<{
      readonly backendNodeId: number;
      readonly kind: 'ref';
      readonly ref: string;
    }>();
    const methods: string[] = [];
    const session = {
      resolveTarget: () => {
        methods.push('resolveTarget');

        return gate.promise;
      },
      send: async (method: string) => {
        methods.push(method);

        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 9 };
        }

        if (method === 'DOM.resolveNode') {
          return { object: { objectId: 'obj-12' } };
        }

        if (method === 'Runtime.callFunctionOn') {
          return { result: { value: PASSWORD } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };
    const pending = classifyTargetElement(session, 'e12', 'main');

    await Promise.resolve();
    await Promise.resolve();
    expect(methods).toContain('Page.createIsolatedWorld');
    expect(methods).not.toContain('DOM.resolveNode');
    gate.resolve({ backendNodeId: 12, kind: 'ref', ref: 'e12' });

    await expect(pending).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
  });

  it('forwards the child sessionId to isolated-world creation and evaluation for OOPIF frames', async () => {
    const { sends, session } = createSession({
      'Page.createIsolatedWorld': () => ({ executionContextId: 5 }),
      'Runtime.evaluate': () => ({
        result: { value: JSON.stringify({ hidden: ['secret'], values: [] }) },
      }),
    });

    const result = await readFrameAgentProbes(session, 'child-frame', ['secret'], 'child-session');

    expect({
      calls: sends.map(entry => [entry.method, entry.params?.['frameId'], entry.sessionId]),
      hiddenText: [...result.hiddenText],
    }).toStrictEqual({
      calls: [
        ['Page.createIsolatedWorld', 'child-frame', 'child-session'],
        ['Runtime.evaluate', undefined, 'child-session'],
        ['Runtime.evaluate', undefined, 'child-session'],
      ],
      hiddenText: ['secret'],
    });
  });

  it('asks again with the closed shadow roots only the debugger can name', async () => {
    const kept: unknown[] = [];
    /** Each tree as a read that does not pierce names it: shadow roots without their content. */
    const trees: Record<string, Record<string, unknown>> = {
      3: { children: [{ shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }] },
      'document-1': {
        children: [
          {
            // A hosted frame is probed on its own.
            contentDocument: { shadowRoots: [{ backendNodeId: 8, shadowRootType: 'closed' }] },
            shadowRoots: [
              { backendNodeId: 3, shadowRootType: 'open' },
              { backendNodeId: 9, shadowRootType: 'user-agent' },
            ],
          },
        ],
      },
    };
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node: trees[String(params?.['objectId'] ?? params?.['backendNodeId'])] ?? {},
      }),
      'DOM.resolveNode': params => ({
        object: { objectId: `node-${String(params?.['backendNodeId'])}` },
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': params => {
        kept.push(params?.['objectId']);

        return { result: { value: true } };
      },
      'Runtime.evaluate': params => answerWithClosedRoot(params, kept.length),
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probes = await readFrameAgentProbes(session, 'main', ['secret', 'gone']);

    // The page removed `gone` between the two answers; it was hidden when the snapshot was taken.
    expect([...probes.hiddenText].toSorted()).toStrictEqual(['gone', 'secret']);
    expect(kept).toStrictEqual(['node-4']);
    expect(
      sends
        .filter(entry => entry.method === 'DOM.describeNode')
        .map(entry => [
          entry.params?.['objectId'] ?? entry.params?.['backendNodeId'],
          entry.params?.['pierce'],
        ])
    ).toStrictEqual([
      ['document-1', false],
      [3, false],
      [4, false],
    ]);

    // Every handle the read took is in the one group it releases at its end.
    const groupsOf = (method: string) =>
      sends
        .filter(entry => entry.method === method && entry.params?.['objectGroup'] !== undefined)
        .map(entry => entry.params?.['objectGroup']);
    const [group] = groupsOf('Runtime.releaseObjectGroup');

    expect(group).toBeTypeOf('string');
    expect(groupsOf('Runtime.evaluate')).toStrictEqual([group]);
    expect(groupsOf('DOM.resolveNode')).toStrictEqual([group]);
    expect(sends.at(-1)?.method).toBe('Runtime.releaseObjectGroup');
  });

  it('reads the closed shadow roots that are left when one host leaves the page', async () => {
    const kept: unknown[] = [];
    const { session } = createSession({
      'DOM.describeNode': params => ({
        node: {
          shadowRoots: (params?.['objectId'] === undefined ? [] : [3, 4]).map(backendNodeId => ({
            backendNodeId,
            shadowRootType: 'closed',
          })),
        },
      }),
      'DOM.resolveNode': params => {
        if (params?.['backendNodeId'] === 3) {
          throw new Error('No node with given id found');
        }

        return { object: { objectId: 'node-4' } };
      },
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': params => {
        kept.push(params?.['objectId']);

        return { result: { value: true } };
      },
      'Runtime.evaluate': params => answerWithClosedRoot(params, kept.length),
    });
    const probes = await readFrameAgentProbes(session, 'main', ['secret']);

    expect(kept).toStrictEqual(['node-4']);
    expect(probes.hiddenText.has('secret')).toBe(true);
  });

  it('does not cache a closed-root scan when a scan call rejects', async () => {
    const cache = createIsolatedWorldCache();
    let failResolve = true;
    let kept = 0;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }
            : {},
      }),
      'DOM.resolveNode': () => {
        if (failResolve) {
          failResolve = false;
          throw new Error('transient resolve failure');
        }

        return { object: { objectId: 'node-4' } };
      },
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': () => {
        kept += 1;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        if (String(params?.['expression']).includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({
                hidden: kept === 0 ? [] : ['secret'],
                revision: 3,
                unproven: true,
              }),
            },
          };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };
    const describes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    expect(describes()).toBe(1);

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    expect(describes()).toBe(3);

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    expect(describes()).toBe(3);
  });

  it('does not cache a closed-root scan invalidated while it is in flight', async () => {
    const cache = createIsolatedWorldCache();
    let invalidated = false;
    let kept = 0;
    const { sends, session } = createSession({
      'DOM.describeNode': params => {
        if (params?.['objectId'] === 'document-1' && !invalidated) {
          invalidated = true;
          cache.invalidateClosedRootScan();
        }

        return {
          node:
            params?.['objectId'] === 'document-1'
              ? { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }
              : {},
        };
      },
      'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': () => {
        kept += 1;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        if (String(params?.['expression']).includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({
                hidden: kept === 0 ? [] : ['secret'],
                revision: 3,
                unproven: true,
              }),
            },
          };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };
    const describes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    await readFrameAgentProbes(probeSession, 'main', ['secret']);

    expect(describes()).toBe(4);
  });

  it('caches the post-keep revision when the second hidden-text probe fails', async () => {
    const cache = createIsolatedWorldCache();
    let hiddenEvaluations = 0;
    let revision = 1;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }
            : {},
      }),
      'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': () => {
        revision = 2;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        const expression = String(params?.['expression']);

        if (expression.includes('CANDIDATES')) {
          hiddenEvaluations += 1;

          if (hiddenEvaluations === 2) {
            throw new Error('transient probe failure');
          }

          return {
            result: {
              value: JSON.stringify({ hidden: [], revision, unproven: true }),
            },
          };
        }

        if (expression.includes('takeRecords')) {
          return { result: { value: revision } };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };
    const describes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    expect(describes()).toBe(2);
    expect(hiddenEvaluations).toBe(2);

    await readFrameAgentProbes(probeSession, 'main', ['secret']);
    expect(describes()).toBe(2);
    expect(hiddenEvaluations).toBe(3);
  });

  it('caches the post-keep revision when a later closed root is too large to read', async () => {
    const cache = createIsolatedWorldCache();
    let revision = 1;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? {
                shadowRoots: [
                  { backendNodeId: 4, shadowRootType: 'closed' },
                  { backendNodeId: 5, shadowRootType: 'closed' },
                ],
              }
            : {},
      }),
      'DOM.resolveNode': params => ({
        object: { objectId: `node-${String(params?.['backendNodeId'])}` },
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': params => {
        if (params?.['objectId'] === 'node-4') {
          revision = 2;
          return { result: { value: true } };
        }

        return { result: { value: false } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        const expression = String(params?.['expression']);

        if (expression.includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({ hidden: [], revision, unproven: true }),
            },
          };
        }

        if (expression.includes('takeRecords')) {
          return { result: { value: revision } };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };
    const describes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    const first = await readFrameAgentProbes(probeSession, 'main', ['secret', 'shown']);
    expect([...first.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(first.hiddenTextUnchecked).toBe(true);
    expect(describes()).toBe(1);

    const second = await readFrameAgentProbes(probeSession, 'main', ['secret', 'shown']);
    expect([...second.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(second.hiddenTextUnchecked).toBe(true);
    expect(describes()).toBe(1);
  });

  it('accumulates the post-keep revision when an earlier closed root is too large to read', async () => {
    const cache = createIsolatedWorldCache();
    let revision = 1;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? {
                shadowRoots: [
                  { backendNodeId: 4, shadowRootType: 'closed' },
                  { backendNodeId: 5, shadowRootType: 'closed' },
                ],
              }
            : {},
      }),
      'DOM.resolveNode': params => ({
        object: { objectId: `node-${String(params?.['backendNodeId'])}` },
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': params => {
        if (params?.['objectId'] === 'node-4') {
          return { result: { value: false } };
        }

        revision = 2;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        const expression = String(params?.['expression']);

        if (expression.includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({ hidden: [], revision, unproven: true }),
            },
          };
        }

        if (expression.includes('takeRecords')) {
          return { result: { value: revision } };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };
    const describes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    const first = await readFrameAgentProbes(probeSession, 'main', ['secret', 'shown']);
    expect([...first.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(first.hiddenTextUnchecked).toBe(true);
    expect(describes()).toBe(1);

    const second = await readFrameAgentProbes(probeSession, 'main', ['secret', 'shown']);
    expect([...second.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(second.hiddenTextUnchecked).toBe(true);
    expect(describes()).toBe(1);
  });

  it('still fails closed when the unread scan revision read rejects', async () => {
    const cache = createIsolatedWorldCache();
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? {
                shadowRoots: [
                  { backendNodeId: 4, shadowRootType: 'closed' },
                  { backendNodeId: 5, shadowRootType: 'closed' },
                ],
              }
            : {},
      }),
      'DOM.resolveNode': params => ({
        object: { objectId: `node-${String(params?.['backendNodeId'])}` },
      }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': params =>
        params?.['objectId'] === 'node-4'
          ? { result: { value: true } }
          : { result: { value: false } },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        const expression = String(params?.['expression']);

        if (expression.includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({ hidden: [], revision: 1, unproven: true }),
            },
          };
        }

        if (expression.includes('takeRecords')) {
          throw new Error('transient revision failure');
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probeSession = { ...session, probeWorlds: cache };

    const probes = await readFrameAgentProbes(probeSession, 'main', ['secret', 'shown']);

    expect([...probes.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(probes.hiddenTextUnchecked).toBe(true);
    expect(sends.at(-1)?.method).toBe('Runtime.releaseObjectGroup');
  });

  it('serializes no closed shadow root past the node bound, and hides every name', async () => {
    const { sends, session } = createSession({
      'DOM.describeNode': () => ({
        node: { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] },
      }),
      'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      // The root's own count ran past the bound.
      'Runtime.callFunctionOn': () => ({ result: { value: false } }),
      'Runtime.evaluate': params => answerWithClosedRoot(params, 0),
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probes = await readFrameAgentProbes(session, 'main', ['secret', 'shown']);

    expect([...probes.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(probes.hiddenTextUnchecked).toBe(true);
    expect(sends.filter(entry => entry.method === 'DOM.describeNode')).toHaveLength(1);
    expect(sends.filter(entry => entry.method === 'Runtime.releaseObjectGroup')).toHaveLength(1);

    const again = await readFrameAgentProbes(session, 'main', ['secret', 'shown']);

    expect([...again.hiddenText].toSorted()).toStrictEqual(['secret', 'shown']);
    expect(again.hiddenTextUnchecked).toBe(true);
    expect(sends.filter(entry => entry.method === 'DOM.describeNode')).toHaveLength(1);
    expect(sends.filter(entry => entry.method === 'Runtime.releaseObjectGroup')).toHaveLength(1);
  });

  it('reuses the closed-root scan while the document revision is unchanged and rescans when it advances', async () => {
    let kept = 0;
    let revision = 3;
    let hiddenEvaluations = 0;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }
            : {},
      }),
      'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': () => {
        kept += 1;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        if (String(params?.['expression']).includes('CANDIDATES')) {
          hiddenEvaluations += 1;

          return {
            result: {
              value: JSON.stringify({
                hidden: kept === 0 ? [] : ['secret'],
                revision,
                unproven: true,
              }),
            },
          };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const fullFrameDescribes = () =>
      sends.filter(entry => entry.method === 'DOM.describeNode' && entry.params?.['depth'] === -1)
        .length;

    await expect(
      readFrameAgentProbes(session, 'main', ['secret', 'absent'])
    ).resolves.toMatchObject({ hiddenText: new Set(['secret']) });
    expect(fullFrameDescribes()).toBe(2);
    expect(hiddenEvaluations).toBe(2);

    await expect(
      readFrameAgentProbes(session, 'main', ['secret', 'absent'])
    ).resolves.toMatchObject({ hiddenText: new Set(['secret']) });
    expect(fullFrameDescribes()).toBe(2);
    expect(hiddenEvaluations).toBe(3);

    revision = 4;
    await expect(
      readFrameAgentProbes(session, 'main', ['secret', 'absent'])
    ).resolves.toMatchObject({ hiddenText: new Set(['secret']) });
    expect(fullFrameDescribes()).toBe(4);
    expect(hiddenEvaluations).toBe(5);
  });

  it('treats a legacy probe payload without a revision as unchanged revision 0', async () => {
    let kept = 0;
    const { sends, session } = createSession({
      'DOM.describeNode': params => ({
        node:
          params?.['objectId'] === 'document-1'
            ? { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] }
            : {},
      }),
      'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.callFunctionOn': () => {
        kept += 1;
        return { result: { value: true } };
      },
      'Runtime.evaluate': params => {
        if (params?.['objectGroup'] !== undefined) {
          return { result: { objectId: 'document-1' } };
        }

        if (String(params?.['expression']).includes('CANDIDATES')) {
          return {
            result: {
              value: JSON.stringify({
                hidden: kept === 0 ? [] : ['secret'],
                unproven: true,
              }),
            },
          };
        }

        return { result: { value: JSON.stringify({ values: [] }) } };
      },
      'Runtime.releaseObjectGroup': () => ({}),
    });

    await readFrameAgentProbes(session, 'main', ['secret']);
    const describesAfterFirst = sends.filter(entry => entry.method === 'DOM.describeNode').length;
    await readFrameAgentProbes(session, 'main', ['secret']);

    expect(describesAfterFirst).toBe(2);
    expect(sends.filter(entry => entry.method === 'DOM.describeNode')).toHaveLength(
      describesAfterFirst
    );
  });

  it('describes no document past the node bound, and hides every name', async () => {
    const { sends, session } = createSession({
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': params =>
        params?.['objectGroup'] === undefined
          ? answerWithClosedRoot(params, 0)
          : { result: { subtype: 'null', type: 'object', value: null } },
      'Runtime.releaseObjectGroup': () => ({}),
    });
    const probes = await readFrameAgentProbes(session, 'main', ['secret', 'gone', 'shown']);

    // `shown` can be text a closed root shows inside a hidden wrapper: nothing in the page's own tree tells.
    expect([...probes.hiddenText].toSorted()).toStrictEqual(['gone', 'secret', 'shown']);
    expect(sends.map(entry => entry.method)).not.toContain('DOM.describeNode');
  });

  it('says that names went unchecked when either text scan stopped at its cap', async () => {
    const answers = [
      [{ hidden: ['secret'], truncated: true }],
      [
        { hidden: [], unproven: true },
        { hidden: ['secret'], truncated: true },
      ],
    ];

    for (const scans of answers) {
      const { session } = createSession({
        'DOM.describeNode': params => ({
          node:
            params?.['objectId'] === undefined
              ? {}
              : { shadowRoots: [{ backendNodeId: 4, shadowRootType: 'closed' }] },
        }),
        'DOM.resolveNode': () => ({ object: { objectId: 'node-4' } }),
        'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
        'Runtime.callFunctionOn': () => ({ result: { value: true } }),
        'Runtime.evaluate': params => {
          if (params?.['objectGroup'] !== undefined) {
            return { result: { objectId: 'document-1' } };
          }

          return String(params?.['expression']).includes('CANDIDATES')
            ? { result: { value: JSON.stringify(scans.shift()) } }
            : { result: { value: JSON.stringify({ values: [] }) } };
        },
        'Runtime.releaseObjectGroup': () => ({}),
      });

      // eslint-disable-next-line no-await-in-loop -- one page after the other
      await expect(readFrameAgentProbes(session, 'main', ['secret'])).resolves.toStrictEqual({
        hiddenText: new Set(['secret']),
        hiddenTextUnchecked: true,
        sensitiveValues: [],
      });
    }
  });

  it('counts the nodes of open shadow roots toward the bound', () => {
    const { window } = new JSDOM('<!doctype html><body><div></div></body>');
    const { document } = window;
    const run = (limit: number): unknown =>
      // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-call -- runs the page-side source against a real DOM
      new Function('document', 'NodeFilter', `return ${boundedDocumentExpression(limit)};`)(
        document,
        window.NodeFilter
      );

    // The document, its doctype, and html, head, body and div.
    expect(run(6)).toBe(document);
    expect(run(5)).toBeNull();

    queryElement<HTMLDivElement>(document, 'div').attachShadow({ mode: 'open' }).innerHTML =
      '<p></p>';

    expect(run(7)).toBeNull();
    expect(run(8)).toBe(document);
  });

  it('counts a closed shadow root toward the same bound', () => {
    const { window } = new JSDOM('<!doctype html><body><div></div></body>');
    const { document } = window;
    const root = queryElement<HTMLDivElement>(document, 'div').attachShadow({ mode: 'closed' });
    const evaluate = (expression: string): unknown =>
      // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-call -- runs the page-side source against a real DOM
      new Function('document', 'NodeFilter', `return ${expression};`)(document, window.NodeFilter);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- the source is a function that reads its root as `this`
    const keep = evaluate(KEEP_CLOSED_ROOT_FUNCTION) as (this: ShadowRoot) => boolean;

    root.innerHTML = '<p></p><p></p>';

    // The page's own tree spends six nodes, and the closed root and its two paragraphs three more.
    expect(evaluate(boundedDocumentExpression(8))).toBe(document);
    expect(keep.call(root)).toBe(false);
    expect(evaluate(boundedDocumentExpression(9))).toBe(document);
    expect(keep.call(root)).toBe(true);
  });

  it('keeps a surviving snapshot probe result when the other probe fails', async () => {
    let evaluations = 0;
    const { session } = createSession({
      'Page.createIsolatedWorld': () => ({ executionContextId: 9 }),
      'Runtime.evaluate': () => {
        evaluations += 1;

        if (evaluations === 1) {
          return { result: { value: JSON.stringify({ hidden: ['secret'] }) } };
        }

        throw new Error('evaluation failed');
      },
    });

    await expect(readFrameAgentProbes(session, 'main', ['secret'])).resolves.toStrictEqual({
      hiddenText: new Set(['secret']),
      sensitiveValues: [],
    });
  });

  it('shares the standalone WeakMap cache through frameExecutionContext', async () => {
    let creates = 0;
    const session = {
      send: async (method: string) => {
        creates += 1;

        if (method === 'Page.createIsolatedWorld') {
          return { executionContextId: 4 };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    await expect(frameExecutionContext(session, 'main')).resolves.toBe(4);
    await expect(frameExecutionContext(session, 'main')).resolves.toBe(4);
    expect(creates).toBe(1);
  });

  it('does not poison inFlight when create throws synchronously', async () => {
    const cache = createIsolatedWorldCache();
    const throwingCreate = () => {
      throw new Error('sync create failure');
    };

    await expect(cache.resolve({ create: throwingCreate, frameId: 'main' })).resolves.toStrictEqual(
      {
        cached: false,
        executionContextId: undefined,
      }
    );

    await expect(
      cache.resolve({ create: () => Promise.resolve(21), frameId: 'main' })
    ).resolves.toStrictEqual({
      cached: false,
      executionContextId: 21,
    });
    expect(cache.peek('main')).toBe(21);
  });

  it('reuses a fresh context when concurrent probes reject on the same stale cached context', async () => {
    let worlds = 0;
    const secondReject = Promise.withResolvers<Record<string, unknown>>();
    let staleEvaluateCalls = 0;
    const session = {
      resolveTarget: unresolvedTarget,
      send: async (method: string, params: Record<string, unknown> | undefined) => {
        if (method === 'Page.createIsolatedWorld') {
          worlds += 1;
          return { executionContextId: 9 + worlds - 1 };
        }

        if (method === 'Runtime.evaluate') {
          if (params?.['contextId'] === 9) {
            staleEvaluateCalls += 1;

            if (staleEvaluateCalls === 1) {
              return { result: { value: JSON.stringify({ hidden: [], values: [] }) } };
            }

            if (staleEvaluateCalls === 2) {
              throw new Error('Cannot find context with specified id');
            }

            return secondReject.promise;
          }

          return { result: { value: JSON.stringify({ hidden: ['secret'], values: ['4111'] }) } };
        }

        throw new Error(`unexpected CDP method ${method}`);
      },
    };

    // Prime the cache with context 9.
    await readFrameAgentProbes(session, 'main', []);
    expect(worlds).toBe(1);

    // Two concurrent probes read stale context 9; the first rejects and populates context 10.
    // The second rejects later and must reuse context 10 without creating a third world.
    const pending = readFrameAgentProbes(session, 'main', ['secret']);

    await Promise.resolve();
    await Promise.resolve();
    secondReject.reject(new Error('Cannot find context with specified id'));

    await expect(pending).resolves.toStrictEqual({
      hiddenText: new Set(['secret']),
      sensitiveValues: ['4111'],
    });
    expect(worlds).toBe(2);
  });
});
