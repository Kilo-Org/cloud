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

const nativeStartsWith = Reflect.get(String.prototype, 'startsWith') as (
  this: string,
  search: string,
  position?: number
) => boolean;
const nativeArrayIterator = Reflect.get(Array.prototype, Symbol.iterator) as (
  this: unknown[]
) => Iterator<unknown>;

function countArrayIteration(run: () => void): number {
  let elements = 0;
  const spy = vi.spyOn(Array.prototype, Symbol.iterator);
  spy.mockImplementation(function measuredArrayIterator(this: unknown[]) {
    const iterator = nativeArrayIterator.call(this);
    return {
      next(): IteratorResult<unknown> {
        const step = iterator.next();
        if (!step.done) {
          elements += 1;
        }
        return step;
      },
      [Symbol.iterator]() {
        return this;
      },
    };
  } as never);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return elements;
}

function countStartsWithScanned(run: () => void): number {
  let scanned = 0;
  const spy = vi.spyOn(String.prototype, 'startsWith');
  spy.mockImplementation(function measuredStartsWith(
    this: string,
    search: string,
    position?: number
  ): boolean {
    scanned += search.length;
    return nativeStartsWith.call(this, search, position);
  } as never);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return scanned;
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

  it('restarts on shorter values and longer replacements whose anchors differ', () => {
    const firstValue = '```a\nx\n```\nTAIL';
    const first = splitMarkdownFencesIncremental(firstValue);
    const shortened = splitMarkdownFencesIncremental('```a\nx\n```', first.snapshot);
    expect(shortened.runs).toEqual(splitMarkdownFences('```a\nx\n```'));

    const changed = '```a\nx\n```\nHEAD-AND-MORE';
    expect(changed.length).toBeGreaterThan(firstValue.length);
    const replaced = splitMarkdownFencesIncremental(changed, first.snapshot);
    expect(replaced.runs).toEqual(splitMarkdownFences(changed));
  });

  it('restarts on longer replacements that change an interior sampled anchor', () => {
    const filler = 'x'.repeat(90);
    const firstValue = `\`\`\`\n${filler}\n\`\`\`\n`;
    const first = splitMarkdownFencesIncremental(firstValue);
    const rewritten = `${firstValue.slice(0, 45)}y${firstValue.slice(46)}!`;
    expect(rewritten.length).toBeGreaterThan(firstValue.length);

    const incremental = splitMarkdownFencesIncremental(rewritten, first.snapshot);
    expect(incremental.runs).toEqual(splitMarkdownFences(rewritten));
  });

  it('documents the bounded anchor collision case for longer replacements', () => {
    const filler = 'x'.repeat(90);
    const firstValue = `\`\`\`\n${filler}\n\`\`\`\n`;
    const first = splitMarkdownFencesIncremental(firstValue);
    // Replace an interior character outside every sampled anchor window and
    // append a character so the result is longer than the previous value.
    const rewritten = `${firstValue.slice(0, 50)}y${firstValue.slice(51)}!`;
    expect(rewritten.length).toBeGreaterThan(firstValue.length);

    const incremental = splitMarkdownFencesIncremental(rewritten, first.snapshot);
    // All sampled anchors still match, so the bounded heuristic treats the
    // rewrite as an append and does not rescan the changed interior. Callers
    // that replace content in place must pass a fresh snapshot.
    expect(incremental.runs).not.toEqual(splitMarkdownFences(rewritten));
    expect(incremental.runs).toEqual([...first.runs, { type: 'text', raw: '!' }]);
  });

  it('restarts on same-length replacements that preserve every sampled anchor', () => {
    const filler = 'x'.repeat(90);
    const firstValue = `\`\`\`\n${filler}\n\`\`\`\n`;
    const first = splitMarkdownFencesIncremental(firstValue);
    const rewritten = `${firstValue.slice(0, 45)}y${firstValue.slice(46)}`;
    expect(rewritten).toHaveLength(firstValue.length);

    const replaced = splitMarkdownFencesIncremental(rewritten, first.snapshot);
    expect(replaced.runs).toEqual(splitMarkdownFences(rewritten));
  });

  it('restarts when a snapshot predates the optional incremental fields', () => {
    const firstValue = '```a\nx\n```\nTAIL';
    const first = splitMarkdownFencesIncremental(firstValue);
    const legacy: MarkdownFencesSnapshot = {
      raw: first.snapshot.raw,
      stableLength: first.snapshot.stableLength,
      state: first.snapshot.state,
    };
    const next = `${firstValue} more`;

    const extended = splitMarkdownFencesIncremental(next, legacy);
    expect(extended.runs).toEqual(splitMarkdownFences(next));
  });

  it('restarts when a snapshot has a stable offset past its raw value', () => {
    const firstValue = '```a\nx\n```\nTAIL';
    const first = splitMarkdownFencesIncremental(firstValue);
    const stale: MarkdownFencesSnapshot = {
      ...first.snapshot,
      stableLength: firstValue.length + 4,
    };
    const next = `${firstValue} more`;

    const extended = splitMarkdownFencesIncremental(next, stale);
    expect(extended.runs).toEqual(splitMarkdownFences(next));
  });

  it('keeps previous snapshots unmutated for later reuse', () => {
    const firstValue = '```ts\nconst a = 1;\nPART';
    const first = splitMarkdownFencesIncremental(firstValue);
    const snapshot = first.snapshot;
    const committed = snapshot.committedRuns ?? snapshot.state.runs.length;
    const committedRunsBefore = snapshot.state.runs.slice(0, committed);
    const openCodeBefore = snapshot.state.open?.code;
    const trailingBefore = snapshot.trailing?.raw;
    const next = `${firstValue}IAL\nnext`;

    const left = splitMarkdownFencesIncremental(next, snapshot);
    const right = splitMarkdownFencesIncremental(next, snapshot);
    expect(left.runs).toEqual(splitMarkdownFences(next));
    expect(right.runs).toEqual(left.runs);
    expect(snapshot.state.runs.slice(0, committed)).toEqual(committedRunsBefore);
    expect(snapshot.state.open?.code).toBe(openCodeBefore);
    expect(snapshot.trailing?.raw).toBe(trailingBefore);
    expect(snapshot.raw).toBe(firstValue);
  });

  it('checks append continuity with a bounded number of inspected characters', () => {
    const stream = (steps: number) => {
      let value = '```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      const inspected = countStartsWithScanned(() => {
        for (let index = 0; index < steps; index += 1) {
          value += `const value${index} = ${index};\n`;
          previous = splitMarkdownFencesIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      return { inspected, characters: value.length };
    };

    const small = stream(60);
    const large = stream(240);
    expect(large.inspected).toBeLessThan(small.inspected * 6 + large.characters * 8);
  });

  it('processes only the appended suffix of a growing trailing line', () => {
    const stream = (steps: number) => {
      let value = '```ts\n';
      let previous: MarkdownFencesSnapshot | undefined = undefined;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < steps; index += 1) {
          value += 'const-piece-';
          previous = splitMarkdownFencesIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      return { work: measured.readUnits + measured.copiedUnits, characters: value.length };
    };

    const small = stream(80);
    const large = stream(320);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });

  it('copies committed runs at most once per streaming publish', () => {
    const prefix = '```a\nx\n```\n'.repeat(120);
    const published = splitMarkdownFencesIncremental(prefix);
    const committedRuns = published.runs.length;
    const measured = countMarkdownWork(() => {
      splitMarkdownFencesIncremental(`${prefix}z`, published.snapshot);
    });
    expect(measured.readUnits + measured.copiedUnits).toBeLessThan(committedRuns + 128);

    const iterated = countArrayIteration(() => {
      splitMarkdownFencesIncremental(`${prefix}z`, published.snapshot);
    });
    expect(iterated).toBeLessThanOrEqual(committedRuns + 32);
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
});
