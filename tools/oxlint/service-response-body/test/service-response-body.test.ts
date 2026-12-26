import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { Context, CreateOnceRule, ESTree } from '@oxlint/plugins';

import { noUnboundedBodyReadRule } from '../rules/no-unbounded-body-read.ts';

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

test('reports every unbounded body read on fetch responses and their clones', async () => {
  const fixture = 'invalid.ts';
  const source = readFileSync(path.join(fixtureDirectory, fixture), 'utf8');
  const lines = source.split('\n');
  const expected = lines.flatMap((line, index) =>
    line.includes('// reported') ? [index + 1] : []
  );
  const { exitCode, stdout } = await runOxlint(fixture);
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.ok(
    report.diagnostics.every(
      diagnostic =>
        diagnostic.code === 'service-response-body(no-unbounded-body-read)' &&
        diagnostic.message.includes('readBoundedJsonBody')
    )
  );
  assert.deepEqual(
    report.diagnostics
      .map(diagnostic => source.slice(0, diagnostic.labels[0]?.span.offset).split('\n').length)
      .sort((left, right) => left - right),
    expected
  );
  assert.equal(expected.length, 26);
  assert.equal(exitCode, 1);
});

test('accepts bounded readers, response factories, and non-body members', async () => {
  const { exitCode, stdout } = await runOxlint('valid.ts');
  const report = JSON.parse(stdout) as OxlintOutput;

  assert.deepEqual(report.diagnostics, []);
  assert.equal(exitCode, 0);
});

test('clears file-scoped assignment state when a new program starts', () => {
  const sharedVariable = {
    defs: [{ type: 'Variable', node: { type: 'VariableDeclarator', init: null } }],
  };
  const scope = { set: new Map([['response', sharedVariable]]), upper: null };
  const reports: { messageId: string }[] = [];
  const context = {
    sourceCode: { getScope: () => scope },
    report: (diagnostic: { messageId: string }) => reports.push(diagnostic),
  } as unknown as Context;
  const visitor = (noUnboundedBodyReadRule as CreateOnceRule).createOnce(context);
  const program = {} as ESTree.Program;

  const makeBodyRead = () => {
    const object = { type: 'Identifier', name: 'response', parent: null };
    const member = {
      type: 'MemberExpression',
      object,
      property: { type: 'Identifier', name: 'json' },
      computed: false,
      optional: false,
      parent: null,
    };
    const call = {
      type: 'CallExpression',
      callee: member,
      arguments: [],
      optional: false,
      parent: null,
    };
    object.parent = member;
    member.parent = call;
    return member as unknown as ESTree.MemberExpression;
  };

  const left = { type: 'Identifier', name: 'response' };
  const assignment = {
    type: 'AssignmentExpression',
    operator: '=',
    left,
    right: { type: 'CallExpression', callee: { type: 'Identifier', name: 'fetch' } },
  } as unknown as ESTree.AssignmentExpression;

  visitor.Program?.(program);
  visitor.AssignmentExpression?.(assignment);
  visitor.MemberExpression?.(makeBodyRead());
  visitor['Program:exit']?.(program);
  assert.equal(reports.length, 1);

  visitor.Program?.(program);
  visitor.MemberExpression?.(makeBodyRead());
  visitor['Program:exit']?.(program);
  assert.equal(reports.length, 1);
});
