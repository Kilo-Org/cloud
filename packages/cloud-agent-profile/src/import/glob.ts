/**
 * A glob compiles once into a token list that is reused across paths. Each
 * match tracks the set of positions the pattern has reached so far and advances
 * it once per token.
 */

const SLASH = 0x2f;

/** `*` stays inside one segment, `**` spans separators, double-star-plus-slash spans whole segments. */
type StarKind = 'segment-star' | 'segments-star' | 'any-star';

type GlobToken =
  | { kind: 'literal'; value: string; failure: Int32Array; singleChar: number }
  | { kind: 'any' }
  | { kind: StarKind };

function isStar(token: GlobToken): token is { kind: StarKind } {
  return (
    token.kind === 'segment-star' || token.kind === 'segments-star' || token.kind === 'any-star'
  );
}

/** Prefix function (Knuth-Morris-Pratt) so a literal run is located in one path pass. */
function kmpFailure(value: string): Int32Array {
  const failure = new Int32Array(value.length);
  let matched = 0;
  for (let index = 1; index < value.length; index += 1) {
    while (matched > 0 && value[index] !== value[matched]) matched = failure[matched - 1];
    if (value[index] === value[matched]) matched += 1;
    failure[index] = matched;
  }
  return failure;
}

/**
 * Translate a `kilo.json` instruction glob into tokens: `**` spans path
 * separators, `*` and `?` stay inside one segment.
 */
function tokenize(pattern: string): GlobToken[] {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const tokens: GlobToken[] = [];
  let literal = '';
  let index = 0;

  const flushLiteral = (): void => {
    if (literal.length === 0) return;
    tokens.push({
      kind: 'literal',
      value: literal,
      failure: kmpFailure(literal),
      singleChar: literal.length === 1 ? literal.charCodeAt(0) : -1,
    });
    literal = '';
  };

  const pushStar = (kind: StarKind): void => {
    const previous = tokens[tokens.length - 1];
    // Consecutive stars collapse when one language contains the other: equal
    // kinds, or either side being `any-star` (`.*`), which contains both
    // narrower stars. `*` never merges with `**/` in either order, since `abc`
    // matches the first only.
    if (
      previous !== undefined &&
      isStar(previous) &&
      (previous.kind === kind || previous.kind === 'any-star' || kind === 'any-star')
    ) {
      tokens[tokens.length - 1] = {
        kind: previous.kind === 'any-star' || kind === 'any-star' ? 'any-star' : kind,
      };
      return;
    }
    tokens.push({ kind });
  };

  while (index < normalized.length) {
    const char = normalized[index];
    if (char === '*') {
      flushLiteral();
      if (normalized[index + 1] === '*') {
        if (normalized[index + 2] === '/') {
          pushStar('segments-star');
          index += 3;
        } else {
          pushStar('any-star');
          index += 2;
        }
      } else {
        pushStar('segment-star');
        index += 1;
      }
      continue;
    }
    if (char === '?') {
      flushLiteral();
      tokens.push({ kind: 'any' });
      index += 1;
      continue;
    }
    literal += char;
    index += 1;
  }
  flushLiteral();

  return tokens;
}

export type CompiledGlob = {
  /** True when the whole path matches the glob. */
  matches: (path: string) => boolean;
  /** Token count of the pattern; the import multiplies it by candidate path bytes. */
  tokenCount: number;
};

/**
 * Compile a glob into a reusable matcher. The matcher keeps its position-set
 * buffers between calls, so matching allocates nothing once warm.
 */
export function compileGlob(pattern: string): CompiledGlob {
  const tokens = tokenize(pattern);

  // Position sets are stamped with a monotonic generation instead of being
  // cleared token by token: a position belongs to a set only when its stamp
  // equals that set's generation. Two buffers swap on every token so a token
  // never overwrites positions it still has to read.
  const MAX_GENERATION = 0x7fffffff;
  let currentFlags = new Int32Array(0);
  let nextFlags = new Int32Array(0);
  let generation = 0;

  const matches = (path: string): boolean => {
    const length = path.length;
    const size = length + 1;
    if (currentFlags.length < size) {
      const capacity = Math.max(size, 64);
      currentFlags = new Int32Array(capacity);
      nextFlags = new Int32Array(capacity);
      generation = 0;
    } else if (generation >= MAX_GENERATION - tokens.length - 1) {
      currentFlags.fill(0);
      nextFlags.fill(0);
      generation = 0;
    }

    let currentGen = ++generation;
    currentFlags[0] = currentGen;

    for (const token of tokens) {
      const nextGen = ++generation;
      let nextSet = false;

      if (token.kind === 'literal') {
        if (token.singleChar >= 0) {
          const code = token.singleChar;
          for (let position = 0; position < length; position += 1) {
            if (currentFlags[position] === currentGen && path.charCodeAt(position) === code) {
              nextFlags[position + 1] = nextGen;
              nextSet = true;
            }
          }
        } else {
          const run = token.value;
          const runLength = run.length;
          const failure = token.failure;
          let matched = 0;
          for (let position = 0; position < length; position += 1) {
            const char = path.charCodeAt(position);
            while (matched > 0 && char !== run.charCodeAt(matched)) matched = failure[matched - 1];
            if (char === run.charCodeAt(matched)) matched += 1;
            if (matched < runLength) continue;
            const start = position - runLength + 1;
            if (currentFlags[start] === currentGen) {
              nextFlags[start + runLength] = nextGen;
              nextSet = true;
            }
            matched = failure[runLength - 1];
          }
        }
      } else if (token.kind === 'any') {
        for (let position = 0; position < length; position += 1) {
          if (currentFlags[position] === currentGen && path.charCodeAt(position) !== SLASH) {
            nextFlags[position + 1] = nextGen;
            nextSet = true;
          }
        }
      } else if (token.kind === 'any-star') {
        // Once any position is reachable, every position at or after it is.
        let min = -1;
        for (let position = 0; position <= length; position += 1) {
          if (currentFlags[position] === currentGen) {
            min = position;
            break;
          }
        }
        if (min >= 0) {
          nextFlags.fill(nextGen, min, length + 1);
          nextSet = true;
        }
      } else if (token.kind === 'segment-star') {
        // Each reachable position opens its segment through the next slash.
        let position = 0;
        while (position <= length) {
          while (position <= length && currentFlags[position] !== currentGen) position += 1;
          if (position > length) break;
          const slash = path.indexOf('/', position);
          const end = slash === -1 ? length : slash;
          nextFlags.fill(nextGen, position, end + 1);
          nextSet = true;
          position = end + 1;
        }
      } else {
        // `**/` is empty or anything ending in `/`: every reachable position
        // stays reachable, and so does every position after the first reachable
        // one whose preceding character is `/`.
        let min = -1;
        for (let position = 0; position <= length; position += 1) {
          const reachable = currentFlags[position] === currentGen;
          if (reachable && min < 0) min = position;
          if (
            reachable ||
            (min >= 0 && position > min && path.charCodeAt(position - 1) === SLASH)
          ) {
            nextFlags[position] = nextGen;
            nextSet = true;
          }
        }
      }

      if (!nextSet) return false;

      const staleFlags = currentFlags;
      currentFlags = nextFlags;
      nextFlags = staleFlags;
      currentGen = nextGen;
    }

    return currentFlags[length] === currentGen;
  };

  return { matches, tokenCount: tokens.length };
}
