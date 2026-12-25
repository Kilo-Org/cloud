/* eslint-disable import/no-nodejs-modules -- the compile check shells out to the Swift toolchain, which only a Node test can do */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const moduleSource = readFileSync(
  new URL('ios/ReactNativeSshModule.swift', import.meta.url),
  'utf8'
);
const stateSource = readFileSync(new URL('ios/SshModuleState.swift', import.meta.url), 'utf8');
const toolchain = swiftToolchain();

function bodyOf(source: string, declaration: string): string {
  const start = source.indexOf(declaration);
  if (start === -1) {
    throw new Error(`missing declaration: ${declaration}`);
  }
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  throw new Error(`unterminated declaration: ${declaration}`);
}

function awaitedReleaseCalls(body: string): string[] {
  return [...body.matchAll(/await\s+release\.(\w+)/g)].map(match => match[1] ?? '');
}

it('disconnectSession starts remote teardown without awaiting it before disconnecting', () => {
  const body = bodyOf(moduleSource, 'private func disconnectSession(');
  const disconnectAt = body.indexOf('release.session.disconnect()');
  expect(disconnectAt).toBeGreaterThan(-1);
  const beforeDisconnect = body.slice(0, disconnectAt);

  expect(awaitedReleaseCalls(beforeDisconnect)).toEqual(['stopLocalForwards']);
  expect(beforeDisconnect).toContain('release.shutDownRemoteResources()');
  expect(beforeDisconnect.indexOf('release.shutDownRemoteResources()')).toBeLessThan(
    beforeDisconnect.indexOf('await release.stopLocalForwards()')
  );
});

it('releaseDisconnectedSession does not let remote teardown block local listener cleanup', () => {
  const body = bodyOf(moduleSource, 'private func releaseDisconnectedSession(');

  expect(awaitedReleaseCalls(body)).toEqual(['stopLocalForwards']);
  expect(body).toMatch(/Task\s*\{\s*await\s+release\.stopLocalForwards\(\)\s*\}/);
  expect(body).not.toMatch(/await\s+release\.shutDown/);
});

it('ReleasedSession stops remote resources in independent tasks and local forwards concurrently', () => {
  const remoteBody = bodyOf(stateSource, 'func shutDownRemoteResources()');
  expect(remoteBody).toMatch(
    /for\s+client\s+in\s+sftps\s*\{\s*Task\s*\{\s*_ = try\?\s+await\s+client\.shutdown\(\)\s*\}/
  );
  expect(remoteBody).toMatch(
    /for\s+entry\s+in\s+forwards\s+where\s+entry\.direction\s*!=\s*"local"\s*\{\s*Task\s*\{\s*_ = try\?\s+await\s+entry\.handle\.stop\(\)\s*\}/
  );

  const localBody = bodyOf(stateSource, 'func stopLocalForwards()');
  expect(localBody).toContain('$0.direction == "local"');
  expect(localBody).toContain('withTaskGroup');
  expect(localBody).toMatch(
    /group\.addTask\s*\{\s*_ = try\?\s+await\s+entry\.handle\.stop\(\)\s*\}/
  );
  expect(stateSource).not.toMatch(/func shutDown\(\)/);
});

function runSwiftReleasedSessionChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'released-session-'));
  const binary = join(directory, 'released-session-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/SshModuleState.swift', import.meta.url)),
      fileURLToPath(new URL('tests/ReleasedSessionTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain(
      'ReleasedSession: all checks passed'
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Register the compiler-backed teardown checks only when a usable Swift
// toolchain is present; the source checks above run on every host.
if (toolchain !== undefined) {
  it('executes the native ReleasedSession teardown checks', () => {
    runSwiftReleasedSessionChecks(toolchain);
  });
}
