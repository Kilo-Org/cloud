/* eslint-disable anti-slop/no-runtime-typeof, curly, import/no-nodejs-modules, init-declarations, max-classes-per-file, max-lines, max-params, no-bitwise, no-continue, no-new-func, no-plusplus, typescript/no-implied-eval, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unnecessary-condition, unicorn/number-literal-case, unicorn/prefer-code-point, unicorn/prefer-string-replace-all, unicorn/switch-case-braces -- vitest-style Node check that interprets the Android TerminalBuffer and TerminalRow sources from disk, never bundled into the app */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const rowSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalRow.java', import.meta.url),
    'utf8'
  )
);
const bufferSource = stripJavaComments(
  readFileSync(
    new URL('android/src/main/java/com/termux/terminal/TerminalBuffer.java', import.meta.url),
    'utf8'
  )
);

function stripJavaComments(source) {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

function translateCharLiterals(source) {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === '"') {
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      let value;
      if (source[j] === '\\') {
        const esc = source[j + 1];
        j += 2;
        switch (esc) {
          case 'n':
            value = 10;
            break;
          case 't':
            value = 9;
            break;
          case 'r':
            value = 13;
            break;
          case 'b':
            value = 8;
            break;
          case 'f':
            value = 12;
            break;
          case '0':
            value = 0;
            break;
          case '\\':
            value = 92;
            break;
          case "'":
            value = 39;
            break;
          case '"':
            value = 34;
            break;
          case 'u': {
            value = Number.parseInt(source.slice(j, j + 4), 16);
            j += 4;
            break;
          }
          default:
            value = esc.codePointAt(0);
        }
      } else {
        value = source.codePointAt(j);
        j++;
      }
      if (source[j] !== "'") throw new Error(`Bad char literal at ${i}`);
      j++;
      result += String(value);
      i = j;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

function findClosingBrace(source, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < source.length;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        i++;
        if (current === '\\' && i < source.length) {
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  throw new Error('Unbalanced braces');
}

function extractMethod(source, name, paramCount) {
  const pattern = new RegExp(
    `(?:^|\\n)\\s*(?:(?:public|private|protected)\\s+)?(?:(?:static|final)\\s+)*(?:[\\w<>\\[\\]]+\\s+)+${name}\\s*\\(([^)]*)\\)\\s*\\{`,
    'g'
  );
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const rawParams = (match[1] ?? '').trim();
    const parts = rawParams === '' ? [] : rawParams.split(',');
    if (paramCount !== undefined && parts.length !== paramCount) continue;
    const open = source.indexOf('{', match.index + match[0].length - 1);
    const close = findClosingBrace(source, open);
    const params = parts
      .map(part => part.trim())
      .filter(Boolean)
      .map(part => part.split(/\s+/).pop());
    return { params, body: source.slice(open + 1, close) };
  }
  throw new Error(`Missing method ${name}(${paramCount ?? '*'})`);
}

function rewriteIdentifiers(source, fields, methods, constants) {
  let out = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        out += current;
        i++;
        if (current === '\\' && i < source.length) {
          out += source[i];
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < source.length && /[\w$]/.test(source[j])) j++;
      const token = source.slice(i, j);
      const prevText = out.trimEnd();
      const lastChar = prevText.slice(-1);
      let replacement = token;
      if (constants.has(token)) {
        replacement = String(constants.get(token));
      } else if (fields.has(token)) {
        if (lastChar !== '.') replacement = `this.${token}`;
      } else if (methods.has(token)) {
        let k = j;
        while (k < source.length && /\s/.test(source[k])) k++;
        if (source[k] === '(' && lastChar !== '.' && !/\bnew$/.test(prevText)) {
          replacement = `this.${token}`;
        }
      }
      out += replacement;
      i = j;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function translateBody(body, fields, methods, constants) {
  let out = translateCharLiterals(body);
  out = out.replace(
    /\bnew\s+(?:char|int|long|short|byte|boolean|float|double)\s*\[([^\]]+)\]/g,
    (_match, size) => `new Array(${size}).fill(0)`
  );
  out = out.replace(
    /\bnew\s+TerminalRow\s*\[([^\]]+)\]/g,
    (_match, size) => `new Array(${size}).fill(null)`
  );
  out = out.replace(/\(\s*(?:char|int|long|short|byte|float|double)\s*\)\s*/g, '');
  out = out.replace(
    /\bfor\s*\(\s*(?:final\s+)?(?:int|long|char|boolean|float|double|byte|short)\s+/g,
    'for (let '
  );
  out = out.replace(
    /\b(?:final\s+)?(?:int|long|char|boolean|float|double|byte|short|String|StringBuilder|TerminalRow|TerminalBuffer|TerminalRow\[\]|char\[\]|int\[\]|long\[\])\s+(\w+)\s*(=|;)/g,
    'let $1 $2'
  );
  return rewriteIdentifiers(out, fields, methods, constants);
}

const fakes = {
  Arrays: {
    fill(array, ...args) {
      if (args.length === 1) {
        array.fill(args[0]);
      } else {
        const [start, end, value] = args;
        for (let i = start; i < end; i++) array[i] = value;
      }
    },
    copyOf(array, length) {
      return array.slice(0, length);
    },
  },
  Character: {
    MIN_SUPPLEMENTARY_CODE_POINT: 0x10000,
    isHighSurrogate(value) {
      return value >= 0xd800 && value <= 0xdbff;
    },
    toCodePoint(high, low) {
      return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
    },
    charCount(codePoint) {
      return codePoint >= 0x10000 ? 2 : 1;
    },
    codePointCount(seq, beginIndex, endIndex) {
      let count = 0;
      for (let i = beginIndex; i < endIndex && i < seq.length;) {
        count++;
        i +=
          fakes.Character.isHighSurrogate(seq[i]) && i + 1 < endIndex && i + 1 < seq.length ? 2 : 1;
      }
      return count;
    },
    toChars(codePoint, dest, index) {
      if (codePoint >= 0x10000) {
        const value = codePoint - 0x10000;
        dest[index] = 0xd800 + (value >> 10);
        dest[index + 1] = 0xdc00 + (value & 0x3ff);
        return 2;
      }
      dest[index] = codePoint;
      return 1;
    },
  },
  WcWidth: {
    width(codePoint) {
      if (codePoint === 0) return 0;
      if (codePoint < 0x20 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
      if (
        (codePoint >= 0x0300 && codePoint <= 0x036f) ||
        (codePoint >= 0x200b && codePoint <= 0x200f)
      )
        return 0;
      if (
        (codePoint >= 0x1100 && codePoint <= 0x115f) ||
        (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
        (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
        (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
        (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
        (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
        (codePoint >= 0xff00 && codePoint <= 0xff60) ||
        (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
        (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
        (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
        (codePoint >= 0x20000 && codePoint <= 0x3fffd)
      )
        return 2;
      return 1;
    },
  },
  System: {
    arraycopy(src, srcPos, dest, destPos, length) {
      if (src === dest) {
        const copy = src.slice(srcPos, srcPos + length);
        for (let i = 0; i < length; i++) dest[destPos + i] = copy[i];
      } else {
        for (let i = 0; i < length; i++) dest[destPos + i] = src[srcPos + i];
      }
    },
  },
  IllegalArgumentException: class IllegalArgumentException extends Error {},
  StringBuilder: class StringBuilder {
    constructor() {
      this.parts = [];
    }
    append(first, second, third) {
      if (Array.isArray(first)) {
        const start = second ?? 0;
        const count = third ?? first.length - start;
        let chunk = '';
        for (let i = 0; i < count; i++) chunk += String.fromCharCode(first[start + i] ?? 0);
        this.parts.push(chunk);
      } else if (typeof first === 'number') {
        this.parts.push(String.fromCharCode(first));
      } else {
        this.parts.push(String(first));
      }
      return this;
    }
    toString() {
      return this.parts.join('');
    }
  },
};

const ROW_FIELDS = new Set([
  'mColumns',
  'mText',
  'mSpaceUsed',
  'mLineWrap',
  'mStyle',
  'mHasNonOneWidthOrSurrogateChars',
  'mCellWidth',
  'mColumnStart',
]);
const ROW_METHODS = new Set([
  'copyInterval',
  'getSpaceUsed',
  'findStartOfColumn',
  'wideDisplayCharacterStartingAt',
  'ensureMetadata',
  'clear',
  'setChar',
  'isPrintableAscii',
  'isBlank',
  'getStyle',
]);
const ROW_CONSTANTS = new Map([
  ['ASCII_PRINTABLE_FIRST', 0x20],
  ['ASCII_PRINTABLE_LAST', 0x7e],
  ['MAX_COMBINING_CODE_POINTS_PER_CELL', 16],
  ['SPARE_CAPACITY_FACTOR', 1.5],
]);
const BUFFER_FIELDS = new Set([
  'mLines',
  'mTotalRows',
  'mScreenRows',
  'mColumns',
  'mActiveTranscriptRows',
  'mScreenFirstRow',
]);
const BUFFER_METHODS = new Set([
  'getTranscriptText',
  'getSelectedText',
  'getActiveTranscriptRows',
  'getActiveRows',
  'externalToInternalRow',
  'setLineWrap',
  'getLineWrap',
  'clearLineWrap',
  'resize',
  'blockCopyLinesDown',
  'scrollDownOneLine',
  'blockCopy',
  'blockSet',
  'allocateFullLineIfNecessary',
  'setChar',
  'getStyleAt',
  'clearTranscript',
]);

function buildHarness() {
  const rowMethods = [
    ['copyInterval', 4],
    ['getSpaceUsed', 0],
    ['findStartOfColumn', 1],
    ['wideDisplayCharacterStartingAt', 1],
    ['ensureMetadata', 0],
    ['clear', 1],
    ['setChar', 3],
    ['isPrintableAscii', 1],
    ['isBlank', 0],
    ['getStyle', 1],
  ].map(([name, count]) => {
    const { params, body } = extractMethod(rowSource, name, count);
    return `${name}(${params.join(', ')}) {${translateBody(body, ROW_FIELDS, ROW_METHODS, ROW_CONSTANTS)}}`;
  });
  const BaseRow = new Function(
    'Arrays',
    'Character',
    'WcWidth',
    'System',
    'IllegalArgumentException',
    `return class TerminalRow {
      constructor(columns, style) {
        this.mColumns = columns;
        this.mText = new Array(Math.trunc(1.5 * columns)).fill(32);
        this.mStyle = new Array(columns).fill(0);
        this.mSpaceUsed = 0;
        this.mLineWrap = false;
        this.mHasNonOneWidthOrSurrogateChars = false;
        this.mCellWidth = null;
        this.mColumnStart = null;
        this.clear(style);
      }
      ${rowMethods.join('\n')}
    };`
  )(fakes.Arrays, fakes.Character, fakes.WcWidth, fakes.System, fakes.IllegalArgumentException);

  const counts = { rows: 0 };
  class TerminalRow extends BaseRow {
    constructor(columns, style) {
      super(columns, style);
      counts.rows++;
    }
  }

  const bufferMethods = [
    ['getTranscriptText', 0],
    ['getSelectedText', 6],
    ['getActiveTranscriptRows', 0],
    ['getActiveRows', 0],
    ['externalToInternalRow', 1],
    ['setLineWrap', 1],
    ['getLineWrap', 1],
    ['clearLineWrap', 1],
    ['resize', 6],
    ['blockCopyLinesDown', 2],
    ['scrollDownOneLine', 3],
    ['blockCopy', 6],
    ['blockSet', 6],
    ['allocateFullLineIfNecessary', 1],
    ['setChar', 4],
    ['getStyleAt', 2],
    ['clearTranscript', 0],
  ].map(([name, count]) => {
    const { params, body } = extractMethod(bufferSource, name, count);
    return `${name}(${params.join(', ')}) {${translateBody(
      body,
      BUFFER_FIELDS,
      BUFFER_METHODS,
      new Map()
    )}}`;
  });
  const TerminalBuffer = new Function(
    'Arrays',
    'Character',
    'WcWidth',
    'System',
    'TerminalRow',
    'StringBuilder',
    'IllegalArgumentException',
    `return class TerminalBuffer {
      constructor(columns, totalRows, screenRows) {
        this.mColumns = columns;
        this.mTotalRows = totalRows;
        this.mScreenRows = screenRows;
        this.mLines = new Array(totalRows).fill(null);
        this.mActiveTranscriptRows = 0;
        this.mScreenFirstRow = 0;
        this.blockSet(0, 0, columns, screenRows, 32, 0);
      }
      ${bufferMethods.join('\n')}
    };`
  )(
    fakes.Arrays,
    fakes.Character,
    fakes.WcWidth,
    fakes.System,
    TerminalRow,
    fakes.StringBuilder,
    fakes.IllegalArgumentException
  );
  return { TerminalBuffer, counts };
}

function countAllocatedRows(buffer) {
  let count = 0;
  for (const row of buffer.mLines) if (row != null) count++;
  return count;
}

function rowSnapshot(buffer, externalRow) {
  const row = buffer.mLines[buffer.externalToInternalRow(externalRow)];
  if (row == null) return null;
  let text = '';
  const styles = [];
  for (let column = 0; column < buffer.mColumns; column++) {
    const index = row.findStartOfColumn(column);
    text += String.fromCharCode(row.mText[index] ?? 32);
    styles.push(row.getStyle(column));
  }
  return { text, wrap: row.mLineWrap, styles };
}

function assertActiveRowsAllocated(buffer) {
  assert.equal(countAllocatedRows(buffer), buffer.getActiveRows());
  for (let row = -buffer.getActiveTranscriptRows(); row < buffer.mScreenRows; row++) {
    assert.notEqual(buffer.mLines[buffer.externalToInternalRow(row)], null);
  }
}

function writeText(buffer, column, row, text, style) {
  for (let index = 0; index < text.length; index++) {
    buffer.setChar(column + index, row, text.charCodeAt(index), style);
  }
}

describe('TerminalBuffer column-changing resize', () => {
  it('materializes only visible screen rows and leaves unused scrollback null', () => {
    const harness = buildHarness();
    const buffer = new harness.TerminalBuffer(8, 64, 3);
    writeText(buffer, 0, 0, 'abc', 5);
    const cursor = [3, 0];

    harness.counts.rows = 0;
    buffer.resize(10, 3, 64, cursor, 42, false);

    assert.deepEqual(cursor, [3, 0]);
    assert.equal(buffer.getActiveRows(), 3);
    assert.equal(harness.counts.rows, 3);
    assert.equal(countAllocatedRows(buffer), buffer.getActiveRows());
    assert.equal(
      buffer.mLines.slice(3).every(row => row === null),
      true
    );
    assertActiveRowsAllocated(buffer);
    assert.deepEqual(
      rowSnapshot(buffer, 1).styles,
      Array.from({ length: 10 }, () => 42)
    );
    assert.deepEqual(
      rowSnapshot(buffer, 2).styles,
      Array.from({ length: 10 }, () => 42)
    );
  });

  it('keeps row allocation independent of unused scrollback capacity', () => {
    function sparseResize(totalRows) {
      const harness = buildHarness();
      const buffer = new harness.TerminalBuffer(6, totalRows, 3);
      writeText(buffer, 0, 0, 'a', 3);
      const cursor = [1, 0];
      harness.counts.rows = 0;
      buffer.resize(7, 3, totalRows, cursor, 21, false);
      return {
        allocations: harness.counts.rows,
        activeRows: buffer.getActiveRows(),
        allocatedRows: countAllocatedRows(buffer),
        buffer,
      };
    }

    const small = sparseResize(32);
    const large = sparseResize(4096);

    assert.equal(small.allocations, small.activeRows);
    assert.equal(large.allocations, large.activeRows);
    assert.equal(small.allocations, large.allocations);
    assert.equal(small.allocatedRows, small.activeRows);
    assert.equal(large.allocatedRows, large.activeRows);
    assert.equal(large.allocatedRows < 4096, true);
  });

  it('preserves wrapped rows, styles, blank lines, and cursor placement', () => {
    const harness = buildHarness();
    const buffer = new harness.TerminalBuffer(8, 32, 5);
    writeText(buffer, 0, 0, 'abcdefgh', 11);
    buffer.setLineWrap(0);
    writeText(buffer, 0, 1, 'ij', 22);
    const cursor = [2, 4];

    harness.counts.rows = 0;
    buffer.resize(5, 5, 32, cursor, 99, false);

    assert.equal(harness.counts.rows, 5);
    assert.equal(buffer.getTranscriptText(), 'abcde\nfghij');
    assert.deepEqual(cursor, [2, 4]);
    assertActiveRowsAllocated(buffer);
    assert.deepEqual(rowSnapshot(buffer, 0), {
      text: 'abcde',
      wrap: true,
      styles: [11, 11, 11, 11, 11],
    });
    assert.deepEqual(rowSnapshot(buffer, 1), {
      text: 'fghij',
      wrap: false,
      styles: [11, 11, 11, 22, 22],
    });
    assert.deepEqual(rowSnapshot(buffer, 2).styles, [99, 99, 99, 99, 99]);
    assert.deepEqual(rowSnapshot(buffer, 3).styles, [99, 99, 99, 99, 99]);
    assert.equal(buffer.getSelectedText(0, 0, 4, 4), 'abcde\nfghij\n\n\n');
  });

  it('preserves circular transcript ordering and full capacity', () => {
    const harness = buildHarness();
    const buffer = new harness.TerminalBuffer(6, 12, 3);
    for (let line = 0; line < 20; line++) {
      const label = String(line).padStart(2, '0');
      writeText(buffer, 0, 2, label, 1 + (line % 3));
      buffer.scrollDownOneLine(0, 3, 3);
    }
    const cursor = [0, 2];

    harness.counts.rows = 0;
    buffer.resize(4, 3, 12, cursor, 77, false);

    assert.equal(harness.counts.rows, 12);
    assert.equal(buffer.getActiveRows(), 12);
    assert.equal(countAllocatedRows(buffer), 12);
    assert.equal(buffer.getTranscriptText(), '09\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19');
    assert.deepEqual(cursor, [0, 2]);
    assert.deepEqual(rowSnapshot(buffer, -9), {
      text: '09  ',
      wrap: false,
      styles: [1, 1, 77, 77],
    });

    writeText(buffer, 0, 2, 'X', 44);
    assert.equal(buffer.getTranscriptText(), '09\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX');
    buffer.scrollDownOneLine(0, 3, 6);
    assert.equal(buffer.getActiveRows(), 12);
    assert.equal(countAllocatedRows(buffer), 12);
    assert.equal(buffer.getTranscriptText(), '10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX');
    assert.equal(
      buffer.getSelectedText(0, -buffer.getActiveTranscriptRows(), 3, 2),
      '10\n11\n12\n13\n14\n15\n16\n17\n18\n19\nX\n'
    );
    buffer.clearTranscript();
    assert.equal(buffer.getActiveTranscriptRows(), 0);
    assert.equal(buffer.getActiveRows(), 3);
    assert.equal(countAllocatedRows(buffer), 3);
    assertActiveRowsAllocated(buffer);
  });

  it('preserves alternate screen behavior on column-changing resize', () => {
    const harness = buildHarness();
    const buffer = new harness.TerminalBuffer(8, 16, 3);
    writeText(buffer, 0, 0, 'A', 1);
    buffer.scrollDownOneLine(0, 3, 1);
    writeText(buffer, 0, 2, 'B', 2);
    const cursor = [3, 2];

    harness.counts.rows = 0;
    buffer.resize(5, 3, 3, cursor, 88, true);

    assert.equal(harness.counts.rows, 3);
    assert.equal(buffer.getActiveTranscriptRows(), 0);
    assert.equal(buffer.getActiveRows(), 3);
    assert.equal(countAllocatedRows(buffer), 3);
    assert.equal(buffer.getTranscriptText(), 'B');
    assert.deepEqual(cursor, [3, 2]);
    assertActiveRowsAllocated(buffer);
  });

  it('supports later resize, scroll, selection, clear, and write after a column change', () => {
    const harness = buildHarness();
    const buffer = new harness.TerminalBuffer(8, 16, 3);
    writeText(buffer, 0, 0, 'hello', 1);
    const cursor = [0, 1];

    harness.counts.rows = 0;
    buffer.resize(6, 3, 16, cursor, 9, false);
    assert.equal(harness.counts.rows, 3);
    assert.equal(buffer.getTranscriptText(), 'hello');
    assert.deepEqual(rowSnapshot(buffer, 0), {
      text: 'hello ',
      wrap: false,
      styles: [1, 1, 1, 1, 1, 9],
    });
    assertActiveRowsAllocated(buffer);

    const rowsBeforeExpand = harness.counts.rows;
    buffer.resize(6, 4, 16, cursor, 7, false);
    assert.equal(harness.counts.rows, rowsBeforeExpand + 1);
    assert.equal(buffer.mActiveTranscriptRows, 0);
    assert.equal(buffer.getActiveRows(), 4);
    assert.equal(countAllocatedRows(buffer), 4);
    assert.deepEqual(rowSnapshot(buffer, 3).styles, [7, 7, 7, 7, 7, 7]);
    assertActiveRowsAllocated(buffer);

    buffer.scrollDownOneLine(0, 4, 5);
    assert.equal(buffer.getActiveTranscriptRows(), 1);
    assert.equal(buffer.getActiveRows(), 5);
    assert.deepEqual(rowSnapshot(buffer, 3).styles, [5, 5, 5, 5, 5, 5]);
    assertActiveRowsAllocated(buffer);

    writeText(buffer, 0, 3, 'ok', 6);
    assert.equal(buffer.getTranscriptText(), 'hello\n\n\n\nok');
    buffer.blockSet(2, 3, 2, 1, '!'.charCodeAt(0), 8);
    buffer.blockCopy(0, 3, 4, 1, 2, 2);
    assert.equal(buffer.getTranscriptText(), 'hello\n\n\n  ok!!\nok!!');
    assert.equal(buffer.getSelectedText(0, 0, 5, 3), '\n\n  ok!!\nok!!');
    assertActiveRowsAllocated(buffer);

    buffer.clearTranscript();
    assert.equal(buffer.getActiveTranscriptRows(), 0);
    assert.equal(buffer.getActiveRows(), 4);
    assert.equal(countAllocatedRows(buffer), 4);
    assert.equal(buffer.getTranscriptText(), 'ok!!\nok!!');
    assertActiveRowsAllocated(buffer);

    buffer.resize(6, 3, 16, cursor, 4, false);
    assert.equal(buffer.getActiveTranscriptRows(), 1);
    assert.equal(buffer.getActiveRows(), 4);
    assert.equal(buffer.getTranscriptText(), 'ok!!\nok!!');
    assertActiveRowsAllocated(buffer);
  });
});
