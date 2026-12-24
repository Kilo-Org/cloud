// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const terminalViewSource = readFileSync(
  new URL(
    'android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
    import.meta.url
  ),
  'utf8'
);

function kotlinFunctionBody(name: string): string {
  const signature = new RegExp(
    `(?:fun|internal fun|private fun)\\s+${name}\\s*\\([^)]*\\)[^{]*\\{`
  );
  const match = signature.exec(terminalViewSource);
  if (!match) {
    throw new Error(`expected Kotlin function ${name}`);
  }
  const start = match.index + match[0].length;
  let depth = 1;
  let index = start;
  while (index < terminalViewSource.length) {
    const char = terminalViewSource[index];
    const next = terminalViewSource[index + 1];
    if (char === '/' && next === '/') {
      const newline = terminalViewSource.indexOf('\n', index);
      if (newline === -1) {
        throw new Error(`unterminated Kotlin line comment in ${name}`);
      }
      index = newline + 1;
    } else if (char === '/' && next === '*') {
      const commentEnd = terminalViewSource.indexOf('*/', index + 2);
      if (commentEnd === -1) {
        throw new Error(`unterminated Kotlin block comment in ${name}`);
      }
      index = commentEnd + 2;
    } else if (char === '"' && terminalViewSource.startsWith('"""', index)) {
      const rawStringEnd = terminalViewSource.indexOf('"""', index + 3);
      if (rawStringEnd === -1) {
        throw new Error(`unterminated Kotlin raw string in ${name}`);
      }
      index = rawStringEnd + 3;
    } else if (char === '"' || char === "'") {
      index += 1;
      while (index < terminalViewSource.length && terminalViewSource[index] !== char) {
        index += terminalViewSource[index] === '\\' ? 2 : 1;
      }
      index += 1;
    } else {
      if (char === '{') {
        depth += 1;
      }
      if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          return terminalViewSource.slice(start, index);
        }
      }
      index += 1;
    }
  }
  throw new Error(`unterminated Kotlin function ${name}`);
}

describe('Android terminal paste contract', () => {
  it('routes sendText and clipboard paste through the emulator paste path', () => {
    const sendText = kotlinFunctionBody('sendText');
    const pasteFromClipboard = kotlinFunctionBody('pasteFromClipboard');
    const pasteText = kotlinFunctionBody('pasteText');

    expect(sendText).toContain('pasteText(text)');
    expect(pasteFromClipboard).toContain('pasteText(text)');
    expect(pasteText).toContain('session.emulator?.paste(text)');
    for (const body of [sendText, pasteFromClipboard, pasteText]) {
      expect(body).not.toMatch(/session\.write\s*\(/);
    }
  });

  it('guards empty clipboard contents and an uninitialized emulator', () => {
    const pasteFromClipboard = kotlinFunctionBody('pasteFromClipboard');
    const pasteText = kotlinFunctionBody('pasteText');

    expect(pasteFromClipboard).toContain('clipboard.primaryClip ?: return@onMain');
    expect(pasteFromClipboard).toContain('clip.itemCount == 0');
    expect(pasteText).toContain('if (text.isEmpty()) return');
    expect(pasteText).toContain('session.emulator?.paste(text)');
  });

  it('keeps raw sendInput writes intact for key and escape sequences', () => {
    const sendInput = kotlinFunctionBody('sendInput');

    expect(sendInput).toContain('Base64.decode(base64, Base64.DEFAULT)');
    expect(sendInput).toContain('session.write(bytes, 0, bytes.size)');
  });
});
