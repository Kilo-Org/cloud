/* eslint-disable max-lines, max-classes-per-file, curly, no-continue, typescript/no-explicit-any,
   anti-slop/no-known-value-widening, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof,
   typescript/prefer-return-this-type, typescript/no-base-to-string, typescript/only-throw-error,
   typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/consistent-return,
   typescript/no-confusing-void-expression, typescript/no-non-null-assertion,
   typescript/consistent-type-definitions, unicorn/prefer-code-point, unicorn/prefer-string-slice,
   unicorn/consistent-existence-index-check, unicorn/no-useless-spread, unicorn/no-array-for-each,
   unicorn/catch-error-name, unicorn/switch-case-braces, unicorn/number-literal-case,
   default-case, no-bitwise, init-declarations, max-params, no-plusplus, no-loop-func,
   no-fallthrough, no-inline-comments, class-methods-use-this, typescript/parameter-properties,
   typescript/no-extraneous-class, unicorn/prefer-string-replace-all,
   unicorn/prefer-number-properties, unicorn/prefer-at --
   test-only interpreter for the small Java subset used by the terminal device control handler */

// Executes the production Java DCS "+q" handler directly from TerminalEmulator.java.
// The repository already uses the same source-interpreter approach for Swift on
// hosts without a native toolchain (see ssh-shell-source.test.ts). Android hosts
// still compile and run TerminalEmulatorSecurityTest.java with JUnit.

class JChar {
  constructor(readonly code: number) {}
}

class JLong {
  constructor(readonly value: number) {}
  longValue(): number {
    return this.value;
  }
}

class JStringBuilder {
  private value = '';

  append(value: unknown): JStringBuilder {
    this.value += javaString(value);
    return this;
  }

  toString(): string {
    return this.value;
  }

  length(): number {
    return this.value.length;
  }
}

class JavaException extends Error {
  constructor(
    readonly javaType: string,
    message: string
  ) {
    super(message);
  }
}

class BreakSignal {}
class ContinueSignal {}
class ReturnSignal {
  constructor(readonly value: unknown) {}
}

function javaString(value: unknown): string {
  if (value instanceof JChar) return String.fromCharCode(value.code);
  if (value instanceof JLong) return String(value.value);
  if (value === null || value === undefined) return 'null';
  return String(value);
}

function toNumber(value: unknown): number {
  if (value instanceof JChar) return value.code;
  if (value instanceof JLong) return value.value;
  if (typeof value === 'number') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  throw new Error(`cannot coerce ${javaString(value)} to a number`);
}

function toBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('expected a boolean');
  return value;
}

function formatJava(template: string, args: unknown[]): string {
  let index = 0;
  return template.replace(/%0?(\d+)?([Xd])/g, (_match, width: string | undefined, kind: string) => {
    const value = args[index++];
    const numeric = toNumber(value);
    const text = kind === 'X' ? numeric.toString(16).toUpperCase() : String(numeric);
    return width ? text.padStart(Number(width), '0') : text;
  });
}

function javaEquality(left: unknown, right: unknown): boolean {
  if (left === null || right === null || left === undefined || right === undefined) {
    return (left ?? null) === (right ?? null);
  }
  if (typeof left === 'string' || typeof right === 'string') {
    if (typeof left === 'string' && typeof right === 'string') return left === right;
    return false;
  }
  if (typeof left === 'boolean' || typeof right === 'boolean') {
    return toBoolean(left) === toBoolean(right);
  }
  return toNumber(left) === toNumber(right);
}

// --- Tokenizer -----------------------------------------------------------------

type TokenKind = 'ident' | 'number' | 'string' | 'char' | 'op' | 'eof';

interface Token {
  kind: TokenKind;
  value: string;
  pos: number;
}

const MULTI_CHAR_OPS = [
  '>>>',
  '<<',
  '>>',
  '||',
  '&&',
  '<=',
  '>=',
  '==',
  '!=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '++',
  '--',
];

function decodeEscape(source: string, start: number): { text: string; next: number } {
  const escape = source[start];
  if (escape === undefined) throw new Error('unterminated escape');
  if (escape === 'n') return { text: '\n', next: start + 1 };
  if (escape === 'r') return { text: '\r', next: start + 1 };
  if (escape === 't') return { text: '\t', next: start + 1 };
  if (escape === 'b') return { text: '\b', next: start + 1 };
  if (escape === 'f') return { text: '\f', next: start + 1 };
  if (escape === 'u') {
    const hex = source.slice(start + 1, start + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('invalid unicode escape');
    return { text: String.fromCharCode(parseInt(hex, 16)), next: start + 5 };
  }
  if (escape >= '0' && escape <= '7') {
    let end = start + 1;
    let digits = escape;
    while (end < source.length && digits.length < 3 && source[end]! >= '0' && source[end]! <= '7') {
      digits += source[end]!;
      end += 1;
    }
    return { text: String.fromCharCode(parseInt(digits, 8)), next: end };
  }
  return { text: escape, next: start + 1 };
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated block comment');
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let text = '';
      while (i < source.length && source[i] !== quote) {
        if (source[i] === '\\') {
          const decoded = decodeEscape(source, i + 1);
          text += decoded.text;
          i = decoded.next;
        } else {
          text += source[i];
          i += 1;
        }
      }
      if (source[i] !== quote) throw new Error('unterminated literal');
      i += 1;
      tokens.push({ kind: quote === '"' ? 'string' : 'char', value: text, pos: start });
      continue;
    }
    const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(source.slice(i));
    if (ident) {
      tokens.push({ kind: 'ident', value: ident[0], pos: i });
      i += ident[0].length;
      continue;
    }
    const number = /^(?:0[xX][0-9a-fA-F]+|[0-9]+)/.exec(source.slice(i));
    if (number) {
      tokens.push({ kind: 'number', value: number[0], pos: i });
      i += number[0].length;
      continue;
    }
    const multi = MULTI_CHAR_OPS.find(op => source.startsWith(op, i));
    if (multi) {
      if (multi === '>>>') {
        tokens.push({ kind: 'op', value: multi, pos: i });
        i += multi.length;
        continue;
      }
      tokens.push({ kind: 'op', value: multi, pos: i });
      i += multi.length;
      continue;
    }
    tokens.push({ kind: 'op', value: ch, pos: i });
    i += 1;
  }
  tokens.push({ kind: 'eof', value: '', pos: source.length });
  return tokens;
}

// --- Parser --------------------------------------------------------------------

type Expr =
  | { kind: 'literal'; value: unknown }
  | { kind: 'ident'; name: string }
  | { kind: 'member'; object: Expr; name: string }
  | { kind: 'call'; callee: Expr; args: Expr[] }
  | { kind: 'new'; typeName: string; args: Expr[] }
  | { kind: 'cast'; typeName: string; value: Expr }
  | { kind: 'unary'; op: string; value: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'assign'; op: string; target: Expr; value: Expr }
  | { kind: 'postfix'; op: string; target: Expr };

type Stmt =
  | { kind: 'block'; statements: Stmt[] }
  | { kind: 'empty' }
  | { kind: 'expr'; expr: Expr }
  | { kind: 'decl'; name: string; value?: Expr }
  | { kind: 'if'; condition: Expr; thenBody: Stmt; elseBody?: Stmt }
  | { kind: 'for'; init?: Stmt; condition?: Expr; update?: Expr; body: Stmt }
  | { kind: 'foreach'; name: string; iterable: Expr; body: Stmt }
  | { kind: 'switch'; selector: Expr; clauses: { labels: Expr[]; statements: Stmt[] }[] }
  | { kind: 'return'; value?: Expr }
  | { kind: 'break' }
  | { kind: 'continue' };

const PRIMITIVE_TYPES = new Set([
  'boolean',
  'byte',
  'char',
  'short',
  'int',
  'long',
  'float',
  'double',
]);
const ASSIGNMENT_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=']);

class Parser {
  private index = 0;

  constructor(private readonly tokens: Token[]) {}

  parseProgram(): Stmt[] {
    const statements: Stmt[] = [];
    while (this.peek().kind !== 'eof') statements.push(this.parseStatement());
    return statements;
  }

  private peek(offset = 0): Token {
    return this.tokens[this.index + offset] ?? this.tokens[this.tokens.length - 1]!;
  }

  private next(): Token {
    const token = this.peek();
    this.index += 1;
    return token;
  }

  private isOp(value: string): boolean {
    return this.peek().kind === 'op' && this.peek().value === value;
  }

  private isIdent(value?: string): boolean {
    return this.peek().kind === 'ident' && (value === undefined || this.peek().value === value);
  }

  private expectOp(value: string): void {
    const token = this.next();
    if (token.kind !== 'op' || token.value !== value) {
      throw new Error(`expected '${value}' at ${token.pos}, got '${token.value}'`);
    }
  }

  private expectIdent(): string {
    const token = this.next();
    if (token.kind !== 'ident')
      throw new Error(`expected identifier at ${token.pos}, got '${token.value}'`);
    return token.value;
  }

  private parseStatement(): Stmt {
    if (this.isOp('{')) return this.parseBlock();
    if (this.isOp(';')) {
      this.next();
      return { kind: 'empty' };
    }
    if (this.isIdent('if')) {
      this.next();
      this.expectOp('(');
      const condition = this.parseExpression();
      this.expectOp(')');
      const thenBody = this.parseStatement();
      let elseBody: Stmt | undefined;
      if (this.isIdent('else')) {
        this.next();
        elseBody = this.parseStatement();
      }
      return { kind: 'if', condition, thenBody, elseBody };
    }
    if (this.isIdent('for')) return this.parseFor();
    if (this.isIdent('switch')) return this.parseSwitch();
    if (this.isIdent('return')) {
      this.next();
      const value = this.isOp(';') ? undefined : this.parseExpression();
      this.expectOp(';');
      return { kind: 'return', value };
    }
    if (this.isIdent('break')) {
      this.next();
      this.expectOp(';');
      return { kind: 'break' };
    }
    if (this.isIdent('continue')) {
      this.next();
      this.expectOp(';');
      return { kind: 'continue' };
    }
    if (this.peek().kind === 'ident' && this.peek(1).kind === 'ident') {
      return this.parseDeclaration();
    }
    const expr = this.parseExpression();
    this.expectOp(';');
    return { kind: 'expr', expr };
  }

  private parseBlock(): Stmt {
    this.expectOp('{');
    const statements: Stmt[] = [];
    while (!this.isOp('}')) {
      if (this.peek().kind === 'eof') throw new Error('unterminated block');
      statements.push(this.parseStatement());
    }
    this.expectOp('}');
    return { kind: 'block', statements };
  }

  private parseDeclaration(): Stmt {
    this.expectIdent();
    const name = this.expectIdent();
    let value: Expr | undefined;
    if (this.isOp('=')) {
      this.next();
      value = this.parseExpression();
    }
    this.expectOp(';');
    return { kind: 'decl', name, value };
  }

  private parseFor(): Stmt {
    this.expectIdent(); // for
    this.expectOp('(');
    if (this.peek().kind === 'ident' && this.peek(1).kind === 'ident') {
      this.next(); // type name
      const firstName = this.expectIdent();
      if (this.isOp(':')) {
        this.next();
        const iterable = this.parseExpression();
        this.expectOp(')');
        return { kind: 'foreach', name: firstName, iterable, body: this.parseStatement() };
      }
      let initValue: Expr | undefined;
      if (this.isOp('=')) {
        this.next();
        initValue = this.parseExpression();
      }
      this.expectOp(';');
      const init: Stmt = { kind: 'decl', name: firstName, value: initValue };
      const condition = this.isOp(';') ? undefined : this.parseExpression();
      this.expectOp(';');
      const update = this.isOp(')') ? undefined : this.parseExpression();
      this.expectOp(')');
      return { kind: 'for', init, condition, update, body: this.parseStatement() };
    }
    const init = this.isOp(';') ? undefined : this.parseStatement();
    const condition = this.isOp(';') ? undefined : this.parseExpression();
    this.expectOp(';');
    const update = this.isOp(')') ? undefined : this.parseExpression();
    this.expectOp(')');
    return { kind: 'for', init, condition, update, body: this.parseStatement() };
  }

  private parseSwitch(): Stmt {
    this.expectIdent(); // switch
    this.expectOp('(');
    const selector = this.parseExpression();
    this.expectOp(')');
    this.expectOp('{');
    const clauses: { labels: Expr[]; statements: Stmt[] }[] = [];
    let current: { labels: Expr[]; statements: Stmt[] } | undefined;
    while (!this.isOp('}')) {
      if (this.isIdent('case')) {
        this.next();
        const label = this.parseExpression();
        this.expectOp(':');
        current = { labels: [label], statements: [] };
        clauses.push(current);
        continue;
      }
      if (this.isIdent('default')) {
        this.next();
        this.expectOp(':');
        current = { labels: [], statements: [] };
        clauses.push(current);
        continue;
      }
      if (!current) throw new Error('switch statement body before case label');
      current.statements.push(this.parseStatement());
    }
    this.expectOp('}');
    return { kind: 'switch', selector, clauses };
  }

  parseExpression(): Expr {
    return this.parseAssignment();
  }

  private parseAssignment(): Expr {
    const target = this.parseBinary(0);
    if (this.peek().kind === 'op' && ASSIGNMENT_OPS.has(this.peek().value)) {
      const op = this.next().value;
      return { kind: 'assign', op, target, value: this.parseAssignment() };
    }
    return target;
  }

  private static readonly PRECEDENCE: Record<string, number> = {
    '||': 1,
    '&&': 2,
    '|': 3,
    '^': 4,
    '&': 5,
    '==': 6,
    '!=': 6,
    '<': 7,
    '<=': 7,
    '>': 7,
    '>=': 7,
    '<<': 8,
    '>>': 8,
    '>>>': 8,
    '+': 9,
    '-': 9,
    '*': 10,
    '/': 10,
    '%': 10,
  };

  private parseBinary(minPrecedence: number): Expr {
    let left = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token.kind !== 'op') break;
      const precedence = Parser.PRECEDENCE[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;
      this.next();
      const right = this.parseBinary(precedence + 1);
      left = { kind: 'binary', op: token.value, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.peek().kind === 'op' && ['!', '-', '+'].includes(this.peek().value)) {
      const op = this.next().value;
      return { kind: 'unary', op, value: this.parseUnary() };
    }
    if (
      this.isOp('(') &&
      this.peek(1).kind === 'ident' &&
      this.peek(2).kind === 'op' &&
      this.peek(2).value === ')'
    ) {
      const candidate = this.peek(1).value;
      if (PRIMITIVE_TYPES.has(candidate) || candidate === 'String') {
        this.next();
        const typeName = this.next().value;
        this.next();
        return { kind: 'cast', typeName, value: this.parseUnary() };
      }
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parsePrimary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const name = this.expectIdent();
        expr = { kind: 'member', object: expr, name };
        continue;
      }
      if (this.isOp('(')) {
        this.next();
        const args: Expr[] = [];
        while (!this.isOp(')')) {
          args.push(this.parseExpression());
          if (this.isOp(',')) this.next();
        }
        this.expectOp(')');
        expr = { kind: 'call', callee: expr, args };
        continue;
      }
      if (this.isOp('++') || this.isOp('--')) {
        const op = this.next().value;
        expr = { kind: 'postfix', op, target: expr };
        continue;
      }
      return expr;
    }
  }

  private parsePrimary(): Expr {
    const token = this.next();
    if (token.kind === 'number') {
      return {
        kind: 'literal',
        value: token.value.toLowerCase().startsWith('0x')
          ? parseInt(token.value, 16)
          : parseInt(token.value, 10),
      };
    }
    if (token.kind === 'string') return { kind: 'literal', value: token.value };
    if (token.kind === 'char') {
      return { kind: 'literal', value: new JChar(token.value.charCodeAt(0)) };
    }
    if (token.kind === 'ident') {
      if (token.value === 'true') return { kind: 'literal', value: true };
      if (token.value === 'false') return { kind: 'literal', value: false };
      if (token.value === 'null') return { kind: 'literal', value: null };
      if (token.value === 'new') {
        const typeName = this.expectIdent();
        this.expectOp('(');
        const args: Expr[] = [];
        while (!this.isOp(')')) {
          args.push(this.parseExpression());
          if (this.isOp(',')) this.next();
        }
        this.expectOp(')');
        return { kind: 'new', typeName, args };
      }
      return { kind: 'ident', name: token.value };
    }
    if (token.kind === 'op' && token.value === '(') {
      const inner = this.parseExpression();
      this.expectOp(')');
      return inner;
    }
    throw new Error(`unexpected token '${token.value}' at ${token.pos}`);
  }
}

// --- Evaluator -----------------------------------------------------------------

class Scope {
  private readonly values = new Map<string, unknown>();

  constructor(readonly parent?: Scope) {}

  declare(name: string, value: unknown): void {
    this.values.set(name, value);
  }

  get(name: string): unknown {
    if (this.values.has(name)) return this.values.get(name);
    if (this.parent) return this.parent.get(name);
    throw new Error(`unknown identifier '${name}'`);
  }

  set(name: string, value: unknown): void {
    if (this.values.has(name)) {
      this.values.set(name, value);
      return;
    }
    if (this.parent) {
      this.parent.set(name, value);
      return;
    }
    throw new Error(`unknown identifier '${name}'`);
  }

  has(name: string): boolean {
    return this.values.has(name) || (this.parent?.has(name) ?? false);
  }
}

interface EvalContext {
  methods: Map<string, (args: unknown[], scope: Scope) => unknown>;
}

class Evaluator {
  constructor(private readonly context: EvalContext) {}

  private readonly javaString = javaString;
  private readonly toNumber = toNumber;
  private readonly toBoolean = toBoolean;
  private readonly javaEquality = javaEquality;

  private createBuiltins(
    logs: { level: string; tag: string; message: string }[],
    writes: string[],
    dcs: string
  ): Scope {
    const root = new Scope();
    root.declare('LOG_TAG', 'TerminalEmulator');
    root.declare('DECSET_BIT_APPLICATION_CURSOR_KEYS', 1);
    root.declare('DECSET_BIT_APPLICATION_KEYPAD', 2);
    root.declare('dcs', dcs);
    root.declare('mClient', {
      logError: (tag: string, message: string) => {
        logs.push({ level: 'error', tag, message });
      },
      logWarn: (tag: string, message: string) => {
        logs.push({ level: 'warn', tag, message });
      },
    });
    root.declare('mSession', {
      write: (text: string) => {
        writes.push(text);
      },
    });
    root.declare('isDecsetInternalBitSet', () => false);
    root.declare('KeyHandler', {
      getCodeFromTermcap: () => null,
    });
    root.declare('String', {
      format: (template: string, ...args: unknown[]) => formatJava(template, args),
    });
    root.declare('Long', {
      decode: (text: string) => {
        if (typeof text !== 'string') throw new JavaException('NumberFormatException', 'null');
        const hex = /^([+-]?)0[xX]([0-9a-fA-F]+)$/.exec(text);
        if (hex) {
          const value = parseInt(hex[2]!, 16);
          return new JLong(hex[1] === '-' ? -value : value);
        }
        const decimal = /^([+-]?)([0-9]+)$/.exec(text);
        if (decimal) {
          const value = parseInt(decimal[2]!, 10);
          return new JLong(decimal[1] === '-' ? -value : value);
        }
        throw new JavaException('NumberFormatException', `For input string: "${text}"`);
      },
    });
    return root;
  }

  runBlock(
    statements: Stmt[],
    dcs: string
  ): { logs: { level: string; tag: string; message: string }[]; writes: string[] } {
    const logs: { level: string; tag: string; message: string }[] = [];
    const writes: string[] = [];
    const scope = this.createBuiltins(logs, writes, dcs);
    this.executeStatements(statements, scope);
    return { logs, writes };
  }

  executeStatements(statements: Stmt[], scope: Scope): void {
    for (const statement of statements) this.execute(statement, scope);
  }

  private execute(statement: Stmt, scope: Scope): void {
    switch (statement.kind) {
      case 'block':
        this.executeStatements(statement.statements, new Scope(scope));
        return;
      case 'empty':
        return;
      case 'expr':
        this.evaluate(statement.expr, scope);
        return;
      case 'decl':
        scope.declare(
          statement.name,
          statement.value ? this.evaluate(statement.value, scope) : null
        );
        return;
      case 'if':
        if (this.toBoolean(this.evaluate(statement.condition, scope))) {
          this.execute(statement.thenBody, scope);
        } else if (statement.elseBody) {
          this.execute(statement.elseBody, scope);
        }
        return;
      case 'foreach': {
        const iterable = this.evaluate(statement.iterable, scope);
        if (!Array.isArray(iterable)) throw new Error('enhanced for expects an array');
        for (const item of iterable) {
          const loopScope = new Scope(scope);
          loopScope.declare(statement.name, item);
          try {
            this.execute(statement.body, loopScope);
          } catch (signal) {
            if (signal instanceof BreakSignal) return;
            if (signal instanceof ContinueSignal) continue;
            throw signal;
          }
        }
        return;
      }
      case 'for': {
        const loopScope = new Scope(scope);
        if (statement.init) this.execute(statement.init, loopScope);
        for (;;) {
          if (statement.condition && !this.toBoolean(this.evaluate(statement.condition, loopScope)))
            return;
          try {
            this.execute(statement.body, loopScope);
          } catch (signal) {
            if (signal instanceof BreakSignal) return;
            if (!(signal instanceof ContinueSignal)) throw signal;
          }
          if (statement.update) this.evaluate(statement.update, loopScope);
        }
      }
      case 'switch': {
        const selector = this.evaluate(statement.selector, scope);
        let start = statement.clauses.findIndex(clause =>
          clause.labels.some(label => this.javaEquality(this.evaluate(label, scope), selector))
        );
        if (start < 0) start = statement.clauses.findIndex(clause => clause.labels.length === 0);
        if (start < 0) return;
        const switchScope = new Scope(scope);
        try {
          for (let i = start; i < statement.clauses.length; i += 1) {
            this.executeStatements(statement.clauses[i]!.statements, switchScope);
          }
        } catch (signal) {
          if (signal instanceof BreakSignal) return;
          throw signal;
        }
        return;
      }
      case 'return':
        throw new ReturnSignal(statement.value ? this.evaluate(statement.value, scope) : null);
      case 'break':
        throw new BreakSignal();
      case 'continue':
        throw new ContinueSignal();
    }
  }

  private evaluate(expr: Expr, scope: Scope): unknown {
    switch (expr.kind) {
      case 'literal':
        return expr.value;
      case 'ident':
        if (scope.has(expr.name)) return scope.get(expr.name);
        if (this.context.methods.has(expr.name)) {
          const method = this.context.methods.get(expr.name)!;
          return (...args: unknown[]) => method(args, scope);
        }
        throw new Error(`unknown identifier '${expr.name}'`);
      case 'member': {
        const object = this.evaluate(expr.object, scope);
        return this.getMember(object, expr.name);
      }
      case 'call': {
        const args = expr.args.map(arg => this.evaluate(arg, scope));
        if (expr.callee.kind === 'ident') {
          const name = expr.callee.name;
          if (this.context.methods.has(name)) return this.context.methods.get(name)!(args, scope);
          const fn = scope.get(name);
          if (typeof fn !== 'function') throw new Error(`'${name}' is not callable`);
          return fn(...args);
        }
        if (expr.callee.kind === 'member') {
          const object = this.evaluate(expr.callee.object, scope);
          const member = this.getMember(object, expr.callee.name);
          if (typeof member !== 'function')
            throw new Error(`'${expr.callee.name}' is not callable`);
          return member.apply(object, args);
        }
        const fn = this.evaluate(expr.callee, scope);
        if (typeof fn !== 'function') throw new Error('callee is not callable');
        return fn(...args);
      }
      case 'new': {
        const args = expr.args.map(arg => this.evaluate(arg, scope));
        if (expr.typeName === 'StringBuilder') return new JStringBuilder();
        throw new Error(`unsupported constructor ${expr.typeName}(${args.length})`);
      }
      case 'cast': {
        const value = this.evaluate(expr.value, scope);
        if (expr.typeName === 'char') {
          if (value instanceof JChar) return value;
          if (typeof value === 'string') return new JChar(value.charCodeAt(0));
          return new JChar(this.toNumber(value) & 0xffff);
        }
        if (expr.typeName === 'int' || expr.typeName === 'long') return this.toNumber(value);
        return value;
      }
      case 'unary': {
        const value = this.evaluate(expr.value, scope);
        if (expr.op === '!') return !this.toBoolean(value);
        if (expr.op === '-') return -this.toNumber(value);
        return this.toNumber(value);
      }
      case 'binary':
        return this.evaluateBinary(expr.op, expr.left, expr.right, scope);
      case 'assign': {
        if (expr.target.kind !== 'ident')
          throw new Error('only identifier assignment is supported');
        const current = expr.op === '=' ? undefined : this.toNumber(scope.get(expr.target.name));
        const right = this.evaluate(expr.value, scope);
        let next: unknown;
        if (expr.op === '=') next = right;
        else if (expr.op === '+=') next = current! + this.toNumber(right);
        else if (expr.op === '-=') next = current! - this.toNumber(right);
        else if (expr.op === '*=') next = current! * this.toNumber(right);
        else if (expr.op === '/=') next = current! / this.toNumber(right);
        else next = current! % this.toNumber(right);
        scope.set(expr.target.name, next);
        return next;
      }
      case 'postfix': {
        if (expr.target.kind !== 'ident') throw new Error('only identifier postfix is supported');
        const current = this.toNumber(scope.get(expr.target.name));
        scope.set(expr.target.name, expr.op === '++' ? current + 1 : current - 1);
        return current;
      }
    }
  }

  private evaluateBinary(op: string, leftExpr: Expr, rightExpr: Expr, scope: Scope): unknown {
    if (op === '&&') {
      const left = this.toBoolean(this.evaluate(leftExpr, scope));
      return left ? this.toBoolean(this.evaluate(rightExpr, scope)) : false;
    }
    if (op === '||') {
      const left = this.toBoolean(this.evaluate(leftExpr, scope));
      return left ? true : this.toBoolean(this.evaluate(rightExpr, scope));
    }
    const left = this.evaluate(leftExpr, scope);
    const right = this.evaluate(rightExpr, scope);
    if (op === '+') {
      if (typeof left === 'string' || typeof right === 'string') {
        return this.javaString(left) + this.javaString(right);
      }
      return this.toNumber(left) + this.toNumber(right);
    }
    if (op === '-') return this.toNumber(left) - this.toNumber(right);
    if (op === '*') return this.toNumber(left) * this.toNumber(right);
    if (op === '/') return this.toNumber(left) / this.toNumber(right);
    if (op === '%') return this.toNumber(left) % this.toNumber(right);
    if (op === '<<') return this.toNumber(left) << this.toNumber(right);
    if (op === '>>') return this.toNumber(left) >> this.toNumber(right);
    if (op === '>>>') return this.toNumber(left) >>> this.toNumber(right);
    if (op === '|') return this.toNumber(left) | this.toNumber(right);
    if (op === '^') return this.toNumber(left) ^ this.toNumber(right);
    if (op === '&') return this.toNumber(left) & this.toNumber(right);
    if (op === '==') return this.javaEquality(left, right);
    if (op === '!=') return !this.javaEquality(left, right);
    if (op === '<') return this.toNumber(left) < this.toNumber(right);
    if (op === '<=') return this.toNumber(left) <= this.toNumber(right);
    if (op === '>') return this.toNumber(left) > this.toNumber(right);
    if (op === '>=') return this.toNumber(left) >= this.toNumber(right);
    throw new Error(`unsupported operator ${op}`);
  }

  private getMember(object: unknown, name: string): unknown {
    if (object instanceof JStringBuilder) {
      if (name === 'append') return (value: unknown) => object.append(value);
      if (name === 'toString') return () => object.toString();
      if (name === 'length') return () => object.length();
    }
    if (typeof object === 'string') {
      if (name === 'length') return () => object.length;
      if (name === 'charAt') return (index: number) => new JChar(object.charCodeAt(index));
      if (name === 'substring') {
        return (start: number, end?: number) => object.substring(start, end);
      }
      if (name === 'split') return (separator: string) => object.split(separator);
      if (name === 'startsWith') return (prefix: string) => object.startsWith(prefix);
      if (name === 'equals') return (other: unknown) => object === this.javaString(other);
      if (name === 'toString') return () => object;
    }
    if (object instanceof JLong && name === 'longValue') return () => object.longValue();
    if (object !== null && typeof object === 'object' && name in object) {
      return (object as Record<string, unknown>)[name];
    }
    if (object === null || object === undefined) {
      throw new JavaException('NullPointerException', `cannot read '${name}' from null`);
    }
    throw new Error(`unsupported member '${name}' on ${this.javaString(object)}`);
  }
}

// --- Source extraction -----------------------------------------------------------

function skipLiteralOrComment(source: string, start: number): number | undefined {
  const ch = source[start];
  if (ch === '/' && source[start + 1] === '/') {
    const newline = source.indexOf('\n', start);
    return newline < 0 ? source.length : newline + 1;
  }
  if (ch === '/' && source[start + 1] === '*') {
    const end = source.indexOf('*/', start + 2);
    if (end < 0) throw new Error('unterminated block comment');
    return end + 2;
  }
  if (ch === '"' || ch === "'") {
    let i = start + 1;
    while (i < source.length && source[i] !== ch) {
      if (source[i] === '\\') i += 1;
      i += 1;
    }
    return i + 1;
  }
  return undefined;
}

function extractBlock(source: string, marker: string): string {
  const markerIndex = source.indexOf(marker);
  if (markerIndex < 0) throw new Error(`marker not found: ${marker}`);
  let open = -1;
  for (let i = markerIndex + marker.length; i < source.length; i += 1) {
    const skipped = skipLiteralOrComment(source, i);
    if (skipped !== undefined) {
      i = skipped - 1;
      continue;
    }
    if (source[i] === '{') {
      open = i;
      break;
    }
  }
  if (open < 0) throw new Error(`block not found after marker: ${marker}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const skipped = skipLiteralOrComment(source, i);
    if (skipped !== undefined) {
      i = skipped - 1;
      continue;
    }
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  throw new Error(`unbalanced block after marker: ${marker}`);
}

function parseMethodBody(
  source: string,
  methodName: string
): { params: string[]; body: Stmt[] } | undefined {
  const signature = new RegExp(`\\b${methodName}\\s*\\(([^)]*)\\)\\s*\\{`).exec(source);
  if (!signature) return undefined;
  const params = signature[1]!
    .split(',')
    .map(part => part.trim())
    .filter(part => part.length > 0)
    .map(part => part.split(/\s+/).pop()!);
  const marker = signature[0].slice(0, signature[0].lastIndexOf('{'));
  const bodySource = extractBlock(source, marker);
  const tokens = tokenize(bodySource);
  const body = new Parser(tokens).parseProgram();
  return { params, body };
}

export interface DcsTermcapResult {
  logs: { level: string; tag: string; message: string }[];
  writes: string[];
}

export interface TerminalDcsHarness {
  handle(dcs: string): DcsTermcapResult;
}

export function createTerminalDcsHarness(source: string): TerminalDcsHarness {
  const handlerSource = extractBlock(source, 'dcs.startsWith("+q")');
  const handlerStatements = new Parser(tokenize(handlerSource)).parseProgram();
  const methodBody = parseMethodBody(source, 'hexDigitValue');
  const evaluator = new Evaluator({
    methods: new Map([
      ...(methodBody
        ? [
            [
              'hexDigitValue',
              (args: unknown[], outerScope: Scope) => {
                const scope = new Scope(outerScope);
                methodBody.params.forEach((param, index) =>
                  scope.declare(param, args[index] ?? null)
                );
                try {
                  evaluator.executeStatements(methodBody.body, scope);
                } catch (signal) {
                  if (signal instanceof ReturnSignal) return signal.value;
                  throw signal;
                }
                return null;
              },
            ] as [string, (args: unknown[], scope: Scope) => unknown],
          ]
        : []),
    ]),
  });

  return {
    handle(dcs: string): DcsTermcapResult {
      return evaluator.runBlock(handlerStatements, dcs);
    },
  };
}
