/* eslint-disable max-lines -- Sequential state machine that is clearest as one cohesive unit; splitting would obscure flow. */
import { z } from 'zod';
import {
  MAX_WORKFLOW_PAGES_PER_RUN,
  MAX_WORKFLOW_STATE_LENGTH,
  WORKFLOW_NAVIGATION_TIMEOUT_MS,
  findMissingRequiredParams,
  formatMissingParamsError,
  formatWorkflowScope,
  isWorkflowApproved,
  matchesWorkflowScope,
} from './agent-workflows';
import type { AgentWorkflow } from './agent-workflows';
import type { EvalTabResult } from './tab-debugger';
import { sanitizeTabContextUrl } from './tab-context-sanitize';

export type WorkflowRunResult =
  | {
      ok: true;
      pagesVisited: number;
      result: unknown;
      dryRunActions?: { action: string; selector: string }[] | undefined;
    }
  | {
      ok: false;
      error: string;
      pageUrl?: string | undefined;
      dryRunActions?: { action: string; selector: string }[] | undefined;
    };

// The value a workflow script carries across navigations via { navigate, state }.
interface WorkflowScriptState {
  // eslint-disable-next-line typescript-eslint/consistent-indexed-object-style -- A named interface (not a Record alias) is the sanctioned owner contract for anti-slop/no-known-value-widening.
  readonly [key: string]: unknown;
}

export interface WaitForNavigationOptions {
  readonly previousUrl?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

interface WorkflowRunnerDeps {
  evalInTab(tabId: number, code: string, expectedOrigin: string): Promise<EvalTabResult>;
  getTabUrl(tabId: number): Promise<string>;
  navigateTab(tabId: number, url: string): Promise<void>;
  navigationRecoveryFallbackMs?: number;
  waitForNavigation?(tabId: number, options: WaitForNavigationOptions): Promise<void>;
}

// CDP surfaces a mid-eval page navigation as one of these context errors.
const isNavigationDestroyedEval = (error: string): boolean =>
  error.includes('Execution context was destroyed') ||
  error.includes('Cannot find context with specified id') ||
  error.includes('Inspected target navigated or closed');

/**
 * Tolerant coercion of a string run_workflow input, from provider artifacts
 * measured in the 29-model matrix. Some models send string-encoded JSON
 * ('{"topic": "rust"}'). The z-ai/glm-5.2 chat template emits
 * <arg_key>K</arg_key><arg_value>V</arg_value> pairs and often drops the final
 * closing tag, so a value runs to the next key or the end of the string.
 * A whitespace-only string means "no input". Anything else stays as-is for the
 * shape gate. The benchmark scorer applies the same coercion when it binds a
 * verifying run's input, so a coerced run scores like a well-formed one.
 */
export const coerceWorkflowRunInput = (input: unknown) => {
  const asString = stringSchema.safeParse(input);
  if (!asString.success) {
    return input;
  }
  const trimmed = asString.data.trim();
  if (trimmed === '') {
    return;
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (jsonRecordSchema.safeParse(parsed).success) {
        return parsed;
      }
    } catch {
      // Not JSON; the shape gate reports it.
    }
    return input;
  }
  const pairs = [
    ...trimmed.matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)(?=<arg_key>|$)/gu),
  ];
  if (pairs.length > 0) {
    return Object.fromEntries(
      pairs.map(pair => [
        (pair[1] ?? '').trim(),
        (pair[2] ?? '').replace(/<\/arg_value>\s*$/u, '').trim(),
      ])
    );
  }
  return input;
};

const stringSchema = z.string();
const jsonRecordSchema = z.record(z.string(), z.unknown());

export const scriptEnvelopeSchema = z.object({
  dryRunActions: z
    .array(z.object({ action: z.string(), selector: z.string() }))
    .optional()
    .default([]),
  dryRunUnverified: z.boolean().optional(),
  error: z.string().optional(),
  ok: z.boolean(),
  value: z.unknown().optional(),
});

export type WorkflowScriptEnvelope = z.infer<typeof scriptEnvelopeSchema>;

/** The `{ done: true, result }` shape a workflow script returns to finish. */
export const workflowScriptResultSchema = z.object({
  done: z.literal(true),
  result: z.unknown().optional(),
});

/**
 * The static page-helper preamble injected before every workflow script.
 *
 * Helper design: text-based helpers (clickText, fillLabel, waitForText,
 * readText) mirror the safe-mode snapshot vocabulary — visible text, labels,
 * placeholders — so scripts written from a snapshot need no CSS selectors.
 * Selector helpers stay for pages where text targeting is ambiguous.
 *
 * Dry-run rules: mutations (click, fill, clickText, fillLabel) are recorded,
 * not performed. Waits stay REAL until the first recorded mutation — up to
 * that point the page is in its true state — and are recorded after it,
 * because a skipped click can never produce the awaited content. Reads are
 * always real.
 */
const PAGE_HELPERS_CODE = `
const dryRunActions = [];
const pageIsReal = () => !dryRun || dryRunActions.length === 0;
const isVisible = (el) => {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
};
const normText = (value) => (value ? value.replace(/\\s+/gu, ' ').trim().toLowerCase() : '');
const isTextSpace = (code) =>
  code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 5760 ||
  (code >= 8192 && code <= 8202) || code === 8232 || code === 8233 || code === 8239 ||
  code === 8287 || code === 12288 || code === 65279;
const normalizedIncludesLower = (low, wanted) => {
  if (wanted === '') { return true; }
  if (!wanted.includes(' ')) { return low.includes(wanted); }
  const m = wanted.length;
  const first = wanted.charCodeAt(0);
  let start = low.indexOf(String.fromCharCode(first));
  while (start !== -1) {
    let i = start;
    let j = 0;
    let ok = true;
    while (j < m) {
      const wc = wanted.charCodeAt(j);
      if (wc === 32) {
        if (i >= low.length || !isTextSpace(low.charCodeAt(i))) { ok = false; break; }
        while (i < low.length && isTextSpace(low.charCodeAt(i))) { i += 1; }
        j += 1;
      } else if (i >= low.length || low.charCodeAt(i) !== wc) {
        ok = false; break;
      } else {
        i += 1; j += 1;
      }
    }
    if (ok) { return true; }
    start = low.indexOf(String.fromCharCode(first), start + 1);
  }
  return false;
};
const normalizedIncludes = (raw, wanted) => {
  if (!raw) { return false; }
  if (wanted === '') { return true; }
  return normalizedIncludesLower(raw.toLowerCase(), wanted);
};
// Case-fold a single UTF-16 code unit to a stable uppercase code unit, or
// return -1 when the mapping could expand or differ under CSS text-transform
// (sharp s, ligatures, dotless i, astral pairs). The precheck bails out to the
// real innerText check for those rather than assuming equivalence.
const foldTextCode = (code) => {
  if (code >= 65 && code <= 90) { return code; }
  if (code >= 97 && code <= 122) { return code - 32; }
  if (code < 128) { return code; }
  if (code >= 0xd800 && code <= 0xdfff) { return -1; }
  const ch = String.fromCharCode(code);
  const up = ch.toUpperCase();
  const low = ch.toLowerCase();
  if (up.length !== 1 || low.length !== 1 || low.toUpperCase() !== up) { return -1; }
  return up.charCodeAt(0);
};
// Zero-reflow conservative precheck: rendered innerText can drop hidden text,
// add block whitespace, or change characters via CSS text-transform, but it
// cannot reorder text nodes. A non-whitespace case-insensitive subsequence
// check over every DOM text node (including script/style, which CSS can make
// visible) only rules out matches that are impossible; ambiguous case mapping
// characters pass through to innerText.
const textPrecheck = (wanted) => {
  const body = document.body;
  if (!body) { return false; }
  const target = [];
  for (let i = 0; i < wanted.length; i += 1) {
    const code = wanted.charCodeAt(i);
    if (isTextSpace(code)) { continue; }
    const folded = foldTextCode(code);
    if (folded < 0) { return true; }
    target.push(folded);
  }
  const targetLen = target.length;
  if (targetLen === 0) { return true; }
  let matched = 0;
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const raw = node.nodeValue;
    if (raw) {
      for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (isTextSpace(code)) { continue; }
        const folded = foldTextCode(code);
        if (folded < 0) {
          // Target has no surrogate code units (the loop above bailed), and
          // astral characters cannot case-fold to a BMP target, so skip them.
          if (code >= 0xd800 && code <= 0xdfff) { continue; }
          return true;
        }
        if (folded === target[matched]) {
          matched += 1;
          if (matched === targetLen) { return true; }
        }
      }
    }
    node = walker.nextNode();
  }
  return false;
};
const hasNormalizedText = (wanted) => {
  if (wanted === '') { return true; }
  if (!textPrecheck(wanted)) { return false; }
  return normalizedIncludes(document.body?.innerText, wanted);
};
const unreachable = (message) => {
  if (dryRun && dryRunActions.length > 0) {
    const skipped = new Error(message + ' (not reachable in a dry run)');
    skipped.kiloDryRunUnverified = true;
    return skipped;
  }
  return new Error(message);
};
const findTextLength = (raw, wanted) => {
  if (!raw) { return -1; }
  const have = normText(raw);
  if (have === '') { return -1; }
  if (have === wanted) { return -2; }
  return have.includes(wanted) ? have.length : -1;
};
const findByText = (roots, target) => {
  const wanted = normText(target);
  if (wanted === '') { return null; }
  let partial = null;
  let partialLen = Infinity;
  for (const el of roots) {
    let visible;
    let len = findTextLength(el.getAttribute('aria-label'), wanted);
    if (len === -2) {
      if (visible === undefined) { visible = isVisible(el); }
      if (visible) { return el; }
      continue;
    }
    if (len >= 0 && len < partialLen) {
      if (visible === undefined) { visible = isVisible(el); }
      if (!visible) { continue; }
      partial = el; partialLen = len;
    }
    if (el.firstChild !== null) {
      len = findTextLength(el.textContent, wanted);
      if (len === -2) {
        if (visible === undefined) { visible = isVisible(el); }
        if (visible) { return el; }
        continue;
      }
      if (len >= 0 && len < partialLen) {
        if (visible === undefined) { visible = isVisible(el); }
        if (!visible) { continue; }
        partial = el; partialLen = len;
      }
    }
    if (el instanceof HTMLInputElement) {
      len = findTextLength(el.value, wanted);
      if (len === -2) {
        if (visible === undefined) { visible = isVisible(el); }
        if (visible) { return el; }
        continue;
      }
      if (len >= 0 && len < partialLen) {
        if (visible === undefined) { visible = isVisible(el); }
        if (!visible) { continue; }
        partial = el; partialLen = len;
      }
    }
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      len = findTextLength(el.placeholder, wanted);
      if (len === -2) {
        if (visible === undefined) { visible = isVisible(el); }
        if (visible) { return el; }
        continue;
      }
      if (len >= 0 && len < partialLen) {
        if (visible === undefined) { visible = isVisible(el); }
        if (!visible) { continue; }
        partial = el; partialLen = len;
      }
    }
  }
  return partial;
};
const fillElement = (el, value) => {
  if (el instanceof HTMLSelectElement) {
    const option = [...el.options].find(
      (opt) => normText(opt.value) === normText(value) || normText(opt.textContent) === normText(value)
    );
    if (!option) {
      const labels = [...el.options].slice(0, 20).map((opt) => (opt.textContent ?? '').trim()).filter(Boolean);
      throw new Error('No option matches "' + value + '". Options: ' + labels.join(', ').slice(0, 300));
    }
    el.value = option.value;
  } else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) { setter.call(el, value); } else { el.value = value; }
  } else if (el.isContentEditable) {
    el.textContent = value;
  } else {
    throw new Error('The matched element is not a fillable input. Target the inner input element, or use page.clickText to open it first.');
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
};
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitLimit = (timeoutMs) =>
  typeof timeoutMs === 'number' && timeoutMs > 0 ? Math.min(timeoutMs, 25000) : 15000;
const AUTO_WAIT_MS = 3000;
const autoWait = async (resolveTarget) => {
  const start = Date.now();
  let found = resolveTarget();
  while ((found === null || found === undefined) && pageIsReal() && Date.now() - start < AUTO_WAIT_MS) {
    await sleepMs(100);
    found = resolveTarget();
  }
  return found;
};
const CLICKABLE = 'a, button, [role="button"], [role="option"], [role="tab"], [role="menuitem"], [role="link"], [role="checkbox"], [role="radio"], input[type="submit"], input[type="button"], label, summary';
const FILLABLE = 'input:not([type="hidden"]):not([type="submit"]):not([type="button"]), textarea, select, [contenteditable="true"], [role="combobox"], [role="textbox"], [role="searchbox"]';
const page = {
  __q(selector) {
    const el = document.querySelector(selector);
    if (el === null) { throw unreachable('No element matches selector: ' + selector); }
    return el;
  },
  async click(selector) {
    const el = await autoWait(() => document.querySelector(selector));
    if (el === null) { throw unreachable('No element matches selector: ' + selector); }
    if (dryRun) { dryRunActions.push({ action: 'click', selector }); return; }
    el.click();
  },
  async clickText(text) {
    const el = await autoWait(() => findByText(document.querySelectorAll(CLICKABLE), text));
    if (el === null) { throw unreachable('No clickable element with text: ' + text); }
    if (dryRun) { dryRunActions.push({ action: 'clickText', selector: text }); return; }
    el.click();
  },
  async fill(selector, value) {
    const el = await autoWait(() => document.querySelector(selector));
    if (el === null) { throw unreachable('No element matches selector: ' + selector); }
    if (dryRun) { dryRunActions.push({ action: 'fill', selector }); return; }
    fillElement(el, value);
  },
  async fillLabel(labelText, value) {
    const resolveField = () => {
      let el = findByText(document.querySelectorAll(FILLABLE), labelText);
      if (el === null) {
        const label = findByText(document.querySelectorAll('label'), labelText);
        if (label !== null) {
          el = label.control ?? (label.htmlFor ? document.getElementById(label.htmlFor) : null) ?? label.querySelector(FILLABLE);
        }
      }
      return el;
    };
    const el = await autoWait(resolveField);
    if (el === null || el === undefined) { throw unreachable('No input with label, placeholder, or aria-label: ' + labelText); }
    if (dryRun) { dryRunActions.push({ action: 'fillLabel', selector: labelText }); return; }
    fillElement(el, value);
  },
  text(selector) { return (page.__q(selector).textContent ?? '').trim(); },
  textAll(selector) {
    return Array.from(document.querySelectorAll(selector))
      .map((el) => (el.textContent ?? '').trim());
  },
  readText(maxChars) {
    const limit = typeof maxChars === 'number' && maxChars > 0 ? Math.min(maxChars, 20000) : 6000;
    const text = (document.body?.innerText ?? '').replace(/\\n{3,}/gu, '\\n\\n').trim();
    return text.length > limit ? text.slice(0, limit) + '…' : text;
  },
  attr(selector, name) { return page.__q(selector).getAttribute(name); },
  exists(selector) { return document.querySelector(selector) !== null; },
  hasText(text) { return hasNormalizedText(normText(text)); },
  sleep(ms) {
    const capped = typeof ms === 'number' && ms > 0 ? Math.min(ms, 5000) : 0;
    return sleepMs(capped);
  },
  navigate() {
    throw new Error('page.navigate does not exist. To open another page, return { navigate: "<url>", state: { … } } from the script; the runner navigates and re-runs the script on the new page.');
  },
  goto() {
    throw new Error('page.goto does not exist. To open another page, return { navigate: "<url>", state: { … } } from the script; the runner navigates and re-runs the script on the new page.');
  },
  async waitFor(selector, timeoutMs) {
    if (typeof selector === 'number') { return page.sleep(selector); }
    if (!pageIsReal()) { dryRunActions.push({ action: 'waitFor', selector }); return; }
    const limit = waitLimit(timeoutMs);
    const start = Date.now();
    while (document.querySelector(selector) === null) {
      if (Date.now() - start >= limit) {
        throw new Error('Timed out waiting for selector: ' + selector + ' (' + limit + 'ms). The element never appeared; check the selector or wait for a different one.');
      }
      await sleepMs(100);
    }
  },
  async waitForText(text, timeoutMs) {
    if (!pageIsReal()) { dryRunActions.push({ action: 'waitForText', selector: text }); return; }
    const limit = waitLimit(timeoutMs);
    const wanted = normText(text);
    if (hasNormalizedText(wanted)) { return; }
    await new Promise((resolve, reject) => {
      let done = false;
      let checkTimer = null;
      let fallbackTimer = null;
      let timeoutTimer = null;
      let observer = null;
      const cleanup = () => {
        if (observer !== null) { observer.disconnect(); observer = null; }
        if (checkTimer !== null) { clearTimeout(checkTimer); checkTimer = null; }
        if (fallbackTimer !== null) { clearTimeout(fallbackTimer); fallbackTimer = null; }
        if (timeoutTimer !== null) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      };
      const finish = (error) => {
        if (done) { return; }
        done = true;
        cleanup();
        if (error) { reject(error); } else { resolve(); }
      };
      const check = () => {
        if (done) { return; }
        if (hasNormalizedText(wanted)) { finish(); }
      };
      const scheduleCheck = () => {
        if (done || checkTimer !== null) { return; }
        checkTimer = setTimeout(() => { checkTimer = null; check(); }, 100);
      };
      const scheduleFallback = () => {
        if (done) { return; }
        fallbackTimer = setTimeout(() => {
          fallbackTimer = null;
          check();
          scheduleFallback();
        }, 500);
      };
      if (typeof MutationObserver !== 'undefined') {
        observer = new MutationObserver(scheduleCheck);
        observer.observe(document, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'open', 'aria-hidden'],
        });
      }
      // CSS-only changes (checked transitions, animations, media queries,
      // late stylesheets) and mutations on unfiltered attributes do not wake
      // the observer, so keep a slower safety-net check alongside it.
      scheduleFallback();
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (hasNormalizedText(wanted)) { finish(); }
        else { finish(new Error('Timed out waiting for text: ' + text + ' (' + limit + 'ms). The text never appeared on the page.')); }
      }, limit);
    });
  },
};
`;

/**
 * Models pass the script either as a bare function body (the documented
 * contract) or as a complete function expression like
 * `async ({ page, state, input }) => { … }`. Wrapping an expression in a
 * body would define a function and return undefined, so expression-shaped
 * scripts are used directly instead.
 */
/**
 * Build the injected page code for a single workflow page eval.
 * The script is embedded with `JSON.stringify` and compiled at run time:
 * first as a function EXPRESSION (models pass `async ({ page }) => { … }`
 * despite the body contract), and when that does not compile, as the
 * documented async function body. An expression that evaluates to a
 * non-function (an IIFE) already ran during classification, so it reports a
 * script-shape error instead of running a second time as a body.
 * Compiling instead of pattern
 * matching classifies every shape correctly — a body that starts with a
 * helper function declaration is not an expression, and vice versa.
 * `input` is re-injected on every page so scripts never lose run inputs
 * across navigations; `state` carries only what the script returns.
 */
/* eslint-disable prefer-template, max-params -- Concatenation with JSON.stringify avoids template-literal injection from untrusted workflow scripts; the page code needs all four values. */
export const buildWorkflowPageCode = (
  script: string,
  state: unknown,
  dryRun: boolean,
  input: unknown = {}
): string =>
  'const dryRun = ' +
  JSON.stringify(dryRun) +
  ';\n' +
  PAGE_HELPERS_CODE +
  'const scriptText = ' +
  JSON.stringify(script) +
  ';\n' +
  'const AsyncFunctionCtor = Object.getPrototypeOf(async () => {}).constructor;\n' +
  'let workflow;\n' +
  'let compiledExpression;\n' +
  'try {\n' +
  "  compiledExpression = new Function('return (' + scriptText + '\\n);');\n" +
  '} catch {\n' +
  '  // Not an expression: fall through to the body form.\n' +
  '}\n' +
  'if (compiledExpression !== undefined) {\n' +
  '  // Invoking the probe runs an IIFE once (its side effects included); any outcome but a clean function must NOT reach the body form, which would execute it a second time.\n' +
  '  let candidate;\n' +
  '  try {\n' +
  '    candidate = compiledExpression();\n' +
  '  } catch (error) {\n' +
  "    return { ok: false, error: 'Workflow script threw while evaluating: ' + String(error && error.message ? error.message : error) + '. Pass an async ({ page, state, input }) => { … } function (or a bare function body); do not invoke it yourself.', dryRunActions };\n" +
  '  }\n' +
  "  if (typeof candidate === 'function') { workflow = candidate; }\n" +
  "  else { return { ok: false, error: 'Workflow script must be a function, but evaluated to a non-function value. Pass an async ({ page, state, input }) => { … } function (or a bare function body); do not invoke it yourself.', dryRunActions }; }\n" +
  '}\n' +
  'if (workflow === undefined) {\n' +
  "  workflow = new AsyncFunctionCtor('{ page, state, input }', scriptText);\n" +
  '}\n' +
  'try {\n' +
  '  const value = await workflow({ page, state: ' +
  JSON.stringify(state) +
  ', input: ' +
  JSON.stringify(input) +
  ' });\n' +
  '  return { ok: true, value, dryRunActions };\n' +
  '} catch (error) {\n' +
  '  return {\n' +
  '    ok: false,\n' +
  '    error: error instanceof Error ? error.message : String(error),\n' +
  '    dryRunActions,\n' +
  '    dryRunUnverified: error instanceof Error && error.kiloDryRunUnverified === true,\n' +
  '  };\n' +
  '}';
/* eslint-enable prefer-template */

interface RunWorkflowOptions {
  dryRun?: boolean;
  input?: unknown;
  signal?: AbortSignal;
  tabId: number;
  workflow: AgentWorkflow;
}

const isRunStopped = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

export const NAVIGATION_RECOVERY_FALLBACK_MS = 1500;

/**
 * Wait for the navigation a click started. Callers with a tab-event transport
 * wait for the tab load to settle; callers without one keep the bounded 1.5 s
 * settle delay, which abort stops immediately.
 */
const waitForNavigationOrFallback = async (
  deps: WorkflowRunnerDeps,
  tabId: number,
  previousUrl: string,
  signal: AbortSignal | undefined
): Promise<void> => {
  if (isRunStopped(signal)) {
    return;
  }
  if (deps.waitForNavigation !== undefined) {
    await deps.waitForNavigation(tabId, {
      previousUrl,
      signal,
      timeoutMs: WORKFLOW_NAVIGATION_TIMEOUT_MS,
    });
    return;
  }

  // eslint-disable-next-line promise/avoid-new -- An abort-aware bounded timer has no promise-returning primitive to defer to.
  await new Promise<void>(resolve => {
    let settled = false;
    // oxlint-disable-next-line unicorn/no-useless-undefined -- init-declarations requires an initializer; the handle is assigned before any completion path can run.
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined = undefined;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timeoutHandle = setTimeout(
      finish,
      deps.navigationRecoveryFallbackMs ?? NAVIGATION_RECOVERY_FALLBACK_MS
    );
    if (signal?.aborted === true) {
      finish();
      return;
    }
    signal?.addEventListener('abort', finish, { once: true });
  });
};

const URL_CONTINUATION_CHARS = String.raw`[A-Za-z0-9_~/?#\[\]@$&*+=%-]`;
const TRAILING_PUNCTUATION_WITH_CONTINUATION = String.raw`[.,;:!]${URL_CONTINUATION_CHARS}`;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const defaultPortForProtocol = (protocol: string): string | undefined => {
  switch (protocol) {
    case 'http:': {
      return '80';
    }
    case 'https:': {
      return '443';
    }
    default: {
      return undefined;
    }
  }
};

const urlUserInfo = (url: URL): string => {
  if (url.username === '' && url.password === '') {
    return '';
  }
  return `${url.username}${url.password === '' ? '' : `:${url.password}`}@`;
};

const urlWithDefaultPort = (url: URL, defaultPort: string): string => {
  const authority = `${url.hostname}:${defaultPort}`;
  return `${url.protocol}//${urlUserInfo(url)}${authority}${url.pathname}${url.search}${url.hash}`;
};

const splitUrlAuthority = (
  value: string
): { prefix: string; userinfo: string; host: string; rest: string } | undefined => {
  const schemeEnd = value.indexOf('://');
  if (schemeEnd <= 0) {
    return undefined;
  }
  const scheme = value.slice(0, schemeEnd);
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
    return undefined;
  }
  const authorityStart = schemeEnd + 3;
  const restMatch = /[/?#]/.exec(value.slice(authorityStart));
  const authorityEnd = restMatch === null ? value.length : authorityStart + restMatch.index;
  const authority = value.slice(authorityStart, authorityEnd);
  const userinfoEnd = authority.lastIndexOf('@');
  return {
    host: userinfoEnd === -1 ? authority : authority.slice(userinfoEnd + 1),
    prefix: value.slice(0, authorityStart),
    rest: value.slice(authorityEnd),
    userinfo: userinfoEnd === -1 ? '' : authority.slice(0, userinfoEnd + 1),
  };
};

const escapeCaseInsensitive = (value: string): string =>
  escapeRegExp(value).replace(
    /[A-Za-z]/g,
    character => `[${character.toLowerCase()}${character.toUpperCase()}]`
  );

const escapeUrlVariant = (value: string): string => {
  const parts = splitUrlAuthority(value);
  if (parts === undefined) {
    return escapeRegExp(value);
  }
  // Scheme and host are case-insensitive per RFC 3986; userinfo, path, query and fragment are not.
  return `${escapeCaseInsensitive(parts.prefix)}${escapeRegExp(parts.userinfo)}${escapeCaseInsensitive(parts.host)}${escapeRegExp(parts.rest)}`;
};

const urlLookupKey = (value: string): string => {
  const parts = splitUrlAuthority(value);
  if (parts === undefined) {
    return value;
  }
  return `${parts.prefix.toLowerCase()}${parts.userinfo}${parts.host.toLowerCase()}${parts.rest}`;
};

const urlWithOmittedRootSlash = (value: string): string | undefined => {
  const parts = splitUrlAuthority(value);
  if (parts === undefined || !parts.rest.startsWith('/')) {
    return undefined;
  }
  const rest = parts.rest.slice(1);
  if (!rest.startsWith('?') && !rest.startsWith('#')) {
    return undefined;
  }
  return `${parts.prefix}${parts.userinfo}${parts.host}${rest}`;
};

const addUrlReplacements = (replacements: Map<string, string>, candidate: string): void => {
  if (candidate === '') {
    return;
  }
  const shortenedUrl = sanitizeTabContextUrl(candidate);
  if (shortenedUrl === '' || shortenedUrl === '[invalid URL]') {
    return;
  }
  const candidates = new Set([candidate]);
  try {
    // The browser normalizes URLs (root slash, host case, default port).
    // An error message can therefore spell the same page differently from the tab URL.
    const normalizedUrl = new URL(candidate);
    candidates.add(normalizedUrl.href);
    const defaultPort = defaultPortForProtocol(normalizedUrl.protocol);
    if (defaultPort !== undefined && normalizedUrl.port === '') {
      candidates.add(urlWithDefaultPort(normalizedUrl, defaultPort));
    }
  } catch {
    // A malformed URL only contributes its literal candidate.
  }
  const slashlessCandidates: string[] = [];
  for (const value of candidates) {
    const withoutRootSlash = urlWithOmittedRootSlash(value);
    if (withoutRootSlash !== undefined) {
      slashlessCandidates.push(withoutRootSlash);
    }
  }
  for (const value of slashlessCandidates) {
    candidates.add(value);
  }
  for (const value of candidates) {
    const hashIndex = value.indexOf('#');
    const withoutHash = hashIndex === -1 ? value : value.slice(0, hashIndex);
    const withoutQueryOrHash = withoutHash.split('?')[0] ?? withoutHash;
    for (const variant of [value, withoutHash, withoutQueryOrHash]) {
      if (variant !== '' && variant !== shortenedUrl && !shortenedUrl.includes(variant)) {
        replacements.set(variant, shortenedUrl);
      }
    }
  }
};

export const shortenUrlInMessage = (
  message: string,
  url: string,
  ...otherUrls: string[]
): string => {
  const replacements = new Map<string, string>();
  for (const candidate of [url, ...otherUrls]) {
    addUrlReplacements(replacements, candidate);
  }
  if (replacements.size === 0) {
    return message;
  }
  const lookups = new Map<string, string>();
  for (const [variant, shortenedUrl] of replacements) {
    lookups.set(urlLookupKey(variant), shortenedUrl);
  }
  const variants = [...replacements.keys()].toSorted((left, right) => right.length - left.length);
  const pattern = new RegExp(
    `(?:${variants.map(value => escapeUrlVariant(value)).join('|')})(?!${URL_CONTINUATION_CHARS})(?!${TRAILING_PUNCTUATION_WITH_CONTINUATION})`,
    'g'
  );
  return message.replace(
    pattern,
    match => replacements.get(match) ?? lookups.get(urlLookupKey(match)) ?? match
  );
};

/**
 * Echo a short preview of an invalid script return value so the caller can
 * see what the script actually produced, plus the two valid shapes.
 */
const invalidValueError = (value: unknown, dryRun: boolean, url: string): string => {
  let preview = '';
  try {
    preview = JSON.stringify(value) ?? String(value);
  } catch {
    preview = String(value);
  }
  preview = shortenUrlInMessage(preview, url);
  if (preview.length > 200) {
    preview = `${preview.slice(0, 200)}…`;
  }

  const dryRunHint = dryRun
    ? ' This was a dry run: clicks and fills are recorded, not performed, so content they would produce never appears — return early (e.g. after page.exists checks) instead of reading absent results.'
    : '';

  return `Workflow script returned an invalid value: ${preview}. Return { done: true, result } to finish, or { navigate: "<url>", state: { … } } to continue on another page.${dryRunHint}`;
};

const caughtErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

type NavigationValidationResult =
  | { kind: 'ok'; navigateUrl: string; nextState: Record<string, unknown> }
  | { kind: 'error'; errorResult: WorkflowRunResult };

const validateNavigationState = (
  workflow: Pick<AgentWorkflow, 'scopeOrigin' | 'pathPrefix'>,
  innerValue: Record<string, unknown>,
  url: string,
  navigateUrl: string
): NavigationValidationResult => {
  const nextState = innerValue['state'];

  // Reject null, undefined, primitives, and arrays as navigation state.
  const parsedState = jsonRecordSchema.safeParse(nextState);
  if (!parsedState.success) {
    return {
      errorResult: {
        error:
          'Workflow script returned { navigate } without a state object. Return { navigate: "<url>", state: { … } } — state must be a JSON object (use {} when nothing needs to carry over).',
        ok: false,
        pageUrl: sanitizeTabContextUrl(url),
      },
      kind: 'error' as const,
    };
  }

  const stateObject = parsedState.data;

  // Serialize state and check length.
  let serializedState = '';
  try {
    serializedState = JSON.stringify(stateObject);
  } catch {
    return {
      errorResult: {
        error: 'Workflow state is not serializable.',
        ok: false,
        pageUrl: sanitizeTabContextUrl(url),
      },
      kind: 'error' as const,
    };
  }

  if (serializedState.length > MAX_WORKFLOW_STATE_LENGTH) {
    return {
      errorResult: {
        error: 'Workflow state exceeds the size limit.',
        ok: false,
        pageUrl: sanitizeTabContextUrl(url),
      },
      kind: 'error' as const,
    };
  }

  // Check navigation target is in scope.
  if (!matchesWorkflowScope(workflow, navigateUrl)) {
    return {
      errorResult: {
        error: `Navigation target ${sanitizeTabContextUrl(navigateUrl)} is outside the workflow scope ${formatWorkflowScope(workflow)}. Navigate only within the scope, or save the workflow with a wider scope.`,
        ok: false,
        pageUrl: sanitizeTabContextUrl(url),
      },
      kind: 'error' as const,
    };
  }

  return { kind: 'ok' as const, navigateUrl, nextState: stateObject };
};

/**
 * Run a stored workflow script across one or more pages.
 *
 * The script receives `{ page, state, input }`: page provides DOM helpers,
 * input holds the run inputs on every page, and state carries what the
 * script returns across navigations (`state.input` also mirrors input on
 * the first page for older scripts). The script must return one of:
 * - `{ done: true, result: <JSON-serializable> }` to finish
 * - `{ navigate: '<url>', state: <JSON object> }` to move to the next page
 * A thrown error fails the run with the error message and the page URL.
 *
 * Dry runs record click/fill actions instead of performing them. Navigations
 * still happen. Once an action has been recorded, a later unreachable selector
 * or a script that returns no value yields a successful dry-run result with
 * the recorded actions and a note asking for a real run; selector errors
 * before any recorded action still fail. Dry run is a convenience, not a
 * security boundary.
 */
export const runWorkflow = async (
  deps: WorkflowRunnerDeps,
  options: RunWorkflowOptions
): Promise<WorkflowRunResult> => {
  const { workflow, tabId, input, dryRun = false, signal } = options;
  const dryRunActions: { action: string; selector: string }[] = [];

  const result = await (async (): Promise<WorkflowRunResult> => {
    // 1. Approval gate — also applies to dry runs.
    if (!(await isWorkflowApproved(workflow))) {
      return {
        error:
          'Workflow script is not approved. Save it again with save_workflow (same workflowId) so the user can approve this version on the card.',
        ok: false,
      };
    }

    // 2a. Tolerant string coercion; the shape gate below catches what does not parse.
    const coercedInput = coerceWorkflowRunInput(input);
    // 2b. Input shape gate — before any navigation. Name the declared params: a weak model that sent a bare string loops on a generic message (measured), but corrects when told the exact object to send.
    const parsedInput =
      coercedInput === undefined ? undefined : jsonRecordSchema.safeParse(coercedInput);
    if (parsedInput !== undefined && !parsedInput.success) {
      const params = workflow.params ?? [];
      const exampleParam = params.find(param => param.required === true) ?? params[0];
      const example = exampleParam === undefined ? '{}' : `{"${exampleParam.name}": "<value>"}`;
      const declared =
        params.length > 0
          ? params.map(param => param.name).join(', ')
          : 'none — omit input entirely';
      return {
        error: `run_workflow input must be a JSON object mapping declared param names to values, e.g. ${example}. Declared params: ${declared}.`,
        ok: false,
      };
    }

    const normalizedInput =
      parsedInput !== undefined && parsedInput.success ? parsedInput.data : {};

    /* Input is embedded in the injected page code on every page, so it carries
       the same bound as navigation state. */
    let serializedInput = '';
    try {
      serializedInput = JSON.stringify(normalizedInput);
    } catch {
      return { error: 'run_workflow input is not JSON-serializable.', ok: false };
    }
    if (serializedInput.length > MAX_WORKFLOW_STATE_LENGTH) {
      return {
        error: `run_workflow input exceeds the size limit (${String(MAX_WORKFLOW_STATE_LENGTH)} characters). Pass only the values the workflow declares as params.`,
        ok: false,
      };
    }

    // 2c. Declared-params gate — actionable message listing every missing value.
    const missingParams = findMissingRequiredParams(workflow, normalizedInput);
    if (missingParams.length > 0) {
      return { error: formatMissingParamsError(missingParams), ok: false };
    }

    // 2. Optional startUrl navigation.
    if (workflow.startUrl !== undefined && workflow.startUrl !== '') {
      if (!matchesWorkflowScope(workflow, workflow.startUrl)) {
        return {
          error: `Workflow startUrl ${sanitizeTabContextUrl(workflow.startUrl)} is outside the workflow scope ${formatWorkflowScope(workflow)}. Update the workflow so startUrl matches the scope.`,
          ok: false,
        };
      }
      try {
        await deps.navigateTab(tabId, workflow.startUrl);
      } catch (error) {
        return {
          error: `Navigation to the startUrl failed: ${shortenUrlInMessage(caughtErrorMessage(error), workflow.startUrl)}`,
          ok: false,
        };
      }
      if (isRunStopped(signal)) {
        return { error: 'Run stopped.', ok: false };
      }
    }

    // 3. Initialize before the loop. `state.input` mirrors `input` on the first
    // Page for scripts written against the old contract.
    let state: WorkflowScriptState = { input: normalizedInput };
    let pagesVisited = 0;
    let navigationRecoveries = 0;

    // 4. Loop, at most MAX_WORKFLOW_PAGES_PER_RUN iterations.
    for (let pageIndex = 0; pageIndex < MAX_WORKFLOW_PAGES_PER_RUN; pageIndex++) {
      // A. Abort check.
      if (isRunStopped(signal)) {
        return { error: 'Run stopped.', ok: false };
      }

      // B. Scope check on current tab URL.
      let url = '';
      try {
        // eslint-disable-next-line no-await-in-loop -- Sequential workflow execution by design.
        url = await deps.getTabUrl(tabId);
      } catch (error) {
        return {
          error: `Could not read the tab URL: ${error instanceof Error ? error.message : String(error)}`,
          ok: false,
        };
      }
      if (isRunStopped(signal)) {
        return { error: 'Run stopped.', ok: false };
      }
      if (!matchesWorkflowScope(workflow, url)) {
        return {
          error: `Tab is at ${sanitizeTabContextUrl(url)}, but this workflow only runs on ${formatWorkflowScope(workflow)}. Navigate the tab there first, or save the workflow with a startUrl so runs navigate automatically.`,
          ok: false,
          pageUrl: sanitizeTabContextUrl(url),
        };
      }

      // C. Build the injected code.
      const code = buildWorkflowPageCode(workflow.script, state, dryRun, normalizedInput);

      // D. Eval in the tab.
      // eslint-disable-next-line no-await-in-loop — Sequential workflow execution by design.
      const evalResult = await deps.evalInTab(tabId, code, workflow.scopeOrigin);
      if (isRunStopped(signal)) {
        return { error: 'Run stopped.', ok: false };
      }
      if (!evalResult.ok) {
        // A real click can navigate the page mid-eval; the destroyed execution context IS the navigation the script wanted. Re-run the script on the landed page with the same state, exactly like the { navigate } path. Event-driven when available, bounded fallback otherwise, and a 3-recovery cap.
        if (!dryRun && isNavigationDestroyedEval(evalResult.error) && navigationRecoveries < 3) {
          navigationRecoveries += 1;
          // eslint-disable-next-line no-await-in-loop -- Sequential workflow execution by design.
          await waitForNavigationOrFallback(deps, tabId, url, signal);
          // eslint-disable-next-line no-continue -- Mirrors the { navigate } path: same state, next page iteration.
          continue;
        }
        return {
          error: shortenUrlInMessage(evalResult.error, url),
          ok: false,
          pageUrl: sanitizeTabContextUrl(url),
        };
      }

      // E. Increment pagesVisited and parse layer-2 envelope.
      pagesVisited++;

      const envelope = scriptEnvelopeSchema.safeParse(evalResult.value);
      if (!envelope.success) {
        return {
          error: invalidValueError(evalResult.value, dryRun, url),
          ok: false,
          pageUrl: sanitizeTabContextUrl(url),
        };
      }

      // Accumulate dryRunActions.
      const pageActions = envelope.data.dryRunActions;
      dryRunActions.push(...pageActions);

      /* A dry run cannot reach content its own skipped clicks would have produced.
         Selectors up to the first recorded action are verified, so this reports
         success with the recorded actions instead of failing a correct script. */
      if (dryRun && envelope.data.dryRunUnverified === true) {
        return {
          ok: true,
          pagesVisited,
          result: {
            dryRun: true,
            note: `Selectors before the first recorded action are verified. The script then stopped: ${shortenUrlInMessage(envelope.data.error ?? 'a later selector was unreachable.', url)} That is expected in a dry run, because recorded clicks and fills never change the page. Ask the user to start a real run to verify the rest.`,
          },
        };
      }

      // Script threw an error.
      if (!envelope.data.ok) {
        return {
          error: shortenUrlInMessage(envelope.data.error ?? 'Unknown script error.', url),
          ok: false,
          pageUrl: sanitizeTabContextUrl(url),
        };
      }

      const parsedValue = jsonRecordSchema.safeParse(envelope.data.value);
      if (!parsedValue.success) {
        /* Same reasoning as above: a dry-run script that falls through without a
           return value usually read post-action content that never rendered. */
        if (dryRun && dryRunActions.length > 0) {
          return {
            ok: true,
            pagesVisited,
            result: {
              dryRun: true,
              note: 'Selectors before the first recorded action are verified. The script returned no value, which is expected in a dry run when it reads content that recorded clicks and fills would have produced. Ask the user to start a real run to verify the rest.',
            },
          };
        }

        return {
          error: invalidValueError(envelope.data.value, dryRun, url),
          ok: false,
          pageUrl: sanitizeTabContextUrl(url),
        };
      }

      const innerValue = parsedValue.data;

      // Success: { done: true, result: <unknown> }
      if (innerValue['done'] === true) {
        return { ok: true, pagesVisited, result: innerValue['result'] };
      }

      // Navigation: { navigate: string, state: object }
      const navigateValue = stringSchema.safeParse(innerValue['navigate']);
      if (navigateValue.success && navigateValue.data.length > 0) {
        const validationResult = validateNavigationState(
          workflow,
          innerValue,
          url,
          navigateValue.data
        );

        if (validationResult.kind === 'error') {
          return validationResult.errorResult;
        }

        state = validationResult.nextState;
        try {
          // eslint-disable-next-line no-await-in-loop -- Sequential workflow execution by design.
          await deps.navigateTab(tabId, validationResult.navigateUrl);
        } catch (error) {
          return {
            error: `Navigation to ${sanitizeTabContextUrl(validationResult.navigateUrl)} failed: ${shortenUrlInMessage(caughtErrorMessage(error), url, validationResult.navigateUrl)}`,
            ok: false,
            pageUrl: sanitizeTabContextUrl(url),
          };
        }
        // eslint-disable-next-line no-continue -- Clearer than deep nesting for this state machine.
        continue;
      }

      // Anything else is invalid.
      return {
        error: invalidValueError(innerValue, dryRun, url),
        ok: false,
        pageUrl: sanitizeTabContextUrl(url),
      };
    }

    // 5. Loop exhausted.
    return {
      error: `Workflow exceeded the page limit (${String(MAX_WORKFLOW_PAGES_PER_RUN)} pages). The script returned { navigate } on every page. Branch on state so the results page returns { done: true, result } — e.g. first page returns { navigate: url, state: { searched: true } }, and when state.searched is true the script reads the results and finishes.`,
      ok: false,
    };
  })();

  return dryRun ? { ...result, dryRunActions } : result;
};
