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
const registrySource = readFileSync(
  new URL('ios/Terminal/TerminalSourceRegistry.swift', import.meta.url),
  'utf8'
);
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

function topLevelAwaitReleaseCalls(body: string): string[] {
  const calls: string[] = [];
  let depth = 0;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === '{') {
      depth += 1;
    }
    if (character === '}') {
      depth -= 1;
    }
    if (depth === 0 && character === 'a') {
      const match = /^await\s+release\.(\w+)\(\)/.exec(body.slice(index));
      if (match !== null) {
        calls.push(match[1] ?? '');
        index += match[0].length - 1;
      }
    }
  }
  return calls;
}

it('disconnectSession starts remote teardown without awaiting it before disconnecting', () => {
  const body = bodyOf(moduleSource, 'private func disconnectSession(');
  const disconnectAt = body.indexOf('release.session.disconnect()');
  expect(disconnectAt).toBeGreaterThan(-1);
  const beforeDisconnect = body.slice(0, disconnectAt);

  expect(topLevelAwaitReleaseCalls(beforeDisconnect)).toEqual(['stopLocalForwards']);
  expect(beforeDisconnect).toContain('release.shutDownRemoteResources()');
  expect(beforeDisconnect.indexOf('release.shutDownRemoteResources()')).toBeLessThan(
    beforeDisconnect.indexOf('await release.stopLocalForwards()')
  );
  expect(beforeDisconnect).not.toMatch(/Task\s*\{[^}]*await\s+release\.stopLocalForwards/);
});

it('releaseDisconnectedSession does not let remote teardown block local listener cleanup', () => {
  const body = bodyOf(moduleSource, 'private func releaseDisconnectedSession(');

  expect(topLevelAwaitReleaseCalls(body)).toEqual([]);
  expect(body).toMatch(
    /release\.shutDownRemoteResources\(\)\s*\n\s*Task\s*\{\s*await\s+release\.stopLocalForwards\(\)\s*\}/
  );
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
  expect(localBody).toMatch(/for\s+entry\s+in\s+local\s*\{/);
  expect(localBody).not.toMatch(/for\s+entry\s+in\s+forwards\b/);
  expect(localBody).toMatch(
    /for\s+entry\s+in\s+local\s*\{\s*group\.addTask\s*\{\s*_ = try\?\s+await\s+entry\.handle\.stop\(\)\s*\}\s*\}/
  );
  expect(stateSource).not.toMatch(/func shutDown\(\)/);
});

it('SshModuleState rejects shells for missing sessions and removes them on release', () => {
  const storeBody = bodyOf(stateSource, 'func store(shell:');
  expect(storeBody).toMatch(/sessions\[sessionId\]\s*!=\s*nil/);
  expect(storeBody).toContain('return false');
  expect(storeBody).toContain('shells[id] = shell');

  const releaseBody = bodyOf(stateSource, 'func releaseSession(');
  expect(releaseBody).toMatch(/shells\.removeValue\(forKey:\s*\$0\.id\)/);
  expect(releaseBody).toContain('TerminalSourceRegistry.shared.shellsChanged()');

  const exclusiveBody = bodyOf(moduleSource, 'private func openShell(');
  expect(exclusiveBody).toMatch(
    /guard\s+state\.store\(shell:\s*source,\s*id:\s*shellId,\s*sessionId:\s*sessionId\)/
  );
  expect(exclusiveBody).toContain('source.close()');
  expect(exclusiveBody).not.toContain('TerminalSourceRegistry.shared.register');
});

it('TerminalSourceRegistry resolves shells through the installed owner lookup', () => {
  expect(registrySource).toContain('shellLookup');
  expect(registrySource).toMatch(/func\s+installShellLookup/);
  expect(registrySource).toMatch(/func\s+shellsChanged/);
  const findBody = bodyOf(registrySource, 'func find(');
  expect(findBody).toContain('lookup?(sourceId)');
  expect(findBody).not.toContain('sources[sourceId] =');
});

function runSwiftReleasedSessionChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'released-session-'));
  const binary = join(directory, 'released-session-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/Terminal/TerminalByteSource.swift', import.meta.url)),
      fileURLToPath(new URL('ios/Terminal/TerminalSourceRegistry.swift', import.meta.url)),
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
