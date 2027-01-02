// The inline syntax markdown reads in ordinary text: an escape, a code span,
// emphasis, strikethrough, a link or image label, and an HTML tag or autolink.
const MARKDOWN_SYNTAX = /[\\`*_[\]~<]/g;
// A bare URL or address the renderer links on its own. It is copied exactly:
// a backslash inside it would become part of the link text and its target.
// Scanned separately in a single forward pass: an unanchored local-part run
// before `@` retries at every character of a long non-address run.
const URL_AUTOLINK = /(?:https?:\/\/|www\.)[^\s<>]+/g;
const EMAIL_LOCAL_CHAR = /[a-zA-Z\d.!#$%&'*+/=?^_`{|}~-]/;
const EMAIL_DOMAIN = /@[a-zA-Z\d-]+(?:\.[a-zA-Z\d-]+)+/y;

type AutolinkRun = { start: number; end: number };

const isEmailLocalChar = (char: string | undefined): boolean =>
  char !== undefined && EMAIL_LOCAL_CHAR.test(char);

/** The next bare URL at or after `from`, in O(1) amortized time over the source. */
function findNextUrl(source: string, from: number): AutolinkRun | null {
  URL_AUTOLINK.lastIndex = from;
  const match = URL_AUTOLINK.exec(source);
  return match === null ? null : { start: match.index, end: match.index + match[0].length };
}

/** The next bare address at or after `from`, probing domains before walking local parts. */
function findNextEmail(source: string, from: number): AutolinkRun | null {
  for (let at = source.indexOf('@', from); at !== -1; at = source.indexOf('@', at + 1)) {
    if (at !== from && isEmailLocalChar(source[at - 1])) {
      EMAIL_DOMAIN.lastIndex = at;
      const domain = EMAIL_DOMAIN.exec(source);
      if (domain !== null) {
        let start = at - 1;
        while (start > from && isEmailLocalChar(source[start - 1])) {
          start -= 1;
        }
        return { start, end: at + domain[0].length };
      }
    }
  }
  return null;
}

/** The earlier run; a tie goes to the URL branch, matching the original alternation order. */
function pickNextRun(url: AutolinkRun | null, email: AutolinkRun | null): AutolinkRun | null {
  if (url === null || email === null) {
    return url ?? email;
  }
  return url.start <= email.start ? url : email;
}

/**
 * Escapes the markdown syntax inside text copied out of HTML, so the characters
 * render as the source element held them (`a*b*c` stays three asterisks). The
 * delimiters the converter generates for real emphasis, code, links and images
 * are added after this and stay unescaped, and a bare URL or address keeps the
 * characters that make it a link.
 */
export function escapeText(source: string): string {
  let escaped = '';
  let cursor = 0;
  let url = findNextUrl(source, 0);
  let email = findNextEmail(source, 0);
  for (let next = pickNextRun(url, email); next !== null; next = pickNextRun(url, email)) {
    escaped += source.slice(cursor, next.start).replaceAll(MARKDOWN_SYNTAX, String.raw`\$&`);
    escaped += source.slice(next.start, next.end);
    cursor = next.end;
    if (url !== null && url.start < cursor) {
      url = findNextUrl(source, cursor);
    }
    if (email !== null && email.start < cursor) {
      email = findNextEmail(source, cursor);
    }
  }
  return escaped + source.slice(cursor).replaceAll(MARKDOWN_SYNTAX, String.raw`\$&`);
}
