/* eslint-disable max-lines -- the probe fixtures and failure shapes are easier to compare in one file */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  classifyFocusedElement,
  classifyProbeValue,
  classifyTargetElement,
} from './browser-agent-probes';
import type { BrowserToolPageSession } from './browser-tool-snapshot';

interface RecordedSend {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
}

const PASSWORD = JSON.stringify({ fields: [{ kind: 'password' }], paymentFormSubmit: false });
const CLEAN = JSON.stringify({ fields: [], paymentFormSubmit: false });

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
  readonly session: Pick<BrowserToolPageSession, 'resolveTarget' | 'send'>;
} => {
  const sends: RecordedSend[] = [];

  return {
    sends,
    session: {
      resolveTarget,
      send: (method, params) => {
        sends.push({ method, params });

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

  it('uses a supplied execution context without reading the frame tree or creating a world', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(
      classifyTargetElement(session, 'e12', { executionContextId: 9 })
    ).resolves.toStrictEqual({ kind: 'sensitive', reason: 'typing a password' });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
    ]);
    expect(sends[0]?.params).toMatchObject({ backendNodeId: 12, executionContextId: 9 });
  });

  it('creates the isolated world for a supplied frame id without reading the frame tree', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(
      classifyTargetElement(session, 'e12', { frameId: 'known-frame' })
    ).resolves.toStrictEqual({ kind: 'sensitive', reason: 'typing a password' });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
    ]);
    expect(sends[0]?.params).toMatchObject({ frameId: 'known-frame' });
  });

  it('falls back to the frame tree when called without options', async () => {
    const { sends, session } = createSession(targetHandlers());

    await expect(classifyTargetElement(session, 'e12')).resolves.toStrictEqual({
      kind: 'sensitive',
      reason: 'typing a password',
    });
    expect(sends.map(entry => entry.method)).toStrictEqual([
      'Page.getFrameTree',
      'Page.createIsolatedWorld',
      'DOM.resolveNode',
      'Runtime.callFunctionOn',
    ]);
  });

  it('treats a supplied context or frame failure as sensitive', async () => {
    const missingWorld = createSession(targetHandlers({ 'Page.createIsolatedWorld': () => ({}) }));
    const unresolvedNode = createSession(
      targetHandlers({ 'DOM.resolveNode': () => ({ object: {} }) })
    );

    await expect(
      classifyTargetElement(missingWorld.session, 'e12', { frameId: 'main' })
    ).resolves.toMatchObject({ kind: 'unknown' });
    await expect(
      classifyTargetElement(unresolvedNode.session, 'e12', { executionContextId: 9 })
    ).resolves.toMatchObject({ kind: 'unknown' });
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
      ]);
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
    ]);
  });
});
