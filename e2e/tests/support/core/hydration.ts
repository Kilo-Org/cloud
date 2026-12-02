import { STANDARD_TIMEOUT, logger } from '@anaconda/playwright-utils';
import { type BrowserContext, type Page, expect } from '@playwright/test';

/** The app shell's main landmark: every signed-in and `/admin` page renders it. */
export const DEFAULT_HYDRATION_TARGET = '#main-content';

/**
 * React adds `__reactProps$…` keys to a DOM node once it has hydrated it. The page is interactive once
 * the target has them and `readyState` is `complete`. No fallback to `body`: with App Router streaming
 * the root layout hydrates first while the target can still sit behind a Suspense boundary, so a hydrated
 * `body` says nothing about the content the test is about to click.
 */
async function isHydrated(page: Page, selector: string): Promise<boolean> {
  return page.evaluate(sel => {
    const target = document.querySelector(sel);
    const hasReactProps = target !== null && Object.keys(target).some(key => key.startsWith('__reactProps$'));
    return hasReactProps && document.readyState === 'complete';
  }, selector);
}

/**
 * Waits up to `STANDARD_TIMEOUT` for hydration and never throws: a page that never hydrates (e.g. an
 * external redirect) must not fail a navigation that succeeded.
 */
async function waitForHydration(page: Page, selector: string): Promise<void> {
  try {
    await expect.poll(() => isHydrated(page, selector), { timeout: STANDARD_TIMEOUT }).toBe(true);
  } catch {
    logger.warn(`"${selector}" did not hydrate within ${STANDARD_TIMEOUT}ms: ${page.url()}`);
  }
}

/**
 * `next dev` adds a `<nextjs-portal>` dev-tools overlay that can intercept clicks on the sidebar's
 * bottom-left controls. It doesn't exist in production builds, so it is made click-through in every
 * document, redirects and popups included.
 */
export async function neutralizeNextDevOverlay(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    let sheet: CSSStyleSheet | undefined;
    const addStyle = () => {
      if (sheet && document.adoptedStyleSheets.includes(sheet)) {
        return;
      }
      sheet = new CSSStyleSheet();
      sheet.replaceSync('nextjs-portal { pointer-events: none !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    };
    addStyle();
    // A same-origin popup keeps the `window` of its initial `about:blank`, so the script ran only there.
    window.addEventListener('DOMContentLoaded', addStyle);
  });
}

/**
 * Makes every `goto`/`reload` on `page` wait for React hydration of `selector`, because a click or
 * keystroke before hydration is silently lost. Patching the page instance means the library's `gotoURL`
 * and `reloadPage`, which call `page.goto`/`page.reload`, get the wait too. Navigations started by a click
 * or form submit don't. A page object that opens a page without the app shell passes its own selector.
 */
export function installHydrationWait(page: Page, selector = DEFAULT_HYDRATION_TARGET): void {
  const originalGoto = page.goto.bind(page);
  page.goto = async (...args: Parameters<Page['goto']>) => {
    const response = await originalGoto(...args);
    await waitForHydration(page, selector);
    return response;
  };

  const originalReload = page.reload.bind(page);
  page.reload = async (...args: Parameters<Page['reload']>) => {
    const response = await originalReload(...args);
    await waitForHydration(page, selector);
    return response;
  };
}
