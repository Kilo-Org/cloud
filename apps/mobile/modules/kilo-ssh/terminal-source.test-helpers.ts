/* eslint-disable no-continue, no-plusplus -- shared Java/Kotlin source scanners used only by terminal behavior tests */

export type JavaMethod = {
  method: string;
  params: string[];
  body: string;
};

export function stripJavaComments(source: string): string {
  let result = '';
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      result += ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        result += current;
        i++;
        if (current === '\\' && i < source.length) {
          result += source[i];
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }
    result += ch;
    i++;
  }
  return result;
}

export function findClosingBrace(source: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < source.length;) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < source.length) {
        const current = source[i];
        i++;
        if (current === '\\' && i < source.length) {
          i++;
        } else if (current === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '{') {
      depth++;
    }
    if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
  }
  throw new Error('Unbalanced braces in Java source');
}

export function extractJavaMethod(
  source: string,
  name: string,
  signatureHint?: string
): JavaMethod {
  const pattern = new RegExp(
    `\\b(?:(?:public|private|protected)\\s+)?(?:(?:static|final)\\s+)*[\\w<>\\[\\]]+\\s+${name}\\s*\\(`,
    'g'
  );
  let match: RegExpExecArray | null = null;
  while ((match = pattern.exec(source))) {
    const openParen = source.indexOf('(', match.index);
    const closeParen = source.indexOf(')', openParen);
    if (openParen === -1 || closeParen === -1) {
      continue;
    }
    const header = source.slice(match.index, closeParen + 1);
    if (signatureHint && !header.includes(signatureHint)) {
      continue;
    }
    const open = source.indexOf('{', closeParen);
    const close = findClosingBrace(source, open);
    const method = source.slice(match.index, close + 1);
    const rawParams = source.slice(openParen + 1, closeParen).trim();
    const params =
      rawParams.length === 0
        ? []
        : rawParams.split(',').map(param => {
            const paramName = param.trim().split(/\s+/).at(-1);
            if (!paramName || !/^\w+$/.test(paramName)) {
              throw new Error(`Malformed Java parameter in ${name}`);
            }
            return paramName;
          });
    return { method, params, body: source.slice(open + 1, close) };
  }
  throw new Error(`Missing Java method: ${name}`);
}

export function extractMethod(source: string, name: string, signatureHint?: string): string {
  return extractJavaMethod(source, name, signatureHint).method;
}

export function extractMethodBody(source: string, name: string, signatureHint?: string): string {
  return extractJavaMethod(source, name, signatureHint).body;
}

export function translateInstanceMethod(
  source: string,
  name: string,
  translateJava: (code: string) => string
): string {
  const method = extractMethod(source, name);
  const header = /^[^(]*\b(\w+)\s*\(([^)]*)\)\s*\{/.exec(method);
  if (!header) {
    throw new Error(`Unsupported Java method header: ${name}`);
  }
  const params = (header[2] ?? '')
    .split(',')
    .map(param => param.trim())
    .filter(Boolean)
    .map(param => param.split(/\s+/).pop())
    .join(', ');
  const body = method.slice(method.indexOf('{'));
  return `function ${header[1]}(${params}) ${translateJava(body)}`;
}
