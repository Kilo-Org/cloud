import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type ComponentDeclaration = {
  readonly node: ESTree.Node;
  readonly name: string;
};

type LexicalScope = {
  readonly parent: LexicalScope | null;
  readonly bindings: Map<string, ComponentDeclaration | null>;
  readonly isFunction: boolean;
};

type PendingJsxReference = {
  readonly name: string;
  readonly scope: LexicalScope;
};

const COMPONENT_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
const COMPONENT_WRAPPERS = new Set(['memo', 'forwardRef']);

function isComponentName(name: string): boolean {
  return COMPONENT_NAME_PATTERN.test(name);
}

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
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
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function getMemberPropertyName(node: ESTree.MemberExpression): string | null {
  if (!node.computed) {
    return node.property.type === 'Identifier' ? node.property.name : null;
  }
  return node.property.type === 'Literal' && typeof node.property.value === 'string'
    ? node.property.value
    : null;
}

function isComponentWrapperCallee(callee: ESTree.Expression): boolean {
  const target = unwrapExpression(callee);
  if (target.type === 'Identifier') {
    return COMPONENT_WRAPPERS.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    const propertyName = getMemberPropertyName(target);
    if (propertyName === null || !COMPONENT_WRAPPERS.has(propertyName)) return false;
    const object = unwrapExpression(target.object);
    return object.type === 'Identifier' && object.name === 'React';
  }
  return false;
}

function isComponentInitializer(initializer: ESTree.Expression | null): boolean {
  if (initializer === null) return false;
  const target = unwrapExpression(initializer);
  if (
    target.type === 'ArrowFunctionExpression' ||
    target.type === 'FunctionExpression' ||
    target.type === 'ClassExpression'
  ) {
    return true;
  }
  if (target.type === 'CallExpression') {
    if (!isComponentWrapperCallee(target.callee as ESTree.Expression)) return false;
    const [argument] = target.arguments;
    if (argument === undefined || argument.type === 'SpreadElement') return false;
    return isComponentInitializer(argument as ESTree.Expression);
  }
  return false;
}

function collectPatternNames(
  pattern: ESTree.ParamPattern | ESTree.Pattern,
  names: Set<string>
): void {
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name);
      return;
    case 'AssignmentPattern':
      collectPatternNames(pattern.left, names);
      return;
    case 'RestElement':
      collectPatternNames(pattern.argument, names);
      return;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element !== null) collectPatternNames(element, names);
      }
      return;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') {
          collectPatternNames(property.argument, names);
        } else if (property.type === 'Property') {
          collectPatternNames(property.value as ESTree.Pattern, names);
        }
      }
      return;
    case 'TSParameterProperty':
      collectPatternNames(pattern.parameter, names);
      return;
    default:
      return;
  }
}

function createFunctionScope(
  parent: LexicalScope | null,
  params: readonly ESTree.ParamPattern[],
  name: string | undefined
): LexicalScope {
  const bindings = new Map<string, ComponentDeclaration | null>();
  const parameterNames = new Set<string>();
  for (const param of params) {
    collectPatternNames(param, parameterNames);
  }
  if (name !== undefined) parameterNames.add(name);
  for (const parameterName of parameterNames) {
    if (isComponentName(parameterName)) bindings.set(parameterName, null);
  }
  return { parent, bindings, isFunction: true };
}

/**
 * Disallow React components defined inside another function's render body and
 * rendered as JSX. Each render creates a new component identity, so React
 * unmounts and remounts the subtree instead of updating it.
 */
export const noNestedComponentRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow PascalCase React component declarations nested inside a function scope when rendered as JSX; hoist them to module scope.',
    },
    messages: {
      noNestedComponent:
        'React component "{{name}}" is defined inside another function and rendered as JSX. Hoist it to module scope so React does not unmount and remount it on every render.',
    },
  },
  createOnce(context) {
    const scopes: LexicalScope[] = [];
    const pendingJsx: PendingJsxReference[] = [];
    const reported = new Set<ESTree.Node>();
    let functionDepth = 0;

    const currentScope = (): LexicalScope | null => scopes[scopes.length - 1] ?? null;

    const pushScope = (isFunction: boolean): LexicalScope => {
      const scope: LexicalScope = {
        parent: currentScope(),
        bindings: new Map(),
        isFunction,
      };
      scopes.push(scope);
      return scope;
    };

    const popScope = (): void => {
      scopes.pop();
    };

    const nearestFunctionScope = (): LexicalScope | null => {
      for (let index = scopes.length - 1; index >= 0; index -= 1) {
        const scope = scopes[index];
        if (scope?.isFunction === true) return scope;
      }
      return null;
    };

    const registerFunction = (
      node: ESTree.FunctionDeclaration | ESTree.FunctionExpression | ESTree.ArrowFunctionExpression,
      name: string | undefined
    ): void => {
      functionDepth += 1;
      const scope = createFunctionScope(currentScope(), node.params, name);
      scopes.push(scope);
    };

    const registerDeclarationShadow = (pattern: ESTree.Pattern, scope: LexicalScope): void => {
      const names = new Set<string>();
      collectPatternNames(pattern, names);
      for (const name of names) {
        if (isComponentName(name)) scope.bindings.set(name, null);
      }
    };

    const resolveDeclaration = (
      name: string,
      scope: LexicalScope | null
    ): ComponentDeclaration | null => {
      let current = scope;
      while (current !== null) {
        if (current.bindings.has(name)) {
          return current.bindings.get(name) ?? null;
        }
        current = current.parent;
      }
      return null;
    };

    return {
      Program() {
        scopes.length = 0;
        pendingJsx.length = 0;
        reported.clear();
        functionDepth = 0;
      },
      FunctionDeclaration(node: ESTree.FunctionDeclaration) {
        const name = node.id?.name;
        if (functionDepth > 0 && name !== undefined && isComponentName(name)) {
          const scope = currentScope();
          if (scope !== null) scope.bindings.set(name, { node, name });
        }
        registerFunction(node, undefined);
      },
      'FunctionDeclaration:exit'() {
        popScope();
        functionDepth -= 1;
      },
      FunctionExpression(node: ESTree.FunctionExpression) {
        registerFunction(node, node.id?.name);
      },
      'FunctionExpression:exit'() {
        popScope();
        functionDepth -= 1;
      },
      ArrowFunctionExpression(node: ESTree.ArrowFunctionExpression) {
        registerFunction(node, undefined);
      },
      'ArrowFunctionExpression:exit'() {
        popScope();
        functionDepth -= 1;
      },
      BlockStatement() {
        pushScope(false);
      },
      'BlockStatement:exit'() {
        popScope();
      },
      CatchClause(node: ESTree.CatchClause) {
        const scope = pushScope(false);
        if (node.param !== null && functionDepth > 0) {
          registerDeclarationShadow(node.param, scope);
        }
      },
      'CatchClause:exit'() {
        popScope();
      },
      ForStatement() {
        pushScope(false);
      },
      'ForStatement:exit'() {
        popScope();
      },
      ForInStatement() {
        pushScope(false);
      },
      'ForInStatement:exit'() {
        popScope();
      },
      ForOfStatement() {
        pushScope(false);
      },
      'ForOfStatement:exit'() {
        popScope();
      },
      SwitchStatement() {
        pushScope(false);
      },
      'SwitchStatement:exit'() {
        popScope();
      },
      VariableDeclaration(node: ESTree.VariableDeclaration) {
        if (functionDepth === 0) return;
        const scope = node.kind === 'var' ? nearestFunctionScope() : currentScope();
        if (scope === null) return;
        for (const declarator of node.declarations) {
          if (declarator.id.type === 'Identifier') {
            const name = declarator.id.name;
            if (isComponentName(name)) {
              if (isComponentInitializer(declarator.init)) {
                scope.bindings.set(name, { node: declarator, name });
              } else {
                scope.bindings.set(name, null);
              }
            }
            continue;
          }
          registerDeclarationShadow(declarator.id, scope);
        }
      },
      ClassDeclaration(node: ESTree.ClassDeclaration) {
        if (functionDepth === 0) return;
        const name = node.id?.name;
        if (name === undefined || !isComponentName(name)) return;
        const scope = currentScope();
        if (scope !== null) scope.bindings.set(name, { node, name });
      },
      ClassExpression(node: ESTree.ClassExpression) {
        const scope = pushScope(false);
        if (node.id !== null && functionDepth > 0 && isComponentName(node.id.name)) {
          scope.bindings.set(node.id.name, null);
        }
      },
      'ClassExpression:exit'() {
        popScope();
      },
      JSXOpeningElement(node: ESTree.JSXOpeningElement) {
        if (functionDepth === 0) return;
        if (node.name.type !== 'JSXIdentifier') return;
        const name = node.name.name;
        if (!isComponentName(name)) return;
        const scope = currentScope();
        if (scope === null) return;
        pendingJsx.push({ name, scope });
      },
      'Program:exit'() {
        for (const reference of pendingJsx) {
          const declaration = resolveDeclaration(reference.name, reference.scope);
          if (declaration === null || reported.has(declaration.node)) continue;
          reported.add(declaration.node);
          context.report({
            node: declaration.node,
            messageId: 'noNestedComponent',
            data: { name: declaration.name },
          });
        }
      },
    };
  },
});
