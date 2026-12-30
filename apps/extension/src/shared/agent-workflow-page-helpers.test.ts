// @vitest-environment jsdom
/* eslint-disable max-lines, id-length, jest/no-hooks, jest/no-conditional-in-test, jest/require-top-level-describe, typescript-eslint/no-unsafe-type-assertion, typescript-eslint/no-unsafe-call -- Executes injected page code against jsdom; the DOM shims and envelope casts are test-only. */
/**
 * Executes the built workflow page code against a real DOM (jsdom), so the
 * text-based helpers (clickText, fillLabel, waitForText, readText, hasText)
 * and the dry-run recording rules are tested end to end, not by string
 * inspection.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildWorkflowPageCode } from './agent-workflow-runner';
import type { WorkflowScriptEnvelope } from './agent-workflow-runner';

const runPageCode = async (
  script: string,
  { dryRun = false, input = {} }: { dryRun?: boolean; input?: unknown } = {}
): Promise<WorkflowScriptEnvelope> => {
  const code = buildWorkflowPageCode(script, { input }, dryRun, input);
  // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval -- mirrors the tab injection path
  const value = await (new Function(`return (async () => { ${code} })()`)() as Promise<unknown>);
  // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only envelope
  return value as WorkflowScriptEnvelope;
};

/*
 * Runs a page script under fake timers and advances the clock far enough for
 * the script's waits to settle, failing loudly if they did not.
 */
const runPageCodeWithTimers = async (
  script: string,
  advanceMs: number,
  options?: { dryRun?: boolean; input?: unknown }
): Promise<WorkflowScriptEnvelope> => {
  vi.useFakeTimers();
  try {
    let settled = false;
    const pending = (async () => {
      const envelope = await runPageCode(script, options);
      settled = true;
      return envelope;
    })();
    // eslint-disable-next-line promise/prefer-await-to-then -- mark the promise handled before advancing so a surprise rejection cannot go unhandled
    void pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(advanceMs);
    expect(settled).toBe(true);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
};

beforeEach(() => {
  document.body.innerHTML = '';
  // Jsdom has no layout: give every element a visible rect.
  Element.prototype.getBoundingClientRect = () =>
    ({ bottom: 20, height: 20, left: 0, right: 100, top: 0, width: 100, x: 0, y: 0 }) as DOMRect;
  // Jsdom has no innerText: mirror textContent for the helpers that read it.
  Object.defineProperty(HTMLElement.prototype, 'innerText', {
    configurable: true,
    get(this: HTMLElement) {
      return this.textContent ?? '';
    },
  });
});

describe('clickText', () => {
  it('clicks a button by its visible text', async () => {
    document.body.innerHTML = '<button id="go">Search flights</button>';
    let clicked = false;
    document.querySelector('#go')?.addEventListener('click', () => {
      clicked = true;
    });

    const result = await runPageCode(
      'await page.clickText("Search flights"); return { done: true, result: "ok" };'
    );

    expect(result.ok).toBe(true);
    expect(clicked).toBe(true);
  });

  it('prefers an exact match over a partial match', async () => {
    document.body.innerHTML =
      '<button id="a">Search everything on this site</button><button id="b">Search</button>';
    let hit = '';
    document.querySelector('#a')?.addEventListener('click', () => {
      hit = 'a';
    });
    document.querySelector('#b')?.addEventListener('click', () => {
      hit = 'b';
    });

    await runPageCode('await page.clickText("search"); return { done: true, result: null };');

    expect(hit).toBe('b');
  });

  it('matches by aria-label', async () => {
    document.body.innerHTML = '<button id="x" aria-label="Close dialog">×</button>';
    let clicked = false;
    document.querySelector('#x')?.addEventListener('click', () => {
      clicked = true;
    });

    await runPageCode('await page.clickText("Close dialog"); return { done: true, result: null };');

    expect(clicked).toBe(true);
  });

  it('fails with a clear error when nothing matches', async () => {
    document.body.innerHTML = '<button>Other</button>';

    // Auto-wait polls every 100ms for 3000ms before giving up.
    const result = await runPageCodeWithTimers(
      'await page.clickText("Missing"); return { done: true, result: null };',
      3100
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('No clickable element with text: Missing');
  });
});

describe('fillLabel', () => {
  it('fills an input matched by placeholder and fires input/change', async () => {
    document.body.innerHTML = '<input id="q" placeholder="Where to?">';
    const events: string[] = [];
    const inputEl = document.querySelector<HTMLInputElement>('#q');
    inputEl?.addEventListener('input', () => events.push('input'));
    inputEl?.addEventListener('change', () => events.push('change'));

    const result = await runPageCode(
      'await page.fillLabel("where to?", input.destination); return { done: true, result: null };',
      { input: { destination: 'Paris' } }
    );

    expect(result.ok).toBe(true);
    expect(inputEl?.value).toBe('Paris');
    expect(events).toStrictEqual(['input', 'change']);
  });

  it('fills an input through its <label for>', async () => {
    document.body.innerHTML = '<label for="city">City, St</label><input id="city" name="c">';

    await runPageCode(
      'await page.fillLabel("City, St", "SF"); return { done: true, result: null };'
    );

    expect(document.querySelector<HTMLInputElement>('#city')?.value).toBe('SF');
  });

  it('selects a select option by its text', async () => {
    document.body.innerHTML =
      '<select aria-label="Cabin class"><option value="e">Economy</option><option value="b">Business</option></select>';

    await runPageCode(
      'await page.fillLabel("Cabin class", "Business"); return { done: true, result: null };'
    );

    expect(document.querySelector('select')?.value).toBe('b');
  });

  it('fails with a clear error when no input matches', async () => {
    // Auto-wait polls every 100ms for 3000ms before giving up.
    const result = await runPageCodeWithTimers(
      'await page.fillLabel("Missing", "x"); return { done: true, result: null };',
      3100
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('No input with label, placeholder, or aria-label: Missing');
  });
});

describe('readText and hasText', () => {
  it('returns the visible page text, bounded', async () => {
    document.body.innerHTML = '<main>Flights to Paris from €245</main>';

    const result = await runPageCode('return { done: true, result: page.readText() };');

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect(
      (
        result.value as {
          result: string;
        }
      ).result ?? ''
    ).toContain('Paris');
  });

  it('caps readText output at the requested limit', async () => {
    document.body.innerHTML = `<main>${'x'.repeat(9000)}</main>`;

    const result = await runPageCode('return { done: true, result: page.readText(100) };');

    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result.length).toBeLessThanOrEqual(101);
  });

  it('hasText matches case-insensitively', async () => {
    document.body.innerHTML = '<p>Loading Results</p>';

    const result = await runPageCode('return { done: true, result: page.hasText("loading") };');

    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: boolean }).result).toBe(true);
  });
});

describe('waitForText', () => {
  it('resolves immediately when the text is present', async () => {
    document.body.innerHTML = '<p>results ready</p>';

    const result = await runPageCode(
      'await page.waitForText("results ready", 500); return { done: true, result: "ok" };'
    );

    expect(result.ok).toBe(true);
  });

  it('times out with a clear error when the text never appears', async () => {
    const result = await runPageCodeWithTimers(
      'await page.waitForText("never", 300); return { done: true, result: "ok" };',
      350
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('Timed out waiting for text: never');
  });
});

describe('dry-run recording', () => {
  it('records clickText and fillLabel instead of acting', async () => {
    document.body.innerHTML = '<button id="go">Go</button><input placeholder="City">';
    let clicked = false;
    document.querySelector('#go')?.addEventListener('click', () => {
      clicked = true;
    });

    const result = await runPageCode(
      'await page.fillLabel("City", "SF"); await page.clickText("Go"); return { done: true, result: null };',
      { dryRun: true }
    );

    expect(result.ok).toBe(true);
    expect(clicked).toBe(false);
    expect(document.querySelector('input')?.value).toBe('');
    expect(result.dryRunActions).toStrictEqual([
      { action: 'fillLabel', selector: 'City' },
      { action: 'clickText', selector: 'Go' },
    ]);
  });

  it('keeps waits real before the first recorded action', async () => {
    document.body.innerHTML = '<p>ready</p>';

    const result = await runPageCode(
      'await page.waitForText("ready", 300); return { done: true, result: page.readText() };',
      { dryRun: true }
    );

    expect(result.ok).toBe(true);
    expect(result.dryRunActions).toStrictEqual([]);
  });

  it('records waits after the first recorded action', async () => {
    document.body.innerHTML = '<button>Go</button>';

    const result = await runPageCode(
      'await page.clickText("Go"); await page.waitForText("never appears", 100); return { done: true, result: null };',
      { dryRun: true }
    );

    expect(result.ok).toBe(true);
    expect(result.dryRunActions).toStrictEqual([
      { action: 'clickText', selector: 'Go' },
      { action: 'waitForText', selector: 'never appears' },
    ]);
  });

  it('marks a missing target after a recorded action as dry-run unverified', async () => {
    document.body.innerHTML = '<button>Go</button>';

    const result = await runPageCode(
      'await page.clickText("Go"); await page.clickText("Only after go"); return { done: true, result: null };',
      { dryRun: true }
    );

    expect(result.ok).toBe(false);
    expect(result.dryRunUnverified).toBe(true);
  });

  it('fails hard on a missing target before any recorded action', async () => {
    // Auto-wait polls every 100ms for 3000ms before giving up.
    const result = await runPageCodeWithTimers(
      'await page.clickText("Missing"); return { done: true, result: null };',
      3100,
      { dryRun: true }
    );

    expect(result.ok).toBe(false);
    expect(result.dryRunUnverified).toBeFalsy();
  });
});

describe('function-expression scripts', () => {
  it('runs a full async arrow function script', async () => {
    document.body.innerHTML = '<p>expression works</p>';

    const result = await runPageCode(
      'async ({ page, state, input }) => { return { done: true, result: page.hasText("expression works") }; }'
    );

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: boolean }).result).toBe(true);
  });

  it('runs a full function declaration expression script', async () => {
    const result = await runPageCode(
      'async function run({ page, state, input }) { return { done: true, result: input.topic }; }',
      { input: { topic: 'rust' } }
    );

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result).toBe('rust');
  });

  it('still runs a bare body script', async () => {
    const result = await runPageCode('return { done: true, result: input.topic };', {
      input: { topic: 'go' },
    });

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result).toBe('go');
  });
});

describe('findByText work bounds', () => {
  it('only checks visibility for elements whose text matches', async () => {
    document.body.innerHTML =
      '<button id="a">Other</button><button id="b">Another</button><button id="c">Target</button>';
    let clicked = '';
    const onClick = (event: MouseEvent) => {
      clicked = (event.target as HTMLElement).id;
    };
    document.body.addEventListener('click', onClick);
    let rectCalls = 0;
    // eslint-disable-next-line typescript-eslint/unbound-method -- test spy wraps the prototype method
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function getBoundingClientRect(this: Element) {
      rectCalls += 1;
      return original.call(this);
    };

    try {
      await runPageCode('await page.clickText("Target"); return { done: true, result: null };');
    } finally {
      document.body.removeEventListener('click', onClick);
      Element.prototype.getBoundingClientRect = original;
    }

    expect(clicked).toBe('c');
    expect(rectCalls).toBe(1);
  });

  it('does not read textContent when an aria-label is an exact match', async () => {
    document.body.innerHTML = '<button id="a" aria-label="Search">Search</button>';
    const target = document.querySelector('#a');
    if (!target) {
      throw new Error('missing test target');
    }
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    let reads = 0;
    Object.defineProperty(target, 'textContent', {
      configurable: true,
      get(this: Node) {
        reads += 1;
        return (desc?.get?.call(this) as string | undefined) ?? '';
      },
    });

    const result = await runPageCode(
      'await page.clickText("Search"); return { done: true, result: null };'
    );

    expect(result.ok).toBe(true);
    expect(reads).toBe(0);
  });

  it('does not read textContent from an element with no children', async () => {
    document.body.innerHTML =
      '<button id="empty" aria-label="Nope"></button><button id="b">Target</button>';
    const empty = document.querySelector('#empty');
    if (!empty) {
      throw new Error('missing test target');
    }
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    let reads = 0;
    Object.defineProperty(empty, 'textContent', {
      configurable: true,
      get(this: Node) {
        reads += 1;
        return (desc?.get?.call(this) as string | undefined) ?? '';
      },
    });

    const result = await runPageCode(
      'await page.clickText("Target"); return { done: true, result: null };'
    );

    expect(result.ok).toBe(true);
    expect(reads).toBe(0);
  });

  it('does not let a hidden exact match shadow a visible one', async () => {
    document.body.innerHTML = '<button id="hidden">Go</button><button id="shown">Go</button>';
    const hidden = document.querySelector('#hidden');
    if (hidden) {
      hidden.getBoundingClientRect = () =>
        ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0 }) as DOMRect;
    }
    let clicked = '';
    document.querySelector('#shown')?.addEventListener('click', () => {
      clicked = 'shown';
    });

    await runPageCode('await page.clickText("Go"); return { done: true, result: null };');

    expect(clicked).toBe('shown');
  });

  it('picks the shortest matching text even after a longer visible candidate', async () => {
    document.body.innerHTML =
      '<button id="long">search flights now</button><button id="short">search flights</button>';
    let clicked = '';
    const onClick = (event: MouseEvent) => {
      clicked = (event.target as HTMLElement).id;
    };
    document.body.addEventListener('click', onClick);

    try {
      await runPageCode('await page.clickText("search"); return { done: true, result: null };');
    } finally {
      document.body.removeEventListener('click', onClick);
    }

    expect(clicked).toBe('short');
  });

  it('does not read textContent from an invisible partial match', async () => {
    document.body.innerHTML =
      '<button id="hidden" aria-label="search everything">search</button><button id="shown">search</button>';
    const hidden = document.querySelector('#hidden');
    if (!hidden) {
      throw new Error('missing test target');
    }
    hidden.getBoundingClientRect = () =>
      ({ bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, x: 0, y: 0 }) as DOMRect;
    const desc = Object.getOwnPropertyDescriptor(Node.prototype, 'textContent');
    let reads = 0;
    Object.defineProperty(hidden, 'textContent', {
      configurable: true,
      get(this: Node) {
        reads += 1;
        return (desc?.get?.call(this) as string | undefined) ?? '';
      },
    });
    let clicked = '';
    document.querySelector('#shown')?.addEventListener('click', () => {
      clicked = 'shown';
    });

    const result = await runPageCode(
      'await page.clickText("search"); return { done: true, result: null };'
    );

    expect(result.ok).toBe(true);
    expect(clicked).toBe('shown');
    expect(reads).toBe(0);
  });
});

describe('text precheck correctness', () => {
  it('matches a phrase split by a hidden inline element', async () => {
    document.body.innerHTML = '<p>Total: <span style="display:none">USD</span> $42</p>';
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => 'Total: $42',
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCode('return { done: true, result: page.hasText("Total: $42") };');
    } finally {
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
    }

    expect(result?.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result?.value as { result: boolean } | undefined)?.result).toBe(true);
  });

  it('matches a phrase split across inline text nodes when a script contains the same text', async () => {
    document.body.innerHTML = '<script>const s = "hello world";</script><p><b>Hel</b>lo world</p>';

    const result = await runPageCode('return { done: true, result: page.hasText("hello world") };');

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: boolean }).result).toBe(true);
  });

  it('does not reject Greek text whose final sigma becomes medial when concatenated', async () => {
    document.body.innerHTML = '<p><b>ΟΔΟΣ</b><span>Υ</span></p>';

    const result = await runPageCode('return { done: true, result: page.hasText("ΟΔΟΣΥ") };');

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: boolean }).result).toBe(true);
  });

  it('does not read innerText for absent text on a page containing emoji', async () => {
    document.body.innerHTML = '<p>Hello 🎉 world</p>';
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    let reads = 0;
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => {
        reads += 1;
        return 'Hello 🎉 world';
      },
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCode('return { done: true, result: page.hasText("goodbye") };');
    } finally {
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
    }

    expect(result?.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result?.value as { result: boolean } | undefined)?.result).toBe(false);
    expect(reads).toBe(0);
  });

  it('still matches text on a page containing emoji', async () => {
    document.body.innerHTML = '<p>Hello world 🎉</p>';

    const result = await runPageCode('return { done: true, result: page.hasText("hello world") };');

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: boolean }).result).toBe(true);
  });

  it('falls back to innerText when text-transform can expand case-mapped characters', async () => {
    document.body.innerHTML = '<p>straße</p>';
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => 'STRASSE',
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCode('return { done: true, result: page.hasText("strasse") };');
    } finally {
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
    }

    expect(result?.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result?.value as { result: boolean } | undefined)?.result).toBe(true);
  });
});

describe('waitForText mutation-driven waiting', () => {
  it('does not read innerText while waiting for absent text', async () => {
    document.body.innerHTML = '<p>nothing relevant</p>';
    const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText');
    let reads = 0;
    Object.defineProperty(HTMLElement.prototype, 'innerText', {
      configurable: true,
      get(this: HTMLElement) {
        reads += 1;
        return (desc?.get?.call(this) as string | undefined) ?? '';
      },
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCodeWithTimers(
        'await page.waitForText("never appears", 120); return { done: true, result: "ok" };',
        150
      );
    } finally {
      if (desc) {
        Object.defineProperty(HTMLElement.prototype, 'innerText', desc);
      }
    }

    expect(result?.ok).toBe(false);
    expect(result?.error).toContain('Timed out waiting for text: never appears (120ms)');
    expect(reads).toBe(0);
  });

  it('resolves when text arrives through a DOM mutation', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<main id="root"></main>';
    const timer = setTimeout(() => {
      const p = document.createElement('p');
      p.textContent = 'loaded results';
      document.querySelector('#root')?.append(p);
    }, 20);

    let settled = false;
    let result: WorkflowScriptEnvelope | null = null;
    try {
      const pending = (async () => {
        const envelope = await runPageCode(
          'await page.waitForText("loaded results", 800); return { done: true, result: "ok" };'
        );
        settled = true;
        return envelope;
      })();
      // 20ms for the mutation plus the observer's 100ms check is well before the 500ms fallback.
      await vi.advanceTimersByTimeAsync(320);
      expect(settled).toBe(true);
      result = await pending;
    } finally {
      clearTimeout(timer);
      vi.useRealTimers();
    }

    expect(result?.ok).toBe(true);
  });

  it('matches a multi-word target across block boundaries', async () => {
    document.body.innerHTML = '<div>Order summary</div><div>Total: $42</div>';
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => 'Order summary\nTotal: $42',
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCode(
        'await page.waitForText("Order summary Total: $42", 200); return { done: true, result: "ok" };'
      );
    } finally {
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
    }

    expect(result?.ok).toBe(true);
  });

  it('observes the document root with mutation options, plus a periodic fallback', async () => {
    document.body.innerHTML = '<p>waiting</p>';
    // eslint-disable-next-line typescript-eslint/unbound-method -- test spy wraps the prototype method
    const originalObserve = MutationObserver.prototype.observe;
    const calls: { options: MutationObserverInit | undefined; target: Node }[] = [];
    MutationObserver.prototype.observe = function observe(
      this: MutationObserver,
      target: Node,
      options?: MutationObserverInit
    ) {
      calls.push({ options, target });
      originalObserve.call(this, target, options);
    };

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCodeWithTimers(
        'await page.waitForText("missing", 40); return { done: true, result: "ok" };',
        60
      );
    } finally {
      MutationObserver.prototype.observe = originalObserve;
    }

    expect(result?.ok).toBe(false);
    const observed = calls.find(call => call.target === document);
    expect(observed).toBeDefined();
    expect(observed?.options).toMatchObject({
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    expect(observed?.options?.attributeFilter).toStrictEqual(
      expect.arrayContaining(['class', 'style'])
    );
  });

  it('wakes on a non-mutating rendered text change via the periodic fallback', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p>r e a d y</p>';
    let ready = false;
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => (ready ? 'ready' : 'waiting'),
    });
    const timer = setTimeout(() => {
      ready = true;
    }, 20);

    let settled = false;
    let result: WorkflowScriptEnvelope | null = null;
    try {
      const pending = (async () => {
        const envelope = await runPageCode(
          'await page.waitForText("ready", 1500); return { done: true, result: "ok" };'
        );
        settled = true;
        return envelope;
      })();
      // Resolves via the 500ms periodic fallback, not the 1500ms timeout.
      await vi.advanceTimersByTimeAsync(600);
      expect(settled).toBe(true);
      result = await pending;
    } finally {
      clearTimeout(timer);
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
      vi.useRealTimers();
    }

    expect(result?.ok).toBe(true);
  });

  it('ignores text inside script elements', async () => {
    document.body.innerHTML = '<script>secret-token</script><p>visible</p>';
    const bodyDesc = Object.getOwnPropertyDescriptor(document.body, 'innerText');
    Object.defineProperty(document.body, 'innerText', {
      configurable: true,
      get: () => 'visible',
    });

    let result: WorkflowScriptEnvelope | null = null;
    try {
      result = await runPageCodeWithTimers(
        'await page.waitForText("secret-token", 80); return { done: true, result: "ok" };',
        100
      );
    } finally {
      if (bodyDesc) {
        Object.defineProperty(document.body, 'innerText', bodyDesc);
      } else {
        Reflect.deleteProperty(document.body, 'innerText');
      }
    }

    expect(result?.ok).toBe(false);
    expect(result?.error).toContain('Timed out waiting for text: secret-token (80ms)');
  });
});

describe('navigation and sleep guards', () => {
  it('page.navigate throws an instructive error', async () => {
    const result = await runPageCode(
      'await page.navigate("https://x.test"); return { done: true, result: null };'
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('return { navigate:');
  });

  it('waitFor with a number sleeps instead of querying', async () => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const pending = (async () => {
        const value = await runPageCode(
          'await page.waitFor(150); return { done: true, result: null };'
        );
        settled = true;
        return value;
      })();
      // eslint-disable-next-line promise/prefer-await-to-then -- mark the promise handled before advancing so a surprise rejection cannot go unhandled
      void pending.catch(() => {});
      await vi.advanceTimersByTimeAsync(140);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(true);
      const result = await pending;

      expect(result.ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('page.sleep caps the delay', async () => {
    const result = await runPageCodeWithTimers(
      'await page.sleep(50); return { done: true, result: "ok" };',
      50
    );

    expect(result.ok).toBe(true);
  });
});

describe('script shape classification by compilation', () => {
  it('runs a body script that begins with a helper function declaration', async () => {
    const result = await runPageCode(
      'function pick(v) { return v + "!"; } return { done: true, result: pick(input.topic) };',
      { input: { topic: 'go' } }
    );

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result).toBe('go!');
  });

  it('runs a body script that begins with an async helper function declaration', async () => {
    const result = await runPageCode(
      'async function pick(v) { return v; } return { done: true, result: await pick(input.topic) };',
      { input: { topic: 'zig' } }
    );

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result).toBe('zig');
  });

  it('executes an IIFE-shaped script at most once and reports the shape error', async () => {
    const counted = globalThis as { iifeRuns?: number };
    counted.iifeRuns = 0;

    const result = await runPageCode(
      '(async () => { globalThis.iifeRuns = (globalThis.iifeRuns ?? 0) + 1; return { done: true, result: 1 }; })()'
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('async ({ page, state, input })');
    // The classification probe ran the IIFE once; the body form must never run it again.
    expect(counted.iifeRuns).toBe(1);
  });

  it('executes a throwing IIFE at most once and reports the thrown error', async () => {
    const counted = globalThis as { throwingIifeRuns?: number };
    counted.throwingIifeRuns = 0;

    const result = await runPageCode(
      '(() => { globalThis.throwingIifeRuns = (globalThis.throwingIifeRuns ?? 0) + 1; throw new Error("boom"); })()'
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('boom');
    expect(result.error).toContain('async ({ page, state, input })');
    // The throw landed after the side effect; the body form must never run it again.
    expect(counted.throwingIifeRuns).toBe(1);
  });

  it('runs a plain (non-async) arrow function expression script', async () => {
    const result = await runPageCode('({ input }) => ({ done: true, result: input.topic })', {
      input: { topic: 'c' },
    });

    expect(result.ok).toBe(true);
    // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- test-only shape
    expect((result.value as { result: string }).result).toBe('c');
  });
});
