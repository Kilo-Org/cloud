import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'oxc-parser';
import { isMainModule } from './validate.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKIPPED_DIRECTORIES = new Set(['__fixtures__', '__tests__', 'fixtures', 'node_modules']);
const CODE_EXTENSIONS = ['.mjs', '.js', '.ts', '.tsx'];
const RULE = 'credentialed-fetch-redirect';
const WRAPPERS = new Set([
  'ParenthesizedExpression',
  'ChainExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
  'TSNonNullExpression',
  'TSInstantiationExpression',
]);
const FUNCTION_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
]);
const CREDENTIAL_HEADER_PATTERN = /authorization|cookie|apikey|token|secret/;
const CREDENTIAL_IDENTIFIER_PATTERN = /auth|token|api[-_]?key|apikey|secret|credential/i;

// One entry per legacy occurrence, identified by path and line. Delete the
// matching entry in the same PR as the remediation.
export const baseline = [
  `${RULE} scripts/ci/deploy-batch.mjs:255`,
  `${RULE} scripts/ci/full-verdict.mjs:1096`,
  `${RULE} scripts/ci/inherit-secret-bindings.mjs:133`,
  `${RULE} scripts/ci/preserve-kiloclaw-image.mjs:80`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:704`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:712`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:726`,
  `${RULE} scripts/ci/publish-pnpm-seed.mjs:737`,
  `${RULE} scripts/ci/run-with-flake-telemetry.mjs:356`,
  `${RULE} scripts/ci/verify-kwf-receipt.mjs:106`,
  `${RULE} scripts/ci/verify-kwf-receipt.mjs:115`,
  `${RULE} scripts/ci/verify-kwf-verified-pr.mjs:33`,
  `${RULE} scripts/ci/verify-kwf-verified-pr.mjs:42`,
  `${RULE} scripts/ci/verify-main-tree-reuse.mjs:103`,
  `${RULE} scripts/deploy-bundle.mjs:958`,
  `${RULE} scripts/kilo-app-release-notes.mjs:732`,
  `${RULE} scripts/prod-operator/http-loop.mjs:216`,
  `${RULE} scripts/test-rollout-bucket.mjs:60`,
  `${RULE} scripts/vercel-firewall-rules.mjs:277`,
  `${RULE} scripts/vercel-live-commit.mjs:384`,
];

function unwrap(node) {
  let current = node;
  while (current && WRAPPERS.has(current.type)) {
    current = current.expression;
  }
  return current;
}

function literalString(node) {
  const value = unwrap(node);
  if (!value) return null;
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  if (value.type === 'TemplateLiteral' && value.expressions.length === 0) {
    return value.quasis[0]?.value?.cooked ?? value.quasis[0]?.value?.raw ?? null;
  }
  return null;
}

function isCredentialHeaderName(name) {
  const normalized = name.toLowerCase().replace(/[\s_-]+/g, '');
  return CREDENTIAL_HEADER_PATTERN.test(normalized);
}

function isFunctionNode(node) {
  return Boolean(node && FUNCTION_TYPES.has(node.type));
}

function isHeadersConstructor(callee) {
  const value = unwrap(callee);
  if (value?.type === 'Identifier') return value.name === 'Headers';
  if (value?.type !== 'MemberExpression') return false;
  const propertyName = value.computed
    ? literalString(value.property)
    : value.property?.type === 'Identifier'
      ? value.property.name
      : null;
  const object = unwrap(value.object);
  return (
    propertyName === 'Headers' && object?.type === 'Identifier' && object.name === 'globalThis'
  );
}

function forEachChild(node, visit) {
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item !== null && typeof item === 'object') visit(item);
      }
    } else if (child !== null && typeof child === 'object') {
      visit(child);
    }
  }
}

function collectReturnExpressions(node, returns) {
  if (!node || typeof node !== 'object') return;
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument) returns.push(node.argument);
    return;
  }
  forEachChild(node, child => collectReturnExpressions(child, returns));
}

function isAlwaysTruthyExpression(expression) {
  const target = unwrap(expression);
  switch (target?.type) {
    case 'ObjectExpression':
    case 'ArrayExpression':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'NewExpression':
      return true;
    case 'Literal':
      return Boolean(target.value);
    default:
      return false;
  }
}

class SourceAnalyzer {
  constructor(program) {
    this.program = program;
    this.scopeOf = new WeakMap();
    this.functionScope = new Map();
    this.functionParameters = new Map();
    this.functionCalls = new Map();
    this.callNodes = [];
    this.conditionalDepth = 0;
    this.currentFunction = null;
    this.crossFunctionEvents = [];
    this.globalScope = this.createScope(null);
    this.visit(program, this.globalScope);
    for (const entry of this.callNodes) {
      if (entry.node.type !== 'CallExpression') continue;
      const fn = this.resolveCalleeFunction(entry.node.callee, entry.scope, entry.node.start);
      if (!fn) continue;
      let calls = this.functionCalls.get(fn);
      if (!calls) {
        calls = [];
        this.functionCalls.set(fn, calls);
      }
      calls.push({
        node: entry.node,
        args: entry.node.arguments,
        scope: entry.scope,
        position: entry.node.start,
        conditional: entry.conditional,
        ownerFunction: entry.ownerFunction,
      });
    }
    this.expandCrossFunctionEvents();
    this.propagateAliasMutations();
  }

  expandCrossFunctionEvents() {
    for (const { binding, event } of this.crossFunctionEvents) {
      const list =
        event.kind === 'reassignment' ? binding.reassignments : binding.memberAssignments;
      const index = list.indexOf(event);
      if (index !== -1) list.splice(index, 1);
      const calls = event.ownerFunction ? this.functionCalls.get(event.ownerFunction) : null;
      if (!calls) continue;
      for (const call of calls) {
        list.push({
          ...event,
          appliedAt: call.position,
          aliasSource: event,
          aliasCall: call.node,
          conditional:
            event.conditional ||
            call.conditional ||
            binding.declarationFunction !== (call.ownerFunction ?? null),
        });
      }
    }
  }

  propagateAliasMutations() {
    let changed = true;
    let iterations = 0;
    while (changed && iterations < 100) {
      changed = false;
      iterations++;
      for (const entry of this.callNodes) {
        if (entry.node.type !== 'CallExpression') continue;
        const fn = this.resolveCalleeFunction(entry.node.callee, entry.scope, entry.node.start);
        if (!fn) continue;
        const params = this.functionParameters.get(fn);
        if (!params || params.length === 0) continue;
        const args = entry.node.arguments ?? [];
        for (const paramBinding of params) {
          if (paramBinding.paramIndex === null || paramBinding.paramIndex === undefined) continue;
          if ((paramBinding.path ?? []).length > 0) continue;
          const argument = args[paramBinding.paramIndex];
          if (!argument || argument.type === 'SpreadElement') continue;
          const argValue = unwrap(argument);
          if (argValue?.type !== 'Identifier') continue;
          const argBinding = this.resolveBinding(argValue.name, entry.scope);
          if (!argBinding) continue;
          for (const assignment of paramBinding.memberAssignments) {
            const source = assignment.aliasSource ?? assignment;
            const already = argBinding.memberAssignments.some(
              existing => existing.aliasSource === source && existing.aliasCall === entry.node
            );
            if (already) continue;
            argBinding.memberAssignments.push({
              ...assignment,
              aliasSource: source,
              aliasCall: entry.node,
              appliedAt: entry.node.start,
              conditional:
                (assignment.conditional ?? false) ||
                entry.conditional ||
                argBinding.declarationFunction !== (entry.ownerFunction ?? null),
            });
            changed = true;
          }
        }
      }
    }
  }

  createScope(parent) {
    return { parent, bindings: new Map() };
  }

  declareBinding(scope, attributes) {
    const existing = scope.bindings.get(attributes.name);
    if (
      existing &&
      attributes.kind === 'function' &&
      existing.functionNode === attributes.functionNode
    ) {
      return existing;
    }
    const binding = {
      ...attributes,
      declarationFunction: attributes.declarationFunction ?? this.currentFunction ?? null,
      scope,
      reassignments: [],
      memberAssignments: [],
    };
    scope.bindings.set(binding.name, binding);
    return binding;
  }

  resolveBinding(name, scope) {
    for (let current = scope; current; current = current.parent) {
      if (current.bindings.has(name)) return current.bindings.get(name);
    }
    return null;
  }

  predeclareFunctions(statements, scope) {
    if (!Array.isArray(statements)) return;
    for (const statement of statements) {
      let declaration = statement;
      if (
        statement?.type === 'ExportNamedDeclaration' ||
        statement?.type === 'ExportDefaultDeclaration'
      ) {
        declaration = statement.declaration;
      }
      if (declaration?.type !== 'FunctionDeclaration' || !declaration.id) continue;
      const existing = scope.bindings.get(declaration.id.name);
      if (existing) {
        existing.kind = 'function';
        existing.functionNode = declaration;
        continue;
      }
      this.declareBinding(scope, {
        name: declaration.id.name,
        kind: 'function',
        init: null,
        locationScope: scope,
        locationStart: declaration.start,
        functionNode: declaration,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
    }
  }

  bindPattern(pattern, context) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'Identifier': {
        const path = context.path ?? [];
        const defaultBase = context.defaultPath ?? [];
        this.declareBinding(context.scope, {
          name: pattern.name,
          kind: context.kind,
          init: context.defaultInit ?? null,
          initPath: context.defaultInit ? path.slice(defaultBase.length) : [],
          locationScope: context.defaultScope ?? context.scope,
          locationStart: context.defaultPos ?? pattern.start,
          functionNode: context.functionNode ?? null,
          paramIndex: context.paramIndex ?? null,
          ownerFunction: context.ownerFunction ?? null,
          path,
        });
        return;
      }
      case 'AssignmentPattern':
        this.bindPattern(pattern.left, {
          ...context,
          defaultInit: pattern.right,
          defaultScope: context.scope,
          defaultPos: pattern.left.start,
          defaultPath: context.path ?? [],
        });
        return;
      case 'ObjectPattern':
        for (const property of pattern.properties) {
          if (!property) continue;
          if (property.type === 'RestElement') {
            this.bindPattern(property.argument, context);
            continue;
          }
          if (property.type !== 'Property') continue;
          const keyName = this.staticPropertyName(property, context.scope, property.start ?? 0);
          const path = keyName === null ? context.path : [...(context.path ?? []), keyName];
          this.bindPattern(property.value, { ...context, path });
        }
        return;
      case 'ArrayPattern':
        pattern.elements.forEach((element, index) => {
          if (!element) return;
          if (element.type === 'RestElement') {
            this.bindPattern(element.argument, context);
            return;
          }
          this.bindPattern(element, {
            ...context,
            path: [...(context.path ?? []), index],
          });
        });
        return;
      case 'RestElement':
        this.bindPattern(pattern.argument, context);
        return;
      default:
        return;
    }
  }

  visitPatternDefaults(pattern, scope) {
    if (!pattern) return;
    switch (pattern.type) {
      case 'AssignmentPattern':
        this.scopeOf.set(pattern, scope);
        if (pattern.right) this.visit(pattern.right, scope);
        this.visitPatternDefaults(pattern.left, scope);
        return;
      case 'ObjectPattern':
        this.scopeOf.set(pattern, scope);
        for (const property of pattern.properties) {
          if (!property) continue;
          if (property.type === 'Property') this.visitPatternDefaults(property.value, scope);
          else if (property.type === 'RestElement')
            this.visitPatternDefaults(property.argument, scope);
        }
        return;
      case 'ArrayPattern':
        this.scopeOf.set(pattern, scope);
        for (const element of pattern.elements) {
          if (element?.type === 'RestElement') this.visitPatternDefaults(element.argument, scope);
          else this.visitPatternDefaults(element, scope);
        }
        return;
      case 'RestElement':
        this.scopeOf.set(pattern, scope);
        this.visitPatternDefaults(pattern.argument, scope);
        return;
      default:
        if (pattern && typeof pattern === 'object') this.scopeOf.set(pattern, scope);
    }
  }

  declareDeclarator(declarator, scope) {
    if (declarator.id?.type === 'Identifier') {
      const init = declarator.init ?? null;
      this.declareBinding(scope, {
        name: declarator.id.name,
        kind: 'variable',
        init,
        locationScope: scope,
        locationStart: declarator.start,
        functionNode: isFunctionNode(init) ? init : null,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
      return;
    }
    this.bindPattern(declarator.id, {
      kind: 'variable',
      scope,
      defaultInit: declarator.init ?? null,
      defaultScope: scope,
      defaultPos: declarator.start,
      defaultPath: [],
      path: [],
    });
  }

  visitFunction(node, parentScope) {
    const previousFunction = this.currentFunction;
    const functionScope = this.createScope(parentScope);
    this.functionScope.set(node, functionScope);
    if (node.type === 'FunctionDeclaration' && node.id) {
      const binding = parentScope.bindings.get(node.id.name);
      if (binding) {
        binding.kind = 'function';
        binding.functionNode = node;
      } else {
        this.declareBinding(parentScope, {
          name: node.id.name,
          kind: 'function',
          init: null,
          locationScope: parentScope,
          locationStart: node.start,
          functionNode: node,
          paramIndex: null,
          ownerFunction: null,
          path: [],
          declarationFunction: previousFunction,
        });
      }
    } else if (node.type === 'FunctionExpression' && node.id) {
      this.declareBinding(functionScope, {
        name: node.id.name,
        kind: 'function',
        init: null,
        locationScope: functionScope,
        locationStart: node.start,
        functionNode: node,
        paramIndex: null,
        ownerFunction: null,
        path: [],
      });
    }
    this.currentFunction = node;
    try {
      const params = node.params ?? [];
      for (let index = 0; index < params.length; index++) {
        const param = params[index];
        if (!param) continue;
        this.bindPattern(param, {
          kind: 'parameter',
          scope: functionScope,
          paramIndex: index,
          ownerFunction: node,
          path: [],
          defaultInit: null,
          defaultScope: functionScope,
          defaultPos: param.start ?? node.start,
        });
        this.visitPatternDefaults(param, functionScope);
      }
      this.functionParameters.set(
        node,
        [...functionScope.bindings.values()].filter(
          binding => binding.kind === 'parameter' && binding.ownerFunction === node
        )
      );
      if (node.body) this.visit(node.body, functionScope);
    } finally {
      this.currentFunction = previousFunction;
    }
  }

  visitConditional(node, scope, visit) {
    if (!node) return;
    this.conditionalDepth++;
    try {
      if (visit) visit();
      else this.visit(node, scope);
    } finally {
      this.conditionalDepth--;
    }
  }

  visit(node, scope) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) this.visit(child, scope);
      return;
    }
    this.scopeOf.set(node, scope);
    switch (node.type) {
      case 'Program': {
        this.predeclareFunctions(node.body, scope);
        for (const statement of node.body) this.visit(statement, scope);
        return;
      }
      case 'BlockStatement': {
        const blockScope = this.createScope(scope);
        this.scopeOf.set(node, blockScope);
        this.predeclareFunctions(node.body, blockScope);
        for (const statement of node.body) this.visit(statement, blockScope);
        return;
      }
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        this.visitFunction(node, scope);
        return;
      case 'VariableDeclaration': {
        for (const declarator of node.declarations) {
          this.declareDeclarator(declarator, scope);
          if (declarator.init) this.visit(declarator.init, scope);
          if (declarator.id && declarator.id.type !== 'Identifier') {
            this.visitPatternDefaults(declarator.id, scope);
          }
        }
        return;
      }
      case 'ImportDeclaration': {
        for (const specifier of node.specifiers ?? []) {
          if (specifier.local?.type !== 'Identifier') continue;
          this.declareBinding(scope, {
            name: specifier.local.name,
            kind: 'import',
            init: null,
            locationScope: scope,
            locationStart: specifier.start,
            functionNode: null,
            paramIndex: null,
            ownerFunction: null,
            path: [],
          });
        }
        return;
      }
      case 'AssignmentExpression': {
        this.recordAssignment(node, scope);
        this.visit(node.left, scope);
        this.visit(node.right, scope);
        return;
      }
      case 'IfStatement':
        this.visit(node.test, scope);
        this.visitConditional(node.consequent, scope);
        this.visitConditional(node.alternate, scope);
        return;
      case 'ConditionalExpression':
        this.visit(node.test, scope);
        this.visitConditional(null, scope, () => {
          this.visit(node.consequent, scope);
          this.visit(node.alternate, scope);
        });
        return;
      case 'LogicalExpression':
        this.visit(node.left, scope);
        if (node.operator === '&&' || node.operator === '||' || node.operator === '??') {
          this.visitConditional(node.right, scope);
        } else {
          this.visit(node.right, scope);
        }
        return;
      case 'SwitchStatement':
        this.visit(node.discriminant, scope);
        this.visitConditional(null, scope, () => {
          for (const switchCase of node.cases ?? []) this.visit(switchCase, scope);
        });
        return;
      case 'WhileStatement':
        this.visit(node.test, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'DoWhileStatement':
        this.visitConditional(node.body, scope);
        this.visit(node.test, scope);
        return;
      case 'ForStatement':
        if (node.init) this.visit(node.init, scope);
        this.visitConditional(node.test, scope);
        this.visitConditional(node.update, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'ForInStatement':
      case 'ForOfStatement':
        this.visit(node.right, scope);
        this.visit(node.left, scope);
        this.visitConditional(node.body, scope);
        return;
      case 'TryStatement':
        this.visit(node.block, scope);
        this.visitConditional(node.handler, scope);
        this.visit(node.finalizer, scope);
        return;
      case 'CallExpression':
      case 'NewExpression':
        this.callNodes.push({
          node,
          scope,
          position: node.start,
          conditional: this.conditionalDepth > 0,
          ownerFunction: this.currentFunction ?? null,
        });
        break;
      default:
        break;
    }
    forEachChild(node, child => this.visit(child, scope));
  }

  recordAssignment(node, scope) {
    const left = unwrap(node.left);
    if (!left) return;
    if (left.type === 'Identifier') {
      const binding = this.resolveBinding(left.name, scope);
      if (!binding) return;
      const event = {
        kind: 'reassignment',
        start: node.start,
        end: node.end,
        right: node.right,
        scope,
        operator: node.operator,
        ownerFunction: this.currentFunction ?? null,
        conditional: this.conditionalDepth > 0,
      };
      binding.reassignments.push(event);
      if (binding.declarationFunction !== (this.currentFunction ?? null)) {
        this.crossFunctionEvents.push({ binding, event });
      }
      return;
    }
    if (left.type !== 'MemberExpression') return;
    const object = unwrap(left.object);
    if (object?.type !== 'Identifier') return;
    const binding = this.resolveBinding(object.name, scope);
    if (!binding) return;
    const event = {
      kind: 'member',
      start: node.start,
      end: node.end,
      property: this.memberPropertyName(left, scope, node.start),
      right: node.right,
      scope,
      operator: node.operator,
      ownerFunction: this.currentFunction ?? null,
      conditional: this.conditionalDepth > 0,
    };
    binding.memberAssignments.push(event);
    if (binding.declarationFunction !== (this.currentFunction ?? null)) {
      this.crossFunctionEvents.push({ binding, event });
    }
  }

  memberPropertyName(member, scope, position) {
    if (!member) return null;
    if (!member.computed) {
      return member.property?.type === 'Identifier' ? member.property.name : null;
    }
    const literal = this.literalString(member.property);
    if (literal !== null) return literal;
    return this.stringValue(member.property, scope, position);
  }

  staticPropertyName(property, scope, position) {
    if (property.type !== 'Property' || !property.key) return null;
    const key = unwrap(property.key);
    if (key?.type === 'Identifier') {
      if (!property.computed) return key.name;
      return literalString(this.resolveValue(key, scope, position, new Set()));
    }
    if (
      key?.type === 'Literal' &&
      (typeof key.value === 'string' || typeof key.value === 'number')
    ) {
      return String(key.value);
    }
    if (property.computed) {
      const resolved = literalString(this.resolveValue(key, scope, position, new Set()));
      if (resolved !== null) return resolved;
    }
    return null;
  }

  literalString(node) {
    return literalString(node);
  }

  resolveEffectiveBinding(binding, position) {
    const eventStart = entry => entry.appliedAt ?? entry.start;
    const eventEnd = entry => entry.appliedAt ?? entry.end;
    const events = [...binding.reassignments, ...binding.memberAssignments]
      .filter(entry => eventEnd(entry) <= position)
      .sort(
        (left, right) => eventStart(left) - eventStart(right) || eventEnd(left) - eventEnd(right)
      );
    let candidates = [
      {
        init: binding.init,
        scope: binding.locationScope ?? binding.scope,
        pos: binding.locationStart ?? -1,
        initPath: binding.initPath ?? [],
        memberAssignments: [],
        parameterInitial: binding.kind === 'parameter',
      },
    ];
    for (const event of events) {
      if (event.kind === 'reassignment') {
        const candidate = {
          init: event.right,
          initPath: [],
          scope: event.scope,
          pos: event.start,
          memberAssignments: [],
          parameterInitial: false,
        };
        if (event.conditional || event.operator !== '=') {
          candidates.push(candidate);
        } else {
          candidates = [candidate];
        }
        continue;
      }
      for (const candidate of candidates) {
        candidate.memberAssignments.push(event);
      }
    }
    const last = candidates[candidates.length - 1];
    return {
      init: last.init,
      initScope: last.scope,
      initPos: last.pos,
      candidates,
    };
  }

  resolveValue(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return null;
    if (value.type !== 'Identifier') return value;
    const binding = this.resolveBinding(value.name, scope);
    if (!binding) return null;
    if (seen.has(binding)) return null;
    seen.add(binding);
    const effective = this.resolveEffectiveBinding(binding, position);
    if (effective.candidates.length === 0) return null;
    const resolved = [];
    for (const candidate of effective.candidates) {
      if (!candidate.init) return null;
      const init = this.projectCandidateInit(candidate, seen);
      if (!init) return null;
      const value = this.resolveValue(init.node, init.scope, init.pos, new Set(seen));
      if (!value) return null;
      resolved.push(value);
    }
    if (resolved.length === 1) return resolved[0];
    const firstLiteral = literalString(resolved[0]);
    if (firstLiteral !== null && resolved.every(item => literalString(item) === firstLiteral)) {
      return resolved[0];
    }
    return null;
  }

  stringValue(node, scope, position) {
    return literalString(this.resolveValue(node, scope, position, new Set()));
  }

  resolveCalleeFunction(callee, scope, position) {
    const value = unwrap(callee);
    if (value?.type !== 'Identifier') return null;
    const binding = this.resolveBinding(value.name, scope);
    if (!binding) return null;
    const effective = this.resolveEffectiveBinding(binding, position);
    for (let index = effective.candidates.length - 1; index >= 0; index--) {
      const candidate = effective.candidates[index];
      if (!candidate.init) continue;
      const projected = this.projectCandidateInit(candidate, new Set([binding]));
      const init = unwrap(projected?.node);
      if (isFunctionNode(init)) return init;
    }
    if (binding.functionNode) return binding.functionNode;
    return null;
  }

  extractValuePath(node, scope, position, path, seen = new Set()) {
    let current = node;
    const currentScope = scope;
    let currentPosition = position;
    for (const segment of path ?? []) {
      const resolved =
        unwrap(this.resolveValue(current, currentScope, currentPosition, new Set(seen))) ??
        unwrap(current);
      if (typeof segment === 'number') {
        if (!resolved || resolved.type !== 'ArrayExpression') return null;
        const element = resolved.elements[segment];
        if (!element || element.type === 'SpreadElement') return null;
        current = element;
      } else {
        if (!resolved || resolved.type !== 'ObjectExpression') return null;
        let found = null;
        for (const property of resolved.properties) {
          if (property.type !== 'Property') continue;
          if (this.staticPropertyName(property, currentScope, currentPosition) === segment) {
            found = property.value;
          }
        }
        if (!found) return null;
        current = found;
      }
      currentPosition = current.start ?? currentPosition;
    }
    return { node: current, scope: currentScope, pos: current.start ?? currentPosition };
  }

  extractArgumentForBinding(binding, call) {
    const argument = call.args?.[binding.paramIndex];
    if (!argument || argument.type === 'SpreadElement') return null;
    return this.extractValuePath(argument, call.scope, call.position, binding.path);
  }

  projectCandidateInit(candidate, seen = new Set()) {
    if (!candidate?.init) return null;
    const path = candidate.initPath ?? [];
    if (path.length === 0) {
      return { node: candidate.init, scope: candidate.scope, pos: candidate.pos };
    }
    return this.extractValuePath(
      candidate.init,
      candidate.scope,
      candidate.pos,
      path,
      new Set(seen)
    );
  }

  forEachCallerArgument(binding, callback) {
    if (binding.paramIndex === null || binding.paramIndex === undefined) return;
    if (!binding.ownerFunction) return;
    const calls = this.functionCalls.get(binding.ownerFunction);
    if (!calls) return;
    for (const call of calls) {
      const extracted = this.extractArgumentForBinding(binding, call);
      if (extracted) callback(extracted.node, extracted.scope, extracted.pos);
    }
  }

  forEachCallerOutcome(binding, callback) {
    if (binding.paramIndex === null || binding.paramIndex === undefined) return false;
    if (!binding.ownerFunction) return false;
    const calls = this.functionCalls.get(binding.ownerFunction);
    if (!calls) return false;
    for (const call of calls) {
      callback(this.extractArgumentForBinding(binding, call));
    }
    return true;
  }

  anyCallerArgument(binding, predicate) {
    let found = false;
    this.forEachCallerArgument(binding, (node, scope, position) => {
      if (!found && predicate(node, scope, position)) found = true;
    });
    return found;
  }

  isFetchLikeExpression(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'Identifier': {
        if (value.name === 'fetch') return true;
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        for (const candidate of effective.candidates) {
          if (!candidate.init) continue;
          const projected = this.projectCandidateInit(candidate, new Set(seen));
          if (
            projected &&
            this.isFetchLikeExpression(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
        }
        if (
          binding.kind === 'parameter' &&
          this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
            this.isFetchLikeExpression(argNode, argScope, argPos, new Set(seen))
          )
        ) {
          return true;
        }
        return false;
      }
      case 'MemberExpression':
        return this.memberPropertyName(value, scope, position) === 'fetch';
      case 'LogicalExpression':
        return (
          this.isFetchLikeExpression(value.left, scope, position, new Set(seen)) ||
          this.isFetchLikeExpression(value.right, scope, position, new Set(seen))
        );
      case 'ConditionalExpression':
        return (
          this.isFetchLikeExpression(value.consequent, scope, position, new Set(seen)) ||
          this.isFetchLikeExpression(value.alternate, scope, position, new Set(seen))
        );
      default:
        return false;
    }
  }

  isFetchWithTimeoutExpression(callee, scope, position) {
    const value = unwrap(callee);
    if (value?.type === 'Identifier') return value.name === 'fetchWithTimeout';
    if (value?.type === 'MemberExpression') {
      return this.memberPropertyName(value, scope, position) === 'fetchWithTimeout';
    }
    return false;
  }

  isRequestExpression(callee, scope, position) {
    const value = unwrap(callee);
    if (value?.type === 'Identifier') return value.name === 'Request';
    if (value?.type === 'MemberExpression') {
      return this.memberPropertyName(value, scope, position) === 'Request';
    }
    return false;
  }

  credentialsIncluded(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ConditionalExpression':
        return (
          this.credentialsIncluded(value.consequent, scope, position, new Set(seen)) ||
          this.credentialsIncluded(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.credentialsIncluded(value.left, scope, position, new Set(seen)) ||
          this.credentialsIncluded(value.right, scope, position, new Set(seen))
        );
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.credentialsIncluded(projected.node, projected.scope, projected.pos, new Set(seen))
          ) {
            return true;
          }
        }
        if (parameterInitial) {
          let found = false;
          this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
            if (!found && this.credentialsIncluded(argNode, argScope, argPos, new Set(seen))) {
              found = true;
            }
          });
          if (found) return true;
        }
        return false;
      }
      default: {
        const literal = this.stringValue(node, scope, position);
        return literal === 'include' || literal === 'same-origin';
      }
    }
  }

  headersInitHasCredentialHeaders(args, scope, position, seen) {
    for (const argument of args) {
      if (!argument) continue;
      if (argument.type === 'SpreadElement') {
        if (
          this.expressionHasCredentialHeaders(argument.argument, scope, position, new Set(seen))
        ) {
          return true;
        }
        continue;
      }
      const resolved =
        unwrap(this.resolveValue(argument, scope, position, new Set())) ?? unwrap(argument);
      if (resolved?.type !== 'ArrayExpression') {
        if (this.expressionHasCredentialHeaders(argument, scope, position, new Set(seen))) {
          return true;
        }
        continue;
      }
      for (const element of resolved.elements) {
        if (!element) continue;
        if (element.type === 'SpreadElement') {
          if (
            this.expressionHasCredentialHeaders(element.argument, scope, position, new Set(seen))
          ) {
            return true;
          }
          continue;
        }
        const entry =
          unwrap(this.resolveValue(element, scope, position, new Set())) ?? unwrap(element);
        if (entry?.type !== 'ArrayExpression') {
          if (this.expressionHasCredentialHeaders(element, scope, position, new Set(seen))) {
            return true;
          }
          continue;
        }
        const nameNode = entry.elements[0];
        if (!nameNode || nameNode.type === 'SpreadElement') continue;
        const name = this.stringValue(nameNode, scope, position);
        if (name !== null) {
          if (isCredentialHeaderName(name)) return true;
          continue;
        }
        if (this.expressionHasCredentialHeaders(nameNode, scope, position, new Set(seen))) {
          return true;
        }
      }
    }
    return false;
  }

  callHasCredentialHeaders(callee, scope, position, seen) {
    const target = unwrap(callee);
    if (target?.type === 'Identifier') {
      return this.identifierHasCredentialHeaders(target, scope, position, seen);
    }
    return false;
  }

  identifierHasCredentialHeaders(identifier, scope, position, seen) {
    const name = identifier.name;
    const binding = this.resolveBinding(name, scope);
    if (!binding) return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
    if (seen.has(binding)) return false;
    seen.add(binding);
    const effective = this.resolveEffectiveBinding(binding, position);
    let hadInit = false;
    let parameterInitial = false;
    for (const candidate of effective.candidates) {
      if (candidate.parameterInitial) parameterInitial = true;
      for (const assignment of candidate.memberAssignments) {
        if (assignment.property === null || isCredentialHeaderName(assignment.property)) {
          return true;
        }
      }
      if (!candidate.init) continue;
      hadInit = true;
      const projected = this.projectCandidateInit(candidate, seen);
      if (!projected) continue;
      const init = unwrap(projected.node);
      if (isFunctionNode(init)) {
        if (this.functionReturnCredentialHeaders(init, new Set(seen))) return true;
        continue;
      }
      if (
        this.expressionHasCredentialHeaders(
          projected.node,
          projected.scope,
          projected.pos,
          new Set(seen)
        )
      ) {
        return true;
      }
    }
    if (parameterInitial) {
      if (
        this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
          this.expressionHasCredentialHeaders(argNode, argScope, argPos, new Set(seen))
        )
      ) {
        return true;
      }
    }
    if (hadInit) return false;
    if (binding.functionNode)
      return this.functionReturnCredentialHeaders(binding.functionNode, seen);
    if (binding.kind === 'parameter') return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
    return CREDENTIAL_IDENTIFIER_PATTERN.test(name);
  }

  functionReturnCredentialHeaders(fn, seen) {
    if (seen.has(fn)) return false;
    seen.add(fn);
    const fnScope = this.functionScope.get(fn) ?? this.scopeOf.get(fn) ?? this.globalScope;
    if (fn.body.type !== 'BlockStatement') {
      return this.expressionHasCredentialHeaders(
        fn.body,
        this.scopeOf.get(fn.body) ?? fnScope,
        fn.body.start,
        new Set(seen)
      );
    }
    const returns = [];
    collectReturnExpressions(fn.body, returns);
    for (const returned of returns) {
      const returnedScope = this.scopeOf.get(returned) ?? fnScope;
      if (
        this.expressionHasCredentialHeaders(returned, returnedScope, returned.start, new Set(seen))
      ) {
        return true;
      }
    }
    return false;
  }

  objectPropertyHasCredentialHeaders(objectNode, propertyName, scope, position, seen = new Set()) {
    const value = unwrap(objectNode);
    if (!value) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    switch (value.type) {
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.objectPropertyHasCredentialHeaders(
              projected.node,
              propertyName,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
          for (const assignment of candidate.memberAssignments) {
            if (
              (assignment.property === propertyName || assignment.property === null) &&
              this.expressionHasCredentialHeaders(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set(seen)
              )
            ) {
              return true;
            }
          }
        }
        if (parameterInitial) {
          let found = false;
          this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
            if (
              !found &&
              this.objectPropertyHasCredentialHeaders(
                argNode,
                propertyName,
                argScope,
                argPos,
                new Set(seen)
              )
            ) {
              found = true;
            }
          });
          if (found) return true;
        }
        return false;
      }
      case 'ObjectExpression': {
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (
              this.objectPropertyHasCredentialHeaders(
                property.argument,
                propertyName,
                scope,
                position,
                new Set(seen)
              )
            ) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (
            (name === propertyName || name === null) &&
            this.expressionHasCredentialHeaders(property.value, scope, position, new Set(seen))
          ) {
            return true;
          }
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          this.objectPropertyHasCredentialHeaders(
            value.consequent,
            propertyName,
            scope,
            position,
            new Set(seen)
          ) ||
          this.objectPropertyHasCredentialHeaders(
            value.alternate,
            propertyName,
            scope,
            position,
            new Set(seen)
          )
        );
      case 'LogicalExpression':
        return (
          this.objectPropertyHasCredentialHeaders(
            value.left,
            propertyName,
            scope,
            position,
            new Set(seen)
          ) ||
          this.objectPropertyHasCredentialHeaders(
            value.right,
            propertyName,
            scope,
            position,
            new Set(seen)
          )
        );
      case 'AwaitExpression':
        return this.objectPropertyHasCredentialHeaders(
          value.argument,
          propertyName,
          scope,
          position,
          seen
        );
      default:
        return false;
    }
  }

  expressionHasCredentialHeaders(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    if (seen.has(value)) return false;
    seen.add(value);
    switch (value.type) {
      case 'ObjectExpression': {
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (
              this.expressionHasCredentialHeaders(property.argument, scope, position, new Set(seen))
            ) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (name !== null && isCredentialHeaderName(name)) return true;
        }
        return false;
      }
      case 'Identifier':
        return this.identifierHasCredentialHeaders(value, scope, position, seen);
      case 'MemberExpression': {
        const propertyName = this.memberPropertyName(value, scope, position);
        if (propertyName === null) return false;
        return this.objectPropertyHasCredentialHeaders(
          value.object,
          propertyName,
          scope,
          position,
          new Set(seen)
        );
      }
      case 'ArrayExpression':
        return this.headersInitHasCredentialHeaders([value], scope, position, new Set(seen));
      case 'CallExpression':
        if (isHeadersConstructor(value.callee)) {
          return this.headersInitHasCredentialHeaders(
            value.arguments,
            scope,
            position,
            new Set(seen)
          );
        }
        return this.callHasCredentialHeaders(value.callee, scope, position, seen);
      case 'NewExpression':
        if (isHeadersConstructor(value.callee)) {
          return this.headersInitHasCredentialHeaders(
            value.arguments,
            scope,
            position,
            new Set(seen)
          );
        }
        return this.callHasCredentialHeaders(value.callee, scope, position, seen);
      case 'ConditionalExpression':
        return (
          this.expressionHasCredentialHeaders(value.consequent, scope, position, new Set(seen)) ||
          this.expressionHasCredentialHeaders(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.expressionHasCredentialHeaders(value.left, scope, position, new Set(seen)) ||
          this.expressionHasCredentialHeaders(value.right, scope, position, new Set(seen))
        );
      case 'AwaitExpression':
        return this.expressionHasCredentialHeaders(value.argument, scope, position, seen);
      default:
        return false;
    }
  }

  optionsAreCredentialed(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ObjectExpression': {
        if (seen.has(value)) return false;
        seen.add(value);
        for (const property of value.properties) {
          if (property.type === 'SpreadElement') {
            if (this.optionsAreCredentialed(property.argument, scope, position, new Set(seen))) {
              return true;
            }
            continue;
          }
          if (property.type !== 'Property') continue;
          const name = this.staticPropertyName(property, scope, position);
          if (
            name === 'headers' &&
            this.expressionHasCredentialHeaders(property.value, scope, position, new Set())
          ) {
            return true;
          }
          if (name === 'credentials' && this.credentialsIncluded(property.value, scope, position)) {
            return true;
          }
        }
        return false;
      }
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        let parameterInitial = false;
        for (const candidate of effective.candidates) {
          if (candidate.parameterInitial) parameterInitial = true;
          const projected = this.projectCandidateInit(candidate, seen);
          if (
            projected &&
            this.optionsAreCredentialed(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen)
            )
          ) {
            return true;
          }
          for (const assignment of candidate.memberAssignments) {
            if (
              assignment.property === 'headers' &&
              this.expressionHasCredentialHeaders(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set()
              )
            ) {
              return true;
            }
            if (
              assignment.property === 'credentials' &&
              this.credentialsIncluded(assignment.right, assignment.scope, assignment.start)
            ) {
              return true;
            }
          }
        }
        if (
          parameterInitial &&
          this.anyCallerArgument(binding, (argNode, argScope, argPos) =>
            this.optionsAreCredentialed(argNode, argScope, argPos, new Set(seen))
          )
        ) {
          return true;
        }
        return false;
      }
      case 'ConditionalExpression':
        return (
          this.optionsAreCredentialed(value.consequent, scope, position, new Set(seen)) ||
          this.optionsAreCredentialed(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.optionsAreCredentialed(value.left, scope, position, new Set(seen)) ||
          this.optionsAreCredentialed(value.right, scope, position, new Set(seen))
        );
      case 'AwaitExpression':
        return this.optionsAreCredentialed(value.argument, scope, position, seen);
      default:
        return false;
    }
  }

  isRefusalLiteral(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ConditionalExpression':
        return (
          this.isRefusalLiteral(value.consequent, scope, position, new Set(seen)) &&
          this.isRefusalLiteral(value.alternate, scope, position, new Set(seen))
        );
      case 'LogicalExpression':
        return (
          this.isRefusalLiteral(value.left, scope, position, new Set(seen)) &&
          this.isRefusalLiteral(value.right, scope, position, new Set(seen))
        );
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        if (effective.candidates.length === 0) return false;
        for (const candidate of effective.candidates) {
          if (!candidate.init && !candidate.parameterInitial) return false;
          if (candidate.init) {
            const projected = this.projectCandidateInit(candidate, seen);
            if (!projected) return false;
            if (
              !this.isRefusalLiteral(projected.node, projected.scope, projected.pos, new Set(seen))
            ) {
              return false;
            }
          }
          if (candidate.parameterInitial) {
            let sawCall = false;
            let callersRefuse = true;
            this.forEachCallerOutcome(binding, extracted => {
              sawCall = true;
              if (!extracted) {
                if (!candidate.init) callersRefuse = false;
              } else if (
                !this.isRefusalLiteral(
                  extracted.node,
                  extracted.scope,
                  extracted.pos,
                  new Set(seen)
                )
              ) {
                callersRefuse = false;
              }
            });
            if (!callersRefuse) return false;
            if (!candidate.init && !sawCall) return false;
          }
        }
        return true;
      }
      default: {
        const literal =
          literalString(value) ??
          literalString(this.resolveValue(value, scope, position, new Set()));
        return literal === 'manual' || literal === 'error';
      }
    }
  }

  applySpreadObject(object, scope, position, seen, refused) {
    if (seen.has(object)) return false;
    seen.add(object);
    let current = refused;
    for (const property of object.properties) {
      if (property.type === 'SpreadElement') {
        current = this.applySpreadValue(property.argument, scope, position, new Set(seen), current);
        continue;
      }
      if (property.type !== 'Property') continue;
      const name = this.staticPropertyName(property, scope, position);
      if (name === 'redirect') {
        current = this.isRefusalLiteral(property.value, scope, position, new Set(seen));
      } else if (name === null) {
        current = false;
      }
    }
    return current;
  }

  applySpreadValue(node, scope, position, seen, refused) {
    const value = unwrap(node);
    if (!value) return false;
    switch (value.type) {
      case 'ObjectExpression':
        return this.applySpreadObject(value, scope, position, seen, refused);
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return false;
        if (seen.has(binding)) return false;
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        if (effective.candidates.length === 0) return false;
        let result = true;
        for (const candidate of effective.candidates) {
          if (!candidate.init && !candidate.parameterInitial) return false;
          let current = true;
          if (candidate.init) {
            const projected = this.projectCandidateInit(candidate, new Set(seen));
            if (!projected) return false;
            current = this.applySpreadValue(
              projected.node,
              projected.scope,
              projected.pos,
              new Set(seen),
              refused
            );
          }
          if (candidate.parameterInitial) {
            let sawCall = false;
            let callersRefuse = true;
            this.forEachCallerOutcome(binding, extracted => {
              sawCall = true;
              if (!extracted) {
                if (!candidate.init) callersRefuse = false;
              } else if (
                !this.applySpreadValue(
                  extracted.node,
                  extracted.scope,
                  extracted.pos,
                  new Set(seen),
                  refused
                )
              ) {
                callersRefuse = false;
              }
            });
            if (!candidate.init && !sawCall) return false;
            current = current && callersRefuse;
          }
          for (const assignment of candidate.memberAssignments) {
            if (assignment.property === 'redirect') {
              const rightRefuses = this.isRefusalLiteral(
                assignment.right,
                assignment.scope,
                assignment.start,
                new Set(seen)
              );
              const refuses = assignment.operator === '=' ? rightRefuses : current && rightRefuses;
              current = assignment.conditional ? current && refuses : refuses;
            } else if (assignment.property === null) {
              current = false;
            }
          }
          if (!current) result = false;
        }
        return result;
      }
      case 'ConditionalExpression':
        return (
          this.applySpreadValue(value.consequent, scope, position, new Set(seen), refused) &&
          this.applySpreadValue(value.alternate, scope, position, new Set(seen), refused)
        );
      case 'LogicalExpression': {
        if (value.operator === '&&') {
          if (isAlwaysTruthyExpression(value.left)) {
            return this.applySpreadValue(value.right, scope, position, new Set(seen), refused);
          }
          return (
            refused && this.applySpreadValue(value.right, scope, position, new Set(seen), refused)
          );
        }
        if (value.operator === '||' && isAlwaysTruthyExpression(value.left)) {
          return this.applySpreadValue(value.left, scope, position, new Set(seen), refused);
        }
        return (
          this.applySpreadValue(value.left, scope, position, new Set(seen), refused) &&
          this.applySpreadValue(value.right, scope, position, new Set(seen), refused)
        );
      }
      default:
        return false;
    }
  }

  analyzeOptionPaths(node, scope, position, seen = new Set()) {
    const value = unwrap(node);
    if (!value) return [{ credentialed: false, refused: false }];
    switch (value.type) {
      case 'ObjectExpression':
        return [
          {
            credentialed: this.optionsAreCredentialed(value, scope, position, new Set()),
            refused: this.applySpreadObject(value, scope, position, new Set(), false),
          },
        ];
      case 'Identifier': {
        const binding = this.resolveBinding(value.name, scope);
        if (!binding) return [{ credentialed: false, refused: false }];
        if (seen.has(binding)) return [{ credentialed: false, refused: false }];
        seen.add(binding);
        const effective = this.resolveEffectiveBinding(binding, position);
        const paths = [];
        for (const candidate of effective.candidates) {
          let candidatePaths = [];
          if (candidate.init) {
            const projected = this.projectCandidateInit(candidate, new Set(seen));
            if (projected) {
              candidatePaths.push(
                ...this.analyzeOptionPaths(
                  projected.node,
                  projected.scope,
                  projected.pos,
                  new Set(seen)
                )
              );
            }
          }
          if (candidate.parameterInitial) {
            this.forEachCallerArgument(binding, (argNode, argScope, argPos) => {
              candidatePaths.push(
                ...this.analyzeOptionPaths(argNode, argScope, argPos, new Set(seen))
              );
            });
          }
          if (candidatePaths.length === 0) {
            candidatePaths = [{ credentialed: false, refused: false }];
          }
          for (const assignment of candidate.memberAssignments) {
            for (const path of candidatePaths) {
              if (
                assignment.property === 'headers' &&
                this.expressionHasCredentialHeaders(
                  assignment.right,
                  assignment.scope,
                  assignment.start,
                  new Set()
                )
              ) {
                path.credentialed = true;
              } else if (
                assignment.property === 'credentials' &&
                this.credentialsIncluded(assignment.right, assignment.scope, assignment.start)
              ) {
                path.credentialed = true;
              } else if (assignment.property === 'redirect') {
                const rightRefuses = this.isRefusalLiteral(
                  assignment.right,
                  assignment.scope,
                  assignment.start,
                  new Set()
                );
                const refuses =
                  assignment.operator === '=' ? rightRefuses : path.refused && rightRefuses;
                path.refused = assignment.conditional ? path.refused && refuses : refuses;
              } else if (assignment.property === null) {
                path.refused = false;
              }
            }
          }
          paths.push(...candidatePaths);
        }
        return paths;
      }
      case 'ConditionalExpression':
        return [
          ...this.analyzeOptionPaths(value.consequent, scope, position, new Set(seen)),
          ...this.analyzeOptionPaths(value.alternate, scope, position, new Set(seen)),
        ];
      case 'LogicalExpression':
        return [
          ...this.analyzeOptionPaths(value.left, scope, position, new Set(seen)),
          ...this.analyzeOptionPaths(value.right, scope, position, new Set(seen)),
        ];
      case 'AwaitExpression':
        return this.analyzeOptionPaths(value.argument, scope, position, new Set(seen));
      default:
        return [{ credentialed: false, refused: false }];
    }
  }

  analyzeOptions(node, scope, position, seen = new Set()) {
    const paths = this.analyzeOptionPaths(node, scope, position, seen);
    let credentialed = false;
    for (const path of paths) {
      if (!path.credentialed) continue;
      credentialed = true;
      if (!path.refused) return 'missing';
    }
    return credentialed ? 'valid' : 'none';
  }

  callMissingRedirect(node, optionNodes, scope) {
    for (const option of optionNodes) {
      if (!option) continue;
      if (option.type === 'SpreadElement') return true;
      if (this.analyzeOptions(option, scope, node.start, new Set()) === 'missing') return true;
    }
    return false;
  }

  violatingCalls() {
    const calls = [];
    for (const entry of this.callNodes) {
      const { node, scope, position } = entry;
      if (node.type === 'CallExpression') {
        if (this.isFetchLikeExpression(node.callee, scope, position)) {
          if (this.callMissingRedirect(node, [node.arguments[1]], scope)) calls.push(node);
          continue;
        }
        if (this.isFetchWithTimeoutExpression(node.callee, scope, position)) {
          if (this.callMissingRedirect(node, [node.arguments[1], node.arguments[2]], scope)) {
            calls.push(node);
          }
          continue;
        }
      } else if (node.type === 'NewExpression') {
        if (this.isRequestExpression(node.callee, scope, position)) {
          if (this.callMissingRedirect(node, [node.arguments[1]], scope)) calls.push(node);
        }
      }
    }
    calls.sort((left, right) => left.start - right.start);
    return calls;
  }
}

export function violations(files, waivers = baseline) {
  const remaining = [...waivers];
  const errors = [];
  for (const [path, source] of files) {
    const { program, errors: parseErrors } = parseSync(path, source);
    if (parseErrors.length > 0) {
      for (const error of parseErrors) {
        const start = error.labels?.[0]?.start ?? 0;
        const line = source.slice(0, start).split('\n').length;
        errors.push(`Unable to parse ${path}:${line}: ${error.message}`);
      }
      continue;
    }
    const calls = new SourceAnalyzer(program).violatingCalls();
    for (const call of calls) {
      const line = source.slice(0, call.start).split('\n').length;
      const key = `${RULE} ${path}:${line}`;
      const waiverIndex = remaining.indexOf(key);
      if (waiverIndex === -1) {
        errors.push(`Unwaived ${key}`);
      } else {
        remaining.splice(waiverIndex, 1);
      }
    }
  }
  return errors.concat(remaining.map(entry => `Remove stale waiver: ${entry}`));
}

function listScriptFiles(directory) {
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  );
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) files.push(...listScriptFiles(path));
      continue;
    }
    if (!CODE_EXTENSIONS.some(extension => entry.name.endsWith(extension))) continue;
    if (/\.(?:test|spec)[.-]/.test(entry.name)) continue;
    files.push(path);
  }
  return files;
}

export function* trackedSources(root = DEFAULT_ROOT) {
  for (const file of listScriptFiles(join(root, 'scripts'))) {
    yield [relative(root, file).replaceAll('\\', '/'), readFileSync(file, 'utf8')];
  }
}

export function run(files = trackedSources()) {
  const errors = violations(files);
  for (const error of errors) console.error(error);
  return errors.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  process.exitCode = run();
}
