/* eslint-disable import/no-nodejs-modules -- vitest-only guard, reads and compiles Swift sources under Node, never bundled into the app */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const supportSource = readFileSync(new URL('ios/SshSupport.swift', import.meta.url), 'utf8');
const stateSource = readFileSync(new URL('ios/SshModuleState.swift', import.meta.url), 'utf8');
const moduleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);
const sessionSource = readFileSync(
  new URL('rust/ssh-core/src/session.rs', import.meta.url),
  'utf8'
);
const toolchain = swiftToolchain();

function skipTrivia(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      const newline = source.indexOf('\n', index + 2);
      index = newline === -1 ? source.length : newline + 1;
    } else if (source.startsWith('/*', index)) {
      let depth = 1;
      index += 2;
      while (index < source.length && depth > 0) {
        if (source.startsWith('/*', index)) {
          depth += 1;
          index += 2;
        } else if (source.startsWith('*/', index)) {
          depth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
    } else {
      break;
    }
  }
  return index;
}

function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  let index = openIndex;
  while (index < source.length) {
    const char = source[index];
    if (char === '/' && source[index + 1] === '/') {
      const newline = source.indexOf('\n', index + 2);
      index = newline === -1 ? source.length : newline + 1;
    } else if (char === '/' && source[index + 1] === '*') {
      let commentDepth = 1;
      index += 2;
      while (index < source.length && commentDepth > 0) {
        if (source.startsWith('/*', index)) {
          commentDepth += 1;
          index += 2;
        } else if (source.startsWith('*/', index)) {
          commentDepth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
    } else if (char === '"') {
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2;
        } else if (source[index] === '"') {
          break;
        } else {
          index += 1;
        }
      }
      index += 1;
    } else {
      if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
        if (depth === 0) {
          return index;
        }
      }
      index += 1;
    }
  }
  throw new Error('Swift block has unbalanced braces');
}

function blockAfter(source: string, marker: string): string {
  const markerIndex = source.indexOf(marker);
  if (markerIndex === -1) {
    throw new Error(`Swift source is missing ${marker}`);
  }
  const openIndex = skipTrivia(source, markerIndex + marker.length);
  const braceIndex = source.indexOf('{', openIndex);
  if (braceIndex === -1) {
    throw new Error(`Swift declaration ${marker} has no body`);
  }
  const closeIndex = findClosingBrace(source, braceIndex);
  return source.slice(braceIndex + 1, closeIndex);
}

function runSwiftTeardownChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-teardown-'));
  const binary = join(directory, 'ssh-teardown-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/SshSupport.swift', import.meta.url)),
      fileURLToPath(new URL('ios/SshModuleState.swift', import.meta.url)),
      fileURLToPath(new URL('tests/SshTeardownTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const onceGateBody = blockAfter(supportSource, 'final class OnceGate<Value>');
const runBoundedBody = blockAfter(supportSource, 'func runBounded<Value: Sendable>(');
const boundedTeardownBody = blockAfter(supportSource, 'func boundedTeardown(');
const detachTeardownBody = blockAfter(supportSource, 'func detachTeardown(');
const releasedShutDownBody = blockAfter(stateSource, 'func shutDown(timeoutNanoseconds: UInt64');
const releasedTearDownBody = blockAfter(stateSource, 'func tearDown(timeoutNanoseconds: UInt64');
const disconnectBody = blockAfter(
  moduleSource,
  'private func disconnectSession(_ sessionId: String) async throws'
);
const runBoundedTeardownBody = blockAfter(moduleSource, 'private func runBoundedTeardown(');
const closeSftpBody = blockAfter(moduleSource, 'AsyncFunction("closeSftp")');
const stopForwardBody = blockAfter(moduleSource, 'AsyncFunction("stopForward")');
const openSftpBody = blockAfter(moduleSource, 'AsyncFunction("openSftp")');
const openSftpRaceBody = blockAfter(
  openSftpBody,
  'guard self.state.session(sessionId) != nil else'
);
const startForwardBody = blockAfter(moduleSource, 'private func startForward(');
const startForwardRaceBody = blockAfter(
  startForwardBody,
  'guard state.session(sessionId) != nil else'
);

describe('iOS SSH teardown deadline', () => {
  it('bounds session teardown and disconnect with the shared deadline', () => {
    expect(disconnectBody).toContain(
      'release.tearDown(timeoutNanoseconds: SshTeardown.timeoutNanoseconds)'
    );
    expect(disconnectBody).toContain('translateError(error)');
    expect(disconnectBody).not.toMatch(/await\s+release\.shutDown\(\s*\)/);
    expect(disconnectBody).not.toMatch(
      /translateAsync\s*\{\s*try\s+await\s+release\.session\.disconnect\(\)/
    );
    expect(disconnectBody).not.toMatch(/await\s+release\.session\.disconnect\(\)/);
    expect(releasedTearDownBody).toContain('defer { session.abort() }');
    expect(releasedTearDownBody).toContain(
      'await shutDown(timeoutNanoseconds: timeoutNanoseconds)'
    );
    expect(releasedTearDownBody.match(/boundedTeardown\(/g) ?? []).toHaveLength(1);
    expect(releasedTearDownBody).toMatch(
      /boundedTeardown\(timeoutNanoseconds:[^)]*\)\s*\{[^}]*try await self\.session\.disconnect\(\)/
    );
    expect(releasedTearDownBody).not.toContain('translateAsync');
    expect(runBoundedTeardownBody).toContain(
      'boundedTeardown(timeoutNanoseconds: SshTeardown.timeoutNanoseconds'
    );
    expect(runBoundedTeardownBody).toContain('translateError(error)');
    expect(boundedTeardownBody).toContain('runBounded(timeoutNanoseconds: timeoutNanoseconds');
    expect(boundedTeardownBody).toContain('.timedOut');
    expect(boundedTeardownBody).toContain('throw error');
  });

  it('aborts the native transport after graceful teardown settles or stalls', () => {
    expect(sessionSource).toMatch(/pub fn abort\(&self\)/);
    expect(sessionSource).toContain('self.gate.abort()');
    expect(sessionSource).toContain('std::mem::take(&mut *wakers)');
    expect(releasedTearDownBody).toContain('session.abort()');
  });

  it('bounds closeSftp and stopForward teardown calls', () => {
    expect(closeSftpBody).toMatch(
      /runBoundedTeardown\s*\{\s*try\s+await\s+client\.shutdown\(\)\s*\}/
    );
    expect(closeSftpBody).not.toContain('translateAsync');
    expect(stopForwardBody).toMatch(
      /runBoundedTeardown\s*\{\s*try\s+await\s+entry\.handle\.stop\(\)\s*\}/
    );
    expect(stopForwardBody).not.toContain('translateAsync');
  });

  it('detaches cleanup for disconnect races during openSftp and startForward', () => {
    expect(openSftpRaceBody).toContain('detachTeardown');
    expect(openSftpRaceBody).toContain('client.shutdown()');
    expect(startForwardRaceBody).toContain('detachTeardown');
    expect(startForwardRaceBody).toContain('handle.stop()');
  });

  it('launches SFTP and forward teardown concurrently behind one deadline', () => {
    expect(releasedShutDownBody).toMatch(/sftps\.map\s*\{/);
    expect(releasedShutDownBody).toMatch(/forwards\.map\s*\{/);
    expect(releasedShutDownBody).toContain('client.shutdown()');
    expect(releasedShutDownBody).toContain('entry.handle.stop()');
    expect(releasedShutDownBody).toContain('OnceGate<Void>()');
    expect(releasedShutDownBody).toMatch(
      /let timer = Task\.detached \{\s*try\? await Task<Never,\s*Never>\.sleep\(nanoseconds:\s*timeoutNanoseconds\)/
    );
    expect(releasedShutDownBody).toContain('timer.cancel()');
    expect(releasedShutDownBody.match(/Task\.detached\s*\{/g)?.length).toBeGreaterThanOrEqual(2);
    expect(releasedShutDownBody).not.toContain('withTaskGroup');
    expect(detachTeardownBody).toContain('Task.detached');
  });

  it('races teardown against a one-shot gate instead of a task group', () => {
    expect(onceGateBody).toContain('withCheckedContinuation');
    expect(onceGateBody).toContain('case resolved(Value)');
    expect(runBoundedBody).toContain('OnceGate<BoundedResult<Value>>()');
    expect(runBoundedBody).toContain('Task.detached');
    expect(runBoundedBody).toContain('.timedOut');
    expect(supportSource).not.toContain('withTaskGroup');
    expect(stateSource).not.toContain('withTaskGroup');
    expect(moduleSource).not.toContain('withTaskGroup');
  });

  it.skipIf(toolchain === undefined)(
    'executes the native iOS SSH teardown and disconnect checks',
    () => {
      if (toolchain === undefined) {
        throw new Error('Swift toolchain is unavailable');
      }
      runSwiftTeardownChecks(toolchain);
    }
  );
});
