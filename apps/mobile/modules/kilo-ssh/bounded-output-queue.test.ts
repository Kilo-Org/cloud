/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const terminalViewSource = readFileSync(
  new URL('ios/Terminal/ReactNativeSshTerminalView.swift', import.meta.url),
  'utf8'
);
const feedSource = readFileSync(new URL('ios/Terminal/FeedSource.swift', import.meta.url), 'utf8');

const toolchain = swiftToolchain();

function runSwiftChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-bounded-output-queue-'));
  const binary = join(directory, 'bounded-output-queue-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/Terminal/BoundedOutputQueue.swift', import.meta.url)),
      fileURLToPath(new URL('tests/BoundedOutputQueueTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('Android terminal bounded output queue contract', () => {
  it('executes the Kotlin BoundedOutputQueue checks', () => {
    const output = execFileSync(
      process.execPath,
      [fileURLToPath(new URL('tests/run-bounded-output-queue-checks.mjs', import.meta.url))],
      { encoding: 'utf8' }
    );
    expect(output).toContain('all checks passed');
  });
});

describe('iOS terminal bounded output queue contract', () => {
  it('routes terminal and feed output through BoundedOutputQueue with per-binding generations', () => {
    expect(terminalViewSource).toContain('BoundedOutputQueue(');
    expect(terminalViewSource).toContain('outputQueue.enqueue(');
    expect(terminalViewSource).toContain('outputQueue.enqueueClose(');
    expect(terminalViewSource).toContain('outputQueue.reset()');
    expect(feedSource).not.toContain('DispatchQueue.main.async');
  });

  if (toolchain === undefined) {
    it.skip('executes the native iOS BoundedOutputQueue checks');
  } else {
    it('executes the native iOS BoundedOutputQueue checks', () => {
      runSwiftChecks(toolchain);
    });
  }
});
