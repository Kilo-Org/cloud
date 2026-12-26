/**
 * Single source of truth for recognizing and redacting share-link credentials
 * in `/s/<token>`, legacy `/share/<id>`, and app `/shared/<token>` paths.
 *
 * The router can decode percent-encoded route names and separators, so the
 * matcher accepts each character and slash in literal or encoded form through a
 * bounded number of encoding layers. Callers choose the placeholder spelling
 * their telemetry expects while the route recognition stays shared.
 */

export type SharePathPlaceholders = {
  /** Placeholder for `/s/<token>` and `/shared/<token>`. */
  readonly shareToken: string;
  /** Placeholder for legacy `/share/<id>`. */
  readonly shareId: string;
};

const MAX_ENCODING_DEPTH = 4;
// A separator or route character can be literal or percent-encoded through a
// bounded number of encoding layers (`%2F`, `%252F`, and so on).
const ENCODED_PERCENT = String.raw`%(?:25){0,${MAX_ENCODING_DEPTH - 1}}`;
const CAPABILITY_SLASH = String.raw`(?:\/|${ENCODED_PERCENT}2[fF])`;
// A token segment stops at a path, query, fragment, ampersand, whitespace, or
// quote boundary, including percent-encoded forms, so redaction never consumes
// the following path, query, or surrounding text.
const CAPABILITY_BOUNDARY = String.raw`${ENCODED_PERCENT}(?:2[fF]|20|22|27|26|3[fF]|23|0[9aAbBcCdD])`;
const CAPABILITY_SEGMENT = String.raw`(?:(?!${CAPABILITY_BOUNDARY})[^/?#&\s"'])+`;

/**
 * A route name in every spelling the router decodes to it: each character
 * literal or percent-encoded, so `/%73hare/` is matched like `/share/`.
 */
function routeName(name: string): string {
  return Array.from(name, char => {
    const hex = char.charCodeAt(0).toString(16);
    const anyCaseHex = hex.replace(/[a-f]/g, digit => `[${digit}${digit.toUpperCase()}]`);
    return `(?:${char}|${ENCODED_PERCENT}${anyCaseHex})`;
  }).join('');
}

const SHARE_PATH_SEGMENT = new RegExp(
  `(^|\\s|${CAPABILITY_SLASH})(?:(${routeName('s')})|(${routeName('share')})|(${routeName('shared')}))(${CAPABILITY_SLASH})${CAPABILITY_SEGMENT}`,
  'g'
);

/**
 * Replace each share-link credential in a URL, path, or text with the caller's
 * placeholder while preserving the prefix, route spelling, and separator.
 */
export function redactSharePaths(text: string, placeholders: SharePathPlaceholders): string {
  return text.replace(
    SHARE_PATH_SEGMENT,
    (
      _match: string,
      prefix: string,
      shortRoute: string | undefined,
      legacyRoute: string | undefined,
      appRoute: string | undefined,
      separator: string
    ) => {
      const route = shortRoute ?? legacyRoute ?? appRoute ?? '';
      const placeholder =
        legacyRoute === undefined ? placeholders.shareToken : placeholders.shareId;
      return `${prefix}${route}${separator}${placeholder}`;
    }
  );
}
