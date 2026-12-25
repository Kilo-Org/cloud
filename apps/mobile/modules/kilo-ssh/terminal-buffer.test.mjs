/* eslint-disable import/no-nodejs-modules, no-unsafe-argument, no-unsafe-call, no-unsafe-member-access -- self-contained Node test that compiles the Android terminal buffer checks without Node type definitions in the mobile project */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';

const moduleDir = fileURLToPath(new URL('.', import.meta.url));
const terminalSourceDir = join(moduleDir, 'android/src/main/java/com/termux/terminal');
const terminalTestDir = join(moduleDir, 'android/src/test/java/com/termux/terminal');

const bufferSource = readFileSync(join(terminalSourceDir, 'TerminalBuffer.java'), 'utf8');

function extractMethodBody(source, name) {
  const pattern = new RegExp(`\\b(?:public|private|protected)\\s+[\\w<>\\[\\]]+\\s+${name}\\s*\\(`);
  const match = pattern.exec(source);
  assert.ok(match, `Missing TerminalBuffer method: ${name}`);
  const open = source.indexOf('{', match.index);
  assert.notEqual(open, -1, `Missing TerminalBuffer method body: ${name}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') {
      depth += 1;
    }
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, i);
      }
    }
  }
  throw new Error(`Unbalanced braces in TerminalBuffer.${name}`);
}

function isUsableJdkBinDir(binDir) {
  const javac = join(binDir, 'javac');
  const java = join(binDir, 'java');
  if (!existsSync(javac) || !existsSync(java)) {
    return false;
  }
  return (
    spawnSync(javac, ['-version'], { stdio: 'ignore' }).status === 0 &&
    spawnSync(java, ['-version'], { stdio: 'ignore' }).status === 0
  );
}

function findJdkBinDir() {
  const candidates = [];
  if (process.env.JAVA_HOME) {
    candidates.push(join(process.env.JAVA_HOME, 'bin'));
  }
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) {
      candidates.push(dir);
    }
  }
  const roots = [
    '/usr/lib/jvm',
    '/usr/local',
    '/opt',
    '/opt/java',
    '/app',
    '/tmp',
    join(homedir(), '.sdkman/candidates/java'),
    join(homedir(), '.gradle/jdks'),
  ];
  for (const root of roots) {
    if (existsSync(root)) {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          candidates.push(join(root, entry.name, 'bin'));
        }
      }
    }
  }
  for (const binDir of new Set(candidates)) {
    if (isUsableJdkBinDir(binDir)) {
      return binDir;
    }
  }
  return null;
}

test('column-changing resize allocates only visible rows and leaves scrollback slots sparse', () => {
  const resizeBody = extractMethodBody(bufferSource, 'resize');
  assert.match(
    resizeBody,
    /mLines\s*=\s*new\s+TerminalRow\[newTotalRows\]/,
    'column-changing resize must retain full scrollback capacity'
  );

  const allocationLoop =
    /for\s*\(\s*int\s+i\s*=\s*0\s*;\s*i\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*;\s*i\+\+\s*\)\s*\{?\s*mLines\[i\]\s*=\s*new\s+TerminalRow\s*\(\s*newColumns\s*,\s*currentStyle\s*\)\s*;/;
  const match = allocationLoop.exec(resizeBody);
  assert.ok(
    match,
    'column-changing resize must allocate the visible screen rows with currentStyle'
  );
  assert.notEqual(
    match[1],
    'newTotalRows',
    'column-changing resize must not eagerly allocate every scrollback slot'
  );
  assert.equal(
    match[1],
    'newRows',
    'column-changing resize must allocate only the visible screen rows up front'
  );
});

test('native TerminalBuffer resize checks preserve reflow behavior and sparse allocation work count', () => {
  const jdkBinDir = findJdkBinDir();
  assert.ok(
    jdkBinDir,
    'requires javac and java on PATH, under JAVA_HOME, or in a standard JDK install directory to run the native TerminalBuffer checks'
  );
  const javac = join(jdkBinDir, 'javac');
  const java = join(jdkBinDir, 'java');
  const outputDir = mkdtempSync(join(tmpdir(), 'terminal-buffer-resize-checks-'));
  try {
    const productionSources = [
      'TerminalBuffer.java',
      'TerminalRow.java',
      'TextStyle.java',
      'WcWidth.java',
    ].map(file => join(terminalSourceDir, file));
    const harness = join(terminalTestDir, 'TerminalBufferResizeChecks.java');
    execFileSync(javac, ['-d', outputDir, ...productionSources, harness], { stdio: 'pipe' });
    const output = execFileSync(
      java,
      ['-cp', outputDir, 'com.termux.terminal.TerminalBufferResizeChecks'],
      { encoding: 'utf8' }
    );
    assert.match(output, /TerminalBuffer resize checks passed: \d+/);
  } finally {
    rmSync(outputDir, { recursive: true, force: true });
  }
});
