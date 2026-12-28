import { parseSync } from 'oxc-parser';

import { topLevelTestNames } from '../ci-wiring-suites.mjs';

const REGISTRARS = new Set(['test', 'it', 'describe', 'suite']);
const MODIFIERS = new Set(['skip', 'only', 'todo', ...REGISTRARS]);

const propertyName = node =>
  node.computed ? (node.property.value ?? null) : (node.property.name ?? null);

function* walk(node, parent = null) {
  if (Array.isArray(node)) {
    for (const child of node) yield* walk(child, parent);
  } else if (typeof node?.type === 'string') {
    yield [node, parent];
    for (const [key, child] of Object.entries(node)) {
      if (key !== 'parent' && child && typeof child === 'object') yield* walk(child, node);
    }
  }
}

// A part of a split suite selects tests by exact name, and the last part skips
// those names at every depth. That is only safe when every test name in the file
// is readable from the source: a computed subtest name that equals a top-level
// name would be skipped in the one part that runs its parent. Returns one
// `file:line: reason` per violation.
export function splitSuiteProblems(file, source) {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) return [`${file}: cannot parse: ${errors[0].message}`];
  const problems = [];
  const report = (node, reason) => {
    const line = source.slice(0, node.start).split('\n').length;
    problems.push(`${file}:${line}: ${reason}`);
  };
  const literalTitle = call => {
    const title = call.arguments[0];
    if (title?.type !== 'Literal' || typeof title.value !== 'string') {
      report(call, 'the test title must be one string literal');
      return null;
    }
    if (title.raw.includes('\\')) {
      report(call, 'the test title must not use a backslash escape');
      return null;
    }
    return title.value;
  };

  const topLevelCalls = new Set(
    program.body
      .filter(statement => statement.type === 'ExpressionStatement')
      .map(({ expression }) =>
        expression.type === 'AwaitExpression' ? expression.argument : expression
      )
  );
  const topLevelNames = [];
  const subtests = [];
  for (const [node, parent] of walk(program)) {
    if (node.type === 'ImportDeclaration' && node.source.value === 'node:test') {
      for (const { type, imported, local } of node.specifiers) {
        const name = type === 'ImportDefaultSpecifier' ? 'test' : imported?.name;
        if (type === 'ImportNamespaceSpecifier' || (REGISTRARS.has(name) && local.name !== name)) {
          report(node, 'import the test functions under their own names');
        }
      }
    } else if (node.type === 'ObjectPattern') {
      if (node.properties.some(property => REGISTRARS.has(property.key?.name))) {
        report(node, 'do not take a test function out of the test context');
      }
    } else if (node.type === 'MemberExpression' && REGISTRARS.has(propertyName(node))) {
      if (parent?.type !== 'CallExpression' || parent.callee !== node) {
        report(node, 'call a test function directly');
      }
    } else if (node.type === 'CallExpression') {
      const { callee } = node;
      if (callee.type === 'Identifier' && REGISTRARS.has(callee.name)) {
        if (callee.name !== 'test' || !topLevelCalls.has(node)) {
          report(node, 'register tests with a top-level test() call');
          continue;
        }
        const title = literalTitle(node);
        if (title === null) continue;
        if (topLevelNames.includes(title)) report(node, `duplicate test title: ${title}`);
        topLevelNames.push(title);
      } else if (callee.type === 'MemberExpression') {
        const name = propertyName(callee);
        if (callee.object.type === 'Identifier' && REGISTRARS.has(callee.object.name)) {
          if (MODIFIERS.has(name)) report(node, 'register tests with a plain test() call');
        } else if (REGISTRARS.has(name)) {
          // Only a literal such as `/a/.test(text)` is certainly not a test context.
          if (callee.object.type === 'Literal' && callee.object.regex) continue;
          if (node.arguments.length < 2) {
            report(node, 'give the subtest a title; for a regular expression use text.match()');
            continue;
          }
          const title = literalTitle(node);
          if (title !== null) subtests.push([node, title]);
        }
      }
    }
  }
  for (const [node, title] of subtests) {
    if (topLevelNames.includes(title)) {
      report(node, `the subtest title equals a top-level test title: ${title}`);
    }
  }
  const scanned = topLevelTestNames(source);
  if (problems.length === 0 && JSON.stringify(scanned) !== JSON.stringify(topLevelNames)) {
    problems.push(`${file}: the shard planner does not read the same titles as the parser`);
  }
  return problems;
}
