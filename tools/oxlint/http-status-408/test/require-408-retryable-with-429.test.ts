import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ESTree } from '@oxlint/plugins';

import { require408RetryableWith429Rule } from '../rules/require-408-retryable-with-429.ts';

const fixtureDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const oxlintBinary = path.join(
  fixtureDirectory,
  '..',
  '..',
  '..',
  '..',
  'node_modules',
  '.bin',
  'oxlint'
);

type OxlintOutput = {
  readonly diagnostics: readonly {
    readonly code: string;
    readonly message: string;
    readonly labels: readonly { readonly span: { readonly offset: number } }[];
  }[];
};

const runOxlint = (fixture: string) => {
  const { promise, resolve } = Promise.withResolvers<{
    exitCode: number | undefined;
    stdout: string;
  }>();
  execFile(
    oxlintBinary,
    ['--config', 'oxlintrc.json', '--format', 'json', fixture],
    { cwd: fixtureDirectory },
    (error, stdout) => {
      resolve({
        exitCode: error === null ? 0 : typeof error.code === 'number' ? error.code : undefined,
        stdout,
      });
    }
  );
  return promise;
};

test('reports 4xx classifiers that exclude 429 without excluding 408', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.endsWith('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'http-status-408(require-408-retryable-with-429)' &&
        diagnostic.message.includes('408') &&
        diagnostic.message.includes('429')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 16);
  assert.equal(exitCode, 1);
});

test('accepts classifiers that exclude 408, unrelated checks, and mismatched operands', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

type SyntheticExpression = {
  readonly type: string;
  readonly [key: string]: unknown;
};

const identifier = (name: string): SyntheticExpression => ({ type: 'Identifier', name });
const literal = (value: number): SyntheticExpression => ({ type: 'Literal', value });
const binaryExpression = (
  operator: string,
  left: SyntheticExpression,
  right: SyntheticExpression
): SyntheticExpression => ({ type: 'BinaryExpression', operator, left, right });
const logicalExpression = (
  operator: string,
  left: SyntheticExpression,
  right: SyntheticExpression
): SyntheticExpression => ({ type: 'LogicalExpression', operator, left, right });
const transparentWrapper = (
  type: string,
  expression: SyntheticExpression
): SyntheticExpression => ({ type, expression });

const expressionText = (node: SyntheticExpression): string => {
  if (node.type === 'Identifier') return String(node.name);
  if (typeof node.expression === 'object' && node.expression !== null) {
    return expressionText(node.expression as SyntheticExpression);
  }
  return '';
};

const runRuleOnLogicalExpression = (
  reports: SyntheticExpression[],
  node: SyntheticExpression
): void => {
  const visitor = require408RetryableWith429Rule.createOnce({
    sourceCode: {
      getText: (expression: SyntheticExpression) => expressionText(expression),
    },
    report: (descriptor: { node: SyntheticExpression }) => {
      reports.push(descriptor.node);
    },
  } as unknown as Parameters<typeof require408RetryableWith429Rule.createOnce>[0]) as {
    readonly LogicalExpression: (node: ESTree.LogicalExpression) => void;
  };
  visitor.LogicalExpression(node as unknown as ESTree.LogicalExpression);
};

test('unwraps parenthesized and transparently wrapped operands', () => {
  const wrapperTypes = [
    'ParenthesizedExpression',
    'ChainExpression',
    'TSAsExpression',
    'TSTypeAssertion',
    'TSNonNullExpression',
    'TSSatisfiesExpression',
  ];
  for (const wrapperType of wrapperTypes) {
    const status = transparentWrapper(wrapperType, identifier('status'));
    const expression = logicalExpression(
      '&&',
      transparentWrapper(wrapperType, binaryExpression('<', status, literal(500))),
      transparentWrapper(wrapperType, binaryExpression('!==', status, literal(429)))
    );
    const reports: SyntheticExpression[] = [];
    runRuleOnLogicalExpression(reports, expression);
    assert.equal(reports.length, 1, `expected one report for ${wrapperType}`);
  }
});

test('ignores nested conjunctive groups wrapped in transparent nodes', () => {
  const wrapperTypes = [
    'ParenthesizedExpression',
    'ChainExpression',
    'TSAsExpression',
    'TSTypeAssertion',
    'TSNonNullExpression',
    'TSSatisfiesExpression',
  ];
  for (const wrapperType of wrapperTypes) {
    const inner = logicalExpression(
      '&&',
      binaryExpression('<', identifier('status'), literal(500)),
      binaryExpression('!==', identifier('status'), literal(429))
    );
    const wrapper = transparentWrapper(wrapperType, inner);
    const outer = logicalExpression('&&', wrapper, identifier('enabled'));
    (inner as { parent?: SyntheticExpression }).parent = wrapper;
    (wrapper as { parent?: SyntheticExpression }).parent = outer;

    const reports: SyntheticExpression[] = [];
    runRuleOnLogicalExpression(reports, outer);
    runRuleOnLogicalExpression(reports, inner);
    assert.equal(reports.length, 1, `expected one report for ${wrapperType}`);
  }
});

test('matches parenthesized operands and nested conjunctive groups', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'http-status-408-'));
  try {
    const invalidFile = path.join(directory, 'invalid.ts');
    writeFileSync(
      invalidFile,
      [
        'export function parenthesizedOperands(status: number) {',
        '  return (status >= 400) && (status < 500) && (status !== 429);',
        '}',
        '',
      ].join('\n')
    );
    const validFile = path.join(directory, 'valid.ts');
    writeFileSync(
      validFile,
      [
        'export function excludes408InNestedGroup(status: number) {',
        '  return status !== 408 && (status < 500 && status !== 429);',
        '}',
        '',
      ].join('\n')
    );

    const invalidResult = await runOxlint(invalidFile);
    const invalidReport = JSON.parse(invalidResult.stdout) as OxlintOutput;
    assert.equal(invalidResult.exitCode, 1);
    assert.equal(invalidReport.diagnostics.length, 1);
    assert.equal(
      invalidReport.diagnostics[0]?.code,
      'http-status-408(require-408-retryable-with-429)'
    );

    const validResult = await runOxlint(validFile);
    const validReport = JSON.parse(validResult.stdout) as OxlintOutput;
    assert.deepEqual(validReport.diagnostics, []);
    assert.equal(validResult.exitCode, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
