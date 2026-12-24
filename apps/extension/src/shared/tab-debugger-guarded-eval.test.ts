/* eslint-disable no-new-func, typescript/no-implied-eval, typescript/no-unsafe-call, typescript/no-unsafe-type-assertion -- the guard is injected as its own source; running that exact source against stand-in page globals is the point */
import { describe, expect, it } from 'vitest';
import { evalInTabWithScripting } from './tab-debugger';
import type { BrowserScriptingApi } from './tab-debugger';

interface PageGlobals {
  /** The origin the document's url spells: `null` for `about:srcdoc` and `about:blank`. */
  readonly locationOrigin: string;
  /** The origin the document runs under. */
  readonly origin: string;
  readonly protocol?: string;
  readonly topLevel: boolean;
}

/** Runs the injected guard's own source in a page with these globals. */
const pageWith = ({
  locationOrigin,
  origin,
  protocol = 'https:',
  topLevel,
}: PageGlobals): BrowserScriptingApi => ({
  executeScript: async details => {
    const self = {};
    const run = new Function(
      'globalThis',
      'document',
      'args',
      `return (${details.func.toString()})(...args);`
    ) as (scope: unknown, document: unknown, args: readonly string[]) => Promise<unknown>;

    return [
      {
        result: await run(
          { origin, self, top: topLevel ? self : {} },
          { location: { origin: locationOrigin, protocol } },
          details.args
        ),
      },
    ];
  },
});

const evalIn = (globals: PageGlobals, expectedOrigin = 'https://a.test') =>
  evalInTabWithScripting({
    code: 'return 7;',
    expectedOrigin,
    scriptingApi: pageWith(globals),
    tabId: 1,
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
