import {
  clearReasoningPresentationCache,
  getReasoningHeader,
  getReasoningPresentation,
  getReasoningSummary,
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
    const chunk = 'x'.repeat(Math.floor(REASONING_CACHE_MAX_CHARS / 2) + 1);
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
});

describe('incremental reasoning presentation parsing', () => {
  beforeEach(() => {
    clearReasoningPresentationCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearReasoningPresentationCache();
  });

  it('scans only appended suffixes for growing reasoning summaries', () => {
    const chunks = Array.from(
      { length: 200 },
      (_, index) => `reasoning segment ${index} ` + 'x'.repeat(24) + (index % 23 === 0 ? '\n' : '')
    );
    const indexOf = jest.spyOn(String.prototype, 'indexOf');
    let text = '';
    let allHaveBody = true;
    let inspected = 0;
    try {
      for (const chunk of chunks) {
        text += chunk;
        if (!getReasoningSummary(text).hasBody) allHaveBody = false;
      }
    } finally {
      inspected = indexOf.mock.contexts.reduce<number>(
        (total, context) => total + (typeof context === 'string' ? context.length : 0),
        0
      );
      indexOf.mockRestore();
    }
    expect(allHaveBody).toBe(true);
    expect(inspected).toBeLessThanOrEqual(text.length * 8 + chunks.length * 64);
    const finalSummary = getReasoningSummary(text);
    expect(finalSummary).toEqual({ title: undefined, hasBody: true });
  });

  it.each([
    '# ATX heading\n\nBody with **bold** text.',
    '## Check `parse` [calls](https://example.com) ##\n\n- Read the tests',
    '**Inspect the parser**\n\nRead the implementation.',
    'Review the changes\r\n------------------\r\n\r\nCheck the result.',
    '<h3>Check <em>provider</em> status</h3>\n\nContinue.',
    'Plain body with [REDACTED] marker and <!-- unclosed comment',
    'Keep [REDACTED] this readable text.',
    '<!---><!-- -->',
    '**Review**\n\n<!--\nKeep reading.',
    'Title\r[REDACTED]\n---\nBody',
    '\ufeff## Title\f',
    '**Review**\n\n<!-- -->   ',
  ])('matches full parsing when growing one character at a time for %j', text => {
    let prefix = '';
    const streamed: Array<{
      summary: ReturnType<typeof getReasoningSummary>;
      presentation: ReturnType<typeof getReasoningPresentation>;
    }> = [];
    for (const character of text) {
      prefix += character;
      if (prefix.length % 2 === 0) {
        streamed.push({
          summary: getReasoningSummary(prefix),
          presentation: getReasoningPresentation(prefix),
        });
      } else {
        const presentation = getReasoningPresentation(prefix);
        streamed.push({ summary: getReasoningSummary(prefix), presentation });
      }
    }

    const fresh: typeof streamed = [];
    for (let length = 1; length <= text.length; length++) {
      const current = text.slice(0, length);
      clearReasoningPresentationCache();
      if (length % 2 === 0) {
        fresh.push({
          summary: getReasoningSummary(current),
          presentation: getReasoningPresentation(current),
        });
      } else {
        const presentation = getReasoningPresentation(current);
        fresh.push({ summary: getReasoningSummary(current), presentation });
      }
    }
    expect(streamed).toEqual(fresh);
  });

  it('updates growing stream entries in place without retaining historical prefixes', () => {
    let text = '';
    let firstPrefix = '';
    let firstPrefixPresentation: ReturnType<typeof getReasoningPresentation> | undefined;
    for (let index = 0; index < 20; index++) {
      text += `streaming chunk ${index} ` + 'z'.repeat(8);
      const presentation = getReasoningPresentation(text);
      if (index === 0) {
        firstPrefix = text;
        firstPrefixPresentation = presentation;
      }
    }
    expect(getReasoningPresentation(firstPrefix)).not.toBe(firstPrefixPresentation);
  });

  it('does not evict unrelated completed entries while one stream grows', () => {
    const completed = Array.from(
      { length: REASONING_CACHE_MAX_ENTRIES - 1 },
      (_, index) => `completed reasoning ${index}`
    );
    const cachedPresentations = completed.map(text => getReasoningPresentation(text));
    let streaming = '';
    for (let index = 0; index < 20; index++) {
      streaming += `streaming reasoning ${index}!`;
      expect(getReasoningPresentation(streaming).body).toBe(streaming);
    }
    completed.forEach((text, index) => {
      expect(getReasoningPresentation(text)).toBe(cachedPresentations[index]);
    });
  });
});
