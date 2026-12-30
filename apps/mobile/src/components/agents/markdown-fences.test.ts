import { describe, expect, it, vi } from 'vitest';

import {
  type MarkdownFencesSnapshot,
  type MarkdownRun,
  splitMarkdownFences,
  splitMarkdownFencesIncremental,
} from './markdown-fences';
import { countMarkdownWork } from './markdown-work-counter.test-helpers';

function textRuns(runs: readonly MarkdownRun[]): string[] {
  return runs.flatMap(run => (run.type === 'text' ? [run.raw] : []));
}

describe('splitMarkdownFences', () => {
  it('leaves a run without fences as one text run', () => {
    const value = 'First paragraph\n\n- one\n- two\n';
    expect(splitMarkdownFences(value)).toEqual([{ type: 'text', raw: value }]);
  });

  it('takes a fence out of the text around it', () => {
    const value = 'Before\n\n```ts\nconst a = 1;\n```\n\nAfter';
    const runs = splitMarkdownFences(value);

    expect(runs).toHaveLength(3);
    expect(runs[0]).toEqual({ type: 'text', raw: 'Before\n\n' });
    expect(runs[1]).toEqual({ type: 'code', code: 'const a = 1;', language: 'ts', closed: true });
    expect(runs[2]).toEqual({ type: 'text', raw: '\nAfter' });
  });

  it('keeps every line of a multi-line fence and drops only the closing fence', () => {
    const runs = splitMarkdownFences('```ts\nconst a = 1;\n\nreturn a;\n```');

    expect(runs).toEqual([
      { type: 'code', code: 'const a = 1;\n\nreturn a;', language: 'ts', closed: true },
    ]);
  });

  it('reports an unclosed fence to the end of the run, with no text tail', () => {
    const runs = splitMarkdownFences('```ts\nconst a = 1;\nret');

    expect(runs).toEqual([
      { type: 'code', code: 'const a = 1;\nret', language: 'ts', closed: false },
    ]);
  });

  it('accepts tilde fences and closes only on the same character', () => {
    const runs = splitMarkdownFences('~~~js\nconst a = 1;\n```\n~~~');

    expect(runs).toEqual([
      { type: 'code', code: 'const a = 1;\n```', language: 'js', closed: true },
    ]);
  });

  it('needs a closing fence at least as long as the opening one', () => {
    const closed = splitMarkdownFences('````\nconst a = 1;\n```\n````');
    expect(closed).toEqual([
      { type: 'code', code: 'const a = 1;\n```', language: null, closed: true },
    ]);

    const stillOpen = splitMarkdownFences('````\n```');
    expect(stillOpen).toEqual([{ type: 'code', code: '```', language: null, closed: false }]);
  });

  it('uses only the first token of the info string as the language', () => {
    const runs = splitMarkdownFences('```ts title="a.ts"\nconst a = 1;\n```');

    expect(runs[0]).toMatchObject({ language: 'ts', closed: true });
  });

  it('reads the info string of an empty fence', () => {
    expect(splitMarkdownFences('```\n```')).toEqual([
      { type: 'code', code: '', language: null, closed: true },
    ]);
  });

  it('leaves an indented fence inside the text run', () => {
    for (const value of [
      'Text\n\n  ```ts\n  const a = 1;\n  ```\n',
      'Text\n\n    ```ts\n    const a = 1;\n    ```\n',
      '- item\n\n  ```ts\n  const a = 1;\n  ```\n',
    ]) {
      expect(splitMarkdownFences(value)).toEqual([{ type: 'text', raw: value }]);
    }
  });

  it('leaves a blockquote fence inside the text run', () => {
    const value = '> ```ts\n> const a = 1;\n> ```';
    expect(splitMarkdownFences(value)).toEqual([{ type: 'text', raw: value }]);
  });

  it('does not read an inline code span as a fence', () => {
    const value = 'Run ```npm test``` now';
    expect(splitMarkdownFences(value)).toEqual([{ type: 'text', raw: value }]);
  });

  it('splits two adjacent fences with no text between them', () => {
    const runs = splitMarkdownFences('```a\nx\n```\n```b\ny\n```');

    expect(runs).toEqual([
      { type: 'code', code: 'x', language: 'a', closed: true },
      { type: 'code', code: 'y', language: 'b', closed: true },
    ]);
  });

  it('closes on a fence indented by up to three spaces', () => {
    expect(splitMarkdownFences('```ts\nx\n   ```\nafter')).toEqual([
      { type: 'code', code: 'x', language: 'ts', closed: true },
      { type: 'text', raw: 'after' },
    ]);
  });

  it('reads CRLF source as lines without the carriage return', () => {
    expect(splitMarkdownFences('```ts\r\nx\r\n```\r\nafter')).toEqual([
      { type: 'code', code: 'x', language: 'ts', closed: true },
      { type: 'text', raw: 'after' },
    ]);
  });

  it('keeps a mermaid fence available to the diagram renderer', () => {
    const runs = splitMarkdownFences('```mermaid\ngraph TD;\nA-->B;\n```');

    expect(runs).toEqual([
      { type: 'code', code: 'graph TD;\nA-->B;', language: 'mermaid', closed: true },
    ]);
  });

  it('leaves everything outside the fences to the markdown renderer', () => {
    const value = '# Title\n\n```ts\nx\n```\n\n| a | b |\n| - | - |\n\n```\ny\n```\nTail';
    expect(textRuns(splitMarkdownFences(value))).toEqual([
      '# Title\n\n',
      '\n| a | b |\n| - | - |\n\n',
      'Tail',
    ]);
  });
});

describe('splitMarkdownFencesIncremental', () => {
  const CORPUS = [
    'Before\n\n```ts\nconst a = 1;\n```\n\nAfter\n',
    '```\n\n\nbody\n```\n',
    '```\ncode\n```x\nstill code\n````\n',
    '~~~js\r\nconst a = 1;\r\n~~~\r\nafter\r\n',
    '````\ninner ```\n````\n',
    '```mermaid\ngraph TD;\nA-->B;\n```',
    'Text\n\n  ```ts\n  indented\n  ```\n',
    '`inline` and\n```\nunclosed',
  ].join('');

  it('matches the whole-value split for every prefix of the streaming corpus', () => {
    let previous: MarkdownFencesSnapshot | undefined = undefined;
    for (let index = 1; index <= CORPUS.length; index += 1) {
      const value = CORPUS.slice(0, index);
      const incremental = splitMarkdownFencesIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.runs, `prefix ${index} (${JSON.stringify(value.slice(-16))})`).toEqual(
        splitMarkdownFences(value)
      );
    }
  });

  it('handles a closing fence that becomes non-closing on the next append', () => {
    const closing = '```\nx\n```';
    const first = splitMarkdownFencesIncremental(closing);
    expect(first.runs).toEqual(splitMarkdownFences(closing));
    expect(first.runs).toEqual([{ type: 'code', code: 'x', language: null, closed: true }]);

    const extended = splitMarkdownFencesIncremental(`${closing}x`, first.snapshot);
    expect(extended.runs).toEqual(splitMarkdownFences(`${closing}x`));
    expect(extended.runs).toEqual([
      { type: 'code', code: 'x\n```x', language: null, closed: false },
    ]);
  });

  it('restarts from scratch on a non-append replacement', () => {
    const first = splitMarkdownFencesIncremental('```a\nx\n```');
    const replaced = splitMarkdownFencesIncremental('text\n```b\ny\n```\n', first.snapshot);
    expect(replaced.runs).toEqual(splitMarkdownFences('text\n```b\ny\n```\n'));
  });

  it('scans only the appended suffix across a streaming fence', () => {
    const stream = (steps: number): { work: number; characters: number } => {
      let value = '```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < steps; index += 1) {
          value += `const value${index} = ${index};\n`;
          previous = splitMarkdownFencesIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      return {
        work: measured.readUnits + measured.copiedUnits,
        characters: value.length,
      };
    };

    const small = stream(100);
    const large = stream(400);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });

  it('matches the whole-value split for tricky CRLF and fence transitions at every prefix', () => {
    const corpus = [
      '```\r\nx\r\n```\rx\r\n',
      '```\r\r\nx\r\n```\r\n',
      '~~~\n``` `x`\n~~~x\n~~~ ',
      '```ts title="a"\r\nconst t = 1;\r\n``` \t\r\n',
      '````\n```\n````\n```',
      '```\r',
      '```\rts\nbody\r\n```\r',
    ].join('');
    let previous: MarkdownFencesSnapshot | undefined = undefined;
    for (let index = 1; index <= corpus.length; index += 1) {
      const value = corpus.slice(0, index);
      const incremental = splitMarkdownFencesIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.runs, `prefix ${index}`).toEqual(splitMarkdownFences(value));
    }
  });

  it('handles partial opening and closing lines whose trailing carriage return becomes internal', () => {
    const opening = splitMarkdownFencesIncremental('```\r');
    expect(opening.runs).toEqual(splitMarkdownFences('```\r'));
    const openingExtended = splitMarkdownFencesIncremental('```\rts', opening.snapshot);
    expect(openingExtended.runs).toEqual(splitMarkdownFences('```\rts'));
    expect(openingExtended.runs).toEqual([{ type: 'text', raw: '```\rts' }]);

    const closing = splitMarkdownFencesIncremental('```\nx\n```\r');
    expect(closing.runs).toEqual(splitMarkdownFences('```\nx\n```\r'));
    expect(closing.runs).toEqual([{ type: 'code', code: 'x', language: null, closed: true }]);
    const closingExtended = splitMarkdownFencesIncremental('```\nx\n```\rx', closing.snapshot);
    expect(closingExtended.runs).toEqual(splitMarkdownFences('```\nx\n```\rx'));
    expect(closingExtended.runs).toEqual([
      { type: 'code', code: 'x\n```\rx', language: null, closed: false },
    ]);
  });

  it('restarts on same-length edits and shared-prefix replacements', () => {
    const previousValue = `\`\`\`a\n${'x'.repeat(200)}\n\`\`\`\nafter`;
    const previous = splitMarkdownFencesIncremental(previousValue);
    const edits = [
      `\`\`\`a\n${'y'.repeat(200)}\n\`\`\`\nafter`,
      `\`\`\`a\n${'x'.repeat(200)}\n\`\`\`\nafteR`,
      `${previousValue.slice(0, -1)}Z!`,
      'text\n```b\ny\n```\n',
      previousValue,
      '',
    ];
    for (const edit of edits) {
      const incremental = splitMarkdownFencesIncremental(edit, previous.snapshot);
      expect(incremental.runs).toEqual(splitMarkdownFences(edit));
    }
  });

  it('reuses one snapshot for independent child appends without mutating earlier output', () => {
    const base = splitMarkdownFencesIncremental('```ts\ncode\n```\n');
    const baseExpected = base.runs.map(run => ({ ...run }));
    const childOne = splitMarkdownFencesIncremental('```ts\ncode\n```\nA\n```js\nx', base.snapshot);
    const childTwo = splitMarkdownFencesIncremental(
      '```ts\ncode\n```\n```js\ny\n```\n',
      base.snapshot
    );

    expect(base.runs).toEqual(baseExpected);
    expect(childOne.runs).toEqual(splitMarkdownFences('```ts\ncode\n```\nA\n```js\nx'));
    expect(childTwo.runs).toEqual(splitMarkdownFences('```ts\ncode\n```\n```js\ny\n```\n'));
    expect(base.runs).toBe(base);
    expect(childOne.runs).toBe(childOne);
  });

  it('checks append continuity with bounded inspected characters', () => {
    const steps = 200;
    let value = `\`\`\`ts\n${'const line = 1;\n'.repeat(300)}`;
    let previous: MarkdownFencesSnapshot = splitMarkdownFencesIncremental(value).snapshot;
    const originalStartsWith = Reflect.get(String.prototype, 'startsWith') as (
      this: string,
      search: string,
      position?: number
    ) => boolean;
    let inspectedCharacters = 0;
    const spy = vi
      .spyOn(String.prototype, 'startsWith')
      .mockImplementation(function countedStartsWith(
        this: string,
        search: string,
        position?: number
      ): boolean {
        const start = position === undefined ? 0 : Math.trunc(position);
        inspectedCharacters += Math.min(
          search.length,
          Math.max(this.length - Math.max(start, 0), 0)
        );
        return originalStartsWith.call(this, search, position);
      } as never);
    try {
      for (let index = 0; index < steps; index += 1) {
        value += 'abcdefgh';
        previous = splitMarkdownFencesIncremental(value, previous).snapshot;
      }
    } finally {
      spy.mockRestore();
    }
    expect(previous).toBeDefined();
    expect(inspectedCharacters).toBeLessThan(steps * 200);
  });

  it('appends committed run nodes instead of copying the run list per publish', () => {
    let value = '```ts\nx\n```\n';
    let previous = splitMarkdownFencesIncremental(value).snapshot;
    expect(previous.state.runs).not.toBeNull();
    for (let index = 0; index < 100; index += 1) {
      value += '```ts\nx\n```\n';
      const next = splitMarkdownFencesIncremental(value, previous);
      expect(next.runs).toEqual(splitMarkdownFences(value));
      expect(next.snapshot.state.runs?.runs).toHaveLength(1);
      expect(next.snapshot.state.runs?.previous).toBe(previous.state.runs);
      previous = next.snapshot;
    }
  });

  it('classifies trailing lines with internal line terminators like the completed-line parser', () => {
    for (const terminator of ['\r', '\u2028', '\u2029']) {
      const corpus = [
        `\`\`\`ts${terminator}const a = 1;${terminator}\`\`\``,
        `\`\`\`${terminator}ts\n`,
        `x\n\`\`\`\ncode\n\`\`\`${terminator}x`,
      ].join('');
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      for (let index = 1; index <= corpus.length; index += 1) {
        const value = corpus.slice(0, index);
        const incremental = splitMarkdownFencesIncremental(value, previous);
        previous = incremental.snapshot;
        expect(incremental.runs, `${JSON.stringify(terminator)} prefix ${index}`).toEqual(
          splitMarkdownFences(value)
        );
      }
    }
  });

  it('advances a growing trailing fence line in work linear in the appended characters', () => {
    const stream = (steps: number): { work: number; characters: number } => {
      let value = '```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < steps; index += 1) {
          value += 'abcdefgh';
          previous = splitMarkdownFencesIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      const finalRuns = splitMarkdownFencesIncremental(value, previous).runs;
      expect(finalRuns).toEqual(splitMarkdownFences(value));
      return {
        work: measured.readUnits + measured.copiedUnits,
        characters: value.length,
      };
    };

    const small = stream(100);
    const large = stream(400);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });
});
