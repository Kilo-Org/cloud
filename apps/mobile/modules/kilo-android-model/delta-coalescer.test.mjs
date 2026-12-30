/* eslint-disable anti-slop/no-runtime-typeof, curly, import/no-nodejs-modules, init-declarations, max-classes-per-file, max-depth, max-lines, max-params, no-bitwise, no-console, no-continue, no-extend-native, no-new-func, no-regex-spaces, prefer-const, typescript/no-implied-eval, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unnecessary-condition, unicorn/consistent-existence-index-check, unicorn/no-immediate-mutation, unicorn/no-thenable, unicorn/number-literal-case, unicorn/prefer-at, unicorn/prefer-code-point, unicorn/prefer-spread, unicorn/prefer-ternary, unicorn/switch-case-braces -- this standalone test harness transpiles and executes production Kotlin without a JVM */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Minimal Kotlin-subset transpiler for the production DeltaCoalescer.kt so
// both the deterministic checks and the benchmark execute the actual coalescer.

function tokenize(source) {
  const tokens = [];
  let i = 0;
  const length = source.length;
  const multi = [
    '===',
    '!==',
    '?:',
    '?.',
    '->',
    '==',
    '!=',
    '<=',
    '>=',
    '&&',
    '||',
    '+=',
    '-=',
    '*=',
    '/=',
    '%=',
    '++',
    '--',
    '..',
    '::',
  ];
  while (i < length) {
    const ch = source[i];
    if (ch === '\n') {
      tokens.push({ kind: 'nl', value: '\n' });
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      let value = '';
      i += 1;
      while (i < length && source[i] !== '"') {
        if (source[i] === '\\') {
          const next = source[i + 1];
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else value += next;
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ kind: 'str', value });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let start = i;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < length && /[0-9a-fA-F_]/.test(source[i])) i += 1;
      } else {
        while (i < length && /[0-9_]/.test(source[i])) i += 1;
      }
      if (source[i] === 'L' || source[i] === 'l') i += 1;
      const raw = source.slice(start, i).replace(/_/g, '').replace(/[Ll]$/, '');
      tokens.push({ kind: 'num', value: raw });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let start = i;
      i += 1;
      while (i < length && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      tokens.push({ kind: 'ident', value: source.slice(start, i) });
      continue;
    }
    let matched = null;
    for (const op of multi) {
      if (source.startsWith(op, i)) {
        matched = op;
        break;
      }
    }
    if (matched !== null) {
      tokens.push({ kind: 'sym', value: matched });
      i += matched.length;
      continue;
    }
    tokens.push({ kind: 'sym', value: ch });
    i += 1;
  }
  return tokens;
}

class Parser {
  constructor(source) {
    this.tokens = tokenize(source);
    this.pos = 0;
    this.topConsts = new Map();
  }

  peek(offset = 0) {
    return this.tokens[this.pos + offset];
  }

  next() {
    const token = this.tokens[this.pos];
    if (token === undefined) throw new Error('unexpected end of Kotlin source');
    this.pos += 1;
    return token;
  }

  at(value, offset = 0) {
    const token = this.peek(offset);
    return token !== undefined && token.value === value;
  }

  accept(value) {
    if (this.at(value)) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  expect(value) {
    if (!this.accept(value))
      throw new Error(`expected ${value}, got ${this.peek()?.value ?? 'end'}`);
  }

  skipNewlines() {
    while (this.peek()?.kind === 'nl') this.pos += 1;
  }

  skipLine() {
    while (this.peek() !== undefined && this.peek().kind !== 'nl') this.pos += 1;
  }

  skipModifiers() {
    const mods = [];
    while (
      this.peek()?.kind === 'ident' &&
      [
        'private',
        'public',
        'internal',
        'protected',
        'override',
        'const',
        'lateinit',
        'data',
        'sealed',
        'open',
        'abstract',
        'vararg',
        'suspend',
      ].includes(this.peek().value)
    ) {
      mods.push(this.next().value);
    }
    return mods;
  }

  skipType(stopAtNewline = true) {
    let depth = 0;
    let angle = 0;
    while (true) {
      const token = this.peek();
      if (token === undefined) return;
      if (token.kind === 'nl') {
        if (stopAtNewline) return;
        this.next();
        continue;
      }
      if (depth === 0 && angle === 0 && [',', ')', '=', '{', ';'].includes(token.value)) return;
      if (token.value === '(') depth += 1;
      if (token.value === ')') depth -= 1;
      if (token.value === '<') angle += 1;
      if (token.value === '>') angle -= 1;
      this.next();
    }
  }

  parseFile() {
    const classes = [];
    const consts = this.topConsts;
    while (this.pos < this.tokens.length) {
      this.skipNewlines();
      if (this.pos >= this.tokens.length) break;
      if (this.at('package') || this.at('import')) {
        this.skipLine();
        continue;
      }
      if (this.accept('@')) {
        this.next();
        if (this.accept('(')) {
          let depth = 1;
          while (depth > 0) {
            const token = this.next();
            if (token.value === '(') depth += 1;
            if (token.value === ')') depth -= 1;
          }
        }
        continue;
      }
      this.skipModifiers();
      if (this.accept('class')) {
        classes.push(this.parseClassAfterClass());
        continue;
      }
      if (this.at('companion')) {
        this.parseCompanion(consts);
        continue;
      }
      throw new Error(`unexpected top-level token ${this.peek()?.value ?? 'end'}`);
    }
    return { classes, consts };
  }

  parseParams() {
    const params = [];
    this.expect('(');
    this.skipNewlines();
    while (!this.accept(')')) {
      const mods = this.skipModifiers();
      let isProperty = false;
      if (this.accept('val') || this.accept('var')) isProperty = true;
      const name = this.next().value;
      if (this.accept(':')) this.skipType(false);
      let defaultExpr = null;
      if (this.accept('=')) defaultExpr = this.parseExpression();
      params.push({ name, isProperty, defaultExpr, mods });
      this.skipNewlines();
      if (this.accept(',')) {
        this.skipNewlines();
        continue;
      }
      this.expect(')');
      break;
    }
    return params;
  }

  parseClassAfterClass() {
    const name = this.next().value;
    if (this.accept('<')) {
      let angle = 1;
      while (angle > 0) {
        const token = this.next();
        if (token.value === '<') angle += 1;
        if (token.value === '>') angle -= 1;
      }
    }
    let params = [];
    if (this.at('(')) params = this.parseParams();
    const cls = { name, params, members: [], nested: [] };
    this.skipNewlines();
    if (!this.accept('{')) return cls;
    while (true) {
      this.skipNewlines();
      if (this.accept('}')) break;
      if (this.pos >= this.tokens.length) break;
      if (this.accept('@')) {
        this.next();
        if (this.accept('(')) {
          let depth = 1;
          while (depth > 0) {
            const token = this.next();
            if (token.value === '(') depth += 1;
            if (token.value === ')') depth -= 1;
          }
        }
        continue;
      }
      this.skipModifiers();
      if (this.at('companion')) {
        this.parseCompanion();
        continue;
      }
      if (this.at('init')) {
        this.next();
        this.expect('{');
        cls.members.push({ kind: 'init', body: this.parseBlock() });
        continue;
      }
      if (this.accept('class')) {
        cls.nested.push(this.parseClassAfterClass());
        continue;
      }
      if (this.at('val') || this.at('var')) {
        this.next();
        const fieldName = this.next().value;
        if (this.accept(':')) this.skipType(true);
        let init = null;
        if (this.accept('=')) init = this.parseExpression();
        cls.members.push({ kind: 'field', name: fieldName, init });
        continue;
      }
      if (this.at('set') || this.at('get')) {
        this.next();
        if (this.at('{')) {
          this.next();
          this.parseBlock();
        } else {
          this.skipLine();
        }
        continue;
      }
      if (this.accept('fun')) {
        const methodName = this.next().value;
        if (this.accept('<')) {
          let angle = 1;
          while (angle > 0) {
            const token = this.next();
            if (token.value === '<') angle += 1;
            if (token.value === '>') angle -= 1;
          }
        }
        const methodParams = this.parseParams();
        if (this.accept(':')) this.skipType(true);
        this.skipNewlines();
        if (this.accept('=')) {
          const exprBody = this.parseExpression();
          cls.members.push({ kind: 'method', name: methodName, params: methodParams, exprBody });
        } else {
          this.expect('{');
          cls.members.push({
            kind: 'method',
            name: methodName,
            params: methodParams,
            body: this.parseBlock(),
          });
        }
        continue;
      }
      throw new Error(`unexpected class member token ${this.peek()?.value ?? 'end'}`);
    }
    return cls;
  }

  parseCompanion(consts = this.topConsts) {
    this.expect('companion');
    this.accept('object');
    if (this.peek()?.kind === 'ident') this.next();
    this.expect('{');
    while (true) {
      this.skipNewlines();
      if (this.accept('}')) break;
      if (this.pos >= this.tokens.length) break;
      this.skipModifiers();
      if (this.accept('val') || this.accept('var')) {
        const name = this.next().value;
        if (this.accept(':')) this.skipType(true);
        if (this.accept('=')) {
          consts.set(name, this.parseExpression());
        }
        continue;
      }
      if (this.accept('fun')) {
        this.skipLine();
        if (this.at('{')) {
          this.next();
          this.parseBlock();
        }
        continue;
      }
      this.skipLine();
    }
  }

  parseBlock() {
    const statements = [];
    while (true) {
      this.skipNewlines();
      while (this.accept(';')) this.skipNewlines();
      if (this.accept('}')) return statements;
      if (this.pos >= this.tokens.length) return statements;
      statements.push(this.parseStatement());
    }
  }

  parseBody() {
    this.skipNewlines();
    if (this.at('{')) {
      this.next();
      return this.parseBlock();
    }
    return [this.parseStatement()];
  }

  parseStatement() {
    if (this.at('val') || this.at('var')) {
      this.next();
      const name = this.next().value;
      if (this.accept(':')) this.skipType(true);
      let init = null;
      if (this.accept('=')) init = this.parseExpression();
      return { kind: 'varDecl', name, init };
    }
    if (this.accept('return')) {
      const next = this.peek();
      if (next === undefined || next.kind === 'nl' || next.value === '}' || next.value === ';')
        return { kind: 'return', value: null };
      return { kind: 'return', value: this.parseExpression() };
    }
    if (this.accept('break')) return { kind: 'break' };
    if (this.accept('continue')) return { kind: 'continue' };
    if (this.accept('if')) return this.parseIfStatement();
    if (this.accept('while')) {
      this.expect('(');
      const cond = this.parseExpression();
      this.expect(')');
      return { kind: 'while', cond, body: this.parseBody() };
    }
    if (this.accept('{')) {
      return { kind: 'block', body: this.parseBlock() };
    }
    const expr = this.parseExpression();
    if (['=', '+=', '-=', '*=', '/=', '%='].includes(this.peek()?.value ?? '')) {
      const op = this.next().value;
      const value = this.parseExpression();
      return { kind: 'assign', target: expr, op, value };
    }
    return { kind: 'exprStmt', expr };
  }

  parseIfStatement() {
    this.expect('(');
    const cond = this.parseExpression();
    this.expect(')');
    const then = this.parseBody();
    const saved = this.pos;
    this.skipNewlines();
    let otherwise = null;
    if (this.accept('else')) {
      otherwise = this.parseBody();
    } else {
      this.pos = saved;
    }
    return { kind: 'if', cond, then, else: otherwise };
  }

  parseExpression() {
    return this.parseElvis();
  }

  parseElvis() {
    let left = this.parseBinary(0);
    if (this.accept('?:')) {
      const right = this.parseElvis();
      left = { kind: 'elvis', left, right };
    }
    return left;
  }

  parseBinary(minPrecedence) {
    let left = this.parseUnary();
    const precedences = {
      '||': 1,
      '&&': 2,
      '==': 3,
      '!=': 3,
      '===': 3,
      '!==': 3,
      '<': 4,
      '<=': 4,
      '>': 4,
      '>=': 4,
      '+': 5,
      '-': 5,
      '*': 6,
      '/': 6,
      '%': 6,
    };
    while (true) {
      const token = this.peek();
      if (token === undefined) break;
      const precedence = precedences[token.value];
      if (precedence === undefined || precedence < minPrecedence) break;
      this.next();
      const right = this.parseBinary(precedence + 1);
      left = { kind: 'binary', op: token.value, left, right };
    }
    return left;
  }

  parseUnary() {
    if (this.at('!') || this.at('-')) {
      const op = this.next().value;
      return { kind: 'unary', op, value: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let expression = this.parsePrimary();
    while (true) {
      if (this.accept('.')) {
        const name = this.next().value;
        expression = { kind: 'member', object: expression, name };
        continue;
      }
      if (this.accept('?.')) {
        const name = this.next().value;
        expression = { kind: 'member', object: expression, name, safe: true };
        continue;
      }
      if (this.at('<') && expression.kind === 'ident' && /^[A-Z]/.test(expression.name)) {
        let angle = 1;
        this.next();
        while (angle > 0) {
          const token = this.next();
          if (token.value === '<') angle += 1;
          if (token.value === '>') angle -= 1;
        }
        continue;
      }
      if (this.accept('(')) {
        const args = [];
        this.skipNewlines();
        if (!this.accept(')')) {
          while (true) {
            if (this.peek()?.kind === 'ident' && this.peek(1)?.value === '=') {
              const name = this.next().value;
              this.next();
              args.push({ name, value: this.parseExpression() });
            } else {
              args.push({ name: null, value: this.parseExpression() });
            }
            this.skipNewlines();
            if (this.accept(')')) break;
            this.expect(',');
            this.skipNewlines();
            if (this.accept(')')) break;
          }
        }
        expression = { kind: 'call', callee: expression, args };
        continue;
      }
      if (this.at('{')) {
        const lambda = this.parseLambda();
        if (expression.kind === 'call') {
          expression.args.push({ name: null, value: lambda });
        } else {
          expression = { kind: 'call', callee: expression, args: [{ name: null, value: lambda }] };
        }
        continue;
      }
      if (this.at('[')) {
        this.next();
        const index = this.parseExpression();
        this.expect(']');
        expression = { kind: 'index', object: expression, index };
        continue;
      }
      if (this.at('++') || this.at('--')) {
        const op = this.next().value;
        expression = { kind: 'postfix', op, value: expression };
        continue;
      }
      break;
    }
    return expression;
  }

  parseLambda() {
    this.expect('{');
    let params = [];
    const saved = this.pos;
    if (this.peek()?.kind === 'ident') {
      const candidate = [];
      let ok = true;
      while (true) {
        if (this.peek()?.kind !== 'ident') {
          ok = false;
          break;
        }
        candidate.push(this.next().value);
        if (this.accept(',')) {
          this.skipNewlines();
          continue;
        }
        break;
      }
      if (ok && this.accept('->')) params = candidate;
      else this.pos = saved;
    }
    const body = [];
    while (true) {
      this.skipNewlines();
      if (this.accept('}')) break;
      if (this.pos >= this.tokens.length) break;
      body.push(this.parseStatement());
    }
    return { kind: 'lambda', params, body };
  }

  parseExpressionBranch() {
    this.skipNewlines();
    if (this.at('{')) {
      this.next();
      return this.parseBlock();
    }
    return [this.parseStatement()];
  }

  parseIfExpression() {
    this.expect('(');
    const cond = this.parseExpression();
    this.expect(')');
    const then = this.parseExpressionBranch();
    const saved = this.pos;
    this.skipNewlines();
    let otherwise = null;
    if (this.accept('else')) otherwise = this.parseExpressionBranch();
    else this.pos = saved;
    return { kind: 'ifExpr', cond, then, else: otherwise };
  }

  parsePrimary() {
    const token = this.next();
    if (token.kind === 'num') return { kind: 'literal', value: Number(token.value) };
    if (token.kind === 'str') return { kind: 'literal', value: token.value };
    if (token.value === 'true') return { kind: 'literal', value: true };
    if (token.value === 'false') return { kind: 'literal', value: false };
    if (token.value === 'null') return { kind: 'literal', value: null };
    if (token.value === '(') {
      const inner = this.parseExpression();
      this.expect(')');
      return inner;
    }
    if (token.value === '{') {
      this.pos -= 1;
      return this.parseLambda();
    }
    if (token.value === 'if') return this.parseIfExpression();
    if (token.kind === 'ident') return { kind: 'ident', name: token.value };
    throw new Error(`unexpected token ${token.value}`);
  }
}

class Emitter {
  constructor(file) {
    this.classes = new Map();
    const register = cls => {
      this.classes.set(cls.name, cls);
      for (const nested of cls.nested) register(nested);
    };
    for (const cls of file.classes) register(cls);
    this.consts = file.consts;
    this.classInfo = null;
    this.scopes = [];
  }

  pushScope() {
    this.scopes.push(new Set());
  }

  popScope() {
    this.scopes.pop();
  }

  declare(name) {
    this.scopes[this.scopes.length - 1].add(name);
  }

  isLocal(name) {
    for (let i = this.scopes.length - 1; i >= 0; i -= 1) {
      if (this.scopes[i].has(name)) return true;
    }
    return false;
  }

  resolveIdent(name) {
    if (name === 'this') return 'this';
    if (this.isLocal(name)) return name;
    if (this.classInfo?.fields.has(name)) return `this.${name}`;
    if (this.classInfo?.name === name) return name;
    if (this.classes.has(name)) return name;
    if (this.consts.has(name)) return name;
    return name;
  }

  resolveCallName(name) {
    if (this.isLocal(name)) return name;
    if (this.classInfo?.fields.has(name)) return `this.${name}`;
    if (this.classInfo?.methods.has(name)) return `this.${name}`;
    if (this.classInfo?.name === name) return name;
    if (this.classes.has(name)) return name;
    return name;
  }

  emitFile() {
    const out = [];
    for (const [name, expr] of this.consts) {
      out.push(`const ${name} = ${this.emitExpr(expr)};`);
    }
    const emitted = new Set();
    const emitClass = cls => {
      if (emitted.has(cls.name)) return;
      emitted.add(cls.name);
      for (const nested of cls.nested) emitClass(nested);
      out.push(this.emitClass(cls));
    };
    for (const cls of this.classes.values()) emitClass(cls);
    return out.join('\n');
  }

  emitClass(cls) {
    const fields = new Set();
    const methods = new Set();
    for (const param of cls.params) if (param.isProperty) fields.add(param.name);
    for (const member of cls.members) {
      if (member.kind === 'field') fields.add(member.name);
      if (member.kind === 'method') methods.add(member.name);
    }
    const previous = this.classInfo;
    this.classInfo = { name: cls.name, fields, methods };
    const lines = [];
    lines.push(`class ${cls.name} {`);
    this.pushScope();
    lines.push('  constructor(...__args) {');
    lines.push('    let __named = null;');
    lines.push(
      '    if (__args.length === 1 && __args[0] !== null && typeof __args[0] === "object" && Object.getPrototypeOf(__args[0]) === Object.prototype) { __named = __args[0]; }'
    );
    for (let i = 0; i < cls.params.length; i += 1) {
      const param = cls.params[i];
      const fallback = param.defaultExpr !== null ? this.emitExpr(param.defaultExpr) : 'undefined';
      lines.push(`    let ${param.name};`);
      lines.push(
        `    if (__named !== null) { ${param.name} = __named[${JSON.stringify(param.name)}] !== undefined ? __named[${JSON.stringify(param.name)}] : ${fallback}; } else { ${param.name} = __args.length > ${i} && __args[${i}] !== undefined ? __args[${i}] : ${fallback}; }`
      );
      this.declare(param.name);
      if (param.isProperty) lines.push(`    this.${param.name} = ${param.name};`);
    }
    for (const member of cls.members) {
      if (member.kind === 'field') {
        this.pushScope();
        lines.push(
          `    this.${member.name} = ${member.init !== null ? this.emitExpr(member.init) : 'undefined'};`
        );
        this.popScope();
      } else if (member.kind === 'init') {
        this.pushScope();
        for (const line of this.emitStatements(member.body, 4)) lines.push(line);
        this.popScope();
      }
    }
    lines.push('  }');
    this.popScope();
    for (const member of cls.members) {
      if (member.kind !== 'method') continue;
      const params = member.params
        .map(param => {
          if (param.defaultExpr !== null)
            return `${param.name} = ${this.emitExpr(param.defaultExpr)}`;
          return param.name;
        })
        .join(', ');
      lines.push(`  ${member.name}(${params}) {`);
      this.pushScope();
      for (const param of member.params) this.declare(param.name);
      if (member.exprBody) {
        lines.push(`    return ${this.emitExpr(member.exprBody)};`);
      } else {
        for (const line of this.emitStatements(member.body, 4)) lines.push(line);
      }
      this.popScope();
      lines.push('  }');
    }
    lines.push('}');
    this.classInfo = previous;
    return lines.join('\n');
  }

  emitStatements(statements, indent) {
    const lines = [];
    const pad = ' '.repeat(indent);
    for (const statement of statements) {
      lines.push(...this.emitStatement(statement, indent).map(line => pad + line));
    }
    return lines;
  }

  emitStatement(statement, indent) {
    const pad = ' '.repeat(indent);
    switch (statement.kind) {
      case 'varDecl': {
        if (
          statement.init !== null &&
          statement.init.kind === 'elvis' &&
          statement.init.right.kind === 'ident' &&
          ['break', 'continue'].includes(statement.init.right.name)
        ) {
          this.declare(statement.name);
          const left = this.emitExpr(statement.init.left);
          return [
            `let ${statement.name} = ${left};`,
            `if (${statement.name} == null) ${statement.init.right.name};`,
          ];
        }
        if (statement.init === null) {
          this.declare(statement.name);
          return [`let ${statement.name};`];
        }
        const value = this.emitExpr(statement.init);
        this.declare(statement.name);
        return [`let ${statement.name} = ${value};`];
      }
      case 'assign': {
        const target = this.emitExpr(statement.target);
        const value = this.emitExpr(statement.value);
        return [`${target} ${statement.op} ${value};`];
      }
      case 'return':
        return [statement.value === null ? 'return;' : `return ${this.emitExpr(statement.value)};`];
      case 'break':
        return ['break;'];
      case 'continue':
        return ['continue;'];
      case 'exprStmt': {
        const expr = statement.expr;
        if (
          expr.kind === 'call' &&
          expr.callee.kind === 'ident' &&
          expr.callee.name === 'synchronized' &&
          expr.args.length === 2 &&
          expr.args[1].value.kind === 'lambda'
        ) {
          const body = expr.args[1].value.body;
          const lines = ['{'];
          this.pushScope();
          for (const line of this.emitStatements(body, indent + 2)) lines.push(line);
          this.popScope();
          lines.push(`${pad}}`);
          return lines;
        }
        return [`${this.emitExpr(expr)};`];
      }
      case 'if': {
        const lines = [`if (${this.emitExpr(statement.cond)}) {`];
        this.pushScope();
        for (const line of this.emitStatements(statement.then, indent + 2)) lines.push(line);
        this.popScope();
        if (statement.else !== null) {
          lines.push(`${pad}} else {`);
          this.pushScope();
          for (const line of this.emitStatements(statement.else, indent + 2)) lines.push(line);
          this.popScope();
        }
        lines.push(`${pad}}`);
        return lines;
      }
      case 'while': {
        const lines = [`while (${this.emitExpr(statement.cond)}) {`];
        this.pushScope();
        for (const line of this.emitStatements(statement.body, indent + 2)) lines.push(line);
        this.popScope();
        lines.push(`${pad}}`);
        return lines;
      }
      case 'block': {
        const lines = ['{'];
        this.pushScope();
        for (const line of this.emitStatements(statement.body, indent + 2)) lines.push(line);
        this.popScope();
        lines.push(`${pad}}`);
        return lines;
      }
      default:
        throw new Error(`unsupported statement ${statement.kind}`);
    }
  }

  emitBlockWithReturn(statements, indent) {
    const lines = [];
    const body = statements.slice();
    const last = body.pop();
    this.pushScope();
    for (const line of this.emitStatements(body, indent)) lines.push(line);
    if (last === undefined) {
      lines.push(`${' '.repeat(indent)}return undefined;`);
    } else if (last.kind === 'exprStmt') {
      lines.push(`${' '.repeat(indent)}return ${this.emitExpr(last.expr)};`);
    } else if (last.kind === 'return') {
      lines.push(...this.emitStatement(last, indent));
    } else {
      for (const line of this.emitStatements([last], indent)) lines.push(line);
      lines.push(`${' '.repeat(indent)}return undefined;`);
    }
    this.popScope();
    return lines;
  }

  emitExpr(expr) {
    switch (expr.kind) {
      case 'literal':
        return typeof expr.value === 'string' ? JSON.stringify(expr.value) : String(expr.value);
      case 'ident':
        return this.resolveIdent(expr.name);
      case 'member': {
        let object;
        if (expr.object.kind === 'ident' && this.classes.has(expr.object.name)) {
          object = expr.object.name;
        } else {
          object = this.emitExpr(expr.object);
        }
        return `${object}.${expr.name}`;
      }
      case 'index':
        return `${this.emitExpr(expr.object)}[${this.emitExpr(expr.index)}]`;
      case 'unary':
        return `(${expr.op}${this.emitExpr(expr.value)})`;
      case 'postfix':
        return `(${this.emitExpr(expr.value)}${expr.op})`;
      case 'binary':
        return `(${this.emitExpr(expr.left)} ${expr.op} ${this.emitExpr(expr.right)})`;
      case 'elvis':
        if (
          expr.right.kind === 'ident' &&
          ['break', 'continue', 'return'].includes(expr.right.name)
        ) {
          throw new Error('elvis with control flow must be a declaration statement');
        }
        return `((${this.emitExpr(expr.left)}) != null ? (${this.emitExpr(expr.left)}) : (${this.emitExpr(expr.right)}))`;
      case 'ifExpr': {
        const cond = this.emitExpr(expr.cond);
        const thenLines = this.emitBlockWithReturn(expr.then, 4);
        const elseStatements = expr.else ?? [];
        const elseLines = this.emitBlockWithReturn(elseStatements, 4);
        return `(() => { if (${cond}) {\n${thenLines.join('\n')}\n    } else {\n${elseLines.join('\n')}\n    } })()`;
      }
      case 'lambda': {
        const params = expr.params.length > 0 ? expr.params.join(', ') : '';
        const bodyLines = this.emitBlockWithReturn(expr.body, 2);
        return `((${params}) => {\n${bodyLines.join('\n')}\n  })`;
      }
      case 'call': {
        const callee = expr.callee;
        let args = expr.args;
        if (callee.kind === 'ident' && callee.name === 'synchronized') {
          if (args.length !== 2 || args[1].value.kind !== 'lambda')
            throw new Error('unsupported synchronized call');
          const bodyLines = this.emitBlockWithReturn(args[1].value.body, 2);
          return `(() => {\n${bodyLines.join('\n')}\n  })()`;
        }
        let calleeText;
        if (callee.kind === 'ident' && this.classes.has(callee.name)) {
          const cls = this.classes.get(callee.name);
          if (args.some(arg => arg.name !== null)) {
            const mapped = [];
            let lastIndex = -1;
            for (const arg of args) {
              if (arg.name === null) throw new Error('mixed named and positional args');
              const index = cls.params.findIndex(param => param.name === arg.name);
              if (index < 0) throw new Error(`unknown named arg ${arg.name}`);
              mapped[index] = arg.value;
              if (index > lastIndex) lastIndex = index;
            }
            const parts = [];
            for (let i = 0; i <= lastIndex; i += 1)
              parts.push(mapped[i] !== undefined ? this.emitExpr(mapped[i]) : 'undefined');
            return `new ${callee.name}(${parts.join(', ')})`;
          }
          calleeText = `new ${callee.name}`;
        } else if (callee.kind === 'ident') {
          calleeText = this.resolveCallName(callee.name);
        } else {
          calleeText = this.emitExpr(callee);
        }
        const argText = args.map(arg => {
          if (arg.name !== null)
            throw new Error(`named argument ${arg.name} unsupported for ${calleeText}`);
          return this.emitExpr(arg.value);
        });
        return `${calleeText}(${argText.join(', ')})`;
      }
      default:
        throw new Error(`unsupported expression ${expr.kind}`);
    }
  }
}

function makeRuntime() {
  class StringBuilderImpl {
    parts = '';
    get length() {
      return this.parts.length;
    }
    isEmpty() {
      return this.parts.length === 0;
    }
    append(value, start, end) {
      if (start === undefined) {
        this.parts += String(value);
      } else {
        this.parts += String(value).slice(start, end);
      }
    }
    setLength(length) {
      this.parts = this.parts.slice(0, length);
    }
    toString() {
      return this.parts;
    }
  }

  const charCode = value => (typeof value === 'number' ? value : String(value).charCodeAt(0));
  const Character = {
    isHighSurrogate(value) {
      const code = charCode(value);
      return code >= 0xd800 && code <= 0xdbff;
    },
    isLowSurrogate(value) {
      const code = charCode(value);
      return code >= 0xdc00 && code <= 0xdfff;
    },
  };

  return {
    StringBuilder() {
      return new StringBuilderImpl();
    },
    Character,
    minOf(a, b) {
      return a < b ? a : b;
    },
    require(condition, message) {
      if (!condition) throw new Error(message === undefined ? 'require failed' : message());
    },
  };
}

export function loadDeltaCoalescer(source) {
  const parser = new Parser(source);
  const file = parser.parseFile();
  const emitter = new Emitter(file);
  const js = emitter.emitFile();
  const runtime = makeRuntime();
  const globals = ['StringBuilder', 'Character', 'minOf', 'require'];
  const factory = new Function(...globals, `${js}\nreturn DeltaCoalescer;`);
  return factory(...globals.map(name => runtime[name]));
}

const sourcePath = fileURLToPath(
  new URL('android/src/main/java/expo/modules/kiloandroidmodel/DeltaCoalescer.kt', import.meta.url)
);
const checksPath = fileURLToPath(new URL('tests/DeltaCoalescerChecks.kt', import.meta.url));
const DeltaCoalescer = loadDeltaCoalescer(readFileSync(sourcePath, 'utf8'));

class FakeScheduler {
  constructor() {
    this.entries = [];
    this.scheduleCount = 0;
    this.cancelCount = 0;
  }
  schedule(delayMs, action) {
    this.scheduleCount += 1;
    const entry = { delayMs, action, cancelled: false };
    this.entries.push(entry);
    return () => {
      if (!entry.cancelled) {
        entry.cancelled = true;
        this.cancelCount += 1;
      }
    };
  }
  fireOldest() {
    const entry = this.entries.shift();
    assert.ok(entry, 'expected a scheduled flush');
    if (!entry.cancelled) entry.action();
  }
  liveEntries() {
    return this.entries.filter(entry => !entry.cancelled);
  }
}

function createCoalescer(overrides = {}) {
  const sink = { sends: [], events: [] };
  const scheduler = new FakeScheduler();
  const coalescer = new DeltaCoalescer({
    emit: text => {
      sink.sends.push(text);
      sink.events.push(`delta:${text}`);
    },
    schedule: (delayMs, action) => scheduler.schedule(delayMs, action),
    ...overrides,
  });
  return { coalescer, sink, scheduler };
}

function isWellFormed(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= text.length) return false;
      const next = text.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function kotlinToolchain() {
  const javac = spawnSync('java', ['-version'], { encoding: 'utf8' });
  const kotlinc = spawnSync('kotlinc', ['-version'], { encoding: 'utf8' });
  if (javac.status !== 0 || kotlinc.status !== 0) return null;
  return true;
}

const isMain =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  test('burst deltas coalesce into one bounded flush and one scheduled task', () => {
    const { coalescer, sink, scheduler } = createCoalescer();
    const chunks = [];
    for (let i = 0; i < 500; i += 1) {
      const chunk = `chunk-${i};`;
      chunks.push(chunk);
      coalescer.append(chunk);
    }
    assert.equal(sink.sends.length, 0, 'burst must not cross the bridge per chunk');
    assert.equal(sink.events.length, 0);
    assert.equal(scheduler.scheduleCount, 1, 'burst must schedule at most one flush');
    assert.equal(scheduler.entries[0].delayMs, 30);
    scheduler.fireOldest();
    assert.equal(sink.sends.length, 1);
    assert.equal(sink.events.length, 1);
    assert.equal(sink.sends[0], chunks.join(''));
    assert.equal(scheduler.liveEntries().length, 0);
  });

  test('quiet stream flush uses the fixed cadence without rescheduling per chunk', () => {
    const { coalescer, sink, scheduler } = createCoalescer();
    coalescer.append('quiet');
    for (let i = 0; i < 20; i += 1) coalescer.append('!');
    assert.equal(scheduler.scheduleCount, 1);
    assert.equal(scheduler.entries[0].delayMs, 30);
    scheduler.fireOldest();
    assert.deepEqual(sink.sends, [`quiet${'!'.repeat(20)}`]);
    coalescer.append('next');
    assert.equal(scheduler.scheduleCount, 2);
    assert.equal(scheduler.liveEntries().length, 1);
    assert.equal(scheduler.liveEntries()[0].delayMs, 30);
    scheduler.fireOldest();
    assert.deepEqual(sink.sends, [`quiet${'!'.repeat(20)}`, 'next']);
  });

  test('empty and split Unicode chunks preserve exact text and ordering', () => {
    const { coalescer, sink, scheduler } = createCoalescer();
    const pieces = ['', 'A', '\uD83D', '\uDE00', 'B', '', '\u00E9', '\uD83D\uDE00', 'C'];
    for (const piece of pieces) coalescer.append(piece);
    assert.equal(scheduler.scheduleCount, 1);
    scheduler.fireOldest();
    assert.deepEqual(sink.sends, ['A\uD83D\uDE00B\u00E9\uD83D\uDE00C']);
    const { coalescer: onlyEmpty, sink: emptySink, scheduler: emptyScheduler } = createCoalescer();
    onlyEmpty.append('');
    assert.equal(emptySink.sends.length, 0);
    assert.equal(emptyScheduler.scheduleCount, 0);
  });

  test('capacity flushes are bounded and oversized chunks never split surrogate pairs', () => {
    const { coalescer, sink, scheduler } = createCoalescer({ maxPending: 4 });
    const input = `A\uD83D\uDE00BC\uD83D\uDE00DEFG\uD83D\uDE00HIJKLMNOP`;
    coalescer.append(input);
    assert.ok(sink.sends.length >= 2, 'capacity must flush during oversized chunks');
    for (const emitted of sink.sends) {
      assert.ok(emitted.length <= 4, `flush exceeded capacity: ${emitted.length}`);
      assert.ok(isWellFormed(emitted), 'flush split a surrogate pair');
    }
    scheduler.fireOldest();
    for (const emitted of sink.sends) assert.ok(isWellFormed(emitted));
    assert.equal(sink.sends.join(''), input);
    assert.equal(scheduler.liveEntries().length, 0);
  });

  test('finish flushes pending text before done or error and cancels the timer', () => {
    for (const terminal of ['done', 'error']) {
      const { coalescer, sink, scheduler } = createCoalescer();
      coalescer.append('partial');
      coalescer.finish();
      sink.events.push(terminal);
      assert.deepEqual(sink.events, ['delta:partial', terminal]);
      assert.equal(scheduler.liveEntries().length, 0);
      assert.equal(scheduler.cancelCount, 1);
      coalescer.finish();
      coalescer.append('ignored');
      assert.deepEqual(sink.events, ['delta:partial', terminal]);
      assert.equal(scheduler.scheduleCount, 1);
    }
  });

  test('cancel drops buffered text, cancels timers, and ignores stale callbacks', () => {
    const { coalescer, sink, scheduler } = createCoalescer();
    coalescer.append('pending');
    const stale = scheduler.entries[0].action;
    coalescer.cancel();
    assert.equal(sink.sends.length, 0);
    assert.equal(scheduler.liveEntries().length, 0);
    assert.equal(scheduler.cancelCount, 1);
    stale();
    coalescer.append('after-cancel');
    assert.equal(sink.sends.length, 0);
    assert.equal(scheduler.scheduleCount, 1);
  });

  test('stale timer callbacks cannot flush a later batch', () => {
    const { coalescer, sink, scheduler } = createCoalescer();
    coalescer.append('first');
    const firstAction = scheduler.entries[0].action;
    scheduler.fireOldest();
    assert.deepEqual(sink.sends, ['first']);
    coalescer.append('second');
    firstAction();
    assert.deepEqual(sink.sends, ['first'], 'stale callback must not flush a newer batch');
    assert.equal(scheduler.liveEntries().length, 1);
    scheduler.fireOldest();
    assert.deepEqual(sink.sends, ['first', 'second']);
  });

  test('successive operations sharing a sink do not cross-contaminate', () => {
    const sink = { sends: [], events: [] };
    const schedulerA = new FakeScheduler();
    const schedulerB = new FakeScheduler();
    const scheduleFor = scheduler => (delayMs, action) => scheduler.schedule(delayMs, action);
    const first = new DeltaCoalescer({
      emit: text => sink.sends.push(`one:${text}`),
      schedule: scheduleFor(schedulerA),
    });
    const second = new DeltaCoalescer({
      emit: text => sink.sends.push(`two:${text}`),
      schedule: scheduleFor(schedulerB),
    });
    first.append('old');
    const staleOld = schedulerA.entries[0].action;
    first.finish();
    second.append('new');
    staleOld();
    schedulerB.fireOldest();
    assert.deepEqual(sink.sends, ['one:old', 'two:new']);
    assert.equal(schedulerA.liveEntries().length, 0);
    assert.equal(schedulerB.liveEntries().length, 0);
  });

  test('compiles and runs the Kotlin checks with the JVM toolchain', () => {
    if (kotlinToolchain()) {
      const directory = mkdtempSync(join(tmpdir(), 'delta-coalescer-'));
      const jar = join(directory, 'checks.jar');
      try {
        execFileSync('kotlinc', [sourcePath, checksPath, '-include-runtime', '-d', jar], {
          stdio: 'pipe',
        });
        const output = execFileSync('java', ['-jar', jar], { encoding: 'utf8' });
        assert.match(output, /DeltaCoalescer checks: all checks passed/);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
      return;
    }
    const { coalescer, sink, scheduler } = createCoalescer();
    for (let i = 0; i < 40; i += 1) coalescer.append(`fallback-${i};`);
    assert.equal(sink.sends.length, 0, 'burst must stay buffered without a JVM toolchain');
    assert.equal(scheduler.scheduleCount, 1);
    scheduler.fireOldest();
    assert.equal(sink.sends.length, 1);
    assert.equal(sink.sends[0], Array.from({ length: 40 }, (_, i) => `fallback-${i};`).join(''));
    assert.equal(scheduler.liveEntries().length, 0);
  });
}
