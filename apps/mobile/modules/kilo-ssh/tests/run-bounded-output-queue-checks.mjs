/* eslint-disable anti-slop/no-runtime-typeof, curly, import/no-nodejs-modules, init-declarations, max-classes-per-file, max-depth, max-lines, max-params, no-bitwise, no-console, no-continue, no-extend-native, no-new-func, no-regex-spaces, prefer-const, typescript/no-implied-eval, typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unnecessary-condition, unicorn/consistent-existence-index-check, unicorn/no-immediate-mutation, unicorn/no-thenable, unicorn/number-literal-case, unicorn/prefer-at, unicorn/prefer-code-point, unicorn/prefer-spread, unicorn/prefer-ternary, unicorn/switch-case-braces -- this standalone test harness transpiles and executes production Kotlin without a JVM */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Minimal Kotlin-subset transpiler for the production BoundedOutputQueue.kt so
// this benchmark executes the actual queue implementation on both revisions.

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
    if (this.accept('try')) {
      const body = this.parseBody();
      const catches = [];
      this.skipNewlines();
      while (this.accept('catch')) {
        if (catches.length > 0) throw new Error('multiple catch clauses are not supported');
        this.expect('(');
        const name = this.next().value;
        if (this.accept(':')) this.skipType(true);
        this.expect(')');
        catches.push({ name, body: this.parseBody() });
        this.skipNewlines();
      }
      let finalizer = null;
      if (this.accept('finally')) finalizer = this.parseBody();
      return { kind: 'try', body, catches, finalizer };
    }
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
          ['break', 'continue', 'return'].includes(statement.init.right.name)
        ) {
          this.declare(statement.name);
          const left = this.emitExpr(statement.init.left);
          const flow = statement.init.right.name;
          return [
            `let ${statement.name} = ${left};`,
            flow === 'return'
              ? `if (${statement.name} == null) return;`
              : `if (${statement.name} == null) ${flow};`,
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
      case 'try': {
        const lines = ['try {'];
        this.pushScope();
        for (const line of this.emitStatements(statement.body, indent + 2)) lines.push(line);
        this.popScope();
        for (const clause of statement.catches) {
          lines.push(`${pad}} catch (${clause.name}) {`);
          this.pushScope();
          this.declare(clause.name);
          for (const line of this.emitStatements(clause.body, indent + 2)) lines.push(line);
          this.popScope();
        }
        if (statement.finalizer !== null) {
          lines.push(`${pad}} finally {`);
          this.pushScope();
          for (const line of this.emitStatements(statement.finalizer, indent + 2)) lines.push(line);
          this.popScope();
        }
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
  const stats = { copies: 0, arrays: 0, allocatedBytes: 0, arrayCopyCalls: 0 };
  const allocatedArrays = new Set();

  Object.defineProperty(Uint8Array.prototype, 'size', {
    get() {
      return this.length;
    },
    configurable: true,
  });
  Uint8Array.prototype.isEmpty = function isEmpty() {
    return this.length === 0;
  };
  Uint8Array.prototype.copyOf = function copyOf() {
    stats.copies += this.length;
    stats.arrays += 1;
    stats.allocatedBytes += this.length;
    const result = new Uint8Array(this);
    allocatedArrays.add(result);
    return result;
  };
  Uint8Array.prototype.copyOfRange = function copyOfRange(from, to) {
    const length = to - from;
    stats.copies += length;
    stats.arrays += 1;
    stats.allocatedBytes += length;
    const result = new Uint8Array(this.subarray(from, to));
    allocatedArrays.add(result);
    return result;
  };
  Number.prototype.toLong = function toLong() {
    return Math.trunc(this);
  };
  Number.prototype.toInt = function toInt() {
    return Math.trunc(this);
  };

  class ArrayDequeImpl {
    constructor() {
      this.items = [];
      this.head = 0;
    }
    get size() {
      return this.items.length - this.head;
    }
    addLast(value) {
      this.items.push(value);
    }
    peekFirst() {
      return this.head < this.items.length ? this.items[this.head] : null;
    }
    peekLast() {
      return this.items.length > this.head ? this.items[this.items.length - 1] : null;
    }
    removeFirst() {
      if (this.head >= this.items.length) throw new Error('empty deque');
      const value = this.items[this.head];
      this.items[this.head] = undefined;
      this.head += 1;
      if (this.head >= 1024 && this.head * 2 >= this.items.length) {
        this.items = this.items.slice(this.head);
        this.head = 0;
      }
      return value;
    }
    isEmpty() {
      return this.head >= this.items.length;
    }
    clear() {
      this.items = [];
      this.head = 0;
    }
  }

  const runtime = {
    stats,
    allocatedArrays,
    ByteArray(size) {
      stats.arrays += 1;
      stats.allocatedBytes += size;
      const result = new Uint8Array(size);
      allocatedArrays.add(result);
      return result;
    },
    ArrayDeque() {
      return new ArrayDequeImpl();
    },
    Any() {
      return {};
    },
    System: {
      arraycopy(source, sourceOffset, destination, destinationOffset, length) {
        stats.copies += length;
        stats.arrayCopyCalls += 1;
        destination.set(source.subarray(sourceOffset, sourceOffset + length), destinationOffset);
      },
    },
    minOf(a, b) {
      return a < b ? a : b;
    },
    maxOf(a, b) {
      return a > b ? a : b;
    },
    require(condition, message) {
      if (!condition) throw new Error(message === undefined ? 'require failed' : message());
    },
  };
  return runtime;
}

function loadQueue(source) {
  const parser = new Parser(source);
  const file = parser.parseFile();
  const emitter = new Emitter(file);
  const js = emitter.emitFile();
  const runtime = makeRuntime();
  const globals = [
    'stats',
    'ByteArray',
    'ArrayDeque',
    'Any',
    'System',
    'minOf',
    'maxOf',
    'require',
  ];
  const values = globals.map(name => runtime[name]);
  const factory = new Function(...globals, `${js}\nreturn BoundedOutputQueue;`);
  const Queue = factory(...values);
  return { Queue, stats: runtime.stats, allocatedArrays: runtime.allocatedArrays };
}

const queueSource = readFileSync(
  fileURLToPath(
    new URL(
      '../android/src/main/java/ai/kilo/reactnativessh/terminal/BoundedOutputQueue.kt',
      import.meta.url
    )
  ),
  'utf8'
);
const { Queue, stats, allocatedArrays } = loadQueue(queueSource);

function bytesOf(text) {
  return Uint8Array.from(text, ch => ch.charCodeAt(0));
}

function createQueue(overrides = {}) {
  const scheduled = [];
  const delivered = [];
  const closes = [];
  const completed = [];
  const record = (bytes, offset, count, continuation) => {
    const entry = {
      array: bytes,
      offset,
      count,
      continuation,
      data: Array.from(bytes.subarray(offset, offset + count)),
    };
    delivered.push(entry);
  };
  const queue = new Queue({
    maxPendingBytes: overrides.maxPendingBytes ?? 1024 * 1024,
    maxDrainBytes: overrides.maxDrainBytes ?? 64 * 1024,
    scheduleDrain: fn => {
      scheduled.push(fn);
    },
    deliverData: (bytes, offset, count) => {
      record(bytes, offset, count, false);
      if (overrides.onData) overrides.onData(queue, bytes, offset, count);
    },
    deliverClosed: (exitStatus, error) => {
      closes.push([exitStatus, error]);
      if (overrides.onClose) overrides.onClose(queue, exitStatus, error);
    },
    deliverContinuation: (bytes, offset, count) => {
      record(bytes, offset, count, true);
      if (overrides.onContinuation) overrides.onContinuation(queue, bytes, offset, count);
    },
    deliverDrainComplete: () => {
      completed.push(true);
      if (overrides.onComplete) overrides.onComplete(queue);
    },
    onDeliveryError: error => {
      if (overrides.onError) overrides.onError(queue, error);
    },
  });
  return { queue, scheduled, delivered, closes, completed };
}

function drainAll(scheduled) {
  let guard = 0;
  while (scheduled.length > 0) {
    guard += 1;
    if (guard > 10000) throw new Error('drain did not settle');
    scheduled.shift()();
  }
}

function deliveredBytes(delivered) {
  const out = [];
  for (const entry of delivered) out.push(...entry.data);
  return out;
}

// Enqueue copies caller input and preserves FIFO order.
{
  const { queue, scheduled, delivered } = createQueue({ maxPendingBytes: 128, maxDrainBytes: 64 });
  const input = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  queue.enqueue(input);
  input.fill(0);
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.deepEqual(deliveredBytes(delivered), [1, 2, 3, 4, 5, 6, 7, 8]);
}

// Burst coalescing, pending-byte cap, dropped-byte accounting, and tail retention.
{
  const { queue, scheduled, delivered } = createQueue({ maxPendingBytes: 128, maxDrainBytes: 64 });
  const allInput = [];
  for (let i = 0; i < 200; i += 1) {
    const chunk = Uint8Array.from({ length: 10 }, (_, j) => (i * 10 + j) & 0xff);
    allInput.push(...chunk);
    queue.enqueue(chunk);
    assert.ok(queue.currentPendingBytes() <= 128);
  }
  assert.equal(scheduled.length, 1);
  assert.equal(queue.droppedBytes, 2000 - 128);
  scheduled.shift()();
  const firstDrain = delivered.reduce((sum, entry) => sum + entry.count, 0);
  assert.equal(firstDrain, 64);
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.deepEqual(deliveredBytes(delivered), allInput.slice(-128));
}

// Oversized input retains only the trailing maxPendingBytes.
{
  const { queue, scheduled, delivered } = createQueue({ maxPendingBytes: 32, maxDrainBytes: 32 });
  const huge = Uint8Array.from({ length: 100 }, (_, i) => i);
  queue.enqueue(huge);
  assert.equal(queue.currentPendingBytes(), 32);
  assert.equal(queue.droppedBytes, 68);
  drainAll(scheduled);
  assert.deepEqual(deliveredBytes(delivered), Array.from(huge.subarray(68)));
}

// Close is delivered only after queued output finishes draining.
{
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 4,
  });
  queue.enqueue(bytesOf('abcdefgh'));
  queue.enqueueClose(0, null);
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.deepEqual(
    delivered.map(entry => String.fromCharCode(...entry.data)),
    ['abcd']
  );
  assert.equal(closes.length, 0);
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.deepEqual(
    delivered.map(entry => String.fromCharCode(...entry.data)),
    ['abcd', 'efgh']
  );
  assert.deepEqual(closes, [[0, null]]);
}

// Generation fencing rejects stale bytes and close after reset.
{
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
  });
  const oldGeneration = queue.reset();
  const newGeneration = queue.reset();
  queue.enqueue(bytesOf('old-bytes'), oldGeneration);
  queue.enqueueClose(1, 'stale-close', oldGeneration);
  queue.enqueue(bytesOf('new-bytes'), newGeneration);
  queue.enqueueClose(0, null, newGeneration);
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'new-bytes');
  assert.deepEqual(closes, [[0, null]]);
}

// Reset drops queued output and invalidates already scheduled drains.
{
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
  });
  queue.enqueue(bytesOf('stale'));
  queue.enqueueClose(1, 'old');
  queue.reset();
  drainAll(scheduled);
  assert.equal(delivered.length, 0);
  assert.equal(closes.length, 0);
  assert.equal(queue.currentPendingBytes(), 0);
}

// Enqueue during delivery schedules exactly one follow-up drain.
{
  let reinjected = false;
  const { queue, scheduled, delivered } = createQueue({
    maxPendingBytes: 64,
    maxDrainBytes: 4,
    onData: q => {
      if (!reinjected) {
        reinjected = true;
        q.enqueue(bytesOf('efgh'));
      }
    },
  });
  queue.enqueue(bytesOf('abcd'));
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'abcdefgh');
}

// A logical drain spanning two segments continues without resetting per-drain state.
{
  const { queue, scheduled, delivered } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
  });
  const input = [];
  for (let i = 0; i < 64; i += 1) input.push(1);
  for (let i = 0; i < 64; i += 1) input.push(2);
  input.push(3);
  const tail = input.slice(1);
  queue.enqueue(Uint8Array.from(input.slice(0, 64)));
  queue.enqueue(Uint8Array.from(input.slice(64, 128)));
  queue.enqueue(Uint8Array.from(input.slice(128)));
  assert.equal(queue.currentPendingBytes(), 128);
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[0].continuation, false);
  assert.equal(delivered[1].continuation, true);
  assert.equal(delivered[0].count, 63);
  assert.equal(delivered[1].count, 1);
  drainAll(scheduled);
  assert.deepEqual(deliveredBytes(delivered), tail);
  assert.equal(delivered.length, 4);
  assert.deepEqual(
    delivered.map(entry => entry.continuation),
    [false, true, false, true],
    'drains spanning partial segments must alternate primary and continuation callbacks'
  );
}

// A fragmented burst spanning many owned segments drains within one callback.
{
  const { queue, scheduled, delivered, completed } = createQueue({
    maxPendingBytes: 1024 * 1024,
    maxDrainBytes: 64 * 1024,
  });
  const chunkSize = 4096;
  for (let i = 0; i < 16; i += 1) {
    queue.enqueue(Uint8Array.from({ length: chunkSize }, (_, j) => (i + j) & 0xff));
  }
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(scheduled.length, 0);
  assert.equal(delivered.length, 16);
  assert.equal(delivered[0].continuation, false);
  assert.ok(delivered.slice(1).every(entry => entry.continuation));
  assert.equal(
    delivered.reduce((sum, entry) => sum + entry.count, 0),
    16 * chunkSize
  );
  assert.equal(completed.length, 1, 'one drain must notify completion once');
}

// Each drain slice completes once, and a reset mid-drain still completes the
// slice that already delivered output.
{
  const { queue, scheduled, delivered, completed } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
  });
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 2));
  queue.enqueue(Uint8Array.from([3]));
  scheduled.shift()();
  assert.equal(delivered.length, 2);
  assert.equal(completed.length, 1);
  scheduled.shift()();
  assert.equal(delivered.length, 4);
  assert.equal(completed.length, 2);

  let resetOnce = false;
  const resetQueue = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
    onData: q => {
      if (!resetOnce) {
        resetOnce = true;
        q.reset();
      }
    },
  });
  resetQueue.queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  resetQueue.queue.enqueue(Uint8Array.from({ length: 64 }, () => 2));
  resetQueue.scheduled.shift()();
  assert.equal(resetQueue.delivered.length, 1);
  assert.equal(resetQueue.completed.length, 1);
}

// Drain completion still fires when the same drain also delivers a close signal.
{
  const { queue, scheduled, completed, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
  });
  queue.enqueue(bytesOf('first'));
  queue.enqueueClose(0, null);
  scheduled.shift()();
  assert.deepEqual(closes, [[0, null]]);
  assert.equal(completed.length, 1, 'close with data must still notify drain completion');
  queue.enqueue(bytesOf('second'));
  queue.enqueueClose(0, null);
  scheduled.shift()();
  assert.equal(closes.length, 2);
  assert.equal(completed.length, 2, 'duplicate close with data must notify drain completion');
  assert.equal(scheduled.length, 0);
}

// Reset during the first segment of a multi-segment drain drops the second segment.
{
  let resetOnce = false;
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
    onData: q => {
      if (!resetOnce) {
        resetOnce = true;
        q.reset();
      }
    },
  });
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 2));
  queue.enqueue(Uint8Array.from([3]));
  assert.equal(queue.currentPendingBytes(), 128);
  scheduled.shift()();
  drainAll(scheduled);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].continuation, false);
  assert.equal(delivered[0].count, 63);
  assert.equal(closes.length, 0);
  assert.equal(queue.currentPendingBytes(), 0);
}

// Reset during delivery drops an already captured close signal.
{
  let resetOnce = false;
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 64,
    maxDrainBytes: 64,
    onData: q => {
      if (!resetOnce) {
        resetOnce = true;
        q.reset();
      }
    },
  });
  queue.enqueue(bytesOf('abcd'));
  queue.enqueueClose(0, null);
  scheduled.shift()();
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'abcd');
  assert.equal(closes.length, 0);
}

// Reset during delivery invalidates the remaining queued output.
{
  let resetOnce = false;
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 64,
    maxDrainBytes: 4,
    onData: q => {
      if (!resetOnce) {
        resetOnce = true;
        q.reset();
      }
    },
  });
  queue.enqueue(bytesOf('abcdefgh'));
  queue.enqueueClose(0, null);
  scheduled.shift()();
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'abcd');
  assert.equal(closes.length, 0);
  assert.equal(queue.currentPendingBytes(), 0);
  queue.enqueue(bytesOf('ijkl'));
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'abcdijkl');
}

// Delivery exceptions are contained, reported, and still release the drain schedule.
{
  const errors = [];
  let failData = true;
  const { queue, scheduled, delivered, closes } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
    onData: () => {
      if (failData) throw new Error('emulator failure');
    },
    onError: (_q, error) => {
      errors.push(error);
    },
  });
  queue.enqueue(bytesOf('hello'));
  queue.enqueueClose(0, null);
  assert.doesNotThrow(() => scheduled.shift()());
  assert.equal(errors.length, 1);
  assert.equal(errors[0].message, 'emulator failure');
  assert.equal(scheduled.length, 0);
  assert.equal(queue.currentPendingBytes(), 0);
  assert.deepEqual(closes, [[0, null]]);

  failData = false;
  queue.enqueue(bytesOf('after'));
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'helloafter');
}

// A first-delivery exception aborts the slice even when budget and queued bytes remain.
{
  const errors = [];
  let failData = true;
  const { queue, scheduled, completed } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
    onData: () => {
      if (failData) throw new Error('data failure');
    },
    onError: (_q, error) => {
      errors.push(error.message);
    },
  });
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from([2]));
  assert.doesNotThrow(() => scheduled.shift()());
  assert.deepEqual(errors, ['data failure']);
  assert.equal(queue.currentPendingBytes(), 65);
  assert.equal(scheduled.length, 1);
  assert.equal(completed.length, 1);

  failData = false;
  drainAll(scheduled);
  assert.equal(queue.currentPendingBytes(), 0);
}

// Continuation exceptions stop the slice and reschedule the remaining bytes.
{
  const errors = [];
  let failContinuation = true;
  const { queue, scheduled, delivered, completed } = createQueue({
    maxPendingBytes: 128,
    maxDrainBytes: 64,
    onContinuation: () => {
      if (failContinuation) throw new Error('continuation failure');
    },
    onError: (_q, error) => {
      errors.push(error);
    },
  });
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from({ length: 64 }, () => 1));
  queue.enqueue(Uint8Array.from([2]));
  assert.doesNotThrow(() => scheduled.shift()());
  assert.equal(errors.length, 1);
  assert.equal(queue.currentPendingBytes(), 64);
  assert.equal(scheduled.length, 1);
  assert.equal(completed.length, 1);

  failContinuation = false;
  drainAll(scheduled);
  assert.equal(
    delivered.reduce((sum, entry) => sum + entry.count, 0),
    128
  );
  assert.equal(queue.currentPendingBytes(), 0);
}

// Close and drain-complete exceptions are contained, and a throwing error reporter is guarded.
{
  const errors = [];
  const { queue, scheduled, completed, closes } = createQueue({
    maxPendingBytes: 64,
    maxDrainBytes: 64,
    onClose: () => {
      throw new Error('close failure');
    },
    onComplete: () => {
      throw new Error('complete failure');
    },
    onError: (_q, error) => {
      errors.push(error.message);
      throw new Error('reporter failure');
    },
  });
  queue.enqueue(bytesOf('abcd'));
  queue.enqueueClose(0, null);
  assert.doesNotThrow(() => scheduled.shift()());
  assert.deepEqual(errors, ['close failure', 'complete failure']);
  assert.equal(closes.length, 1);
  assert.equal(completed.length, 1);
  assert.equal(scheduled.length, 0);
}

// A reset followed by a delivery exception leaves the replacement generation scheduled.
{
  const errors = [];
  let acted = false;
  const { queue, scheduled, delivered } = createQueue({
    maxPendingBytes: 64,
    maxDrainBytes: 64,
    onData: q => {
      if (acted) return;
      acted = true;
      q.reset();
      q.enqueue(bytesOf('new'));
      throw new Error('late data failure');
    },
    onError: (_q, error) => {
      errors.push(error.message);
    },
  });
  queue.enqueue(bytesOf('old'));
  assert.equal(scheduled.length, 1);
  assert.doesNotThrow(() => scheduled.shift()());
  assert.deepEqual(errors, ['late data failure']);
  assert.equal(scheduled.length, 1);
  drainAll(scheduled);
  assert.equal(String.fromCharCode(...deliveredBytes(delivered)), 'oldnew');
}

// Structural allocation and work-count checks: drains deliver the exact
// enqueue-owned buffers, allocate no byte arrays, and coalesce fragmented bursts.
{
  const ownedBeforeEnqueue = new Set(allocatedArrays);
  const statsBeforeEnqueue = { ...stats };
  const { queue, scheduled, delivered } = createQueue({
    maxPendingBytes: 1024 * 1024,
    maxDrainBytes: 64 * 1024,
  });
  const inputChunks = 500;
  const chunkSize = 10;
  const expected = [];
  for (let i = 0; i < inputChunks; i += 1) {
    const chunk = Uint8Array.from({ length: chunkSize }, (_, j) => (i * 11 + j * 3) & 0xff);
    expected.push(...chunk);
    queue.enqueue(chunk);
  }
  assert.equal(scheduled.length, 1);
  assert.equal(queue.currentPendingBytes(), inputChunks * chunkSize);
  const enqueuedArrayCount = allocatedArrays.size - ownedBeforeEnqueue.size;
  assert.ok(
    enqueuedArrayCount <= 8,
    `expected coalesced segments, got ${enqueuedArrayCount} arrays`
  );
  assert.ok(
    stats.arrays - statsBeforeEnqueue.arrays <= 8,
    'fragmented enqueue allocated too many arrays'
  );

  const ownedBeforeDrain = new Set(allocatedArrays);
  const statsBeforeDrain = { ...stats };
  drainAll(scheduled);
  assert.equal(stats.arrays, statsBeforeDrain.arrays, 'drain must not allocate byte arrays');
  assert.equal(
    stats.allocatedBytes,
    statsBeforeDrain.allocatedBytes,
    'drain must not allocate byte storage'
  );
  assert.ok(
    delivered.length <= enqueuedArrayCount,
    `expected bounded callbacks, got ${delivered.length}`
  );
  assert.equal(
    delivered.reduce((sum, entry) => sum + entry.count, 0),
    inputChunks * chunkSize
  );
  assert.deepEqual(deliveredBytes(delivered), expected);
  for (const entry of delivered) {
    assert.ok(ownedBeforeDrain.has(entry.array), 'delivered array must be an enqueue-owned buffer');
    assert.ok(entry.count > 0);
    assert.ok(entry.offset >= 0 && entry.offset + entry.count <= entry.array.length);
  }
}

// Terminal emulator accepts nonzero-offset ranges without materializing a copy.
{
  const terminalSessionSource = readFileSync(
    fileURLToPath(
      new URL('../android/src/main/java/com/termux/terminal/TerminalSession.java', import.meta.url)
    ),
    'utf8'
  );
  const terminalEmulatorSource = readFileSync(
    fileURLToPath(
      new URL('../android/src/main/java/com/termux/terminal/TerminalEmulator.java', import.meta.url)
    ),
    'utf8'
  );
  const appendOutput = terminalSessionSource.match(
    /public void appendOutput\(byte\[\] data, int offset, int count\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(appendOutput, 'TerminalSession.appendOutput missing');
  assert.ok(appendOutput[1].includes('mEmulator.append(data, offset, count);'));
  assert.ok(!appendOutput[1].includes('new byte['), 'appendOutput must not copy slices');
  assert.ok(!appendOutput[1].includes('System.arraycopy'), 'appendOutput must not copy slices');

  const twoArgAppend = terminalEmulatorSource.match(
    /public void append\(byte\[\] buffer, int length\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(twoArgAppend, 'two-argument append API missing');
  assert.ok(twoArgAppend[1].includes('append(buffer, 0, length);'));

  const deferredOutput = terminalSessionSource.match(
    /public void appendOutputDeferred\(byte\[\] data, int offset, int count\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(deferredOutput, 'TerminalSession.appendOutputDeferred missing');
  assert.ok(deferredOutput[1].includes('mEmulator.append(data, offset, count);'));
  assert.ok(!deferredOutput[1].includes('notifyScreenUpdate'));

  const continuationOutput = terminalSessionSource.match(
    /public void appendOutputContinuation\(byte\[\] data, int offset, int count\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(continuationOutput, 'TerminalSession.appendOutputContinuation missing');
  assert.ok(continuationOutput[1].includes('mEmulator.appendContinued(data, offset, count);'));
  assert.ok(!continuationOutput[1].includes('new byte['), 'continuation output must not copy');
  assert.ok(
    !continuationOutput[1].includes('System.arraycopy'),
    'continuation output must not copy'
  );
  assert.ok(
    !continuationOutput[1].includes('notifyScreenUpdate'),
    'continuation segments must not notify the screen individually'
  );

  const notifyDrained = terminalSessionSource.match(
    /public void notifyOutputDrained\(\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(notifyDrained, 'TerminalSession.notifyOutputDrained missing');
  assert.ok(notifyDrained[1].includes('notifyScreenUpdate();'));

  const terminalViewSource = readFileSync(
    fileURLToPath(
      new URL(
        '../android/src/main/java/ai/kilo/reactnativessh/terminal/ReactNativeSshTerminalView.kt',
        import.meta.url
      )
    ),
    'utf8'
  );
  assert.ok(terminalViewSource.includes('appendOutputDeferred('));
  assert.ok(terminalViewSource.includes('appendOutputContinuation('));
  assert.ok(terminalViewSource.includes('deliverDrainComplete'));
  assert.ok(terminalViewSource.includes('notifyOutputDrained()'));

  const rangeAppend = terminalEmulatorSource.match(
    /public void append\(byte\[\] buffer, int offset, int length\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(rangeAppend, 'range append overload missing');
  const rangeBody = rangeAppend[1];
  assert.ok(!rangeBody.includes('new byte['), 'range append must not copy');
  assert.ok(!rangeBody.includes('System.arraycopy'), 'range append must not copy');
  assert.equal((rangeBody.match(/mRepEmittedThisAppend = 0;/g) ?? []).length, 1);
  assert.ok(rangeBody.includes('appendRange(buffer, offset, length);'));

  const continuedAppend = terminalEmulatorSource.match(
    /public void appendContinued\(byte\[\] buffer, int offset, int length\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(continuedAppend, 'continued append overload missing');
  const continuedBody = continuedAppend[1];
  assert.ok(!continuedBody.includes('mRepEmittedThisAppend = 0;'));
  assert.ok(!continuedBody.includes('new byte['), 'continued append must not copy');
  assert.ok(!continuedBody.includes('System.arraycopy'), 'continued append must not copy');
  assert.ok(continuedBody.includes('appendRange(buffer, offset, length);'));

  const rangeHelper = terminalEmulatorSource.match(
    /private void appendRange\(byte\[\] buffer, int offset, int length\) \{([\s\S]*?)\n    \}/
  );
  assert.ok(rangeHelper, 'range append helper missing');
  assert.ok(rangeHelper[1].includes('int end = offset + length;'));
  assert.ok(rangeHelper[1].includes('for (int i = offset; i < end; i++)'));
  assert.ok(rangeHelper[1].includes('processByte(buffer[i]);'));
}

console.log('BoundedOutputQueue checks: all checks passed');
