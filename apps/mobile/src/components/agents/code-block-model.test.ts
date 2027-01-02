import { describe, expect, it } from 'vitest';

import { chunkTokenLines, CODE_CHUNK_TOKENS } from './code-block-fence-walk';
import { isFenceContinuation, tokenizeCodeLines } from './code-block-model';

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

describe('fence continuation', () => {
  it('accepts the exact text and streamed appends', () => {
    for (const text of ['', 'a', 'const x = 1;', 'x'.repeat(401)]) {
      expect(isFenceContinuation(text, text)).toBe(true);
      expect(isFenceContinuation(text, `${text}\nconst appended = true;`)).toBe(true);
    }
  });

  it('rejects shorter, changed, or replaced fences', () => {
    const opening = 'export const header = true;\n';
    const body = Array.from({ length: 200 }, (_, index) => `const value${index} = ${index};`).join(
      '\n'
    );
    const text = `${opening}${body}`;

    expect(isFenceContinuation(text, text.slice(0, -1))).toBe(false);
    expect(isFenceContinuation(text, `${opening.replace('true', 'false')}${body}`)).toBe(false);
    expect(isFenceContinuation(text, `${opening}${body.slice(0, -1)}x`)).toBe(false);
    expect(
      isFenceContinuation(text, `${opening}${body.slice(0, 80)}${'x'.repeat(body.length - 80)}`)
    ).toBe(false);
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
