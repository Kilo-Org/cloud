import { describe, expect, it, vi } from 'vitest';

import { chunkTokenLines, CODE_CHUNK_TOKENS } from './code-block-fence-walk';
import {
  createFencePrefixFingerprint,
  FENCE_PREFIX_FINGERPRINT_MAX_CHARS,
  matchesFencePrefixFingerprint,
  normalizeFenceLanguage,
  tokenizeCodeLines,
} from './code-block-model';

describe('normalizeFenceLanguage', () => {
  it('returns null for undefined, empty, and whitespace-only info strings', () => {
    expect(normalizeFenceLanguage(undefined)).toBeNull();
    expect(normalizeFenceLanguage('')).toBeNull();
    expect(normalizeFenceLanguage('   ')).toBeNull();
    expect(normalizeFenceLanguage('\t\n ')).toBeNull();
  });

  it('takes only the first word of the info string', () => {
    expect(normalizeFenceLanguage('TS extra')).toBe('ts');
    expect(normalizeFenceLanguage('python3.11 with mocks')).toBe('python3.11');
  });

  it('lower-cases the resolved language', () => {
    expect(normalizeFenceLanguage('TypeScript')).toBe('typescript');
    expect(normalizeFenceLanguage('PYTHON')).toBe('python');
    expect(normalizeFenceLanguage('  Ruby  ')).toBe('ruby');
  });

  it('passes single-word languages through unchanged', () => {
    expect(normalizeFenceLanguage('ts')).toBe('ts');
    expect(normalizeFenceLanguage('diff')).toBe('diff');
  });
});

describe('tokenizeCodeLines', () => {
  it('returns one token line per source line', () => {
    const tokens = tokenizeCodeLines('a\nb\nc', null);
    expect(tokens).toHaveLength(3);
    expect(tokens[0]).toEqual([{ text: 'a', className: null }]);
    expect(tokens[1]).toEqual([{ text: 'b', className: null }]);
    expect(tokens[2]).toEqual([{ text: 'c', className: null }]);
  });

  it('passes plain text through for a null language', () => {
    const tokens = tokenizeCodeLines('const x = 1;', null);
    expect(tokens).toEqual([[{ text: 'const x = 1;', className: null }]]);
  });

  it('returns one empty token line for empty code', () => {
    expect(tokenizeCodeLines('', null)).toEqual([[{ text: '', className: null }]]);
  });

  it('highlights a TypeScript keyword with a non-null className', () => {
    const [firstLine] = tokenizeCodeLines('const x = 1;', 'typescript');
    expect(firstLine).toBeDefined();
    expect(firstLine?.some(token => token.className !== null)).toBe(true);
    const keywordToken = firstLine?.find(token => token.className === 'keyword');
    expect(keywordToken?.text).toBe('const');
  });
});

describe('fence prefix fingerprints', () => {
  it('matches the exact text and streamed appends for short fences', () => {
    const fingerprint = createFencePrefixFingerprint('const x = 1;');
    expect(matchesFencePrefixFingerprint('const x = 1;', fingerprint)).toBe(true);
    expect(matchesFencePrefixFingerprint('const x = 1;\nconst y = 2;', fingerprint)).toBe(true);
  });

  it('matches streamed appends and rejects shorter, changed, or replaced fences', () => {
    const opening = 'export const header = true;\n';
    const body = Array.from({ length: 200 }, (_, index) => `const value${index} = ${index};`).join(
      '\n'
    );
    const text = `${opening}${body}`;
    const fingerprint = createFencePrefixFingerprint(text);
    expect(matchesFencePrefixFingerprint(text, fingerprint)).toBe(true);
    expect(matchesFencePrefixFingerprint(`${text}\nconst appended = true;`, fingerprint)).toBe(
      true
    );

    expect(matchesFencePrefixFingerprint(text.slice(0, -1), fingerprint)).toBe(false);
    expect(
      matchesFencePrefixFingerprint(`${opening.replace('true', 'false')}${body}`, fingerprint)
    ).toBe(false);
    const replacedTail = `${opening}${body.slice(0, -1)}x`;
    expect(matchesFencePrefixFingerprint(replacedTail, fingerprint)).toBe(false);
    const replacedBody = `${opening}${body.slice(0, 80)}${'x'.repeat(body.length - 80)}`;
    expect(matchesFencePrefixFingerprint(replacedBody, fingerprint)).toBe(false);
  });

  it('matches its own fingerprint for every string, including the empty string', () => {
    for (const text of ['', 'a', 'x'.repeat(FENCE_PREFIX_FINGERPRINT_MAX_CHARS), 'y'.repeat(401)]) {
      expect(matchesFencePrefixFingerprint(text, createFencePrefixFingerprint(text))).toBe(true);
    }
  });

  it('retains and inspects at most the fingerprint budget regardless of fence length', () => {
    const text = Array.from({ length: 1000 }, (_, index) => `line-${index}`).join('\n');
    expect(text.length).toBeGreaterThan(FENCE_PREFIX_FINGERPRINT_MAX_CHARS * 10);
    const fingerprint = createFencePrefixFingerprint(text);
    const retained = fingerprint.anchors.reduce((total, anchor) => total + anchor.slice.length, 0);
    expect(retained).toBeLessThanOrEqual(FENCE_PREFIX_FINGERPRINT_MAX_CHARS);

    const original = Reflect.get(String.prototype, 'startsWith') as (
      this: string,
      search: string,
      position?: number
    ) => boolean;
    let inspected = 0;
    const spy = vi
      .spyOn(String.prototype, 'startsWith')
      .mockImplementation(function trackedStartsWith(
        this: string,
        search: string,
        position?: number
      ) {
        inspected += search.length;
        return original.call(this, search, position);
      });
    try {
      expect(matchesFencePrefixFingerprint(`${text}\nappended`, fingerprint)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(inspected).toBeLessThanOrEqual(FENCE_PREFIX_FINGERPRINT_MAX_CHARS);
  });
});

describe('chunkTokenLines', () => {
  it('splits a run-dense line so no chunk exceeds the run budget', () => {
    // Regression: the line cap alone left a single long source line in one
    // `Text` with its whole token run set applied in one frame. A minified read
    // body (the tool sheet routes up to 50,000 characters here) is one such
    // line, so the run budget has to break the line as well.
    const dense = JSON.stringify({
      items: Array.from({ length: 1200 }, (_, index) => ({ id: index, name: `name-${index}` })),
    });
    const lines = tokenizeCodeLines(dense, 'json');
    expect(lines).toHaveLength(1);
    const tagged = lines.flat().filter(token => token.className !== null).length;
    expect(tagged).toBeGreaterThan(CODE_CHUNK_TOKENS);

    const chunks = chunkTokenLines(lines);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.flat().filter(token => token.className !== null).length).toBeLessThanOrEqual(
        CODE_CHUNK_TOKENS
      );
    }

    // Nothing is dropped or reordered: the tokens of the chunks in order are
    // the tokens of the source lines in order.
    const chunkTokens = chunks.flatMap(chunk => chunk.flat());
    expect(chunkTokens.map(token => token.text).join('')).toBe(
      lines
        .flat()
        .map(token => token.text)
        .join('')
    );
  });

  it('keeps the line cap for ordinary code', () => {
    const code = Array.from({ length: 40 }, (_, index) => `const value${index} = ${index};`).join(
      '\n'
    );
    const chunks = chunkTokenLines(tokenizeCodeLines(code, 'typescript'));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toHaveLength(32);
    expect(chunks[1]).toHaveLength(8);
  });
});
