/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the layout sources from disk, which is the only place the placeholder is observable */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { withWidgetLogo } from './widget-logo';
import {
  GLANCEABLE_LAYOUTS,
  GLANCEABLE_PLACEHOLDER_TOKENS,
  GLYPH_PLACEHOLDER as GLYPH,
  LOGO_PLACEHOLDER as MARK,
} from './widget-placeholders';

vi.mock('expo-widgets', () => ({ widgetsDirectory: 'file:///group/ExpoWidgets/' }));

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');

/**
 * The `'widget'` layouts are stringified by Babel and re-evaluated inside the
 * widget process, where an imported binding is an undefined global that throws
 * and blanks the whole surface. So each placeholder must appear as a literal in
 * the layout source. These assertions read the sources because no widget
 * transform runs under vitest.
 */
describe('widget logo placeholders', () => {
  it('are defined by the canonical placeholder module', () => {
    expect(GLANCEABLE_PLACEHOLDER_TOKENS.logo).toBe(MARK);
    expect(GLANCEABLE_PLACEHOLDER_TOKENS.glyph).toBe(GLYPH);
  });

  for (const { file, tokens } of GLANCEABLE_LAYOUTS) {
    if (tokens.includes('logo')) {
      it(`uses the logo literal in ${file}`, () => {
        expect(read(file)).toContain(`= '${MARK}'`);
      });
    }
    if (tokens.includes('glyph')) {
      it(`uses the glyph literal in ${file}`, () => {
        expect(read(file)).toContain(`= '${GLYPH}'`);
      });
    }
  }

  it('covers the session card layout logo', () => {
    const session = GLANCEABLE_LAYOUTS.find(layout => layout.file === 'session-live-activity.tsx');
    expect(session?.tokens).toContain('logo');
  });

  it('resolve to the app-group copies in a stringified layout', () => {
    expect(withWidgetLogo(`const a = '${MARK}'; const b = '${GLYPH}';`)).toBe(
      "const a = 'file:///group/ExpoWidgets/kilo-logo-ffdd00.png'; const b = 'file:///group/ExpoWidgets/kilo-logo-glyph.png';"
    );
  });
});
