import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const quasi = member.property.quasis[0];
    if (quasi === undefined) return null;
    const cooked = quasi.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function isGlobalProcess(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  if (isGlobalIdentifier(sourceCode, expression, 'process')) return true;
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression') return false;
  if (memberPropertyName(target) !== 'process') return false;
  return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
}

function isProcessExitCall(sourceCode: SourceCode, call: ESTree.CallExpression): boolean {
  const callee = unwrap(call.callee);
  if (callee.type !== 'MemberExpression') return false;
  if (memberPropertyName(callee) !== 'exit') return false;
  return isGlobalProcess(sourceCode, callee.object as ESTree.Expression);
}

function exportedName(specifier: ESTree.ExportSpecifier): string | null {
  const exported = specifier.exported as ESTree.Identifier | ESTree.Literal;
  if (exported.type === 'Identifier') return exported.name;
  return typeof exported.value === 'string' ? exported.value : null;
}

function declarationExportsRun(node: ESTree.ExportNamedDeclaration): boolean {
  if ((node as unknown as { exportKind?: string }).exportKind === 'type') return false;
  const declaration = node.declaration;
  if (declaration !== null && declaration !== undefined) {
    if (declaration.type === 'FunctionDeclaration') {
      return declaration.id?.name === 'run';
    }
    if (declaration.type === 'VariableDeclaration') {
      return declaration.declarations.some(
        declarator => declarator.id.type === 'Identifier' && declarator.id.name === 'run'
      );
    }
    return false;
  }
  return node.specifiers.some(
    specifier =>
      specifier.type === 'ExportSpecifier' &&
      (specifier as unknown as { exportKind?: string }).exportKind !== 'type' &&
      exportedName(specifier) === 'run'
  );
}

/**
 * Forbid direct `process.exit()` calls in script modules that export `run`. The script runner
 * closes database connections and sets `process.exitCode` so asynchronous piped stdout flushes;
 * `run` resolves `undefined` (exit 0), resolves `{ exitCode }` (exit 0-255), or throws (exit 1).
 */
export const noScriptProcessExitRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid process.exit() in script modules that export run; return undefined, return a ScriptOutcome { exitCode }, or throw so the runner closes connections and flushes stdout before exiting.',
    },
    messages: {
      noScriptProcessExit:
        'Script modules that export run must not call process.exit(); return undefined (exit 0), return { exitCode } (exit 0-255), or throw (exit 1) so the script runner can close connections and flush piped stdout before exiting.',
    },
  },
  createOnce(context) {
    let moduleExportsRun = false;
    let exitCalls: ESTree.CallExpression[] = [];

    return {
      Program() {
        moduleExportsRun = false;
        exitCalls = [];
      },
      ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
        if (moduleExportsRun || !declarationExportsRun(node)) return;
        moduleExportsRun = true;
      },
      CallExpression(node: ESTree.CallExpression) {
        if (!isProcessExitCall(context.sourceCode, node)) return;
        exitCalls.push(node);
      },
      'Program:exit'() {
        if (moduleExportsRun) {
          for (const node of exitCalls) {
            context.report({ node, messageId: 'noScriptProcessExit' });
          }
        }
        exitCalls = [];
      },
    };
  },
});
