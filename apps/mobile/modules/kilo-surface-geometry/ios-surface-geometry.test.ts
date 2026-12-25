// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { readFileSync } from 'node:fs';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only guard, runs in node, never bundled into the app
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * The iOS presentation read runs on the main queue against a live window, so no
 * host without a simulator can execute it. This guard reads the Swift source and
 * asserts the three facts it depends on: the read is registered as the module's
 * `presentedSurfaceOriginTop` async function, it converts the surface's zero
 * point into *window* coordinates (the conversion is what carries the
 * presentation offset — a `frame`/`bounds` read would answer the sheet's own
 * origin, which is the value every JS measurement already returns), and it
 * answers the negative sentinel instead of a guessed origin when the view or
 * its window is gone.
 *
 * The JS contract for it is `src/lib/native-surface-geometry.ts`, which answers
 * null on Android: nothing there reads a presented origin, so the Kotlin module
 * carries no such function.
 */

const SOURCE = readFileSync(
  fileURLToPath(new URL('ios/KiloSurfaceGeometryModule.swift', import.meta.url)),
  'utf8'
);

/** A Swift function body: the text between its opening and matching braces. */
function functionBody(source: string, name: string): string {
  const signature = new RegExp(String.raw`func\s+${name}\s*\(`).exec(source);
  if (signature === null) {
    return '';
  }
  const open = source.indexOf('{', signature.index);
  if (open === -1) {
    return '';
  }
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') {
      depth += 1;
    } else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  return '';
}

const READ = functionBody(SOURCE, 'definition');

describe('the iOS presented-surface origin read', () => {
  it('is registered as the async function the JS bridge calls', () => {
    expect(SOURCE, 'the read is registered').toContain(
      'AsyncFunction("presentedSurfaceOriginTop")'
    );
    expect(SOURCE, 'the read resolves the node tag the bridge sent').toMatch(
      /presentedSurfaceOriginTop"\)\s*\{\s*\(tag: Int\)/
    );
  });

  it('converts the surface into window coordinates, the one read that carries the offset', () => {
    // `convert(_:to:)` walks the real view hierarchy, so the presentation
    // offset `UISheetPresentationController` applies is included. `frame`,
    // `bounds` and `safeAreaInsets` are all surface-local and would answer the
    // same value on a phone whose sheet sits 62pt lower.
    expect(SOURCE, 'the surface is converted into its window').toContain(
      'view.convert(CGPoint.zero, to: window)'
    );
    expect(SOURCE, 'the surface window is resolved before the read').toContain('view.window');
    expect(SOURCE, 'the read answers points, as the JS contract types it').toContain(
      'AsyncFunction("presentedSurfaceOriginTop") { (tag: Int) -> Double in'
    );
  });

  it('answers the negative sentinel where the surface or its window is gone', () => {
    // The bridge turns a negative answer into null, so the header keeps the
    // clearance its mode reserved instead of reserving a band from an absent
    // read.
    expect(SOURCE, 'a missing view or window answers the sentinel').toMatch(
      /guard let view = self\.appContext\?\.findView\(withTag: tag, ofType: UIView\.self\),\s*let window = view\.window else \{\s*return -1/
    );
  });

  it('runs on the main queue, where the view hierarchy may be read', () => {
    const read = SOURCE.slice(SOURCE.indexOf('presentedSurfaceOriginTop'));
    expect(read.slice(0, read.indexOf('AsyncFunction("', 10))).toContain('.runOnQueue(.main)');
  });

  it('registers the read beside the observation it complements', () => {
    // The definition body is where every async function lives; a read added
    // outside it would never be exposed.
    expect(READ).toContain('presentedSurfaceOriginTop');
    expect(READ).toContain('observeSurface');
  });
});

const MEASURE = functionBody(SOURCE, 'measure');

describe('the iOS surface-geometry snapshot clip walk', () => {
  it('maps each clipping ancestor through the composed transform, not a fresh chain walk', () => {
    expect(MEASURE, 'the measure walk was found in the Swift source').not.toBe('');
    // Applying the composed root transform to the original ancestor bounds
    // keeps the bounding box that UIKit's own conversion returns, while each
    // clipping ancestor costs one matrix multiply instead of a chain walk.
    expect(MEASURE, 'clip bounds use the composed transform').toContain(
      'view.bounds.applying(toRoot)'
    );
    // Direct conversion is the fallback for non-affine or singular chains only.
    expect(MEASURE.match(/root\.convert\(view\.bounds, from: view\)/g)).toHaveLength(1);
    expect(MEASURE).toMatch(
      /if let toRoot \{\s*visible = visible\.intersection\(view\.bounds\.applying\(toRoot\)\)\s*\} else \{\s*visible = visible\.intersection\(root\.convert\(view\.bounds, from: view\)\)\s*\}/
    );
  });

  it('composes one child-to-parent step per level without inverting a singular step', () => {
    // The per-level affine step comes from UIKit's own conversion of three
    // points, which carries position, anchorPoint, scroll offset and the
    // parent's sublayerTransform.
    expect(MEASURE).toContain('view.convert(CGPoint.zero, to: parent)');
    expect(MEASURE).toContain('view.convert(CGPoint(x: 1, y: 0), to: parent)');
    expect(MEASURE).toContain('view.convert(CGPoint(x: 0, y: 1), to: parent)');
    expect(MEASURE).toContain('CATransform3DIsAffine(view.layer.transform)');
    expect(MEASURE).toContain('CATransform3DIsAffine(parent.layer.sublayerTransform)');
    expect(MEASURE).toContain('toRoot = step.inverted().concatenating(current)');
    // A zero determinant disables the composed path before inversion.
    expect(MEASURE).toMatch(/guard a \* d - b \* c != 0 else \{[\s\S]*?toRoot = nil/);
  });
});
