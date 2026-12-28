import { lock } from './active-agents-widget-glyphs';
import {
  baselineAbove,
  estimateWidth,
  type Frame,
  label,
  lineBox,
  PAD,
} from './active-agents-widget-parts';
import { type Block } from './active-agents-widget-stack';

/** Locked-status block: lock glyph beside the wrapped status copy, centred in the band. */
export function lockedStatusBlock(
  f: Frame,
  spec: {
    design: { top: number; bottom: number };
    size: number;
    lockSize: number;
    textX: number;
  }
): Block {
  const { design, size, lockSize, textX } = spec;
  const value = f.copy.status ?? '';
  const width = f.width - textX - PAD;
  const lines = estimateWidth(value, size, true) > width ? 2 : 1;
  const line = lineBox(value, size);
  // Keep the second line inside the band: a locked instruction never ellipsizes.
  const top = Math.min((design.top + design.bottom - lines * line) / 2, design.bottom - 2 * line);
  return {
    top,
    bottom: top + 2 * line,
    shrink: 1,
    draw: dy => [
      ...lock(f, { cx: PAD + lockSize / 2, cy: top + (lines * line) / 2 + dy, size: lockSize }),
      label(f, 'status', {
        x: textX,
        baseline: baselineAbove(value, size, top + line) + dy,
        width,
        value,
        size,
        weight: '600',
        lines: 2,
      }),
    ],
  };
}
