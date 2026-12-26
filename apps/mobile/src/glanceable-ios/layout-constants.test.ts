/* eslint-disable eslint-plugin-import/no-nodejs-modules, eslint-plugin-unicorn/prefer-module -- this test reads the layout sources from disk, which is the only place the baked tokens are observable */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { LAUNCHER_SESSION_URL_PREFIX } from '@/lib/launcher-surfaces';

import { GLANCEABLE_APPROVE_TARGET, withGlanceableLayoutConstants } from './layout-constants';

const read = (file: string) => readFileSync(join(__dirname, file), 'utf8');

const SESSION_URL_TOKEN = 'LAUNCHER_SESSION_URL_PREFIX';
const APPROVE_TARGET_TOKEN = 'GLANCEABLE_APPROVE_TARGET';

/** Stands in for an untransformed layout, which is a function, not a string. */
const untransformedLayout = () => null;

/**
 * The `'widget'` layouts are stringified by Babel and re-evaluated inside the
 * widget process, where an imported binding is an undefined global that throws
 * and blanks the whole surface. So the layouts must reference the canonical
 * bindings by name, and registration must bake their values into the source.
 */
describe('glanceable layout constants', () => {
  it('supplies one canonical session URL and Approve target', () => {
    expect(LAUNCHER_SESSION_URL_PREFIX).toBe('kiloapp:///cloud/sessions');
    expect(GLANCEABLE_APPROVE_TARGET).toBe('approve');
  });

  it('is referenced by each layout that carries those values', () => {
    const widget = read('active-agents-widget.tsx');
    expect(widget).toContain(SESSION_URL_TOKEN);
    expect(widget).not.toContain("'kiloapp:///cloud/sessions'");

    for (const file of ['active-agents-live-activity.tsx', 'session-live-activity.tsx']) {
      const source = read(file);
      expect(source).toContain(APPROVE_TARGET_TOKEN);
      expect(source).not.toContain('target="approve"');
    }

    const session = read('session-live-activity.tsx');
    expect(session).toContain(SESSION_URL_TOKEN);
    expect(session).not.toContain('`kiloapp:///cloud/sessions/');
  });
});

describe('withGlanceableLayoutConstants', () => {
  it('leaves the untransformed function alone', () => {
    expect(withGlanceableLayoutConstants(untransformedLayout)).toBe(untransformedLayout);
  });

  it('bakes the canonical values into a stringified layout', () => {
    const source = withGlanceableLayoutConstants(
      `const url = ${SESSION_URL_TOKEN}; const target = ${APPROVE_TARGET_TOKEN};`
    );
    expect(source).toBe(
      `const url = ${JSON.stringify(LAUNCHER_SESSION_URL_PREFIX)}; const target = ${JSON.stringify(GLANCEABLE_APPROVE_TARGET)};`
    );
    expect(source).not.toContain(SESSION_URL_TOKEN);
    expect(source).not.toContain(APPROVE_TARGET_TOKEN);
  });
});
