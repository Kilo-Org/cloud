import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { NATIVE_TOOL_SCHEMA_LIMITS } from '../../src/lib/chat/native-tool-schema-bounds';
import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const moduleSource = readFileSync(
  new URL('ios/KiloAppleModelModule.swift', import.meta.url),
  'utf8'
);

const normalizedModuleSource = moduleSource.replaceAll(/\s+/g, ' ').replaceAll(/\s*\.\s*/g, '.');

const requestIdentityContract = JSON.parse(
  readFileSync(new URL('request-identity-contract.json', import.meta.url), 'utf8')
) as {
  readonly constants: { offset: number; prime: number; alt: number; mix: number };
  readonly vectors: readonly { readonly name: string; readonly identity: string }[];
};

// Every budget marker below must sit inside the function that owns it, so a
// marker cannot pass because a different function happens to use the same API.
// No marker is meant to hold anywhere in the module. A missing function fails
// the case here instead of matching an empty slice.
function swiftFunctionSource(name: string): string {
  const anchor = `func ${name}(`;
  const start = normalizedModuleSource.indexOf(anchor);
  if (start === -1) {
    throw new Error(`module has no func ${name}(`);
  }
  const end = normalizedModuleSource.indexOf('func ', start + anchor.length);
  return normalizedModuleSource.slice(start, end === -1 ? normalizedModuleSource.length : end);
}

const toolchain = swiftToolchain();

type SwiftCheck = {
  readonly prefix: string;
  readonly binaryName: string;
  readonly sources: readonly string[];
  readonly args?: readonly string[];
};

function runSwiftChecks(
  [command, ...compilerArgs]: SwiftToolchain,
  { prefix, binaryName, sources, args = [] }: SwiftCheck
): void {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const binary = join(directory, binaryName);
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      ...sources.map(source => fileURLToPath(new URL(source, import.meta.url))),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, [...args], { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it('uses the counted transcript budget for generation and reported truncation', () => {
  const responseLimitSource = swiftFunctionSource('responseLimit');
  expect(responseLimitSource).toContain('model.tokenCount(for:');
  expect(responseLimitSource).toContain('AppleModelBudget.responseLimit');
  expect(responseLimitSource).toContain('reason: "context_window_exceeded"');
  expect(responseLimitSource).toContain('AppleModelCountedInput');
  expect(responseLimitSource).toContain('entries.map');

  const availabilitySource = swiftFunctionSource('availability');
  expect(availabilitySource).toContain('AppleModelBudget.outputCeiling');
  expect(availabilitySource).toContain('"accounting": true');

  const inferSource = swiftFunctionSource('infer');
  expect(inferSource).toContain('options.maximumResponseTokens');
  expect(inferSource).toContain('usageSource == "reported"');
  expect(inferSource).toContain('outputTokens >= responseLimit');
  expect(inferSource).toContain('completion.stop = "maxTokens"');
  expect(inferSource).toContain('AppleModelStreamDelta.appendOnlyDelta');
  expect(inferSource).toContain('emitDelta(delta, id: request.id, emit: emit)');
  expect(inferSource).not.toContain('"kind": "delta"');
  expect(inferSource).toContain('flushPendingDelta(id: request.id, emit: emit)');
  expect(inferSource).toContain('responseLimit.counted');
  expect(inferSource).toContain('inputTokens(model: model, counted: counted, consumed: consumed)');
  const inferDefer = /defer \{[^}]*\}/.exec(inferSource)?.[0] ?? '';
  expect(inferDefer).toContain('cancelPendingDelta()');
  expect(inferDefer).toContain('abandonRound(token)');
  expect(inferDefer).toContain('retry = AppleModelRetry()');
  expect(inferDefer).toContain('toolCallCache.reset()');
  expect(inferDefer).toContain('accounting = nil');

  const answerSource = swiftFunctionSource('answer');
  expect(answerSource).toContain('open.index.claim(name: name, arguments: arguments)');
  expect(answerSource).toContain('newestCalls(in: reference)');
  expect(answerSource).toContain('flushPendingDelta(id: current.id, emit: current.emit)');
  expect(answerSource).toContain('toolRoundAccounting(reference: reference)');
  expect(answerSource).toContain('event["inputTokens"] = reported.tokens');
  expect(answerSource).toContain('event["inputKey"] = reported.key');
  expect(answerSource.indexOf('flushPendingDelta')).toBeLessThan(
    answerSource.indexOf('latest.emit(event)')
  );
  expect(normalizedModuleSource).toMatch(/@available\(iOS 26\.0, \*\) fileprivate func answer\(/);
  expect(normalizedModuleSource).toMatch(
    /@available\(iOS 26\.0, \*\) private func toolRoundAccounting\(/
  );

  const newestCallsSource = swiftFunctionSource('newestCalls');
  expect(newestCallsSource).toContain('toolCallCache.newest(in: session.transcript');
  expect(normalizedModuleSource).toMatch(/@available\(iOS 26\.0, \*\) private func newestCalls\(/);

  const streamDeltaSource = readFileSync(
    new URL('ios/AppleModelStreamDelta.swift', import.meta.url),
    'utf8'
  );
  expect(streamDeltaSource).toContain('withUTF8');
  expect(streamDeltaSource).toContain('memcmp');
  expect(streamDeltaSource).toContain('struct AppleModelDeltaCoalescer');
  expect(streamDeltaSource).toContain('coalesceIntervalNanoseconds');
  expect(streamDeltaSource).not.toContain('next.utf8.starts(with: output.utf8)');
  expect(streamDeltaSource).not.toContain('next.utf8.dropFirst');

  const budgetSource = readFileSync(new URL('ios/AppleModelBudget.swift', import.meta.url), 'utf8');
  expect(budgetSource).toContain('static func inputPlan(');
  expect(budgetSource).toContain('static func compositionIsExact(');
  expect(budgetSource).toContain('static func requestIdentity(');

  const identityStart = budgetSource.indexOf('static func requestIdentity(');
  const identityEnd = budgetSource.indexOf('static func inputPlan(', identityStart);
  const identitySource = budgetSource.slice(identityStart, identityEnd);
  const normalizedIdentitySource = identitySource.replaceAll(/\s+/g, ' ');
  const { offset, prime, alt, mix } = requestIdentityContract.constants;
  expect(normalizedIdentitySource).toContain(`var low: UInt32 = ${offset}`);
  expect(normalizedIdentitySource).toContain(`var high: UInt32 = ${offset} ^ ${alt}`);
  expect(normalizedIdentitySource).toContain(`&* ${prime}`);
  expect(normalizedIdentitySource).toContain(`&+ ${mix}`);
  const identityFeedStart = identitySource.indexOf('feedString(system)');
  expect(identityFeedStart).toBeGreaterThan(-1);
  expect(
    [
      ...identitySource
        .slice(identityFeedStart)
        .matchAll(/feedString\([^)]+\)|mix\(UInt32\([^)]+\)\)/g),
    ].map(match => match[0])
  ).toEqual([
    'feedString(system)',
    'mix(UInt32(tools.count))',
    'feedString(tool.name)',
    'feedString(tool.description)',
    'feedString(tool.parameters)',
    'mix(UInt32(messages.count))',
    'feedString(message.role)',
    'feedString(message.text)',
    'mix(UInt32(message.images.count))',
    'feedString(image.media)',
    'feedString(image.data)',
    'mix(UInt32(message.calls.count))',
    'feedString(call.id)',
    'feedString(call.name)',
    'feedString(call.arguments)',
    'feedString(message.callId)',
    'feedString(message.name)',
  ]);
  expect(
    requestIdentityContract.vectors.find(vector => vector.name === 'canonical')?.identity
  ).toBe('a2e4cec8fa2ef9a0');

  const inputTokensSource = swiftFunctionSource('inputTokens');
  expect(inputTokensSource).toContain('AppleModelBudget.inputPlan');
  expect(inputTokensSource).toContain('tokenCount(for: Array(consumed[start...]))');
  expect(inputTokensSource).toContain('tokenCount(for: consumed)');
  expect(inputTokensSource).toContain('transcriptCountsCompose');

  const composeSource = swiftFunctionSource('transcriptCountsCompose');
  expect(composeSource).toContain('AppleModelBudget.compositionIsExact');
  expect(composeSource).toContain('tokenCount(for: anchor + appended)');
  expect(normalizedModuleSource).toContain('AppleModelBudget.requestIdentity');
  expect(normalizedModuleSource).toContain('resumedInputKey');

  const toolRoundSource = readFileSync(
    new URL('ios/AppleModelToolRound.swift', import.meta.url),
    'utf8'
  );
  expect(toolRoundSource).toContain('struct AppleModelNewestToolCallCache');
  expect(toolRoundSource).toContain('final class AppleModelToolCallIndex');
  expect(normalizedModuleSource).toContain('deltaFlushTask');
  expect(normalizedModuleSource).toContain('AppleModelDeltaCoalescer');
  expect(normalizedModuleSource).toContain('cancelPendingDelta()');

  const toolsSource = swiftFunctionSource('tools');
  expect(toolsSource).toContain('ToolSchema.decodeBounded');

  const toolSchemaSource = readFileSync(
    new URL('ios/AppleModelToolSchema.swift', import.meta.url),
    'utf8'
  );
  expect(toolSchemaSource).toContain('static let maxRawBytes = 32 * 1024');
  expect(NATIVE_TOOL_SCHEMA_LIMITS.maxRawBytes).toBe(32 * 1024);
  expect(toolSchemaSource).toContain(`static let maxDepth = ${NATIVE_TOOL_SCHEMA_LIMITS.maxDepth}`);
  expect(toolSchemaSource).toContain(`static let maxNodes = ${NATIVE_TOOL_SCHEMA_LIMITS.maxNodes}`);
  expect(toolSchemaSource).toContain(
    `static let maxNameBytes = ${NATIVE_TOOL_SCHEMA_LIMITS.maxNameBytes}`
  );
  expect(toolSchemaSource).toContain(
    `static let maxChoices = ${NATIVE_TOOL_SCHEMA_LIMITS.maxChoices}`
  );
});

// The skip decision and the compiler the body receives come from the one probe
// result, so a host with no usable toolchain skips instead of throwing.
if (toolchain === undefined) {
  it.skip('executes the native budget boundary checks');
  it.skip('executes bounded native recovery checks');
  it.skip('executes bounded native tool schema checks');
} else {
  it('executes the native budget boundary checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'apple-model-budget-',
      binaryName: 'budget-tests',
      sources: ['ios/AppleModelBudget.swift', 'tests/AppleModelBudgetTests.swift'],
      args: [fileURLToPath(new URL('request-identity-contract.json', import.meta.url))],
    });
  });

  it('executes bounded native recovery checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'apple-model-retry-',
      binaryName: 'retry-tests',
      sources: ['ios/AppleModelRetry.swift', 'tests/AppleModelRetryTests.swift'],
    });
  });

  it('executes bounded native tool schema checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'apple-model-tool-schema-',
      binaryName: 'tool-schema-tests',
      sources: ['ios/AppleModelToolSchema.swift', 'tests/AppleModelToolSchemaTests.swift'],
    });
  });

  it('executes native streaming delta checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'apple-model-stream-delta-',
      binaryName: 'stream-delta-tests',
      sources: ['ios/AppleModelStreamDelta.swift', 'tests/AppleModelStreamDeltaTests.swift'],
    });
  });

  it('executes native tool round checks', () => {
    runSwiftChecks(toolchain, {
      prefix: 'apple-model-tool-round-',
      binaryName: 'tool-round-tests',
      sources: ['ios/AppleModelToolRound.swift', 'tests/AppleModelToolRoundTests.swift'],
    });
  });
}
