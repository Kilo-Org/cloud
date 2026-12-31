import {
  clearReasoningPresentationCache,
  getReasoningHeader,
  getReasoningPresentation,
  getReasoningSummary,
  getReasoningView,
  REASONING_CACHE_MAX_CHARS,
  REASONING_CACHE_MAX_ENTRIES,
  REASONING_CACHE_TTL_MS,
} from './reasoning-presentation';

it.each([
  [undefined, undefined, false, 'Thought'],
  [undefined, { start: 0 }, true, 'Thinking'],
  ['Inspect the parser', { start: 0 }, true, 'Thinking: Inspect the parser'],
  [undefined, { start: 0 }, false, 'Thought'],
  ['Inspect the parser', { start: 0 }, false, 'Thought: Inspect the parser'],
  [undefined, { start: 100, end: 1300 }, false, 'Thought: 1.2s'],
  ['Inspect the parser', { start: 100, end: 1300 }, false, 'Thought: Inspect the parser · 1.2s'],
  ['Inspect the parser', { start: 100, end: 100 }, false, 'Thought: Inspect the parser · 0ms'],
  [undefined, { start: 100, end: 0 }, false, 'Thought: 0ms'],
  [undefined, { start: 0, end: 999 }, false, 'Thought: 999ms'],
  [undefined, { start: 0, end: 1000 }, false, 'Thought: 1.0s'],
  [undefined, { start: 0, end: 60000 }, false, 'Thought: 1m 0s'],
  [undefined, { start: 0, end: 123456 }, false, 'Thought: 2m 3s'],
  [undefined, { start: 0, end: 3600000 }, false, 'Thought: 1h 0m'],
  [undefined, { start: 0, end: 86400000 }, false, 'Thought: 1d 0h'],
] as const)('formats reasoning header %j %j (streaming=%s)', (title, time, streaming, expected) => {
  expect(getReasoningHeader(title, time, streaming)).toBe(expected);
});

it.each([
  [
    '**Inspect the parser**\n\nRead the implementation.',
    { title: 'Inspect the parser', body: 'Read the implementation.' },
  ],
  [
    '## Check `parse` [calls](https://example.com) ##\n\n- Read the tests',
    { title: 'Check parse calls', body: '- Read the tests' },
  ],
  [
    'Review the changes\r\n------------------\r\n\r\nCheck the result.',
    { title: 'Review the changes', body: 'Check the result.' },
  ],
  [
    '<h3>Check <em>provider</em> status</h3>\n\nContinue.',
    { title: 'Check provider status', body: 'Continue.' },
  ],
  ['__Summary__', { title: 'Summary', body: '' }],
  [
    'Plain reasoning.\n\n**Later heading**\nMore text.',
    { body: 'Plain reasoning.\n\n**Later heading**\nMore text.' },
  ],
  ['**Important** because this is prose.', { body: '**Important** because this is prose.' }],
  [
    '[REDACTED]\n**Review**\n\nKeep [REDACTED] the readable text.',
    { title: 'Review', body: 'Keep  the readable text.' },
  ],
  ['**Review**\n\n<!-- -->', { title: 'Review', body: '' }],
  ['<!-- -->', { body: '' }],
  ['**Review**\n\n<!--\nKeep reading.', { title: 'Review', body: 'Keep reading.' }],
  ['[REDACTED]\n[REDACTED]\n\t', { body: '' }],
] as const)('presents reasoning %j without losing readable content', (text, expected) => {
  expect(getReasoningPresentation(text)).toEqual(expected);
});

function measureJoinedCharacters<T>(run: () => T): { result: T; joinedChars: number } {
  const join = jest.spyOn(Array.prototype, 'join');
  try {
    const result = run();
    const joinedChars = join.mock.contexts.reduce<number>(
      (total, context) => total + (Array.isArray(context) ? context.length : 0),
      0
    );
    return { result, joinedChars };
  } finally {
    join.mockRestore();
  }
}

it('presents reasoning with repeated unclosed HTML comment openers without rescanning', () => {
  const text = '<!--'.repeat(50_000) + ' visible';
  const replace = jest.spyOn(String.prototype, 'replace');
  let presentation;
  let fullTextReplaces = 0;
  try {
    presentation = getReasoningPresentation(text);
    fullTextReplaces = replace.mock.contexts.filter(
      context => typeof context === 'string' && context.length === text.length
    ).length;
  } finally {
    replace.mockRestore();
  }
  expect(presentation.body).toContain('visible');
  expect(fullTextReplaces).toBe(0);
});

it('summarizes unclosed HTML headings without rescanning for every angle bracket', () => {
  const text = `<h1>${'>'.repeat(50_000)}`;
  const { result, joinedChars } = measureJoinedCharacters(() => getReasoningSummary(text));
  expect(result.title).toBeUndefined();
  expect(joinedChars).toBeLessThanOrEqual(text.length * 2);
});

it('summarizes closed HTML headings containing many angle brackets', () => {
  const text = `<h1>Status ${'>'.repeat(50_000)}</h1>\n\nBody.`;
  const { result, joinedChars } = measureJoinedCharacters(() => getReasoningSummary(text));
  expect(result).toEqual({
    title: `Status ${'>'.repeat(50_000)}`,
    hasBody: true,
  });
  expect(joinedChars).toBeLessThanOrEqual(text.length * 2);
});

it.each([
  ['# ``a`', '`a'],
  ['# []()', '[]()'],
  ['# [a]()', '[a]()'],
  ['# <><a>', '<>'],
  ['# ###', '###'],
  ['# Title#', 'Title#'],
] as const)('parses ATX title delimiters in %j', (text, title) => {
  expect(getReasoningPresentation(text)).toEqual({ title, body: '' });
});

it('parses repeated unclosed Markdown link delimiters without rescanning', () => {
  const payload = '[a]('.repeat(50_000);
  const text = `## ${payload}`;
  let presentation: ReturnType<typeof getReasoningPresentation>;
  let summary: ReturnType<typeof getReasoningSummary>;
  const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
    throw new Error('title parsing should not use regex matching');
  });
  try {
    clearReasoningPresentationCache();
    summary = getReasoningSummary(text);
    clearReasoningPresentationCache();
    presentation = getReasoningPresentation(text);
  } finally {
    exec.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(summary).toEqual({ title: payload, hasBody: false });
  expect(presentation).toEqual({ title: payload, body: '' });
});

it('parses repeated unclosed angle delimiters without rescanning', () => {
  const payload = '<a'.repeat(50_000);
  const text = `## ${payload}`;
  let presentation: ReturnType<typeof getReasoningPresentation>;
  let summary: ReturnType<typeof getReasoningSummary>;
  const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
    throw new Error('title parsing should not use regex matching');
  });
  try {
    clearReasoningPresentationCache();
    summary = getReasoningSummary(text);
    clearReasoningPresentationCache();
    presentation = getReasoningPresentation(text);
  } finally {
    exec.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(summary).toEqual({ title: payload, hasBody: false });
  expect(presentation).toEqual({ title: payload, body: '' });
});

it('parses ATX headings with long spaced hash suffixes without backtracking', () => {
  const suffix = `a${' '.repeat(20_000)}${'#'.repeat(20_000)}x`;
  const text = `# ${suffix}`;
  const expectedTitle = `a ${'#'.repeat(20_000)}x`;
  let presentation: ReturnType<typeof getReasoningPresentation>;
  let summary: ReturnType<typeof getReasoningSummary>;
  const exec = jest.spyOn(RegExp.prototype, 'exec').mockImplementation(() => {
    throw new Error('ATX heading parsing should not use regex matching');
  });
  try {
    clearReasoningPresentationCache();
    summary = getReasoningSummary(text);
    clearReasoningPresentationCache();
    presentation = getReasoningPresentation(text);
  } finally {
    exec.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(summary).toEqual({ title: expectedTitle, hasBody: false });
  expect(presentation).toEqual({ title: expectedTitle, body: '' });
});

it('ignores HTML headings with invalid opening tags or mismatched closing tags', () => {
  const mismatched = `<h1>Title ${'</h2>'.repeat(50_000)}\nBody.`;
  const invalidOpening = `<h1x>${'</h1>'.repeat(50_000)}`;
  const { result: mismatchedSummary, joinedChars: mismatchedJoins } = measureJoinedCharacters(() =>
    getReasoningSummary(mismatched)
  );
  const { result: invalidSummary, joinedChars: invalidJoins } = measureJoinedCharacters(() =>
    getReasoningSummary(invalidOpening)
  );
  expect(mismatchedSummary.title).toBeUndefined();
  expect(mismatchedSummary.hasBody).toBe(true);
  expect(mismatchedJoins).toBeLessThanOrEqual(mismatched.length * 2);
  expect(invalidSummary.title).toBeUndefined();
  expect(invalidSummary.hasBody).toBe(true);
  expect(invalidJoins).toBeLessThanOrEqual(invalidOpening.length * 2);
  expect(getReasoningSummary('<h1>Title</h2>').title).toBeUndefined();
  expect(getReasoningSummary('<h1x>Title</h1>').title).toBeUndefined();
});

it.each([
  '',
  '   \n\t',
  'Plain reasoning.',
  'Plain reasoning followed by a very long body.\n\n' + 'more '.repeat(200),
  '**Inspect the parser**\n\nRead the implementation.',
  '## Check `parse` [calls](https://example.com) ##\r\n\r\n- Read the tests',
  'Review the changes\r------------------\r\rCheck the result.',
  '<h3>Check <em>provider</em> status</h3>\n\nContinue.',
  '__Summary__',
  '[REDACTED]\n**Review**\n\nKeep [REDACTED] the readable text.',
  '**Review**\n\n<!-- -->',
  '<!-- -->',
  '**Review**\n\n<!--\nKeep reading.',
  '<!-- unclosed',
  '<!-- unclosed   ',
  '<!--a-->before<!-- unclosed',
  '<!---><!-- -->',
  '***',
  '# **',
  '# **\n---',
  'Title\r[REDACTED]\n---\nBody',
  '**Title**\u00a0',
  'Title\n---\u00a0',
  '## Title ##\u00a0',
  'Title\u00a0[REDACTED]  ',
  '\ufeff## Title\f',
] as const)('summarizes reasoning %j consistently with its presentation', text => {
  clearReasoningPresentationCache();
  const summary = getReasoningSummary(text);
  clearReasoningPresentationCache();
  const presentation = getReasoningPresentation(text);
  expect(summary).toEqual({
    title: presentation.title,
    hasBody: presentation.body.length > 0,
  });
});

function sliceCopiesAtLeastPrefix(slice: jest.SpyInstance, prefixLength: number): number {
  if (prefixLength < 100) return 0;
  const minimum = prefixLength - 2;
  return slice.mock.calls.filter((args, callIndex) => {
    const context = slice.mock.contexts[callIndex];
    const value = slice.mock.results[callIndex]?.value;
    if (typeof context !== 'string' || typeof value !== 'string') return false;
    const start = typeof args[0] === 'number' ? args[0] : 0;
    const end = typeof args[1] === 'number' ? args[1] : context.length;
    return start === 0 && end >= minimum && value.length >= minimum;
  }).length;
}

function measureStringWork<T>(run: () => T): { result: T; scannedChars: number } {
  const spies: jest.SpyInstance[] = [
    jest.spyOn(String.prototype, 'trim'),
    jest.spyOn(String.prototype, 'replace'),
    jest.spyOn(String.prototype, 'replaceAll'),
    jest.spyOn(String.prototype, 'indexOf'),
    jest.spyOn(Array.prototype, 'join'),
  ];
  try {
    const result = run();
    const scannedChars = spies.reduce((total, spy) => {
      return (
        total +
        spy.mock.contexts.reduce<number>((contextTotal, context) => {
          if (typeof context === 'string') return contextTotal + context.length;
          if (Array.isArray(context)) return contextTotal + context.length;
          return contextTotal;
        }, 0)
      );
    }, 0);
    return { result, scannedChars };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

it.each([
  ['[REDACTED]\n**Review**\r\n\r\nKeep [REDACTED] text.\n<!-- comment -->tail', 1],
  ['Title\n---\nBody with **markdown** and `code`', 2],
  ['**Title** after **again**\nbody', 3],
  ['# Heading ##\r\nBody\r\nMore', 2],
  ['<h2>Status <em>ok</em></h2>\nBody', 1],
  ['<!-- unclosed comment\nvisible text', 3],
  ['a\r[REDACTED]\r\n[REDACTED] b\r<', 1],
  ['<!--x-->   a<!--y-->b<!--', 2],
] as const)(
  'matches fresh parsing for every streamed prefix of %j with chunk size %i',
  (text, chunkSize) => {
    const observed: Array<{
      text: string;
      presentation: ReturnType<typeof getReasoningPresentation>;
      summary: ReturnType<typeof getReasoningSummary>;
    }> = [];
    let accumulated = '';
    try {
      for (let index = 0; index < text.length; index += chunkSize) {
        accumulated += text.slice(index, index + chunkSize);
        const view = getReasoningView(accumulated);
        observed.push({
          text: accumulated,
          presentation: view.presentation,
          summary: view.summary,
        });
      }
    } finally {
      clearReasoningPresentationCache();
    }
    for (const item of observed) {
      clearReasoningPresentationCache();
      const view = getReasoningView(item.text);
      expect(item.presentation).toEqual(view.presentation);
      expect(item.summary).toEqual(view.summary);
    }
  }
);

it('returns the same cached presentation and summary from a combined view', () => {
  clearReasoningPresentationCache();
  const text = '## Review\n\nA long explanation.';
  const view = getReasoningView(text);
  expect(getReasoningPresentation(text)).toBe(view.presentation);
  expect(getReasoningSummary(text)).toBe(view.summary);
  const repeated = getReasoningView(text);
  expect(repeated.presentation).toBe(view.presentation);
  expect(repeated.summary).toBe(view.summary);
});

it('streams growing reasoning with bounded structural work', () => {
  const line = 'streaming reasoning line with several words.\n';
  clearReasoningPresentationCache();
  let accumulated = '';
  const { scannedChars } = measureStringWork(() => {
    for (let index = 0; index < 250; index++) {
      accumulated += line + index + '\n';
      getReasoningSummary(accumulated);
      getReasoningPresentation(accumulated);
    }
  });
  expect(accumulated.length).toBeGreaterThan(10_000);
  expect(scannedChars).toBeLessThan(accumulated.length * 4);
});

it('streams headings with special title syntax without rescanning growing titles', () => {
  const title =
    'Check `parse` [calls](https://example.test) <status> with **emphasis** and suffix ';
  clearReasoningPresentationCache();
  let accumulated = '# ';
  let streamed: ReturnType<typeof getReasoningView> | undefined;
  const slice = jest.spyOn(String.prototype, 'slice');
  try {
    for (let index = 0; index < 250; index++) {
      const previousLength = accumulated.length;
      accumulated += `${title}${index} `;
      getReasoningSummary(accumulated);
      getReasoningPresentation(accumulated);
      if (index > 0) {
        expect(sliceCopiesAtLeastPrefix(slice, previousLength)).toBe(0);
      }
      slice.mockClear();
    }
    streamed = getReasoningView(accumulated);
  } finally {
    slice.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(streamed).toEqual(getReasoningView(accumulated));
});

it('does not rescan the body when a transient bold heading toggles', () => {
  clearReasoningPresentationCache();
  let accumulated = '**';
  let streamed: ReturnType<typeof getReasoningView> | undefined;
  const slice = jest.spyOn(String.prototype, 'slice');
  try {
    for (let index = 0; index < 200; index++) {
      let previousLength = accumulated.length;
      accumulated += `part ${index}**`;
      const headingView = getReasoningView(accumulated);
      expect(headingView.presentation.title).toContain(`part ${index}`);
      expect(headingView.summary.hasBody).toBe(false);
      if (index > 0) {
        expect(sliceCopiesAtLeastPrefix(slice, previousLength)).toBe(0);
      }
      slice.mockClear();

      previousLength = accumulated.length;
      accumulated += ` text ${index} `;
      const bodyView = getReasoningView(accumulated);
      expect(bodyView.presentation.title).toBeUndefined();
      expect(bodyView.presentation.body).toContain(`text ${index}`);
      expect(sliceCopiesAtLeastPrefix(slice, previousLength)).toBe(0);
      slice.mockClear();
    }
    streamed = getReasoningView(accumulated);
  } finally {
    slice.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(streamed).toEqual(getReasoningView(accumulated));
});

it('does not allocate copies of the full previous text when validating extensions', () => {
  clearReasoningPresentationCache();
  let accumulated = '';
  const slice = jest.spyOn(String.prototype, 'slice');
  try {
    for (let index = 0; index < 250; index++) {
      const previousLength = accumulated.length;
      accumulated += `chunk ${index} with some reasoning text\n`;
      getReasoningSummary(accumulated);
      if (index > 0) {
        expect(sliceCopiesAtLeastPrefix(slice, previousLength)).toBe(0);
      }
      slice.mockClear();
    }
  } finally {
    slice.mockRestore();
    clearReasoningPresentationCache();
  }
});

it('measures the exact prefix comparison work when validating stream extensions', () => {
  clearReasoningPresentationCache();
  let accumulated = '';
  let comparedChars = 0;
  let expectedComparedChars = 0;
  const startsWith = jest.spyOn(String.prototype, 'startsWith');
  try {
    for (let index = 0; index < 100; index++) {
      expectedComparedChars += accumulated.length;
      accumulated += `chunk ${index} with some reasoning text\n`;
      startsWith.mockClear();
      getReasoningSummary(accumulated);
      for (const callIndex of startsWith.mock.calls.keys()) {
        const context = startsWith.mock.contexts[callIndex];
        const search = startsWith.mock.calls[callIndex]?.[0];
        if (typeof context !== 'string' || typeof search !== 'string') continue;
        comparedChars += search.length;
      }
    }
  } finally {
    startsWith.mockRestore();
    clearReasoningPresentationCache();
  }
  expect(comparedChars).toBe(expectedComparedChars);
});

it('rejects an extension whose interior changed beyond the edge characters', () => {
  clearReasoningPresentationCache();
  const prefix = `${'a'.repeat(200)}A${'a'.repeat(200)}`;
  expect(getReasoningPresentation(prefix)).toEqual({ body: prefix });
  const extended = `${'a'.repeat(200)}B${'a'.repeat(200)}taila`;
  const presentation = getReasoningPresentation(extended);
  expect(extended.endsWith(prefix.at(-1) ?? '')).toBe(true);
  clearReasoningPresentationCache();
  expect(presentation).toEqual({ body: extended });
  clearReasoningPresentationCache();
});

it('resets safely for non-monotonic and interleaved reasoning streams', () => {
  clearReasoningPresentationCache();
  let first = '';
  let second = '';
  const lastSeen: Array<{
    text: string;
    presentation: ReturnType<typeof getReasoningPresentation>;
    summary: ReturnType<typeof getReasoningSummary>;
  }> = [];
  for (let index = 0; index < 40; index++) {
    first += `first ${index} `;
    second += `second ${index} `;
    getReasoningPresentation(first);
    getReasoningSummary(second);
    const view = getReasoningView(index % 2 === 0 ? first : second);
    lastSeen.push({
      text: index % 2 === 0 ? first : second,
      presentation: view.presentation,
      summary: view.summary,
    });
  }
  const truncated = first.slice(0, 12);
  const truncatedView = getReasoningView(truncated);
  const replaced = getReasoningView('replacement text that starts differently');
  clearReasoningPresentationCache();
  expect(truncatedView).toEqual(getReasoningView(truncated));
  clearReasoningPresentationCache();
  expect(replaced).toEqual(getReasoningView('replacement text that starts differently'));
  for (const item of lastSeen.slice(-2)) {
    clearReasoningPresentationCache();
    expect(item.presentation).toEqual(getReasoningView(item.text).presentation);
    expect(item.summary).toEqual(getReasoningView(item.text).summary);
  }
});

describe('reasoning presentation cache', () => {
  beforeEach(() => {
    clearReasoningPresentationCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearReasoningPresentationCache();
  });

  it('reuses cached presentation and summary lookups', () => {
    const text = '## Review\n\nA long explanation.';
    const presentation = getReasoningPresentation(text);
    expect(getReasoningPresentation(text)).toBe(presentation);

    const summary = getReasoningSummary(text);
    expect(getReasoningSummary(text)).toBe(summary);
    expect(summary).toEqual({ title: 'Review', hasBody: true });

    clearReasoningPresentationCache();
    expect(getReasoningPresentation(text)).not.toBe(presentation);
    expect(getReasoningSummary(text)).not.toBe(summary);
  });

  it('shares cached summary and presentation results for the same text', () => {
    const text = '## Review\n\nA long explanation.';
    const summary = getReasoningSummary(text);
    expect(getReasoningSummary(text)).toBe(summary);
    expect(getReasoningPresentation(text)).toEqual({
      title: 'Review',
      body: 'A long explanation.',
    });
    expect(getReasoningSummary(text)).toBe(summary);
  });

  it('bounds the number of cached entries', () => {
    const first = 'first reasoning';
    const cached = getReasoningPresentation(first);
    for (let index = 0; index <= REASONING_CACHE_MAX_ENTRIES; index++) {
      getReasoningPresentation(`reasoning ${index}`);
    }
    expect(getReasoningPresentation(first)).not.toBe(cached);
  });

  it('bounds the total cached source characters', () => {
    const chunk = 'x'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 14) + 1);
    const first = getReasoningPresentation(chunk);
    getReasoningPresentation(`${chunk}y`);
    expect(getReasoningPresentation(chunk)).not.toBe(first);
  });

  it('expires cached entries after the ttl', () => {
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const text = 'cached reasoning';
    const cached = getReasoningPresentation(text);
    now += REASONING_CACHE_TTL_MS - 1;
    expect(getReasoningPresentation(text)).toBe(cached);
    now += 1;
    expect(getReasoningPresentation(text)).not.toBe(cached);
  });

  it('skips redaction replacement for typical reasoning text', () => {
    const replaceAll = jest.spyOn(String.prototype, 'replaceAll');
    const text = 'Plain reasoning text with no markers.\n\nSecond paragraph.';
    replaceAll.mockClear();
    const presentation = getReasoningPresentation(text);
    expect(replaceAll).not.toHaveBeenCalled();
    expect(presentation).toEqual({ body: text });
  });

  it('does not trim the whole body when summarizing a collapsed card', () => {
    const text = '## Review\n\n' + 'readable body '.repeat(500);
    const trim = jest.spyOn(String.prototype, 'trim');
    clearReasoningPresentationCache();
    const summary = getReasoningSummary(text);
    const longestTrimmed = Math.max(
      0,
      ...trim.mock.contexts.map(context => (typeof context === 'string' ? context.length : 0))
    );
    expect(summary).toEqual({ title: 'Review', hasBody: true });
    expect(longestTrimmed).toBeLessThan(text.length);
  });

  it('keeps unrelated cached presentations while one reasoning stream grows', () => {
    const unrelated = '## Unrelated\n\nKeep this cached.';
    const cached = getReasoningPresentation(unrelated);
    let stream = '';
    for (let index = 0; index < 300; index++) {
      stream += `streaming part ${index} with words\n`;
      getReasoningSummary(stream);
      getReasoningPresentation(stream);
    }
    expect(getReasoningPresentation(unrelated)).toBe(cached);
  });

  it('shares the character budget between cached entries and stream slots', () => {
    const eachLength = Math.floor(REASONING_CACHE_MAX_CHARS / 14) + 1;
    const firstText = 'a'.repeat(eachLength);
    const secondText = 'b'.repeat(eachLength);
    const first = getReasoningPresentation(firstText);
    getReasoningPresentation(secondText);
    expect(getReasoningPresentation(firstText)).not.toBe(first);
  });

  it('trims map-only entries before slot-backed entries when enforcing the budget', () => {
    const eachLength = Math.floor(REASONING_CACHE_MAX_CHARS / 64);
    const streams = Array.from({ length: 8 }, (_, index) =>
      String.fromCharCode(97 + index).repeat(eachLength)
    );
    const cached = streams.map(text => getReasoningPresentation(text));
    const tinyText = 'tiny';
    const tiny = getReasoningPresentation(tinyText);
    const filler = 'z'.repeat(1_000);
    getReasoningPresentation(`${filler}0`);
    getReasoningPresentation(`${filler}1`);
    expect(getReasoningPresentation(streams[1])).toBe(cached[1]);
    expect(getReasoningPresentation(tinyText)).toBe(tiny);
  });

  it('keeps incremental parser state for streams longer than the weighted budget', () => {
    const start = 'x'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 8) + 1);
    const first = getReasoningPresentation(start);
    expect(getReasoningPresentation(start)).toBe(first);
    const extended = `${start}\nmore`;
    const view = getReasoningView(extended);
    expect(view.presentation.title).toBeUndefined();
    expect(view.presentation.body).toBe(extended);
    expect(getReasoningPresentation(extended)).toBe(view.presentation);
  });

  it('keeps an oversized stream slot without evicting the rest of the cache', () => {
    const unrelated = '## Unrelated\n\nKeep this cached.';
    const cached = getReasoningPresentation(unrelated);
    const start = 'x'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 8) + 1);
    const first = getReasoningPresentation(start);
    getReasoningPresentation('another unrelated cached reasoning');
    expect(getReasoningPresentation(unrelated)).toBe(cached);
    expect(getReasoningPresentation(start)).toBe(first);
    const extended = `${start}\nmore`;
    const view = getReasoningView(extended);
    expect(getReasoningPresentation(extended)).toBe(view.presentation);
    expect(getReasoningPresentation(unrelated)).toBe(cached);
  });

  it('keeps at most one oversized stream slot exempt from the shared budget', () => {
    const firstText = 'a'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 8) + 1);
    const secondText = 'b'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 8) + 1);
    const first = getReasoningPresentation(firstText);
    const second = getReasoningPresentation(secondText);
    expect(getReasoningPresentation(secondText)).toBe(second);
    expect(getReasoningPresentation(firstText)).not.toBe(first);
  });

  it('keeps only the latest oversized stream exempt across slot churn', () => {
    const unrelated = '## Unrelated\n\nKeep this cached.';
    const cached = getReasoningPresentation(unrelated);
    const length = Math.floor(REASONING_CACHE_MAX_CHARS / 8) + 1;
    const oversized = Array.from({ length: 16 }, (_, index) => {
      const prefix = `${index}:`;
      return prefix + 'x'.repeat(length - prefix.length);
    });
    const first = getReasoningPresentation(oversized[0]!);
    for (const text of oversized.slice(1)) {
      getReasoningPresentation(text);
    }
    expect(getReasoningPresentation(oversized[0]!)).not.toBe(first);
    expect(getReasoningPresentation(unrelated)).toBe(cached);
    const latest = getReasoningPresentation(oversized.at(-1)!);
    expect(getReasoningPresentation(oversized.at(-1)!)).toBe(latest);
  });

  it('detaches a cached stream before it grows past the weighted budget', () => {
    const unrelated = '## Unrelated\n\nKeep this cached.';
    const cached = getReasoningPresentation(unrelated);
    const short = 'short reasoning';
    const shortCached = getReasoningPresentation(short);
    const grown = short + 'x'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 8));
    const grownPresentation = getReasoningPresentation(grown);
    expect(getReasoningPresentation(grown)).toBe(grownPresentation);
    expect(getReasoningPresentation(short)).not.toBe(shortCached);
    expect(getReasoningPresentation(unrelated)).toBe(cached);
  });

  it('skips exact cache map hashing for growing streams without same-length keys', () => {
    getReasoningPresentation('u'.repeat(10_000));
    const mapGet = jest.spyOn(Map.prototype, 'get');
    try {
      let accumulated = '';
      for (let index = 0; index < 100; index++) {
        accumulated += `stream line ${index} with reasoning\n`;
        getReasoningSummary(accumulated);
        getReasoningPresentation(accumulated);
      }
      const stringLookups = mapGet.mock.calls.filter(
        ([key]) => typeof key === 'string' && key.length >= 100
      );
      expect(stringLookups).toHaveLength(0);
    } finally {
      mapGet.mockRestore();
    }
  });

  it('refreshes cache recency on cache hits', () => {
    const oldest = 'oldest cached reasoning';
    const cached = getReasoningPresentation(oldest);
    for (let index = 0; index < REASONING_CACHE_MAX_ENTRIES - 1; index++) {
      getReasoningPresentation(`cached reasoning ${index}`);
    }
    expect(getReasoningPresentation(oldest)).toBe(cached);
    for (let index = 0; index < 9; index++) {
      getReasoningPresentation(`extra cached reasoning ${index}`);
    }
    expect(getReasoningPresentation(oldest)).toBe(cached);
  });

  it('reuses an exact cache entry instead of extending a conflicting prefix slot', () => {
    const text = '## Review\n\nA longer cached reasoning body.';
    const cached = getReasoningPresentation(text);
    for (let index = 0; index < 9; index++) {
      getReasoningPresentation(`unrelated slot reasoning ${index}`);
    }
    const prefix = text.slice(0, text.length - 5);
    getReasoningPresentation(prefix);
    expect(getReasoningPresentation(text)).toBe(cached);
  });
});
