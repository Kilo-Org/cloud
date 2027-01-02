/* eslint-disable react-native/no-inline-styles -- the Android widget host requires native style objects */
'use no memo';

// Metro turns a static image import into the asset id the widget host resolves,
// the same value `require` would give; vitest resolves it to a URL instead.
import LOGO from '../../assets/images/logo-widget.png';

import {
  type Frame,
  place,
  type SceneColor,
  type SceneNode,
  shape,
  tenth,
} from './active-agents-widget-parts';

/** The Kilo mark (yellow tile, black glyphs) with 22% corners, the same in both palettes. */
export function logo(f: Frame, spec: { x: number; y: number; size: number }): SceneNode {
  return {
    type: 'image',
    key: 'logo',
    image: LOGO,
    imageWidth: spec.size,
    imageHeight: spec.size,
    radius: tenth(spec.size * 0.22),
    style: place(f, { x: spec.x, y: spec.y, width: spec.size, height: spec.size }),
  };
}

/** A round-capped stroke inside a glyph box: centre, length and angle in degrees. */
function stroke(
  key: string,
  spec: { cx: number; cy: number; length: number; angle: number; color: SceneColor; width?: number }
): SceneNode {
  const width = spec.width ?? 2.2;
  const long = spec.length + width;
  return {
    type: 'flex',
    key,
    style: {
      marginLeft: tenth(spec.cx - long / 2),
      marginTop: tenth(spec.cy - width / 2),
      width: tenth(long),
      height: width,
      borderRadius: width / 2,
      backgroundColor: spec.color,
      ...(spec.angle === 0 ? {} : { rotation: spec.angle }),
    },
  };
}

/** A `+` drawn from two strokes, centred in a box of `size`. */
export function plusStrokes(
  key: string,
  spec: { size: number; arm: number; color: SceneColor; width?: number }
): SceneNode[] {
  const centre = spec.size / 2;
  const base = {
    cx: centre,
    cy: centre,
    length: spec.arm * 2,
    color: spec.color,
    width: spec.width,
  };
  return [stroke(`${key}-h`, { ...base, angle: 0 }), stroke(`${key}-v`, { ...base, angle: 90 })];
}

export type GlyphKind = 'create';

/**
 * The round action glyph: `+` on the secondary fill. Glyph strokes are not
 * mirrored in RTL; only the circle's position is.
 */
export function glyph(
  f: Frame,
  kind: GlyphKind,
  spec: { cx: number; cy: number; r: number }
): SceneNode {
  const { cx, cy, r } = spec;
  return {
    type: 'overlap',
    key: `${kind}-glyph`,
    style: {
      ...place(f, { x: cx - r, y: cy - r, width: r * 2, height: r * 2 }),
      backgroundColor: 'secondary',
      borderRadius: r,
    },
    children: plusStrokes('plus', { size: r * 2, arm: r / 2, color: 'foreground' }),
  };
}

/** A padlock from two shapes: a stroked shackle sitting on a rounded body. */
export function lock(f: Frame, spec: { cx: number; cy: number; size: number }): SceneNode[] {
  const { cx, cy, size } = spec;
  const body = size * 0.62;
  const weight = Math.max(2, size * 0.13);
  const shackle = size * 0.56;
  const bodyTop = cy - size / 2 + size - body;
  const rise = (size - body) * 0.45 + (shackle - weight) / 2 + weight / 2;
  return [
    {
      type: 'flex',
      key: 'lock-shackle',
      style: {
        // The legs run into the body by one stroke so the two shapes read as one.
        ...place(f, {
          x: cx - shackle / 2,
          y: bodyTop - rise,
          width: shackle,
          height: rise + weight,
        }),
        borderWidth: tenth(weight),
        borderBottomWidth: 0,
        borderColor: 'foreground',
        borderTopLeftRadius: tenth(shackle / 2),
        borderTopRightRadius: tenth(shackle / 2),
      },
    },
    shape(f, 'lock-body', {
      x: cx - size * 0.43,
      y: bodyTop,
      width: size * 0.86,
      height: body,
      fill: 'foreground',
      radius: tenth(size * 0.14),
    }),
  ];
}
