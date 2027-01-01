import { type Token } from 'marked';

const DETAILS_TAG = /<(\/?)details\b[^>]*>/gi;

function detailsDepthChange(token: Token): number {
  const html =
    token.type === 'paragraph' ? (token.tokens ?? []).filter(inline => inline.type === 'html') : [];
  let change = 0;
  for (const part of token.type === 'html' ? [token] : html) {
    for (const match of part.raw.matchAll(DETAILS_TAG)) {
      change += match[1] === '/' ? -1 : 1;
    }
  }
  return change;
}

/**
 * For each token, the index of the token that opened the `<details>` element
 * it belongs to, or -1 outside one. GitHub-style details put a blank line
 * around a markdown body, so the element spans several block tokens; they all
 * render as one HTML segment so the body collapses with its summary.
 */
export function detailsGroupStarts(tokens: readonly Token[]): number[] {
  const starts: number[] = [];
  let depth = 0;
  let opener = -1;
  for (const [index, token] of tokens.entries()) {
    const change = detailsDepthChange(token);
    if (depth === 0 && change > 0) {
      opener = index;
    }
    starts.push(depth > 0 || change > 0 ? opener : -1);
    depth = Math.max(0, depth + change);
  }
  return starts;
}

// Block types that absorb a following block across a blank line: a list takes
// the next item and a blockquote keeps a quoted paragraph, so one of these must
// stay in the tail while only a blank line separates it from text the next
// publish can still change.
const ABSORBING_BLOCK_TYPES = new Set(['list', 'blockquote']);

// A `space` token permanently ends the block before it only when it holds
// nothing but spaces and newlines. Marked's paragraph tokenizer treats a line
// of spaces as blank but lets a line containing a tab continue the paragraph, so
// a `space` token with a tab is provisional: `x\n\t\n` lexes as a paragraph plus
// a space token, while `x\n\t\n- a` pulls the tab line back into the paragraph.
// A boundary drawn after a provisional separator would freeze a paragraph the
// next append can still extend.
const STABLE_SEPARATOR = /^ *\n+$/;
function isStableSeparator(token: Token | undefined): boolean {
  return token?.type === 'space' && STABLE_SEPARATOR.test(token.raw);
}

/**
 * The index of the first token a later append can still change; every earlier
 * token is a stable head. Rules that keep the boundary safe:
 *
 * - The last block run — the tokens after the final stable separator — is never
 *   frozen. Marked's block tokenizer decides inside a run whether a line
 *   interrupts a paragraph or continues it, and that decision flips when a
 *   later line arrives: `1. a\n\n2` lexes as a list plus a paragraph, but
 *   appending `.` turns the paragraph into the list's second item, so the list
 *   token's raw grows retroactively.
 * - A list or blockquote that only a stable separator separates from that run
 *   is not frozen either, for the same reason: it absorbs the run once the run's
 *   text becomes a list item or a quoted paragraph.
 * - An absorbing block pulled into the tail brings its whole run with it: a
 *   block earlier in that run (a paragraph a list item merges into) can absorb
 *   the block too, so the boundary walks back to the run's first token and then
 *   repeats the previous rule.
 * - A provisional separator carries its run back with it: the scan walks past it
 *   to the last separator the next append cannot eat.
 *
 * The last non-space token always stays in the tail so the next publish has a
 * non-empty suffix to re-lex; a head that ends at `value.length` would disable
 * reuse. A `<details>` element never straddles the boundary: the tail starts at
 * its opener, because a token's grouping depends on the tags before it. The
 * returned boundary is always 0 or directly preceded by a stable separator.
 */
export function tailBoundaryIndex(
  tokens: readonly Token[],
  groupStarts: readonly number[]
): number {
  let lastNonSpace = -1;
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    if (tokens[index]?.type !== 'space') {
      lastNonSpace = index;
      break;
    }
  }
  if (lastNonSpace === -1) {
    return 0;
  }
  let start = 0;
  for (let index = lastNonSpace - 1; index >= 0; index -= 1) {
    if (isStableSeparator(tokens[index])) {
      start = index + 1;
      break;
    }
  }
  // The boundary must never land inside a block run. Pulling an absorbing list
  // or blockquote into the tail is not enough on its own: the run that holds it
  // can start earlier, and a block earlier in that run (a paragraph a list item
  // merges into, as in `<b>x</b>\n2. b \n-`) can absorb the absorbing block and
  // everything after it. Walk back to the run's first token every time the
  // boundary moves, then repeat the absorbing-block and details checks, because
  // that run can itself begin with an absorbing block behind a stable separator
  // or sit inside a details element. The result is always 0 or a boundary
  // directly preceded by a stable separator.
  let backedUp = true;
  while (backedUp) {
    while (start > 0 && !isStableSeparator(tokens[start - 1])) {
      start -= 1;
    }
    const groupStart = groupStarts[start] ?? -1;
    const absorbed =
      start >= 2 &&
      isStableSeparator(tokens[start - 1]) &&
      ABSORBING_BLOCK_TYPES.has(tokens[start - 2]?.type ?? '');
    backedUp = absorbed || (groupStart !== -1 && groupStart < start);
    if (absorbed) {
      start -= 2;
    } else if (backedUp) {
      start = groupStart;
    }
  }
  return Math.min(start, lastNonSpace);
}
