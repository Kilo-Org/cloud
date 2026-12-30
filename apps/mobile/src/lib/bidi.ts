/**
 * Unicode left-to-right isolate (U+2066) and its pop-directional-isolate close
 * (U+2069). Written as separate marks for a run built from several inline
 * `Text` elements: render the open mark as a string child before the first
 * element and the close mark after the last. A style alone does not hold such a
 * run — each element keeps its own run, which takes the paragraph's direction.
 */
export const LTR_ISOLATE_OPEN = '\u2066';
export const LTR_ISOLATE_CLOSE = '\u2069';

/** Embeddings, overrides and their pop (U+202A-U+202E); copy never needs one. */
const BIDI_EMBEDDINGS = /[\u202A-\u202E]/gu;
const BIDI_ISOLATES = /[\u2066-\u2069]/gu;

/**
 * Keep the direction controls inside `text` from acting outside its isolate. An
 * override or embedding is dropped, a close with no open before it is dropped,
 * and an open left without a close gets one. Balanced isolates stay, because a
 * caller can wrap a run that already isolates one of its own values.
 */
function containBidiControls(text: string): string {
  let depth = 0;
  const contained = text.replaceAll(BIDI_EMBEDDINGS, '').replaceAll(BIDI_ISOLATES, control => {
    if (control !== LTR_ISOLATE_CLOSE) {
      depth += 1;
      return control;
    }
    if (depth === 0) {
      return '';
    }
    depth -= 1;
    return control;
  });
  return contained + LTR_ISOLATE_CLOSE.repeat(depth);
}

/**
 * Wrap text that is interpolated into a translated sentence so it renders as
 * an inline run in its own direction: Unicode first-strong isolate (U+2068)
 * resolves the direction from the run's first strong character, and
 * pop-directional-isolate (U+2069) closes it. Without the pair, a device name
 * in a right-to-left script reorders the surrounding sentence and moves its
 * punctuation.
 */
export function isolateBidiText(text: string): string {
  return `\u2068${containBidiControls(text)}${LTR_ISOLATE_CLOSE}`;
}

/**
 * Wrap a run whose reading order is left-to-right whatever the paragraph
 * direction: `LTR_ISOLATE_OPEN` pins the run's direction and the close mark
 * pops it. Use it for a value a reader compares position by position — a count
 * pair like `1 / 5`, a range, a version, a path. First-strong (`isolateBidiText`)
 * cannot: the run starts with digits or a neutral, which carry no direction, so
 * it inherits the paragraph's and a right-to-left screen mirrors `1 / 5` into
 * `5 / 1`.
 */
export function isolateLtrBidiText(text: string): string {
  return `${LTR_ISOLATE_OPEN}${containBidiControls(text)}${LTR_ISOLATE_CLOSE}`;
}

/**
 * Wrap a run whose reading order is right-to-left whatever the paragraph
 * direction. A right-to-left phrase that starts with an isolated left-to-right
 * value would otherwise take its direction from that value, putting the value
 * first in a left-to-right reading order instead of first in a right-to-left
 * one.
 */
export function isolateRtlBidiText(text: string): string {
  return `\u2067${containBidiControls(text)}${LTR_ISOLATE_CLOSE}`;
}

// Every Unicode Bidi_Control character: ALM (U+061C), LRM/RLM (U+200E/200F),
// the explicit embedding/override marks (U+202A–U+202E), and the isolate marks
// (U+2066–U+2069). Any of them can reorder otherwise LTR code in a diff, so
// rendered source text replaces them with visible escapes.
const BIDI_CONTROL_PATTERN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

// Fixed ASCII digit table rather than a locale-aware case call: code point
// markers are notation, not language text, so they must not depend on the
// device locale.
const HEX_DIGITS = '0123456789ABCDEF';

export function formatCodePointMarker(codePoint: number): string {
  let value = codePoint;
  let digits = '';
  do {
    digits = HEX_DIGITS.charAt(value % 16) + digits;
    value = Math.floor(value / 16);
  } while (value > 0);
  return `<U+${digits.padStart(4, '0')}>`;
}

/**
 * Replace Unicode bidirectional control characters with a visible `<U+XXXX>`
 * marker. Apply this after syntax tokenization so token boundaries still come
 * from the original source, and before text reaches a rendered `Text` or an
 * accessibility label.
 */
export function escapeBidiControls(text: string): string {
  return text.replace(BIDI_CONTROL_PATTERN, char =>
    formatCodePointMarker(char.codePointAt(0) ?? 0)
  );
}
