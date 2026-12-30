import { describe, expect, it } from 'vitest';

import {
  type MarkdownRtlSnapshot,
  rtlListItems,
  rtlListItemsIncremental,
} from './markdown-rtl-list-items';
import { countMarkdownWork } from './markdown-work-counter.test-helpers';

// RIGHT-TO-LEFT MARK, FIRST-STRONG ISOLATE and POP DIRECTIONAL ISOLATE are
// written out in every expectation, so the vectors state the exact bytes.
describe('rtlListItems', () => {
  it('names the start edge after a bullet marker', () => {
    expect(rtlListItems('- The layout holds.')).toBe('- \u200F\u2068The layout holds.\u2069');
  });

  it('names it after an ordered marker', () => {
    expect(rtlListItems('1. First\n2) Second')).toBe(
      '1. \u200F\u2068First\u2069\n2) \u200F\u2068Second\u2069'
    );
  });

  it('opens the isolate after a task checkbox', () => {
    expect(rtlListItems('- [ ] Check the layout\n- [x] Ship it')).toBe(
      '- [ ] \u200F\u2068Check the layout\u2069\n- [x] \u200F\u2068Ship it\u2069'
    );
  });

  it('wraps a nested item and a blockquote item separately', () => {
    expect(rtlListItems('  - Nested')).toBe('  - \u200F\u2068Nested\u2069');
    expect(rtlListItems('> - Quoted\n> - Second')).toBe(
      '> - \u200F\u2068Quoted\u2069\n> - \u200F\u2068Second\u2069'
    );
  });

  it('keeps one isolate open across a lazy continuation line', () => {
    expect(rtlListItems('- The list ranks first.\n  A wrapped line ends here.')).toBe(
      '- \u200F\u2068The list ranks first.\n  A wrapped line ends here.\u2069'
    );
  });

  it('closes the isolate at the end of the item before a paragraph', () => {
    expect(rtlListItems('- The list ranks first.\n\nThe paragraph follows.')).toBe(
      '- \u200F\u2068The list ranks first.\u2069\n\nThe paragraph follows.'
    );
  });

  it('closes the isolate at the end of the item before a fence', () => {
    expect(rtlListItems('- item\n```md\n- item\n```')).toBe(
      '- \u200F\u2068item\u2069\n```md\n- item\n```'
    );
  });

  it('leaves a marker with no content alone', () => {
    expect(rtlListItems('- \n-')).toBe('- \n-');
  });

  it('names the start edge in a deeply indented item', () => {
    expect(rtlListItems('- one\n  - two\n    - three')).toBe(
      '- \u200F\u2068one\u2069\n  - \u200F\u2068two\u2069\n    - \u200F\u2068three\u2069'
    );
  });

  it('keeps a list-shaped line inside a fence exactly', () => {
    expect(rtlListItems('```md\n- item\n```\n- item')).toBe(
      '```md\n- item\n```\n- \u200F\u2068item\u2069'
    );
  });

  it('keeps a fence open until a run of the same mark closes it', () => {
    expect(rtlListItems('~~~\n- item\n~~~\n- item')).toBe(
      '~~~\n- item\n~~~\n- \u200F\u2068item\u2069'
    );
  });

  it('does not close a fence on a line carrying an info string', () => {
    expect(rtlListItems('```md\n```js\n- item\n```\n- item')).toBe(
      '```md\n```js\n- item\n```\n- \u200F\u2068item\u2069'
    );
  });

  it('tracks a fence inside a blockquote', () => {
    expect(rtlListItems('> ```md\n> - item\n> ```\n- item')).toBe(
      '> ```md\n> - item\n> ```\n- \u200F\u2068item\u2069'
    );
  });

  it('keeps a fence open when a fence run in its body is indented too deep to close', () => {
    expect(rtlListItems('```\n    ```\n    - still code\n```\n- item')).toBe(
      '```\n    ```\n    - still code\n```\n- \u200F\u2068item\u2069'
    );
  });

  it('keeps an indented code block exactly', () => {
    expect(rtlListItems('Example:\n\n    - item\n\n- item')).toBe(
      'Example:\n\n    - item\n\n- \u200F\u2068item\u2069'
    );
  });

  it('keeps every line of a tab-indented code block exactly', () => {
    const value = 'Example:\n\n\t- first\n\t- second\n';
    expect(rtlListItems(value)).toBe(value);
  });

  it('leaves a thematic break alone', () => {
    expect(rtlListItems('- - -')).toBe('- - -');
    expect(rtlListItems('* * *')).toBe('* * *');
    expect(rtlListItems('---')).toBe('---');
    expect(rtlListItems('_ _ _')).toBe('_ _ _');
  });

  it('leaves a blockquoted thematic break alone', () => {
    expect(rtlListItems('> - - -')).toBe('> - - -');
    expect(rtlListItems('> * * *')).toBe('> * * *');
  });

  it('returns markdown without a list unchanged', () => {
    const value = 'A reply with no list.\n\n> quoted\n';
    expect(rtlListItems(value)).toBe(value);
  });

  it('keeps CRLF line endings and places the closer before the carriage return', () => {
    expect(rtlListItems('- item\r\n  continuation\r\n\r\nnext\r\n')).toBe(
      '- \u200F\u2068item\r\n  continuation\u2069\r\n\r\nnext\r\n'
    );
    expect(rtlListItems('* * *\r\n')).toBe('* * *\r\n');
    expect(rtlListItems('```\r\n- inside\r\n```\r\n- after\r\n')).toBe(
      '```\r\n- inside\r\n```\r\n- \u200F\u2068after\u2069\r\n'
    );
  });

  it('handles an empty document and a document without a trailing newline', () => {
    expect(rtlListItems('')).toBe('');
    expect(rtlListItems('- one\n- two')).toBe('- \u200F\u2068one\u2069\n- \u200F\u2068two\u2069');
  });

  it('counts concatenations in the rewriter when measuring work', () => {
    const key = Symbol.for('kilo.markdownWorkConcat');
    const previous = Reflect.get(globalThis, key);
    let copied = 0;
    Reflect.set(globalThis, key, (units: number) => {
      copied += units;
    });
    try {
      expect(rtlListItems('- item')).toBe('- \u200F\u2068item\u2069');
      expect(copied).toBeGreaterThan(0);
    } finally {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Reflect.set(globalThis, key, previous);
      }
    }
  });

  it('scans a long multi-line list with work linear in the document length', () => {
    // The test transform counts every string concatenation in the rewriter as
    // copied work, so a growing `prefix += ...` accumulator shows its
    // quadratic copies here instead of hiding behind rope-allocating `+`.
    const scan = (lines: number) => {
      const value = Array.from(
        { length: lines },
        (_, index) => `- item ${index} with several words`
      ).join('\n');
      let output = '';
      const measured = countMarkdownWork(() => {
        output = rtlListItems(value);
      });
      return {
        characters: value.length,
        output,
        work: measured.readUnits + measured.copiedUnits,
      };
    };

    const small = scan(200);
    const large = scan(800);
    expect(large.output.length).toBeGreaterThan(small.output.length);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });
});

describe('rtlListItemsIncremental', () => {
  const CORPUS = [
    '- item\n  lazy continuation\n\nparagraph\n',
    'Example:\n\n    - indented\n\n- real\n',
    '```md\n- inside fence\n```\n- after\n',
    '> - quoted\n> - second\n',
    '1. first\n2) second\n',
    '- [ ] task\n- [x] done\n',
    '- \n-\n',
    '---\n- item\n',
    '- item\r\n  lazy continuation\r\n\r\nparagraph\r\n',
    '```\r\n- inside fence\r\n```\r\n- after\r\n',
    '* * *\r\n- after rule\r\n',
    'Example:\r\n\r\n    - indented\r\n\r\n- real\r\n',
  ].join('');

  it('scans only the appended line and keeps cumulative work linear across appends', () => {
    const stream = (steps: number) => {
      let value = '';
      let previous: MarkdownRtlSnapshot | undefined = undefined;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < steps; index += 1) {
          value += `- item ${index} with several words\n`;
          previous = rtlListItemsIncremental(value, previous).snapshot;
        }
      });
      expect(previous).toBeDefined();
      return { work: measured.readUnits + measured.copiedUnits, characters: value.length };
    };

    const small = stream(100);
    const large = stream(400);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });

  it('keeps prose without list markers unchanged with linear appended work', () => {
    const stream = (steps: number) => {
      let value = 'Intro\n\n';
      let previous: MarkdownRtlSnapshot | undefined = undefined;
      let unchanged = true;
      const measured = countMarkdownWork(() => {
        for (let index = 0; index < steps; index += 1) {
          value += `Paragraph ${index} has no list markers.\n\n`;
          const result = rtlListItemsIncremental(value, previous);
          previous = result.snapshot;
          unchanged &&= result.markdown === value;
        }
      });
      expect(previous).toBeDefined();
      return {
        unchanged,
        work: measured.readUnits + measured.copiedUnits,
        characters: value.length,
      };
    };

    const small = stream(100);
    const large = stream(400);
    expect(small.unchanged).toBe(true);
    expect(large.unchanged).toBe(true);
    expect(large.work).toBeLessThan(small.work * 6 + large.characters * 4);
  });

  it('matches the full rewriter for every prefix of the streaming corpus', () => {
    let previous: MarkdownRtlSnapshot | undefined = undefined;
    for (let index = 1; index <= CORPUS.length; index += 1) {
      const value = CORPUS.slice(0, index);
      const incremental = rtlListItemsIncremental(value, previous);
      previous = incremental.snapshot;
      expect(incremental.markdown, `prefix ${index} (${JSON.stringify(value.slice(-16))})`).toBe(
        rtlListItems(value)
      );
    }
  });

  it('keeps an earlier snapshot independent when later appends reuse it', () => {
    const first = rtlListItemsIncremental('- one\n');
    const second = rtlListItemsIncremental('- one\n- two\n', first.snapshot);
    const third = rtlListItemsIncremental('- one\n- three\n', first.snapshot);
    expect(second.markdown).toBe(rtlListItems('- one\n- two\n'));
    expect(third.markdown).toBe(rtlListItems('- one\n- three\n'));
    expect(rtlListItemsIncremental('- one\n- two\n- four\n', second.snapshot).markdown).toBe(
      rtlListItems('- one\n- two\n- four\n')
    );
  });

  it('returns the empty document unchanged', () => {
    expect(rtlListItemsIncremental('').markdown).toBe('');
  });
});
