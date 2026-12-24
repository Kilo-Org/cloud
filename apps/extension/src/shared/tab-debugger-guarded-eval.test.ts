/* eslint-disable no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- the guard is injected as its own source; running that exact source against stand-in page globals is the point */
import { describe, expect, it } from 'vitest';
import { evalInTabWithScripting } from './tab-debugger';
import type { BrowserScriptingApi } from './tab-debugger';

interface PageGlobals {
  /** The origin the document's url spells: `null` for `about:srcdoc` and `about:blank`. */
  readonly locationOrigin: string;
  /** The origin the document runs under. */
  readonly origin: string;
  /** What the page's own world answers for `origin`, when the page replaced it. */
  readonly pageOrigin?: string;
  readonly protocol?: string;
  readonly topLevel: boolean;
}

/**
 * Runs the injected guards' own source in a frame that shows one of these pages
 * per injection, and then stays on the last. `namesDocuments` is false for a
 * Firefox before 153, which knows no document ids.
 */
const pageWith = (pages: readonly PageGlobals[], namesDocuments = true): BrowserScriptingApi => {
  const shown = pages.map((globals, index) => ({ documentId: `doc-${String(index)}`, globals }));

  return {
    executeScript: async details => {
      const page = shown.length > 1 ? shown.shift() : shown[0];

      if (page === undefined) {
        throw new Error('the frame shows no page');
      }

      if (details.target.documentIds?.includes(page.documentId) === false) {
        throw new Error('No document with the requested id');
      }

      const {
        locationOrigin,
        origin,
        pageOrigin = origin,
        protocol = 'https:',
        topLevel,
      } = page.globals;
      const window = {};
      const run = new Function(
        'globalThis',
        'document',
        'args',
        `return (${details.func.toString()})(...args);`
      ) as (scope: unknown, document: unknown, args: readonly string[]) => Promise<unknown>;

      return [
        {
          ...(namesDocuments ? { documentId: page.documentId } : {}),
          result: await run(
            {
              origin: details.world === 'MAIN' ? pageOrigin : origin,
              top: topLevel ? window : {},
              window,
            },
            { location: { origin: locationOrigin, protocol } },
            details.args
          ),
        },
      ];
    },
  };
};

const evalIn = (
  globals: PageGlobals | readonly [PageGlobals, PageGlobals],
  expectedOrigin = 'https://a.test',
  world: 'ISOLATED' | 'MAIN' = 'ISOLATED'
) =>
  evalInTabWithScripting({
    code: 'return 7;',
    expectedOrigin,
    scriptingApi: pageWith('origin' in globals ? [globals] : globals),
    tabId: 1,
    world,
  });

/** Page-world code in a Firefox that names no documents. */
const evalInOlderFirefox = (pages: readonly PageGlobals[], frameId?: number) =>
  evalInTabWithScripting({
    code: 'return 7;',
    expectedOrigin: 'https://a.test',
    ...(frameId === undefined ? {} : { frameId }),
    scriptingApi: pageWith(pages, false),
    tabId: 1,
    world: 'MAIN',
  });

describe('the origin an injected script is guarded by', () => {
  it('accepts a child frame that inherits the origin its url does not spell', async () => {
    await expect(
      evalIn({ locationOrigin: 'null', origin: 'https://a.test', topLevel: false })
    ).resolves.toStrictEqual({ ok: true, value: 7 });
  });

  it('refuses a sandboxed child frame, whatever its url spells', async () => {
    await expect(
      evalIn({ locationOrigin: 'https://a.test', origin: 'null', topLevel: false })
    ).resolves.toMatchObject({ ok: false });
  });

  it('trusts no origin a child frame can write itself in the page world', async () => {
    const granted = 'https://a.test';
    const inPage = (locationOrigin: string, origin: string) =>
      evalIn({ locationOrigin, origin, pageOrigin: granted, topLevel: false }, granted, 'MAIN');

    // The document replaced its own `window.origin` with the granted one.
    await expect(inPage('https://evil.test', 'https://evil.test')).resolves.toMatchObject({
      ok: false,
    });
    await expect(inPage('null', 'null')).resolves.toMatchObject({ ok: false });
    // A sandboxed document of the granted url has no origin.
    await expect(inPage(granted, 'null')).resolves.toMatchObject({ ok: false });
    await expect(inPage(granted, granted)).resolves.toStrictEqual({ ok: true, value: 7 });
  });

  it('runs page-world code in a child frame that inherits the granted origin', async () => {
    await expect(
      evalIn(
        { locationOrigin: 'null', origin: 'https://a.test', protocol: 'about:', topLevel: false },
        'https://a.test',
        'MAIN'
      )
    ).resolves.toStrictEqual({ ok: true, value: 7 });
  });

  it('runs no page-world code in a document that replaced the checked one', async () => {
    const granted = 'https://a.test';
    const checked: PageGlobals = { locationOrigin: granted, origin: granted, topLevel: false };

    await expect(
      evalIn([checked, { ...checked, origin: 'null', pageOrigin: granted }], granted, 'MAIN')
    ).resolves.toStrictEqual({ error: 'No document with the requested id', ok: false });
  });

  it('runs page-world code only in the tab’s own document where the browser names none', async () => {
    const granted = 'https://a.test';
    const top: PageGlobals = { locationOrigin: granted, origin: granted, topLevel: true };

    await expect(evalInOlderFirefox([top])).resolves.toStrictEqual({ ok: true, value: 7 });
    // The tab moved on after the check: the new document's url tells.
    await expect(
      evalInOlderFirefox([
        top,
        { ...top, locationOrigin: 'https://evil.test', pageOrigin: granted },
      ])
    ).resolves.toMatchObject({ ok: false });
    // Nothing proves which document a child frame shows.
    await expect(evalInOlderFirefox([{ ...top, topLevel: false }], 4)).resolves.toMatchObject({
      error: expect.stringContaining('Firefox 153') as unknown,
      ok: false,
    });
  });

  it('names a local file by its scheme, and refuses the page that replaced one', async () => {
    await expect(
      evalIn(
        { locationOrigin: 'null', origin: 'null', protocol: 'file:', topLevel: true },
        'file://'
      )
    ).resolves.toStrictEqual({ ok: true, value: 7 });
    await expect(
      evalIn(
        { locationOrigin: 'https://b.test', origin: 'https://b.test', topLevel: true },
        'file://'
      )
    ).resolves.toMatchObject({ ok: false });
  });

  it('judges the tab’s own document by its url', async () => {
    await expect(
      evalIn({ locationOrigin: 'https://a.test', origin: 'null', topLevel: true })
    ).resolves.toStrictEqual({ ok: true, value: 7 });
    await expect(
      evalIn({ locationOrigin: 'https://b.test', origin: 'https://b.test', topLevel: true })
    ).resolves.toMatchObject({ ok: false });
  });
});
