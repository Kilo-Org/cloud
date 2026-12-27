import LinkifyIt from 'linkify-it';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

const httpValidator = new LinkifyIt();
const WHITESPACE_CHAR = /\s/;
const MAX_AUTHORITY_CHARS = 50;

type BalancedSegment = '[' | '{' | '"' | "'";

function isControlCharacter(char: string): boolean {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function isAuthorityCharacter(char: string): boolean {
  return !isControlCharacter(char) && !WHITESPACE_CHAR.test(char) && !'@/[]()'.includes(char);
}

function isPathSeparator(char: string): boolean {
  return char === '/' || char === '?' || char === '#';
}

function isTextSeparator(char: string): boolean {
  return char === '<' || char === '>' || char === '\uff5c';
}

function isSegmentCloser(segment: BalancedSegment, char: string): boolean {
  return (
    (segment === '[' && char === ']') ||
    (segment === '{' && char === '}') ||
    (segment === '"' && char === '"') ||
    (segment === "'" && char === "'")
  );
}

function trimTrailingPunctuation(url: string): string {
  let end = url.length;
  while (end > 0) {
    const code = url.charCodeAt(end - 1);
    if (code === 46 || code === 44 || code === 59 || code === 58 || code === 33 || code === 63) {
      end--;
      continue;
    }
    break;
  }
  return end === url.length ? url : url.slice(0, end);
}

const linkify = new LinkifyIt({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false })
  .add('ftp:', null)
  .add('mailto:', null)
  .add('//', null)
  .add('http:', {
    validate(text, pos) {
      const length = httpValidator.testSchemaAt(text, 'http:', pos);
      let hasParenthesis = false;
      const lengthEnd = pos + length;
      for (let index = pos; index < lengthEnd; index++) {
        if (text.charCodeAt(index) === 40) {
          hasParenthesis = true;
          break;
        }
      }
      if (!hasParenthesis) return length;

      // The default matcher only accepts a parenthesized URL that starts with
      // the protocol separator, so normalize and scan that tail once.
      if (text.charCodeAt(pos) !== 47 || text.charCodeAt(pos + 1) !== 47) return 0;

      let rawPosition = pos + 2;
      let normalized = '//';
      let depth = 0;
      let authorityPossible = true;
      let authorityLength = 0;
      let pathStarted = false;
      let segment: BalancedSegment | null = null;

      while (rawPosition < text.length) {
        const char = text[rawPosition];
        if (WHITESPACE_CHAR.test(char)) break;

        let normalizedChar = char;
        if (char === '(') {
          depth += 1;
          normalizedChar = 'x';
        } else if (char === ')') {
          if (depth > 0) {
            depth -= 1;
            normalizedChar = 'x';
          }
        }

        normalized += normalizedChar;
        rawPosition += 1;

        if (isControlCharacter(normalizedChar)) break;

        if (authorityPossible) {
          if (normalizedChar === '@') {
            authorityPossible = false;
          } else if (
            authorityLength < MAX_AUTHORITY_CHARS &&
            isAuthorityCharacter(normalizedChar)
          ) {
            authorityLength += 1;
          } else {
            authorityPossible = false;
          }
        }

        const previousSegment = segment;
        if (!pathStarted && isPathSeparator(normalizedChar)) pathStarted = true;
        if (pathStarted) {
          if (segment === null) {
            if (
              normalizedChar === '[' ||
              normalizedChar === '{' ||
              normalizedChar === '"' ||
              normalizedChar === "'"
            ) {
              segment = normalizedChar;
            }
          } else if (isSegmentCloser(segment, normalizedChar)) {
            segment = null;
          }
        }
        const closedSegment = previousSegment !== null && segment === null;

        if (authorityPossible) continue;
        if (pathStarted) {
          if (
            segment === null &&
            !closedSegment &&
            (isTextSeparator(normalizedChar) ||
              normalizedChar === ']' ||
              normalizedChar === '}' ||
              normalizedChar === ')')
          ) {
            break;
          }
        } else if (
          isTextSeparator(normalizedChar) ||
          normalizedChar === ']' ||
          normalizedChar === '}' ||
          normalizedChar === ')' ||
          normalizedChar === '[' ||
          normalizedChar === '{' ||
          normalizedChar === '"' ||
          normalizedChar === "'"
        ) {
          break;
        }
      }

      return httpValidator.testSchemaAt(normalized, 'http:', 0);
    },
  });

export function extractSearchUrls(output?: string): string[] {
  if (!output) return [];
  const urls = new Set<string>();
  for (const match of linkify.match(output.replaceAll('`', ' ')) ?? []) {
    const url = toSafeHttpUrl(trimTrailingPunctuation(match.url));
    if (url) urls.add(url);
  }
  return [...urls];
}
