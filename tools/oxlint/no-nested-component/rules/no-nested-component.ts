import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type ComponentDeclaration = {
  readonly node: ESTree.Node;
  readonly name: string;
};

type FunctionScope = {
  readonly bindings: Map<string, ComponentDeclaration | null>;
};

const COMPONENT_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*$/;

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

function isComponentInitializer(initializer: ESTree.Expression | null): boolean {
  if (initializer === null) return false;
  const target = unwrapExpression(initializer);
  return target.type === 'ArrowFunctionExpression' || target.type === 'FunctionExpression';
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

function createFunctionScope(params: readonly ESTree.ParamPattern[]): FunctionScope {
  const bindings = new Map<string, ComponentDeclaration | null>();
  const parameterNames = new Set<string>();
  for (const param of params) {
    collectPatternNames(param, parameterNames);
  }
  for (const name of parameterNames) {
    if (isComponentName(name)) bindings.set(name, null);
  }
  return { bindings };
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
    const scopes: FunctionScope[] = [];
    const reported = new Set<ESTree.Node>();

    const currentScope = (): FunctionScope | null => scopes[scopes.length - 1] ?? null;

    const registerFunctionDeclaration = (node: ESTree.FunctionDeclaration): void => {
      const name = node.id?.name;
      if (name === undefined || !isComponentName(name)) return;
      const scope = currentScope();
      if (scope === null) return;
      scope.bindings.set(name, { node, name });
    };

    return {
      Program() {
        scopes.length = 0;
        reported.clear();
      },
      FunctionDeclaration(node) {
        registerFunctionDeclaration(node);
        scopes.push(createFunctionScope(node.params));
      },
      'FunctionDeclaration:exit'() {
        scopes.pop();
      },
      FunctionExpression(node) {
        scopes.push(createFunctionScope(node.params));
      },
      'FunctionExpression:exit'() {
        scopes.pop();
      },
      ArrowFunctionExpression(node) {
        scopes.push(createFunctionScope(node.params));
      },
      'ArrowFunctionExpression:exit'() {
        scopes.pop();
      },
      VariableDeclarator(node) {
        const scope = currentScope();
        if (scope === null) return;
        if (node.id.type === 'Identifier') {
          const name = node.id.name;
          if (isComponentName(name) && isComponentInitializer(node.init)) {
            scope.bindings.set(name, { node, name });
            return;
          }
        }
        const names = new Set<string>();
        collectPatternNames(node.id, names);
        for (const name of names) {
          if (isComponentName(name)) scope.bindings.set(name, null);
        }
      },
      ClassDeclaration(node) {
        const name = node.id?.name;
        if (name === undefined || !isComponentName(name)) return;
        const scope = currentScope();
        if (scope !== null) scope.bindings.set(name, null);
      },
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier') return;
        const name = node.name.name;
        if (!isComponentName(name)) return;
        for (let index = scopes.length - 1; index >= 0; index -= 1) {
          const scope = scopes[index];
          if (scope === undefined || !scope.bindings.has(name)) continue;
          const declaration = scope.bindings.get(name);
          if (declaration === null || declaration === undefined) return;
          if (reported.has(declaration.node)) return;
          reported.add(declaration.node);
          context.report({
            node: declaration.node,
            messageId: 'noNestedComponent',
            data: { name: declaration.name },
          });
          return;
        }
      },
    };
  },
});
