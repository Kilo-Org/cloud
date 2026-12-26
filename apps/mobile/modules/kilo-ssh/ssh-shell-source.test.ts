/* eslint-disable import/no-nodejs-modules, max-lines, max-classes-per-file -- the compile check shells out to the Swift toolchain, which only a Node test can do; the Swift source interpreter and lifecycle suite stay together */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { expect, it } from 'vitest';

import { swiftToolchain, type SwiftToolchain } from '../../src/test/swift-toolchain';

const source = readFileSync(new URL('ios/SshShellSource.swift', import.meta.url), 'utf8');
const toolchain = swiftToolchain();

function runSwiftShellChecks([command, ...compilerArgs]: SwiftToolchain): void {
  const directory = mkdtempSync(join(tmpdir(), 'ssh-shell-source-'));
  const binary = join(directory, 'shell-source-tests');
  try {
    execFileSync(command, [
      ...compilerArgs,
      '-parse-as-library',
      fileURLToPath(new URL('ios/Terminal/TerminalByteSource.swift', import.meta.url)),
      fileURLToPath(new URL('ios/SshShellSource.swift', import.meta.url)),
      fileURLToPath(new URL('tests/SshShellSourceTests.swift', import.meta.url)),
      '-o',
      binary,
    ]);
    expect(execFileSync(binary, { encoding: 'utf8' })).toContain('all checks passed');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Hosts without a Swift compiler still execute the production Swift lifecycle
// methods through this small source interpreter, so the tests below verify
// runtime behavior instead of pinning implementation text. The native harness
// above remains the compiler-backed check on Apple hosts.
type Token = { kind: 'word' | 'number' | 'string' | 'symbol'; value: string };

type SwiftType =
  | { kind: 'named'; name: string; optional: boolean }
  | { kind: 'array'; element: SwiftType; optional: boolean }
  | {
      kind: 'tuple';
      labels: (string | undefined)[];
      elements: SwiftType[];
      optional: boolean;
    }
  | { kind: 'function'; optional: boolean };

type SwiftExpr =
  | { kind: 'literal'; value: unknown }
  | { kind: 'ident'; name: string }
  | { kind: 'member'; object: SwiftExpr; name: string; optional: boolean }
  | {
      kind: 'call';
      callee: SwiftExpr;
      args: SwiftExpr[];
      labels: (string | undefined)[];
      trailingClosure?: boolean;
    }
  | { kind: 'subscript'; object: SwiftExpr; index: SwiftExpr }
  | { kind: 'unary'; op: string; value: SwiftExpr }
  | { kind: 'binary'; op: string; left: SwiftExpr; right: SwiftExpr }
  | { kind: 'ternary'; cond: SwiftExpr; whenTrue: SwiftExpr; otherwise: SwiftExpr }
  | { kind: 'closure'; body: SwiftStmt[] }
  | { kind: 'tuple'; elements: SwiftExpr[] }
  | { kind: 'array'; elements: SwiftExpr[] }
  | { kind: 'cast'; value: SwiftExpr; typeName: string; optional: boolean }
  | { kind: 'try'; value: SwiftExpr; optional: boolean }
  | { kind: 'await'; value: SwiftExpr }
  | { kind: 'force'; value: SwiftExpr };

type SwiftCondition =
  | { kind: 'binding'; name: string; value?: SwiftExpr }
  | { kind: 'expr'; value: SwiftExpr };

type SwiftStmt =
  | { kind: 'decl'; name: string; type?: SwiftType; value?: SwiftExpr }
  | { kind: 'assign'; target: SwiftExpr; op: '=' | '+=' | '-='; value: SwiftExpr }
  | { kind: 'expr'; value: SwiftExpr }
  | { kind: 'guard'; conditions: SwiftCondition[]; elseBody: SwiftStmt[] }
  | {
      kind: 'if';
      conditions: SwiftCondition[];
      thenBody: SwiftStmt[];
      elseBody?: SwiftStmt[];
    }
  | { kind: 'return'; value?: SwiftExpr }
  | { kind: 'defer'; body: SwiftStmt[] }
  | { kind: 'doCatch'; doBody: SwiftStmt[]; catchBody: SwiftStmt[] };

type SwiftParam = { external: string; internal: string; type: SwiftType };

type SwiftFunction = {
  name: string;
  params: SwiftParam[];
  body: SwiftStmt[];
  isStatic: boolean;
};

type SwiftProperty = {
  name: string;
  type?: SwiftType;
  initializer?: SwiftExpr;
  getter?: SwiftStmt[];
  isStatic: boolean;
  isLet: boolean;
};

type SwiftClass = {
  name: string;
  properties: Map<string, SwiftProperty>;
  functions: Map<string, SwiftFunction>;
};

const MULTI_CHAR_OPERATORS = [
  '...',
  '?.',
  '->',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '+=',
  '-=',
] as const;

const MEMBER_MODIFIERS = new Set([
  'private',
  'fileprivate',
  'internal',
  'public',
  'open',
  'final',
  'override',
  'static',
  'lazy',
  'weak',
]);

const CAST_PRECEDENCE = 50;

const BINARY_PRECEDENCE: Record<string, number> = {
  '||': 10,
  '&&': 20,
  '==': 30,
  '!=': 30,
  '<': 30,
  '<=': 30,
  '>': 30,
  '>=': 30,
  '??': 40,
  '+': 60,
  '-': 60,
  '*': 70,
  '/': 70,
};

function unescapeChar(escaped: string): string {
  if (escaped === 'n') {
    return '\n';
  }
  if (escaped === 't') {
    return '\t';
  }
  return escaped;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? '';
    if (/\s/.test(char)) {
      index += 1;
    } else if (text.startsWith('//', index)) {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline + 1;
    } else if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else if (char === '"') {
      let value = '';
      index += 1;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\' && index + 1 < text.length) {
          value += unescapeChar(text[index + 1] ?? '');
          index += 2;
        } else {
          value += text[index] ?? '';
          index += 1;
        }
      }
      index += 1;
      tokens.push({ kind: 'string', value });
    } else if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_$]/.test(text[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'word', value: text.slice(index, end) });
      index = end;
    } else if (/[0-9]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[0-9]/.test(text[end] ?? '')) {
        end += 1;
      }
      tokens.push({ kind: 'number', value: text.slice(index, end) });
      index = end;
    } else {
      let operator: string | undefined = undefined;
      for (const candidate of MULTI_CHAR_OPERATORS) {
        if (text.startsWith(candidate, index)) {
          operator = candidate;
          break;
        }
      }
      if (operator !== undefined) {
        tokens.push({ kind: 'symbol', value: operator });
        index += operator.length;
      } else {
        tokens.push({ kind: 'symbol', value: char });
        index += 1;
      }
    }
  }
  tokens.push({ kind: 'symbol', value: '<eof>' });
  return tokens;
}

function parseSwift(text: string): SwiftClass[] {
  const tokens = tokenize(text);
  let index = 0;
  let allowTrailingClosure = true;

  const current = (): Token => tokens[index] ?? { kind: 'symbol', value: '<eof>' };
  const lookahead = (offset: number): Token =>
    tokens[index + offset] ?? { kind: 'symbol', value: '<eof>' };
  const advance = (): Token => {
    const token = current();
    if (token.kind === 'symbol' && token.value === '<eof>') {
      throw new Error('unexpected end of Swift source');
    }
    index += 1;
    return token;
  };
  const isSymbol = (value: string): boolean => {
    const token = current();
    return token.kind === 'symbol' && token.value === value;
  };
  const isWord = (value: string): boolean => {
    const token = current();
    return token.kind === 'word' && token.value === value;
  };
  const expectSymbol = (value: string): void => {
    if (!isSymbol(value)) {
      throw new Error(`expected ${value}, found ${current().value}`);
    }
    advance();
  };
  const expectWord = (): string => {
    const token = current();
    if (token.kind !== 'word') {
      throw new Error(`expected identifier, found ${token.value}`);
    }
    advance();
    return token.value;
  };

  function applyOptional(type: SwiftType): SwiftType {
    let optional = false;
    while (isSymbol('?')) {
      advance();
      optional = true;
    }
    return optional ? { ...type, optional: true } : type;
  }

  function parseType(): SwiftType {
    while (isSymbol('@')) {
      advance();
      expectWord();
    }
    while (isWord('inout')) {
      advance();
    }
    if (isSymbol('(')) {
      advance();
      const labels: (string | undefined)[] = [];
      const elements: SwiftType[] = [];
      while (!isSymbol(')')) {
        let label: string | undefined = undefined;
        if (current().kind === 'word' && lookahead(1).value === ':') {
          label = expectWord();
          expectSymbol(':');
        }
        elements.push(parseType());
        labels.push(label);
        if (isSymbol(',')) {
          advance();
        } else {
          break;
        }
      }
      expectSymbol(')');
      if (isSymbol('->')) {
        advance();
        parseType();
        return applyOptional({ kind: 'function', optional: false });
      }
      return applyOptional({ kind: 'tuple', labels, elements, optional: false });
    }
    if (isSymbol('[')) {
      advance();
      const element = parseType();
      expectSymbol(']');
      return applyOptional({ kind: 'array', element, optional: false });
    }
    const name = expectWord();
    return applyOptional({ kind: 'named', name, optional: false });
  }

  function parseParams(): SwiftParam[] {
    expectSymbol('(');
    const params: SwiftParam[] = [];
    while (!isSymbol(')')) {
      const names: string[] = [];
      while (!isSymbol(':') && !isSymbol(',') && !isSymbol(')')) {
        names.push(expectWord());
      }
      if (names.length === 0) {
        throw new Error('parameter is missing a name');
      }
      expectSymbol(':');
      const type = parseType();
      const external = names[0] ?? '_';
      const internal = names.length > 1 ? (names[1] ?? external) : external;
      params.push({ external, internal, type });
      if (isSymbol(',')) {
        advance();
      } else {
        break;
      }
    }
    expectSymbol(')');
    return params;
  }

  function parseBlock(): SwiftStmt[] {
    expectSymbol('{');
    const statements: SwiftStmt[] = [];
    while (!isSymbol('}')) {
      if (isSymbol(';')) {
        advance();
      } else {
        statements.push(parseStatement());
      }
    }
    expectSymbol('}');
    return statements;
  }

  function parseBody(): SwiftStmt[] {
    const body = parseBlock();
    const onlyStatement = body.length === 1 ? body[0] : undefined;
    if (onlyStatement?.kind === 'expr') {
      return [{ kind: 'return', value: onlyStatement.value }];
    }
    return body;
  }

  function parseConditions(): SwiftCondition[] {
    const conditions: SwiftCondition[] = [];
    for (;;) {
      if (isWord('let') || isWord('var')) {
        advance();
        const name = expectWord();
        let value: SwiftExpr | undefined = undefined;
        if (isSymbol('=')) {
          advance();
          value = parseExpr();
        }
        conditions.push({ kind: 'binding', name, value });
      } else {
        conditions.push({ kind: 'expr', value: parseExpr() });
      }
      if (!isSymbol(',')) {
        break;
      }
      advance();
    }
    return conditions;
  }

  function parseStatement(): SwiftStmt {
    if (isWord('let') || isWord('var')) {
      advance();
      const name = expectWord();
      let type: SwiftType | undefined = undefined;
      if (isSymbol(':')) {
        advance();
        type = parseType();
      }
      let value: SwiftExpr | undefined = undefined;
      if (isSymbol('=')) {
        advance();
        value = parseExpr();
      }
      return { kind: 'decl', name, type, value };
    }
    if (isWord('guard')) {
      advance();
      const previous = allowTrailingClosure;
      allowTrailingClosure = false;
      const conditions = parseConditions();
      allowTrailingClosure = previous;
      if (!isWord('else')) {
        throw new Error(`expected else in guard, found ${current().value}`);
      }
      advance();
      return { kind: 'guard', conditions, elseBody: parseBlock() };
    }
    if (isWord('if')) {
      advance();
      const previous = allowTrailingClosure;
      allowTrailingClosure = false;
      const conditions = parseConditions();
      allowTrailingClosure = previous;
      const thenBody = parseBlock();
      let elseBody: SwiftStmt[] | undefined = undefined;
      if (isWord('else')) {
        advance();
        elseBody = isWord('if') ? [parseStatement()] : parseBlock();
      }
      return { kind: 'if', conditions, thenBody, elseBody };
    }
    if (isWord('return')) {
      advance();
      if (isSymbol('}') || isSymbol(';') || isSymbol('<eof>')) {
        return { kind: 'return' };
      }
      return { kind: 'return', value: parseExpr() };
    }
    if (isWord('defer')) {
      advance();
      return { kind: 'defer', body: parseBlock() };
    }
    if (isWord('do')) {
      advance();
      const doBody = parseBlock();
      if (!isWord('catch')) {
        throw new Error(`expected catch after do block, found ${current().value}`);
      }
      advance();
      while (!isSymbol('{')) {
        advance();
      }
      return { kind: 'doCatch', doBody, catchBody: parseBlock() };
    }
    const target = parseExpr();
    if (isSymbol('=') || isSymbol('+=') || isSymbol('-=')) {
      const op = advance().value as '=' | '+=' | '-=';
      return { kind: 'assign', target, op, value: parseExpr() };
    }
    return { kind: 'expr', value: target };
  }

  function parsePostfix(start: SwiftExpr): SwiftExpr {
    let node = start;
    for (;;) {
      if (isSymbol('?.')) {
        advance();
        const name = expectWord();
        node = { kind: 'member', object: node, name, optional: true };
      } else if (isSymbol('.')) {
        advance();
        const name = expectWord();
        node = { kind: 'member', object: node, name, optional: false };
      } else if (isSymbol('(')) {
        advance();
        const args: SwiftExpr[] = [];
        const labels: (string | undefined)[] = [];
        while (!isSymbol(')')) {
          let label: string | undefined = undefined;
          if (current().kind === 'word' && lookahead(1).value === ':') {
            label = advance().value;
            advance();
          }
          labels.push(label);
          args.push(parseExpr());
          if (!isSymbol(',')) {
            break;
          }
          advance();
        }
        expectSymbol(')');
        node = { kind: 'call', callee: node, args, labels };
      } else if (isSymbol('[')) {
        advance();
        const subscript = parseExpr();
        expectSymbol(']');
        node = { kind: 'subscript', object: node, index: subscript };
      } else if (isSymbol('{') && allowTrailingClosure && node.kind === 'member') {
        node = {
          kind: 'call',
          callee: node,
          args: [parseClosure()],
          labels: [undefined],
          trailingClosure: true,
        };
      } else if (isSymbol('!')) {
        advance();
        node = { kind: 'force', value: node };
      } else {
        break;
      }
    }
    return node;
  }

  function parseClosure(): SwiftExpr {
    return { kind: 'closure', body: parseBody() };
  }

  function parsePrimary(): SwiftExpr {
    const token = current();
    if (token.kind === 'number') {
      advance();
      return { kind: 'literal', value: Number(token.value) };
    }
    if (token.kind === 'string') {
      advance();
      return { kind: 'literal', value: token.value };
    }
    if (token.kind === 'word') {
      advance();
      if (token.value === 'nil') {
        return { kind: 'literal', value: null };
      }
      if (token.value === 'true') {
        return { kind: 'literal', value: true };
      }
      if (token.value === 'false') {
        return { kind: 'literal', value: false };
      }
      return { kind: 'ident', name: token.value };
    }
    if (isSymbol('(')) {
      advance();
      if (isSymbol(')')) {
        advance();
        return { kind: 'tuple', elements: [] };
      }
      const elements = [parseExpr()];
      while (isSymbol(',')) {
        advance();
        elements.push(parseExpr());
      }
      expectSymbol(')');
      if (elements.length === 1) {
        return elements[0] ?? { kind: 'literal', value: null };
      }
      return { kind: 'tuple', elements };
    }
    if (isSymbol('[')) {
      advance();
      const elements: SwiftExpr[] = [];
      while (!isSymbol(']')) {
        elements.push(parseExpr());
        if (!isSymbol(',')) {
          break;
        }
        advance();
      }
      expectSymbol(']');
      return { kind: 'array', elements };
    }
    if (isSymbol('{')) {
      return parseClosure();
    }
    throw new Error(`unexpected token ${token.value}`);
  }

  function parseUnary(): SwiftExpr {
    if (isWord('try')) {
      advance();
      let optional = false;
      if (isSymbol('?') || isSymbol('!')) {
        optional = advance().value === '?';
      }
      return { kind: 'try', value: parseUnary(), optional };
    }
    if (isWord('await')) {
      advance();
      return { kind: 'await', value: parseUnary() };
    }
    if (isSymbol('!') || isSymbol('-')) {
      const op = advance().value;
      return { kind: 'unary', op, value: parseUnary() };
    }
    return parsePostfix(parsePrimary());
  }

  function parseBinary(minPrecedence: number): SwiftExpr {
    let left = parseUnary();
    for (;;) {
      const token = current();
      if (token.kind === 'word' && token.value === 'as') {
        if (CAST_PRECEDENCE < minPrecedence) {
          break;
        }
        advance();
        let optional = false;
        if (isSymbol('?') || isSymbol('!')) {
          optional = advance().value === '?';
        }
        const type = parseType();
        left = {
          kind: 'cast',
          value: left,
          typeName: type.kind === 'named' ? type.name : '',
          optional,
        };
      } else {
        const precedence = BINARY_PRECEDENCE[token.value];
        if (precedence === undefined || precedence < minPrecedence) {
          break;
        }
        advance();
        const right = parseBinary(token.value === '??' ? precedence : precedence + 1);
        left = { kind: 'binary', op: token.value, left, right };
      }
    }
    return left;
  }

  function parseExpr(): SwiftExpr {
    const condition = parseBinary(1);
    if (isSymbol('?')) {
      advance();
      const whenTrue = parseExpr();
      expectSymbol(':');
      const otherwise = parseExpr();
      return { kind: 'ternary', cond: condition, whenTrue, otherwise };
    }
    return condition;
  }

  function parseMember(): void {
    const modifiers: string[] = [];
    while (current().kind === 'word' && MEMBER_MODIFIERS.has(current().value)) {
      modifiers.push(advance().value);
    }
    const isStatic = modifiers.includes('static') || modifiers.includes('class');
    if (isWord('init')) {
      advance();
      const params = parseParams();
      while (isWord('async') || isWord('throws') || isWord('rethrows')) {
        advance();
      }
      functions.set('init', { name: 'init', params, body: parseBody(), isStatic });
      return;
    }
    if (isWord('func')) {
      advance();
      const name = expectWord();
      const params = parseParams();
      while (isWord('async') || isWord('throws') || isWord('rethrows')) {
        advance();
      }
      if (isSymbol('->')) {
        advance();
        parseType();
      }
      functions.set(name, { name, params, body: parseBody(), isStatic });
      return;
    }
    if (isWord('let') || isWord('var')) {
      const isLet = advance().value === 'let';
      const name = expectWord();
      let type: SwiftType | undefined = undefined;
      if (isSymbol(':')) {
        advance();
        type = parseType();
      }
      let initializer: SwiftExpr | undefined = undefined;
      let getter: SwiftStmt[] | undefined = undefined;
      if (isSymbol('=')) {
        advance();
        initializer = parseExpr();
      } else if (!isLet && isSymbol('{')) {
        getter = parseBody();
      }
      properties.set(name, { name, type, initializer, getter, isStatic, isLet });
      return;
    }
    throw new Error(`unexpected member token ${current().value}`);
  }

  const functions = new Map<string, SwiftFunction>();
  const properties = new Map<string, SwiftProperty>();

  function parseClass(): SwiftClass {
    if (isWord('class') || isWord('struct')) {
      advance();
    }
    const name = expectWord();
    while (!isSymbol('{')) {
      advance();
    }
    expectSymbol('{');
    functions.clear();
    properties.clear();
    while (!isSymbol('}')) {
      parseMember();
    }
    expectSymbol('}');
    return { name, properties: new Map(properties), functions: new Map(functions) };
  }

  const classes: SwiftClass[] = [];
  while (current().kind !== 'symbol' || current().value !== '<eof>') {
    if (isWord('import')) {
      advance();
      expectWord();
    } else if (current().kind === 'word' && MEMBER_MODIFIERS.has(current().value)) {
      advance();
    } else if (isWord('class') || isWord('struct')) {
      classes.push(parseClass());
    } else {
      throw new Error(`unexpected top-level token ${current().value}`);
    }
  }
  return classes;
}

class SwiftTuple {
  readonly values: unknown[];
  readonly labels: (string | undefined)[];

  constructor(values: unknown[], labels: (string | undefined)[]) {
    this.values = values;
    this.labels = labels;
  }
}

class SwiftObject {
  readonly slots = new Map<string, SwiftSlot>();
  readonly cls: SwiftClass;

  constructor(cls: SwiftClass) {
    this.cls = cls;
  }
}

type SwiftSlot = {
  value: unknown;
  type?: SwiftType;
  getter?: SwiftStmt[];
  isLet: boolean;
};

class SwiftClassRuntime {
  readonly staticSlots = new Map<string, SwiftSlot>();
  readonly decl: SwiftClass;

  constructor(decl: SwiftClass) {
    this.decl = decl;
  }
}

class ExecutionState {
  readonly defers: { body: SwiftStmt[]; env: Env }[] = [];
}

class ReturnSignal extends Error {
  readonly value: unknown;

  constructor(value: unknown) {
    super('return');
    this.value = value;
  }
}

class Env {
  private readonly bindings = new Map<string, unknown>();
  readonly parent: Env | undefined;

  constructor(parent?: Env) {
    this.parent = parent;
  }

  define(name: string, value: unknown): void {
    this.bindings.set(name, value);
  }

  lookup(name: string): { found: boolean; value?: unknown } {
    if (this.bindings.has(name)) {
      return { found: true, value: this.bindings.get(name) };
    }
    return this.parent?.lookup(name) ?? { found: false };
  }

  assign(name: string, value: unknown): boolean {
    if (this.bindings.has(name)) {
      this.bindings.set(name, value);
      return true;
    }
    return this.parent?.assign(name, value) ?? false;
  }
}

function createLock(): { lock: () => void; unlock: () => void } {
  return {
    lock: () => undefined,
    unlock: () => undefined,
  };
}

const isNil = (value: unknown): boolean => value === null || value === undefined;

type ErrorConstructor = new (...args: never[]) => Error;

function isErrorConstructor(value: unknown): value is ErrorConstructor {
  if (typeof value !== 'function') {
    return false;
  }
  if (value === Error) {
    return true;
  }
  const prototype: unknown = value.prototype;
  return prototype instanceof Error;
}

function selfBinding(env: Env): SwiftObject | undefined {
  const binding = env.lookup('self');
  return binding.found && binding.value instanceof SwiftObject ? binding.value : undefined;
}

function callValue(callee: unknown, receiver: unknown, args: unknown[]): unknown {
  if (typeof callee !== 'function') {
    throw new TypeError(`value is not callable: ${String(callee)}`);
  }
  if (Function.prototype.toString.call(callee).startsWith('class ')) {
    return Reflect.construct(callee, args);
  }
  return (callee as (...callArgs: unknown[]) => unknown).apply(receiver, args);
}

function hasMember(object: SwiftObject, name: string): boolean {
  return object.slots.has(name) || object.cls.functions.has(name);
}

function coerceToType(value: unknown, type: SwiftType | undefined): unknown {
  if (type?.kind === 'tuple' && value instanceof SwiftTuple) {
    return new SwiftTuple(value.values, type.labels);
  }
  return value;
}

function applyAssignment(current: unknown, right: unknown, op: '=' | '+=' | '-='): unknown {
  if (op === '+=' && typeof current === 'number' && typeof right === 'number') {
    return current + right;
  }
  if (op === '-=' && typeof current === 'number' && typeof right === 'number') {
    return current - right;
  }
  return right;
}

function setMember(object: unknown, name: string, value: unknown): void {
  if (object instanceof SwiftObject) {
    const slot = object.slots.get(name);
    if (slot === undefined) {
      throw new Error(`unknown property ${name} on ${object.cls.name}`);
    }
    slot.value = coerceToType(value, slot.type);
    return;
  }
  if (object === null || object === undefined) {
    throw new Error(`cannot set ${name} on nil`);
  }
  (object as Record<string, unknown>)[name] = value;
}

function validateCallLabels(
  name: string,
  params: SwiftParam[],
  call: { labels: (string | undefined)[]; trailingClosure?: boolean }
): void {
  for (const [index, label] of call.labels.entries()) {
    const param = params[index];
    if (param === undefined) {
      throw new Error(`too many arguments for ${name}`);
    }
    if (!(call.trailingClosure === true && index === call.labels.length - 1)) {
      const expected = param.external === '_' ? undefined : param.external;
      if (label !== expected) {
        throw new Error(
          `argument ${index + 1} of ${name} has label ${label ?? '_'}, expected ${expected ?? '_'}`
        );
      }
    }
  }
  if (call.labels.length < params.length) {
    throw new Error(`${name} expects ${params.length} arguments, received ${call.labels.length}`);
  }
}

function defaultForType(type: SwiftType | undefined): unknown {
  if (type === undefined || type.optional) {
    return null;
  }
  if (type.kind === 'array') {
    return [];
  }
  if (type.kind === 'named') {
    if (type.name === 'Bool') {
      return false;
    }
    if (type.name === 'Int' || type.name === 'UInt32' || type.name === 'UInt') {
      return 0;
    }
    if (type.name === 'String') {
      return '';
    }
  }
  return null;
}

class SwiftRuntime {
  private readonly classes = new Map<string, SwiftClass>();
  private readonly classRuntimes = new Map<string, SwiftClassRuntime>();
  private readonly swiftErrorTypes: ErrorConstructor[] = [];
  private readonly root = new Env();

  constructor(swiftSource: string, globals: Record<string, unknown>) {
    for (const cls of parseSwift(swiftSource)) {
      this.classes.set(cls.name, cls);
    }
    for (const value of Object.values(globals)) {
      if (isErrorConstructor(value)) {
        this.swiftErrorTypes.push(value);
      }
    }
    const builtins: Record<string, unknown> = {
      NSLock: createLock,
      UInt32: (value: unknown) =>
        typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 4_294_967_295
          ? value
          : null,
      Int: (value: unknown) => (typeof value === 'number' ? Math.trunc(value) : Number(value)),
      Int64: (value: unknown) => (typeof value === 'number' ? Math.trunc(value) : Number(value)),
      String,
      ...globals,
    };
    for (const [name, value] of Object.entries(builtins)) {
      this.root.define(name, value);
    }
    for (const cls of this.classes.values()) {
      this.classRuntimes.set(cls.name, new SwiftClassRuntime(cls));
    }
    for (const runtime of this.classRuntimes.values()) {
      for (const property of runtime.decl.properties.values()) {
        if (property.isStatic) {
          const slot: SwiftSlot = {
            value: defaultForType(property.type),
            type: property.type,
            isLet: property.isLet,
          };
          if (property.initializer !== undefined) {
            const env = new Env(this.root);
            slot.value = coerceToType(
              this.evaluate(property.initializer, env, new ExecutionState()),
              property.type
            );
          }
          runtime.staticSlots.set(property.name, slot);
        }
      }
    }
  }

  instantiate(name: string, args: unknown[] = []): SwiftObject {
    const cls = this.classes.get(name);
    if (cls === undefined) {
      throw new Error(`unknown Swift class ${name}`);
    }
    const object = new SwiftObject(cls);
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(name));
    const state = new ExecutionState();
    for (const property of cls.properties.values()) {
      if (!property.isStatic) {
        const slot: SwiftSlot = {
          value: defaultForType(property.type),
          type: property.type,
          getter: property.getter,
          isLet: property.isLet,
        };
        if (property.initializer !== undefined) {
          slot.value = coerceToType(this.evaluate(property.initializer, env, state), property.type);
        }
        object.slots.set(property.name, slot);
      }
    }
    const init = cls.functions.get('init');
    if (init !== undefined) {
      this.invokeFunction(object, init, args);
    }
    return object;
  }

  callMethod(object: SwiftObject, name: string, args: unknown[] = []): unknown {
    const fn = object.cls.functions.get(name);
    if (fn === undefined) {
      throw new Error(`unknown Swift method ${name}`);
    }
    return this.invokeFunction(object, fn, args);
  }

  getProperty(object: SwiftObject, name: string): unknown {
    return this.getMember(object, name);
  }

  private invokeFunction(
    object: SwiftObject,
    fn: SwiftFunction | { params: SwiftParam[]; body: SwiftStmt[] },
    args: unknown[]
  ): unknown {
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(object.cls.name));
    for (const [paramIndex, param] of fn.params.entries()) {
      env.define(param.internal, args[paramIndex] ?? null);
    }
    return this.runBody(fn.body, env);
  }

  private invokeGetter(object: SwiftObject, getter: SwiftStmt[]): unknown {
    const env = new Env(this.root);
    env.define('self', object);
    env.define('Self', this.classRuntimes.get(object.cls.name));
    return this.runBody(getter, env);
  }

  private runBody(body: SwiftStmt[], env: Env): unknown {
    const state = new ExecutionState();
    let result: unknown = null;
    try {
      this.executeStatements(body, env, state);
    } catch (error) {
      if (!(error instanceof ReturnSignal)) {
        throw error instanceof Error ? error : new Error(String(error));
      }
      result = error.value;
    } finally {
      for (let deferIndex = state.defers.length - 1; deferIndex >= 0; deferIndex -= 1) {
        const deferred = state.defers[deferIndex];
        if (deferred !== undefined) {
          this.executeStatements(deferred.body, deferred.env, state);
        }
      }
    }
    return result;
  }

  private executeClosure(body: SwiftStmt[], capturedEnv: Env, args: unknown[]): unknown {
    const env = new Env(capturedEnv);
    for (const [argIndex, value] of args.entries()) {
      env.define(`$${argIndex}`, value);
    }
    return this.runBody(body, env);
  }

  private executeStatements(statements: SwiftStmt[], env: Env, state: ExecutionState): void {
    for (const statement of statements) {
      this.executeStatement(statement, env, state);
    }
  }

  private executeStatement(statement: SwiftStmt, env: Env, state: ExecutionState): void {
    switch (statement.kind) {
      case 'decl': {
        const value =
          statement.value === undefined
            ? defaultForType(statement.type)
            : this.evaluate(statement.value, env, state);
        env.define(statement.name, value);
        return;
      }
      case 'assign': {
        const right = this.evaluate(statement.value, env, state);
        if (statement.target.kind === 'ident') {
          const name = statement.target.name;
          const current = this.evaluateIdentifier(name, env);
          const value = applyAssignment(current, right, statement.op);
          if (!env.assign(name, value)) {
            const self = selfBinding(env);
            if (self !== undefined) {
              setMember(self, name, value);
              return;
            }
            throw new Error(`cannot assign to ${name}`);
          }
          return;
        }
        if (statement.target.kind === 'member') {
          const object = this.evaluate(statement.target.object, env, state);
          const current = this.getMember(object, statement.target.name);
          const value = applyAssignment(current, right, statement.op);
          setMember(object, statement.target.name, value);
          return;
        }
        throw new Error('unsupported assignment target');
      }
      case 'expr': {
        this.evaluate(statement.value, env, state);
        return;
      }
      case 'guard': {
        for (const condition of statement.conditions) {
          if (condition.kind === 'binding') {
            const raw =
              condition.value === undefined
                ? this.evaluateIdentifier(condition.name, env)
                : this.evaluate(condition.value, env, state);
            if (isNil(raw)) {
              this.executeStatements(statement.elseBody, new Env(env), state);
              return;
            }
            env.define(condition.name, raw);
          } else if (!this.evaluate(condition.value, env, state)) {
            this.executeStatements(statement.elseBody, new Env(env), state);
            return;
          }
        }
        return;
      }
      case 'if': {
        const thenEnv = new Env(env);
        let matched = true;
        for (const condition of statement.conditions) {
          if (condition.kind === 'binding') {
            const raw =
              condition.value === undefined
                ? this.evaluateIdentifier(condition.name, thenEnv)
                : this.evaluate(condition.value, thenEnv, state);
            if (isNil(raw)) {
              matched = false;
              break;
            }
            thenEnv.define(condition.name, raw);
          } else if (!this.evaluate(condition.value, thenEnv, state)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          this.executeStatements(statement.thenBody, thenEnv, state);
        } else if (statement.elseBody !== undefined) {
          this.executeStatements(statement.elseBody, new Env(env), state);
        }
        return;
      }
      case 'return': {
        throw new ReturnSignal(
          statement.value === undefined ? null : this.evaluate(statement.value, env, state)
        );
      }
      case 'defer': {
        state.defers.push({ body: statement.body, env });
        return;
      }
      case 'doCatch': {
        try {
          this.executeStatements(statement.doBody, new Env(env), state);
        } catch (error) {
          if (error instanceof ReturnSignal || !this.isSwiftError(error)) {
            throw error instanceof Error ? error : new Error(String(error));
          }
          const catchEnv = new Env(env);
          catchEnv.define('error', error);
          this.executeStatements(statement.catchBody, catchEnv, state);
        }
        return;
      }
      default: {
        throw new Error('unsupported statement');
      }
    }
  }

  private evaluateIdentifier(name: string, env: Env): unknown {
    const binding = env.lookup(name);
    if (binding.found) {
      return binding.value;
    }
    const self = selfBinding(env);
    if (self !== undefined && hasMember(self, name)) {
      return this.getMember(self, name);
    }
    throw new Error(`unknown identifier ${name}`);
  }

  private isSwiftError(value: unknown): boolean {
    return this.swiftErrorTypes.some(errorType => value instanceof errorType);
  }

  private matchesCastType(value: unknown, typeName: string): boolean {
    if (typeName === 'Int') {
      return typeof value === 'number' && Number.isInteger(value);
    }
    if (typeName === 'UInt' || typeName === 'UInt32') {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        return false;
      }
      return typeName !== 'UInt32' || value <= 4_294_967_295;
    }
    if (typeName === 'String') {
      return typeof value === 'string';
    }
    if (typeName === 'Bool') {
      return typeof value === 'boolean';
    }
    if (typeName === 'Double' || typeName === 'Float') {
      return typeof value === 'number';
    }
    if (this.classes.has(typeName)) {
      return value instanceof SwiftObject && value.cls.name === typeName;
    }
    const typeBinding = this.root.lookup(typeName);
    const candidate = typeBinding.value;
    if (typeBinding.found && typeof candidate === 'function') {
      try {
        return value instanceof candidate;
      } catch {
        return false;
      }
    }
    return false;
  }

  private evaluate(expr: SwiftExpr, env: Env, state: ExecutionState): unknown {
    switch (expr.kind) {
      case 'literal': {
        return expr.value;
      }
      case 'ident': {
        return this.evaluateIdentifier(expr.name, env);
      }
      case 'member': {
        const object = this.evaluate(expr.object, env, state);
        if (expr.optional && isNil(object)) {
          return null;
        }
        return this.getMember(object, expr.name);
      }
      case 'call': {
        if (expr.callee.kind === 'member') {
          const object = this.evaluate(expr.callee.object, env, state);
          if (isNil(object)) {
            if (expr.callee.optional || expr.callee.name === 'map') {
              return null;
            }
            throw new Error(`cannot call ${expr.callee.name} on nil`);
          }
          if (expr.callee.name === 'map' && typeof object === 'number') {
            const closureExpr = expr.args[0];
            if (closureExpr === undefined) {
              return null;
            }
            const closure = this.evaluate(closureExpr, env, state);
            return callValue(closure, undefined, [object]);
          }
          if (object instanceof SwiftObject) {
            const fn = object.cls.functions.get(expr.callee.name);
            if (fn !== undefined) {
              validateCallLabels(expr.callee.name, fn.params, expr);
            }
          }
          const callee = this.getMember(object, expr.callee.name);
          const args = expr.args.map(arg => this.evaluate(arg, env, state));
          return callValue(callee, object, args);
        }
        if (expr.callee.kind === 'ident') {
          const className = expr.callee.name;
          if (this.classes.has(className)) {
            const init = this.classes.get(className)?.functions.get('init');
            if (init !== undefined) {
              validateCallLabels(className, init.params, expr);
            }
            const args = expr.args.map(arg => this.evaluate(arg, env, state));
            return this.instantiate(className, args);
          }
          const self = selfBinding(env);
          if (self !== undefined && !env.lookup(expr.callee.name).found) {
            const fn = self.cls.functions.get(expr.callee.name);
            if (fn !== undefined) {
              validateCallLabels(expr.callee.name, fn.params, expr);
            }
          }
        }
        const callee = this.evaluate(expr.callee, env, state);
        const args = expr.args.map(arg => this.evaluate(arg, env, state));
        return callValue(callee, undefined, args);
      }
      case 'subscript': {
        const object = this.evaluate(expr.object, env, state);
        const index = this.evaluate(expr.index, env, state);
        if (Array.isArray(object) && typeof index === 'number') {
          return object[index] ?? null;
        }
        if (object instanceof Map) {
          return object.get(index) ?? null;
        }
        throw new Error('unsupported subscript');
      }
      case 'unary': {
        const value = this.evaluate(expr.value, env, state);
        if (expr.op === '!') {
          return !value;
        }
        return typeof value === 'number' ? -value : null;
      }
      case 'binary': {
        if (expr.op === '&&') {
          if (!this.evaluate(expr.left, env, state)) {
            return false;
          }
          return Boolean(this.evaluate(expr.right, env, state));
        }
        if (expr.op === '||') {
          if (this.evaluate(expr.left, env, state)) {
            return true;
          }
          return Boolean(this.evaluate(expr.right, env, state));
        }
        if (expr.op === '??') {
          const left = this.evaluate(expr.left, env, state);
          return isNil(left) ? this.evaluate(expr.right, env, state) : left;
        }
        const left = this.evaluate(expr.left, env, state);
        const right = this.evaluate(expr.right, env, state);
        switch (expr.op) {
          case '==': {
            return isNil(left) ? isNil(right) : left === right;
          }
          case '!=': {
            return isNil(left) ? !isNil(right) : left !== right;
          }
          case '+': {
            return typeof left === 'number' && typeof right === 'number'
              ? left + right
              : `${String(left)}${String(right)}`;
          }
          case '-': {
            return Number(left) - Number(right);
          }
          case '*': {
            return Number(left) * Number(right);
          }
          case '/': {
            return Number(left) / Number(right);
          }
          case '<': {
            return Number(left) < Number(right);
          }
          case '<=': {
            return Number(left) <= Number(right);
          }
          case '>': {
            return Number(left) > Number(right);
          }
          case '>=': {
            return Number(left) >= Number(right);
          }
          default: {
            throw new Error(`unsupported operator ${expr.op}`);
          }
        }
      }
      case 'ternary': {
        return this.evaluate(expr.cond, env, state)
          ? this.evaluate(expr.whenTrue, env, state)
          : this.evaluate(expr.otherwise, env, state);
      }
      case 'closure': {
        const body = expr.body;
        return (...args: unknown[]) => this.executeClosure(body, env, args);
      }
      case 'tuple': {
        return new SwiftTuple(
          expr.elements.map(element => this.evaluate(element, env, state)),
          []
        );
      }
      case 'array': {
        return expr.elements.map(element => this.evaluate(element, env, state));
      }
      case 'cast': {
        const value = this.evaluate(expr.value, env, state);
        if (!isNil(value) && this.matchesCastType(value, expr.typeName)) {
          return value;
        }
        if (expr.optional) {
          return null;
        }
        throw new Error(`cannot cast value to ${expr.typeName}`);
      }
      case 'try': {
        try {
          return this.evaluate(expr.value, env, state);
        } catch (error) {
          if (expr.optional && this.isSwiftError(error)) {
            return null;
          }
          throw error instanceof Error ? error : new Error(String(error));
        }
      }
      case 'await': {
        return this.evaluate(expr.value, env, state);
      }
      case 'force': {
        return this.evaluate(expr.value, env, state);
      }
      default: {
        throw new Error('unsupported expression');
      }
    }
  }

  private getMember(object: unknown, name: string): unknown {
    if (object instanceof SwiftObject) {
      const slot = object.slots.get(name);
      if (slot !== undefined) {
        if (slot.getter !== undefined) {
          return this.invokeGetter(object, slot.getter);
        }
        return slot.value;
      }
      const fn = object.cls.functions.get(name);
      if (fn !== undefined) {
        return (...args: unknown[]) => this.invokeFunction(object, fn, args);
      }
      throw new Error(`unknown member ${name} on ${object.cls.name}`);
    }
    if (object instanceof SwiftClassRuntime) {
      const slot = object.staticSlots.get(name);
      if (slot !== undefined) {
        return slot.value;
      }
      throw new Error(`unknown static member ${name}`);
    }
    if (object instanceof SwiftTuple) {
      const numeric = Number(name);
      if (Number.isInteger(numeric)) {
        return object.values[numeric] ?? null;
      }
      const labelIndex = object.labels.indexOf(name);
      if (labelIndex !== -1) {
        return object.values[labelIndex] ?? null;
      }
      throw new Error(`unknown tuple member ${name}`);
    }
    if (Array.isArray(object)) {
      if (name === 'count') {
        return object.length;
      }
      if (name === 'isEmpty') {
        return object.length === 0;
      }
      if (name === 'append') {
        return (value: unknown) => {
          object.push(value);
        };
      }
      if (name === 'forEach') {
        return (fn: unknown) => {
          for (const item of object) {
            callValue(fn, undefined, [item]);
          }
        };
      }
      if (name === 'map') {
        return (fn: unknown) => object.map(item => callValue(fn, undefined, [item]));
      }
    }
    if (object instanceof Uint8Array && name === 'count') {
      return object.length;
    }
    if (typeof object === 'string' && name === 'count') {
      return object.length;
    }
    if (object === null || object === undefined) {
      throw new Error(`cannot read ${name} of nil`);
    }
    const record = object as Record<string, unknown>;
    if (!(name in record)) {
      throw new Error(`unknown member ${name}`);
    }
    return record[name];
  }
}

class TestSshError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(detail);
    this.detail = detail;
  }
}

type RecordingSink = {
  events: string[];
  onData: (bytes: Uint8Array) => void;
  onClosed: (exitStatus: number | null, error: string | null) => void;
};

function data(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function createDelivery(runtime: SwiftRuntime, onTerminated: () => void): SwiftObject {
  return runtime.instantiate('SinkDelivery', [onTerminated]);
}

function createSource(
  runtime: SwiftRuntime,
  delivery: SwiftObject,
  channel: {
    write: (bytes: Uint8Array) => void;
    resize: (cols: number, rows: number) => void;
    shutdown: () => void;
  }
): SwiftObject {
  return runtime.instantiate('SshShellSource', ['shell-1', channel, delivery]);
}

function createSink(events: string[] = []): RecordingSink {
  return {
    events,
    onData: (bytes: Uint8Array) => {
      events.push(`data:${new TextDecoder().decode(bytes)}`);
    },
    onClosed: (exitStatus: number | null, error: string | null) => {
      events.push(`close:${exitStatus ?? 'nil'}:${error ?? 'nil'}`);
    },
  };
}

function createChannel(closed = false) {
  const calls: string[] = [];
  return {
    calls,
    write: () => {
      calls.push('write');
      if (closed) {
        throw new TestSshError('write on closed channel');
      }
    },
    resize: () => {
      calls.push('resize');
      if (closed) {
        throw new TestSshError('resize on closed channel');
      }
    },
    shutdown: () => undefined,
  };
}

let validateShellSizeCalls: [number, number][] = [];

function validateShellSize(cols: number, rows: number) {
  validateShellSizeCalls.push([cols, rows]);
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols <= 0 ||
    rows <= 0 ||
    cols > 4_294_967_295 ||
    rows > 4_294_967_295
  ) {
    throw new TestSshError('cols and rows must be positive integers');
  }
  return { cols, rows };
}

function createRuntime(): SwiftRuntime {
  validateShellSizeCalls = [];
  return new SwiftRuntime(source, { SshError: TestSshError, validateShellSize });
}

it('keeps the first close event and ignores racing closes in SinkDelivery.onClosed', () => {
  const runtime = createRuntime();
  const timeline: string[] = [];
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    timeline.push('terminated');
    terminations += 1;
  });
  const channel = createChannel(true);
  const sshSource = createSource(runtime, delivery, channel);
  const sink = createSink(timeline);

  runtime.callMethod(sshSource, 'setSink', [sink]);
  runtime.callMethod(delivery, 'onClosed', [17, null]);
  runtime.callMethod(sshSource, 'write', [data('a')]);
  runtime.callMethod(sshSource, 'resize', [80, 24]);

  expect(channel.calls).toEqual(['write', 'resize']);
  expect(sink.events).toEqual(['close:17:nil', 'terminated']);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('delivers a pending close once and terminates once when SinkDelivery.bind drains it', () => {
  const runtime = createRuntime();
  const timeline: string[] = [];
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    timeline.push('terminated');
    terminations += 1;
  });
  const sshSource = createSource(runtime, delivery, createChannel());

  runtime.callMethod(delivery, 'onData', [data('ok')]);
  runtime.callMethod(delivery, 'onData', [data('\n')]);
  runtime.callMethod(delivery, 'onClosed', [9, null]);
  runtime.callMethod(delivery, 'onClosed', [null, 'racing close']);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(false);
  expect(terminations).toBe(0);

  const sink = createSink(timeline);
  runtime.callMethod(sshSource, 'setSink', [sink]);
  expect(sink.events).toEqual(['data:ok', 'data:\n', 'close:9:nil', 'terminated']);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(true);
  expect(terminations).toBe(1);

  runtime.callMethod(sshSource, 'setSink', [null]);
  const rebound = createSink();
  runtime.callMethod(sshSource, 'setSink', [rebound]);
  expect(rebound.events).toEqual([]);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('reports terminated only after a sink has received the close and does not replay it', () => {
  const runtime = createRuntime();
  const timeline: string[] = [];
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    timeline.push('terminated');
    terminations += 1;
  });
  const first = createSink(timeline);

  runtime.callMethod(delivery, 'bind', [first]);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(false);
  runtime.callMethod(delivery, 'onClosed', [3, null]);
  runtime.callMethod(delivery, 'onClosed', [null, 'duplicate close']);
  runtime.callMethod(delivery, 'onClosed', [null, 'duplicate close']);
  expect(first.events).toEqual(['close:3:nil', 'terminated']);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(true);
  expect(terminations).toBe(1);

  runtime.callMethod(delivery, 'bind', [null]);
  const second = createSink();
  runtime.callMethod(delivery, 'bind', [second]);
  expect(second.events).toEqual([]);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('reports write and resize channel errors on an open shell with the Swift error message', () => {
  const writeRuntime = createRuntime();
  const writeTimeline: string[] = [];
  let writeTerminations = 0;
  const writeDelivery = createDelivery(writeRuntime, () => {
    writeTimeline.push('terminated');
    writeTerminations += 1;
  });
  const writeSource = createSource(writeRuntime, writeDelivery, createChannel(true));
  const writeSink = createSink(writeTimeline);
  writeRuntime.callMethod(writeSource, 'setSink', [writeSink]);
  writeRuntime.callMethod(writeSource, 'write', [data('a')]);
  expect(writeSink.events).toEqual(['close:nil:write on closed channel', 'terminated']);
  expect(writeRuntime.getProperty(writeSource, 'terminated')).toBe(true);
  expect(writeTerminations).toBe(1);

  const resizeRuntime = createRuntime();
  const resizeTimeline: string[] = [];
  let resizeTerminations = 0;
  const resizeDelivery = createDelivery(resizeRuntime, () => {
    resizeTimeline.push('terminated');
    resizeTerminations += 1;
  });
  const resizeSource = createSource(resizeRuntime, resizeDelivery, createChannel(true));
  const resizeSink = createSink(resizeTimeline);
  resizeRuntime.callMethod(resizeSource, 'setSink', [resizeSink]);
  resizeRuntime.callMethod(resizeSource, 'resize', [80, 24]);
  expect(resizeSink.events).toEqual(['close:nil:resize on closed channel', 'terminated']);
  expect(resizeRuntime.getProperty(resizeSource, 'terminated')).toBe(true);
  expect(resizeTerminations).toBe(1);
});

it('ignores invalid resize dimensions without reaching the channel or terminating the shell', () => {
  const runtime = createRuntime();
  const timeline: string[] = [];
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    timeline.push('terminated');
    terminations += 1;
  });
  const channel = createChannel();
  const sshSource = createSource(runtime, delivery, channel);
  const sink = createSink(timeline);

  runtime.callMethod(sshSource, 'setSink', [sink]);
  runtime.callMethod(sshSource, 'resize', [0, 24]);
  runtime.callMethod(sshSource, 'resize', [80, 0]);
  runtime.callMethod(sshSource, 'resize', [-1, 24]);
  runtime.callMethod(sshSource, 'resize', [80, -1]);
  runtime.callMethod(sshSource, 'resize', [4_294_967_296, 24]);

  expect(channel.calls).toEqual([]);
  expect(sink.events).toEqual([]);
  expect(validateShellSizeCalls).toEqual([
    [0, 24],
    [80, 0],
    [-1, 24],
    [80, -1],
    [4_294_967_296, 24],
  ]);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(false);
  expect(terminations).toBe(0);
});

it('reports non-SshError channel failures with a distinguishable description', () => {
  class OtherError extends Error {
    readonly detail: string;

    constructor(detail: string) {
      super(detail);
      this.name = 'OtherError';
      this.detail = detail;
    }
  }
  const runtime = new SwiftRuntime(source, { SshError: TestSshError, OtherError });
  const timeline: string[] = [];
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    timeline.push('terminated');
    terminations += 1;
  });
  const sshSource = createSource(runtime, delivery, {
    write: () => {
      throw new OtherError('write failed');
    },
    resize: () => undefined,
    shutdown: () => undefined,
  });
  const sink = createSink(timeline);
  runtime.callMethod(sshSource, 'setSink', [sink]);
  runtime.callMethod(sshSource, 'write', [data('a')]);
  expect(sink.events).toEqual(['close:nil:OtherError: write failed', 'terminated']);
  expect(runtime.getProperty(sshSource, 'terminated')).toBe(true);
  expect(terminations).toBe(1);
});

it('forwards live data to a bound sink without buffering it', () => {
  const runtime = createRuntime();
  let terminations = 0;
  const delivery = createDelivery(runtime, () => {
    terminations += 1;
  });
  const sink = createSink();
  runtime.callMethod(delivery, 'bind', [sink]);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(false);

  runtime.callMethod(delivery, 'onData', [data('live')]);
  expect(sink.events).toEqual(['data:live']);
  expect(runtime.getProperty(delivery, 'terminated')).toBe(false);
  expect(terminations).toBe(0);

  runtime.callMethod(delivery, 'bind', [null]);
  const rebound = createSink();
  runtime.callMethod(delivery, 'bind', [rebound]);
  expect(rebound.events).toEqual([]);
});

it('rejects a Swift call whose argument label does not match its declaration', () => {
  const runtime = new SwiftRuntime(
    `class Example {
       func accept(value: Int) -> Int { return value }
       func call() -> Int { return self.accept(other: 1) }
     }`,
    {}
  );
  const example = runtime.instantiate('Example');
  expect(() => runtime.callMethod(example, 'call')).toThrow(
    'argument 1 of accept has label other, expected value'
  );
});

it('rejects a Swift initializer call whose argument label does not match its declaration', () => {
  const runtime = new SwiftRuntime(
    `class ConstructorExample {
       let value: Int
       init(value: Int) { self.value = value }
       func valid() -> Int { return ConstructorExample(value: 4).value }
       func invalid() -> Int { return ConstructorExample(other: 4).value }
     }`,
    {}
  );
  const example = runtime.instantiate('ConstructorExample', [1]);
  expect(runtime.callMethod(example, 'valid')).toBe(4);
  expect(() => runtime.callMethod(example, 'invalid')).toThrow(
    'argument 1 of ConstructorExample has label other, expected value'
  );
});

it('accepts a trailing closure for a labeled Swift method parameter', () => {
  const runtime = new SwiftRuntime(
    `class TrailingClosureExample {
       func run(block: () -> Void) { block() }
       func call() -> Int {
         var ran = 0
         self.run { ran = 1 }
         return ran
       }
     }`,
    {}
  );
  const example = runtime.instantiate('TrailingClosureExample');
  expect(runtime.callMethod(example, 'call')).toBe(1);
});

it('validates implicit self calls only when the callee resolves through self', () => {
  const runtime = new SwiftRuntime(
    `class ShadowedCalleeExample {
       func accept(value: Int) -> Int { return value }
       func call(accept: (Int) -> Int) -> Int { return accept(1) }
       func invalid() -> Int { return accept(other: 1) }
     }`,
    {}
  );
  const example = runtime.instantiate('ShadowedCalleeExample');
  expect(runtime.callMethod(example, 'call', [(value: number) => value + 1])).toBe(2);
  expect(() => runtime.callMethod(example, 'invalid')).toThrow(
    'argument 1 of accept has label other, expected value'
  );
});

it('lets later if conditions read earlier if let bindings', () => {
  const runtime = new SwiftRuntime(
    `class ConditionExample {
       func bound(optional: Int?) -> Int {
         if let value = optional, value > 0 {
           return value
         }
         return 0
       }
       func shadow(optional: Int?, value: Int) -> Int {
         if let value = optional, value > 0 {
           return value
         }
         return 0
       }
     }`,
    {}
  );
  const example = runtime.instantiate('ConditionExample');
  expect(runtime.callMethod(example, 'bound', [7])).toBe(7);
  expect(runtime.callMethod(example, 'bound', [-1])).toBe(0);
  expect(runtime.callMethod(example, 'shadow', [7, -10])).toBe(7);
  expect(runtime.callMethod(example, 'shadow', [-1, 10])).toBe(0);
});

it('rejects negative values when casting to unsigned integer types', () => {
  const runtime = new SwiftRuntime(
    `class UnsignedCastExample {
       func optional(value: Int) -> Int {
         if let cast = value as? UInt {
           return cast
         }
         return 99
       }
       func forced(value: Int) -> Int {
         return value as! UInt
       }
     }`,
    {}
  );
  const example = runtime.instantiate('UnsignedCastExample');
  expect(runtime.callMethod(example, 'optional', [7])).toBe(7);
  expect(runtime.callMethod(example, 'optional', [-1])).toBe(99);
  expect(runtime.callMethod(example, 'forced', [7])).toBe(7);
  expect(() => runtime.callMethod(example, 'forced', [-1])).toThrow('cannot cast value to UInt');
});

it('fails casts to unknown types instead of treating the value as matching', () => {
  const runtime = new SwiftRuntime(
    `class CastExample {
       func check(value: Int) -> Int {
         if let cast = value as? MissingType {
           return cast
         }
         return 0
       }
       func checkBuiltin(value: Int) -> Bool {
         return (value as? Int) != nil
       }
       func forced(value: Int) -> Int {
         return value as! MissingType
       }
     }`,
    {}
  );
  const example = runtime.instantiate('CastExample');
  expect(runtime.callMethod(example, 'check', [5])).toBe(0);
  expect(runtime.callMethod(example, 'checkBuiltin', [5])).toBe(true);
  expect(() => runtime.callMethod(example, 'forced', [5])).toThrow(
    'cannot cast value to MissingType'
  );
});

it('binds casting looser than addition', () => {
  const runtime = new SwiftRuntime(
    `class CastPrecedenceExample {
       func castSum(a: Int, b: Int) -> String? {
         return a + b as? String
       }
     }`,
    {}
  );
  const example = runtime.instantiate('CastPrecedenceExample');
  expect(runtime.callMethod(example, 'castSum', [1, 2])).toBeNull();
});

it('evaluates nil coalescing with Swift precedence and right associativity', () => {
  const swiftSource = `class NilCoalescingExample {
       func check(value: Int?) -> Bool {
         return value ?? 0 == 5
       }
       func chain(left: Int?, middle: Int?, right: Int) -> Int {
         return left ?? middle ?? right
       }
     }`;
  const runtime = new SwiftRuntime(swiftSource, {});
  const example = runtime.instantiate('NilCoalescingExample');
  expect(runtime.callMethod(example, 'check', [5])).toBe(true);
  expect(runtime.callMethod(example, 'check', [3])).toBe(false);
  expect(runtime.callMethod(example, 'chain', [null, null, 9])).toBe(9);

  const chainFunction = parseSwift(swiftSource)[0]?.functions.get('chain');
  expect(chainFunction?.body).toEqual([
    {
      kind: 'return',
      value: {
        kind: 'binary',
        op: '??',
        left: { kind: 'ident', name: 'left' },
        right: {
          kind: 'binary',
          op: '??',
          left: { kind: 'ident', name: 'middle' },
          right: { kind: 'ident', name: 'right' },
        },
      },
    },
  ]);
});

it('rethrows harness failures instead of routing them into Swift catch or try?', () => {
  const runtime = new SwiftRuntime(
    `class DoCatchExample {
       func guarded(channel: Channel) {
         do {
           try channel.fail()
         } catch {
           let swallowed = 1
         }
       }
       func optional(channel: Channel) {
         try? channel.fail()
       }
     }`,
    {}
  );
  const example = runtime.instantiate('DoCatchExample');
  const channel = {
    fail: () => {
      throw new TypeError('harness failure');
    },
  };
  expect(() => runtime.callMethod(example, 'guarded', [channel])).toThrow('harness failure');
  expect(() => runtime.callMethod(example, 'optional', [channel])).toThrow('harness failure');
});

it('routes built-in Error instances into Swift catch and try?', () => {
  const runtime = new SwiftRuntime(
    `class BuiltinErrorExample {
       func guarded(channel: Channel) -> Bool {
         do {
           try channel.fail()
         } catch {
           return true
         }
         return false
       }
       func optional(channel: Channel) -> Bool {
         return (try? channel.fail()) == nil
       }
     }`,
    { SshError: Error }
  );
  const example = runtime.instantiate('BuiltinErrorExample');
  const channel = {
    fail: () => {
      throw new Error('swift failure');
    },
  };
  expect(runtime.callMethod(example, 'guarded', [channel])).toBe(true);
  expect(runtime.callMethod(example, 'optional', [channel])).toBe(true);
});

it('throws instead of looping when a Swift class or catch header is truncated', () => {
  expect(() => new SwiftRuntime('class Broken { func f() { do { } catch } }', {})).toThrow(
    'unexpected end of Swift source'
  );
  expect(() => new SwiftRuntime('class Broken', {})).toThrow('unexpected end of Swift source');
});

// Register the compiler-backed lifecycle checks only when a usable Swift
// toolchain is present; the interpreter checks above run on every host.
if (toolchain !== undefined) {
  it('executes the native SSH shell source lifecycle checks', () => {
    runSwiftShellChecks(toolchain);
  });
}
