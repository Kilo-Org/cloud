import LinkifyIt from 'linkify-it';
import { toSafeHttpUrl } from '@/lib/safe-http-url';

const httpValidator = new LinkifyIt();
const WHITESPACE_CHAR = /\s/;
const INITIAL_NORMALIZED_PREFIX = 32;
const NORMALIZED_PREFIX_MARGIN = 128;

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

      let rawPosition = pos;
      let normalized = '';
      let normalizedLength = 0;
      let depth = 0;
      let exhausted = false;
      let hasTerminator = false;
      let target = INITIAL_NORMALIZED_PREFIX;

      const extendTo = (nextTarget: number): void => {
        while (normalizedLength < nextTarget && rawPosition < text.length) {
          const char = text[rawPosition];
          if (WHITESPACE_CHAR.test(char)) {
            exhausted = true;
            return;
          }
          if (char === '(') {
            depth += 1;
            normalized += 'x';
          } else if (char === ')') {
            if (depth > 0) {
              depth -= 1;
              normalized += 'x';
            } else {
              hasTerminator = true;
              normalized += ')';
            }
          } else {
            if (char === '<' || char === '>') hasTerminator = true;
            normalized += char;
          }
          rawPosition += 1;
          normalizedLength += 1;
        }
        if (rawPosition >= text.length) exhausted = true;
      };

      for (;;) {
        extendTo(target);
        if (normalizedLength === 0) return 0;
        const matched = httpValidator.testSchemaAt(normalized, 'http:', 0);
        if (exhausted) return matched;
        if (matched < normalizedLength) {
          if (hasTerminator || matched + NORMALIZED_PREFIX_MARGIN <= normalizedLength) {
            return matched;
          }
          target = matched + NORMALIZED_PREFIX_MARGIN;
          continue;
        }
        target = normalizedLength * 2;
      }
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
