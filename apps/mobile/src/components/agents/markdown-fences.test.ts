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
    '```a\rb\r\n',
    '``` `x`\r\n',
    '~~~a`b\r\n~~~\r\n',
    '   ```\r\n',
    '    ```\r\n',
    '\r\n\r\n',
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

  it('restarts when an append candidate changes its head or tail anchor', () => {
    const original = `\`\`\`ts\n${'x'.repeat(120)}\n\`\`\`\nEND`;
    const first = splitMarkdownFencesIncremental(original);
    const headChanged = `X${original.slice(1)}more`;
    const tailChanged = `${original.slice(0, -3)}ZZZ`;

    expect(splitMarkdownFencesIncremental(headChanged, first.snapshot).runs).toEqual(
      splitMarkdownFences(headChanged)
    );
    expect(splitMarkdownFencesIncremental(tailChanged, first.snapshot).runs).toEqual(
      splitMarkdownFences(tailChanged)
    );
  });

  it('restarts on a same-length replacement that only changes the middle', () => {
    const original = `${'a'.repeat(64)}${'b'.repeat(80)}${'c'.repeat(64)}`;
    const first = splitMarkdownFencesIncremental(original);
    const middleChanged = `${'a'.repeat(64)}${'d'.repeat(80)}${'c'.repeat(64)}`;

    expect(splitMarkdownFencesIncremental(middleChanged, first.snapshot).runs).toEqual(
      splitMarkdownFences(middleChanged)
    );
  });

  it('keeps branch snapshots independent when an earlier snapshot is reused', () => {
    const base = 'Intro\n```ts\none\n```\n\ntrailing';
    const baseSnapshot = splitMarkdownFencesIncremental(base).snapshot;
    const branchAValue = `${base}\n\`\`\`js\ntwo\n\`\`\`\nA`;
    const branchBValue = `${base}\n~~~\nthree\n~~~\nB`;
    const branchA = splitMarkdownFencesIncremental(branchAValue, baseSnapshot);
    const branchB = splitMarkdownFencesIncremental(branchBValue, baseSnapshot);
    const branchARepeat = splitMarkdownFencesIncremental(branchAValue, baseSnapshot);

    expect(branchA.runs).toEqual(splitMarkdownFences(branchAValue));
    expect(branchB.runs).toEqual(splitMarkdownFences(branchBValue));
    expect(branchARepeat.runs).toEqual(branchA.runs);
    expect(splitMarkdownFencesIncremental(`${branchAValue}anext`, branchA.snapshot).runs).toEqual(
      splitMarkdownFences(`${branchAValue}anext`)
    );
    expect(splitMarkdownFencesIncremental(`${branchBValue}bnext`, branchB.snapshot).runs).toEqual(
      splitMarkdownFences(`${branchBValue}bnext`)
    );
  });

  it('keeps bounded anchors instead of retaining the previous raw value', () => {
    const value = `${'a'.repeat(500)}\n${'b'.repeat(500)}`;
    const snapshot = splitMarkdownFencesIncremental(value).snapshot;

    expect(snapshot).not.toHaveProperty('raw');
    expect(snapshot.headAnchor.length).toBeLessThanOrEqual(64);
    expect(snapshot.tailAnchor.length).toBeLessThanOrEqual(64);
    expect(Object.values(snapshot)).not.toContain(value);
  });

  it('verifies continuation with bounded anchors per publish', () => {
    const steps = 600;
    const nativeStartsWith = Reflect.get(String.prototype, 'startsWith') as (
      this: string,
      search: string,
      position?: number
    ) => boolean;
    let compared = 0;
    function measuredStartsWith(this: string, search: string, position?: number): boolean {
      compared += search.length;
      return nativeStartsWith.call(this, search, position);
    }
    const spy = vi
      .spyOn(String.prototype, 'startsWith')
      .mockImplementation(measuredStartsWith as never);
    try {
      let value = 'Intro\n```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      for (let index = 0; index < steps; index += 1) {
        value += 'x';
        previous = splitMarkdownFencesIncremental(value, previous).snapshot;
      }
      expect(previous).toBeDefined();
    } finally {
      spy.mockRestore();
    }
    expect(compared).toBeLessThanOrEqual(steps * 256);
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

  it('keeps trailing-line appends free of whole-line copying', () => {
    const stream = (characters: number): number => {
      let value = '```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < characters; index += 1) {
          value += 'x';
          previous = splitMarkdownFencesIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      expect(splitMarkdownFencesIncremental(value, previous).runs).toEqual(
        splitMarkdownFences(value)
      );
      return measured.readUnits + measured.copiedUnits;
    };

    const small = stream(200);
    const large = stream(800);
    expect(large).toBeLessThan(small * 6 + 800 * 16);
  });
});
